#Requires -Version 5.1
<#
.SYNOPSIS
  Register (or update) the AIOmne agent as a hidden per-user scheduled task.

.DESCRIPTION
  Installed as <install>\resources\agent\install-agent.ps1 and invoked by the AIOmne
  NSIS installer right after the application files are extracted (customInstall action).
  Can also be run by hand:

    powershell -ExecutionPolicy Bypass -File install-agent.ps1
    powershell -ExecutionPolicy Bypass -File install-agent.ps1 -Config C:\path\agent-config.json
    powershell -ExecutionPolicy Bypass -File install-agent.ps1 -DryRun

  It reads hub / room / token / mode / name / e2e / tags from agent-config.json (default:
  next to this script), resolves a runtime (the portable Node.js bundled next to this
  script when present, otherwise a system Node.js 20+; the Electron client may fall back
  to its own Electron binary in ELECTRON_RUN_AS_NODE mode), writes agent-runtime.json and
  registers the task "AIOmne-Agent" for the current user at logon. No admin rights
  needed: the task lives in the user's own Task Scheduler folder and the app is a
  per-user install.

  The Tauri desktop installer bundles node.exe in this folder, so the machine running the
  agent does not need Node.js installed. The Tauri binary embeds no Node.js, therefore the
  Electron fallback only applies to Electron-client installs (detected by
  <install>\resources\app.asar); a Tauri install without the bundled node.exe fails with a
  clear error instead of registering a task that cannot start.

.NOTES
  ASCII only - executed by Windows PowerShell 5.1 (powershell.exe), including from NSIS.
  Installed as <install>\agent (Tauri) or <install>\resources\agent (Electron).
#>
[CmdletBinding()]
param(
    [string]$Config = '',
    [string]$InstallDir = '',
    [string]$TaskName = 'AIOmne-Agent',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) {
    Write-Host "[aiomne-agent] $Message"
}

$agentDir = $PSScriptRoot
$startScript = Join-Path $agentDir 'start-agent.ps1'
$agentBundle = Join-Path $agentDir 'agent.cjs'
if (Test-Path -LiteralPath (Join-Path $agentDir 'agent-config.example.json')) {
    throw 'This is the installer source directory. Run install-agent.ps1 from the installed application instead.'
}
if (-not (Test-Path -LiteralPath $startScript -PathType Leaf)) { throw "start-agent.ps1 missing next to install-agent.ps1: $agentDir" }
if (-not (Test-Path -LiteralPath $agentBundle -PathType Leaf)) { throw "agent.cjs missing next to install-agent.ps1: $agentDir" }
if (-not $Config) { $Config = Join-Path $agentDir 'agent-config.json' }
$installedConfig = Join-Path $agentDir 'agent-config.json'

if (-not $InstallDir) {
    # Tauri: <install>\agent. Electron: <install>\resources\agent.
    $InstallDir = Split-Path $agentDir -Parent
    if ((Split-Path $InstallDir -Leaf) -eq 'resources') {
        $InstallDir = Split-Path $InstallDir -Parent
    }
}

function Register-AIOmneTray([string]$Root, [switch]$DryRun) {
    $names = @('aiomne-desktop.exe', 'AIOmne.exe')
    if (Test-Path -LiteralPath (Join-Path $Root 'resources\app.asar') -PathType Leaf) {
        $names = @('AIOmne.exe')
    }
    $desktop = $null
    foreach ($name in $names) {
        $candidate = Join-Path $Root $name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $desktop = [IO.Path]::GetFullPath($candidate)
            break
        }
    }
    if (-not $desktop) { return }
    $command = '"{0}" --tray' -f $desktop
    if ($DryRun) {
        Write-Step "DRY-RUN tray login: $command"
        return
    }

    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $appKey = 'HKCU:\Software\AIOmne'
    $previous = (Get-ItemProperty -LiteralPath $appKey -Name TrayLoginPath -ErrorAction SilentlyContinue).TrayLoginPath
    $current = (Get-ItemProperty -LiteralPath $runKey -Name AIOmne -ErrorAction SilentlyContinue).AIOmne
    # The app's autostart switch removes its Run entry. Respect that choice
    # on upgrades, and leave Windows' separate StartupApproved settings alone.
    if (-not $current -and $previous -eq $desktop) {
        Write-Step 'tray:     keeping sign-in disabled'
        return
    }
    if ($current -and $current -notin @($command, ('"{0}"' -f $desktop), $desktop)) {
        Write-Step 'tray:     leaving another installation or custom command untouched'
        return
    }
    foreach ($key in @($runKey, $appKey)) {
        if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
    }
    New-ItemProperty -LiteralPath $runKey -Name AIOmne -PropertyType String -Value $command -Force | Out-Null
    New-ItemProperty -LiteralPath $appKey -Name TrayLoginPath -PropertyType String -Value $desktop -Force | Out-Null
    Write-Step 'tray:     desktop icon registered for sign-in'
}

