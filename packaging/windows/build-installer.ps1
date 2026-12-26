#Requires -Version 5.1
<#
.SYNOPSIS
  One-command build of the AIOmne Windows installer (desktop app + agent registration).

.DESCRIPTION
  Runs the complete pipeline from the repository root:

    1. node apps\desktop\build.cjs
         compile the Electron main/preload (tsc) + copy the renderer + generate tray.png
    2. node packaging\windows\make-icon.cjs
         generate build-resources\icon.ico (multi-size) + icon.png
    3. stage the agent in packaging\windows\stage\agent:
         esbuild single-file CommonJS bundle of packages\agent\src\index.ts (agent.cjs),
         install-agent.ps1 / uninstall-agent.ps1 / start-agent.ps1 / agent-lifecycle.ps1 / agent-config.json /
         README.txt, then smoke-test the bundle with `agent.cjs --help`
    4. electron-builder: NSIS installer (per-user, perMachine:false, no admin) ->
         dist-installer\AIOmne-Setup-<version>.exe
         with the agent copied to <install>\resources\agent and NSIS custom actions
         (packaging\windows\build-resources\aiomne-installer.nsh) that run
         install-agent.ps1 at install time and uninstall-agent.ps1 at uninstall time
    5. verify: artifact path/size/SHA256, Get-AuthenticodeSignature, agent payload files

  Unsigned build (default):
      pwsh -NoProfile -File packaging\windows\build-installer.ps1

  Self-signed build (creates the dev certificate on first use):
      pwsh -NoProfile -File packaging\windows\build-installer.ps1 -Sign -EnsureDevCert

  The self-signed build wires the certificate through electron-builder's standard
  CSC_LINK (PFX path) + CSC_KEY_PASSWORD and SIGNTOOL_PATH environment variables. The PFX
  and its password live in packaging\windows\ (git-ignored) and never enter the build
  output. A production release replaces them with a CA-issued certificate.

  The script does NOT run the installer (that would register the AIOmne-Agent scheduled
  task on the build machine).

.NOTES
  ASCII only. Requires Node.js 20+ and the workspace-installed electron-builder/electron
  (no `npm install` is run by this script).
#>
[CmdletBinding()]
param(
    # Build a signed installer with the self-signed dev certificate.
    [switch]$Sign,
    # Create packaging\windows\dev-signing.pfx + password file when they do not exist yet.
    [switch]$EnsureDevCert,
    # Skip the `node agent.cjs --help` smoke test of the bundled agent.
    [switch]$SkipAgentSmokeTest,
    # Override the PFX / password file used for -Sign.
    [string]$PfxPath = '',
    [string]$PfxPasswordFile = ''
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------- paths & state

$ScriptRoot = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $ScriptRoot '..\..')).Path
$DesktopDir = Join-Path $RepoRoot 'apps\desktop'
$DesktopBuild = Join-Path $DesktopDir 'build.cjs'
$DesktopPkg = Join-Path $DesktopDir 'package.json'
$ElectronBuilderCli = Join-Path $RepoRoot 'node_modules\electron-builder\cli.js'
$ElectronPkg = Join-Path $RepoRoot 'apps\desktop\node_modules\electron\package.json'
if (-not (Test-Path -LiteralPath $ElectronPkg)) {
    $ElectronPkg = Join-Path $RepoRoot 'node_modules\electron\package.json'
}
$EsbuildJs = Join-Path $RepoRoot 'node_modules\esbuild\bin\esbuild'
$AgentEntry = Join-Path $RepoRoot 'packages\agent\src\index.ts'
$AgentSourceDir = Join-Path $ScriptRoot 'agent'
$AgentDefaults = Join-Path $ScriptRoot 'agent-defaults.cjs'
$StageRoot = Join-Path $ScriptRoot 'stage'
$StageAgentDir = Join-Path $StageRoot 'agent'
$BuildResourcesDir = Join-Path $ScriptRoot 'build-resources'
$IconScript = Join-Path $ScriptRoot 'make-icon.cjs'
$OutputDir = Join-Path $RepoRoot 'dist-installer'

$script:SigningPfx = $PfxPath
$script:SigningPassword = ''
$script:Signtool = ''
$script:SigningOffline = $false

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Info([string]$Message) {
    Write-Host "    $Message"
}

function Invoke-NodeScript {
    param(
        [string]$Script,
        [string[]]$Arguments = @(),
        [string]$WorkDir = $RepoRoot
    )
    Push-Location $WorkDir
    try {
        & node $Script @Arguments
        $code = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($code -ne 0) {
        throw "node $Script failed with exit code $code"
    }
}

# ------------------------------------------------------------------ preflight

Write-Step 'Preflight: checking the workspace toolchain (no install is performed)'

$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCommand) { throw 'node.exe not found in PATH. Install Node.js 20+ first.' }
$nodeVersion = (& node --version).Trim()
$nodeMajor = 0
if ($nodeVersion -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 20) { throw "Node.js 20+ required, found $nodeVersion" }
Write-Info "node:             $nodeVersion ($($nodeCommand.Source))"

