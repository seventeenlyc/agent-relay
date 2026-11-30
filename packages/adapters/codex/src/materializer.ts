import fs from 'node:fs';
import path from 'node:path';
import { findSessionJsonlFile, syncSessionToPrimaryHome, type SessionSyncResult } from './session-sync.ts';
export { findSessionJsonlFile } from './session-sync.ts';
import { CodexProcessRunner, resolveCodexExecutable, type CodexProcessRunnerOptions } from './runner.ts';
import type {
  InitializeResponse,
  ThreadStartResponse,
  TurnStartResponse,
  TurnCompletedParams
} from './types.ts';

export interface CodexMaterializeSessionOptions {
  workspacePath: string;
  title: string;
  epoch: number;
  runId: string;
  userMessage?: string;
  handoffInfo?: Record<string, unknown>;
  model?: string;
  effort?: string;
  ephemeral?: boolean;
  waitForCompletion?: boolean;
  timeoutMs?: number;
  binPath?: string;
  extraArgsPrefix?: string[];
  runner?: CodexProcessRunner;
  isolateCodexHome?: boolean;
  onThreadStarted?: (info: { threadId: string; sessionId: string }) => void | Promise<void>;
}

export interface CodexMaterializeSessionResult {
  sessionId: string;
  threadId: string;
  title: string;
  model: string;
  effort: string;
  output: string;
  sessionFilePath: string | null;
  outcome: { status: 'completed' | 'failed' | 'interrupted' | 'timeout' | 'transport_error'; threadId: string; turnId: string; error?: unknown };
  sync: SessionSyncResult;
}

export { getCodexHome, readCodexConfigDefaults } from './environment.ts';
import {getCodexHome,readCodexConfigDefaults,prepareCodexEnvironment} from './environment.ts';

export { resolveCodexExecutable } from './runner.ts';

export class CodexSessionMaterializer {
  private readonly defaultOptions: CodexProcessRunnerOptions;

  constructor(options: CodexProcessRunnerOptions = {}) {
    this.defaultOptions = options;
  }

  /**
   * Materialize a real Codex CLI session via `codex app-server --stdio`:
   * 1. Prepares an isolated CODEX_HOME + local OpenSSL HTTP->HTTPS bridge so nested
   *    executions inside Codex's Windows sandbox never stall on `state_5.sqlite` locks
   *    or Windows `schannel` `SEC_E_NO_CREDENTIALS` errors
   * 2. Starts/connects to Codex app-server silently (`windowsHide: true`, zero console popup)
   * 3. Calls `thread/start` (`ephemeral: false` by default) and `thread/name/set`
   * 4. Dispatches the Epoch prompt via `turn/start` and waits for completion
   * 5. Syncs the resulting `.jsonl` session file, `state_5.sqlite`, `thread_history_1.sqlite`,
   *    and compatible session metadata back to the primary home; retain originals on failure
   */
  public async materializeSession(
    options: CodexMaterializeSessionOptions
  ): Promise<CodexMaterializeSessionResult> {
    if (options.waitForCompletion === false) throw new Error('Background execution requires the persistent relay controller');
    let result: CodexMaterializeSessionResult | undefined;
    const workspacePath = path.resolve(options.workspacePath || process.cwd());
    const primaryCodexHome = this.defaultOptions.env?.CODEX_HOME ?? getCodexHome();
    const defaults = readCodexConfigDefaults(primaryCodexHome);
    const targetModel = options.model || process.env.CODEX_RELAY_MODEL || defaults.model;
    const targetEffort = options.effort || process.env.CODEX_RELAY_EFFORT || defaults.effort;
    const timeoutMs = options.timeoutMs ?? 180_000;
    const waitForCompletion = options.waitForCompletion ?? true;

    const ownsRunner = !options.runner;
    const hasCustomPrefix = Boolean(options.extraArgsPrefix || this.defaultOptions.extraArgsPrefix);
    const shouldIsolate = options.isolateCodexHome ?? (ownsRunner && !hasCustomPrefix);

    const environment=await prepareCodexEnvironment(primaryCodexHome,shouldIsolate);
    const isolatedHome=shouldIsolate?environment.home:null;
    const effectiveCodexHome=environment.home;
    const resolvedBin = resolveCodexExecutable(options.binPath ?? this.defaultOptions.binPath);
    let runner:CodexProcessRunner;
    try {runner =
      options.runner ??
      new CodexProcessRunner({
        ...this.defaultOptions,
        ...(resolvedBin ? { binPath: resolvedBin } : {}),
        ...(options.extraArgsPrefix ? { extraArgsPrefix: options.extraArgsPrefix } : {}),
        cwd: workspacePath,
        env: {
          ...this.defaultOptions.env,
          ...(isolatedHome ? { CODEX_HOME: isolatedHome } : {})
        }
      });}catch(error){await environment.close(true);throw error;}

    const outputChunks: string[] = [];
    const itemText = new Map<string, string>();
    let activeTurnId: string | null = null;
    let targetThreadId: string | null = null;
    let turnCompletedResolve: (() => void) | null = null;
    const completedTurnIds = new Map<string, TurnStartResponse['turn']>();

    const recordFinalItem = (turnId: string, value: unknown) => {
      const item = value as {
        id?: string;
        type?: string;
        text?: string;
        content?: Array<{ type?: string; text?: string }>;
      };
      if (!item) return;
      let text: string | undefined;
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        text = item.text;
      } else if (
        (item.type === 'AgentMessage' || item.type === 'agentMessage') &&
        Array.isArray(item.content)
      ) {
        text = item.content
          .map((c) => (typeof c?.text === 'string' ? c.text : ''))
          .join('');
      }
      if (!text) return;
      const key = `${turnId}:${item.id ?? ''}`;
      const previous = itemText.get(key) ?? '';
      if (text.startsWith(previous)) {
        outputChunks.push(text.slice(previous.length));
      }
      itemText.set(key, text);
    };

