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

由于调度器根据经过验证的 UNIT_RESULT 与持久任务图推进阶段，**严禁混淆宏观阶段与微观子任务**。必须严格遵循以下分层规划原则：

### 1. 宏观接力任务（Relay Epochs）——【必须列入规划】
- **定义**：具有独立里程碑价值、必须彻底清空重置上下文空间、必须独占写租约（CAS Lease）的大阶段。
- **规划粒度**：全流程通常只规划 **2 ~ 4 个 Epoch**（例如：`Epoch 1: 扫描与依赖分析` -> `Epoch 2: 核心重构与压测` -> `Epoch 3: 全局报告收敛`）。
- **执行效果**：每个 Epoch 会由受管调度器通过 `codex app-server --stdio` 新建独立持久化线程并静默派发执行（零弹窗）。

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
> 3. **每完成一项任务自动换棒并落库 `task_snapshots`**：每当列表中的一个宏观任务单元完成（`reason = "unit_completed"`），调度器自动在 `relay.db` 的 `task_snapshots` 表记录任务列表状态快照（`pending` -> `in_progress` -> `completed`），静默拉起下一个独立 Codex 线程，并尝试同步到主 CODEX_HOME 的兼容索引；必须检查 sync.visibilityVerified 和 retainedHome，不能承诺立即在侧边栏可见。

### 方式一：任务列表直接触发多阶段接力（推荐）

可将 Markdown 任务列表、字符串数组或 `stages.json` 写入 `%TEMP%\relay-tasks.json`（使用 UTF-8 编码），直接调用一次 `dispatch.mjs`：

```bash
node -e "require('fs').writeFileSync(require('path').join(require('os').tmpdir(),'relay-tasks.json'), JSON.stringify([
  '任务 1：盘点 packages/core 核心导出符号与状态机定义',
  '任务 2：核对 integrations/codex-package 的 6 个工具与钩子配置',
  '任务 3：汇总前两阶段结论并验证 relay.db 中 task_snapshots 与 session_chain 闭环'
], null, 2), 'utf8')"
node "<插件目录>/skills/agent-relay/scripts/dispatch.mjs" --workspace="." --tasks="%TEMP%\relay-tasks.json"
```

也支持直接读取 Markdown 任务清单文件（`tasks.md`）：

```markdown
- [ ] 盘点 packages/core 导出符号：读取 packages/core/src/index.ts 并输出核心导出项
- [ ] 校验接力台账与任务快照：根据自动注入的前序摘要与 task_snapshots 确认接力闭环
```

```bash
node "<插件目录>/skills/agent-relay/scripts/dispatch.mjs" --workspace="." --tasks="tasks.md"
```

---

### 方式二：在 Agent 脚本中直接引用 `CodexRelayDispatcher`

```javascript
import { CodexRelayDispatcher } from '<插件目录>/skills/agent-relay/scripts/dispatch.mjs';

const dispatcher = new CodexRelayDispatcher(process.cwd());
const result = await dispatcher.runPipeline([
  '- [ ] 扫描分析：扫描当前工作区核心包结构并输出统计',
  '- [ ] 报告汇总：承接上一阶段发现并输出验收报告'
]);
console.log(result);
```

---

## 原生控制工具一览（由 agent-relay-codex 插件 / MCP 自动注入）

插件 MCP 服务连接成功后可调用以下六个工具；多个活动运行必须指定 run_id：

| 工具名称 | 作用说明 | 参数说明 |
| :--- | :--- | :--- |
| `relay_status` | 查询当前 Relay 运行状态、阶段代数、线程 ID 与单元进度 | `{ run_id?: string }` |
| `relay_pause` | 在下一个安全边界注入暂停意图（安全断点） | `{ run_id?: string }` |
| `relay_resume` | 从 PAUSED 状态恢复执行 | `{ run_id?: string }` |
| `relay_stop` | 记录停止请求，supervisor 确认中断后取消运行并释放租约 | `{ run_id?: string }` |
| `relay_chain` | 查询全链路跨线程父子链（谁交接给谁、模型、交接原因） | `{ run_id?: string }` |
| `relay_materialize` | 同步已有受管线程，不创建或执行新线程 | `{ run_id?: string }` |

---

## 事件与控制边界

只有调度器自己创建的 app-server 线程能自动提供事件。MCP stdio 入口提供控制工具，不会监听主聊天。支持 session/event 的宿主可以显式安装 apply(ctx) 观察桥。

CodexHandoffHook 仅接受当前 RUNNING 运行、当前租约 owner 和当前 epoch 的标记/压缩事件，并持久去重。观察事件不直接创建线程或推进任务；阶段完成必须由 UNIT_RESULT 和验证证据确认。thread/compacted 发生在压缩之后，不得描述为 PreCompact 预警或无损拦截。

暂停默认保持 supervisor 存活，relay_resume 会在安全边界消费控制意图。确认 supervisor 已退出且运行停在安全 PAUSED 边界时，可调用 dispatch.mjs --workspace=<原工作区> --resume=<runId> 恢复同一原生线程。不确定的 turn 结果停在 RECOVERY_REQUIRED，不能重跑已完成任务。

实际 CLI 测试必须保持用户指定的模型和推理强度。本次修复验证使用 gpt-6-luna / low。查看 JSON 中的有效 model、effort、threadId、sessionFilePath 和 sync 错误；文件存在与桌面侧边栏可见是不同证据。


## Codex 原生钩子

插件包含 PostCompact、SessionStart、Stop 三个生命周期钩子；安装后需在 Codex 设置的“钩子”页面审核、信任当前定义。PostCompact 基于实际已完成压缩记录计数，默认三次后保存交接请求；SessionStart 恢复该状态；Stop 请求一次收尾交接，避免无限续轮。

另提供 relay_compaction_status（source_session_id、transcript_path）与 relay_compaction_ack（request_id、source_session_id、target_thread_id）。确认接口只记录真实创建结果，不创建聊天，也不代表任务已完成。安装或启用插件不授权创建新聊天；只有用户明确要求新聊天时才可调用宿主原生创建工具，否则说明已保存的交接并取得用户授权，保持 pending。不能伪造后继 ID。

由受管调度器创建的 worker 会跳过这套原生聊天钩子，继续使用任务快照与 CAS 租约，避免两个接力流程竞争写权限。
