import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const pkg = fileURLToPath(new URL('../../integrations/codex-package/', import.meta.url));
const entry = path.join(pkg, 'hooks', 'compaction-handoff.mjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay compact 中文 '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const transcript = path.join(root, 'source.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'source' } }) + '\n');
  const input = { session_id: 'source', transcript_path: transcript, cwd: root, model: 'test-model', turn_id: 'same-turn' };
  const env = { ...process.env, CODEX_HOME: root, PLUGIN_ROOT: pkg, AGENT_RELAY_COMPACTION_DIR: path.join(root, 'state') };
  delete env.NODE_TEST_CONTEXT;
  delete env.AGENT_RELAY_COMPACTION_LIMIT;
  function cli(args = [], data = input, extraEnv = {}) {
    const r = spawnSync(process.execPath, [entry, ...args], {
      input: JSON.stringify(data), encoding: 'utf8', windowsHide: true, env: { ...env, ...extraEnv }, cwd: root,
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  }
  function compact(n) {
    fs.appendFileSync(transcript, JSON.stringify({ timestamp: '2026-10-18T00:00:0' + n + 'Z',
      type: 'compacted', payload: { message: '用户目标：完成迁移。已写 stage1.txt；还需验证 stage2。压缩 ' + n } }) + '\n');
    return cli([], { ...input, hook_event_name: 'PostCompact', trigger: n % 2 ? 'auto' : 'manual' });
  }
  const status = () => cli(['--status'], input);
  return { root, transcript, input, env, cli, compact, status };
}

test('plugin registers native completion, continuation and stop hooks', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pkg, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.equal(typeof manifest.hooks, 'string');
  const hooks = JSON.parse(fs.readFileSync(path.join(pkg, manifest.hooks), 'utf8')).hooks;
  for (const name of ['PostCompact', 'SessionStart', 'Stop']) assert.ok(hooks[name]?.length, name);
});
test('compaction status rejects missing or invalid transcript identity',async t=>{
  const f=fixture(t);const {compactionStatus}=await import('../../packages/adapters/codex/src/compaction-handoff.ts');
  for(const transcript_path of [undefined,0,''])assert.throws(()=>compactionStatus({session_id:'source',transcript_path},{dataDir:f.env.AGENT_RELAY_COMPACTION_DIR}),/transcript_path/);
});
test('MCP compaction tools reject missing required or incorrectly typed arguments',t=>{
  const f=fixture(t);
  const args=[{source_session_id:'source'},{source_session_id:123,transcript_path:f.transcript},{source_session_id:'source',transcript_path:0},{source_session_id:'source',transcript_path:' '}];
  const input=args.map((arguments_,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,method:'tools/call',params:{name:'relay_compaction_status',arguments:arguments_}})).join('\n')+'\n';
  const r=spawnSync(process.execPath,[path.join(pkg,'lib','index.js'),'--mcp-stdio'],{input,encoding:'utf8',windowsHide:true,env:f.env});
  assert.equal(r.status,0,r.stderr);const replies=r.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies.length,args.length);for(const reply of replies)assert.equal(reply.error?.code,-32602,JSON.stringify(reply));
});
test('runtime factory marks its actual worker process as managed',async t=>{
  const f=fixture(t);const log=path.join(f.root,'environment.json');const probe=path.join(f.root,'env-probe.mjs');
  const fixtureUrl=new URL('../fixtures/mock-codex-app-server.mjs',import.meta.url).href;
  fs.writeFileSync(probe,`import fs from 'node:fs';fs.writeFileSync(process.env.RELAY_ENV_LOG,JSON.stringify({managed:process.env.AGENT_RELAY_MANAGED_RUN??null}));await import(${JSON.stringify(fixtureUrl)});`);
  const {createRuntime}=await import('../../packages/adapters/codex/src/plugin.ts');
  const runtime=await createRuntime({cwd:f.root,dataDir:path.join(f.root,'runtime'),runnerOptions:{binPath:process.execPath,extraArgsPrefix:[probe],env:{CODEX_HOME:f.root,RELAY_ENV_LOG:log}}});
  try{await runtime.adapter.createFresh({runId:'managed-factory',cwd:f.root,readOnly:true,model:{provider:'openai',model:'gpt-6-luna',effort:'low'}});assert.ok(JSON.parse(fs.readFileSync(log,'utf8')).managed);}finally{await runtime.shutdown();}
});
test('managed pipeline workers never request a competing native chat handoff',t=>{
  const f=fixture(t);
  fs.appendFileSync(f.transcript,JSON.stringify({type:'compacted',payload:{message:'managed unit'}})+'\n');
  const result=f.cli([],{...f.input,hook_event_name:'PostCompact',trigger:'auto'},{AGENT_RELAY_MANAGED_RUN:'owned-run'});
  assert.deepEqual(result,{});assert.equal(f.status().compactionCount,0);
});
test('pending hook instructions require explicit user intent before creating a chat',t=>{
  const f=fixture(t);[1,2,3].forEach(f.compact);
  const output=f.cli([],{...f.input,hook_event_name:'SessionStart',source:'compact'}).hookSpecificOutput.additionalContext;
  assert.match(output,/Installation alone does not authorize/);
  assert.match(output,/If the user explicitly requested a new chat/);
});

