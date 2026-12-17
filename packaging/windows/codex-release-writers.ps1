#Requires -Version 5.1
<#
.SYNOPSIS
  Compatibility diagnostic for older AIOmne installations.
.DESCRIPTION
  Codex accepts messages in its shared queue while the desktop owns a thread.
  This command only reports writer locks. It never stops a Codex process.
  The old -DryRun and -Force switches remain accepted for existing shortcuts.
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$locksDir = Join-Path $codexHome 'thread-writer-locks'

function Get-HeldThreads {
  if (-not (Test-Path $locksDir)) { return @() }
  $held = @()
  foreach ($file in (Get-ChildItem $locksDir -Filter *.lock -ErrorAction SilentlyContinue)) {
    if ($file.BaseName -eq '.coordination') { continue }
    $free = $true
    try {
      $stream = [System.IO.File]::Open($file.FullName, 'Open', 'ReadWrite', 'ReadWrite')
      try { $stream.Lock(0, 1); $stream.Unlock(0, 1) } catch { $free = $false } finally { $stream.Close() }
    } catch { $free = $false }
    if (-not $free) { $held += $file.BaseName }
  }
  return $held
}

if ($Force) { Write-Warning '-Force is retired. No processes will be stopped.' }
$held = @(Get-HeldThreads)
Write-Host ("Possibly occupied Codex threads: {0}" -f $held.Count)
foreach ($id in $held) { Write-Host ("  {0}" -f $id) }
Write-Host 'Use Send in AIOmne to queue input in the original Codex conversation.'
