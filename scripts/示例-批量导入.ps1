# 松鼠 · 本地 API 批量导入示例（PowerShell 7）
#
# 用途、用法与 Python 版一致：把混乱文本切分后经本地 API 写入密码库。
# 账号密码只在本地文件与本地 API 之间流动，不经过 AI 转述；脚本一次性使用，用完可删。
#
# 运行：pwsh .\示例-批量导入.ps1

$ErrorActionPreference = 'Stop'
# 也支持用环境变量覆盖：NIMA_API / NIMA_VAULT / NIMA_SOURCE
$base   = if ($env:NIMA_API)    { $env:NIMA_API }    else { 'http://127.0.0.1:38470' }   # 端口顺延的话改这里
$vault  = if ($env:NIMA_VAULT)  { $env:NIMA_VAULT }  else { '个人主力' }                   # 目标保险库名，不存在自动新建
$source = if ($env:NIMA_SOURCE) { $env:NIMA_SOURCE } else { 'D:\乱七八糟账号.txt' }         # 混乱文本路径（本地读取）

function Call-Api([string]$method, [string]$path, $body = $null) {
    $param = @{
        Method      = $method
        Uri         = "$base$path"
        ContentType = 'application/json; charset=utf-8'
    }
    if ($null -ne $body) {
        $param.Body = $body | ConvertTo-Json -Depth 8 -Compress
    }
    $res = Invoke-RestMethod @param
    if (-not $res.ok) {
        throw "$method $path 失败：$($res.error.code) $($res.error.message)"
    }
    return $res.data
}

# 按实际文本格式切分；下面只是示例：每行用 | 分成 标题 账号 密码 [官网]
function Parse-Source([string]$text) {
    $items = @()
    foreach ($line in ($text -split "`r?`n")) {
        $line = $line.Trim()
        if (-not $line) { continue }
        $parts = @($line.Replace('｜', '|').Split('|') | Where-Object { $_.Trim() })
        if ($parts.Count -lt 3) { continue }
        $items += [pscustomobject]@{
            category = '导入'
            title    = $parts[0].Trim()
            account  = $parts[1].Trim()
            password = $parts[2].Trim()
            url      = if ($parts.Count -gt 3) { $parts[3].Trim() } else { '' }
            note     = ''
        }
    }
    return $items
}

function Ensure-Vault([string]$name) {
    foreach ($v in (Call-Api 'GET' '/api/vaults')) {
        if ($v.name -eq $name) { return $v.id }
    }
    return (Call-Api 'POST' '/api/vaults' @{ name = $name }).id
}

function Ensure-Category([string]$vaultId, [string]$name) {
    foreach ($c in (Call-Api 'GET' "/api/vaults/$vaultId/categories")) {
        if ($c.name -eq $name) { return $c.id }
    }
    return (Call-Api 'POST' "/api/vaults/$vaultId/categories" @{ name = $name }).id
}

if (-not (Test-Path -LiteralPath $source)) {
    throw "找不到文本文件：$source"
}
$text = Get-Content -LiteralPath $source -Raw -Encoding utf8
$items = @(Parse-Source $text)
Write-Host "切分得到 $($items.Count) 条"

$vid = Ensure-Vault $vault
$catCache = @{}
$payload = @()
foreach ($it in $items) {
    $cat = if ($it.category) { $it.category } else { '导入' }
    if (-not $catCache.ContainsKey($cat)) { $catCache[$cat] = Ensure-Category $vid $cat }
    $payload += @{
        categoryId        = $catCache[$cat]
        title             = $it.title
        account           = $it.account
        password          = $it.password
        secondaryPassword = $null
        url               = $it.url
        note              = $it.note
    }
}

if ($payload.Count -eq 0) { Write-Host '没有可写入的条目'; exit 0 }
$body = @{ items = $payload; onDuplicate = 'skip' }
$res = Call-Api 'POST' "/api/vaults/$vid/entries/batch" $body
$counts = @{}
foreach ($r in $res) {
    $k = [string]$r.status
    $counts[$k] = 1 + [int]$counts[$k]
}
Write-Host ('写入结果：' + (($counts.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ', '))
foreach ($r in $res) {
    if ($r.status -eq 'failed') { Write-Host "  第 $($r.index) 条「$($r.title)」失败：$($r.error)" }
}
