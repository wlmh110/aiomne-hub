#Requires -Version 5.1
<#
.SYNOPSIS
  One-command build of the AIOmne Tauri desktop installers (MSI + NSIS) with the bundled
  agent + portable Node.js runtime, and optional Authenticode signing.

.DESCRIPTION
  Pipeline (run from anywhere; all paths are resolved from this script):

    1. node apps\desktop-tauri\scripts\build-agent.cjs
         esbuild single-file CommonJS bundle of packages\agent\src\index.ts, the per-user
         registration scripts and a portable node.exe (Node.js v22.18.0 win-x64, downloaded
         once and SHA-256 verified). The payload is staged into
         apps\desktop-tauri\agent-dist\agent, so the machine running the agent needs no
         Node.js installation (the Tauri binary embeds no Node.js itself).
    2. smoke-test the staged payload WITH THE STAGED node.exe:
         agent.cjs --help, JSON config parse, PowerShell syntax, a short launch that must
         report the native "conpty" PTY backend, and install-agent.ps1 -DryRun which must
         resolve the bundled node.exe as the scheduled-task runtime.
    3. tauri build (MSVC) from apps\desktop-tauri:
         src-tauri\target\release\aiomne-desktop.exe
         src-tauri\target\release\bundle\msi\AIOmne_<version>_x64_en-US.msi
         src-tauri\target\release\bundle\nsis\AIOmne_<version>_x64-setup.exe
    4. -Sign only: after the build, signtool.exe signs aiomne-desktop.exe, the MSI and the
         NSIS setup with packaging\windows\dev-signing.pfx (SHA-256, RFC 3161 timestamp; if
         the timestamp server is unreachable the files are signed without a timestamp and
         that is reported). Note: the Tauri bundler rewrites the exe's bundle-type resource
         while packaging the installers, so the exe is signed after bundling; the copies
         embedded inside the installers are the bundler-patched app binaries (the installers
         and the shipped standalone exe are signed).
    5. verify artifacts (path/size/SHA-256/Authenticode signer) and open the MSI read-only
         with the WindowsInstaller COM API:
           - CustomAction table: AIOmneRegisterAgent (WixQuietExec, deferred, ignore exit
             code) and AIOmneUnregisterAgent + their SetProperty command-line rows,
           - InstallExecuteSequence: AIOmneRegisterAgent after InstallFiles and
             AIOmneUnregisterAgent before RemoveFiles,
           - File/Directory tables: the agent payload (agent.cjs, node.exe, the PowerShell
             scripts, node_modules addons) is installed as MSI components under agent\.
         The MSI is never installed/executed here.
    6. verify with 7-Zip that the NSIS setup actually contains the agent files (including
         node.exe). The setup itself is not executed either.

  Install-time agent config:
    NSIS setup (per-user, no admin), in order of precedence:
      1. AIOmne_<version>_x64-setup.exe --config=<path to agent-config.json>
      2. environment variable AIOMNE_AGENT_CONFIG=<path>
      3. agent-config.json dropped next to the setup .exe
      4. the bundled default (<install>\agent\agent-config.json: ws://127.0.0.1:8787,
         room main, mode plan, empty token)
    MSI: runs install-agent.ps1 with the bundled default config right after InstallFiles.
    The MSI has no --config switch; after installing, edit
    <install>\agent\agent-config.json and re-run install-agent.ps1 (or install with the
    NSIS setup to pass a config at install time).
  install-agent.ps1 normalizes the chosen config into <install>\agent\agent-config.json and
  registers (and, when a token is configured, starts) the scheduled task "AIOmne-Agent".

  Unsigned build (default):
      powershell -NoProfile -File packaging\windows\build-tauri-installer.ps1

  Self-signed build (uses / creates packaging\windows\dev-signing.pfx):
      powershell -NoProfile -File packaging\windows\build-tauri-installer.ps1 -Sign
      powershell -NoProfile -File packaging\windows\build-tauri-installer.ps1 -Sign -EnsureDevCert

.NOTES
  ASCII only. Requires Node.js 20+ on the BUILD machine (for esbuild/tauri-cli), Rust
  stable-x86_64-pc-windows-msvc and the MSVC Build Tools (rustc locates link.exe via
  vswhere; a Developer PowerShell is not needed). Network is only needed to download the
  portable node.exe the first time (cached), for the tauri toolchain and for timestamping.
  No package installation is performed by this script; the installers are NOT executed.
#>
[CmdletBinding()]
param(
    # Reuse the payload already staged in apps\desktop-tauri\agent-dist.
    [switch]$SkipAgentBuild,
    # Skip the agent smoke tests (--help, native PTY backend check, install-agent -DryRun).
    [switch]$SkipSmokeTest,
    # Skip the 7-Zip inspection of the produced NSIS setup.
    [switch]$SkipPayloadCheck,
    # Build a signed desktop exe + MSI + NSIS setup with the self-signed dev certificate.
    [switch]$Sign,
    # Create packaging\windows\dev-signing.pfx + password file when they do not exist yet.
    [switch]$EnsureDevCert,
    # Override the PFX / password file used for -Sign.
    [string]$PfxPath = '',
    [string]$PfxPasswordFile = '',
    # RFC 3161 timestamp server used for signed builds (falls back to no timestamp offline).
    [string]$TimestampUrl = 'http://timestamp.digicert.com'
)

