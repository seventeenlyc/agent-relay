---
name: agent-relay
description: "当用户需要长上下文长链路任务分段、多阶段任务自动交接（Handoff）、或者需要跨会话物理隔离并在 Codex CLI 中自动创建独立后台线程（Thread）时使用。核心规划约束：严格区分宏观 Relay 阶段与微观子代理！只有需要重置上下文、移交写租约的宏观阶段才列为 Relay 任务；子任务负责当前阶段内部并发打杂，绝不上报为全局阶段任务，杜绝线程爆炸与控制台乱弹窗。"
---

# Agent Relay: Codex CLI 多线程物理隔离与自动化静默接力技能

## 概述与核心守则

Agent Relay 是专为长上下文、长链路工程任务设计的**多线程物理隔离与状态机安全接力框架**。
在 OpenAI Codex CLI 环境中运行时，必须恪守以下核心守则：

1. **绝对禁止单线程包揽全局**：
   - 严禁在当前主对话窗口中一次性完成整个工程的所有阶段。
   - 当前窗口只负责**调度（Dispatching）与监控（Monitoring）**，所有宏观阶段性工作必须派发到新建的独立 Codex 线程（Thread）中执行。
2. **后台静默物化（Windows 严禁闪烁黑色终端弹窗）**：
   - 每个 Epoch（阶段）必须通过原生 `codex.exe app-server --stdio`（`windowsHide: true`）调用 `thread/start` 创建独立持久化线程，并将阶段标题（如 `🚀 [Relay] Epoch 1: ...`）置于首条消息顶部以便在 `codex resume` 与侧边栏中清晰检索。
   - **默认隐藏一切额外终端窗口**：严禁在 Windows 下通过 `cmd.exe` / `powershell.exe` 包装脚本循环拉起新窗口，必须直接调用内置 `dispatch.mjs` 或 `relay_materialize` 工具静默完成。
3. **真实自主推理與模型锁定**：
   - 必须通过 `turn/start` 将任务投递至新线程中，显式锁定 `model` 与 `model_reasoning_effort`，由该线程独立调用工具完成并落盘至 `~/.codex/sessions/`。

---

## ⚡ 核心铁律：任务分层规划法则（宏观 Relay vs 微观 Subagent）

由于插件内置了**监听任务完成与交接标记的自动触发钩子（`CodexHandoffHook`）**，**严禁混淆宏观阶段与微观子任务**。必须严格遵循以下分层规划原则：

### 1. 宏观接力任务（Relay Epochs）——【必须列入规划】
- **定义**：具有独立里程碑价值、必须彻底清空重置上下文空间、必须独占写租约（CAS Lease）的大阶段。
- **规划粒度**：全流程通常只规划 **2 ~ 4 个 Epoch**（例如：`Epoch 1: 扫描与依赖分析` -> `Epoch 2: 核心重构与压测` -> `Epoch 3: 全局报告收敛`）。
- **执行效果**：每个 Epoch 会由调度器或钩子通过 `codex app-server --stdio` 新建独立持久化线程并静默派发执行（零弹窗）。

### 2. 微观子代理工作（Micro Subagents）——【绝对不要列为全局任务】
- **定义**：某个 Epoch 内部的临时辅助动作，如并行读取多个文件、执行局部语法检查、运行单个测试脚本、多角度数据调研等。
- **规划铁律**：**严禁将微观辅助动作列为全局阶段任务！严禁为每个小动作触发 Relay 换棒！**
- **执行方式**：在当前 Epoch 线程内部直接调用本地工具消化完成，**结果在当前线程内部汇总**。
- **杜绝两类反模式（Anti-Patterns）**：
  - ❌ **线程爆炸（Thread Explosion）**：把“查文件A”、“查文件B”列为独立 Epoch，导致后台刷屏创建十几个 Codex 线程；
  - ❌ **单窗臃肿（Single Thread Bloat）**：把耗费数万 Token 的大阶段全堆在一个线程硬抗，导致触发上下文压缩截断。

### 3. 一秒定性速查表

| 工作特征 | 处理方式 | 是否新建独立 Codex 线程？ |
| :--- | :--- | :--- |
| **需要彻底重置 Token 上下文的大里程碑** | **列为 Relay 阶段任务（Epoch）** | ✅ **是**（后台静默新建 Thread，零弹窗） |
| **需要移交单写者 CAS 租约的核心代码修改** | **列为 Relay 阶段任务（Epoch）** | ✅ **是**（后台静默新建 Thread，零弹窗） |
| **阶段内部的多目录并行搜索/调研** | **当前线程内工具/子任务** | ❌ **否**（在当前线程内部消化） |
| **临时运行一个测试用例或检查类型** | **直接调用本地工具** | ❌ **否**（在当前线程内部消化） |
| **汇总多角度数据供当前阶段决策** | **当前线程内并行收集** | ❌ **否**（在当前线程内部消化） |

---

## 快速使用指南（支持“任务列表”直接触发，严禁手写临时代理）

