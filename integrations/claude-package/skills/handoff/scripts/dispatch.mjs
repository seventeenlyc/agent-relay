#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { resolveDataDir } from '../../../lib/index.js';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeSessionMaterializer } from '../../../lib/materializer.js';

// Canonical schema aligned with packages/controller/src/run/db.ts
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_id                      TEXT PRIMARY KEY,
  workspace_key               TEXT NOT NULL,
  workspace_path              TEXT NOT NULL,
  goal                        TEXT NOT NULL,
  provider                    TEXT NOT NULL DEFAULT 'unknown',
  model                       TEXT NOT NULL DEFAULT 'unknown',
  effort                      TEXT,
  state                       TEXT NOT NULL,
  current_session_id          TEXT,
  current_epoch               INTEGER NOT NULL DEFAULT 1,
  handoff_count               INTEGER NOT NULL DEFAULT 0,
  unit_count                  INTEGER NOT NULL DEFAULT 0,
  current_session_unit_count  INTEGER NOT NULL DEFAULT 0,
  authorized_input_hash       TEXT,
  authorized_contract_version INTEGER,
  authorized_intent_watermark INTEGER,
  pause_reason                TEXT,
  blocked_reason              TEXT,
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_active_workspace
  ON runs(workspace_key)
  WHERE state NOT IN ('CANCELLED', 'COMPLETED', 'DISABLED');

CREATE TABLE IF NOT EXISTS control_intents (
  intent_id   TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL,
  kind        TEXT NOT NULL,
  payload     TEXT NOT NULL DEFAULT '{}',
  watermark   INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  UNIQUE(run_id, watermark)
);