$ErrorActionPreference = 'Stop'

# ------------------------------------------------------------------- paths

$ScriptRoot = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $ScriptRoot '..\..')).Path
$AppDir = Join-Path $RepoRoot 'apps\desktop-tauri'
$SrcTauri = Join-Path $AppDir 'src-tauri'
$TauriConf = Join-Path $SrcTauri 'tauri.conf.json'
$HooksFile = Join-Path $SrcTauri 'nsis\hooks.nsh'
$WixFragment = Join-Path $SrcTauri 'wix\aiomne.wxs'
$AgentBuildScript = Join-Path $AppDir 'scripts\build-agent.cjs'
$AgentDist = Join-Path $AppDir 'agent-dist'
$StagedAgent = Join-Path $AgentDist 'agent'
$StagedNode = Join-Path $StagedAgent 'node.exe'
$AgentConfig = Join-Path $StagedAgent 'agent-config.json'
$BundleDir = Join-Path $SrcTauri 'target\release\bundle'
$ExePath = Join-Path $SrcTauri 'target\release\aiomne-desktop.exe'
$TauriCli = Join-Path $RepoRoot 'node_modules\.bin\tauri.cmd'
$BuildLog = Join-Path $env:TEMP 'aiomne-tauri-build.log'

$script:SigningPfx = $PfxPath
$script:SigningPassword = ''
$script:Signtool = ''
$script:TimestampUsed = ''
$script:SigningOffline = $false

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Info([string]$Message) {
    Write-Host "    $Message"
}

function Fail([string]$Message) {
    throw $Message
}

function Get-MiB([long]$Bytes) {
    return [math]::Round($Bytes / 1MB, 2)
}

# ----------------------------------------------------------------- signing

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

# Sign one artifact with the dev PFX. A timestamp signature is attempted first; if that
# fails (offline build / timestamp server unreachable) the file is signed without /tr and
# the build reports that the signature is untimestamped.
function Invoke-SignFile([string]$FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath)) { Fail "cannot sign missing file: $FilePath" }
    $commonArgs = @('sign', '/fd', 'sha256', '/f', $script:SigningPfx, '/p', $script:SigningPassword)
    $fileName = Split-Path $FilePath -Leaf

    # Windows PowerShell 5.1 turns redirected native stderr into terminating errors when
    # $ErrorActionPreference is Stop, so relax it while signtool writes its progress output.
    $previousEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'

        Write-Info "signing (RFC3161 timestamp): $fileName"
        $output = & $script:Signtool ($commonArgs + @('/tr', $TimestampUrl, '/td', 'sha256', $FilePath)) 2>&1 | Out-String
        if ($LASTEXITCODE -eq 0) {
            $script:TimestampUsed = 'RFC3161 ' + $TimestampUrl
            return
        }

        Write-Warning "timestamped signing of $fileName failed (signtool exit $LASTEXITCODE); retrying without a timestamp (offline build)"
        $script:SigningOffline = $true
        $output = & $script:Signtool ($commonArgs + @($FilePath)) 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) {
            Fail "signtool failed for $FilePath (exit $LASTEXITCODE):`n$output"
        }
        $script:TimestampUsed = 'none (timestamp server unreachable; signed without /tr)'
    }
    finally {
        $ErrorActionPreference = $previousEap
    }
}

# ------------------------------------------------------------------- MSI

# Run an MSI SQL query through the WindowsInstaller COM automation objects and return the
# rows as string arrays. The database is opened read-only by the caller: nothing is installed.
# The Record COM object does not reliably expose FieldCount through PowerShell late binding,
# so the column count of the fixed SELECT list is passed explicitly.
function Get-MsiRows($Database, [string]$Query, [int]$ColumnCount) {
    $view = $Database.OpenView($Query)
    if (-not $view) { Fail "could not open MSI view for query: $Query" }
    $rows = New-Object System.Collections.Generic.List[object]
    try {
        # [void]: Windows PowerShell 5.1 emits the COM View.Execute()/Close() return values as
        # stray $null pipeline objects, which would corrupt the returned row list.
        [void]$view.Execute()
        while ($true) {
            $record = $view.Fetch()
            if (-not $record) { break }
            $values = @()
            for ($i = 1; $i -le $ColumnCount; $i++) {
                $values += [string]$record.StringData($i)
            }
            [void]$rows.Add($values)
        }
    }
    finally {
        [void]$view.Close()
    }
    return $rows
}

