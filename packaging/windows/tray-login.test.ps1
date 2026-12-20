#Requires -Version 5.1
# Run with powershell -NoProfile -File packaging/windows/tray-login.test.ps1
# Load only the tray functions. Never invoke the installer, touch the registry
# or depend on a particular AIOmne installation on the test machine.
$ErrorActionPreference = 'Stop'
function Assert-Login([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$appKey = 'HKCU:\Software\AIOmne'
$root = 'C:\Program Files\AIOmne'
$tauri = Join-Path $root 'aiomne-desktop.exe'
$desktop = Join-Path $root 'AIOmne.exe'
$registry = @{}
$files = @()

function Write-Step([string]$Message) {}
function New-TrayKey { throw 'Unexpected key creation' }
function Test-TrayPath($LiteralPath, $PathType) {
    return $LiteralPath -in $files -or $LiteralPath -in @($runKey, $appKey)
}
function Get-TrayValue($LiteralPath, $Name, $ErrorAction) {
    return @{ $Name = $registry["$LiteralPath\$Name"] }
}
function New-TrayValue($LiteralPath, $Name, $PropertyType, $Value, [switch]$Force) {
    $registry["$LiteralPath\$Name"] = $Value
}
function Remove-TrayValue($LiteralPath, $Name, $ErrorAction) {
    $registry.Remove("$LiteralPath\$Name")
}

foreach ($file in @('install', 'uninstall')) {
    $path = Join-Path $PSScriptRoot "agent\$file-agent.ps1"
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errors)
    Assert-Login ($errors.Count -eq 0) "Parse failure in $path"
    $fn = $ast.Find({ param($n)
        $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -in @('Register-AIOmneTray', 'Unregister-AIOmneTray')
    }, $true)
    $code = $fn.Extent.Text.Replace('Test-Path', 'Test-TrayPath').Replace('Get-ItemProperty', 'Get-TrayValue')
    $code = $code.Replace('New-ItemProperty', 'New-TrayValue').Replace('Remove-ItemProperty', 'Remove-TrayValue')
    $code = $code.Replace('New-Item -Path', 'New-TrayKey -Path')
    . ([scriptblock]::Create($code))
}

$run = "$runKey\AIOmne"
$marker = "$appKey\TrayLoginPath"
Register-AIOmneTray $root
Assert-Login ($registry.Count -eq 0) 'Headless install must not add a login item'
$files = @($tauri)
Register-AIOmneTray $root -DryRun
Assert-Login ($registry.Count -eq 0) 'Dry run changed registry'
Register-AIOmneTray $root
Assert-Login ($registry[$run] -eq ('"{0}" --tray' -f $tauri)) 'Tauri command must be quoted'
Assert-Login ($registry[$marker] -eq $tauri) 'Missing tray registration marker'
$registry.Remove($run)
Register-AIOmneTray $root
Assert-Login (-not $registry.ContainsKey($run)) 'Upgrade re-enabled disabled login'
$registry[$run] = '"C:\Other\AIOmne.exe" --tray'
Register-AIOmneTray $root
Unregister-AIOmneTray $root
Assert-Login ($registry[$run] -eq '"C:\Other\AIOmne.exe" --tray') 'Touched another installation'
$registry.Clear()
$files = @($tauri, $desktop, (Join-Path $root 'resources\app.asar'))
$registry[$run] = '"{0}"' -f $desktop
Register-AIOmneTray $root
Assert-Login ($registry[$run] -eq ('"{0}" --tray' -f $desktop)) 'Electron upgrade did not select tray mode'
$files = @()
Unregister-AIOmneTray $root
Assert-Login ($registry.Count -eq 0) 'Removed app left a stale tray entry'
Write-Output 'Tray login checks passed.'
