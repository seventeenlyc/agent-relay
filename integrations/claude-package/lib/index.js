import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'agent-relay';
export const inject = ['sessions'];

export const pluginManifest = Object.freeze({
  id: 'agent-relay-claude',
  version: '0.1.4',
  protocolVersion: 1,
  target: 'claude'
});

export const DOMAIN_KEYWORDS = {
  backend_systems: [
    'backend', 'database', 'sql', 'sqlite', 'postgres', 'mysql', 'redis', 'orm',
    'prisma', 'server', 'api', 'graphql', 'grpc', 'microservice', 'rust', 'golang',
    'controller', 'protocol', 'storage', 'daemon', 'socket', 'pipe', 'mutex', 'thread',
    '后端', '数据库', '接口', '服务端', '底层', '存储', '内核', '协议'
  ],
  frontend_ui: [
    'frontend', 'react', 'vue', 'svelte', 'html', 'css', 'tailwind', 'ui', 'ux',
    'component', 'page', 'layout', 'canvas', 'dom', 'web', 'vite', 'webpack',
    'svg', 'chart', 'style', 'button', 'modal', 'theme',
    '前端', '界面', '组件', '样式', '页面', '画布', '按钮', '弹窗'
  ],
  devops_infra: [
    'docker', 'container', 'kubernetes', 'k8s', 'terraform', 'ci', 'cd', 'pipeline',
    'github actions', 'nginx', 'deploy', 'deployment', 'cluster', 'aws', 'azure',
    'linux', 'bash', 'systemd', 'ansible', 'helm', 'cloud',
    '运维', '部署', '容器', '集群', '流水线', '服务器环境'
  ],
  testing_qa: [
    'test', 'testing', 'unit test', 'integration test', 'e2e', 'assertion', 'mock',
    'jest', 'vitest', 'playwright', 'coverage', 'benchmark', 'qa',
    '测试', '单测', '集成测试', '断言', '覆盖率', '压测'
  ],
  documentation_pr: [
    'document', 'documentation', 'markdown', 'doc', 'readme', 'spec', 'rfc',
    'changelog', 'report', 'paper', 'presentation', 'ppt', 'docx', 'copywrite',
    'marketing', 'article', 'blog', 'release notes', 'lesson plan', 'syllabus',
    '文档', '报告', '说明文档', '文案', '宣传', '文章', '汇报', '教案', '教学设计',
    '课程', '课件', '讲义', '实验报告', '物理', '牛顿', '化学', '生物', '历史',
    '地理', '论文', '演讲稿', '策划案', '通稿', '公文', '总结'
  ],
  data_ai: [
    'ml', 'machine learning', 'deep learning', 'model', 'training', 'inference',
    'python', 'pytorch', 'tensorflow', 'pandas', 'numpy', 'dataset', 'embedding',
    'llm', 'prompt', 'rag', 'analytics', 'vector',
    '模型', '训练', '推理', '数据分析', '数据集', '向量'
  ],
  mobile_app: [
    'android', 'ios', 'flutter', 'react native', 'swift', 'swiftui', 'kotlin',
    'apk', 'ipa', 'xcode', 'mobile',
    '移动端', '安卓', '苹果', '手机端'
  ],
  creative_writing: [
    'story', 'fiction', 'novel', 'sci-fi', 'fantasy', 'poem', 'poetry', 'script',
    'screenplay', 'creative writing', 'character', 'plot', 'chapter', 'lore',
    '故事', '小说', '科幻', '剧本', '散文', '诗歌', '诗', '绝句', '律诗', '词',
    '创作', '短篇', '长篇', '章节', '恋爱', '校园', '武侠', '仙侠', '玄幻',
    '奇幻', '悬疑', '推理', '童话', '寓言', '随笔', '作文', '游记'
  ]
};