function Read-AgentConfig([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "agent config not found: $Path"
    }
    try {
        return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    }
    catch {
        throw "agent config is not valid JSON: $Path"
    }
}

function Get-ConfigText($Object, [string]$Name, [string]$Default) {
    $value = $Object.$Name
    if ($null -eq $value) { return $Default }
    return ([string]$value).Trim()
}

$cfg = Read-AgentConfig $Config

$hub = Get-ConfigText $cfg 'hub' 'ws://127.0.0.1:8787'
$token = Get-ConfigText $cfg 'token' ''
$room = Get-ConfigText $cfg 'room' 'main'
$mode = (Get-ConfigText $cfg 'mode' 'plan').ToLowerInvariant()
$name = Get-ConfigText $cfg 'name' ''
$e2e = Get-ConfigText $cfg 'e2e' ''

# End-to-end encryption is the DEFAULT: keep the configured secret, otherwise
# mint one. The hub never receives it; every agent and UI in the fleet must use
# the same value (this machine stores a copy for the operator).
if (-not $e2e) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $e2e = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
}
$tags = @()
if ($cfg.tags) {
    foreach ($tag in @($cfg.tags)) {
        $text = ([string]$tag).Trim()
        if ($text) { $tags += $text }
    }
}

if (-not $room) { $room = 'main' }
if (-not $name) { $name = $env:COMPUTERNAME }
if (-not $hub) { throw 'agent config: hub must not be empty' }
if (-not ($hub -match '^(wss?|https?)://')) { throw 'agent config: invalid hub URL (expected ws:// or wss://)' }
if (@('plan', 'edit', 'bypass') -notcontains $mode) {
    throw "agent config: invalid mode '$mode' (expected plan, edit or bypass)"
}
if (-not $token) {
    Write-Step 'WARNING: token is empty; the agent cannot connect until a room token is configured.'
}

Write-Step "config:   $Config"
Write-Step "room:     $room"
Write-Step "mode:     $mode"
Write-Step "name:     $name"

# Normalize/save the effective config so the scheduled task always starts from one stable file.
$effective = [ordered]@{
    hub   = $hub
    room  = $room
    token = $token
    mode  = $mode
    name  = $name
    e2e   = $e2e
    tags  = @($tags)
}
$json = ($effective | ConvertTo-Json -Depth 4) + "`r`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# Resolve the runtime the scheduled task will use, in this order:
#   1. the portable Node.js bundled next to this script (the Tauri installer ships it, so
#      the target machine needs no Node.js installation)
#   2. a system Node.js >= 20 (PATH first, then the standard install locations)
#   3. Electron client only: the installed AIOmne.exe in ELECTRON_RUN_AS_NODE mode. The
#      Tauri binary embeds no Node.js, so this fallback is gated on the Electron layout
#      (<install>\resources\app.asar) and a Tauri install without the bundled node.exe
#      fails with a clear error instead of registering a task that cannot start.
function Get-NodeVersion([string]$Exe) {
    try {
        $value = (& $Exe --version 2>$null | Select-Object -First 1)
        if ($value) { return ([string]$value).Trim() }
    }
    catch { }
    return ''
}

function Get-NodeMajor([string]$Version) {
    if ($Version -and ($Version -match '^v(\d+)')) { return [int]$Matches[1] }
    return 0
}

$runtime = ''
$runtimeExe = ''
$nodeExe = ''
$nodeVersion = ''
$bundledNode = Join-Path $agentDir 'node.exe'

if (Test-Path -LiteralPath $bundledNode) {
    $bundledVersion = Get-NodeVersion $bundledNode
    if ((Get-NodeMajor $bundledVersion) -ge 20) {
        $runtime = 'node'
        $runtimeExe = $bundledNode
        $nodeExe = $bundledNode
        $nodeVersion = $bundledVersion
        Write-Step "runtime:  node $bundledVersion (bundled: $bundledNode)"
    }
    else {
        Write-Step "WARNING: bundled node.exe at $bundledNode is not usable ('$bundledVersion'); falling back to a system Node.js"
    }
}

