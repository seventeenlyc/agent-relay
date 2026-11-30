import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const digest = value => createHash('sha256').update(value).digest('hex');
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function settings(options = {}) {
  const raw = options.threshold ?? process.env.AGENT_RELAY_COMPACTION_LIMIT ?? '3';
  if (!/^[1-9][0-9]*$/.test(String(raw)) || !Number.isSafeInteger(Number(raw)) || Number(raw) > 1000) {
    throw new Error('AGENT_RELAY_COMPACTION_LIMIT must be an integer between 1 and 1000');
  }
  return {
    threshold: Number(raw),
    dataDir: path.resolve(options.dataDir ?? process.env.AGENT_RELAY_COMPACTION_DIR
      ?? path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'agent-relay', 'compaction')),
  };
}

function sessionKey(input) {
  if (!nonempty(input.session_id)) throw new Error('Missing hook session_id');
  if (!nonempty(input.transcript_path)) throw new Error('Missing hook transcript_path');
  const transcript = path.resolve(input.transcript_path);
  return digest(JSON.stringify([input.session_id, process.platform === 'win32' ? transcript.toLowerCase() : transcript]));
}

function withStore(options, fn) {
  const config = settings(options);
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(config.dataDir, 'compaction.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    db.exec(`CREATE TABLE IF NOT EXISTS compaction_sessions (
      session_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, transcript_path TEXT,
      cwd TEXT NOT NULL, compaction_count INTEGER NOT NULL, threshold INTEGER NOT NULL,
      status TEXT NOT NULL, request_id TEXT UNIQUE, packet_path TEXT, target_thread_id TEXT,
      updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS compaction_events (
        session_key TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY (session_key, event_id));`);
    return fn(db, config);
  } finally { db.close(); }
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

/** Transcript parsing is deliberately isolated: Codex does not promise a stable transcript format. */
export function readCompactionEvidence(file) {
  if (!nonempty(file)) throw new Error('PostCompact has no transcript_path; no compaction was counted');
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const size = fs.fstatSync(fd).size;
    let start = Math.max(0, size - 4 * 1024 * 1024);
    // A checkpoint embeds replacement_history and may itself exceed the tail window.
    // Extend backwards to the beginning of that row rather than dropping a partial checkpoint.
    if (start) {
      let cursor = start;
      while (cursor > 0) {
        const from = Math.max(0, cursor - 64 * 1024);
        const probe = Buffer.alloc(cursor - from);
        fs.readSync(fd, probe, 0, probe.length, from);
        const newline = probe.lastIndexOf(10);
        if (newline !== -1) { start = from + newline + 1; break; }
        cursor = from;
        start = from;
      }
    }
    const bytes = Buffer.alloc(size - start);
    fs.readSync(fd, bytes, 0, bytes.length, start);
    text = bytes.toString('utf8');
  } finally { fs.closeSync(fd); }
  let compact = null;
  let latestUserMessage = '';
  for (const line of text.split(/\r?\n/)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const p = row.payload ?? {};
    // Only the canonical checkpoint counts; sibling event/response records may describe the same compaction.
    if (row.type === 'compacted') compact = row;
    if (row.type === 'response_item' && p.role === 'user' && Array.isArray(p.content)) {
      latestUserMessage = p.content.filter(c => ['input_text', 'text'].includes(c.type)).map(c => c.text ?? '').join('\n');
    } else if (row.type === 'event_msg' && p.type === 'user_message') latestUserMessage = p.message ?? '';
  }
  if (!compact) throw new Error('No recognized completed compaction record in transcript; no compaction was counted');
  const p = compact.payload ?? {};
  const summary = p.message ?? p.summary ?? '';
  return {
    eventId: digest(JSON.stringify(compact)),
    summary: typeof summary === 'string' ? summary.slice(-64000) : '',
    latestUserMessage: String(latestUserMessage).slice(-32000),
  };
}

function view(row, config) {
  return {
    sourceSessionId: row?.session_id ?? null,
    compactionCount: row?.compaction_count ?? 0,
    threshold: row?.threshold ?? config.threshold,
    status: row?.status ?? 'counting',
    requestId: row?.request_id ?? null,
    packetPath: row?.packet_path ?? null,
    targetThreadId: row?.target_thread_id ?? null,
  };
}

export function compactionStatus(input, options = {}) {
  return withStore(options, (db, config) => view(
    db.prepare('SELECT * FROM compaction_sessions WHERE session_key = ?').get(sessionKey(input)), config));
}

function observe(input, options) {
  const evidence = readCompactionEvidence(input.transcript_path);
  return withStore(options, (db, config) => {
    const key = sessionKey(input);
    db.exec('BEGIN IMMEDIATE');
    try {
      const old = db.prepare('SELECT * FROM compaction_sessions WHERE session_key = ?').get(key);
      if (old?.status === 'handed_off') { db.exec('COMMIT'); return view(old, config); }
      const inserted = db.prepare('INSERT OR IGNORE INTO compaction_events VALUES (?, ?)').run(key, evidence.eventId);
      if (!inserted.changes) { db.exec('COMMIT'); return view(old, config); }
      const count = (old?.compaction_count ?? 0) + 1;
      const threshold = old?.status === 'pending' ? old.threshold : config.threshold;
      const pending = old?.status === 'pending' || count >= threshold;
      const request = old?.request_id ?? (pending ? randomUUID() : null);
      const packet = request ? path.join(config.dataDir, 'requests', request + '.json') : null;
      if (pending) atomicJson(packet, {
        requestId: request, sourceSessionId: input.session_id, cwd: path.resolve(input.cwd),
        model: input.model ?? null, compactionCount: count, threshold,
        sourceTranscript: path.resolve(input.transcript_path), compactionSummary: evidence.summary,
        latestUserMessage: evidence.latestUserMessage, createdAt: new Date().toISOString(),
      });
      db.prepare(`INSERT INTO compaction_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        ON CONFLICT(session_key) DO UPDATE SET compaction_count=excluded.compaction_count,
        threshold=excluded.threshold, status=excluded.status, request_id=excluded.request_id,
        packet_path=excluded.packet_path, updated_at=excluded.updated_at`).run(
        key, input.session_id, path.resolve(input.transcript_path), path.resolve(input.cwd),
        count, threshold, pending ? 'pending' : 'counting', request, packet, Date.now());
      const row = db.prepare('SELECT * FROM compaction_sessions WHERE session_key = ?').get(key);
      db.exec('COMMIT');
      return view(row, config);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  });
}

function instructions(state) {
  return [
    '[Agent Relay: compaction handoff required]',
    `This session has completed ${state.compactionCount} context compactions (threshold ${state.threshold}).`,
    `Request: ${state.requestId}. Read this handoff packet: ${state.packetPath}`,
    'Preserve the user original goal and current task. Installation alone does not authorize creating a new chat.',
    'Before creating a chat, inspect earlier tool results and existing chats for this request id; reuse an already created target.',
    'Stop issuing workspace writes before creating the successor. Prepare a concise handoff with the goal, completed work, file/artifact paths, branch and dirty changes, tests run, outstanding work and constraints.',
    'If the user explicitly requested a new chat, use the native create_thread tool with a title containing this request id and that handoff as its initial prompt. Otherwise explain the saved handoff and ask the user to authorize a new chat; keep the request pending.',
    'Call list_projects and use the matching project in its local environment. Put the actual working directory in the successor prompt. If no matching project preserves current files, leave pending and report the issue; never silently switch branches or workspaces.',
    'Start a fresh chat: do not fork/copy the entire conversation or invoke relay_materialize/private background CLI workers.',
    'Only after create_thread returns a real threadId, call relay_compaction_ack with request_id, source_session_id and target_thread_id.',
    `source_session_id: ${state.sourceSessionId}; request_id: ${state.requestId}.`,
    'Emit the native created-thread directive. Then give the user the new chat link and end this turn immediately, without continuing project work in the old chat.',
    'If native chat creation is unavailable, fails, or only returns a pending client id, keep this request pending and report the issue. Do not invent a target id or claim handoff succeeded.',
  ].join('\n');
}

export function handleCompactionHook(input, options = {}) {
  if (!input || typeof input !== 'object' || !nonempty(input.cwd)) throw new Error('Invalid hook input: cwd is required');
  const event = input.hook_event_name;
  // Managed workers already have a single-writer supervisor; never start a parallel native-chat handoff.
  if (process.env.AGENT_RELAY_MANAGED_RUN) return {};
  if (!['PostCompact', 'SessionStart', 'Stop'].includes(event)) return {};
  if (event === 'PostCompact') {
    let state;
    try { state = observe(input, options); }
    catch (error) {
      // Invalid settings are an error, rather than silently changing the selected policy.
      settings(options);
      return { systemMessage: 'Agent Relay compaction tracking needs attention: ' + error.message };
    }
    return state.status === 'pending' ? { systemMessage: `Agent Relay handoff pending after ${state.compactionCount} compactions.` } : {};
  }
  const state = compactionStatus(input, options);
  if (state.status === 'handed_off') {
    return { continue: false, stopReason: `Agent Relay handed this task to ${state.targetThreadId}.` };
  }
  if (state.status !== 'pending') return {};
  if (event === 'SessionStart') return {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: instructions(state) },
  };
  if (input.stop_hook_active) return {
    continue: false, systemMessage: `Agent Relay handoff is still pending (${state.requestId}); no successor was acknowledged.`,
  };
  return { decision: 'block', reason: instructions(state) };
}

export function acknowledgeCompactionHandoff(args, options = {}) {
  if (![args.request_id, args.source_session_id, args.target_thread_id].every(nonempty)
    || args.source_session_id === args.target_thread_id) throw new Error('A real, distinct successor thread id is required');
  return withStore(options, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM compaction_sessions WHERE request_id = ?').get(args.request_id);
      if (!row || row.session_id !== args.source_session_id) throw new Error('Handoff request does not belong to this source session');
      if (row.target_thread_id && row.target_thread_id !== args.target_thread_id) throw new Error('Handoff already acknowledged to another target');
      db.prepare("UPDATE compaction_sessions SET status='handed_off', target_thread_id=?, updated_at=? WHERE request_id=?")
        .run(args.target_thread_id, Date.now(), args.request_id);
      db.exec('COMMIT');
      return { acknowledged: true, sourceSessionId: row.session_id, targetThreadId: args.target_thread_id, stopSource: true };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  });
}

export function createCompactionTools(options = {}) {
  return [
    {
      name: 'relay_compaction_status',
      description: 'Read the durable compaction count and pending native chat handoff for one source session.',
      parameters: { type: 'object', properties: { source_session_id: { type: 'string' }, transcript_path: { type: 'string' } }, required: ['source_session_id', 'transcript_path'] },
      execute: args => compactionStatus({ session_id: args.source_session_id, transcript_path: args.transcript_path }, options),
    },
    {
      name: 'relay_compaction_ack',
      description: 'Acknowledge a native create_thread result for a pending compaction handoff. Call only with the actual returned threadId; this does not create a chat or verify task completion. End the old turn after acknowledgement.',
      parameters: { type: 'object', properties: { request_id: { type: 'string' }, source_session_id: { type: 'string' }, target_thread_id: { type: 'string' } }, required: ['request_id', 'source_session_id', 'target_thread_id'] },
      execute: args => acknowledgeCompactionHandoff(args, options),
    },
  ];
}
