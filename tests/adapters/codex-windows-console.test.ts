import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { CodexProcessRunner } from '../../packages/adapters/codex/src/runner.ts';

test('codex Windows: ordinary PowerShell descendants inherit a hidden console', { skip: process.platform !== 'win32' }, async () => {
  const runner = new CodexProcessRunner({ binPath: process.execPath,
    extraArgsPrefix: [fileURLToPath(new URL('../fixtures/console-child-server.mjs', import.meta.url))] });
  try {
    await runner.start();
    const result = await runner.sendRequest<{ visible: boolean }>('probe');
    assert.equal(result.visible, false, 'windowsHide on the parent alone must not leave visible descendant consoles');
  } finally { await runner.terminate(); }
});
