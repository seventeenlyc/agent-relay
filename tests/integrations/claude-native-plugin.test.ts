import test from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeSessionMaterializer } from '../../integrations/claude-package/lib/materializer.js';

test('a failed native Claude process cannot report a completed handoff', async () => {
  const worker = new ClaudeSessionMaterializer({
    binPath: process.execPath,
    extraArgsPrefix: ['-e', 'process.exit(7)', '--']
  });
  await assert.rejects(worker.materializeSession({
    title: 'failed-start', runId: 'test', epoch: 1, noPersistence: true
  }), /7/);
});
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getRelayTools } from '../../integrations/claude-package/lib/index.js';
import { ClaudeRelayDispatcher } from '../../integrations/claude-package/skills/handoff/scripts/dispatch.mjs';

test('the MCP pause intent holds the next Claude stage until resume', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-relay-controls-'));
  const previous = process.env.AGENT_RELAY_DATA_DIR;
  process.env.AGENT_RELAY_DATA_DIR = root;
  const tools = Object.fromEntries(getRelayTools().map(tool => [tool.name, tool]));
  const args = { run_id: 'pause-roundtrip' };
  const started = [];
  t.mock.method(ClaudeSessionMaterializer.prototype, 'materializeSession', async options => {
    started.push(options.epoch);
    const sessionId = 'fixture-' + options.epoch;
    options.onSessionStarted({ sessionId });
    if (options.epoch === 1) assert.equal((await tools.relay_pause.execute(args)).applied, true);
    return { sessionId, output: `HANDOFF_ACK_START Epoch${options.epoch}_DONE HANDOFF_ACK_END` };
  });
  const run = new ClaudeRelayDispatcher(root).runPipeline(['one', 'two'], args.run_id);
  try {
    let state;
    for (let i = 0; i < 30; i++) {
      state = (await tools.relay_status.execute(args)).run.state;
      if (state !== 'RUNNING') break;
      await delay(30);
    }
    assert.equal(state, 'PAUSED');
    assert.deepEqual(started, [1]);
    assert.equal((await tools.relay_resume.execute(args)).applied, true);
    assert.equal((await run).state, 'COMPLETED');
    assert.deepEqual(started, [1, 2]);
  } finally {
    await tools.relay_stop.execute(args);
    await run.catch(() => {});
    if (previous === undefined) delete process.env.AGENT_RELAY_DATA_DIR;
    else process.env.AGENT_RELAY_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('status during first-time database initialization reports that the run is not yet present', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-relay-initializing-'));
  const previous = process.env.AGENT_RELAY_DATA_DIR;
  process.env.AGENT_RELAY_DATA_DIR = root;
  const db = new DatabaseSync(path.join(root, 'relay.db'));
  try {
    const status = await getRelayTools().find(tool => tool.name === 'relay_status').execute({run_id:'boot'});
    assert.equal(status.found, false);
  } finally {
    db.close();
    if(previous === undefined) delete process.env.AGENT_RELAY_DATA_DIR;
    else process.env.AGENT_RELAY_DATA_DIR = previous;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
