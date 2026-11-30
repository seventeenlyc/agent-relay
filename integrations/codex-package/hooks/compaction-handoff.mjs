#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { handleCompactionHook, compactionStatus } from '../lib/compaction-handoff.js';

export async function runCli() {
  try {
    let text = '';
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.length > 1024 * 1024) throw new Error('Hook input is too large');
    }
    const input = JSON.parse(text);
    const result = process.argv.includes('--status') ? compactionStatus(input) : handleCompactionHook(input);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await runCli();
