#Requires -Version 5.1
# Family OS: one-time binding of verified existing Homarr application IDs.
# Updates only apps.json, does not make any Homarr/Docker HTTP calls.
[CmdletBinding()]
param([string]$RegistryPath = '')
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($RegistryPath)) {
    $RegistryPath = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'apps.json'
}
if (-not (Test-Path -LiteralPath $RegistryPath -PathType Leaf)) {
    throw "Registry file missing: $RegistryPath"
}
$registry = Get-Content -LiteralPath $RegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ([int]$registry.schemaVersion -ne 1 -or $registry.domainSuffix -cne 'familyos.test' -or [int]$registry.gatewayPort -ne 7580) {
    throw 'Unexpected Family OS registry settings. No write performed.'
}
$known = @(
    [pscustomobject]@{ id = 'ledger'; port = 8091; homarrId = 'oiifaz7ejm26fviw6qsrnta2' },
    [pscustomobject]@{ id = 'bank'; port = 8090; homarrId = 'c79gst8kg5876ghr458nd388' },
    [pscustomobject]@{ id = 'history'; port = 5180; homarrId = 'rgzc069a4en8vr20j8m0vots' }
)
$apps = @($registry.apps)
if ($apps.Count -ne 3) { throw 'Expected exactly three app entries; do not overwrite an expanded registry.' }
foreach ($map in $known) {
    $matches = @($apps | Where-Object { [string]$_.id -ceq $map.id })
    if ($matches.Count -ne 1) { throw "Missing or duplicate registry app: $($map.id)" }
    $a = $matches[0]
    if ([int]$a.upstreamPort -ne $map.port) { throw "Unexpected upstream port: $($map.id)" }
    $previous = [string]$a.homarrAppId
    if (-not [string]::IsNullOrWhiteSpace($previous) -and $previous -cne $map.homarrId) {
        throw "Conflicting Homarr app ID: $($map.id). No write performed."
    }
}
$needsChanges = $false
foreach ($map in $known) {
    $app = @($apps | Where-Object { [string]$_.id -ceq $map.id })[0]
    if ([string]$app.homarrAppId -cne $map.homarrId) {
        $app | Add-Member -MemberType NoteProperty -Name homarrAppId -Value $map.homarrId -Force
        $needsChanges = $true
    }
    Write-Host "BOUND $($map.id) -> $($map.homarrId)"
}
if (-not $needsChanges) { Write-Host 'Already bound; no file changes.'; exit 0 }
$dir = Split-Path -Parent $RegistryPath
$backup = Join-Path $dir ('apps.before-homarr-binding-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.json')
Copy-Item -LiteralPath $RegistryPath -Destination $backup -ErrorAction Stop
$json = $registry | ConvertTo-Json -Depth 20
[IO.File]::WriteAllText($RegistryPath, ($json + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
# Verify the newly written JSON has the expected records.
$verify = Get-Content -LiteralPath $RegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($map in $known) {
    $found = @($verify.apps | Where-Object { $_.id -ceq $map.id -and $_.homarrAppId -ceq $map.homarrId })
    if ($found.Count -ne 1) { throw 'Registry verification failed; restore the backup file shown below.' }
}
Write-Host "REGISTRY BIND OK; backup=$backup" -ForegroundColor Green
