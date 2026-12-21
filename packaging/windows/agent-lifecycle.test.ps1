#Requires -Version 5.1
# Run with powershell -NoProfile -File packaging/windows/agent-lifecycle.test.ps1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'agent\agent-lifecycle.ps1')

function Assert-AgentMatch([string]$Entry, [string]$CommandLine, [bool]$Expected) {
    if ((Test-AIOmneAgentCommand -CommandLine $CommandLine -Entry $Entry) -ne $Expected) {
        throw "Expected match=$Expected for fixture: $CommandLine"
    }
}

$node = '"C:\Program Files\nodejs\node.exe"'
foreach ($root in @('C:\work\aiomne', 'C:\My Projects\AIOmne (dev)')) {
    $entry = "$root\packages\agent\src\index.ts"
    $tsx = "$root\node_modules\tsx\dist"
    $loader = ([uri]"$tsx\loader.mjs").AbsoluteUri
    Assert-AgentMatch $entry ('{0} "{1}\cli.mjs" "{2}"' -f $node, $tsx, $entry) $true
    Assert-AgentMatch $entry ('{0} --require "{1}\preflight.cjs" --import {2} "{3}"' -f $node, $tsx, $loader, $entry) $true
    Assert-AgentMatch $entry ('{0} --import tsx "{1}"' -f $node, $entry.ToUpperInvariant()) $true
    Assert-AgentMatch $entry ('{0} --import tsx "{1}.bak"' -f $node, $entry) $false
    Assert-AgentMatch $entry ('{0} --import tsx "{1}" --help' -f $node, $entry) $false
    Assert-AgentMatch $entry ('{0} "C:\other\cli.mjs" "{1}"' -f $node, $entry) $false
    Assert-AgentMatch $entry ('{0} worker.cjs --source "{1}"' -f $node, $entry) $false
}
$entry = 'C:\work\aiomne\packages\agent\src\index.ts'
Assert-AgentMatch $entry "node.exe --import tsx $entry" $true
Assert-AgentMatch $entry 'node.exe --import tsx C:\work\aiomne-copy\packages\agent\src\index.ts' $false
Assert-AgentMatch $entry 'node.exe --import tsx C:\work\aiomne\packages\server\src\index.ts' $false

$bundle = 'C:\Program Files\AIOmne\resources\agent\agent.cjs'
Assert-AgentMatch $bundle ('{0} "{1}" --hub ws://localhost' -f $node, $bundle) $true
Assert-AgentMatch $bundle ('"C:\Program Files\AIOmne\AIOmne.exe" "{0}"' -f $bundle) $true
Assert-AgentMatch $bundle ('{0} "{1}.old" --hub ws://localhost' -f $node, $bundle) $false
Assert-AgentMatch $bundle ('{0} test.cjs "{1}"' -f $node, $bundle) $false
Assert-AgentMatch $bundle ('{0} "{1}" --help' -f $node, $bundle) $false

# Reject an unknown listener or multiple running agents before reading credentials.
# Mock every system query, including the token read, and bound retries on failure.
& {
    function Get-NetTCPConnection { [pscustomobject]@{ OwningProcess = 20 } }
    function Get-AIOmneAgentProcess { foreach ($id in $ids) { [pscustomobject]@{ Id = $id } } }
    function Start-Sleep { if (++$probe.sleeps -gt 1) { throw 'Unexpected retry' } }
    function Get-Content { $probe.read = $true; throw 'Unexpected token read' }
    foreach ($ids in @(@(10), @(20, 21))) {
        $probe = @{ sleeps = 0; read = $false }
        try {
            Wait-AIOmneAgentReady -Entry $entry
            throw 'Accepted an ambiguous or unrelated listener'
        }
        catch {
            if ($_.Exception.Message -notlike 'Another process owns *') { throw }
        }
        if ($probe.read) { throw 'Read the local token without verifying the listener' }
    }
}

