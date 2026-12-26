# AIOmne agent installer for Windows.
# Registers a hidden, auto-starting scheduled task that runs the agent daemon.
#
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1 `
#       -Hub ws://127.0.0.1:8787 -Token <room-token> [-Room main] [-Mode plan] `
#       [-Name <display name>] [-Repo <repository-root>] [-DryRun]
#
# Without a token, reuse saved settings or wait for setup in the desktop app.
# -UseSavedConfig also rejects accidental connection overrides during an upgrade.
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
    [switch]$UseSavedConfig,
    [switch]$Uninstall,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'agent\agent-lifecycle.ps1')
$Repo = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Repo)
$entry = Join-Path $Repo 'packages\agent\src\index.ts'
$configDir = Join-Path $env:USERPROFILE '.aiomne'
$configPath = Join-Path $configDir 'agent.json'
if ($UseSavedConfig) {
    foreach ($key in 'Hub','Room','Token','Mode','Name','E2e','Uninstall') {
        if ($PSBoundParameters.ContainsKey($key)) { throw "-UseSavedConfig cannot be combined with -$key." }
    }
}

function Write-Step($msg) { Write-Host "[aiomne] $msg" }
function Invoke-Or-Print([scriptblock]$cmd) {
    if ($DryRun) { Write-Host "  DRY-RUN: $($cmd.ToString().Trim())" } else { & $cmd }
}

# ---------------------------------------------------------------- uninstall
if ($Uninstall) {
    Write-Step "removing scheduled task $TaskName"
    Invoke-Or-Print {
        Stop-AIOmneAgentTask -TaskName $TaskName -Entry $entry
        if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
        }
    }
    Write-Step 'done. Config and identity in %USERPROFILE%\.aiomne are kept (delete them by hand if you want a fresh id).'
    return
}

# ---------------------------------------------------------------- validate
# Do not apply defaults or mix a new hub URL with a previously saved token.
if ([string]::IsNullOrWhiteSpace($Token)) { $UseSavedConfig = $true }
if ($UseSavedConfig -and (Test-Path -LiteralPath $configPath)) {
    try {
        $saved = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch { throw 'aiomne: cannot read the saved agent settings.' }
    if ($saved.hub -and $saved.hub -notmatch '^(wss?|https?)://') {
        throw 'aiomne: the saved hub address is invalid.'
    }
}
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
    throw "aiomne: agent not found under $Repo (pass -Repo <path to the aiomne checkout>)."
}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'aiomne: Node.js 22+ is required (https://nodejs.org).' }

# Log only the origin, even if a URL was supplied with credentials or a query.
$hubOrigin = '[configured]'
$hubUri = $null
if ([Uri]::TryCreate($Hub, [UriKind]::Absolute, [ref]$hubUri) -and $hubUri.Host) {
    $hubOrigin = $hubUri.GetComponents([UriComponents]::SchemeAndServer, [UriFormat]::UriEscaped)
}
Write-Step "repo:  $Repo"
if ($UseSavedConfig) {
    Write-Step 'using saved settings if available. Set up a new connection in the desktop app.'
} else {
    Write-Step "hub:   $hubOrigin (room '$Room')"
    Write-Step "mode:  $Mode   name: $Name"
}
Write-Step "node:  $node"

# ---------------------------------------------------------------- deps
if (!(Test-Path -LiteralPath (Join-Path $Repo 'node_modules\ws')) -or
    !(Test-Path -LiteralPath (Join-Path $Repo 'node_modules\tsx'))) {
    Write-Step 'installing dependencies (npm install).'
    Invoke-Or-Print {
        Push-Location -LiteralPath $Repo
        try {
            npm.cmd install --no-audit --no-fund
            if ($LASTEXITCODE) { throw 'aiomne: dependency installation failed.' }
        } finally { Pop-Location }
    }
}

# ---------------------------------------------------------------- config
# Settings live in ~/.aiomne/agent.json, NOT in the task arguments: the
# desktop client's Settings page edits the same file through the local agent API,
# and CLI flags would shadow it on every restart.
if ($DryRun) {
    if (!$UseSavedConfig) { Write-Step "DRY-RUN: would save configuration in $configDir." }
    Write-Step "DRY-RUN: would write the launcher, register and start '$TaskName'."
    return
}
if (!$UseSavedConfig) {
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
    Write-Step "E2E secret saved to $secretFile. Keep it private. Use Device pairing in the desktop app for Web UI access."
    [System.IO.File]::WriteAllText($configPath, (($stored | ConvertTo-Json -Depth 5) + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
    Write-Step "config written to $configPath (hub/room/token/mode; the desktop UI edits this file)"
}

# ---------------------------------------------------------------- task
# A scheduled task that starts a console program directly opens a visible
# terminal window on Windows 11 (Windows Terminal). Launch the agent through a
# tiny WScript wrapper instead: wscript.exe is a GUI-subsystem program and
# `Run ..., 0` starts node with no window at all.
$launcherDir = Join-Path $env:LOCALAPPDATA 'AIOmne'
if (-not (Test-Path $launcherDir)) { New-Item -ItemType Directory -Force $launcherDir | Out-Null }
$launcher = Join-Path $launcherDir 'launch-agent.vbs'
# Load tsx in the agent itself so its parent is always the task launcher.
$target = '"' + $node + '" --import tsx "' + $entry + '"'
$literal = '"' + ($target -replace '"', '""') + '"'
$vbs = @(
    'Option Explicit'
    'Dim sh, rc'
    'Set sh = CreateObject("WScript.Shell")'
    'sh.CurrentDirectory = "' + $Repo + '"'
    'sh.Environment("Process").Item("AIOMNE_TASK_LAUNCHER") = "1"'
    'rc = sh.Run(' + $literal + ', 0, True)'
    'WScript.Quit rc'
) -join [Environment]::NewLine
[System.IO.File]::WriteAllText($launcher, $vbs, [Text.Encoding]::Unicode)
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$action = New-ScheduledTaskAction -Execute $wscript -Argument "`"$launcher`"" -WorkingDirectory $Repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = 'PT15S'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -StartWhenAvailable
$settings.Hidden = $true

Write-Step "registering scheduled task '$TaskName' (runs at logon, restarts on failure)"
Stop-AIOmneAgentTask -TaskName $TaskName -Entry $entry
if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
}
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -Description 'AIOmne agent - connects this machine to your hub' | Out-Null
Start-ScheduledTask -TaskName $TaskName

$configured = $null
if (Wait-AIOmneAgentReady -Entry $entry -Configured ([ref]$configured)) {
    Write-Step 'local control API ready and connected to the hub'
} elseif ($configured -eq $false) {
    Write-Step 'local control API ready. Paste a connection code in the desktop app to connect.'
} else {
    Write-Step 'local control API ready, waiting for the hub connection'
}
