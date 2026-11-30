import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { RelayDatabase } from '../../packages/controller/src/run/db.ts';
import { RunStore } from '../../packages/controller/src/run/store.ts';
import { CodexSessionMaterializer } from '../../packages/adapters/codex/src/materializer.ts';

const MOCK_CODEX_PATH = fileURLToPath(new URL('../fixtures/mock-codex-app-server.mjs', import.meta.url));
const PLUGIN_PATH = '../../integrations/codex-plugin.mjs';
test('codex plugin: materialize consults live reservations despite stale exit events or terminal state',async()=>{
  const plugin=await import(PLUGIN_PATH);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'relay-materialize-claim-'));
  const old=process.env.AGENT_RELAY_DATA_DIR;process.env.AGENT_RELAY_DATA_DIR=root;
  const db=new RelayDatabase({dbPath:path.join(root,'relay.db')});const store=new RunStore(db);
  try {
    store.insertRun({runId:'resumed',workspaceKey:'workspace',workspacePath:root,goal:'test',state:'RUNNING',unitCount:2,model:{provider:'openai',model:'gpt-6-luna',effort:'low'}});
    store.insertEvent({runId:'resumed',type:'codex_supervisor_claimed',severity:'record',payload:{active:false}});
    db.prepare('INSERT INTO codex_supervisors VALUES(?,?,?,?,?)').run('resumed','workspace','current',process.pid,Date.now());
    const materialize=plugin.getRelayTools().find((t:any)=>t.name==='relay_materialize');
    for(const state of ['RUNNING','COMPLETED']) {
      store.updateRunState('resumed',state as any);
      const result=await materialize.execute({run_id:'resumed'});
      assert.equal(result.applied,false);assert.match(result.error,/exit the supervisor/);
    }
  }finally{db.close();if(old===undefined)delete process.env.AGENT_RELAY_DATA_DIR;else process.env.AGENT_RELAY_DATA_DIR=old;fs.rmSync(root,{recursive:true,force:true});}
});