if (-not $runtime) {
    $nodeCandidates = New-Object System.Collections.Generic.List[string]
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCommand -and $nodeCommand.Source) { $nodeCandidates.Add($nodeCommand.Source) }
    if ($env:ProgramFiles) { $nodeCandidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe')) }
    if ($env:LOCALAPPDATA) { $nodeCandidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')) }
    $programFilesX86 = [System.Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if ($programFilesX86) { $nodeCandidates.Add((Join-Path $programFilesX86 'nodejs\node.exe')) }
    foreach ($candidate in $nodeCandidates) {
        if (-not (Test-Path -LiteralPath $candidate)) { continue }
        $candidateVersion = Get-NodeVersion $candidate
        if ((Get-NodeMajor $candidateVersion) -ge 20) {
            $runtime = 'node'
            $runtimeExe = $candidate
            $nodeExe = $candidate
            $nodeVersion = $candidateVersion
            Write-Step "runtime:  node $candidateVersion (system: $candidate)"
            break
        }
    }
}

$electronExe = Join-Path $InstallDir 'AIOmne.exe'
$electronLayout = Test-Path -LiteralPath (Join-Path $InstallDir 'resources\app.asar')
if (-not $runtime) {
    if ($electronLayout -and (Test-Path -LiteralPath $electronExe)) {
        $runtime = 'electron'
        $runtimeExe = $electronExe
        Write-Step "runtime:  electron ($electronExe, ELECTRON_RUN_AS_NODE)"
    }
    else {
        throw ("No agent runtime found: the bundled portable runtime is missing ({0}) and no Node.js 20+ " +
            "was found on PATH or in the standard install locations. Reinstall AIOmne from its setup " +
            "(it ships node.exe), or install Node.js 20+ and run this script again.") -f $bundledNode
    }
}

$runtimeInfo = [ordered]@{
    runtime     = $runtime
    nodeExe     = $(if ($nodeExe) { $nodeExe } else { '' })
    nodeVersion = $nodeVersion
    electronExe = $electronExe
    generatedAt = (Get-Date).ToString('o')
}
if (-not $DryRun) {
    [System.IO.File]::WriteAllText($installedConfig, $json, $utf8NoBom)
    Write-Step "config:   written to $installedConfig"
    $e2eDir = Join-Path $env:USERPROFILE '.aiomne'
    [void][System.IO.Directory]::CreateDirectory($e2eDir)
    $e2eFile = Join-Path $e2eDir 'e2e-secret.txt'
    [System.IO.File]::WriteAllText($e2eFile, $e2e + "`r`n", $utf8NoBom)
    Write-Step "e2e:      enabled (secret saved to $e2eFile)"
    [System.IO.File]::WriteAllText((Join-Path $agentDir 'agent-runtime.json'), (($runtimeInfo | ConvertTo-Json -Depth 3) + "`r`n"), $utf8NoBom)
}

$powershellExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $powershellExe)) { $powershellExe = 'powershell.exe' }

$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Config "{1}"' -f `
    $startScript, $installedConfig

Write-Step "task:     $TaskName (at logon, current user, hidden)"
if ($DryRun) {
    Register-AIOmneTray -Root $InstallDir -DryRun
    Write-Step 'DRY-RUN: not touching Task Scheduler.'
    Write-Step "DRY-RUN action: `"$powershellExe`" $arguments"
    return
}

# Remove the previous registration/process so an upgrade never leaves two agents fighting
# over the local control API port.
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Step "removing previous scheduled task '$TaskName'"
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
}
try {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'AIOmne.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($agentBundle) } |
        ForEach-Object {
            Write-Step "stopping previous agent process $($_.ProcessId)"
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        }
}
catch {
    Write-Step "WARNING: could not enumerate running agent processes: $($_.Exception.Message)"
}

$action = New-ScheduledTaskAction -Execute $powershellExe -Argument $arguments -WorkingDirectory $agentDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = 'PT15S'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -StartWhenAvailable
$settings.Hidden = $true
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -Principal $principal -Description 'AIOmne agent - connects this machine to your hub' | Out-Null
Write-Step "registered scheduled task '$TaskName'"

if ($token) {
    Start-ScheduledTask -TaskName $TaskName
    Write-Step "task started; agent is connecting to room '$room'"
}
else {
    Write-Step 'task registered but NOT started: agent-config.json has an empty token.'
    Write-Step "edit $installedConfig (or reinstall with --config=<path>), then run:"
    Write-Step "  Start-ScheduledTask -TaskName $TaskName"
}
Register-AIOmneTray -Root $InstallDir

# ---------------------------------------------------------------- DSH bridge
# Best-effort: when this machine runs the DSH desktop app, install the AIOmne
# bridge bundle so the web UI can continue sessions the app owns. Machines
# without DSH (or with a locked-down profile) simply skip it.
try {
    $bridgeScript = Join-Path $PSScriptRoot 'install-dsh-bridge.ps1'
    if (Test-Path -LiteralPath $bridgeScript) {
        $bridgeArgs = @('-SkipIfMissingDsh')
        if ($DryRun) { $bridgeArgs += '-DryRun' }
        & $bridgeScript @bridgeArgs
    }
}
catch {
    Write-Step "WARNING: DSH bridge not installed: $($_.Exception.Message)"
}
