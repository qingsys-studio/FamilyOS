#Requires -Version 5.1
# Family OS Homarr synchronization v0.1.3: pinned-ID-only; no CREATE/DELETE/BOARD writes.
# Plan: read-only. Apply: updates ONLY href of explicitly bound existing Homarr apps.
[CmdletBinding()]
param(
    [ValidateSet('Plan','Apply')][string]$Mode = 'Plan',
    [string]$RegistryPath = '',
    [string]$HomarrBase = 'http://127.0.0.1:7575'
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($RegistryPath)) {
    $RegistryPath = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'apps.json'
}
$registry = Get-Content -LiteralPath $RegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ([int]$registry.schemaVersion -ne 1 -or $registry.domainSuffix -cne 'familyos.test' -or [int]$registry.gatewayPort -ne 7580) {
    throw 'Unexpected registry schema, domain or gateway port.'
}
if ($HomarrBase -cne 'http://127.0.0.1:7575') {
    throw 'This safe sync version only permits the locally verified Homarr instance.'
}
function Add-AppRecord {
    param([object]$Node, [System.Collections.ArrayList]$Destination)
    if ($null -eq $Node) { return }
    if ($Node -is [array]) {
        foreach ($child in $Node) { Add-AppRecord -Node $child -Destination $Destination }
        return
    }
    if (-not ($Node.PSObject.Properties.Name -contains 'id') -or
        -not ($Node.PSObject.Properties.Name -contains 'href')) {
        throw 'Unexpected Homarr apps API response shape. No changes made.'
    }
    [void]$Destination.Add($Node)
}
Write-Host 'Enter your Homarr API Key locally. Never share it in logs or chat.'
$secret = Read-Host -AsSecureString 'Homarr API Key'
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
if ([string]::IsNullOrWhiteSpace($token)) { throw 'API Key is empty' }
$headers = @{ ApiKey = $token; 'Content-Type' = 'application/json' }
try {
    # Read raw UTF-8 JSON bytes; Windows PowerShell 5.1 may misdecode JSON without charset.
    $response = Invoke-WebRequest -Uri "$HomarrBase/api/apps" -Method Get -Headers $headers -TimeoutSec 15 -UseBasicParsing
    $jsonText = [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray())
    $raw = ConvertFrom-Json -InputObject $jsonText
    $existing = New-Object System.Collections.ArrayList
    Add-AppRecord -Node $raw -Destination $existing
    Write-Host "HOMARR RECORDS: $($existing.Count)"
    if ($existing.Count -eq 0) { throw 'Homarr returned an empty list; refusing to continue.' }
    $appIds = @{}
    foreach ($item in $existing) {
        $key = [string]$item.id
        if ([string]::IsNullOrWhiteSpace($key) -or $appIds.ContainsKey($key)) {
            throw 'Homarr app IDs are empty or duplicated. No changes made.'
        }
        $appIds[$key] = $item
    }
    $plan = New-Object System.Collections.ArrayList
    $registryIds = @{}
    foreach ($app in @($registry.apps | Where-Object { $_.enabled -eq $true })) {
        $id = [string]$app.id
        if ($id -cnotmatch '^[a-z][a-z0-9-]{0,30}$') { throw "Invalid registry app ID: $id" }
        if ($registryIds.ContainsKey($id)) { throw "Duplicate registry app ID: $id" }
        $registryIds[$id] = $true
        $p = [int]$app.upstreamPort
        if ($p -lt 1 -or $p -gt 65535) { throw "Invalid upstream port: $id" }
        $pinned = [string]$app.homarrAppId
        if ([string]::IsNullOrWhiteSpace($pinned)) {
            throw "UNBOUND $id : missing homarrAppId. No creation or update allowed."
        }
        if (-not $appIds.ContainsKey($pinned)) {
            throw "Missing pinned Homarr app for $id : $pinned. No changes made."
        }
        $current = $appIds[$pinned]
        $targetUrl = "http://$id.familyos.test:7580/"
        $legacyUrl = "http://127.0.0.1:$p/"
        $legacyLocalhost = "http://localhost:$p/"
        $old = [string]$current.href
        if ($old -cne $targetUrl -and $old -cne $legacyUrl -and $old -cne $legacyLocalhost) {
            throw "Unexpected URL for $id : $old. No changes made."
        }
        foreach ($other in $existing) {
            if ([string]$other.id -cne $pinned -and [string]$other.href -ceq $targetUrl) {
                throw "Target URL already used by another Homarr app: $id. No changes made."
            }
        }
        if ([string]::IsNullOrWhiteSpace([string]$current.name) -or
            [string]::IsNullOrWhiteSpace([string]$current.iconUrl)) {
            throw "Homarr required fields missing on $id. No changes made."
        }
        [void]$plan.Add([pscustomobject]@{
            RegistryId = $id
            HomarrId = $pinned
            Current = $current
            TargetHref = $targetUrl
            Change = ($old -cne $targetUrl)
        })
    }
    if ($plan.Count -eq 0) { throw 'No active apps in the registry. No changes made.' }
    foreach ($entry in $plan) {
        if ($entry.Change) {
            Write-Host "UPDATE $($entry.RegistryId) [$($entry.HomarrId)] : $($entry.Current.href) => $($entry.TargetHref)"
        } else {
            Write-Host "KEEP $($entry.RegistryId) [$($entry.HomarrId)] : $($entry.TargetHref)"
        }
    }
    if ($Mode -eq 'Plan') {
        Write-Host "PLAN OK: $($plan.Count) pinned apps, no changes made." -ForegroundColor Green
        return
    }
    $backupDir = Join-Path (Split-Path -Parent $RegistryPath) 'homarr-backups'
    if (-not (Test-Path -LiteralPath $backupDir)) {
        New-Item -ItemType Directory -Path $backupDir | Out-Null
    }
    $backupPath = Join-Path $backupDir ('before-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.json')
    # Save only affected app data, never the API key.
    $oldRecords = @($plan | ForEach-Object { $_.Current })
    $jsonBackup = ConvertTo-Json -InputObject $oldRecords -Depth 10
    [IO.File]::WriteAllText($backupPath, $jsonBackup, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "Backup saved: $backupPath"
    $changed = New-Object System.Collections.ArrayList
    try {
        foreach ($entry in $plan) {
            if (-not $entry.Change) { continue }
            $current = $entry.Current
            $body = @{
                name = [string]$current.name
                description = $current.description
                iconUrl = [string]$current.iconUrl
                href = [string]$entry.TargetHref
                pingUrl = $current.pingUrl
            } | ConvertTo-Json -Depth 5 -Compress
            $bytes = [Text.Encoding]::UTF8.GetBytes($body)
            Invoke-RestMethod -Uri "$HomarrBase/api/apps/$($entry.HomarrId)" -Method Patch -Headers $headers -Body $bytes -TimeoutSec 15 | Out-Null
            [void]$changed.Add($entry.RegistryId)
            Write-Host "PATCH OK: $($entry.RegistryId)"
        }
        $afterResponse = Invoke-WebRequest -Uri "$HomarrBase/api/apps" -Method Get -Headers $headers -TimeoutSec 15 -UseBasicParsing
        $afterText = [Text.Encoding]::UTF8.GetString($afterResponse.RawContentStream.ToArray())
        $afterRaw = ConvertFrom-Json -InputObject $afterText
        $after = New-Object System.Collections.ArrayList
        Add-AppRecord -Node $afterRaw -Destination $after
        foreach ($entry in $plan) {
            $matches = @($after | Where-Object { [string]$_.id -ceq $entry.HomarrId })
            if ($matches.Count -ne 1 -or [string]$matches[0].href -cne $entry.TargetHref) {
                throw "Post-apply verification failed: $($entry.RegistryId)"
            }
        }
        Write-Host "APPLY OK: $($plan.Count) existing Homarr app IDs verified; no create/delete/board changes." -ForegroundColor Green
    }
    catch {
        Write-Warning ('Homarr apply or verification failed. Changes may be partial. ' +
            'Do not blindly retry. Inspect current records. Backup: ' + $backupPath)
        throw
    }
}
finally {
    $headers = $null
    $token = $null
    $secret = $null
}
