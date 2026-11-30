import fs from 'node:fs';
import { CodexAdapter } from '../../packages/adapters/codex/src/codex-adapter.ts';
import { CodexProcessRunner } from '../../packages/adapters/codex/src/runner.ts';

const [workspace, reportPath] = process.argv.slice(2);
if (!workspace || !reportPath) throw new Error('Usage: node --experimental-strip-types probe-shell-window.mjs <workspace> <report.json>');
fs.mkdirSync(workspace, { recursive: true });
const runner = new CodexProcessRunner({ cwd: workspace });
const request = runner.sendRequest.bind(runner);
runner.sendRequest = (method, params, timeout) => request(method,
  method === 'thread/start' ? { ...params, sandbox: 'read-only', approvalPolicy: 'never',
    developerInstructions: 'This is a read-only shell window regression test. Execute only the exact command the user requests, then report its output. Do not inspect other files or run other commands.' } : params, timeout);
const adapter = new CodexAdapter({ runner });
let report = {};
try {
  const session = await adapter.createFresh({ sessionId: 'relay-shell-window-probe', runId: 'relay-shell-window-probe',
    cwd: workspace, model: { provider: 'openai', model: 'gpt-6-luna', effort: 'low' } });
  report.session = session;
  if (session.effectiveModel.model !== 'gpt-6-luna' || session.effectiveModel.effort !== 'low') throw new Error('Model/effort mismatch; no inference started');
  await adapter.submit(session.sessionId, 'probe', 'Run exactly one read-only PowerShell command: Write-Output RELAY_WINDOW_PROBE. Return the command output.');
  report.result = await adapter.awaitQuiescence(session.sessionId, 120000);
  report.output = adapter.getSessionOutput(session.sessionId);
  report.events = adapter.getSessionEvents(session.sessionId);
  report.diagnostics = adapter.getSessionDiagnostics(session.sessionId);
  process.exitCode = report.result === 'quiescent' && report.output.includes('RELAY_WINDOW_PROBE') ? 0 : 1;
} catch (error) {
  report.error = error.stack;
  process.exitCode = 1;
} finally {
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ model: report.session?.effectiveModel, result: report.result, output: report.output, error: report.error }));
  await adapter.shutdown();
}
