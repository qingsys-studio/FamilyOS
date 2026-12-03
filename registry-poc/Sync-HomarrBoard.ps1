#Requires -Version 5.1
# Family OS H4-2 v0.2.1 - Conservative Homarr app and board onboarding.
# Supports PLAN and APPLY; never deletes remote apps, board items, or changes existing pinned apps.
# Source: Homarr v2.12.0 API: GET/POST /api/apps, GET /api/boards,
# GET /api/trpc/board.getBoardByName, POST /api/boards/items.
[CmdletBinding()]
param(
    [ValidateSet('Plan', 'Apply')][string]$Mode = 'Plan',
    [string]$RegistryPath = '',
    [string]$HomarrBase = 'http://127.0.0.1:7575',
    [string]$BoardId = 'ptl7ii00tz96e02ob0nf5zxd',
    [string]$BoardName = 'familyos',
    [switch]$AllowCreate
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($RegistryPath)) {
    $RegistryPath = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'apps.json'
}
$RegistryPath = [IO.Path]::GetFullPath($RegistryPath)
if (-not (Test-Path -LiteralPath $RegistryPath -PathType Leaf)) { throw "Registry missing: $RegistryPath" }
if ($HomarrBase -cne 'http://127.0.0.1:7575' -or $BoardName -cne 'familyos' -or
    $BoardId -cne 'ptl7ii00tz96e02ob0nf5zxd') {
    throw 'Unexpected Homarr target. No changes made.'
}
$registry = Get-Content -LiteralPath $RegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ([int]$registry.schemaVersion -ne 1 -or $registry.domainSuffix -cne 'familyos.test' -or
    [int]$registry.gatewayPort -ne 7580) {
    throw 'Unexpected registry schema or gateway settings. No changes made.'
}
$active = @($registry.apps | Where-Object { $_.enabled -eq $true })
if ($active.Count -lt 3) { throw 'Expected at least three active apps; refusing to continue.' }
$byRegistryId = @{}
$byPinnedId = @{}
foreach ($app in $active) {
    $id = [string]$app.id
    if ($id -cnotmatch '^[a-z][a-z0-9-]{0,30}$' -or $byRegistryId.ContainsKey($id)) {
        throw "Invalid or duplicate registry ID: $id"
    }
    $byRegistryId[$id] = $true
    $port = [int]$app.upstreamPort
    if ($port -lt 1 -or $port -gt 65535) { throw "Invalid upstream port: $id" }
    $pinned = [string]$app.homarrAppId
    if (-not [string]::IsNullOrWhiteSpace($pinned)) {
        if ($byPinnedId.ContainsKey($pinned)) { throw "Duplicate pinned Homarr ID: $pinned" }
        $byPinnedId[$pinned] = $true
    }
}
foreach ($pair in @(
    @{ id='ledger'; port=8091; homarr='oiifaz7ejm26fviw6qsrnta2' },
    @{ id='bank'; port=8090; homarr='c79gst8kg5876ghr458nd388' },
    @{ id='history'; port=5180; homarr='rgzc069a4en8vr20j8m0vots' }
)) {
    $found = @($active | Where-Object { [string]$_.id -ceq $pair.id })
    if ($found.Count -ne 1 -or [int]$found[0].upstreamPort -ne $pair.port -or
        [string]$found[0].homarrAppId -cne $pair.homarr) {
        throw "Protected existing app binding changed: $($pair.id). No changes made."
    }
}
function Read-Json {
    param([string]$Url, [hashtable]$Headers)
    $response = Invoke-WebRequest -Uri $Url -Method Get -Headers $Headers -TimeoutSec 20 -UseBasicParsing
    $body = [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray())
    return (ConvertFrom-Json -InputObject $body)
}
function Post-Json {
    param([string]$Url, [hashtable]$Headers, [object]$Payload)
    $serialized = ConvertTo-Json -InputObject $Payload -Depth 15 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($serialized)
    $response = Invoke-WebRequest -Uri $Url -Method Post -Headers $Headers -Body $bytes -TimeoutSec 25 -UseBasicParsing
    $responseText = [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray())
    if ([string]::IsNullOrWhiteSpace($responseText)) { return $null }
    return (ConvertFrom-Json -InputObject $responseText)
}
function Add-Flat {
    param([object]$Value, [System.Collections.ArrayList]$To)
    if ($null -eq $Value) { return }
    if ($Value -is [array]) {
        foreach ($part in $Value) { Add-Flat -Value $part -To $To }
        return
    }
    [void]$To.Add($Value)
}
function Get-Apps {
    param([hashtable]$Headers)
    $raw = Read-Json -Url "$HomarrBase/api/apps" -Headers $Headers
    $items = New-Object System.Collections.ArrayList
    Add-Flat -Value $raw -To $items
    if ($items.Count -lt 3) { throw 'Unexpected Homarr app count; refusing to continue.' }
    foreach ($item in $items) {
        if (-not ($item.PSObject.Properties.Name -contains 'id') -or
            -not ($item.PSObject.Properties.Name -contains 'href')) {
            throw 'Unexpected Homarr apps response shape. No changes made.'
        }
    }
    return ,$items
}
function Get-Board {
    param([hashtable]$Headers)
    $inputJson = '{"json":{"name":"familyos"}}'
    $encoded = [Uri]::EscapeDataString($inputJson)
    $raw = Read-Json -Url "$HomarrBase/api/trpc/board.getBoardByName?input=$encoded" -Headers $Headers
    if ($null -ne $raw.error) { throw 'Homarr board tRPC returned an error. No changes made.' }
    if ($null -eq $raw.result -or $null -eq $raw.result.data) {
        throw 'Unknown board response format. No changes made.'
    }
    $data = $raw.result.data
    $board = if ($data.PSObject.Properties.Name -contains 'json') { $data.json } else { $data }
    if ([string]$board.id -cne $BoardId -or [string]$board.name -cne $BoardName -or
        -not ($board.PSObject.Properties.Name -contains 'items')) {
        throw 'Board identity or item structure mismatch. No changes made.'
    }
    return $board
}
# PowerShell 5.1: do not rely on pipeline/array enumeration inside a helper
# for the safety-critical duplicate-card check. Count explicit board item IDs.
function Get-CardCount {
    param([object]$Board, [string]$TargetAppId)
    $count = 0
    foreach ($item in $Board.items) {
        if ($null -eq $item -or [string]$item.kind -cne 'app') { continue }
        if ($null -eq $item.options) { continue }
        $linked = [string]$item.options.appId
        if ($linked -ceq $TargetAppId) { $count++ }
    }
    return $count
}
function Show-BoardBindings {
    param([object]$Board)
    $links = New-Object System.Collections.ArrayList
    foreach ($item in $Board.items) {
        if ($null -eq $item -or [string]$item.kind -cne 'app') { continue }
        $linked = [string]$item.options.appId
        if ([string]::IsNullOrWhiteSpace($linked)) { continue }
        [void]$links.Add("$linked ($([string]$item.id))")
    }
    Write-Host "BOARD APP LINKS: $($links.Count)"
    foreach ($link in $links) { Write-Host "  $link" }
}
function Save-RegistryId {
    param([string]$AppId, [string]$RemoteId)
    # Update the in-memory registry, save a timestamped copy and then persist to disk.
    $target = @($registry.apps | Where-Object { [string]$_.id -ceq $AppId })
    if ($target.Count -ne 1) { throw "Registry app missing: $AppId" }
    $previous = [string]$target[0].homarrAppId
    if (-not [string]::IsNullOrWhiteSpace($previous) -and $previous -cne $RemoteId) {
        throw "Conflicting pinned Homarr ID for $AppId"
    }
    if ($previous -ceq $RemoteId) { return }
    $dir = Split-Path -Parent $RegistryPath
    $backup = Join-Path $dir ('apps.before-board-sync-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.json')
    Copy-Item -LiteralPath $RegistryPath -Destination $backup -ErrorAction Stop
    $target[0] | Add-Member -MemberType NoteProperty -Name homarrAppId -Value $RemoteId -Force
    $newJson = ConvertTo-Json -InputObject $registry -Depth 30
    $tmp = Join-Path $dir ('apps.pending-' + [guid]::NewGuid().ToString('N') + '.json')
    try {
        [IO.File]::WriteAllText($tmp, ($newJson + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
        $recheck = Get-Content -LiteralPath $tmp -Raw -Encoding UTF8 | ConvertFrom-Json
        if (@($recheck.apps | Where-Object { $_.id -ceq $AppId -and $_.homarrAppId -ceq $RemoteId }).Count -ne 1) {
            throw 'Registry temporary-file verification failed.'
        }
        Move-Item -LiteralPath $tmp -Destination $RegistryPath -Force
    }
    finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    }
    Write-Host "BIND $AppId => $RemoteId (backup: $backup)"
}
Write-Host 'Enter a LOCAL Homarr read/write API Key (never paste it into chat).'
$secret = Read-Host -AsSecureString 'Homarr API Key'
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
if ([string]::IsNullOrWhiteSpace($token)) { throw 'Empty API Key.' }
$headers = @{ ApiKey = $token; 'Content-Type' = 'application/json' }
try {
    $appsList = Get-Apps -Headers $headers
    $boardList = Read-Json -Url "$HomarrBase/api/boards" -Headers $headers
    $matchingBoards = @($boardList | Where-Object { [string]$_.id -ceq $BoardId -and [string]$_.name -ceq $BoardName })
    if ($matchingBoards.Count -ne 1) { throw 'Expected board not found. No changes made.' }
    $board = Get-Board -Headers $headers
    Write-Host "HOMARR: $($appsList.Count) apps; board=$($board.name); existing items=$(@($board.items).Count)"
    Show-BoardBindings -Board $board
    $actions = New-Object System.Collections.ArrayList
    foreach ($app in $active) {
        $id = [string]$app.id
        $target = "http://$id.familyos.test:7580/"
        $pinned = [string]$app.homarrAppId
        $matches = @($appsList | Where-Object { [string]$_.href -ceq $target })
        if ($matches.Count -gt 1) { throw "Duplicate Homarr app URL: $target" }
        $existing = $null
        $kind = 'CREATE'
        if (-not [string]::IsNullOrWhiteSpace($pinned)) {
            $known = @($appsList | Where-Object { [string]$_.id -ceq $pinned })
            if ($known.Count -ne 1 -or [string]$known[0].href -cne $target) {
                throw "Pinned app ID or href mismatch: $id. No changes made."
            }
            $existing = $known[0]
            $kind = 'KEEP'
        }
        elseif ($matches.Count -eq 1) {
            $existing = $matches[0]
            $kind = 'ADOPT'
        }
        else {
            $sameName = @($appsList | Where-Object { [string]$_.name -ceq [string]$app.name })
            if ($sameName.Count -gt 0) { throw "App name already exists with another URL: $id" }
            if ([string]::IsNullOrWhiteSpace([string]$app.iconUrl)) {
                throw "New app requires nonempty iconUrl: $id"
            }
        }
        $cardCount = if ($null -ne $existing) { Get-CardCount -Board $board -TargetAppId ([string]$existing.id) } else { 0 }
        if ($cardCount -gt 1) { throw "Duplicate cards already exist: $id (count=$cardCount)" }
        if ($kind -eq 'KEEP' -and $cardCount -ne 1) {
            throw "Protected existing app card mismatch: $id (appId=$pinned; count=$cardCount). Stop to avoid changing old layout."
        }
        $cardAction = if ($cardCount -eq 1) { 'KEEP-CARD' } else { 'ADD-CARD' }
        Write-Host "$kind $id ; $cardAction ; href=$target"
        [void]$actions.Add([pscustomobject]@{ Id=$id; App=$app; Kind=$kind; Existing=$existing; Target=$target; CardAction=$cardAction })
    }
    if ($Mode -eq 'Plan') {
        Write-Host "PLAN OK: $($actions.Count) apps; no mutations." -ForegroundColor Green
        return
    }
    $pending = @($actions | Where-Object { $_.Kind -ne 'KEEP' -or $_.CardAction -ne 'KEEP-CARD' })
    if ($pending.Count -gt 0 -and -not $AllowCreate) {
        throw 'Apply blocked: new app/card work requires -AllowCreate. Nothing changed.'
    }
    foreach ($action in $actions) {
        $remoteId = [string]$action.Existing.id
        if ($action.Kind -eq 'CREATE') {
            $new = Post-Json -Url "$HomarrBase/api/apps" -Headers $headers -Payload @{
                name = [string]$action.App.name
                description = [string]$action.App.description
                iconUrl = [string]$action.App.iconUrl
                href = [string]$action.Target
                pingUrl = if ([string]::IsNullOrWhiteSpace([string]$action.App.pingUrl)) { $null } else { [string]$action.App.pingUrl }
            }
            $remoteId = if (-not [string]::IsNullOrWhiteSpace([string]$new.appId)) { [string]$new.appId } else { [string]$new.id }
            if ([string]::IsNullOrWhiteSpace($remoteId)) { throw "API did not return an app ID: $($action.Id)" }
            Write-Host "CREATED $($action.Id) => $remoteId"
        }
        if ($action.Kind -ne 'KEEP') {
            if ([string]::IsNullOrWhiteSpace($remoteId)) { throw "Cannot bind empty ID: $($action.Id)" }
            Save-RegistryId -AppId $action.Id -RemoteId $remoteId
        }
        if ($action.CardAction -eq 'ADD-CARD') {
            $freshBoard = Get-Board -Headers $headers
            $freshCardCount = Get-CardCount -Board $freshBoard -TargetAppId $remoteId
            if ($freshCardCount -gt 1) { throw "Found duplicate cards after refresh: $($action.Id)" }
            if ($freshCardCount -eq 0) {
                $added = Post-Json -Url "$HomarrBase/api/boards/items" -Headers $headers -Payload @{
                    boardId = $BoardId
                    kind = 'app'
                    options = @{ appId=$remoteId; openIn='newTab'; showTitle=$true }
                    size = @{ width=1; height=1 }
                    integrationIds = @()
                }
                if ([string]::IsNullOrWhiteSpace([string]$added.itemId)) { throw "No board item ID returned: $($action.Id)" }
                Write-Host "CARD ADDED $($action.Id) => $($added.itemId)"
            }
        }
    }
    $afterApps = Get-Apps -Headers $headers
    $afterBoard = Get-Board -Headers $headers
    foreach ($app in $active) {
        $freshMatch = @($afterApps | Where-Object { [string]$_.href -ceq "http://$($app.id).familyos.test:7580/" })
        if ($freshMatch.Count -ne 1) { throw "Verification: missing/duplicate app $($app.id)" }
        $freshCardCount = Get-CardCount -Board $afterBoard -TargetAppId ([string]$freshMatch[0].id)
        if ($freshCardCount -ne 1) { throw "Verification: missing/duplicate card $($app.id) (count=$freshCardCount)" }
    }
    Write-Host 'APPLY OK: app URLs and board cards are unique; no existing app was edited or removed.' -ForegroundColor Green
}
catch {
    Write-Warning 'H4-2 stopped. Writes may be partial if APPLY was used. Do not blindly retry; inspect state first.'
    throw
}
finally {
    $headers = $null
    $token = $null
    $secret = $null
}
