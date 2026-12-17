#Requires -Version 5.1
<#
.SYNOPSIS
  Install the AIOmne bridge bundle into the user's DSH desktop profile.

.DESCRIPTION
  The DSH desktop app owns every session it has open (agent preset + write lease),
  so a second dsh process can never continue those conversations. The bridge is a
  DSH host plugin that runs inside the app and forwards a prompt to the live agent,
  which lets the AIOmne web UI continue sessions the app is holding.

  This script does what the app's plugin manager does for a local directory:
    1. copy the bundle to %LOCALAPPDATA%\AIOmne\dsh-bridge
    2. add "@local/aiomne-bridge" to the desktop profile's dsh.profile.bundles
    3. add a link: dependency and a junction under the profile node_modules

  It backs up package.json first and is idempotent. No admin rights needed.

.PARAMETER BundleDir
  Bridge package source. Defaults to a dsh-bridge folder beside this script, one
  level up, or two levels up (the source checkout layout).

.PARAMETER ProfileDir
  DSH desktop profile. Defaults to $DSH_HOME\profiles\desktop (or ~\.dsh\profiles\desktop).

.PARAMETER SkipIfMissingDsh
  Exit 0 instead of failing when the desktop profile does not exist (used by the
  agent installer, where DSH may not be installed on this machine).

.PARAMETER DryRun
  Report what would happen and exit.

.NOTES
  ASCII only - executed by Windows PowerShell 5.1.
#>
[CmdletBinding()]
param(
    [string]$BundleDir = '',
    [string]$ProfileDir = '',
    [switch]$SkipIfMissingDsh,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) {
    Write-Host "[aiomne-bridge] $Message"
}

$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
if (-not $ProfileDir) { $ProfileDir = Join-Path $dshHome 'profiles\desktop' }

if (-not $BundleDir) {
    $candidates = @(
        (Join-Path $PSScriptRoot 'dsh-bridge'),
        (Join-Path (Split-Path $PSScriptRoot -Parent) 'dsh-bridge'),
        (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'dsh-bridge')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath (Join-Path $candidate 'package.json')) { $BundleDir = $candidate; break }
    }
}

$manifestPath = Join-Path $ProfileDir 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
    if ($SkipIfMissingDsh) {
        Write-Step "DSH desktop profile not found at $ProfileDir; skipping bridge install"
        exit 0
    }
    throw "DSH desktop profile not found: $ProfileDir (install the DSH desktop app first)"
}
if (-not $BundleDir -or -not (Test-Path -LiteralPath (Join-Path $BundleDir 'package.json'))) {
    throw 'bridge bundle not found: pass -BundleDir <path to packaging\dsh-bridge>'
}

$target = Join-Path $env:LOCALAPPDATA 'AIOmne\dsh-bridge'
$linkValue = 'link:' + ($target -replace '\\', '/')

if ($DryRun) {
    Write-Step "would copy   $BundleDir -> $target"
    Write-Step "would update $manifestPath (bundles += @local/aiomne-bridge, dependency $linkValue)"
    Write-Step "would link   $ProfileDir\node_modules\@local\aiomne-bridge -> $target"
    exit 0
}

Write-Step "copying bundle to $target"
New-Item -ItemType Directory -Force -Path $target | Out-Null
Copy-Item -Path (Join-Path $BundleDir '*') -Destination $target -Recurse -Force

Copy-Item -LiteralPath $manifestPath -Destination ($manifestPath + '.aiomne-bak') -Force
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if (-not $manifest.dsh) {
    $manifest | Add-Member -MemberType NoteProperty -Name dsh -Value ([pscustomobject]@{}) -Force
}
if (-not $manifest.dsh.profile) {
    $manifest.dsh | Add-Member -MemberType NoteProperty -Name profile -Value ([pscustomobject]@{}) -Force
}
$bundles = @()
if ($manifest.dsh.profile.bundles) { $bundles = @($manifest.dsh.profile.bundles) }
if ($bundles -notcontains '@local/aiomne-bridge') {
    $bundles += '@local/aiomne-bridge'
    $manifest.dsh.profile | Add-Member -MemberType NoteProperty -Name bundles -Value $bundles -Force
    Write-Step 'added @local/aiomne-bridge to dsh.profile.bundles'
}
else {
    Write-Step '@local/aiomne-bridge already selected by the profile'
}
if (-not $manifest.dependencies) {
    $manifest | Add-Member -MemberType NoteProperty -Name dependencies -Value ([pscustomobject]@{}) -Force
}
$manifest.dependencies | Add-Member -MemberType NoteProperty -Name '@local/aiomne-bridge' -Value $linkValue -Force

$json = $manifest | ConvertTo-Json -Depth 12
[System.IO.File]::WriteAllText($manifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Step "updated $manifestPath (backup: package.json.aiomne-bak)"

$modulesDir = Join-Path $ProfileDir 'node_modules\@local'
New-Item -ItemType Directory -Force -Path $modulesDir | Out-Null
$junction = Join-Path $modulesDir 'aiomne-bridge'
if (Test-Path -LiteralPath $junction) {
    $existing = Get-Item -LiteralPath $junction -Force
    $currentTarget = ''
    if ($existing.Target) { $currentTarget = @($existing.Target)[0] }
    if ($currentTarget -and ($currentTarget.TrimEnd('\') -ne $target.TrimEnd('\'))) {
        Write-Step "relinking $junction -> $target"
        Remove-Item -LiteralPath $junction -Force -Recurse
    }
}
if (-not (Test-Path -LiteralPath $junction)) {
    New-Item -ItemType Junction -Path $junction -Target $target | Out-Null
}
Write-Step "linked $junction"

Write-Step 'bridge installed. Restart the DSH desktop app if Plugins does not list "AIOmne bridge".'