export function classifyDomain(text) {
  if (!text || typeof text !== 'string') return { primaryDomain: 'general', confidence: 0, matchedKeywords: [] };
  const lower = text.toLowerCase();
  let bestDomain = 'general';
  let maxMatches = 0;
  let bestMatches = [];
  for (const [domain, keywords] of Object.entries(DOMAIN_KEYWORDS)) {
    const matched = keywords.filter((k) => {
      // Short English terms such as ui, cd and doc must be whole tokens.
      // ASCII boundaries still allow mixed text such as 打开html页面.
      if (/^[a-z0-9 -]+$/i.test(k)) {
        const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'i').test(lower);
      }
      return lower.includes(k.toLowerCase());
    });
    if (matched.length > maxMatches) {
      maxMatches = matched.length;
      bestDomain = domain;
      bestMatches = matched;
    }
  }
  return {
    primaryDomain: bestDomain,
    confidence: maxMatches > 0 ? Math.min(1.0, maxMatches * 0.25) : 0,
    matchedKeywords: bestMatches
  };
}

export function detectDomainShift(currentContextOrDomain, incomingInstruction) {
  if (!incomingInstruction || typeof incomingInstruction !== 'string') {
    return { isShift: false, previousDomain: 'general', detectedDomain: 'general' };
  }
  const incomingCls = classifyDomain(incomingInstruction);
  if (incomingCls.primaryDomain === 'general' || incomingCls.confidence < 0.25) {
    return { isShift: false, previousDomain: currentContextOrDomain || 'general', detectedDomain: 'general' };
  }
  let prevDomain = currentContextOrDomain;
  if (!DOMAIN_KEYWORDS[prevDomain]) {
    const prevCls = classifyDomain(currentContextOrDomain);
    prevDomain = prevCls.primaryDomain;
  }
  if (prevDomain !== 'general' && prevDomain !== incomingCls.primaryDomain) {
    return {
      isShift: true,
      previousDomain: prevDomain,
      detectedDomain: incomingCls.primaryDomain,
      reason: `跨领域指令触发：当前领域为 [${prevDomain}]，新指令领域为 [${incomingCls.primaryDomain}] (关键词: ${incomingCls.matchedKeywords.join(', ')})`
    };
  }
  return { isShift: false, previousDomain: prevDomain, detectedDomain: incomingCls.primaryDomain };
}

export function formatHandoffRedirectionNotice({ target = 'claude', sessionId, title, epoch, reason, reasonDetails }) {
  const targetMap = {
    claude: [
      `👉 交互式会话恢复：在当前终端输入 /resume 并回车，选择「${title}」随时查看进度与成果`,
      `👉 终端直接启动：claude --resume ${sessionId}`
    ],
    codex: [
      `👉 交互式会话恢复：在当前终端输入 /resume 选择「${title}」随时查看进度与成果`,
      `👉 终端直接启动：codex resume ${sessionId}`
    ],
    dsh: [
      `👉 桌面端侧边栏切换：新会话已在 DSH 左侧边栏创建并激活，请点击侧边栏会话卡片继续`,
      `👉 会话 ID：${sessionId}`
    ]
  };
  const resumeGuides = targetMap[target] || targetMap.claude;
  return [
    '',
    '═══════════════════════════════════════════════════════════════════════════════',
    `🚀 【Agent Relay 跨会话隔离交接通知 (Epoch ${epoch} Handoff)】`,
    '───────────────────────────────────────────────────────────────────────────────',
    `• 交接触发原因: ${reasonDetails || reason}`,
    `• 新会话/线程ID: ${sessionId}`,
    `• 阶段任务标题: ${title}`,
    `• 自动后台接力: ✅ 新会话已在后台全自动静默启动执行，无需手动干预`,
    `• CAS 单写租约: 已安全移交至新会话，本窗口已封存并停止执行`,
    '───────────────────────────────────────────────────────────────────────────────',
    ...resumeGuides,
    '═══════════════════════════════════════════════════════════════════════════════',
    ''
  ].join('\n');
}

const TERMINAL_STATES = new Set(['CANCELLED', 'COMPLETED', 'DISABLED']);