> **重要说明**：当用户提供**任务列表（Task List / Markdown `- [ ]` 清单 / `1. 2. 3.` 编号列表）**或要求拆分任务列表接力执行时：
> 1. **无需用户手写脚本路径或 JSON 结构**：Agent 应自动提取用户的宏观任务列表（如有内置 `update_plan` 工具可同步登记任务列表状态）；
> 2. **直接将任务列表交给 `dispatch.mjs` 自动触发接力**：`dispatch.mjs` 原生支持直接传入 **Markdown 任务列表（`- [ ] ...` / `1. ...`）**、**`update_plan` 结构（`{ plan: [{ step, status }] }`）**、**字符串数组（`["任务1", "任务2"]`）** 或 **阶段对象数组（`[{ title, prompt }]`）**；
> 3. **每完成一项任务自动换棒并落库 `task_snapshots`**：每当列表中的一个宏观任务单元完成（`reason = "unit_completed"`），调度器自动在 `relay.db` 的 `task_snapshots` 表记录任务列表状态快照（`pending` -> `in_progress` -> `completed`），静默拉起下一个独立 Codex 线程，并实时同步到 `~/.codex/state_5.sqlite`（用户在 `/resume` 中立即可见）。

### 方式一：任务列表直接触发多阶段接力（推荐）

可将 Markdown 任务列表、字符串数组或 `stages.json` 写入 `%TEMP%\relay-tasks.json`（使用 UTF-8 编码），直接调用一次 `dispatch.mjs`：

```bash
node -e "require('fs').writeFileSync(require('path').join(require('os').tmpdir(),'relay-tasks.json'), JSON.stringify([
  '任务 1：盘点 packages/core 核心导出符号与状态机定义',
  '任务 2：核对 integrations/codex-package 的 6 个工具与钩子配置',
  '任务 3：汇总前两阶段结论并验证 relay.db 中 task_snapshots 与 session_chain 闭环'
], null, 2), 'utf8')"
node "C:\Users\21666\.agents\skills\agent-relay\scripts\dispatch.mjs" --workspace="." --tasks="%TEMP%\relay-tasks.json"
```

也支持直接读取 Markdown 任务清单文件（`tasks.md`）：

```markdown
- [ ] 盘点 packages/core 导出符号：读取 packages/core/src/index.ts 并输出核心导出项
- [ ] 校验接力台账与任务快照：根据自动注入的前序摘要与 task_snapshots 确认接力闭环
```

```bash
node "C:\Users\21666\.agents\skills\agent-relay\scripts\dispatch.mjs" --workspace="." --tasks="tasks.md"
```

---

### 方式二：在 Agent 脚本中直接引用 `CodexRelayDispatcher`

```javascript
import { CodexRelayDispatcher } from 'C:/Users/21666/.agents/skills/agent-relay/scripts/dispatch.mjs';

const dispatcher = new CodexRelayDispatcher(process.cwd());
const result = await dispatcher.runPipeline([
  '- [ ] 扫描分析：扫描当前工作区核心包结构并输出统计',
  '- [ ] 报告汇总：承接上一阶段发现并输出验收报告'
]);
console.log(result);
```

---

## 原生控制工具一览（由 agent-relay-codex 插件 / MCP 自动注入）

Codex CLI 环境已内嵌以下 6 个原生控制工具，Agent 可随时调用：

| 工具名称 | 作用说明 | 参数说明 |
| :--- | :--- | :--- |
| `relay_status` | 查询当前 Relay 运行状态、阶段代数、线程 ID 与单元进度 | `{ run_id?: string }` |
| `relay_pause` | 在下一个安全边界注入暂停意图（安全断点） | `{ run_id?: string }` |
| `relay_resume` | 从 PAUSED 状态恢复执行 | `{ run_id?: string }` |
| `relay_stop` | 立即停止 Relay 运行并撤销租约 | `{ run_id?: string }` |
| `relay_chain` | 查询全链路跨线程父子链（谁交接给谁、模型、交接原因） | `{ run_id?: string }` |
| `relay_materialize` | 将指定运行或交接链静默物化为独立 Codex 线程 | `{ run_id?: string, workspace_path?: string }` |

---

## 自动触发钩子机制（`CodexHandoffHook`）

`agent-relay-codex` 插件在宿主与 `app-server` 事件流上挂载了三类自动监听钩子：

1. **任务列表单元完成触发钩子（Task List / Plan Unit Completion Hook）**：
   - 监听 `turn/plan/updated`、`plan/updated`、`task_list/updated` 与 `update_plan` / `TodoWrite` 工具完成事件；
   - 当任务列表中的当前宏观任务单元状态变为 `completed` 且仍有未完成的后继任务单元（`unitCompleted && hasMoreUnits`）时，自动触发 `reason = "unit_completed"` 跨线程交接，静默创建下一阶段 Codex 线程执行列表中的下一项任务，并将任务列表快照写入 `relay.db` 的 `task_snapshots` 表。
2. **PreCompact 自动交接钩子**：
   - 监听 `thread/compacted` / `compaction/start` 事件；
   - 当上下文长度逼近模型极限即将触发破坏性总结时，钩子自动将当前状态打包，静默创建下一个 Epoch Codex 线程并无缝续接。
3. **交接标记自动触发钩子（Marker Trigger Hook）**：
   - 当任意线程中 Agent 的回复末尾包含 `HANDOFF_ACK_START ... HANDOFF_ACK_END` 或 `【触发下一阶段交接】` 标记时，钩子自动识别 ACK 内容并启动后继 Epoch 线程。
   - **注意**：阶段内部的轻量操作绝不输出交接标记，只有当前 Epoch 整体宣告完成时才输出交接标记！
