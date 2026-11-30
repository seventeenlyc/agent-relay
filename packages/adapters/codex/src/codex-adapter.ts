import type {
  AgentRelayAdapter,
  SessionCapabilities,
  SessionInspectResult,
  SpawnSessionConfig
} from '../../../protocol/src/adapter.ts';
import { CodexProcessRunner } from './runner.ts';
import type {
  InitializeResponse,
  ThreadStartResponse,
  TurnStartResponse,
  JsonRpcNotification,
  TurnCompletedParams,
  ItemDeltaParams,
  ThreadStatusChangedParams
} from './types.ts';

export interface CodexAdapterOptions {
  runner?: CodexProcessRunner;
  onSessionEvent?: (sessionId:string,event:JsonRpcNotification)=>void;
  onThreadCreated?: (session:{sessionId:string;threadId:string;effectiveModel:CodexSessionState['effectiveModel']})=>void|Promise<void>;
  executionSandboxPolicy?: Record<string, unknown>;
  approvalPolicy?: string;
  authorizationGuard?: (sessionId: string, epoch: number) => boolean;
}

interface CodexSessionState {
  sessionId: string;
  threadId: string;
  runId: string;
  active: boolean;
  draining: boolean;
  stopping: boolean;
  isIdle: boolean;
  activeTurnId: string | null;
  startingTurn: boolean;
  pendingInputs: Array<{ content: string; epoch?: number; readOnly: boolean }>;
  terminalTurns: Map<string, TurnCompletedParams['turn']>;
  turnError?: unknown;
  lastNotificationAt?: number;
  lastOutputAt?: number;
  lastPollError?: string;
  itemText: Map<string, string>;
  hasUserMessage: boolean;
  effectiveModel?: {
    provider: string;
    model: string;
    effort?: string;
  };
  cwd: string;
  executionAuthorized: boolean;
  executionToken?: string;
  epoch?: number;
  outputChunks: string[];
  events: JsonRpcNotification[];
  exitCode?: number | null;
  quiescenceWaiters: Array<() => void>;
}

export class CodexAdapter implements AgentRelayAdapter {
  private readonly runner: CodexProcessRunner;
  private readonly options: CodexAdapterOptions;
  private readonly sessions: Map<string, CodexSessionState> = new Map();
  private readonly threadToSession: Map<string, string> = new Map();
  private initialized = false;
  private unsubscribeNotifications: (() => void) | null = null;

  constructor(options: CodexAdapterOptions = {}) {
    this.options = options;
    this.runner = options.runner || new CodexProcessRunner();
    this.setupNotificationHandler();
  }

  public capabilities(): SessionCapabilities {
    return {
      level: 'L3',
      streamJsonSupported: true,
      modelEffortPreservation: true,
      nativeRevealSupported: false,
      headlessSupported: true,
      cancellationSupported: true
    };
  }

  public async createFresh(config: SpawnSessionConfig): Promise<SessionInspectResult> {
    return this.createSession(config);
  }

  public async resumeExisting(config:SpawnSessionConfig,threadId:string):Promise<SessionInspectResult>{
    return this.createSession(config,threadId);
  }

  private async createSession(config:SpawnSessionConfig,resumeThreadId?:string):Promise<SessionInspectResult>{
    await this.ensureInitialized();

    const targetModel = config.model?.model || 'gpt-5.6-luna';
    const targetProvider = config.model?.provider || 'openai';
    const targetEffort = config.model?.effort || 'xhigh';
    const cwd = config.cwd || process.cwd();

    // Spawn thread via thread/start
    const threadRes = await this.runner.sendRequest<ThreadStartResponse>(resumeThreadId?'thread/resume':'thread/start', {
      ...(resumeThreadId?{threadId:resumeThreadId}:{}),
      cwd,
      ...(config.readOnly ? { sandbox: 'read-only' } : {}),
      model: targetModel,
      config: { model_reasoning_effort: targetEffort },
      ephemeral: Boolean(config.noPersistence),
      sessionId: config.sessionId
    });

    const threadId = threadRes.thread.id;
    if(resumeThreadId&&(threadRes.thread.turns??[]).some(turn=>turn.status==='inProgress'))throw new Error('Resumed thread has an unresolved in-progress turn; explicit recovery required');
    const sessionId = config.sessionId || threadId;

    const state: CodexSessionState = {
      sessionId,
      threadId,
      runId: config.runId,
      active: true,
      draining: false,
      stopping: false,
      isIdle: true,
      activeTurnId: null,
      startingTurn: false,
      pendingInputs: [],
      terminalTurns: new Map(),
      itemText: new Map(),
      hasUserMessage: false,
      effectiveModel: {
        provider: threadRes.modelProvider || targetProvider,
        model: threadRes.model || targetModel,
        effort: threadRes.reasoningEffort || targetEffort
      },
      cwd: threadRes.cwd || cwd,
      executionAuthorized: !config.readOnly,
      outputChunks: [],
      events: [],
      quiescenceWaiters: []
    };

    this.sessions.set(sessionId, state);
    this.threadToSession.set(threadId, sessionId);
    await this.options.onThreadCreated?.({sessionId,threadId,effectiveModel:state.effectiveModel});
    if(resumeThreadId){
      for(const turn of threadRes.thread.turns??[]){for(const item of turn.items??[])this.recordFinalItem(state,turn.id,item);}
      state.hasUserMessage=Boolean(threadRes.thread.turns?.length);
    }

    // If initial prompt is provided, start turn
    if (config.initialPrompt) {
      await this.submit(sessionId, 'initial', config.initialPrompt);
    }

    return {
      sessionId,
      active: state.active,
      effectiveModel: state.effectiveModel,
      cwd: state.cwd,
      exitCode: null
    };
  }