const INTENT_KINDS = {
  pause: 'pause_next_node',
  resume: 'resume',
  stop: 'stop_now'
};

const INTENT_META = {
  pause: {
    name: 'relay_pause',
    desc: 'Request a pause at the next safe node on the current agent-relay run. Persists a durable control intent (the run pauses at its next safe boundary). Use when the user asks to pause or interrupt the relay.'
  },
  resume: {
    name: 'relay_resume',
    desc: 'Request resumption of a paused agent-relay run. Persists a durable resume control intent so the relay continues from the paused state.'
  },
  stop: {
    name: 'relay_stop',
    desc: 'Request an immediate stop of the current agent-relay run. Persists a durable stop intent. Prefer relay_pause when the run can safely stop at the next node.'
  }
};

/** Resolve the agent-relay data directory, mirroring the CLI resolveDataDir. */
export function resolveDataDir() {
  if (typeof process.env.AGENT_RELAY_DATA_DIR === 'string' && process.env.AGENT_RELAY_DATA_DIR !== '') {
    return path.resolve(process.env.AGENT_RELAY_DATA_DIR);
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'agent-relay');
  }
  const state = process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'agent-relay');
}

/** Open the relay database when it exists; null otherwise. */
function openRelayDb(readOnly = true) {
  const dbPath = path.join(resolveDataDir(), 'relay.db');
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly });
    db.exec('PRAGMA busy_timeout=5000');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()) return db;
    db.close();
    return null;
  } catch (error) {
    db?.close();
    throw error;
  }
}

/** Pick the run to operate on: the requested run_id, else the single active run, else the latest. */
function pickRun(db, requested = null) {
  const rowFor = (id) => (id ? db.prepare('SELECT * FROM runs WHERE run_id = ?').get(id) ?? null : null);
  if (requested) return rowFor(requested);
  const active = db.prepare(
    "SELECT * FROM runs WHERE state NOT IN ('CANCELLED','COMPLETED','DISABLED') ORDER BY updated_at DESC LIMIT 1"
  ).all()[0];
  if (active) return active;
  return db.prepare('SELECT * FROM runs ORDER BY updated_at DESC LIMIT 1').get() ?? null;
}

function s(v) {
  return v === null || v === undefined ? null : v;
}

function runCard(run, totalRunCount) {
  return {
    runId: run.run_id,
    workspacePath: s(run.workspace_path),
    goal: s(run.goal),
    state: s(run.state),
    provider: s(run.provider),
    model: s(run.model),
    effort: s(run.effort),
    currentSessionId: s(run.current_session_id),
    currentEpoch: s(run.current_epoch),
    handoffCount: s(run.handoff_count),
    unitCount: s(run.unit_count),
    currentSessionUnitCount: s(run.current_session_unit_count),
    pauseReason: s(run.pause_reason),
    totalRuns: s(totalRunCount)
  };
}

function runParamSchema() {
  return {
    type: 'object',
    properties: {
      run_id: {
        type: 'string',
        description: 'Optional run id. Defaults to the active run, or the latest run when none is active.'
      }
    },
    additionalProperties: false
  };
}

function textOutput(schema) {
  return {
    schema,
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
    }
  };
}

function statusTool() {
  return {
    name: 'relay_status',
    description:
      'Query the Agent Relay controller state. Reports the requested run (or the active/latest run) with its state, session id, handoff count, and progress. Use this before pausing, resuming, or stopping to learn the current run state.',
    parameters: runParamSchema(),
    output: textOutput({
      type: 'object',
      properties: {
        found: { type: 'boolean' },
        runId: { type: 'string' },
        run: { type: 'object', additionalProperties: true },
        error: { type: 'string' }
      },
      required: ['found'],
      additionalProperties: false
    }),
    async execute(args = {}) {
      const db = openRelayDb();
      if (db === null) {
        return {
          found: false,
          ...(typeof args.run_id === 'string' ? { runId: args.run_id } : {}),
          error: 'no relay.db found; start an agent-relay run first'
        };
      }
      try {
        const run = pickRun(db, args.run_id);
        const count = db.prepare('SELECT COUNT(*) AS n FROM runs').get().n;
        if (!run) {
          return {
            found: false,
            ...(typeof args.run_id === 'string' ? { runId: args.run_id } : {}),
            error: 'no run found'
          };
        }
        return { found: true, runId: run.run_id, run: runCard(run, count) };
      } finally {
        db.close();
      }
    }
  };
}