foreach ($required in @($ElectronBuilderCli, $ElectronPkg, $EsbuildJs, $DesktopBuild, $AgentEntry)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Required workspace file is missing: $required`nRun 'npm install' at the repository root once (this script never installs packages)."
    }
}

$electronBuilderVersion = (& node -e "console.log(require(process.argv[1]).version)" $ElectronBuilderCli.Replace('\cli.js', '\package.json')).Trim()
$electronVersion = (& node -e "console.log(require(process.argv[1]).version)" $ElectronPkg).Trim()
$script:ElectronVersion = $electronVersion
Write-Info "electron-builder: $electronBuilderVersion"
Write-Info "electron:         $electronVersion"

$desktopPackage = Get-Content -LiteralPath $DesktopPkg -Raw | ConvertFrom-Json
$version = [string]$desktopPackage.version
if (-not $version) { throw "could not read the version from $DesktopPkg" }
Write-Info "installer version: $version"

# ------------------------------------------------------------------ signing setup

function Find-SignTool {
    $kitsRoot = 'C:\Program Files (x86)\Windows Kits\10\bin'
    $preferred = Join-Path $kitsRoot '10.0.26100.0\x64\signtool.exe'
    if (Test-Path -LiteralPath $preferred) { return $preferred }
    if (Test-Path -LiteralPath $kitsRoot) {
        $kits = Get-ChildItem -LiteralPath $kitsRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($kit in $kits) {
            $candidate = Join-Path $kit.FullName 'x64\signtool.exe'
            if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
    }
    return ''
}

if ($Sign -or $EnsureDevCert) {
    if (-not $script:SigningPfx) { $script:SigningPfx = Join-Path $ScriptRoot 'dev-signing.pfx' }
    if (-not $PfxPasswordFile) { $PfxPasswordFile = Join-Path $ScriptRoot 'dev-signing.password.txt' }

    if (-not (Test-Path -LiteralPath $script:SigningPfx)) {
        if ($EnsureDevCert) {
            Write-Step 'Creating the self-signed dev code-signing certificate (CurrentUser store)'
            & (Join-Path $ScriptRoot 'new-dev-cert.ps1') -PfxPath $script:SigningPfx -PasswordFile $PfxPasswordFile
            if (-not $?) { throw 'new-dev-cert.ps1 failed' }
        }
        else {
            throw "Code-signing PFX not found: $($script:SigningPfx)`nRun this script with -Sign -EnsureDevCert (creates the dev certificate), or create one first with packaging\windows\new-dev-cert.ps1."
        }
    }
    if (-not (Test-Path -LiteralPath $PfxPasswordFile)) {
        throw "PFX password file not found: $PfxPasswordFile (create it with packaging\windows\new-dev-cert.ps1)"
    }
    $script:SigningPassword = (Get-Content -LiteralPath $PfxPasswordFile -Raw).Trim()
    if (-not $script:SigningPassword) { throw "PFX password file is empty: $PfxPasswordFile" }

    if ($Sign) {
        $script:Signtool = Find-SignTool
        if (-not $script:Signtool) {
            throw "signtool.exe not found (expected under C:\Program Files (x86)\Windows Kits\10\bin\<version>\x64). Install the Windows SDK or sign manually."
        }
        Write-Info "signing pfx:      $($script:SigningPfx)"
        Write-Info "signtool:         $($script:Signtool)"
    }
}

# --------------------------------------------------------- 1. desktop app build

Write-Step '1/5 Building the desktop app (node apps\desktop\build.cjs)'
& node $DesktopBuild
if ($LASTEXITCODE -ne 0) { throw "desktop build failed with exit code $LASTEXITCODE" }

# ----------------------------------------------------------- 2. installer icons

Write-Step '2/5 Generating app/installer icons (packaging\windows\make-icon.cjs)'
& node $IconScript
if ($LASTEXITCODE -ne 0) { throw "icon generation failed with exit code $LASTEXITCODE" }

# ------------------------------------------------------- 3. agent staging + bundle

Write-Step '3/5 Staging the agent: esbuild bundle + per-user registration scripts'
if (Test-Path -LiteralPath $StageRoot) { Remove-Item -LiteralPath $StageRoot -Recurse -Force }
New-Item -ItemType Directory -Force -Path $StageAgentDir | Out-Null

