#Requires -Version 5.1
<#
.SYNOPSIS
  Remove the AIOmne per-user agent scheduled task and stop any running agent.

.DESCRIPTION
  Installed as <install>\resources\agent\uninstall-agent.ps1 and invoked by the AIOmne
  NSIS uninstaller (customUnInstall action) before the install directory is deleted.
  Can also be run by hand:

    powershell -ExecutionPolicy Bypass -File uninstall-agent.ps1
    powershell -ExecutionPolicy Bypass -File uninstall-agent.ps1 -PurgeData

  -PurgeData additionally deletes %USERPROFILE%\.aiomne (agent identity and local control
  token). Without it the identity is kept so a reinstall keeps the same agent id.

.NOTES
  ASCII only - executed by Windows PowerShell 5.1 (powershell.exe), including from NSIS.
  Best effort: always exits 0 so it can never block the uninstaller.
#>
[CmdletBinding()]
param(
    [string]$TaskName = 'AIOmne-Agent',
    [switch]$PurgeData,
    [switch]$DryRun
)

$ErrorActionPreference = 'Continue'

function Write-Step([string]$Message) {
    Write-Host "[aiomne-agent] $Message"
}

$agentDir = $PSScriptRoot
$agentBundle = Join-Path $agentDir 'agent.cjs'

function Unregister-AIOmneTray([string]$Root) {
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $appKey = 'HKCU:\Software\AIOmne'
    $current = (Get-ItemProperty -LiteralPath $runKey -Name AIOmne -ErrorAction SilentlyContinue).AIOmne
    $previous = (Get-ItemProperty -LiteralPath $appKey -Name TrayLoginPath -ErrorAction SilentlyContinue).TrayLoginPath
    # The MSI may already have removed the executable. Match the exact command
    # for this location, never a similarly named install or a custom command.
    foreach ($name in @('aiomne-desktop.exe', 'AIOmne.exe')) {
        $desktop = [IO.Path]::GetFullPath((Join-Path $Root $name))
        if ($current -in @(('"{0}" --tray' -f $desktop), ('"{0}"' -f $desktop), $desktop)) {
            Remove-ItemProperty -LiteralPath $runKey -Name AIOmne -ErrorAction Stop
            Write-Step 'removed desktop tray sign-in entry'
        }
        if ($previous -eq $desktop) {
            Remove-ItemProperty -LiteralPath $appKey -Name TrayLoginPath -ErrorAction Stop
        }
    }
}

if ($DryRun) {
    Write-Step "DRY-RUN: would unregister scheduled task '$TaskName' and stop its agent process."
    Write-Step 'DRY-RUN: would remove a desktop tray sign-in entry belonging to this installation.'
    if ($PurgeData) { Write-Step 'DRY-RUN: would delete %USERPROFILE%\.aiomne' }
    return
}

try {
    $installDir = Split-Path $agentDir -Parent
    if ((Split-Path $installDir -Leaf) -eq 'resources') { $installDir = Split-Path $installDir -Parent }
    Unregister-AIOmneTray -Root $installDir
}
catch {
    Write-Step "WARNING: could not remove desktop tray sign-in entry: $($_.Exception.Message)"
}

# 1) Scheduled task.
try {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        Write-Step "removing scheduled task '$TaskName' (state: $($task.State))"
        try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        Write-Step "scheduled task '$TaskName' removed"
    }
    else {
        Write-Step "scheduled task '$TaskName' is not registered"
    }
}
catch {
    Write-Step "WARNING: could not remove scheduled task: $($_.Exception.Message)"
}

# 2) Any leftover agent process started from this installation.
try {
    $leftovers = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'AIOmne.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine.Contains($agentBundle) })
    if ($leftovers.Count -eq 0) {
        Write-Step 'no running agent process found'
    }
    else {
        foreach ($proc in $leftovers) {
            Write-Step "stopping agent process $($proc.ProcessId)"
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
}
catch {
    Write-Step "WARNING: could not enumerate agent processes: $($_.Exception.Message)"
}

# 3) Optional identity purge.
if ($PurgeData) {
    $stateDir = Join-Path $env:USERPROFILE '.aiomne'
    if (Test-Path -LiteralPath $stateDir) {
        Remove-Item -LiteralPath $stateDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Step "removed $stateDir (agent identity + local control token)"
    }
}
else {
    Write-Step 'kept %USERPROFILE%\.aiomne (agent identity); use -PurgeData to remove it'
}

Write-Step 'done.'
exit 0