function makeIntentTool(kind) {
  const meta = INTENT_META[kind];
  const kindVal = INTENT_KINDS[kind];
  return {
    name: meta.name,
    description: meta.desc,
    parameters: runParamSchema(),
    output: textOutput({
      type: 'object',
      properties: {
        applied: { type: 'boolean' },
        runId: { type: 'string' },
        state: { type: 'string' },
        intentId: { type: 'string' },
        watermark: { type: 'integer' },
        error: { type: 'string' }
      },
      required: ['applied'],
      additionalProperties: false
    }),
    async execute(args = {}) {
      const db = openRelayDb(false);
      if (db === null) return { applied: false, error: 'no relay.db found; run an agent-relay run first' };
      try {
        const run = pickRun(db, args.run_id);
        if (!run) return { applied: false, error: 'no run found to ' + kind };
        if (TERMINAL_STATES.has(run.state)) {
          return {
            applied: false,
            runId: run.run_id,
            state: run.state,
            error: 'cannot ' + kind + ' a run in terminal state (' + run.state + ')'
          };
        }
        if (kind === 'resume' && run.state !== 'PAUSED') {
          return {
            applied: false,
            runId: run.run_id,
            state: run.state,
            error: 'cannot resume a run not in state PAUSED'
          };
        }
        const watermark = db
          .prepare('SELECT COALESCE(MAX(watermark),0)+1 AS w FROM control_intents WHERE run_id = ?')
          .get(run.run_id).w;
        const intentId = 'relay-' + randomUUID();
        db.prepare(
          'INSERT INTO control_intents (intent_id, run_id, kind, payload, watermark, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(intentId, run.run_id, kindVal, '{}', watermark, Date.now());
        return { applied: true, runId: run.run_id, state: run.state, intentId, watermark };
      } finally {
        db.close();
      }
    }
  };
}

function chainTool() {
  return {
    name: 'relay_chain',
    description:
      'List the old→new session chain for an agent-relay run: each node/session link in sequence with its adapter, provider, model, epoch, and reason.',
    parameters: runParamSchema(),
    output: textOutput({
      type: 'object',
      properties: {
        found: { type: 'boolean' },
        runId: { type: 'string' },
        links: { type: 'array', items: { type: 'object', additionalProperties: true } },
        error: { type: 'string' }
      },
      additionalProperties: false
    }),
    async execute(args = {}) {
      const db = openRelayDb();
      if (db === null) {
        return {
          found: false,
          ...(typeof args.run_id === 'string' ? { runId: args.run_id } : {}),
          links: [],
          error: 'no relay.db found; run an agent-relay run first'
        };
      }
      try {
        const run = pickRun(db, args.run_id);
        if (!run) {
          return {
            found: false,
            ...(typeof args.run_id === 'string' ? { runId: args.run_id } : {}),
            links: [],
            error: 'no run found'
          };
        }
        const rows = db.prepare('SELECT * FROM session_chain WHERE run_id = ? ORDER BY sequence ASC').all(run.run_id);
        const links = rows.map((r) => ({
          sequence: r.sequence,
          prevSessionId: s(r.prev_session_id),
          nextSessionId: s(r.next_session_id),
          adapter: s(r.adapter),
          provider: s(r.provider),
          model: s(r.model),
          effort: s(r.effort),
          epoch: s(r.epoch),
          handoffId: s(r.handoff_id),
          reason: s(r.reason),
          createdAt: s(r.created_at)
        }));
        return { found: true, runId: run.run_id, links };
      } finally {
        db.close();
      }
    }
  };
}

function resolveClaudeAdapterDir() {
  const candidates = [];
  if (typeof process.env.AGENT_RELAY_REPO_ROOT === 'string' && process.env.AGENT_RELAY_REPO_ROOT !== '') {
    candidates.push(path.resolve(process.env.AGENT_RELAY_REPO_ROOT, 'packages', 'adapters', 'claude', 'src'));
  }
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(
    path.resolve(selfDir, '..', 'packages', 'adapters', 'claude', 'src'),
    path.resolve(selfDir, '..', '..', '..', 'packages', 'adapters', 'claude', 'src'),
    path.resolve(process.cwd(), 'packages', 'adapters', 'claude', 'src')
  );
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'claude-adapter.ts')) && fs.existsSync(path.join(dir, 'materializer.ts'))) {
      return dir;
    }
  }
  return path.resolve(selfDir, '..', 'packages', 'adapters', 'claude', 'src');
}

