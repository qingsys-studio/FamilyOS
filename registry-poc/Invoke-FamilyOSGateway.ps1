# Family OS Gateway Registry PoC - Windows PowerShell 5.1 compatible.
# -Plan writes a candidate config and validates it in a one-shot isolated nginx container.
# -Apply backs up and updates ONLY the existing Family OS gateway PoC config.
# -Rollback restores the most recent snapshot created by this script.
# No PROD compose/app/container lifecycle is touched.
[CmdletBinding()]
param(
    [ValidateSet('Plan','Apply','Rollback')]
    [string]$Mode = 'Plan',
    [string]$RegistryPath = (Join-Path $PSScriptRoot 'apps.json'),
    [string]$GatewayPath = 'E:\01_Work\01_PersonalProjects\015-FamilyOS\gateway-poc',
    [switch]$SkipSmoke
)
$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Require-DockerOK([string]$msg) {
    if ($LASTEXITCODE -ne 0) { throw "$msg (exit code: $LASTEXITCODE)" }
}
function Write-Config([string]$path, [string]$body) {
    [System.IO.File]::WriteAllText($path, $body, $Utf8NoBom)
}
function Test-Candidate([string]$candidate) {
    # This DOES NOT change the running gateway. No Docker socket is mounted.
    & docker run --rm --network familyos-gateway-poc_default `
        --mount "type=bind,source=$candidate,target=/etc/nginx/nginx.conf,readonly" `
        nginx:1.28-alpine nginx -t
    Require-DockerOK '候选 Nginx 配置校验失败'
}
function Test-Hosts([object[]]$enabled, [int]$port, [string]$suffix) {
    foreach ($app in $enabled) {
        $hostName = "$($app.id).$suffix"
        $url = "http://$($hostName):$port/"
        $code = & curl.exe --noproxy '*' --resolve "${hostName}:${port}:127.0.0.1" `
            --connect-timeout 5 --max-time 12 -sS -o NUL -w '%{http_code}' $url
        if ($LASTEXITCODE -ne 0 -or $code -notmatch '^[23][0-9]{2}$') {
            throw "Smoke FAIL: $hostName (HTTP $code)"
        }
        Write-Host "PASS $hostName => HTTP $code" -ForegroundColor Green
    }
}
function Make-Config([object[]]$enabled, [int]$port, [string]$suffix) {
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.AppendLine('events {}')
    [void]$builder.AppendLine('http {')
    [void]$builder.AppendLine('    map $http_upgrade $connection_upgrade {')
    [void]$builder.AppendLine('        default upgrade;')
    [void]$builder.AppendLine("        '' close;")
    [void]$builder.AppendLine('    }')
    [void]$builder.AppendLine('    server { listen 80 default_server; return 404; }')
    foreach ($app in $enabled) {
        $name = "$($app.id).$suffix"
        $up = [int]$app.upstreamPort
        [void]$builder.AppendLine('    server {')
        [void]$builder.AppendLine('        listen 80;')
        [void]$builder.AppendLine("        server_name $name;")
        [void]$builder.AppendLine('        location / {')
        [void]$builder.AppendLine("            proxy_pass http://host.docker.internal:$up;")
        [void]$builder.AppendLine('            proxy_http_version 1.1;')
        [void]$builder.AppendLine('            proxy_set_header Host $http_host;')
        [void]$builder.AppendLine('            proxy_set_header X-Forwarded-Host $http_host;')
        [void]$builder.AppendLine('            proxy_set_header X-Forwarded-Proto $scheme;')
        [void]$builder.AppendLine("            proxy_set_header X-Forwarded-Port $port;")
        [void]$builder.AppendLine('            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;')
        [void]$builder.AppendLine('            proxy_set_header Upgrade $http_upgrade;')
        [void]$builder.AppendLine('            proxy_set_header Connection $connection_upgrade;')
        [void]$builder.AppendLine('            proxy_buffering off;')
        [void]$builder.AppendLine('            proxy_cache off;')
        [void]$builder.AppendLine('            proxy_read_timeout 1800s;')
        [void]$builder.AppendLine('            proxy_send_timeout 1800s;')
        [void]$builder.AppendLine('            client_max_body_size 20M;')
        [void]$builder.AppendLine('        }')
        [void]$builder.AppendLine('    }')
    }
    [void]$builder.AppendLine('}')
    return $builder.ToString()
}

$gatewayFile = Join-Path $GatewayPath 'nginx.conf'
$backups = Join-Path $GatewayPath 'registry-backups'
$candidateFile = Join-Path $GatewayPath 'nginx.registry.candidate.conf'
if (-not (Test-Path -LiteralPath $gatewayFile)) {
    throw "找不到现有网关文件：$gatewayFile (没有创建/覆盖网关)"
}
if ($Mode -eq 'Rollback') {
    if (-not (Test-Path -LiteralPath $backups)) { throw '没有可回滚的注册表备份' }
    $source = Get-ChildItem -LiteralPath $backups -File -Filter '*.conf' |
        Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
    if ($null -eq $source) { throw '没有可回滚的注册表备份' }
    Test-Candidate $source.FullName
    $currentBackup = Join-Path $backups ('pre-rollback-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '.conf')
    Copy-Item -LiteralPath $gatewayFile -Destination $currentBackup
    try {
        Write-Config $gatewayFile ([IO.File]::ReadAllText($source.FullName))
        & docker exec familyos-gateway-poc nginx -t
        Require-DockerOK '回滚配置校验失败'
        & docker exec familyos-gateway-poc nginx -s reload
        Require-DockerOK '回滚热加载失败'
        Write-Host "ROLLBACK OK: $($source.FullName)" -ForegroundColor Green
    } catch {
        Write-Config $gatewayFile ([IO.File]::ReadAllText($currentBackup))
        & docker exec familyos-gateway-poc nginx -s reload | Out-Null
        throw
    }
    exit 0
}
if (-not (Test-Path -LiteralPath $RegistryPath)) { throw "找不到应用清单：$RegistryPath" }
$r = Get-Content -LiteralPath $RegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ([int]$r.schemaVersion -ne 1 -or $r.domainSuffix -ne 'familyos.test' -or
    [int]$r.gatewayPort -ne 7580 -or $r.gatewayContainer -ne 'familyos-gateway-poc') {
    throw '注册表核心参数不匹配当前 PoC（固定 familyos.test / 7580），拒绝应用'
}
if ($null -eq $r.apps -or @($r.apps).Count -eq 0) { throw '应用清单为空' }
$seen = @{}
$enabled = @()
foreach ($a in $r.apps) {
    if ([string]$a.id -cnotmatch '^[a-z][a-z0-9-]{0,30}$') { throw "非法 app id: $($a.id)" }
    if ($seen.ContainsKey([string]$a.id)) { throw "重复 app id: $($a.id)" }
    $seen[[string]$a.id] = $true
    $port = 0
    if (-not [int]::TryParse([string]$a.upstreamPort, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        throw "非法上游端口: $($a.id)"
    }
    if ($a.enabled -isnot [bool]) { throw "enabled 必须是 true/false: $($a.id)" }
    if ($a.enabled) { $enabled += $a }
}
if ($enabled.Count -eq 0) { throw '没有任何 enabled 的应用，为避免误删全部路由已阻止' }
# Only the trusted local Docker Desktop bridge may be used as upstream.
# The schema deliberately does NOT accept user-provided upstream hosts or arbitrary URLs.
$generated = Make-Config $enabled 7580 'familyos.test'
Write-Config $candidateFile $generated
Write-Host "Plan: $($enabled.Count) active apps; candidate: $candidateFile"
Test-Candidate $candidateFile
if ($Mode -eq 'Plan') {
    Write-Host 'PLAN OK: 现有网关未修改。可查看 candidate 文件，再执行 -Mode Apply。' -ForegroundColor Green
    exit 0
}
# APPLY: keep the existing file inode (file bind mount), avoid replace/rename.
if (-not (Test-Path -LiteralPath $backups)) {
    New-Item -ItemType Directory -Path $backups | Out-Null
}
$before = [IO.File]::ReadAllText($gatewayFile)
if ($before -ceq $generated) {
    Write-Host 'NO CHANGE: 现有网关配置与注册表生成结果相同。' -ForegroundColor Green
    if (-not $SkipSmoke) { Test-Hosts $enabled 7580 'familyos.test' }
    exit 0
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmssfff'
$backup = Join-Path $backups "before-$stamp.conf"
Copy-Item -LiteralPath $gatewayFile -Destination $backup
try {
    Write-Config $gatewayFile $generated
    & docker exec familyos-gateway-poc nginx -t
    Require-DockerOK '已写入配置，但运行容器中校验失败'
    & docker exec familyos-gateway-poc nginx -s reload
    Require-DockerOK 'Nginx 热加载失败'
    if (-not $SkipSmoke) { Test-Hosts $enabled 7580 'familyos.test' }
    Write-Host "APPLY OK; backup=$backup" -ForegroundColor Green
} catch {
    Write-Warning '发生失败，正在恢复之前的网关配置（不修改业务 PROD）'
    Write-Config $gatewayFile $before
    & docker exec familyos-gateway-poc nginx -t | Out-Null
    & docker exec familyos-gateway-poc nginx -s reload | Out-Null
    throw
}
