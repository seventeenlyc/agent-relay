import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexAdapter } from '../../packages/adapters/codex/src/codex-adapter.ts';
import { CodexProcessRunner } from '../../packages/adapters/codex/src/runner.ts';

function harness() {
  const runner = new CodexProcessRunner();
  let listener: (event: any) => void = () => {};
  let running = true;
  let turn = 0;
  let onStart = (_id: string) => {};
  let turns: any[] = [];
  const requests: any[] = [];
  runner.isRunning = () => running;
  runner.onNotification = (fn) => { listener = fn; return () => {}; };
  runner.sendRequest = (async (method: string, params: any) => {
    requests.push({ method, params });
    if (method === 'initialize') return {};
    if (method === 'thread/start') return { thread: { id: 'thread' }, model: params.model, modelProvider: 'openai', reasoningEffort: params.config?.model_reasoning_effort, cwd: process.cwd() };
    if (method === 'thread/read') return { thread: { id: 'thread', turns } };
    if (method === 'turn/start') {
      const id = `turn-${++turn}`;
      onStart(id);
      return { turn: { id, status: 'inProgress' } };
    }
    return {};
  }) as typeof runner.sendRequest;
  const adapter = new CodexAdapter({ runner });
  return { adapter, requests, stop: () => { running = false; },
    start: (fn: typeof onStart) => { onStart = fn; },
    snapshot: (value: any[]) => { turns = value; },
    emit: (id: string, status = 'completed', error?: unknown) => listener({ method: 'turn/completed', params: { threadId: 'thread', turn: { id, status, error } } }) };
}

const config = { sessionId: 'session', runId: 'run', model: { provider: 'openai', model: 'gpt-6-luna', effort: 'low' } };

for (const initial of [true, false]) {
  test(`codex lifecycle: completion before start response (${initial ? 'initial' : 'submit'})`, async () => {
    const h = harness();
    h.start(id => h.emit(id));
    await h.adapter.createFresh({ ...config, ...(initial ? { initialPrompt: 'hello' } : {}) });
    if (!initial) await h.adapter.submit('session', 'm', 'hello');
    assert.equal(await h.adapter.awaitQuiescence('session', 40), 'quiescent');
  });
}

test('codex lifecycle: requested model and effort reach thread and every turn', async () => {
  const h = harness();
  h.start(id => h.emit(id));
  await h.adapter.createFresh({ ...config, initialPrompt: 'hello' });
  await h.adapter.submit('session', 'm', 'again');
  assert.equal(h.requests.find(r => r.method === 'thread/start').params.config.model_reasoning_effort, 'low');
  for (const r of h.requests.filter(r => r.method === 'turn/start')) {
    assert.equal(r.params.model, 'gpt-6-luna');
    assert.equal(r.params.effort, 'low');
  }
});

for (const status of ['failed', 'interrupted']) {
  test(`codex lifecycle: ${status} is an error, not successful quiescence`, async () => {
    const h = harness();
    await h.adapter.createFresh(config);
    await h.adapter.submit('session', 'm', 'hello');
    const waiting = h.adapter.awaitQuiescence('session', 100);
    h.emit('turn-1', status, { message: 'provider rejected request' });
    assert.equal(await waiting, 'error');
    assert.match(JSON.stringify(h.adapter.getSessionDiagnostics('session')), /provider rejected request/);
  });
}

test('codex lifecycle: stale completion cannot complete a newer turn', async () => {
  const h = harness();
  await h.adapter.createFresh(config);
  await h.adapter.submit('session', 'm1', 'first');
  h.emit('turn-1');
  await h.adapter.submit('session', 'm2', 'second');
  h.emit('turn-1', 'failed');
  assert.equal(await h.adapter.awaitQuiescence('session', 20), 'timeout');
  h.emit('turn-2');
  assert.equal(await h.adapter.awaitQuiescence('session', 20), 'quiescent');
});

test('codex lifecycle: lost notification reconciles matching turn and output', async () => {
  const h = harness();
  await h.adapter.createFresh(config);
  await h.adapter.submit('session', 'm', 'hello');
  h.snapshot([{ id: 'turn-1', status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text: 'RESULT' }] }]);
  assert.equal(await h.adapter.awaitQuiescence('session', 1200), 'quiescent');
  assert.equal(h.adapter.getSessionOutput('session'), 'RESULT');
});

test('codex lifecycle: crashed process fails promptly and exposes diagnostics', async () => {
  const h = harness();
  await h.adapter.createFresh(config);
  await h.adapter.submit('session', 'm', 'hello');
  h.stop();
  assert.equal(await h.adapter.awaitQuiescence('session', 100), 'error');
  assert.equal(h.adapter.getSessionDiagnostics('session')?.threadId, 'thread');
});

test('codex lifecycle: briefing and authorized unit are delivered as serial turns', async () => {
  const h = harness();
  await h.adapter.createFresh({ ...config, initialPrompt: 'briefing' });
  await h.adapter.authorizeExecution('session', 1, 'token');
  await h.adapter.submit('session', 'unit', 'do work');
  assert.equal(h.requests.filter(r => r.method === 'turn/start').length, 1);
  h.emit('turn-1');
  await Promise.resolve();
  assert.equal(h.requests.filter(r => r.method === 'turn/start').length, 2);
  h.emit('turn-2');
  assert.equal(await h.adapter.awaitQuiescence('session', 50), 'quiescent');
});

test('codex lifecycle: a failed queued turn prevents authorization and work from being sent', async () => {
  const h = harness();
  await h.adapter.createFresh({ ...config, initialPrompt: 'briefing' });
  await h.adapter.authorizeExecution('session', 1, 'token');
  await h.adapter.submit('session', 'unit', 'do work');
  h.emit('turn-1', 'failed', { message: 'upstream error' });
  assert.equal(await h.adapter.awaitQuiescence('session', 50), 'error');
  assert.equal(h.requests.filter(r => r.method === 'turn/start').length, 1);
});