async function loadMaterializer() {
  const localMat = path.join(path.dirname(fileURLToPath(import.meta.url)), 'materializer.js');
  if (fs.existsSync(localMat)) {
    return await import(pathToFileURL(localMat).href);
  }
  const adapterDir = resolveClaudeAdapterDir();
  return await import(pathToFileURL(path.join(adapterDir, 'materializer.ts')).href);
}

function materializeTool() {
  return {
    name: 'relay_materialize',
    description:
      'Materialize an Agent Relay run and its cross-session handoff chain into real Claude Code sessions silently via claude -p --output-format stream-json (zero console popups). Creates navigable sessions persisted in ~/.claude/projects/ with complete handoff evidence and task progress. Use ONLY for macro epoch handoffs requiring clean context resets and CAS lease transfers; do NOT use for lightweight subagent tasks.',
    parameters: {
      type: 'object',
      properties: {
        run_id: {
          type: 'string',
          description: 'Optional run id. Defaults to the active run, or the latest run when none is active.'
        },
        workspace_path: {
          type: 'string',
          description: 'Optional workspace path. Defaults to the run workspace or current directory.'
        }
      },
      additionalProperties: false
    },
    output: textOutput({
      type: 'object',
      properties: {
        applied: { type: 'boolean' },
        runId: { type: 'string' },
        workspacePath: { type: 'string' },
        createdSessions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              epoch: { type: 'integer' },
              sessionId: { type: 'string' },
              title: { type: 'string' }
            },
            required: ['epoch', 'sessionId', 'title'],
            additionalProperties: false
          }
        },
        error: { type: 'string' }
      },
      required: ['applied'],
      additionalProperties: false
    }),
    async execute(args = {}) {
      const db = openRelayDb();
      if (db === null) return { applied: false, error: 'no relay.db found; run an agent-relay run first' };
      try {
        const run = pickRun(db, args.run_id);
        if (!run) return { applied: false, error: 'no run found to materialize' };

        const wsPath = args.workspace_path ?? run.workspace_path ?? process.cwd();
        const chain = db.prepare('SELECT * FROM session_chain WHERE run_id = ? ORDER BY sequence ASC').all(run.run_id);
        if (chain.length === 0) return { applied: false, error: 'no session chain found for run ' + run.run_id };

        const { ClaudeSessionMaterializer } = await loadMaterializer();
        const materializer = new ClaudeSessionMaterializer();
        const createdSessions = [];

        for (const link of chain) {
          const title = `🚀 [Relay] Epoch ${link.epoch}: ${run.goal || '任务执行'} (第 ${link.sequence} 阶段)`;
          const handoffInfo = {
            sequence: link.sequence,
            epoch: link.epoch,
            prevSessionId: link.prev_session_id,
            nextSessionId: link.next_session_id,
            model: `${link.provider}/${link.model}`,
            reason: link.reason,
            handoffId: link.handoff_id
          };
          const mat = await materializer.materializeSession({
            workspacePath: wsPath,
            title,
            epoch: link.epoch,
            runId: run.run_id,
            sessionId: link.next_session_id,
            model: link.model || run.model || undefined,
            effort: link.effort || run.effort || undefined,
            userMessage: `【Agent Relay 阶段执行】Run: ${run.run_id} | Epoch: ${link.epoch}\n${JSON.stringify(handoffInfo, null, 2)}`
          });
          createdSessions.push({
            epoch: link.epoch,
            sessionId: mat.sessionId,
            title: mat.title
          });
        }

        return {
          applied: true,
          runId: run.run_id,
          workspacePath: wsPath,
          createdSessions
        };
      } catch (err) {
        return { applied: false, error: 'materialization failed: ' + String(err) };
      } finally {
        db.close();
      }
    }
  };
}