$script:MsiEvidence = @{}
function Get-MsiRegistrationEvidence([string]$MsiPath) {
    $windowsInstaller = New-Object -ComObject WindowsInstaller.Installer
    $database = $windowsInstaller.OpenDatabase($MsiPath, 0) # 0 = read-only
    try {
        # --- CustomAction table ------------------------------------------------
        $caRows = Get-MsiRows $database 'SELECT Action, Type, Source, Target FROM CustomAction' 4
        $aiomneCustomActions = @($caRows | Where-Object { $_[0] -like '*AIOmne*' })
        if ($aiomneCustomActions.Count -eq 0) {
            Fail 'MSI CustomAction table has no AIOmne* rows: task registration is not wired into the MSI'
        }
        Write-Info 'CustomAction table (AIOmne rows):'
        foreach ($row in $aiomneCustomActions) {
            Write-Info ("  {0,-34} type={1,-5} source={2}" -f $row[0], $row[1], $row[2])
            if ($row[3]) { Write-Info ("    target: {0}" -f $row[3]) }
        }

        # --- InstallExecuteSequence -------------------------------------------
        $sequenceRows = Get-MsiRows $database 'SELECT Action, Sequence FROM InstallExecuteSequence' 2
        $aiomneSequence = @($sequenceRows | Where-Object { $_[0] -like '*AIOmne*' } | Sort-Object { [int]$_[1] })
        if ($aiomneSequence.Count -eq 0) {
            Fail 'MSI InstallExecuteSequence has no AIOmne* rows: the custom actions would never run'
        }
        Write-Info 'InstallExecuteSequence (AIOmne rows, sorted by sequence):'
        foreach ($row in $aiomneSequence) {
            Write-Info ("  #{0,-4} {1}" -f $row[1], $row[0])
        }

        # --- deferred / ignore-exit-code / impersonation flags ----------------
        $actionRows = @{}
        foreach ($row in $aiomneCustomActions) { $actionRows[$row[0]] = $row }
        foreach ($name in @('AIOmneRegisterAgent', 'AIOmneUnregisterAgent')) {
            if (-not $actionRows.ContainsKey($name)) {
                Fail "MSI CustomAction table is missing '$name'"
            }
            $type = [int]$actionRows[$name][1]
            if ($type -band 1) { Write-Info "  ${name}: deferred (type $type)" }
            else { Fail "'$name' is not a deferred custom action (type $type)" }
            if ($type -band 1024) { Write-Info "  ${name}: ignores the exit code (type $type)" }
            else { Fail "'$name' does not ignore the exit code (type $type); a failed registration would fail the MSI" }
        }
        $setPropertyRows = @($aiomneCustomActions | Where-Object { $_[0] -like 'SetAIOmne*' })
        if ($setPropertyRows.Count -lt 2) {
            Fail 'MSI CustomAction table is missing the SetProperty command-line rows for the registration actions'
        }
        $commandLines = ($setPropertyRows | ForEach-Object { $_[3] }) -join "`n"
        foreach ($expectedScript in @('install-agent.ps1', 'uninstall-agent.ps1')) {
            if ($commandLines -notmatch [regex]::Escape($expectedScript)) {
                Fail "MSI custom actions do not reference $expectedScript"
            }
        }
        if ($commandLines -notmatch '\[INSTALLDIR\]') {
            Fail 'MSI custom action command lines do not use the [INSTALLDIR] directory property'
        }
        Write-Info '  registration command lines reference install-agent.ps1 / uninstall-agent.ps1 under [INSTALLDIR]'

        # --- agent payload is installed as MSI components/files ---------------
        $fileRows = Get-MsiRows $database 'SELECT File, FileName, FileSize FROM File' 3
        $filesByName = @{}
        foreach ($row in $fileRows) {
            $longName = [string]$row[1]
            if ($longName -like '*|*') { $longName = $longName.Split('|')[1] }
            $filesByName[$longName] = $row
        }
        $expectedAgentFiles = @(
            'agent.cjs',
            'AIOmne.Codex.exe',
            'bridge.cjs',
            'agent-config.json',
            'install-agent.ps1',
            'start-agent.ps1',
            'agent-lifecycle.ps1',
            'uninstall-agent.ps1',
            'README.txt',
            'node.exe',
            'conpty.node'
        )
        Write-Info 'File table (agent payload installed as MSI components under agent\):'
        $missingFiles = @()
        foreach ($name in $expectedAgentFiles) {
            if (-not $filesByName.ContainsKey($name)) {
                $missingFiles += $name
                continue
            }
            Write-Info ("  {0,-22} {1,12} bytes" -f $name, $filesByName[$name][2])
        }
        if ($missingFiles.Count -gt 0) {
            Fail "MSI File table is missing agent payload files: $($missingFiles -join ', ')"
        }
        $nodeBytes = [long]$filesByName['node.exe'][2]
        if ($nodeBytes -lt 50MB) {
            Fail "MSI File table node.exe is unexpectedly small ($nodeBytes bytes): the portable runtime is not installed"
        }
        $directoryRows = Get-MsiRows $database 'SELECT Directory, DefaultDir FROM Directory' 2
        $agentDirectory = @($directoryRows | Where-Object { $_[1] -eq 'agent' })
        if ($agentDirectory.Count -eq 0) {
            Fail 'MSI Directory table has no "agent" directory: bundle resources are not installed under <install>\agent'
        }
        Write-Info ("  Directory 'agent' (id {0}) is a child of INSTALLDIR" -f $agentDirectory[0][0])
        Write-Info 'MSI custom actions + installed agent components verified (MSI was only read, never installed).'

        $script:MsiEvidence = @{
            CustomActions = $aiomneCustomActions
            Sequence      = $aiomneSequence
            AgentFiles    = $expectedAgentFiles
        }
    }
    finally {
        if ($database) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($database) }
        if ($windowsInstaller) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($windowsInstaller) }
        [GC]::Collect()
    }
}

