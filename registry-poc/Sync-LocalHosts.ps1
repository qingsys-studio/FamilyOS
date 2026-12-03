# OPTIONAL: for the Windows machine only. Administrator PowerShell required for Apply.
[CmdletBinding()]
param(
    [ValidateSet('Plan','Apply')][string]$Mode = 'Plan',
    [string]$RegistryPath = (Join-Path $PSScriptRoot 'apps.json'),
    [string]$BackupDir = 'E:\01_Work\01_PersonalProjects\015-FamilyOS\gateway-poc'
)
$ErrorActionPreference = 'Stop'
$r = Get-Content -LiteralPath $RegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($r.domainSuffix -ne 'familyos.test') { throw '非法域名后缀' }
$hostsFile = Join-Path $env:WINDIR 'System32\drivers\etc\hosts'
$content = [IO.File]::ReadAllText($hostsFile)
$missing = @()
foreach ($app in @($r.apps | Where-Object { $_.enabled -eq $true })) {
    if ([string]$app.id -cnotmatch '^[a-z][a-z0-9-]{0,30}$') { throw '非法应用 ID' }
    $domain = "$($app.id).familyos.test"
    $lines = @($content -split '\r?\n' | Where-Object { $_ -match ('(?i)(^|\s)' + [regex]::Escape($domain) + '(\s|$)') -and $_ -notmatch '^\s*#' })
    if ($lines.Count -gt 0) {
        if (@($lines | Where-Object { $_ -notmatch ('^\s*127\.0\.0\.1\s+' + [regex]::Escape($domain) + '\s*$') }).Count -gt 0) {
            throw "已有不同解析，避免覆盖：$domain"
        }
        Write-Host "KEEP $domain"; continue
    }
    Write-Host "ADD 127.0.0.1 $domain"
    $missing += "127.0.0.1 $domain"
}
if ($Mode -eq 'Plan') { Write-Host 'PLAN OK：未修改系统 hosts。'; exit 0 }
$isAdmin = ([Security.Principal.WindowsPrincipal]([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Apply 需要管理员 PowerShell' }
if ($missing.Count -eq 0) { Write-Host 'NO CHANGE'; exit 0 }
$backup = Join-Path $BackupDir ('hosts-before-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.bak')
Copy-Item -LiteralPath $hostsFile -Destination $backup
$info = Get-Item $hostsFile
$readOnly = $info.IsReadOnly
try {
    if ($readOnly) { $info.IsReadOnly = $false }
    $prefix = if ($content -match '\r?\n$') { '' } else { "`r`n" }
    [IO.File]::AppendAllText($hostsFile, $prefix + ($missing -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding($false)))
} finally { if ($readOnly) { (Get-Item $hostsFile).IsReadOnly = $true } }
ipconfig /flushdns | Out-Null
Write-Host "HOSTS OK (backup: $backup)" -ForegroundColor Green
