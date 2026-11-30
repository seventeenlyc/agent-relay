import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function sanitizeNestedClaudeEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET',
    'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_PID']) delete env[key];
  return env;
}

export function resolveClaudeExecutable(customBinPath) {
  const explicit = customBinPath?.trim() || process.env.CLAUDE_BIN_PATH?.trim();
  if (explicit) return path.resolve(explicit);
  if (process.platform !== 'win32') return 'claude';
  const local = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  return fs.existsSync(local) ? local : 'claude.exe';
}

export function resolveClaudeProjectSlug(workspace) {
  return path.resolve(workspace).replace(/[^a-zA-Z0-9]/g, '-');
}

export function resolveClaudeSessionFilePath(workspace, sessionId) {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
    'projects', resolveClaudeProjectSlug(workspace), sessionId + '.jsonl');
}

export class ClaudeSessionMaterializer {
  constructor(options = {}) { this.defaults = options; }

  async materializeSession(options) {
    const workspace = path.resolve(options.workspacePath || process.cwd());
    const sessionId = options.sessionId || randomUUID();
    const binary = resolveClaudeExecutable(options.binPath || this.defaults.binPath);
    const args = [...(options.extraArgsPrefix || this.defaults.extraArgsPrefix || []),
      '-p', '--output-format', 'json', '--session-id', sessionId, '--name', options.title];
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--effort', options.effort);
    if (options.bare) args.push('--bare');
    if (options.noPersistence) args.push('--no-session-persistence');
    args.push('--', options.userMessage || options.title);
    const env = sanitizeNestedClaudeEnv();
    const sessionFilePath = resolveClaudeSessionFilePath(workspace, sessionId);
    options.onSessionStarted?.({ sessionId, sessionFilePath });
    let stdout;
    try {
      ({ stdout } = await run(binary, args, { cwd: workspace, env, windowsHide: true,
        encoding: 'utf8', timeout: options.timeoutMs || 120000, maxBuffer: 16 * 1024 * 1024 }));
    } catch (error) {
      throw new Error(`Claude session ${sessionId} failed (${error.signal || error.code || 'launch error'})`);
    }
    const result = JSON.parse(stdout);
    if (result.session_id !== sessionId || result.is_error || result.subtype !== 'success') {
      throw new Error(`Claude did not complete session ${sessionId}: ${result.subtype}`);
    }
    return { sessionId, threadId: sessionId, title: options.title, output: result.result,
      model: Object.keys(result.modelUsage || {})[0] || options.model, effort: options.effort,
      sessionFilePath: fs.existsSync(sessionFilePath) ? sessionFilePath : null };
  }
}
