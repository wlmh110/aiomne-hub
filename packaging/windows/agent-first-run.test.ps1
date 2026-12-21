#Requires -Version 5.1
# Exercise the installed scripts in a disposable profile. No real task, tray,
# network listener or user configuration is needed.
$ErrorActionPreference = 'Stop'
$homeBefore, $localBefore = $env:USERPROFILE, $env:LOCALAPPDATA
$root = Join-Path ([IO.Path]::GetTempPath()) ('aiomne-first-' + [guid]::NewGuid().ToString('N'))
$payload = Join-Path $root 'agent'
$installer = Join-Path $payload 'install-agent.ps1'
$launcher = Join-Path $payload 'start-agent.ps1'
$template = Join-Path $payload 'agent-config.json'
$saved = Join-Path $root '.aiomne\agent.json'
$keyFile = Join-Path $root '.aiomne\e2e-secret.txt'
$hostExe = (Get-Process -Id $PID).Path
$calls = @{ starts = 0; checks = 0; registered = 0 }
function Get-ScheduledTask {}
function Unregister-ScheduledTask { throw 'Unexpected task removal' }
function New-ScheduledTaskAction($Argument) {
    if ($Argument -match '-Config|fixture|--token') { throw 'Task must not replay configuration' }
    return @{}
}
function New-ScheduledTaskTrigger { return @{ Delay = '' } }
function New-ScheduledTaskPrincipal { return @{} }
function New-ScheduledTaskSettingsSet { return @{ Hidden = $false } }
function Register-ScheduledTask { $calls.registered++ }
function Start-ScheduledTask { $calls.starts++ }
function Test-Launch([string[]]$Options = @(), [switch]$Explicit) {
    & $hostExe -NoProfile -ExecutionPolicy Bypass -File $launcher @Options
    if ($LASTEXITCODE -ne 0) { throw 'Start script failed' }
    $result = [IO.File]::ReadAllText((Join-Path $payload 'launch.json')) | ConvertFrom-Json
    if ($result.managed -ne '1') { throw 'Missing task ownership flag' }
    if ($Explicit) {
        if ($result.args -notcontains 'fixture-token') { throw 'Explicit config ignored' }
    }
    elseif ($result.args.Count -ne 0) { throw 'Unexpected settings override' }
}
try {
    $env:USERPROFILE = $env:LOCALAPPDATA = $root
    [void][IO.Directory]::CreateDirectory($payload)
    foreach ($file in 'install-agent.ps1','start-agent.ps1') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "agent\$file") -Destination $payload
    }
    [IO.File]::WriteAllText((Join-Path $payload 'agent-lifecycle.ps1'), @'
function Stop-AIOmneAgentTask {}
function Wait-AIOmneAgentReady($Entry, [ref]$Configured) {
    $calls.checks++
    $Configured.Value = (Test-Path -LiteralPath $saved)
    return $false
}
'@)
    [IO.File]::WriteAllText((Join-Path $payload 'agent.cjs'), @'
const fs = require('node:fs');
fs.writeFileSync('launch.json', JSON.stringify({
  managed: process.env.AIOMNE_TASK_LAUNCHER, args: process.argv.slice(2)
}));
'@)
    & $installer -DryRun
    if ($calls.starts -or $calls.registered -or (Test-Path -LiteralPath $saved)) { throw 'Dry run changed settings' }
    & $installer
    Test-Launch
    $blank = '{"token":"","hub":"ws://127.0.0.1:8787","room":"main","mode":"plan","e2e":""}'
    [IO.File]::WriteAllText($template, $blank)
    & $installer -Config $template
    Test-Launch -Options @('-Config', $template)
    if ((Test-Path -LiteralPath $saved) -or (Test-Path -LiteralPath $keyFile)) { throw 'Created unrequested credentials' }

    # Desktop pairing followed by a template-based upgrade and restart.
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $saved))
    $profileText = '{"id":"same-id","name":"kept","hub":"wss://example.org","token":"saved-token","mode":"edit","room":"kept","e2e":"saved-key"}'
    [IO.File]::WriteAllText($saved, $profileText)
    [IO.File]::WriteAllText($keyFile, 'saved-key')
    & $installer
    Test-Launch
    if ([IO.File]::ReadAllText($saved) -cne $profileText -or [IO.File]::ReadAllText($keyFile) -cne 'saved-key') {
        throw 'Blank template overwrote settings'
    }

    # Explicit provisioning keeps identity. Subsequent desktop edits win.
    [IO.File]::WriteAllText($template, '{"token":"fixture-token","hub":"wss://example.net","mode":"plan","room":"other","e2e":"fixture-key"}')
    & $installer -Config $template
    $current = [IO.File]::ReadAllText($saved) | ConvertFrom-Json
    if ($current.id -ne 'same-id' -or $current.token -ne 'fixture-token' -or $current.room -ne 'other' -or
        $current.hub -ne 'wss://example.net' -or $current.mode -ne 'plan' -or $current.e2e -ne 'fixture-key') {
        throw 'Explicit setup did not preserve identity and import settings'
    }
    Test-Launch -Options @('-Config', $template) -Explicit
    [IO.File]::WriteAllText($saved, $profileText)
    Test-Launch
    if ([IO.File]::ReadAllText($saved) -cne $profileText) { throw 'Startup overwrote desktop settings' }
    if ($calls.starts -ne 4 -or $calls.checks -ne 4 -or $calls.registered -ne 4) { throw 'Expected task and local API on every install' }
    if (Select-String -LiteralPath (Join-Path $root 'AIOmne\logs\agent.log') -Pattern 'fixture-token|fixture-key|saved-token|saved-key' -Quiet) {
        throw 'Log contains credentials'
    }
    Write-Output 'Packaged Agent first-run checks passed.'
}
finally {
    $env:USERPROFILE, $env:LOCALAPPDATA = $homeBefore, $localBefore
    if ($root -match '\\aiomne-first-[0-9a-f]{32}$' -and (Test-Path -LiteralPath $root)) {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