# --------------------------------------------------------------- preflight

Write-Step 'Preflight: checking the workspace toolchain (no install is performed)'

$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCommand) { Fail 'node.exe not found in PATH. Install Node.js 20+ first (build machine only; the installer payload bundles its own runtime).' }
$nodeVersion = (& node --version).Trim()
$nodeMajor = 0
if ($nodeVersion -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 20) { Fail "Node.js 20+ required, found $nodeVersion" }
Write-Info "node (build):    $nodeVersion ($($nodeCommand.Source))"

foreach ($required in @($TauriCli, $TauriConf, $HooksFile, $WixFragment, $AgentBuildScript)) {
    if (-not (Test-Path -LiteralPath $required)) { Fail "Required workspace file is missing: $required`nRun 'npm install' at the repository root once (this script never installs packages)." }
}

# cargo is installed per-user; the session PATH may not include it yet.
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
$cargo = Join-Path $cargoBin 'cargo.exe'
if (-not (Test-Path -LiteralPath $cargo)) {
    $cargoCommand = Get-Command cargo.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cargoCommand) { Fail 'cargo.exe not found. Install Rust (https://rustup.rs) with the stable-x86_64-pc-windows-msvc toolchain.' }
    $cargo = $cargoCommand.Source
}
$env:Path = "$cargoBin;$env:Path"
Write-Info "cargo:           $((& $cargo --version).Trim()) ($cargo)"
$rustc = Get-Command rustc.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if ($rustc) { Write-Info "rustc:           $((& $rustc.Source --version).Trim())" }

$linkerPath = ''
$linkerCommand = Get-Command link.exe -ErrorAction SilentlyContinue | Select-Object -First 1
if ($linkerCommand) { $linkerPath = $linkerCommand.Source }
if (-not $linkerPath) {
    $linkerFile = Get-ChildItem 'C:\Program Files (x86)\Microsoft Visual Studio\2022\*\VC\Tools\MSVC\*\bin\Hostx64\x64\link.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($linkerFile) { $linkerPath = $linkerFile.FullName }
}
if ($linkerPath) {
    Write-Info "MSVC linker:     $linkerPath"
}
else {
    Write-Warning 'link.exe was not found on PATH or in the default Build Tools location; rustc auto-detects MSVC via vswhere, but install "Desktop development with C++" if the build fails.'
}

$tauriPackage = Get-Content -LiteralPath (Join-Path $RepoRoot 'node_modules\@tauri-apps\cli\package.json') -Raw | ConvertFrom-Json
Write-Info "tauri-cli:       $($tauriPackage.version)"
$appConf = Get-Content -LiteralPath $TauriConf -Raw | ConvertFrom-Json
$version = [string]$appConf.version
Write-Info "app version:     $version"

# ------------------------------------------------------------ signing setup

if ($Sign -or $EnsureDevCert) {
    if (-not $script:SigningPfx) { $script:SigningPfx = Join-Path $ScriptRoot 'dev-signing.pfx' }
    if (-not $PfxPasswordFile) { $PfxPasswordFile = Join-Path $ScriptRoot 'dev-signing.password.txt' }

    if (-not (Test-Path -LiteralPath $script:SigningPfx)) {
        if ($EnsureDevCert) {
            Write-Step 'Creating the self-signed dev code-signing certificate (CurrentUser store)'
            & (Join-Path $ScriptRoot 'new-dev-cert.ps1') -PfxPath $script:SigningPfx -PasswordFile $PfxPasswordFile
            if (-not $?) { Fail 'new-dev-cert.ps1 failed' }
        }
        else {
            Fail "Code-signing PFX not found: $($script:SigningPfx)`nRun this script with -Sign -EnsureDevCert (creates the dev certificate), or create one first with packaging\windows\new-dev-cert.ps1."
        }
    }
    if (-not (Test-Path -LiteralPath $PfxPasswordFile)) {
        Fail "PFX password file not found: $PfxPasswordFile (create it with packaging\windows\new-dev-cert.ps1)"
    }
    $script:SigningPassword = (Get-Content -LiteralPath $PfxPasswordFile -Raw).Trim()
    if (-not $script:SigningPassword) { Fail "PFX password file is empty: $PfxPasswordFile" }

    if ($Sign) {
        $script:Signtool = Find-SignTool
        if (-not $script:Signtool) {
            Fail "signtool.exe not found (expected under C:\Program Files (x86)\Windows Kits\10\bin\<version>\x64). Install the Windows SDK or build unsigned."
        }
        Write-Info "signing pfx:     $($script:SigningPfx)"
        Write-Info "signtool:        $($script:Signtool)"
        Write-Info "timestamp url:   $TimestampUrl"
    }
}