CREATE TABLE IF NOT EXISTS session_chain (
  link_id         TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL,
  sequence        INTEGER NOT NULL,
  prev_session_id TEXT,
  next_session_id TEXT NOT NULL,
  adapter         TEXT NOT NULL,
  provider        TEXT NOT NULL,
  model           TEXT NOT NULL,
  effort          TEXT,
  epoch           INTEGER NOT NULL,
  handoff_id      TEXT,
  reason          TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  superseded_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_chain_run ON session_chain(run_id, sequence);

CREATE TABLE IF NOT EXISTS handoffs (
  handoff_id        TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL,
  epoch             INTEGER NOT NULL,
  source_session_id TEXT NOT NULL,
  target_session_id TEXT,
  state             TEXT NOT NULL,
  manifest_path     TEXT,
  manifest_hash     TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS run_events (
  event_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL,
  type       TEXT NOT NULL,
  severity   TEXT NOT NULL,
  session_id TEXT,
  payload    TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_run ON run_events(run_id, event_id);

CREATE TABLE IF NOT EXISTS lease_state (
  workspace_key TEXT PRIMARY KEY,
  current_owner TEXT NOT NULL,
  epoch         INTEGER NOT NULL,
  acquired_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS input_ledger (
  run_id        TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  input_id      TEXT NOT NULL,
  source        TEXT NOT NULL,
  raw_content   TEXT NOT NULL,
  sha256_hash   TEXT NOT NULL,
  supersedes_id TEXT,
  metadata      TEXT,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS task_snapshots (
  run_id        TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS ledger_events (
  run_id     TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  event_id   TEXT NOT NULL,
  type       TEXT NOT NULL,
  session_id TEXT,
  timestamp  INTEGER NOT NULL,
  payload    TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS run_outbox (
  msg_id            TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL,
  handoff_id        TEXT,
  topic             TEXT NOT NULL,
  target_session_id TEXT,
  payload           TEXT NOT NULL DEFAULT '{}',
  state             TEXT NOT NULL,
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
`;

export function openRelayDatabase() {
  const dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'relay.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=5000');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(SCHEMA_SQL);
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  return { db, dbPath, dataDir };
}

async function applyBoundaryControls(db, runId) {
  for (;;) {
    db.exec('BEGIN IMMEDIATE');
    let state;
    try {
      state = db.prepare('SELECT state FROM runs WHERE run_id=?').get(runId).state;
      for (const intent of db.prepare('SELECT intent_id, kind FROM control_intents WHERE run_id=? AND consumed_at IS NULL ORDER BY watermark').all(runId)) {
        if (state !== 'CANCELLED') {
          if (intent.kind === 'stop_now' || intent.kind === 'disable') state = 'CANCELLED';
          if (intent.kind === 'pause_next_node') state = 'PAUSED';
          if (intent.kind === 'resume' && state === 'PAUSED') state = 'RUNNING';
        }
        db.prepare('UPDATE control_intents SET consumed_at=? WHERE intent_id=?').run(Date.now(),intent.intent_id);
      }
      db.prepare('UPDATE runs SET state=?,updated_at=? WHERE run_id=?').run(state,Date.now(),runId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    if (state !== 'PAUSED') return state;
    await delay(300);
  }
}

function getTableColumns(db, tableName) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}

function insertSessionChainRow(db, row) {
  const cols = getTableColumns(db, 'session_chain');
  if (cols.has('link_id')) {
    db.prepare(`
      INSERT OR REPLACE INTO session_chain (
        link_id, run_id, sequence, prev_session_id, next_session_id,
        adapter, provider, model, effort, epoch, handoff_id, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `${row.runId}:seq:${row.sequence}`,
      row.runId,
      row.sequence,
      row.prevSessionId,
      row.nextSessionId,
      row.adapter,
      row.provider,
      row.model,
      row.effort,
      row.epoch,
      row.handoffId,
      row.reason,
      row.createdAt
    );
  } else {
    db.prepare(`
      INSERT INTO session_chain (
        run_id, sequence, prev_session_id, next_session_id,
        adapter, provider, model, effort, epoch, handoff_id, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.runId,
      row.sequence,
      row.prevSessionId,
      row.nextSessionId,
      row.adapter,
      row.provider,
      row.model,
      row.effort,
      row.epoch,
      row.handoffId,
      row.reason,
      row.createdAt
    );
  }
}

function insertHandoffRow(db, dataDir, row) {
  const cols = getTableColumns(db, 'handoffs');
  const now = row.createdAt;
  const manifestJson = JSON.stringify(row.payload, null, 2);
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
  let manifestPath = row.sessionFilePath || null;
  try {
    const handoffsDir = path.join(dataDir, 'handoffs');
    fs.mkdirSync(handoffsDir, { recursive: true });
    manifestPath = path.join(handoffsDir, `${row.handoffId}.json`);
    fs.writeFileSync(manifestPath, manifestJson, 'utf8');
  } catch {}

  if (cols.has('source_session_id')) {
    db.prepare(`
      INSERT OR REPLACE INTO handoffs (
        handoff_id, run_id, epoch, source_session_id, target_session_id,
        state, manifest_path, manifest_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.handoffId,
      row.runId,
      row.epoch,
      row.sourceSessionId,
      row.targetSessionId ?? null,
      'DELIVERED',
      manifestPath,
      manifestHash,
      now,
      now
    );
  } else if (cols.has('from_session_id')) {
    db.prepare(`
      INSERT OR REPLACE INTO handoffs (
        handoff_id, run_id, from_session_id, to_session_id, epoch,
        reason, state, packet_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.handoffId,
      row.runId,
      row.sourceSessionId,
      row.targetSessionId ?? null,
      row.epoch,
      'unit_completed',
      'DELIVERED',
      manifestJson,
      now,
      now
    );
  }
}

async function loadCodexMaterializer() {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, '..', 'lib', 'materializer.js'),
    path.resolve(selfDir, '..', '..', '..', 'lib', 'materializer.js'),
    path.resolve(selfDir, '..', '..', '..', 'integrations', 'codex-package', 'lib', 'materializer.js'),
    path.resolve(selfDir, '..', '..', '..', 'packages', 'adapters', 'codex', 'src', 'materializer.ts')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  throw new Error('Cannot locate CodexSessionMaterializer module');
}

function normalizeTaskListInput(rawInput) {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.replace(/^\uFEFF/, '').trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return normalizeTaskListInput(JSON.parse(trimmed));
      } catch {}
    }
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^([-*]\s*(\[[ xX>/-]\])?\s+|\d+[.)、]\s+)/.test(l));
    if (lines.length > 0) {
      return lines.map((line, idx) => {
        const clean = line.replace(/^([-*]\s*(\[[ xX>/-]\])?\s+|\d+[.)、]\s+)/, '').trim();
        const colonIdx = clean.search(/[：:]/);
        const shortHeading = colonIdx > 0 && colonIdx <= 28 ? clean.slice(0, colonIdx).trim() : clean.slice(0, 32).trim();
        const title = clean.startsWith('🚀') || clean.startsWith('⚡')
          ? shortHeading
          : `🚀 [Relay] Epoch ${idx + 1}: ${shortHeading}`;
        return {
          taskId: `task-${idx + 1}`,
          title,
          prompt: `${clean}\n\n完成后请在回复末尾输出 HANDOFF_ACK_START Epoch${idx + 1}_DONE HANDOFF_ACK_END。`
        };
      });
    }
  }

  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    if (Array.isArray(rawInput.plan)) return normalizeTaskListInput(rawInput.plan);
    if (Array.isArray(rawInput.tasks)) return normalizeTaskListInput(rawInput.tasks);
    if (Array.isArray(rawInput.stages)) return normalizeTaskListInput(rawInput.stages);
    rawInput = [rawInput];
  }

  if (Array.isArray(rawInput)) {
    return rawInput.map((item, idx) => {
      if (typeof item === 'string') {
        const clean = item.trim();
        const colonIdx = clean.search(/[：:]/);
        const shortHeading = colonIdx > 0 && colonIdx <= 28 ? clean.slice(0, colonIdx).trim() : clean.slice(0, 32).trim();
        const title = clean.startsWith('🚀') || clean.startsWith('⚡')
          ? shortHeading
          : `🚀 [Relay] Epoch ${idx + 1}: ${shortHeading}`;
        return {
          taskId: `task-${idx + 1}`,
          title,
          prompt: `${clean}\n\n完成后请在回复末尾输出 HANDOFF_ACK_START Epoch${idx + 1}_DONE HANDOFF_ACK_END。`
        };
      }
      const rawTitle = item.title || item.step || item.task || item.name || `阶段 ${idx + 1}`;
      const title =
        rawTitle.startsWith('🚀') || rawTitle.startsWith('⚡') || rawTitle.includes('Epoch')
          ? rawTitle
          : `🚀 [Relay] Epoch ${idx + 1}: ${rawTitle}`;
      const basePrompt = item.prompt || item.description || item.step || item.task || rawTitle;
      const prompt = basePrompt.includes('HANDOFF_ACK_START')
        ? basePrompt
        : `${basePrompt}\n\n完成后请在回复末尾输出 HANDOFF_ACK_START Epoch${idx + 1}_DONE HANDOFF_ACK_END。`;
      return {
        ...item,
        taskId: item.taskId || item.id || `task-${idx + 1}`,
        title,
        prompt
      };
    });
  }

  return [];
}

function writeTaskSnapshot(db, runId, seq, stages, completedCount) {
  try {
    const tasks = stages.map((s, idx) => ({
      taskId: s.taskId || `task-${idx + 1}`,
      epoch: idx + 1,
      title: s.title,
      status: idx < completedCount ? 'completed' : idx === completedCount ? 'in_progress' : 'pending'
    }));
    const snapshotJson = JSON.stringify({ runId, seq, tasks, updatedAt: Date.now() });
    const snapshotHash = createHash('sha256').update(snapshotJson).digest('hex');
    db.prepare(`
      INSERT OR REPLACE INTO task_snapshots (run_id, seq, snapshot_json, snapshot_hash, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(runId, seq, snapshotJson, snapshotHash, Date.now());
  } catch {}
}

function formatTaskListMarkdown(stages, activeIndex) {
  return stages
    .map((s, idx) => {
      const mark = idx < activeIndex ? '[x]' : idx === activeIndex ? '[>]' : '[ ]';
      return `- ${mark} Epoch ${idx + 1} (${s.taskId || 'task-' + (idx + 1)}): ${s.title}`;
    })
    .join('\n');
}

export class ClaudeRelayDispatcher {
  constructor(workspacePath = process.cwd(), options = {}) {
    this.workspacePath = path.resolve(workspacePath);
    this.model = options.model ?? process.env.CLAUDE_RELAY_MODEL;
    this.effort = options.effort ?? process.env.CLAUDE_RELAY_EFFORT ?? 'high';
    this.binPath = options.binPath ?? process.env.CLAUDE_BIN_PATH;
    this.bare = options.bare ?? false;
    this.timeoutMs = options.timeoutMs ?? (Number(process.env.RELAY_TIMEOUT_MS) || 300000);
  }

  async runPipeline(rawStages, runId = 'relay-claude-run-' + randomUUID()) {
    const stages = normalizeTaskListInput(rawStages);
    console.error(`\n🚀 [Agent Relay Claude Dispatcher] 启动任务列表多会话静默接力流水线 (Run: ${runId}, 共 ${stages.length} 个任务单元)`);
    const materializer = new ClaudeSessionMaterializer({
      ...(this.binPath ? { binPath: this.binPath } : {})
    });

    const results = [];
    let prevSessionId = null;
    let prevSessionFile = null;
    let prevOutput = '';
    const workspaceKey = 'ws-relay-claude-' + createHash('sha256').update(this.workspacePath.toLowerCase()).digest('hex').slice(0, 12);

    const { db, dbPath, dataDir } = openRelayDatabase(this.workspacePath);
    console.error(`  -> 台账数据库路径: ${dbPath}`);

    let registered = false;
    try {
      if (!stages.length) throw new Error('Task list is empty');
      db.prepare(`
        INSERT INTO runs (
          run_id, workspace_key, workspace_path, goal, state,
          provider, model, effort, current_session_id, current_epoch,
          handoff_count, unit_count, current_session_unit_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId,
        workspaceKey,
        this.workspacePath,
        stages[0]?.title ?? 'Claude Relay Pipeline',
        'RUNNING',
        'anthropic',
        this.model || process.env.ANTHROPIC_MODEL || 'sonnet',
        this.effort,
        'pending',
        1,
        0,
        stages.length,
        1,
        Date.now(),
        Date.now()
      );

      registered = true;
      const rawGoalText = stages.map((s) => `- [ ] ${s.title}`).join('\n');
      const inputHash = createHash('sha256').update(rawGoalText).digest('hex');
      try {
        db.prepare(`
          INSERT OR REPLACE INTO input_ledger (
            run_id, seq, input_id, source, raw_content, sha256_hash, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(runId, 1, `in-${runId}-1`, 'human', rawGoalText, inputHash, Date.now());
      } catch {}

      writeTaskSnapshot(db, runId, 1, stages, 0);

      for (let i = 0; i < stages.length; i++) {
        if (await applyBoundaryControls(db, runId) === 'CANCELLED') break;
        const stage = stages[i];
        const epoch = i + 1;
        console.error(`\n▶ [任务单元 ${epoch}/${stages.length}] 通过 claude.exe 静默创建独立持久化会话: "${stage.title}"`);

        const taskBoard = `\n【全局任务列表进度看板 (Task List Snapshot)】\n${formatTaskListMarkdown(stages, i)}\n`;
        let fullPrompt = `${taskBoard}\n【当前阶段执行任务】\n${stage.prompt}`;
        if (prevSessionId) {
          const summarySnippet = prevOutput ? `\n前序阶段输出摘要:\n${prevOutput.slice(0, 3000)}\n` : '';
          fullPrompt = `【Agent Relay 接力信号 (trigger=unit_completed)】前序任务单元已完成，已承接来自前序 Claude 会话 (sessionId=${prevSessionId}, jsonl=${prevSessionFile || 'N/A'}, dbPath=${dbPath}) 的 CAS 租约。${taskBoard}${summarySnippet}\n【当前阶段执行任务】\n${stage.prompt}`;
        }

        const t0 = Date.now();
        const handoffId = `handoff-${runId}-ep${epoch}`;
        const mat = await materializer.materializeSession({
          workspacePath: this.workspacePath,
          title: stage.title,
          epoch,
          runId,
          model: this.model,
          effort: this.effort,
          bare: this.bare,
          timeoutMs: this.timeoutMs,
          userMessage: fullPrompt,
          onSessionStarted: ({ sessionId }) => {
            try {
              db.prepare(`
                INSERT OR REPLACE INTO lease_state (workspace_key, current_owner, epoch, acquired_at)
                VALUES (?, ?, ?, ?)
              `).run(workspaceKey, sessionId, epoch, Date.now());
            } catch {}

            insertSessionChainRow(db, {
              runId,
              sequence: epoch,
              prevSessionId,
              nextSessionId: sessionId,
              adapter: 'claude',
              provider: 'anthropic',
              model: this.model || process.env.ANTHROPIC_MODEL || 'sonnet',
              effort: this.effort,
              epoch,
              handoffId,
              reason: prevSessionId ? 'unit_completed' : 'initial_spawn',
              createdAt: Date.now()
            });

            if (prevSessionId && epoch > 1) {
              try {
                db.prepare(`
                  UPDATE handoffs
                  SET target_session_id = ?, state = 'COMPLETED', updated_at = ?
                  WHERE handoff_id = ?
                `).run(sessionId, Date.now(), `handoff-${runId}-ep${epoch - 1}`);
              } catch {}
            }

            db.prepare(`
              UPDATE runs
              SET current_session_id = ?, current_epoch = ?, handoff_count = ?, updated_at = ?
              WHERE run_id = ?
            `).run(sessionId, epoch, i, Date.now(), runId);
          }
        });

        if (!mat.output.includes(`HANDOFF_ACK_START Epoch${epoch}_DONE HANDOFF_ACK_END`)) {
          throw new Error(`Stage ${epoch} returned without a completion acknowledgment`);
        }
        const elapsedMs = Date.now() - t0;
        writeTaskSnapshot(db, runId, epoch + 1, stages, epoch);

        const handoffPayload = {
          handoffId,
          runId,
          epoch,
          taskId: stage.taskId,
          sessionId: mat.sessionId,
          threadId: mat.threadId,
          sessionFilePath: mat.sessionFilePath,
          title: stage.title,
          summary: mat.output || '',
          createdAt: Date.now()
        };
        insertHandoffRow(db, dataDir, {
          handoffId,
          runId,
          epoch,
          sourceSessionId: mat.sessionId,
          targetSessionId: null,
          sessionFilePath: mat.sessionFilePath,
          payload: handoffPayload,
          createdAt: Date.now()
        });

        results.push({
          epoch,
          taskId: stage.taskId,
          sessionId: mat.sessionId,
          threadId: mat.threadId,
          resumeCommand: `claude --resume ${mat.sessionId}`,
          sessionFilePath: mat.sessionFilePath,
          title: stage.title,
          model: mat.model,
          effort: mat.effort,
          elapsedMs,
          output: mat.output
        });

        prevSessionId = mat.sessionId;
        prevSessionFile = mat.sessionFilePath;
        prevOutput = mat.output;
      }

      const state = await applyBoundaryControls(db, runId) === 'CANCELLED' ? 'CANCELLED' : 'COMPLETED';
      db.prepare('UPDATE runs SET state=?,updated_at=? WHERE run_id=?').run(state,Date.now(),runId);
      return { runId, dbPath, state, stages: results };
    } catch (error) {
      if (registered) db.prepare("UPDATE runs SET state='RECOVERY_REQUIRED',blocked_reason=?,updated_at=? WHERE run_id=?").run(error.message,Date.now(),runId);
      throw error;
    } finally {
      if (registered) db.prepare('DELETE FROM lease_state WHERE workspace_key=? AND current_owner=(SELECT current_session_id FROM runs WHERE run_id=?)').run(workspaceKey,runId);
      db.close();
    }
  }
}

export { ClaudeRelayDispatcher as RelayDispatcher, normalizeTaskListInput };

function parseInputFileOrText(raw) {
  const cleaned = String(raw).replace(/^\uFEFF/, '').trim();
  if (cleaned.startsWith('[') || cleaned.startsWith('{')) {
    return JSON.parse(cleaned);
  }
  return normalizeTaskListInput(cleaned);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  const rawArgs = process.argv.slice(2);
  const workspaceArg = rawArgs.find((a) => a.startsWith('--workspace='));
  const fileArg = rawArgs.find((a) => a.startsWith('--file=') || a.startsWith('--tasks='));
  const jsonFlag = rawArgs.includes('--json');
  const bareFlag = rawArgs.includes('--bare');
  const workspacePath = workspaceArg ? workspaceArg.slice('--workspace='.length) : process.cwd();
  const positional = rawArgs.filter((a) => !a.startsWith('--'));

  let stagesInput = null;
  if (fileArg) {
    const filePath = fileArg.slice(fileArg.indexOf('=') + 1);
    stagesInput = parseInputFileOrText(fs.readFileSync(filePath, 'utf8'));
  } else if (positional[0]) {
    stagesInput = fs.existsSync(positional[0])
      ? parseInputFileOrText(fs.readFileSync(positional[0], 'utf8'))
      : parseInputFileOrText(positional[0]);
  }

  if (stagesInput) {
    const dispatcher = new ClaudeRelayDispatcher(workspacePath, { bare: bareFlag });
    dispatcher
      .runPipeline(stagesInput)
      .then((res) => {
        if (jsonFlag) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log('\n📋 [Relay Result Summary JSON]:');
          console.log(
            JSON.stringify(
              {
                runId: res.runId,
                dbPath: res.dbPath,
                stages: res.stages.map((s) => ({
                  epoch: s.epoch,
                  taskId: s.taskId,
                  title: s.title,
                  threadId: s.threadId,
                  sessionId: s.sessionId,
                  resumeCommand: s.resumeCommand,
                  sessionFilePath: s.sessionFilePath,
                  elapsedMs: s.elapsedMs,
                  outputChars: (s.output || '').length
                }))
              },
              null,
              2
            )
          );
        }
        process.exit(res.state === 'COMPLETED' ? 0 : 3);
      })
      .catch((err) => {
        console.error('Claude 接力派发异常:', err);
        process.exit(1);
      });
  } else {
    console.log(
      '用法: node dispatch.mjs [--workspace=<path>] [--file=<stages.json|tasks.md>] [--tasks=<tasks.md>] [--json] \'[{"title":"阶段1","prompt":"任务内容"}]\''
    );
  }
}