Invoke-NodeScript -Script $AgentDefaults -Arguments @('stage', $StageAgentDir)
foreach ($name in @('install-agent.ps1', 'uninstall-agent.ps1', 'start-agent.ps1', 'agent-lifecycle.ps1', 'install-dsh-bridge.ps1', 'README.txt')) {
    $from = Join-Path $AgentSourceDir $name
    if (-not (Test-Path -LiteralPath $from)) { throw "agent resource missing: $from" }
    Copy-Item -LiteralPath $from -Destination (Join-Path $StageAgentDir $name) -Force
}

# The bridge bundle ships next to the agent scripts; install-agent.ps1 installs it
# into the user's DSH desktop profile when that app is present.
$bridgeSource = Join-Path $RepoRoot 'packaging\dsh-bridge'
if (Test-Path -LiteralPath $bridgeSource) {
    Copy-Item -LiteralPath $bridgeSource -Destination (Join-Path $StageAgentDir 'dsh-bridge') -Recurse -Force
}

$agentBundle = Join-Path $StageAgentDir 'agent.cjs'
$esbuildArgs = @(
    $AgentEntry,
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--define:import.meta.url=__filename',
    '--target=node20',
    "--outfile=$agentBundle",
    '--external:bufferutil',
    '--external:utf-8-validate',
    '--log-level=warning'
)
& node $EsbuildJs @esbuildArgs
if ($LASTEXITCODE -ne 0) { throw "esbuild agent bundle failed with exit code $LASTEXITCODE" }
$agentSize = (Get-Item -LiteralPath $agentBundle).Length
Write-Info ("agent.cjs:        $([math]::Round($agentSize / 1KB, 1)) KiB (single-file CJS bundle)")
Invoke-NodeScript -Script (Join-Path $ScriptRoot 'build-codex-approvals.cjs') -Arguments @($StageAgentDir)

if (-not $SkipAgentSmokeTest) {
    & node $agentBundle --help | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "bundled agent smoke test failed (node agent.cjs --help exit $LASTEXITCODE)" }
    Write-Info 'agent.cjs:        smoke test OK (--help)'
}

# Also validate the config/registration script syntax without registering anything.
Invoke-NodeScript -Script $AgentDefaults -Arguments @('verify', $StageAgentDir)
foreach ($ps1 in @('install-agent.ps1', 'uninstall-agent.ps1', 'start-agent.ps1', 'agent-lifecycle.ps1')) {
    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $StageAgentDir $ps1), [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count -gt 0) {
        throw "PowerShell syntax error in ${ps1}: $($errors[0].Message)"
    }
}
Write-Info 'scripts:          JSON config valid, PowerShell syntax OK'

# Dry-run the registration logic (resolves runtime/config, does not touch Task Scheduler).
& (Join-Path $StageAgentDir 'install-agent.ps1') -DryRun
if (-not $?) { throw 'install-agent.ps1 -DryRun failed' }

# --------------------------------------------------- 4. electron-builder NSIS