# ------------------------------------------------- 1. build the agent bundle

if ($SkipAgentBuild) {
    Write-Step '1/6 Skipping the agent bundle build (-SkipAgentBuild)'
    if (-not (Test-Path -LiteralPath (Join-Path $StagedAgent 'agent.cjs'))) { Fail "no staged agent payload at $StagedAgent (drop -SkipAgentBuild)" }
}
else {
    Write-Step '1/6 Building the agent payload (node + portable node.exe: node apps\desktop-tauri\scripts\build-agent.cjs)'
    Push-Location $AppDir
    try {
        & node $AgentBuildScript
        $agentBuildCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($agentBuildCode -ne 0) { Fail "agent payload build failed with exit code $agentBuildCode" }
}

# Even a reused payload must be free of local credentials, regardless of smoke-test flags.
& node (Join-Path $ScriptRoot 'agent-defaults.cjs') verify $StagedAgent
if ($LASTEXITCODE -ne 0) { Fail 'Refusing to package an invalid or personalized agent configuration.' }
$bundlePath = Join-Path $StagedAgent 'agent.cjs'
if (-not (Test-Path -LiteralPath $StagedNode)) { Fail "staged payload is missing the portable runtime: $StagedNode (drop -SkipAgentBuild)" }
$payloadBytes = (Get-ChildItem -LiteralPath $StagedAgent -Recurse -File | Measure-Object -Property Length -Sum).Sum
$portableNodeVersion = (& $StagedNode --version).Trim()
Write-Info ("staged payload:  {0} ({1:N0} bytes) in {2}" -f "$(Get-MiB $payloadBytes) MiB", $payloadBytes, $StagedAgent)
Write-Info ("bundled runtime: node {0} ({1:N0} bytes, no Node.js needed on the target machine)" -f $portableNodeVersion, (Get-Item -LiteralPath $StagedNode).Length)

# --------------------------------------------------------- 2. smoke tests

if ($SkipSmokeTest) {
    Write-Step '2/6 Skipping the agent smoke tests (-SkipSmokeTest)'
}
else {
    Write-Step '2/6 Smoke-testing the staged agent payload with the staged node.exe'

    # Use the payload's own runtime for every smoke test: this is exactly the runtime the
    # installed scheduled task will use on a machine without Node.js.
    & $StagedNode $bundlePath --help | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "bundled agent smoke test failed (staged node.exe agent.cjs --help exit $LASTEXITCODE)" }
    Write-Info 'agent.cjs:       --help OK (staged node.exe)'

    foreach ($ps1 in @('install-agent.ps1', 'uninstall-agent.ps1', 'start-agent.ps1', 'agent-lifecycle.ps1')) {
        $tokens = $null
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $StagedAgent $ps1), [ref]$tokens, [ref]$errors)
        if ($errors -and $errors.Count -gt 0) { Fail "PowerShell syntax error in ${ps1}: $($errors[0].Message)" }
    }
    Write-Info 'scripts:         JSON config valid, PowerShell syntax OK'

    # Launch the staged agent for a moment: the log line proves the external node-pty
    # prebuild is resolvable from the payload (otherwise it degrades to "piped-shell").
    $ptyOut = Join-Path $env:TEMP 'aiomne-agent-ptycheck.out'
    $ptyErr = Join-Path $env:TEMP 'aiomne-agent-ptycheck.err'
    Remove-Item -LiteralPath $ptyOut, $ptyErr -ErrorAction SilentlyContinue
    $agentProcess = Start-Process -FilePath $StagedNode `
        -ArgumentList @($bundlePath, '--hub', 'ws://127.0.0.1:1', '--token', 'smoke-test', '--mode', 'plan') `
        -WorkingDirectory $StagedAgent -RedirectStandardOutput $ptyOut -RedirectStandardError $ptyErr `
        -PassThru -NoNewWindow
    try {
        Start-Sleep -Seconds 3
        if (-not $agentProcess.HasExited) {
            $agentProcessPath = ''
            try { $agentProcessPath = $agentProcess.MainModule.FileName } catch { }
            if ($agentProcessPath) {
                Write-Info "agent process:   running as $agentProcessPath"
            }
        }
    }
    finally {
        if ($agentProcess -and -not $agentProcess.HasExited) { Stop-Process -Id $agentProcess.Id -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 300
    }
    $backendLine = ''
    if (Test-Path -LiteralPath $ptyOut) {
        $backendLine = (Get-Content -LiteralPath $ptyOut -ErrorAction SilentlyContinue | Where-Object { $_ -match 'pty backend:' } | Select-Object -First 1)
    }
    if (-not $backendLine) { Fail "staged agent did not print a 'pty backend:' line (see $ptyOut / $ptyErr)" }
    Write-Info "pty backend:     $backendLine"
    if ($backendLine -notmatch 'conpty') {
        Fail 'staged agent fell back to the piped-shell backend: node-pty payload is missing or not resolvable (see apps\desktop-tauri\scripts\build-agent.cjs)'
    }

    # Dry-run the registration exactly like the installers do: it must pick the bundled
    # node.exe, not a system Node.js (the target machine has none).
    $dryRunLog = Join-Path $env:TEMP 'aiomne-install-agent-dryrun.log'
    Remove-Item -LiteralPath $dryRunLog -ErrorAction SilentlyContinue
    $powershellExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $previousEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $powershellExe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass `
            -File (Join-Path $StagedAgent 'install-agent.ps1') -DryRun -Config $AgentConfig *> $dryRunLog
        $dryRunCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousEap
    }
    $dryRunText = ''
    if (Test-Path -LiteralPath $dryRunLog) { $dryRunText = Get-Content -LiteralPath $dryRunLog -Raw }
    if ($dryRunCode -ne 0) { Fail "install-agent.ps1 -DryRun failed with exit code $dryRunCode`n$dryRunText" }
    $runtimeLine = ($dryRunText -split "`r?`n" | Where-Object { $_ -match 'runtime:' } | Select-Object -First 1)
    if (-not $runtimeLine) { Fail "install-agent.ps1 -DryRun did not report a runtime`n$dryRunText" }
    Write-Info "dry-run runtime: $($runtimeLine.Trim())"
    if ($runtimeLine -notmatch '\(bundled:') {
        Fail "install-agent.ps1 -DryRun did not resolve the bundled node.exe as runtime: $runtimeLine"
    }
    Write-Info 'registration:    install-agent.ps1 -DryRun resolved the bundled node.exe'
}

