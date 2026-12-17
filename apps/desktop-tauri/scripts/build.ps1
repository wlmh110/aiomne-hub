# Build the Tauri desktop shell (MSVC toolchain required).
#
#   powershell -File apps\desktop-tauri\scripts\build.ps1            # debug window (tauri dev)
#   powershell -File apps\desktop-tauri\scripts\build.ps1 -Release   # MSI + NSIS installers
#
# Requires: Rust stable-x86_64-pc-windows-msvc + Visual Studio Build Tools
# ("Desktop development with C++"). The electron shell stays the default client;
# this build is an alternative ~8 MB binary using the system WebView2.
param(
    [switch]$Release,
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path))
$app = Join-Path $root 'apps\desktop-tauri'
$srcTauri = Join-Path $app 'src-tauri'

function Fail($msg) { Write-Host "[tauri] $msg" -ForegroundColor Red; exit 1 }

# 1. toolchain presence
$cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
if (-not (Test-Path $cargo)) { Fail 'Rust not installed (https://rustup.rs).' }
$linker = Get-ChildItem 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\*\bin\Hostx64\x64\link.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $linker) { Fail 'MSVC Build Tools not found. Install "Visual Studio Build Tools" with the Desktop development with C++ workload.' }

$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
rustup default stable-x86_64-pc-windows-msvc | Out-Null
Write-Host "[tauri] toolchain: $(& $cargo --version)"

# 2. renderer must be present (copied from the Electron shell; bridge is Tauri-specific)
$renderer = Join-Path $app 'renderer'
if (-not (Test-Path (Join-Path $renderer 'tauri-bridge.js'))) {
    Fail "renderer missing at $renderer (copy apps/desktop/src/renderer there and keep tauri-bridge.js)."
}

# 3. build
Push-Location $app
try {
    if ($Clean) { Remove-Item (Join-Path $srcTauri 'target') -Recurse -Force -ErrorAction SilentlyContinue }
    $tauri = Join-Path $root 'node_modules\.bin\tauri.cmd'
    if (-not (Test-Path $tauri)) { Fail 'tauri CLI missing: run `npm install` at the repo root.' }
    if ($Release) {
        & $tauri build
        Write-Host ''
        Write-Host '[tauri] artifacts:'
        Get-ChildItem (Join-Path $srcTauri 'target\release\bundle') -Recurse -Include *.msi,*.exe -ErrorAction SilentlyContinue |
            ForEach-Object { '{0,12:N0}  {1}' -f $_.Length, $_.FullName }
    } else {
        & $tauri dev
    }
} finally {
    Pop-Location
}