    const unsubscribe = runner.onNotification((notif) => {
      const params = (notif.params ?? {}) as Record<string, any>;
      if (targetThreadId && params.threadId && params.threadId !== targetThreadId) {
        return;
      }
      if (notif.method === 'item/agentMessage/delta') {
        if (typeof params.delta === 'string' && params.delta) {
          outputChunks.push(params.delta);
          const key = `${params.turnId ?? ''}:${params.itemId ?? ''}`;
          itemText.set(key, (itemText.get(key) ?? '') + params.delta);
        }
      } else if (notif.method === 'item/completed') {
        recordFinalItem(String(params.turnId ?? ''), params.item);
      } else if (notif.method === 'turn/completed') {
        const turn = (params as TurnCompletedParams).turn;
        if (turn?.id) {
          completedTurnIds.set(turn.id, turn as TurnStartResponse['turn']);
          if (!activeTurnId || turn.id === activeTurnId) {
            turnCompletedResolve?.();
          }
        }
      }
    });

    try {
      if (!runner.isRunning()) {
        await runner.start();
      }

      await runner.sendRequest<InitializeResponse>('initialize', {
        clientInfo: { name: 'agent-relay-codex', version: '0.1.0' },
        capabilities: { experimentalApi: true }
      });

      const threadRes = await runner.sendRequest<ThreadStartResponse>('thread/start', {
        cwd: workspacePath,
        model: targetModel,
        config: {
          model_reasoning_effort: targetEffort
        },
        ephemeral: Boolean(options.ephemeral)
      });

      const threadId = threadRes.thread.id;
      const sessionId = threadRes.thread.sessionId || threadId;
      targetThreadId = threadId;

      try {
        await runner.sendRequest('thread/name/set', {
          threadId,
          name: options.title
        });
      } catch {
        // Ignore if server does not support thread/name/set
      }

      if (typeof options.onThreadStarted === 'function') {
        await options.onThreadStarted({ threadId, sessionId });
      }

      const bodyPrompt =
        options.userMessage ??
        `【Agent Relay 任务执行】\n运行 ID: ${options.runId}\n当前 Epoch: ${options.epoch}\n交接目标: ${options.title}\n\n${
          options.handoffInfo
            ? '交接信息:\n```json\n' + JSON.stringify(options.handoffInfo, null, 2) + '\n```'
            : ''
        }`;
      const promptText = `${options.title}\n\n${bodyPrompt}`;

      const turnDonePromise = new Promise<void>((resolve) => {
        turnCompletedResolve = resolve;
      });

      const turnRes = await runner.sendRequest<TurnStartResponse>('turn/start', {
        threadId,
        model: threadRes.model || targetModel,
        effort: threadRes.reasoningEffort || targetEffort,
        input: [
          {
            type: 'text',
            text: promptText
          }
        ]
      });

      activeTurnId = turnRes.turn.id;
      if (turnRes.turn.status !== 'inProgress') completedTurnIds.set(activeTurnId, turnRes.turn);
      if (completedTurnIds.has(activeTurnId)) {
        turnCompletedResolve?.();
      }

      let status: CodexMaterializeSessionResult['outcome']['status'] = 'timeout';
      if (waitForCompletion) {
        status = await this.waitForTurnCompletion(
          runner,
          threadId,
          activeTurnId,
          turnDonePromise,
          recordFinalItem,
          completedTurnIds,
          timeoutMs
        );
      }

      const sync = syncSessionToPrimaryHome(effectiveCodexHome, primaryCodexHome, threadId, workspacePath, options.title);
      const sessionFilePath = sync.sessionFilePath;
      let finalOutput = outputChunks.join('').trim();
      if (sessionFilePath && fs.existsSync(sessionFilePath)) {
        try {
          const lines = fs.readFileSync(sessionFilePath, 'utf8').trim().split(/\r?\n/);
          const assistantMessages: string[] = [];
          for (const line of lines) {
            if (!line.trim()) continue;
            const entry = JSON.parse(line);
            if (entry?.type === 'response_item' && entry?.payload?.type === 'message' && entry?.payload?.role === 'assistant') {
              const parts = Array.isArray(entry.payload.content)
                ? entry.payload.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
                : '';
              if (parts.trim()) assistantMessages.push(parts.trim());
            }
          }
          if (assistantMessages.length > 0) {
            finalOutput = assistantMessages[assistantMessages.length - 1];
          }
        } catch {}
      }

      result = {
        sessionId,
        threadId,
        title: options.title,
        model: threadRes.model || targetModel,
        effort: threadRes.reasoningEffort || targetEffort,
        output: finalOutput,
        sessionFilePath,
        outcome: {status, threadId, turnId: activeTurnId, error: completedTurnIds.get(activeTurnId)?.error},
        sync
      };
      return result;
    } finally {
      unsubscribe();
      if (ownsRunner) {
        await runner.terminate();
      }
      if (targetThreadId) {
        try {
          const finalSync = syncSessionToPrimaryHome(effectiveCodexHome, primaryCodexHome, targetThreadId, workspacePath, options.title);
          if (result) {result.sync = finalSync; result.sessionFilePath = finalSync.sessionFilePath;}
        } catch {}
      }
      await environment.close(Boolean(result?.sync.durableCopyVerified && result?.sync.visibilityVerified));
    }
  }

  private async waitForTurnCompletion(
    runner: CodexProcessRunner,
    threadId: string,
    turnId: string,
    turnDonePromise: Promise<void>,
    recordFinalItem: (turnId: string, item: unknown) => void,
    terminalTurns: Map<string, TurnStartResponse['turn']>,
    timeoutMs: number
  ): Promise<CodexMaterializeSessionResult['outcome']['status']> {
    let settled = false;
    let polling = false;
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;

    return new Promise<CodexMaterializeSessionResult['outcome']['status']>((resolve) => {
      const finish = (status: CodexMaterializeSessionResult['outcome']['status']) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(pollTimer);
        resolve(status);
      };

      void turnDonePromise.then(() => { const turn = terminalTurns.get(turnId); if (turn && turn.status !== 'inProgress') finish(turn.status); });

      const timer = setTimeout(() => finish(runner.isRunning() ? 'timeout' : 'transport_error'), timeoutMs);
      const pollTimer = setInterval(async () => {
        if (settled || polling) return;
        if (!runner.isRunning()) {finish('transport_error');return;}

        polling = true;
        try {
          const snapshot = await runner.sendRequest<{ thread: { turns?: Array<TurnStartResponse['turn']> } }>(
            'thread/read',
            { threadId, includeTurns: true },
            Math.max(1, Math.min(2000, deadline - Date.now()))
          );
          const turn = snapshot.thread.turns?.find((t) => t.id === turnId);
          const isTerminalStatus =
            turn?.status === 'completed' || turn?.status === 'failed' || turn?.status === 'interrupted';
          if (turn && isTerminalStatus) {
            terminalTurns.set(turnId, turn);
            for (const item of turn.items ?? []) {
              recordFinalItem(turnId, item);
            }
            finish(turn.status as 'completed' | 'failed' | 'interrupted');
          }
        } catch {
          // Ignore transient poll errors (e.g. before first turn materialization)
        } finally {
          polling = false;
        }
      }, 100);
    });
  }
}