  public inspectSession(sessionId: string): SessionInspectResult | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    return {
      sessionId: s.sessionId,
      active: s.active,
      effectiveModel: s.effectiveModel,
      cwd: s.cwd,
      exitCode: s.active ? null : (s.exitCode ?? 0)
    };
  }

  public async submit(sessionId: string, _messageId: string, content: string, _epoch?: number): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new Error(`Cannot submit to nonexistent session ${sessionId}`);
    }
    if (!s.active) {
      throw new Error(`Cannot submit to inactive session ${sessionId}`);
    }
    if (s.turnError) throw new Error(`Cannot submit after a failed turn in session ${sessionId}`);
    if (s.draining || s.stopping) throw new Error(`Cannot submit to draining/stopping session ${sessionId}`);
    if (_epoch !== undefined) {
      if (!s.executionAuthorized) throw new Error('Execution is not authorized');
      if (s.epoch !== _epoch) throw new Error('Execution epoch mismatch');
      if (this.options.authorizationGuard && !this.options.authorizationGuard(sessionId, _epoch)) throw new Error('Execution lease/intent guard rejected the turn');
    }
    s.pendingInputs.push({ content, epoch: _epoch, readOnly: !s.executionAuthorized });
    if (!s.startingTurn && !s.activeTurnId) await this.startNextTurn(s);
  }

  private async startNextTurn(s: CodexSessionState): Promise<void> {
    const pending = s.pendingInputs.shift();
    if (!pending || !s.active || s.stopping || s.draining) return;
    const { content, epoch, readOnly } = pending;
    if (epoch !== undefined && (s.epoch !== epoch || !s.executionAuthorized || (this.options.authorizationGuard && !this.options.authorizationGuard(s.sessionId, epoch)))) {
      s.turnError = { message: 'Execution authorization changed before queued turn dispatch' };
      s.pendingInputs.length = 0; this.notifyIfQuiescent(s); return;
    }
    s.isIdle = false;
    s.startingTurn = true;
    s.turnError = undefined;
    s.hasUserMessage = true;
    try {
      const turnRes = await this.runner.sendRequest<TurnStartResponse>('turn/start', {
        threadId: s.threadId,
        sandboxPolicy: readOnly ? { type: 'readOnly', networkAccess: false } : (this.options.executionSandboxPolicy ?? { type: 'workspaceWrite', writableRoots: [s.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }),
        ...(this.options.approvalPolicy ? { approvalPolicy: this.options.approvalPolicy } : {}),
        model: s.effectiveModel?.model,
        effort: s.effectiveModel?.effort,
        input: [
          {
            type: 'text',
            text: epoch === undefined ? content : `EXECUTION_AUTHORIZED: token=${s.executionToken} epoch=${epoch}. Execute only the task below.\n${content}`
          }
        ]
      });
      s.activeTurnId = turnRes.turn.id;
      s.startingTurn = false;
      const terminal = s.terminalTurns.get(turnRes.turn.id);
      if (terminal) this.finishTurn(s, terminal);
      else if (turnRes.turn.status !== 'inProgress') this.finishTurn(s, turnRes.turn as TurnCompletedParams['turn']);
    } catch (err) {
      s.startingTurn = false;
      s.turnError = { message: (err as Error).message };
      s.isIdle = true;
      s.activeTurnId = null;
      this.notifyIfQuiescent(s);
      throw err;
    }
  }

  public requestDrain(sessionId: string, _handoffId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.draining = true;
    return true;
  }

  public async awaitQuiescence(sessionId: string, timeoutMs = 3000): Promise<'quiescent' | 'timeout' | 'error'> {
    const s = this.sessions.get(sessionId);
    if (!s) return 'error';

    if (!s.active) return 'quiescent';
    if (s.turnError) return 'error';
    if (!s.active || (!s.startingTurn && !s.pendingInputs.length && s.isIdle && s.activeTurnId === null)) {
      return 'quiescent';
    }
    if (!this.runner.isRunning()) return 'error';

    return new Promise<'quiescent' | 'timeout' | 'error'>((resolve) => {
      let settled = false;
      let polling = false;
      const deadline = Date.now() + timeoutMs;
      const finish = (result: 'quiescent' | 'timeout' | 'error') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pollTimer);
        const idx = s.quiescenceWaiters.indexOf(waiter);
        if (idx !== -1) s.quiescenceWaiters.splice(idx, 1);
        resolve(result);
      };
      const waiter = () => finish(s.active && s.turnError ? 'error' : 'quiescent');
      const timer = setTimeout(() => finish(this.runner.isRunning() ? 'timeout' : 'error'), timeoutMs);
      const pollTimer = setInterval(async () => {
        if (!this.runner.isRunning()) { finish('error'); return; }
        if (polling || s.startingTurn || !s.activeTurnId) return;
        polling = true;
        const turnId = s.activeTurnId;
        try {
          const snapshot = await this.runner.sendRequest<{ thread: { turns?: Array<TurnStartResponse['turn']> } }>(
            'thread/read', { threadId: s.threadId, includeTurns: true }, Math.max(1, Math.min(2000, deadline - Date.now()))
          );
          const turn = snapshot.thread.turns?.find(turn => turn.id === turnId);
          if (!settled && s.activeTurnId === turnId && turn && turn.status !== 'inProgress') {
            for (const item of turn.items ?? []) this.recordFinalItem(s, turnId, item);
            this.finishTurn(s, turn as TurnCompletedParams['turn']);
          }
        } catch (error) {
          s.lastPollError = (error as Error).message;
        } finally {
          polling = false;
        }
      }, 250);
      s.quiescenceWaiters.push(waiter);
    });
  }

  public async authorizeExecution(sessionId: string, epoch: number, executionToken: string): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s || !s.active) return false;
    if (s.draining || s.stopping || (this.options.authorizationGuard && !this.options.authorizationGuard(sessionId, epoch))) return false;
    s.executionAuthorized = true;
    s.epoch = epoch;
    s.executionToken = executionToken;
    return true;
  }

  public async interruptOwned(sessionId: string): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    if (!s.active) return true;
    s.stopping = true;
    s.pendingInputs.length = 0;
    const deadline = Date.now() + 1000;
    const turnId = s.activeTurnId;
    if (turnId) {
      try { await this.runner.sendRequest('turn/interrupt', { threadId: s.threadId, turnId }, 1000); }
      catch (error) { s.lastPollError = (error as Error).message; return false; }
    }
    while (s.startingTurn || s.activeTurnId !== null) {
      if (!this.runner.isRunning()) break; // The owned transport has actually exited.
      if (Date.now() >= deadline) return false;
      try {
        const snapshot = await this.runner.sendRequest<{thread:{turns?:Array<TurnStartResponse['turn']>}}> ('thread/read', {threadId:s.threadId,includeTurns:true}, Math.max(1,deadline-Date.now()));
        const turn = snapshot.thread.turns?.find(t=>t.id===s.activeTurnId);
        if (turn && turn.status !== 'inProgress') this.finishTurn(s,turn as TurnCompletedParams['turn']);
      } catch (error) { s.lastPollError = (error as Error).message; }
      if (s.activeTurnId !== null) await new Promise(r=>setTimeout(r,20));
    }
    s.active = false; s.executionAuthorized = false;
    s.isIdle = true; s.activeTurnId = null;
    this.notifyIfQuiescent(s);
    return true;
  }

  public async readThread(sessionId: string, includeTurns = false): Promise<unknown> {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new Error(`Cannot read thread for nonexistent session ${sessionId}`);
    }
    // Guard: before first user message, thread/read(includeTurns: true) must not be called
    const safeIncludeTurns = s.hasUserMessage ? includeTurns : false;
    return this.runner.sendRequest('thread/read', {
      threadId: s.threadId,
      includeTurns: safeIncludeTurns
    });
  }

  public getSessionOutput(sessionId: string): string {
    const s = this.sessions.get(sessionId);
    if (!s) return '';
    return s.outputChunks.join('');
  }

  public getSessionEvents(sessionId: string): JsonRpcNotification[] {
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    return [...s.events];
  }

  public getSessionDiagnostics(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    return {
      threadId: s.threadId, activeTurnId: s.activeTurnId, startingTurn: s.startingTurn,
      queuedInputs: s.pendingInputs.length,
      isIdle: s.isIdle, processRunning: this.runner.isRunning(), turnError: s.turnError,
      lastNotification: s.events.at(-1), lastNotificationAt: s.lastNotificationAt,
      lastOutputAt: s.lastOutputAt, lastPollError: s.lastPollError,
      stdout: this.runner.getRawLines().slice(-30), stderr: this.runner.getStderrLines().slice(-30)
    };
  }

  public async shutdown(): Promise<void> {
    if (this.unsubscribeNotifications) {
      this.unsubscribeNotifications();
      this.unsubscribeNotifications = null;
    }
    for (const [, s] of this.sessions) {
      s.active = false;
      s.isIdle = true;
      s.activeTurnId = null;
      this.notifyIfQuiescent(s);
    }
    await this.runner.terminate();
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      if (!this.runner.isRunning()) {
        await this.runner.start();
      }
      await this.runner.sendRequest<InitializeResponse>('initialize', {
        clientInfo: { name: 'agent-relay-codex', version: '0.1.0' },
        capabilities: { experimentalApi: true }
      });
      this.initialized = true;
    }
  }

  private notifyIfQuiescent(s: CodexSessionState): void {
    if (s.turnError || !s.active || (!s.startingTurn && !s.pendingInputs.length && s.isIdle && s.activeTurnId === null)) {
      const waiters = s.quiescenceWaiters.splice(0, s.quiescenceWaiters.length);
      for (const waiter of waiters) {
        try {
          waiter();
        } catch {
          // Isolate callback error
        }
      }
    }
  }

  private finishTurn(s: CodexSessionState, turn: TurnCompletedParams['turn']): void {
    s.terminalTurns.set(turn.id, turn);
    if (s.terminalTurns.size > 100) s.terminalTurns.delete(s.terminalTurns.keys().next().value!);
    // A completion can precede the turn/start response. Save it until that
    // response supplies the authoritative ID; never let stale turns finish a new one.
    if (s.startingTurn || s.activeTurnId !== turn.id) return;
    s.activeTurnId = null;
    s.isIdle = true;
    s.turnError = turn.status === 'completed' ? undefined : { status: turn.status, error: turn.error };
    if (!s.turnError && s.active && s.pendingInputs.length) {
      // The controller can enqueue authorization and work before the briefing
      // finishes. Only send the next turn after the current one is terminal.
      void this.startNextTurn(s).catch(() => { /* startNextTurn records the failure */ });
    }
    this.notifyIfQuiescent(s);
  }

  private recordFinalItem(s: CodexSessionState, turnId: string, value: unknown): void {
    const item = value as { id?: string; type?: string; text?: string };
    if (item?.type !== 'agentMessage' || typeof item.text !== 'string') return;
    const key = `${turnId}:${item.id ?? ''}`;
    const previous = s.itemText.get(key) ?? '';
    if (item.text.startsWith(previous)) s.outputChunks.push(item.text.slice(previous.length));
    s.itemText.set(key, item.text);
    s.lastOutputAt = Date.now();
  }

  private setupNotificationHandler(): void {
    this.unsubscribeNotifications = this.runner.onNotification((notif) => {
      const threadId = (notif.params as any)?.threadId;
      if (!threadId) return;
      const sessionId = this.threadToSession.get(threadId);
      if (!sessionId) return;
      const s = this.sessions.get(sessionId);
      if (!s) return;

      this.options.onSessionEvent?.(sessionId,notif);
      s.events.push(notif);
      s.lastNotificationAt = Date.now();
      if (s.events.length > 500) {
        s.events.shift();
      }

      if (notif.method === 'thread/status/changed') {
        const params = notif.params as ThreadStatusChangedParams;
        s.isIdle = params.status.type === 'idle';
        this.notifyIfQuiescent(s);
      } else if (notif.method === 'item/agentMessage/delta') {
        const params = notif.params as ItemDeltaParams;
        if (params.delta) {
          s.outputChunks.push(params.delta);
          const key = `${params.turnId}:${params.itemId ?? ''}`;
          s.itemText.set(key, (s.itemText.get(key) ?? '') + params.delta);
          s.lastOutputAt = Date.now();
        }
      } else if (notif.method === 'item/completed') {
        const params = notif.params as { turnId: string; item: unknown };
        this.recordFinalItem(s, params.turnId, params.item);
      } else if (notif.method === 'turn/completed') {
        const params = notif.params as TurnCompletedParams;
        if (params.turn?.id) this.finishTurn(s, params.turn);
      }
    });
  }
}
