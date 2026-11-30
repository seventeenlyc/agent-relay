---
name: handoff
description: Use Agent Relay in Claude Code to hand an independent task to a new Claude session or inspect the state of a managed relay.
---

首轮直接处理用户任务。当前任务的纠错、测试和后续步骤留在原会话。独立新任务由 UserPromptSubmit 钩子判断并启动新的 Claude Code 会话。收到成功交接通知后，用通知中的会话 ID 恢复目标会话。

需要主动移交当前阶段时，先将原始目标、已完成工作、验收证据、未决事项写入交接文档。用 Claude Code 原生 CLI 创建目标会话，给它交接文档的绝对路径和下一步任务，等待目标返回接手证据。使用新 UUID 作为会话 ID。命令格式为：

```sh
claude -p --session-id <uuid> --name "<阶段名称>" -- "<读取交接文档并完成下一阶段的指令>"
```

用 `claude --resume <uuid>` 恢复原生会话。需要查询控制器台账时，调用本插件的 `relay_status` 或 `relay_chain` 并指定运行 ID。单独启动的 Claude 会话通过原生会话 ID 查找。

有明确任务列表时，用本技能目录的 `scripts/dispatch.mjs` 执行 Claude 专用多阶段接力。将 JSON 数组（字符串或包含 title、prompt 的对象）或 Markdown 清单保存到文件。将交接文档的路径写入下一阶段的 prompt。

```sh
node "${CLAUDE_SKILL_DIR}/scripts/dispatch.mjs" --workspace="<工作区>" --tasks="<任务文件>" --json
```

读取返回的 state、runId、各阶段 sessionId，用本插件的 relay_status 和 relay_chain 查询同一 runId。