# ---------------------------------------------------------- 3. tauri build

function Invoke-TauriBuild([string]$BuildArguments, [string]$Label) {
    Remove-Item -LiteralPath $BuildLog -ErrorAction SilentlyContinue
    # Run through cmd.exe so tauri-cli's stderr progress lines go to the log without Windows
    # PowerShell 5.1 turning redirected native stderr into NativeCommandError records.
    $buildCommand = 'call "{0}" build {1} > "{2}" 2>&1' -f $TauriCli, $BuildArguments, $BuildLog
    Push-Location $AppDir
    try {
        & $env:ComSpec /d /s /c $buildCommand
        $tauriExitCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if (Test-Path -LiteralPath $BuildLog) { Get-Content -LiteralPath $BuildLog | ForEach-Object { Write-Host $_ } }
    if ($tauriExitCode -ne 0) { Fail "tauri build ($Label) failed with exit code $tauriExitCode. See $BuildLog" }
}

Write-Step '3/6 Building the Tauri app + MSI/NSIS installers (tauri build)'
Invoke-TauriBuild -BuildArguments '' -Label 'app + installers'

# ------------------------------------------------------- 4. sign installers

if ($Sign) {
    Write-Step '4/6 Signing aiomne-desktop.exe, the MSI and the NSIS setup (signtool)'
    if (-not (Test-Path -LiteralPath $BundleDir)) { Fail "bundle directory not found: $BundleDir" }
    if (-not (Test-Path -LiteralPath $ExePath)) { Fail "application binary not found: $ExePath" }
    $msiToSign = Get-ChildItem -LiteralPath (Join-Path $BundleDir 'msi') -Filter *.msi -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $setupToSign = Get-ChildItem -LiteralPath (Join-Path $BundleDir 'nsis') -Filter *-setup.exe -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $msiToSign) { Fail "MSI artifact not found under $BundleDir\msi" }
    if (-not $setupToSign) { Fail "NSIS setup artifact not found under $BundleDir\nsis" }
    Invoke-SignFile $ExePath
    Invoke-SignFile $msiToSign.FullName
    Invoke-SignFile $setupToSign.FullName
    Write-Info "timestamp:       $($script:TimestampUsed)"
}
else {
    Write-Step '4/6 Skipping code signing (-Sign not set)'
}

# --------------------------------------- 5. verify artifacts + MSI registration

Write-Step '5/6 Verifying the artifacts and the MSI registration tables'
if (-not (Test-Path -LiteralPath $BundleDir)) { Fail "bundle directory not found: $BundleDir" }
$exe = Get-Item -LiteralPath $ExePath -ErrorAction SilentlyContinue
$msi = Get-ChildItem -LiteralPath (Join-Path $BundleDir 'msi') -Filter *.msi -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$setup = Get-ChildItem -LiteralPath (Join-Path $BundleDir 'nsis') -Filter *-setup.exe -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $exe) { Fail "desktop application binary not found: $ExePath" }
if (-not $msi) { Fail "MSI artifact not found under $BundleDir\msi" }
if (-not $setup) { Fail "NSIS setup artifact not found under $BundleDir\nsis" }
if ($setup.Length -lt 1MB) { Fail "NSIS setup looks too small to contain the agent payload: $($setup.Length) bytes" }

