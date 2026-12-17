# AIOmne agent installer for Windows.
# Registers a hidden, auto-starting scheduled task that runs the agent daemon.
#
#   powershell -ExecutionPolicy Bypass -File install.ps1 `
#       -Hub ws://127.0.0.1:8787 -Token <room-token> [-Room main] [-Mode plan] `
#       [-Name <display name>] [-Repo <repository-root>] [-DryRun]
#
# Uninstall: same script with -Uninstall

param(
    [string]$Hub = 'ws://127.0.0.1:8787',
    [string]$Token = '',
    [string]$Room = 'main',
    [ValidateSet('plan', 'edit', 'bypass')]
    [string]$Mode = 'plan',
    [string]$Name = $env:COMPUTERNAME,
    [string]$E2e = '',
    [string]$Repo = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
    [string]$TaskName = 'AIOmne-Agent',
    [switch]$Uninstall,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Write-Step($msg) { Write-Host "[aiomne] $msg" }
function Invoke-Or-Print([scriptblock]$cmd) {
    if ($DryRun) { Write-Host "  DRY-RUN: $($cmd.ToString().Trim())" } else { & $cmd }
}

# ---------------------------------------------------------------- uninstall
if ($Uninstall) {
    Write-Step "removing scheduled task $TaskName"
    Invoke-Or-Print { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue }
    Invoke-Or-Print { Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*aiomne*agent*' } | Stop-Process -Force -ErrorAction SilentlyContinue }
    Write-Step 'done. Config and identity in %USERPROFILE%\.aiomne are kept (delete them by hand if you want a fresh id).'
    return
}

# ---------------------------------------------------------------- validate
if (-not $Token) { throw 'aiomne: -Token is required (the room secret from the hub).' }
if (-not (Test-Path (Join-Path $Repo 'packages\agent\src\index.ts'))) {
    throw "aiomne: agent not found under $Repo (pass -Repo <path to the aiomne checkout>)."
}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'aiomne: Node.js 22+ is required (https://nodejs.org).' }
$npx = (Get-Command npx.cmd -ErrorAction SilentlyContinue).Source
if (-not $npx) { throw 'aiomne: npx not found (install Node.js with npm).' }

# Log only the origin, even if a URL was supplied with credentials or a query.
$hubOrigin = '[configured]'
$hubUri = $null
if ([Uri]::TryCreate($Hub, [UriKind]::Absolute, [ref]$hubUri) -and $hubUri.Host) {
    $hubOrigin = $hubUri.GetComponents([UriComponents]::SchemeAndServer, [UriFormat]::UriEscaped)
}
Write-Step "repo:  $Repo"
Write-Step "hub:   $hubOrigin (room '$Room')"
Write-Step "mode:  $Mode   name: $Name"
Write-Step "node:  $node"

# ---------------------------------------------------------------- deps
$agentDir = Join-Path $Repo 'packages\agent'
if (-not (Test-Path (Join-Path $Repo 'node_modules\ws'))) {
    Write-Step 'installing dependencies (npm install).'
    Invoke-Or-Print { Push-Location $Repo; npm install --no-audit --no-fund; Pop-Location }
}

# ---------------------------------------------------------------- config
# Settings live in ~/.aiomne/agent.json, NOT in the task arguments: the
# desktop client's Settings page edits the same file through the local agent API,
# and CLI flags would shadow it on every restart.
$configDir = Join-Path $env:USERPROFILE '.aiomne'
$configPath = Join-Path $configDir 'agent.json'
if ($DryRun) {
    Write-Step "DRY-RUN: would save configuration in $configDir, write the launcher, register and start '$TaskName'."
    return
}
if (-not (Test-Path $configDir)) { New-Item -ItemType Directory -Force $configDir | Out-Null }
$stored = [ordered]@{}
if (Test-Path $configPath) {
    try {
        $existing = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($property in $existing.PSObject.Properties) { $stored[$property.Name] = $property.Value }
    } catch { $stored = [ordered]@{} }
}
$stored['hub'] = $Hub
$stored['token'] = $Token
$stored['room'] = $Room
$stored['mode'] = $Mode
if (-not [string]::IsNullOrWhiteSpace($Name)) { $stored['name'] = $Name }

# End-to-end encryption is the DEFAULT: keep the existing secret, use -E2e when
# given, otherwise mint a new one. The hub never receives it; every agent and
# every UI in the fleet must use the same one.
if (-not $E2e) { $E2e = [string]$stored['e2e'] }
if (-not $E2e) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $E2e = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
}
$stored['e2e'] = $E2e
$secretFile = Join-Path $configDir 'e2e-secret.txt'
[System.IO.File]::WriteAllText($secretFile, $E2e + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Step "E2E secret saved to $secretFile. Keep it private and enter it in the Web UI login."
[System.IO.File]::WriteAllText($configPath, (($stored | ConvertTo-Json -Depth 5) + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
Write-Step "config written to $configPath (hub/room/token/mode; the desktop UI edits this file)"

# ---------------------------------------------------------------- task
# A scheduled task that starts a console program directly opens a visible
# terminal window on Windows 11 (Windows Terminal). Launch the agent through a
# tiny WScript wrapper instead: wscript.exe is a GUI-subsystem program and
# `Run ..., 0` starts node with no window at all.
$argLine = @(
    "`"$Repo\node_modules\tsx\dist\cli.mjs`"",
    "`"$Repo\packages\agent\src\index.ts`""
) -join ' '

$launcherDir = Join-Path $env:LOCALAPPDATA 'AIOmne'
if (-not (Test-Path $launcherDir)) { New-Item -ItemType Directory -Force $launcherDir | Out-Null }
$launcher = Join-Path $launcherDir 'launch-agent.vbs'
# VBScript literal: every embedded double quote must be doubled.
$target = '"' + $node + '" ' + $argLine
$literal = '"' + ($target -replace '"', '""') + '"'
$vbs = "Set sh = CreateObject(""WScript.Shell"")" + "`r`n" + "rc = sh.Run($literal, 0, True)" + "`r`n" + "WScript.Quit rc" + "`r`n"
[System.IO.File]::WriteAllText($launcher, $vbs, (New-Object System.Text.UTF8Encoding($false)))
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$action = New-ScheduledTaskAction -Execute $wscript -Argument "`"$launcher`"" -WorkingDirectory $agentDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = 'PT15S'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -StartWhenAvailable
$settings.Hidden = $true

Write-Step "registering scheduled task '$TaskName' (runs at logon, restarts on failure)"
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -Description 'AIOmne agent - connects this machine to your hub' | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Step 'verifying (the agent writes ~/.aiomne/local-token.json on start).'
Start-Sleep -Seconds 6
$state = (Get-ScheduledTask -TaskName $TaskName).State
Write-Step "task state: $state"
if (Test-Path "$env:USERPROFILE\.aiomne\local-token.json") {
    Write-Step 'agent is up (local control token present).'
} else {
    Write-Step 'agent has not written its local token yet - check Task Scheduler history / run the task manually once.'
}
Write-Step 'Check the device list in the Web UI to verify the connection.'