function Invoke-ElectronBuilder {
    param(
        [bool]$Signed,
        [bool]$OfflineSign
    )
    $label = if ($Signed) { 'signed' } else { 'unsigned' }
    if (-not (Test-Path -LiteralPath $OutputDir)) { New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null }
    $logPath = Join-Path $OutputDir "build-$label.log"

    $envNames = @('CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'SIGNTOOL_PATH', 'ELECTRON_BUILDER_OFFLINE')
    $saved = @{}
    foreach ($name in $envNames) { $saved[$name] = [System.Environment]::GetEnvironmentVariable($name, 'Process') }

    Push-Location $DesktopDir
    $previousEap = $ErrorActionPreference
    try {
        foreach ($name in $envNames) { Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue }
        if ($Signed) {
            $env:CSC_LINK = $script:SigningPfx
            $env:CSC_KEY_PASSWORD = $script:SigningPassword
            $env:SIGNTOOL_PATH = $script:Signtool
            if ($OfflineSign) { $env:ELECTRON_BUILDER_OFFLINE = 'true' }
        }
        $ErrorActionPreference = 'Continue'
        & node $ElectronBuilderCli --win nsis --x64 "-c.electronVersion=$script:ElectronVersion" 2>&1 | Tee-Object -FilePath $logPath
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousEap
        foreach ($name in $envNames) {
            if ($null -eq $saved[$name]) {
                Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue
            }
            else {
                [System.Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process')
            }
        }
        Pop-Location
    }
    return [pscustomobject]@{ ExitCode = $code; LogPath = $logPath }
}

if ($Sign) {
    Write-Step '4/5 Building the SIGNED NSIS installer (electron-builder, CSC_LINK/CSC_KEY_PASSWORD)'
}
else {
    Write-Step '4/5 Building the UNSIGNED NSIS installer (electron-builder)'
}

$builderResult = Invoke-ElectronBuilder -Signed:$Sign -OfflineSign:$false
if ($builderResult.ExitCode -ne 0 -and $Sign) {
    $buildLog = ''
    if (Test-Path -LiteralPath $builderResult.LogPath) { $buildLog = Get-Content -LiteralPath $builderResult.LogPath -Raw }
    if ($buildLog -match '(?i)timestamp') {
        Write-Host '    signing failed while contacting the timestamp server; retrying without timestamping (ELECTRON_BUILDER_OFFLINE=true)' -ForegroundColor Yellow
        $script:SigningOffline = $true
        $builderResult = Invoke-ElectronBuilder -Signed:$true -OfflineSign:$true
    }
}
if ($builderResult.ExitCode -ne 0) {
    throw "electron-builder failed with exit code $($builderResult.ExitCode). See $($builderResult.LogPath)"
}

# --------------------------------------------------------------- 5. verification

Write-Step '5/5 Verifying the artifact and the bundled agent payload'

$artifact = Join-Path $OutputDir "AIOmne-Setup-$version.exe"
if (-not (Test-Path -LiteralPath $artifact)) {
    throw "expected installer was not produced: $artifact"
}

$artifactItem = Get-Item -LiteralPath $artifact
$hash = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash
$signature = Get-AuthenticodeSignature -LiteralPath $artifact

$unpackedDir = Join-Path $OutputDir 'win-unpacked'
$unpackedAgentDir = Join-Path $unpackedDir 'resources\agent'
$expectedResources = @('agent.cjs', 'agent-config.json', 'install-agent.ps1', 'uninstall-agent.ps1', 'start-agent.ps1', 'agent-lifecycle.ps1', 'README.txt',
    'codex-approvals\AIOmne.Codex.exe', 'codex-approvals\bridge.cjs')

$missing = @()
if (-not (Test-Path -LiteralPath $unpackedAgentDir)) {
    $missing = $expectedResources
}
else {
    foreach ($name in $expectedResources) {
        if (-not (Test-Path -LiteralPath (Join-Path $unpackedAgentDir $name))) { $missing += $name }
    }
}
if (-not (Test-Path -LiteralPath (Join-Path $unpackedDir 'AIOmne.exe'))) { $missing += 'AIOmne.exe' }
if (-not (Test-Path -LiteralPath (Join-Path $unpackedDir 'resources\app.asar'))) { $missing += 'resources\app.asar' }
if ($missing.Count -gt 0) {
    throw "installer payload validation failed; missing: $($missing -join ', ')"
}
Invoke-NodeScript -Script $AgentDefaults -Arguments @('verify', $unpackedAgentDir)

Write-Host ''
Write-Host '  Artifact (NSIS installer)' -ForegroundColor Green
Write-Host "    path:          $artifact"
Write-Host "    size:          $([math]::Round($artifactItem.Length / 1MB, 2)) MiB ($($artifactItem.Length) bytes)"
Write-Host "    sha256:        $hash"
Write-Host "    signature:     $($signature.Status)"
Write-Host "    statusMessage: $($signature.StatusMessage)"
if ($signature.SignerCertificate) {
    Write-Host "    signer:        $($signature.SignerCertificate.Subject)"
    Write-Host "    thumbprint:    $($signature.SignerCertificate.Thumbprint)"
}
elseif ($signature.TimeStamperCertificate) {
    Write-Host "    timestamp:     $($signature.TimeStamperCertificate.Subject)"
}
if ($Sign) {
    if ($script:SigningOffline) {
        Write-Host '    timestamp:     none (built with ELECTRON_BUILDER_OFFLINE=true)'
    }
    else {
        Write-Host '    signMode:      CSC_LINK/CSC_KEY_PASSWORD, RFC3161 timestamp'
    }
}

Write-Host ''
Write-Host '  Installer payload (win-unpacked, what NSIS packs)'
Write-Host "    app:           $(Join-Path $unpackedDir 'AIOmne.exe')"
Write-Host "    agent:         $unpackedAgentDir"
Get-ChildItem -LiteralPath $unpackedAgentDir -File | Sort-Object Name | ForEach-Object {
    Write-Host ("      {0,-20} {1,10} bytes" -f $_.Name, $_.Length)
}

Write-Host ''
Write-Host '  Install with your hub/token (no admin required, per-user):'
Write-Host '    Supply a private JSON config outside this checkout.'
Write-Host "    `$cfg = Join-Path `$env:USERPROFILE '.aiomne\agent-config.json'"
Write-Host "    & `"$artifact`" `"--config=`$cfg`""
Write-Host '  Or edit the installed <install>\resources\agent\agent-config.json and re-run install-agent.ps1.'
Write-Host ''
Write-Host '  The installer was NOT executed here (it would register the AIOmne-Agent task on this machine).'
Write-Host '  Signature check: Get-AuthenticodeSignature <installer>; the self-signed dev cert only shows'
Write-Host '  "Valid" after importing dev-signing.cer into Cert:\CurrentUser\Root (see new-dev-cert.ps1).'
Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