test('third completed compaction requests a fresh native chat and survives separate hook processes', t => {
  const f = fixture(t);
  for (const n of [1, 2]) {
    f.compact(n);
    assert.equal(f.status().compactionCount, n);
    assert.equal(f.status().status, 'counting');
    assert.deepEqual(f.cli([], { ...f.input, hook_event_name: 'SessionStart', source: 'compact' }), {});
  }
  f.compact(3);
  const state = f.status();
  assert.equal(state.compactionCount, 3);
  assert.equal(state.threshold, 3);
  assert.equal(state.status, 'pending');
  const packet = JSON.parse(fs.readFileSync(state.packetPath, 'utf8'));
  assert.match(packet.compactionSummary, /stage1.txt/);
  assert.equal(packet.cwd, f.root);
  assert.equal(packet.sourceSessionId, 'source');
  const continuation = f.cli([], { ...f.input, hook_event_name: 'SessionStart', source: 'compact' });
  assert.equal(continuation.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(continuation.hookSpecificOutput.additionalContext, /create_thread/);
  assert.match(continuation.hookSpecificOutput.additionalContext, /relay_compaction_ack/);
  assert.match(continuation.hookSpecificOutput.additionalContext, new RegExp(state.requestId));
});

test('pre-compaction, duplicate completion and resume do not inflate the completed count', t => {
  const f = fixture(t);
  f.cli([], { ...f.input, hook_event_name: 'PreCompact', trigger: 'auto' });
  f.compact(1);
  f.cli([], { ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' });
  f.cli([], { ...f.input, hook_event_name: 'SessionStart', source: 'resume' });
  assert.equal(f.status().compactionCount, 1);
  f.compact(2);
  assert.equal(f.status().compactionCount, 2, 'different compactions within one turn count independently');
});

test('pending handoff is stable across further compactions and cannot be mistaken for completion', t => {
  const f = fixture(t);
  [1, 2, 3].forEach(f.compact);
  const request = f.status().requestId;
  f.compact(4);
  assert.equal(f.status().requestId, request);
  assert.equal(f.status().status, 'pending');
  assert.match(f.cli([], { ...f.input, hook_event_name: 'Stop', stop_hook_active: false }).reason, /create_thread/);
  const stopped = f.cli([], { ...f.input, hook_event_name: 'Stop', stop_hook_active: true });
  assert.equal(stopped.continue, false);
  assert.match(stopped.systemMessage, /pending/i);
});

test('new or forked transcripts begin at zero even when they share a root session id', t => {
  const f = fixture(t);
  [1, 2, 3].forEach(f.compact);
  const child = path.join(f.root, 'child.jsonl');
  fs.copyFileSync(f.transcript, child);
  const input = { ...f.input, transcript_path: child, hook_event_name: 'SessionStart', source: 'fork' };
  assert.deepEqual(f.cli([], input), {});
  assert.equal(f.cli(['--status'], input).compactionCount, 0);
});

test('threshold is configurable and malformed threshold does not silently change policy', t => {
  const f = fixture(t);
  f.compact(1);
  f.cli([], { ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' }, { AGENT_RELAY_COMPACTION_LIMIT: '2' });
  fs.appendFileSync(f.transcript, JSON.stringify({ timestamp: 'later', type: 'compacted', payload: { message: 'next' } }) + '\n');
  f.cli([], { ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' }, { AGENT_RELAY_COMPACTION_LIMIT: '2' });
  assert.equal(f.status().status, 'pending');
  for (const limit of ['0', '-1', '1.2', '3junk']) {
    const r = spawnSync(process.execPath, [entry], { input: JSON.stringify({ ...f.input, hook_event_name: 'PostCompact' }),
      encoding: 'utf8', env: { ...f.env, AGENT_RELAY_COMPACTION_LIMIT: limit }, windowsHide: true });
    assert.notEqual(r.status, 0, limit);
  }
});

test('a missing or unrecognized transcript cannot fabricate successful compactions', t => {
  const f = fixture(t);
  const result = f.cli([], { ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' });
  assert.match(result.systemMessage, /compaction|transcript/i);
  assert.equal(f.status().compactionCount, 0);
});

test('acknowledgement records the caller-provided target id, is idempotent and stops the old session', async t => {
  const f = fixture(t);
  [1, 2, 3].forEach(f.compact);
  const mod = await import('../../integrations/codex-package/lib/compaction-handoff.js');
  const tools = mod.createCompactionTools({ dataDir: f.env.AGENT_RELAY_COMPACTION_DIR });
  const ack = tools.find(x => x.name === 'relay_compaction_ack');
  const state = f.status();
  await assert.rejects(async () => ack.execute({ request_id: state.requestId, source_session_id: 'wrong', target_thread_id: 'child' }));
  await assert.rejects(async () => ack.execute({ request_id: state.requestId, source_session_id: 'source', target_thread_id: 'source' }));
  const args = { request_id: state.requestId, source_session_id: 'source', target_thread_id: 'native-child' };
  assert.equal((await ack.execute(args)).acknowledged, true);
  assert.equal((await ack.execute(args)).targetThreadId, 'native-child');
  assert.equal(f.status().status, 'handed_off');
  const result = f.cli([], { ...f.input, hook_event_name: 'SessionStart', source: 'resume' });
  assert.equal(result.continue, false);
  assert.match(result.stopReason, /native-child/);
});

test('packaged hook command runs from a different cwd with a Unicode plugin path', t => {
  const f = fixture(t);
  f.compact(1);
  const config = JSON.parse(fs.readFileSync(path.join(pkg, 'hooks', 'hooks.json'), 'utf8'));
  const command = config.hooks.PostCompact[0].hooks[0].command;
  const r = spawnSync(command, { input: JSON.stringify({ ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' }),
    shell: true, windowsHide: true, cwd: f.root, encoding: 'utf8', env: f.env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {});
  assert.equal(f.status().compactionCount, 1);
});

test('packaged MCP exposes acknowledgement schema and shares hook state outside the repo', t => {
  const f = fixture(t);
  [1, 2, 3].forEach(f.compact);
  const state = f.status();
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'relay_compaction_ack', arguments: {
      request_id: state.requestId, source_session_id: 'source', target_thread_id: 'new-native-thread',
    } } },
  ];
  const r = spawnSync(process.execPath, [path.join(pkg, 'lib', 'index.js'), '--mcp-stdio'], {
    input: requests.map(x => JSON.stringify(x)).join('\n') + '\n', cwd: f.root,
    encoding: 'utf8', windowsHide: true, env: f.env,
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split(/\r?\n/).map(x => JSON.parse(x));
  const ack = lines.find(x => x.id === 1).result.tools.find(x => x.name === 'relay_compaction_ack');
  assert.deepEqual(ack.inputSchema.required, ['request_id', 'source_session_id', 'target_thread_id']);
  assert.equal(JSON.parse(lines.find(x => x.id === 2).result.content[0].text).targetThreadId, 'new-native-thread');
  assert.equal(f.status().status, 'handed_off');
});


test('alternate representations of one compaction do not change its durable identity', t => {
  const f = fixture(t);
  f.compact(1);
  fs.appendFileSync(f.transcript, JSON.stringify({ timestamp: 'later', type: 'event_msg', payload: { type: 'context_compacted' } }) + '\n');
  f.cli([], { ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' });
  assert.equal(f.status().compactionCount, 1);
  fs.appendFileSync(f.transcript, JSON.stringify({ type: 'response_item', payload: { type: 'compaction', encrypted_content: 'opaque' } }) + '\n');
  f.cli([], { ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' });
  assert.equal(f.status().compactionCount, 1);
  f.compact(2);
  assert.equal(f.status().compactionCount, 2);
});


test('a canonical checkpoint larger than the tail window is still counted', t => {
  const f = fixture(t);
  fs.appendFileSync(f.transcript, JSON.stringify({ timestamp: '2026-10-18T01:00:00Z', type: 'compacted', payload: {
    message: 'large checkpoint summary', replacement_history: [{ type: 'message', content: 'x'.repeat(5 * 1024 * 1024) }],
  } }) + '\n');
  f.cli([], { ...f.input, hook_event_name: 'PostCompact', trigger: 'auto' });
  assert.equal(f.status().compactionCount, 1);
  assert.equal(f.status().status, 'counting');
});
