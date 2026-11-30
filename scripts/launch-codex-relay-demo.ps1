param([switch]$Child, [switch]$PrintCommand)
$ErrorActionPreference = 'Stop'

$demoRoot = Join-Path $env:TEMP 'agent-relay-codex-single-shell'
$runnerPath = Join-Path $PSScriptRoot 'demo-live-codex-relay.mjs'

if (-not $Child -and -not $PrintCommand) {
    $childArgs = '-NoLogo -NoProfile -ExecutionPolicy Bypass -NoExit -File "{0}" -Child' -f $PSCommandPath
    $window = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList $childArgs -WorkingDirectory $env:TEMP -WindowStyle Normal -PassThru
    Write-Host "Opened one Codex demo window. PowerShell PID: $($window.Id)"
    exit 0
}

if (-not $PrintCommand) { $Host.UI.RawUI.WindowTitle = 'Codex CLI - Agent Relay Demo' }
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$runId = "relay-codex-single-shell-$stamp"
$dataDir = Join-Path $demoRoot "$runId-state"
$workspace = Join-Path $demoRoot "$runId-workspace"
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
New-Item -ItemType Directory -Path $workspace -Force | Out-Null

$codexExe = Join-Path $env:APPDATA 'npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'
if (-not (Test-Path -LiteralPath $codexExe)) {
    Write-Error "Codex executable not found: $codexExe"
    Read-Host 'Press Enter to close'
    exit 1
}

$runnerCommand = 'node --experimental-strip-types ' + ((@($runnerPath, $dataDir, $workspace, $runId, $codexExe) | ForEach-Object { "'" + $_.Replace("'", "''") + "'" }) -join ' ')
if ($PrintCommand) { Write-Output $runnerCommand; exit 0 }
$task = @"
请只调用一次 shell 命令，运行已经准备好的真实 Agent Relay 演示：
$runnerCommand

不要先扫描或检查仓库，不要逐条运行 Get-Content、rg、进程查询或其他命令。通过这一次 runner 调用实时显示 Relay 事件，并原样报告它输出的最终状态、进度、handoff 数量和 session ID。若失败，报告实际错误，不得声称成功。
"@

Write-Host "PowerShell PID: $PID"
Write-Host "Window title: $($Host.UI.RawUI.WindowTitle)"
Write-Host "Relay workspace: $workspace"
Write-Host "Run ID: $runId"
Write-Host 'Starting Codex with the task as its initial PROMPT argument.'
Write-Host ''

$codexArgs = @(
    '--no-alt-screen',
    '--no-daemon',
    '--model', 'gpt-6-luna',
    '--config', 'model_reasoning_effort=low',
    '--config', 'notify=[]',
    '-C', $workspace,
    '--sandbox', 'workspace-write',
    $task
)
$env:CODEX_BIN_PATH = $codexExe
& $codexExe @codexArgs
$cliExitCode = $LASTEXITCODE

Write-Host ''
Write-Host "Codex CLI exited with code $cliExitCode"
Read-Host 'Press Enter to close this window'
exit $cliExitCode