Write-Host ''
if ($Sign) {
    Write-Host '  Artifacts (signed with the self-signed dev certificate; untrusted root -> UnknownError is expected)' -ForegroundColor Green
}
else {
    Write-Host '  Artifacts (unsigned)' -ForegroundColor Green
}
$artifactReports = @()
foreach ($artifact in @(@('aiomne-desktop.exe', $exe), @('MSI', $msi), @('NSIS setup', $setup))) {
    $label = $artifact[0]
    $item = $artifact[1]
    $hash = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
    $signature = Get-AuthenticodeSignature -LiteralPath $item.FullName
    $signerSubject = ''
    $signerThumbprint = ''
    $timestampSubject = ''
    if ($signature.SignerCertificate) {
        $signerSubject = $signature.SignerCertificate.Subject
        $signerThumbprint = $signature.SignerCertificate.Thumbprint
    }
    if ($signature.TimeStamperCertificate) { $timestampSubject = $signature.TimeStamperCertificate.Subject }
    Write-Host "    $label"
    Write-Host "      path:      $($item.FullName)"
    Write-Host "      size:      $(Get-MiB $item.Length) MiB ($($item.Length) bytes)"
    Write-Host "      sha256:    $hash"
    Write-Host "      signature: $($signature.Status)"
    if ($signerSubject) {
        Write-Host "      signer:    $signerSubject"
        Write-Host "      thumbprint: $signerThumbprint"
    }
    if ($timestampSubject) {
        Write-Host "      timestamp: $timestampSubject"
    }
    elseif ($signature.SignerCertificate) {
        Write-Host "      timestamp: none"
    }
    $artifactReports += [pscustomobject]@{
        Label      = $label
        Path       = $item.FullName
        Bytes      = $item.Length
        Sha256     = $hash
        Status     = [string]$signature.Status
        Signer     = $signerSubject
        Thumbprint = $signerThumbprint
    }
}
if ($Sign) {
    foreach ($report in $artifactReports) {
        if (-not $report.Signer) { Fail "$($report.Label) has no signer certificate although -Sign was used" }
        if ($report.Signer -notmatch 'CN=AIOmne Dev') { Write-Warning "$($report.Label) signer is not CN=AIOmne Dev: $($report.Signer)" }
    }
    Write-Info "timestamp:       $($script:TimestampUsed)"
}