# Simulate an orphan plus a reused PID without touching running processes.
& {
    $created = [DateTime]::Now
    $probe = @{ enumerated = 0; stopped = @() }
    function Get-ScheduledTask { return $null }
    function Get-AIOmneAgentProcess {
        if (++$probe.enumerated -eq 1) {
            foreach ($id in 100, 101) { [pscustomobject]@{ Id = $id; Created = $created } }
        }
    }
    function Get-Process($Id, $ErrorAction) {
        $start = if ($Id -eq 100) { $created } else { $created.AddMinutes(1) }
        $fake = [pscustomobject]@{ Id = $Id; StartTime = $start; HasExited = $false; Handle = 1 }
        $fake | Add-Member ScriptMethod Kill { $probe.stopped += $this.Id; $this.HasExited = $true }
        $fake | Add-Member ScriptMethod WaitForExit { $this.HasExited }
        $fake | Add-Member ScriptMethod Dispose {}
        return $fake
    }
    Stop-AIOmneAgentTask -TaskName 'fixture' -Entry $entry
    if (($probe.stopped -join ',') -ne '100') { throw 'Unexpected process selected for cleanup' }
}

# Exercise the source updater against a disposable profile. Stop at the action
# constructor, before anything could reach the real Task Scheduler.
& {
    function New-ScheduledTaskAction { throw 'Test launcher written' }
    function Get-ScheduledTask { throw 'Unexpected task lookup' }
    function Get-CimInstance { throw 'Unexpected process lookup' }
    $profileRoot = Join-Path ([IO.Path]::GetTempPath()) ('aiomne-test-' + [guid]::NewGuid().ToString('N'))
    $previousHome, $previousLocal = $env:USERPROFILE, $env:LOCALAPPDATA
    $config = Join-Path $profileRoot '.aiomne\agent.json'
    $launcher = Join-Path $profileRoot 'AIOmne\launch-agent.vbs'
    $installer = Join-Path $PSScriptRoot 'install.ps1'
    $fixture = '{"id":"device","hub":"ws://localhost","token":"fixture-only","mode":"edit","room":"saved"}'
    try {
        $env:USERPROFILE = $env:LOCALAPPDATA = $profileRoot
        & $installer -DryRun
        if (Test-Path -LiteralPath $launcher) { throw 'Dry run created a launcher' }
        try {
            & $installer
            throw 'Expected the action stub'
        } catch {
            if ($_.Exception.Message -ne 'Test launcher written') { throw }
        }
        if (!(Test-Path -LiteralPath $launcher) -or (Test-Path -LiteralPath $config)) {
            throw 'First run must create a launcher without inventing a connection'
        }
        Remove-Item -LiteralPath $launcher
        [IO.Directory]::CreateDirectory((Split-Path -Parent $config)) | Out-Null
        [IO.File]::WriteAllText($config, '{"id":"unpaired"}')
        & $installer -UseSavedConfig -DryRun
        [IO.File]::WriteAllText($config, $fixture)
        & $installer -UseSavedConfig -DryRun
        if (Test-Path -LiteralPath $launcher) { throw 'Dry run created a launcher' }
        try {
            & $installer -UseSavedConfig
            throw 'Expected the action stub'
        } catch {
            if ($_.Exception.Message -ne 'Test launcher written') { throw }
        }
        if ([IO.File]::ReadAllText($config) -cne $fixture) { throw 'Upgrade changed saved settings' }
        try {
            & $installer -Hub 'ws://different.invalid'
            throw 'Expected the action stub'
        } catch {
            if ($_.Exception.Message -ne 'Test launcher written') { throw }
        }
        if ([IO.File]::ReadAllText($config) -cne $fixture) { throw 'Empty token changed saved settings' }
        $vbs = [IO.File]::ReadAllText($launcher)
        if ($vbs -notmatch 'AIOMNE_TASK_LAUNCHER' -or $vbs -notmatch '--import tsx' -or
            $vbs -match 'fixture-only|cli\.mjs') { throw 'Invalid launcher' }
    }
    finally {
        $env:USERPROFILE, $env:LOCALAPPDATA = $previousHome, $previousLocal
        if ($profileRoot -match '\\aiomne-test-[0-9a-f]{32}$' -and (Test-Path -LiteralPath $profileRoot)) {
            Remove-Item -LiteralPath $profileRoot -Recurse -Force
        }
    }
}
Write-Output 'Agent lifecycle checks passed.'
