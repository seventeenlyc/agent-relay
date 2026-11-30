# @zwc_seventeen17/agent-relay-codex

将宏观任务列表交给一个前台 supervisor，使用独立 Codex app-server 线程逐阶段执行。需要 Node.js 22.13 或更高版本，以及可用的原生 Codex CLI。

## 从 npm 0.1.x 升级

安装 `npm install -g @zwc_seventeen17/agent-relay-codex@0.2.0`。Codex 阶段使用 `agent-relay-codex-dispatch`。旧版 `--target=claude` 和 `ClaudeRelayDispatcher` 已移至 `agent-relay-claude` 的 `agent-relay-claude-dispatch` 和 `agent-relay-claude/dispatch`。旧版写库函数 openRelayDatabase 不再从 Codex 调度入口导出。查询运行、暂停与恢复请使用下表中的 MCP 工具。

## 执行与控制

```powershell
$env:CODEX_RELAY_MODEL = "gpt-6-luna"
$env:CODEX_RELAY_EFFORT = "low"
node <安装目录>/skills/agent-relay/scripts/dispatch.mjs --workspace=<工作区> --file=<tasks.json>
```

任务输入可为 Markdown 列表、字符串数组、`{ plan: [{ step, status }] }` 或 `[{ taskId, title, prompt }]`。任务 ID 必须唯一；空输入和无法监督的 `wait: false` 会被拒绝。每个阶段必须返回带验证证据的 `UNIT_RESULT`，失败、超时、中断和未知结果会停在 `RECOVERY_REQUIRED`，不能启动后继阶段。

`relay.db` 使用规范化的物理工作区路径隔离运行。控制器持有 CAS 写租约，接手线程先以 RPC 只读沙箱校验原始输入、任务快照和工作区文件内容，再获得新 epoch 的执行令牌及实际下一阶段提示。CLI 返回完整 JSON；成功退出码为 0，未完成为 3，输入/启动错误为 1。

| 工具 | 行为 |
| --- | --- |
| `relay_status` | 查询真实持久状态和待处理控制请求 |
| `relay_pause` | 请求在下一个安全边界暂停 |
| `relay_resume` | 请求仍存活的 supervisor 从 PAUSED 继续 |
| `relay_stop` | 请求立即中断；确认停止后才能取消运行和释放租约 |
| `relay_chain` | 查询逻辑会话、原生 threadId、epoch 和模型链 |
| `relay_materialize` | 同步已经存在的受管线程，避免重复创建/执行任务 |

上述工具参数都是 `{ run_id?: string }`。存在多个活动运行时必须显式指定 run_id。控制工具的 `applied: true` 表示请求已记录；使用 `relay_status` 确认实际状态。默认暂停保持 supervisor 存活；已确认 supervisor 退出的安全暂停可以使用 `dispatch.mjs --workspace=<原工作区> --resume=<runId>` 继续同一原生线程。运行中进程或不确定的执行结果需要显式恢复处理，不能自动重放。

## MCP 和事件范围

从插件目录加载 `.codex-plugin/plugin.json` 与 `.mcp.json`；MCP 配置的 `cwd: "."` 相对插件根解析。直接配置 MCP 时，给 `node` 的入口参数使用安装目录下 `lib/index.js` 的绝对路径，也可以使用 npm bin `agent-relay-codex-mcp`。

MCP stdio 服务提供上述六个运行控制工具，以及 relay_compaction_status、relay_compaction_ack 两个原生聊天交接工具（合计八个）。独立服务不能监听用户主聊天。流水线会订阅自己创建的 app-server 会话事件；`apply(ctx)` 仅在支持 `session/event` 的宿主中安装观察桥。标记/压缩事件必须属于 RUNNING 状态下当前租约持有者，持久去重后只记录证据，由控制器在安全边界决定是否交接。`thread/compacted` 表示已经压缩，不能承诺 PreCompact 拦截或无损截断预防。

## 原生生命周期钩子

插件清单显式注册 `hooks/hooks.json` 中的 `PostCompact`、`SessionStart`、`Stop`，它们会出现在 Codex 的“设置 → 钩子”中。新定义须由用户在该页面审核并信任；插件安装或 MCP 工具可用不代表钩子已经获准运行。

`PostCompact` 只按真实 transcript 中的已完成压缩检查点计数，并持久去重。默认累计三次后保存交接包；阈值可用 `AGENT_RELAY_COMPACTION_LIMIT` 设置为 1–1000。`SessionStart` 加载待处理状态；`Stop` 最多请求一次交接续轮，仍未确认则停止，避免无限循环。

`relay_compaction_status` 参数为 `{source_session_id, transcript_path}`，查询压缩计数和交接状态；`relay_compaction_ack` 参数为 `{request_id, source_session_id, target_thread_id}`，只记录调用方提供的真实后继 ID，不创建聊天、不验证任务完成。安装插件不授权创建聊天；只有用户明确要求新聊天时，才可使用宿主原生创建入口，成功后再确认交接。未获授权或无法取得真实后继 ID 时保留 pending，不伪报成功。

主聊天的原生钩子与受管阶段控制器分开：`AGENT_RELAY_MANAGED_RUN` 标记的 worker 跳过这些钩子，由既有任务图/CAS 控制器接力，不能同时触发另一个原生聊天交接。

## 会话落盘与恢复证据

原生 CLI 使用 `windowsHide: true`，隔离 CODEX_HOME 保留用户的模型、provider、沙箱和审批设置，并移除嵌套 MCP/notify 配置。准备阶段强制只读；执行阶段遵循原配置的沙箱、联网权限和附加写目录，未配置时使用不联网的 workspace-write。会话先原子复制并校验 JSONL，再尝试导入兼容的线程索引。原始目录只有在全部会话持久复制、索引校验通过且运行到达终态后才清理。索引不兼容、缺失或复制失败会返回 `sync.errors` 和 `retainedHome`；不得据文件复制成功就宣称桌面侧边栏可见，也不会改写 `.codex-global-state.json`。

旧版固定 `ws-relay-codex` 数据先生成 SQLite 备份，再按物理路径迁移。旧活动运行进入 `RECOVERY_REQUIRED`，保留原任务与会话，不能通过标成完成来清除冲突。

## 维护与验证

在源码仓库运行 `npm ci`、`npm run build:codex-plugin`、`npm run check:codex-plugin` 和 `npm test`。`lib/*.js` 由规范 TypeScript 源码生成；仓库入口和 npm 包使用同一实现。打包测试会运行 `npm pack`，解包到仓库外，验证八个 MCP 工具、原生钩子和成功/失败/中断/超时路径。

许可证：[MIT](LICENSE)。插件路径规则参考 [OpenAI 官方文档](https://developers.openai.com/api/docs/guides/agents-api/tools/plugins)。