export function getRelayTools() {
  return [
    statusTool(),
    makeIntentTool('pause'),
    makeIntentTool('resume'),
    makeIntentTool('stop'),
    chainTool(),
    materializeTool()
  ];
}

function registerRelayTools(toolsService) {
  if (typeof toolsService?.register !== 'function') return;
  for (const tool of getRelayTools()) {
    toolsService.register(tool);
  }
}

export class ClaudeHandoffHook {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.options = options;
    this.processedEvents = new Set();
    this.triggerCallbacks = [];
  }

  onTrigger(cb) {
    this.triggerCallbacks.push(cb);
  }

  install() {
    if (typeof this.ctx?.on !== 'function') return;
    this.ctx.on('session/event', async (session, event) => {
      try {
        await this.processEvent(session, event);
      } catch (err) {
        console.error('[agent-relay-claude-hook] Error in event hook:', err);
      }
    });
  }

  async processEvent(session, event) {
    if (!event) return false;
    const eventType = event.type ?? event.method;
    if (!eventType) return false;

    const sessionId =
      session?.id ??
      session?.sessionId ??
      event.sessionId ??
      event.params?.sessionId;
    if (!sessionId) return false;

    // 1. Marker Trigger Hook (assistant/message with HANDOFF_ACK_START)
    let fullText = '';
    if (eventType === 'assistant') {
      const parts = event.message?.content ?? event.data?.message?.content ?? [];
      fullText = Array.isArray(parts) ? parts.map((p) => p.text || '').join('\n') : String(event.text ?? '');
    } else if (eventType === 'result' && typeof event.result === 'string') {
      fullText = event.result;
    }

    if (
      fullText &&
      (fullText.includes('HANDOFF_ACK_START') ||
        fullText.includes('<<<AGENT_RELAY_HANDOFF>>>') ||
        fullText.includes('【触发下一阶段交接】'))
    ) {
      const dedupToken = event.seq ?? fullText.length;
      const key = `${sessionId}:marker:${dedupToken}`;
      if (this.processedEvents.has(key)) return false;
      this.processedEvents.add(key);

      console.log(`[agent-relay-claude-hook] 🔔 观察到 Claude 会话 ${sessionId} 发出交接标记，自动触发下一阶段接力！`);
      await this.dispatchAutoHandoff({
        sourceSessionId: sessionId,
        reason: 'marker_trigger',
        rawText: fullText
      });
      return true;
    }

    // 2. PreCompact Hook
    if (
      eventType === 'compaction/start' ||
      eventType === 'context/compaction' ||
      eventType === 'PreCompact'
    ) {
      const key = `${sessionId}:compaction`;
      if (this.processedEvents.has(key)) return false;
      this.processedEvents.add(key);

      console.log(`[agent-relay-claude-hook] ⚠️ Claude 会话 ${sessionId} 即将进入上下文压缩，自动触发 PreCompact 跨会话续接！`);
      await this.dispatchAutoHandoff({
        sourceSessionId: sessionId,
        reason: 'hook_pre_compact',
        compaction: true
      });
      return true;
    }

    return false;
  }

  async dispatchAutoHandoff({ sourceSessionId, reason, reasonDetails, rawText, compaction, nextTaskTitle }) {
    for (const cb of this.triggerCallbacks) {
      try {
        await cb({ sourceSessionId, reason, reasonDetails, rawText, compaction, nextTaskTitle });
      } catch {}
    }

    let ClaudeSessionMaterializer;
    try {
      const mod = await loadMaterializer();
      ClaudeSessionMaterializer = mod.ClaudeSessionMaterializer;
    } catch {
      return;
    }

    const db = openRelayDb(false);
    if (!db) return;

    try {
      const chainLink = db
        .prepare('SELECT * FROM session_chain WHERE next_session_id = ? ORDER BY sequence DESC LIMIT 1')
        .get(sourceSessionId);

      const run = chainLink ? pickRun(db, chainLink.run_id) : pickRun(db);
      if (!run || TERMINAL_STATES.has(run.state)) return;

      const nextEpoch = (chainLink ? chainLink.epoch : run.current_epoch) + 1;
      const nextSequence = (chainLink ? chainLink.sequence : 1) + 1;

      const title =
        reason === 'domain_shift'
          ? `🚀 [Relay跨领域隔离] Epoch ${nextEpoch}: ${nextTaskTitle || '新领域任务'}`
          : `🚀 [Relay自动交接] Epoch ${nextEpoch}: ${compaction ? '上下文无损续接' : run.goal || '阶段接力'}`;
      const materializer = new ClaudeSessionMaterializer(this.options.runnerOptions ?? {});
      const wsPath = run.workspace_path ?? process.cwd();

      let nextPrompt = compaction
        ? `【Agent Relay 自动续接】前序 Claude 会话 (${sourceSessionId}) 上下文已达上限，已由 PreCompact 钩子无缝移交至本会话。请继续执行前序未竟任务。`
        : `【Agent Relay 自动接力】已承接来自前序 Claude 会话 (${sourceSessionId}) 的交接成果。请开始执行 Epoch ${nextEpoch} 阶段任务。`;

      if (reason === 'domain_shift') {
        nextPrompt = `【Agent Relay 跨领域隔离接力 (Domain Shift)】检测到用户新指令属于独立领域（${reasonDetails || '跨领域'}）。前序 Claude 会话 (${sourceSessionId}) 已安全封存，已将 CAS 单写租约移交至本独立会话执行，避免长上下文污染。\n\n【用户新指令】\n${rawText}`;
      }

      const result = await materializer.materializeSession({
        workspacePath: wsPath,
        title,
        epoch: nextEpoch,
        runId: run.run_id,
        model: run.model ?? 'sonnet',
        effort: run.effort ?? 'high',
        userMessage: nextPrompt
      });

      const handoffId = `handoff-${run.run_id}-ep${nextEpoch}-${Date.now()}`;
      db.prepare(`
        INSERT INTO session_chain (
          run_id, sequence, prev_session_id, next_session_id,
          adapter, provider, model, effort, epoch, handoff_id, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        run.run_id,
        nextSequence,
        sourceSessionId,
        result.sessionId,
        'claude',
        run.provider ?? 'anthropic',
        run.model ?? 'sonnet',
        run.effort ?? 'high',
        nextEpoch,
        handoffId,
        reason,
        Date.now()
      );

      db.prepare(`
        UPDATE runs SET current_session_id = ?, current_epoch = ?, handoff_count = handoff_count + 1, updated_at = ? WHERE run_id = ?
      `).run(result.sessionId, nextEpoch, Date.now(), run.run_id);

      const notice = formatHandoffRedirectionNotice({
        target: 'claude',
        sessionId: result.sessionId,
        title,
        epoch: nextEpoch,
        reason,
        reasonDetails: reasonDetails || (reason === 'domain_shift' ? '跨领域指令隔离交接' : compaction ? '上下文压缩自动续接' : '阶段任务完成')
      });
      console.log(notice);

      console.log(
        `[agent-relay-claude-hook] ✅ 自动交接成功：新 Claude 会话已静默物化并启动 -> [${result.sessionId}] ${title}`
      );
    } catch (e) {
      console.error('[agent-relay-claude-hook] 自动交接失败:', e);
    } finally {
      db.close();
    }
  }
}

/**
 * Claude host entry point. Observes session events (when opted in) and registers
 * the 6 native `relay_*` control tools when a tool registry is available.
 */
export function apply(ctx) {
  const hasOn = typeof ctx?.on === 'function';
  const hasInject = typeof ctx?.inject === 'function';
  const hasDirectTools = !hasInject && typeof ctx?.tools?.register === 'function';

  if (!ctx || (!hasOn && !hasInject && !hasDirectTools)) {
    throw new TypeError('agent-relay-claude plugin requires a context with on(), inject(), or tools');
  }

  if (hasOn) {
    const hook = new ClaudeHandoffHook(ctx);
    hook.install();

    ctx.on('session/event', (session, event) => {
      const destination = process.env.AGENT_RELAY_EVENT_LOG;
      if (!destination) return;

      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.appendFileSync(
        destination,
        JSON.stringify({
          source: 'claude_event',
          sessionId: session?.id ?? session?.sessionId ?? null,
          event
        }) + '\n',
        'utf8'
      );
    });
  }

  if (hasInject) {
    ctx.inject(['tools'], (c) => {
      registerRelayTools(c.tools);
    });
  } else if (hasDirectTools) {
    registerRelayTools(ctx.tools);
  }
}

/**
 * Built-in MCP stdio server so Claude Code (`.claude/.mcp.json` or `settings.json` mcpServers)
 * can load the 6 `relay_*` control tools natively over JSON-RPC 2.0 stdio.
 */
export function startMcpStdioServer(input = process.stdin, output = process.stdout) {
  const toolsMap = new Map(getRelayTools().map((t) => [t.name, t]));
  const rl = readline.createInterface({ input });

  const send = (payload) => {
    output.write(JSON.stringify(payload) + '\n');
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return;

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-relay-claude', version: '0.1.4' }
          }
        });
      } else if (method === 'tools/list') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: [...toolsMap.values()].map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.parameters
            }))
          }
        });
      } else if (method === 'tools/call') {
        const tool = toolsMap.get(params?.name);
        if (!tool) {
          send({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${params?.name}` }
          });
          return;
        }
        const value = await tool.execute(params?.arguments ?? {});
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            isError: value?.applied === false || value?.found === false
          }
        });
      } else {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` }
        });
      }
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: String(err) }
      });
    }
  });

  return () => rl.close();
}

/**
 * Agent Relay CLI entry point. Claude-specific implementation stays behind the
 * plugin boundary while the controller consumes the shared adapter contract.
 */
export async function createRuntime({ cwd, dataDir, claudeBinPath, runner, runnerOptions = {} }) {
  if (typeof cwd !== 'string' || !cwd) throw new TypeError('cwd is required');
  if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('dataDir is required');

  const adapterDir = resolveClaudeAdapterDir();
  const [{ ClaudeAdapter }, { ClaudeProcessRunner }, { TwoPhaseHandshakeCoordinator }] = await Promise.all([
    import(pathToFileURL(path.join(adapterDir, 'claude-adapter.ts')).href),
    import(pathToFileURL(path.join(adapterDir, 'runner.ts')).href),
    import(pathToFileURL(path.join(adapterDir, 'handshake.ts')).href)
  ]);

  const effectiveRunner =
    runner ??
    new ClaudeProcessRunner({
      ...runnerOptions,
      ...(claudeBinPath ? { binPath: claudeBinPath } : {}),
      cwd: runnerOptions.cwd ?? cwd
    });

  const adapter = new ClaudeAdapter({ runner: effectiveRunner });

  return {
    adapter,
    adapterName: 'claude',
    createCoordinator: (deps) =>
      new TwoPhaseHandshakeCoordinator(deps.stateMachine, deps.leaseManager, deps.workspaceKey),
    shutdown: () => adapter.shutdown()
  };
}

if (process.argv.includes('--mcp-stdio') && process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  startMcpStdioServer();
}
