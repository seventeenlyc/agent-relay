# Codex Relay Windows repair (2026-09-29)

The Codex adapter now serializes briefing, authorization and task messages. A
terminal notification received before the `turn/start` response is retained by
turn ID. Failed/interrupted turns return an error instead of successful
quiescence. Missing notifications are reconciled against the matching turn in
`thread/read`; idle status alone never proves that a task succeeded.

The requested model/effort is sent to thread configuration and every turn.
Recovery events retain thread/turn state, last notification/output times, polling
errors, and bounded stdout/stderr tails. The live demo refuses inference unless
the server confirms `gpt-6-luna` and `low`.

## Reproduce

From the repository, run `scripts/launch-codex-relay-demo.ps1` for the interactive
demo. It opens one intentional terminal. The outer CLI uses `--no-daemon`,
`--model gpt-6-luna`, `--config model_reasoning_effort=low`, and
`--config notify=[]`. These overrides are local to the demo, including disabling
the turn-ended notifier. The inner Relay uses native `codex.exe` with
`windowsHide`; there is no new PowerShell process for each Relay status poll.

For headless validation, invoke `node --experimental-strip-types
scripts/demo-live-codex-relay.mjs <absolute dataDir> <absolute workspace> <runId>`.
Set `CODEX_BIN_PATH` to the native executable if it is not on PATH. Use a new run
ID and directory for each run. This is a text-only transport/handoff demonstration;
it does not certify a coding task or independent workspace-hash verification by
the model. The controller validates the returned ACK and lease transition.

`probes/codex/probe-shell-window.mjs` separately executes one real read-only
PowerShell command with `gpt-6-luna / low`. `watch-console-windows.ps1` records
visible console/Windows Terminal SHOW events through WinEventHook. The console
probe's final output alone is not proof that no window flashed; inspect the
watcher log covering the same time interval.

## Evidence and limits

The previous user run ending in `RECOVERY_REQUIRED`, `0/2`, and zero handoffs
remains a failed run. Independent repair retest
`relay-fix-gpt6luna-low-20260929-02` completed `2/2` with one handoff and exit 0.
The shell probe executed `Write-Output RELAY_WINDOW_PROBE`, exit 0, with the
server confirming the requested model and effort. A 150-second watcher covering
both tests recorded zero visible console/Terminal SHOW events.

Windows popup reports also exist upstream for
[shared daemon commands](https://github.com/openai/codex/issues/48356) and
[the native PowerShell parser](https://github.com/openai/codex/issues/18984).
The launcher changes are a scoped workaround; they do not patch the installed
Codex binary or establish that every standalone Codex launch is flash-free.
The protocol follows the [app-server turn lifecycle](https://learn.chatgpt.com/docs/app-server).

The full repository suite passed 391 tests after the adapter/controller repair.
After adding the queued-failure regression, the focused lifecycle/engine suite
passed 34 tests. Repository demo run `relay-fix-gpt6luna-low-20260929-03` also
completed `2/2`, one handoff, exit 0; both `thread/start` responses explicitly
reported `gpt-6-luna / low`.

The interactive native CLI was tested with the launcher overrides above. Its
header reported `GPT-6-Luna low`, it ran `Write-Output RELAY_CLI_WINDOW_PROBE`,
reported the matching output, and exited cleanly via `/exit` (exit 0). A separate
90-second watcher covering that turn recorded no visible console/Terminal SHOW
events. This proves the tested launch path only, not every daemon/desktop path.
Local malformed skill frontmatter warnings remain unrelated to this patch.
