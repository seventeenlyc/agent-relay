import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexProcessRunner } from '../../packages/adapters/codex/src/runner.ts';

test('Windows dispatcher follows the first Codex CLI on PATH through its npm shim', { skip: process.platform !== 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cli-path-'));
  const npm = path.join(root, 'npm');
  const desktop = path.join(root, 'desktop');
  const triple = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const cli = path.join(npm, 'node_modules/@openai/codex/node_modules/@openai', 'codex-win32-' + process.arch,
    'vendor', triple + '-pc-windows-msvc', 'bin/codex.exe');
  const previousPath = process.env.PATH;
  const override = process.env.CODEX_BIN_PATH;
  let runner: CodexProcessRunner | undefined;
  try {
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.mkdirSync(desktop);
    fs.writeFileSync(path.join(npm, 'codex.cmd'), '');
    fs.copyFileSync(process.execPath, cli);
    fs.copyFileSync(process.execPath, path.join(desktop, 'codex.exe'));
    process.env.PATH = [npm, desktop, previousPath].join(path.delimiter);
    delete process.env.CODEX_BIN_PATH;
    const probe = "require('readline').createInterface({input:process.stdin}).on('line', line => console.log(JSON.stringify({id:JSON.parse(line).id,result:process.execPath})))";
    runner = new CodexProcessRunner({ extraArgsPrefix: ['-e', probe] });
    await runner.start();
    assert.equal(await runner.sendRequest('probe'), cli);
  } finally {
    await runner?.terminate();
    process.env.PATH = previousPath;
    if (override !== undefined) process.env.CODEX_BIN_PATH = override;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