test('codex plugin: exposes a versioned manifest and runtime factory', async () => {
  const plugin = await import(PLUGIN_PATH);

  assert.deepStrictEqual(plugin.pluginManifest, {
    id: 'agent-relay-codex',
    version: '0.2.0',
    protocolVersion: 1,
    target: 'codex'
  });
  assert.strictEqual(typeof plugin.createRuntime, 'function');
  assert.strictEqual(typeof plugin.apply, 'function');
  assert.strictEqual(typeof plugin.startMcpStdioServer, 'function');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-codex-plugin-'));
  try {
    const runtime = await plugin.createRuntime({
      cwd: process.cwd(),
      dataDir,
      runnerOptions: {
        binPath: process.execPath,
        extraArgsPrefix: [MOCK_CODEX_PATH]
      }
    });

    assert.strictEqual(runtime.adapterName, 'codex');
    assert.strictEqual(runtime.adapter.capabilities().level, 'L3');
    assert.strictEqual(
      runtime.createCoordinator({ stateMachine: {} as any, leaseManager: {} as any, workspaceKey: 'ws', runId: 'run' })
        .constructor.name,
      'CodexHandshakeCoordinator'
    );
    await runtime.shutdown();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('codex plugin: apply registers the observed event bridge and logs only when opted in', async () => {
  const plugin = await import(PLUGIN_PATH);
  const listeners = new Map<string, (session: unknown, event: unknown) => void>();
  plugin.apply({
    on(event: string, listener: (session: unknown, payload: unknown) => void) {
      listeners.set(event, listener);
    }
  });

  assert.strictEqual(listeners.has('session/event'), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-codex-events-'));
  const logPath = path.join(dir, 'events.jsonl');
  const originalLog = process.env.AGENT_RELAY_EVENT_LOG;
  process.env.AGENT_RELAY_EVENT_LOG = logPath;
  try {
    listeners.get('session/event')?.({ id: 'thread-1' }, { method: 'item/completed', text: 'hello' });
    const lines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.strictEqual(lines.length, 1);
    assert.deepStrictEqual(JSON.parse(lines[0]), {
      source: 'codex_event',
      sessionId: 'thread-1',
      event: { method: 'item/completed', text: 'hello' }
    });
  } finally {
    if (originalLog === undefined) delete process.env.AGENT_RELAY_EVENT_LOG;
    else process.env.AGENT_RELAY_EVENT_LOG = originalLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex plugin: apply registers the 8 native relay_* control tools and persists intents to relay.db', async () => {
  const plugin = await import(PLUGIN_PATH);
  const tools = new Map<string, any>();

  plugin.apply({
    on() {},
    inject(deps: string[], cb: (c: any) => void) {
      assert.deepStrictEqual(deps, ['tools']);
      cb({
        tools: {
          register(tool: any) {
            tools.set(tool.name, tool);
          }
        }
      });
    }
  });

  assert.deepStrictEqual(
    [...tools.keys()],
    ['relay_status', 'relay_pause', 'relay_resume', 'relay_stop', 'relay_chain', 'relay_materialize', 'relay_compaction_status', 'relay_compaction_ack']
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-codex-tools-'));
  const prevDataDir = process.env.AGENT_RELAY_DATA_DIR;
  process.env.AGENT_RELAY_DATA_DIR = tmpDir;

  let db: RelayDatabase | null = null;
  try {
    const noDbStatus = await tools.get('relay_status').execute({});
    assert.strictEqual(noDbStatus.found, false);

    const noDbChain = await tools.get('relay_chain').execute({});
    assert.strictEqual(noDbChain.found, false);
    assert.strictEqual(noDbChain.runId, undefined);

    db = new RelayDatabase({ dbPath: path.join(tmpDir, 'relay.db') });
    const store = new RunStore(db);
    store.insertRun({
      runId: 'run-codex-tool-test',
      workspaceKey: 'ws-codex-tool-test',
      workspacePath: tmpDir,
      goal: 'Verify Codex native control tools',
      state: 'RUNNING',
      unitCount: 2,
      model: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'xhigh' }
    });
    store.insertChainLink({
      runId: 'run-codex-tool-test',
      sequence: 1,
      nextSessionId: 'codex-thread-1',
      adapter: 'codex',
      provider: 'openai',
      model: 'gpt-5.6-luna',
      effort: 'xhigh',
      epoch: 1,
      reason: 'initial_spawn'
    });
    db.close();
    db = null;

    const statusOut = await tools.get('relay_status').execute({});
    assert.strictEqual(statusOut.found, true);
    assert.strictEqual(statusOut.runId, 'run-codex-tool-test');
    assert.strictEqual(statusOut.run.state, 'RUNNING');

    const chainOut = await tools.get('relay_chain').execute({});
    assert.strictEqual(chainOut.found, true);
    assert.strictEqual(chainOut.runId, 'run-codex-tool-test');
    assert.strictEqual(chainOut.links.length, 1);
    assert.strictEqual(chainOut.links[0].adapter, 'codex');

    const pauseOut = await tools.get('relay_pause').execute({});
    assert.strictEqual(pauseOut.applied, true);
    assert.strictEqual(pauseOut.watermark, 1);

    const resumeRejected = await tools.get('relay_resume').execute({});
    assert.strictEqual(resumeRejected.applied, false);

    const stopOut = await tools.get('relay_stop').execute({});
    assert.strictEqual(stopOut.applied, true);
    assert.strictEqual(stopOut.watermark, 2);
  } finally {
    if (db) db.close();
    if (prevDataDir === undefined) delete process.env.AGENT_RELAY_DATA_DIR;
    else process.env.AGENT_RELAY_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('codex plugin: unrelated markers and compaction events never start a relay', async () => {
  const {CodexHandoffHook}=await import(PLUGIN_PATH);
  const hook=new CodexHandoffHook({on(){}},{dataDir:fs.mkdtempSync(path.join(os.tmpdir(),'no-managed-run-'))});
  let callbacks=0;hook.onTrigger(()=>callbacks++);
  assert.equal(await hook.processEvent({threadId:'unknown'},{method:'item/completed',params:{item:{type:'agentMessage',text:'HANDOFF_ACK_START'}}}),false);
  assert.equal(await hook.processEvent({threadId:'unknown'},{method:'thread/compacted'}),false);
  assert.equal(callbacks,0);
});

test('codex plugin: CodexSessionMaterializer silently materializes a Codex thread via app-server RPC', async () => {
  const materializer = new CodexSessionMaterializer({
    binPath: process.execPath,
    extraArgsPrefix: [MOCK_CODEX_PATH]
  });

  const result = await materializer.materializeSession({
    workspacePath: process.cwd(),
    title: '🚀 [Relay] Epoch 1: 架构扫描',
    epoch: 1,
    runId: 'run-mat-test',
    model: 'gpt-5.6-luna',
    effort: 'low',
    userMessage: 'echo: MATERIALIZED_OK'
  });

  assert.ok(result.sessionId.startsWith('01a0af-'));
  assert.strictEqual(result.title, '🚀 [Relay] Epoch 1: 架构扫描');
  assert.strictEqual(result.model, 'gpt-5.6-luna');
  assert.strictEqual(result.effort, 'low');
  assert.ok(result.output.includes('MATERIALIZED_OK'));
});

test('codex plugin: startMcpStdioServer responds to initialize and tools/list over JSON-RPC stdio', async () => {
  const plugin = await import(PLUGIN_PATH);
  const input = new PassThrough();
  const output = new PassThrough();
  const responses: any[] = [];

  output.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').trim().split(/\r?\n/)) {
      if (line) responses.push(JSON.parse(line));
    }
  });

  const stopServer = plugin.startMcpStdioServer(input, output);
  try {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');

    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(responses.length, 2);
    assert.strictEqual(responses[0].id, 1);
    assert.strictEqual(responses[0].result.serverInfo.name, 'agent-relay-codex');
    assert.strictEqual(responses[1].id, 2);
    assert.strictEqual(responses[1].result.tools.length, 8);
  } finally {
    stopServer();
  }
});
