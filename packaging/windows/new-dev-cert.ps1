#Requires -Version 5.1
<#
.SYNOPSIS
  Create the self-signed Windows code-signing certificate used by the dev installer build.

.DESCRIPTION
  Creates a code-signing certificate "CN=AIOmne Dev" in the CURRENT USER store
  (Cert:\CurrentUser\My), exports it as a password-protected PFX plus its public .cer and
  writes the (randomly generated) PFX password to a local file. Everything is per-user, no
  admin rights required.

  Outputs (all git-ignored, never commit them):
    packaging\windows\dev-signing.pfx            PKCS#12 with the private key
    packaging\windows\dev-signing.password.txt   PFX password
    packaging\windows\dev-signing.cer            public certificate (for trusting it locally)

  This is a DEVELOPMENT certificate: signatures made with it are only "Valid" on machines
  that trust it. For production, replace it with a CA-issued code-signing certificate and
  set CSC_LINK / CSC_KEY_PASSWORD (or win.signtoolOptions.certificateFile) accordingly.

.PARAMETER Force
  Recreate the PFX even if it already exists (also creates a new certificate).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File packaging\windows\new-dev-cert.ps1

.EXAMPLE
  # Optional: make Get-AuthenticodeSignature report "Valid" on THIS machine only.
  Import-Certificate -FilePath packaging\windows\dev-signing.cer -CertStoreLocation Cert:\CurrentUser\Root
#>
[CmdletBinding()]
param(
    [string]$Subject = 'CN=AIOmne Dev',
    [string]$PfxPath = '',
    [string]$PasswordFile = '',
    [string]$CerPath = '',
    [string]$Password = '',
    [int]$ValidYears = 3,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) {
    Write-Host "[dev-cert] $Message"
}

if (-not $PfxPath) { $PfxPath = Join-Path $PSScriptRoot 'dev-signing.pfx' }
if (-not $PasswordFile) { $PasswordFile = Join-Path $PSScriptRoot 'dev-signing.password.txt' }
if (-not $CerPath) { $CerPath = Join-Path $PSScriptRoot 'dev-signing.cer' }

if ((Test-Path -LiteralPath $PfxPath) -and -not $Force) {
    Write-Step "PFX already exists, reusing it: $PfxPath"
    Write-Step 'pass -Force to recreate it (new certificate + new password)'
    Write-Step "pfx:      $PfxPath"
    Write-Step "password: $PasswordFile"
    return
}

if (-not $Password) {
    if (Test-Path -LiteralPath $PasswordFile) {
        $Password = (Get-Content -LiteralPath $PasswordFile -Raw).Trim()
    }
}
if (-not $Password) {
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $Password = [Convert]::ToBase64String($bytes).Replace('/', '_').Replace('+', '-').TrimEnd('=')
}

$notAfter = (Get-Date).AddYears($ValidYears)
Write-Step "creating code-signing certificate '$Subject' in Cert:\CurrentUser\My (valid until $($notAfter.ToString('yyyy-MM-dd')))"

$cert = New-SelfSignedCertificate `
    -Type CodeSigningCert `
    -Subject $Subject `
    -CertStoreLocation 'Cert:\CurrentUser\My' `
    -KeyExportPolicy Exportable `
    -KeyAlgorithm RSA `
    -KeyLength 2048 `
    -HashAlgorithm SHA256 `
    -NotAfter $notAfter

$securePassword = ConvertTo-SecureString -String $Password -Force -AsPlainText

$pfxDir = Split-Path $PfxPath -Parent
if ($pfxDir) { New-Item -ItemType Directory -Force -Path $pfxDir | Out-Null }
Export-PfxCertificate -Cert $cert -FilePath $PfxPath -Password $securePassword | Out-Null
Export-Certificate -Cert $cert -FilePath $CerPath | Out-Null

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($PasswordFile, $Password + "`r`n", $utf8NoBom)

Write-Step 'done.'
Write-Step "cert:         $($cert.Subject)"
Write-Step "thumbprint:   $($cert.Thumbprint)"
Write-Step "pfx:          $PfxPath"
Write-Step "password:     $PasswordFile  (git-ignored)"
Write-Step "public cert:  $CerPath  (git-ignored)"
Write-Step ''
Write-Step 'To make signatures made with this dev cert show as "Valid" on this machine (CurrentUser only):'
Write-Step "  Import-Certificate -FilePath '$CerPath' -CertStoreLocation Cert:\CurrentUser\Root"
Write-Step 'For a real release, replace this with a CA-issued certificate and set CSC_LINK / CSC_KEY_PASSWORD.'