Write-Host ''
Write-Host '  Bundled agent payload (installed as <install>\agent by both installers)' -ForegroundColor Green
foreach ($file in @('node.exe', 'agent.cjs', 'agent-config.json', 'install-agent.ps1', 'uninstall-agent.ps1', 'start-agent.ps1', 'agent-lifecycle.ps1', 'README.txt',
    'codex-approvals\AIOmne.Codex.exe', 'codex-approvals\bridge.cjs')) {
    $item = Get-Item -LiteralPath (Join-Path $StagedAgent $file)
    Write-Host ("    {0,-22} {1,12} bytes" -f $file, $item.Length)
}
$nodeModulesBytes = (Get-ChildItem -LiteralPath (Join-Path $StagedAgent 'node_modules') -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Host ("    {0,-22} {1,12} bytes" -f 'node_modules/', $nodeModulesBytes)

Write-Host ''
Write-Host '  MSI task registration (read back with the WindowsInstaller COM API; NOT installed)' -ForegroundColor Green
Get-MsiRegistrationEvidence -MsiPath $msi.FullName

# ----------------------------------------------- 6. verify NSIS payload contents

$payloadCheckPassed = $false
if ($SkipPayloadCheck) {
    Write-Step '6/6 Skipping the NSIS payload inspection (-SkipPayloadCheck)'
}
else {
    Write-Step '6/6 Inspecting the NSIS setup payload (7-Zip; the installer is NOT run)'
    $sevenZipPath = ''
    $sevenZipCommand = Get-Command 7z.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($sevenZipCommand) { $sevenZipPath = $sevenZipCommand.Source }
    if (-not $sevenZipPath) {
        foreach ($candidate in @('C:\Program Files\7-Zip\7z.exe', 'C:\Program Files (x86)\7-Zip\7z.exe')) {
            if (Test-Path -LiteralPath $candidate) { $sevenZipPath = $candidate; break }
        }
    }
    if (-not $sevenZipPath) {
        $sevenZipCommand = Get-Command 7za.exe -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($sevenZipCommand) { $sevenZipPath = $sevenZipCommand.Source }
    }
    if (-not $sevenZipPath) {
        # 7-Zip is not installed system-wide on every build machine; electron-winstaller
        # vendors a 7z.exe and electron-builder caches 7za.exe, both work for listing.
        $vendored7z = Join-Path $RepoRoot 'node_modules\electron-winstaller\vendor\7z.exe'
        if (Test-Path -LiteralPath $vendored7z) { $sevenZipPath = $vendored7z }
    }
    if (-not $sevenZipPath) {
        $cached7za = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'electron-builder\Cache') -Recurse -Filter 7za.exe -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cached7za) { $sevenZipPath = $cached7za.FullName }
    }
    if (-not $sevenZipPath) {
        Write-Warning "7-Zip not found; cannot inspect $($setup.Name). Install 7-Zip or run: 7z l `"$($setup.FullName)`""
    }
    else {
        $previousEap = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $listing = (& $sevenZipPath l $setup.FullName 2>&1 | Out-String)
        }
        finally {
            $ErrorActionPreference = $previousEap
        }
        $normalized = $listing.Replace('/', '\')
        $expected = @(
            'agent\agent.cjs',
            'agent\codex-approvals\AIOmne.Codex.exe',
            'agent\codex-approvals\bridge.cjs',
            'agent\agent-config.json',
            'agent\install-agent.ps1',
            'agent\start-agent.ps1',
            'agent\agent-lifecycle.ps1',
            'agent\uninstall-agent.ps1',
            'agent\README.txt',
            'agent\node.exe',
            'agent\node_modules\systeminformation\lib\index.js',
            'agent\node_modules\@homebridge\node-pty-prebuilt-multiarch\package.json',
            'agent\node_modules\@homebridge\node-pty-prebuilt-multiarch\prebuilds\win32-x64\conpty.node'
        )
        $missing = @()
        foreach ($entry in $expected) {
            if ($normalized.IndexOf($entry, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { $missing += $entry }
        }
        if ($missing.Count -gt 0) {
            & $sevenZipPath l $setup.FullName
            Fail "NSIS payload is missing agent files: $($missing -join ', ')"
        }
        $payloadCheckPassed = $true
        Write-Info "7-Zip ($sevenZipPath): $($expected.Count)/$($expected.Count) expected agent files found inside $($setup.Name)"
        foreach ($entry in $expected) { Write-Info "  + $entry" }
    }
}

# --------------------------------------------------------------- summary

Write-Step 'Done'
Write-Host '  Sizes / hashes / signatures (report above):'
foreach ($report in $artifactReports) {
    Write-Host ("    {0,-20} {1,8} MiB  sha256 {2}  {3}" -f $report.Label, (Get-MiB $report.Bytes), $report.Sha256, $report.Status)
}
Write-Host ''
Write-Host '  Agent runtime: the Tauri installers bundle node.exe (portable Node.js v22.18.0);'
Write-Host '  install-agent.ps1 prefers <install>\agent\node.exe, then a system Node.js 20+, so the'
Write-Host '  target machine needs no Node.js installation.'
Write-Host ''
Write-Host '  Task registration:'
Write-Host '    NSIS: post-install hook (src-tauri\nsis\hooks.nsh) runs install-agent.ps1;'
Write-Host '          pre-uninstall hook runs uninstall-agent.ps1 (best effort).'
Write-Host '    MSI:  deferred WixQuietExec custom actions (src-tauri\wix\aiomne.wxs):'
Write-Host '          AIOmneRegisterAgent after InstallFiles, AIOmneUnregisterAgent before'
Write-Host '          RemoveFiles; both ignore the exit code, so a failed registration never'
Write-Host '          fails the installer.'
Write-Host ''
Write-Host '  Install-time agent config override (NSIS setup; per-user, no admin):'
Write-Host '    1. AIOmne_<version>_x64-setup.exe --config=<path to agent-config.json>'
Write-Host '    2. set AIOMNE_AGENT_CONFIG=<path> before running the setup'
Write-Host '    3. drop agent-config.json next to the setup .exe'
Write-Host '    4. otherwise the bundled default is used'
Write-Host '       (<install>\agent\agent-config.json: ws://127.0.0.1:8787, room main, mode plan, empty token)'
Write-Host '    MSI: uses the bundled default; edit <install>\agent\agent-config.json and re-run'
Write-Host '    install-agent.ps1 to change hub/token afterwards.'
Write-Host ''
if ($payloadCheckPassed) {
    Write-Host "  NSIS payload contains the agent files (incl. node.exe): verified." -ForegroundColor Green
}
if ($Sign) {
    Write-Host "  Signed with: $($script:SigningPfx) (self-signed dev certificate)" -ForegroundColor Green
    if ($script:SigningOffline) {
        Write-Host '  timestamp:   none (offline build; signtool retried without /tr)' -ForegroundColor Yellow
    }
    else {
        Write-Host "  timestamp:   $($script:TimestampUsed)" -ForegroundColor Green
    }
    Write-Host '  Get-AuthenticodeSignature reports UnknownError because the self-signed root is not'
    Write-Host '  trusted; import packaging\windows\dev-signing.cer into Cert:\CurrentUser\Root to make'
    Write-Host '  it Valid on this machine. Use a CA-issued certificate for real releases.'
}
Write-Host "  Build log: $BuildLog"
Write-Host '  The installers were NOT executed here (that would register AIOmne-Agent on this machine).'
Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
