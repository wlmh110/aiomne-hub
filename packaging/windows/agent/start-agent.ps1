#Requires -Version 5.1
<#
.SYNOPSIS
  Launch the bundled AIOmne agent (agent.cjs) using the saved desktop settings.

.DESCRIPTION
  Installed as <install>\resources\agent\start-agent.ps1 and started by the per-user
  scheduled task "AIOmne-Agent" at logon (registered by install-agent.ps1).

  The task action is powershell.exe -WindowStyle Hidden running this script, which:
    1. lets the agent read its per-user settings, or wait for first-time setup,
    2. picks the runtime recorded by install-agent.ps1 in agent-runtime.json; falls back to
       the portable Node.js bundled next to this script (<agent dir>\node.exe), then to a
       system Node.js on PATH, and finally (Electron client only) to AIOmne.exe in
       ELECTRON_RUN_AS_NODE mode
    3. appends the agent output to %LOCALAPPDATA%\AIOmne\logs\agent.log and waits for it.

  Runs in the foreground on purpose: the scheduled task's restart-on-failure settings
  (1 minute interval, 999 retries) restart the agent if it ever exits.

.NOTES
  ASCII only - executed by Windows PowerShell 5.1 (powershell.exe), including from NSIS.
#>
[CmdletBinding()]
param(
    [string]$Config = ''
)

$ErrorActionPreference = 'Continue'

$agentDir = $PSScriptRoot
Set-Location -LiteralPath $agentDir

$logDir = Join-Path $env:LOCALAPPDATA 'AIOmne\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir 'agent.log'

# Simple single-file rotation so the log cannot grow forever.
try {
    if ((Test-Path -LiteralPath $logFile) -and ((Get-Item -LiteralPath $logFile).Length -gt 5MB)) {
        Move-Item -LiteralPath $logFile -Destination (Join-Path $logDir 'agent.1.log') -Force
    }
}
catch { }

function Write-Log([string]$Message) {
    try {
        Add-Content -LiteralPath $logFile -Value ('[{0}] {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message)
    }
    catch { }
}

Write-Log 'start-agent: starting'

$agentBundle = Join-Path $agentDir 'agent.cjs'
if (-not (Test-Path -LiteralPath $agentBundle)) {
    Write-Log "ERROR: agent bundle missing: $agentBundle"
    exit 2
}

# New scheduled tasks pass no overrides. Keep explicit -Config for manual
# starts and older tasks. PowerShell 5.1 drops empty arguments, so never
# pass a bare --token or let a blank template shadow the desktop settings.
$arguments = @($agentBundle)
if ($Config) {
    if (Test-Path -LiteralPath $Config -PathType Leaf) {
        try {
            $cfg = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        }
        catch {
            Write-Log 'ERROR: invalid config JSON'
            exit 2
        }
        if (([string]$cfg.token).Trim()) {
            $hub = if ($cfg.hub) { [string]$cfg.hub } else { 'ws://127.0.0.1:8787' }
            $room = if ($cfg.room) { [string]$cfg.room } else { 'main' }
            $mode = ([string]$cfg.mode).ToLowerInvariant()
            if (@('plan', 'edit', 'bypass') -notcontains $mode) { $mode = 'plan' }
            $arguments += @('--hub', $hub, '--token', [string]$cfg.token, '--room', $room, '--mode', $mode)
            if ($cfg.name) { $arguments += @('--name', [string]$cfg.name) }
            if ($cfg.e2e) { $arguments += @('--e2e', [string]$cfg.e2e) }
            $tags = @($cfg.tags | Where-Object { $_ })
            if ($tags.Count) { $arguments += @('--tags', ($tags -join ',')) }
        }
    }
    elseif ($Config -ne (Join-Path $agentDir 'agent-config.json')) {
        Write-Log 'ERROR: explicitly requested config not found'
        exit 2
    }
}

# Runtime chosen at install time (install-agent.ps1 wrote agent-runtime.json). Prefer the
# runtime bundled next to this script so the task keeps working even if agent-runtime.json
# is missing or a system Node.js was removed after installation.
$runtime = ''
$runtimeExe = ''
$bundledNode = Join-Path $agentDir 'node.exe'
$runtimeFile = Join-Path $agentDir 'agent-runtime.json'
if (Test-Path -LiteralPath $runtimeFile) {
    try {
        $rt = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
        if ($rt.runtime -eq 'node' -and $rt.nodeExe -and (Test-Path -LiteralPath $rt.nodeExe)) {
            $runtime = 'node'; $runtimeExe = $rt.nodeExe
        }
        elseif ($rt.runtime -eq 'electron' -and $rt.electronExe -and (Test-Path -LiteralPath $rt.electronExe)) {
            $runtime = 'electron'; $runtimeExe = $rt.electronExe
        }
    }
    catch { }
}

# Fallbacks: the bundled portable Node.js, node from PATH, then an Electron-client install
# (<install>\resources\app.asar + AIOmne.exe; the Tauri binary embeds no Node.js).
if (-not $runtimeExe -and (Test-Path -LiteralPath $bundledNode)) {
    $runtime = 'node'; $runtimeExe = $bundledNode
}
if (-not $runtimeExe) {
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCommand -and $nodeCommand.Source) { $runtime = 'node'; $runtimeExe = $nodeCommand.Source }
}
if (-not $runtimeExe) {
    $parentDir = Split-Path $agentDir -Parent
    $grandParentDir = Split-Path $parentDir -Parent
    foreach ($installRoot in @($parentDir, $grandParentDir)) {
        if (-not $installRoot) { continue }
        $candidate = Join-Path $installRoot 'AIOmne.exe'
        if ((Test-Path -LiteralPath $candidate) -and (Test-Path -LiteralPath (Join-Path $installRoot 'resources\app.asar'))) {
            $runtime = 'electron'; $runtimeExe = $candidate; break
        }
    }
}
if (-not $runtimeExe) {
    Write-Log 'ERROR: no runtime found (bundled node.exe missing, no Node.js on PATH, no Electron AIOmne.exe)'
    exit 2
}

Write-Log "runtime: $runtime ($runtimeExe)"
# The arguments include the room token and E2E secret. Never log the command line.

if ($runtime -eq 'electron') {
    # Electron 33 embeds Node.js; this switch makes the app binary behave like node.exe.
    $env:ELECTRON_RUN_AS_NODE = '1'
}

# The agent exits if Task Scheduler stops this foreground launcher.
$env:AIOMNE_TASK_LAUNCHER = '1'
try {
    & $runtimeExe @arguments 2>&1 | ForEach-Object { Write-Log ([string]$_) }
    $exitCode = $LASTEXITCODE
}
catch {
    Write-Log "ERROR: failed to start agent: $($_.Exception.Message)"
    $exitCode = 1
}

if ($null -eq $exitCode) { $exitCode = 0 }
Write-Log "agent exited with code $exitCode"
exit $exitCode
