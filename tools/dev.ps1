# Local Hub + device agent. Usage: powershell -File tools/dev.ps1 up|down|status
# Set AIOMNE_PORT or AIOMNE_TOKEN to override the development defaults.
# A generated token stays in the user's local app data, outside the checkout.
# AIOMNE_STATIC optionally points to a separately built site, relative to the repo.
param([ValidateSet('up', 'down', 'status')][string]$Action = 'status')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = if ($env:AIOMNE_PORT) { [int]$env:AIOMNE_PORT } else { 8787 }
if ($port -lt 1 -or $port -gt 65535 -or $port -eq 8791) { throw 'Invalid Hub port. Port 8791 is reserved for the agent.' }

# Launch Node directly. An exact command suffix identifies this checkout and
# port, so stopping it cannot target another listener or an installed agent.
$commands = [ordered]@{
    hub   = "--title=aiomne-dev-hub --import tsx `"$root\packages\server\src\index.ts`" --host 127.0.0.1 --port $port --room main"
    agent = "--title=aiomne-dev-agent --import tsx `"$root\packages\agent\src\index.ts`" --hub ws://127.0.0.1:$port --room main --mode plan"
}

function Get-AiomneDevProcess([string]$Role) {
    $suffix = ' ' + $commands[$Role]
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.EndsWith($suffix, [StringComparison]::OrdinalIgnoreCase) }
}

function Get-AiomneDevToken {
    $dir = Join-Path $env:LOCALAPPDATA "AIOmne\dev\$port"
    $file = Join-Path $dir 'token.txt'
    if (-not [IO.File]::Exists($file)) {
        [void][IO.Directory]::CreateDirectory($dir)
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
        $hex = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
        $encoded = [Text.Encoding]::ASCII.GetBytes($hex)
        $stream = [IO.File]::Open($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $stream.Write($encoded, 0, $encoded.Length) } finally { $stream.Dispose() }
    }
    $value = [IO.File]::ReadAllText($file).Trim()
    if (-not $value) { throw "Empty development token file: $file. Set AIOMNE_TOKEN or restore the file." }
    Write-Host "Private Hub token file: $file. Use Device pairing in the desktop app for Web UI access."
    return $value
}

if ($Action -eq 'down') {
    foreach ($role in 'agent', 'hub') {
        foreach ($process in (Get-AiomneDevProcess $role)) {
            Stop-Process -Id $process.ProcessId
            Write-Host "Stopped $role (PID $($process.ProcessId))"
        }
    }
    return
}

if ($Action -eq 'up') {
    $originalToken = $env:AIOMNE_TOKEN
    try {
        if (-not $originalToken) { $env:AIOMNE_TOKEN = Get-AiomneDevToken }
        foreach ($role in $commands.Keys) {
            if (Get-AiomneDevProcess $role) { continue }
            $listen = if ($role -eq 'hub') { $port } else { 8791 }
            if (Get-NetTCPConnection -LocalPort $listen -State Listen -ErrorAction SilentlyContinue) {
                if ($role -eq 'hub') { throw "Port $port is already in use. Set AIOMNE_PORT to a free port." }
                Write-Warning 'An existing service is using port 8791. Skipping the device agent.'
                continue
            }
            # Only the agent should inherit the end-to-end encryption secret.
            $privateEnv = @{}
            try {
                if ($role -eq 'hub') {
                    foreach ($key in 'AIOMNE_E2E', 'AIDESKHIV_E2E', 'FLEETKIT_E2E') {
                        $privateEnv[$key] = [Environment]::GetEnvironmentVariable($key)
                        [Environment]::SetEnvironmentVariable($key, $null)
                    }
                }
                Start-Process -FilePath 'node.exe' -ArgumentList $commands[$role] -WorkingDirectory $root -WindowStyle Hidden
            } finally {
                foreach ($key in $privateEnv.Keys) { [Environment]::SetEnvironmentVariable($key, $privateEnv[$key]) }
            }
        }
    } finally {
        $env:AIOMNE_TOKEN = $originalToken
    }
}

foreach ($role in $commands.Keys) {
    $process = Get-AiomneDevProcess $role
    if ($process) { Write-Host "$role running (PID $($process.ProcessId))" }
    else { Write-Host "$role stopped" }
}
