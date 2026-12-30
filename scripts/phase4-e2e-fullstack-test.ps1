#Requires -Version 5.1
<#
.SYNOPSIS
    Phase 4 live two-hop full-stack E2E test:
      Remote MCP Client -> Cloudflare Worker (wrangler dev on 127.0.0.1:8789)
                        -> tbxark/mcp-proxy (127.0.0.1:8788)
                        -> node-core-mcp (10 tools) + codebase-memory-mcp (16 tools)
    Includes simulated disconnect, NODE_OFFLINE fail-fast, offline_queue buffering,
    recovery, and queue_drain verification.
#>

[CmdletBinding()]
param(
    [int]$TimeoutSeconds = 60
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$GatewayDir = Join-Path $RepoRoot 'packages\gateway'
$ProxyExe = Join-Path $RepoRoot 'tools\bin\mcp-proxy.exe'
$ProxyConfig = Join-Path $RepoRoot 'configs\mcp-proxy.local.json'
$WranglerJs = Join-Path $RepoRoot 'node_modules\wrangler\bin\wrangler.js'
$DevVarsPath = Join-Path $GatewayDir '.dev.vars'
$TmpFixtureRoot = Join-Path $RepoRoot '.tmp-phase4-e2e'
$TmpPyDir = Join-Path $TmpFixtureRoot 'py-proj'

foreach ($req in @($ProxyExe, $ProxyConfig, $WranglerJs)) {
    if (-not (Test-Path -LiteralPath $req)) {
        throw "Required file not found: $req"
    }
}

$ProxyUrl = 'http://127.0.0.1:8788'
$WorkerUrl = 'http://127.0.0.1:8789'

function Test-LoopbackPortFree {
    param([int]$Port)
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
    try {
        $listener.Server.ExclusiveAddressUse = $true
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        try { $listener.Stop() } catch { }
    }
}

function New-RandomBase64Key {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($bytes)
}

function New-RandomHex {
    param([int]$ByteCount = 16)
    $bytes = New-Object byte[] $ByteCount
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
}

function Invoke-HttpRaw {
    param(
        [string]$Method,
        [string]$Url,
        [hashtable]$Headers = @{},
        [string]$Body = '',
        [int]$TimeoutMs = 30000
    )
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = $Method
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.AllowAutoRedirect = $false
    $req.AutomaticDecompression = [System.Net.DecompressionMethods]::None
    foreach ($k in $Headers.Keys) {
        if ($k -eq 'Accept') { $req.Accept = $Headers[$k] }
        elseif ($k -eq 'Content-Type') { $req.ContentType = $Headers[$k] }
        else { $req.Headers.Add($k, [string]$Headers[$k]) }
    }
    if ($Method -eq 'POST' -or $Method -eq 'PATCH' -or $Method -eq 'PUT') {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
        $req.ContentLength = $bytes.Length
        $stream = $req.GetRequestStream()
        try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    }
    $resp = $null
    try {
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
    } catch [System.Net.WebException] {
        if ($null -ne $_.Exception.Response) {
            $resp = [System.Net.HttpWebResponse]$_.Exception.Response
        } else { throw }
    }
    try {
        $h = @{}
        foreach ($hn in $resp.Headers.AllKeys) { $h[$hn] = $resp.Headers[$hn] }
        $txt = ''
        $rs = $resp.GetResponseStream()
        if ($null -ne $rs) {
            $sr = New-Object System.IO.StreamReader($rs, [System.Text.Encoding]::UTF8)
            try { $txt = $sr.ReadToEnd() } finally { $sr.Dispose() }
        }
        return [PSCustomObject]@{ StatusCode = [int]$resp.StatusCode; Headers = $h; Body = $txt }
    } finally {
        if ($null -ne $resp) { $resp.Dispose() }
    }
}

function Get-HeaderCI {
    param([hashtable]$Headers, [string]$Name)
    foreach ($k in $Headers.Keys) {
        if ($k -ieq $Name) { return [string]$Headers[$k] }
    }
    return $null
}

function Get-ProcessTreeIds {
    param([int]$RootPid)
    $result = New-Object System.Collections.Generic.List[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    $seen = New-Object System.Collections.Generic.HashSet[int]
    $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $queue.Enqueue($RootPid)
    [void]$seen.Add($RootPid)
    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        $result.Add($cur)
        foreach ($p in $allProcs) {
            if ([int]$p.ParentProcessId -eq $cur) {
                $cid = [int]$p.ProcessId
                if ($seen.Add($cid)) { $queue.Enqueue($cid) }
            }
        }
    }
    $arr = $result.ToArray()
    [Array]::Reverse($arr)
    return $arr
}

function Stop-TreeSafe {
    param($Proc)
    if ($null -eq $Proc) { return }
    try {
        if (-not $Proc.HasExited) {
            foreach ($id in @(Get-ProcessTreeIds -RootPid $Proc.Id)) {
                $target = Get-Process -Id $id -ErrorAction SilentlyContinue
                if ($null -ne $target) {
                    try { Stop-Process -Id $id -Force -ErrorAction Stop } catch { }
                }
            }
            try { [void]$Proc.WaitForExit(5000) } catch { }
        }
    } catch { }
}

function Start-McpProxyInstance {
    param([string]$OutLog, [string]$ErrLog, [int]$WaitSecs)
    $proc = Start-Process `
        -FilePath $ProxyExe `
        -ArgumentList @('-config', "`"$ProxyConfig`"", '-log-level', 'info') `
        -WorkingDirectory $RepoRoot `
        -WindowStyle Hidden `
        -RedirectStandardOutput $OutLog `
        -RedirectStandardError $ErrLog `
        -PassThru
    $null = $proc.Handle

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $deadline = (Get-Date).AddSeconds($WaitSecs)
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) {
            [void]$proc.WaitForExit(500)
            throw "mcp-proxy.exe exited prematurely (code=$($proc.ExitCode))."
        }
        try {
            $r = Invoke-HttpRaw -Method 'GET' -Url "${ProxyUrl}/_readyz" -TimeoutMs 2000
            if ($r.StatusCode -eq 200) {
                return [PSCustomObject]@{ Proc = $proc; ReadyMs = $sw.ElapsedMilliseconds }
            }
        } catch { }
        Start-Sleep -Milliseconds 250
    }
    Stop-TreeSafe -Proc $proc
    throw "Timed out waiting for mcp-proxy /_readyz within ${WaitSecs}s."
}

$script:RpcSeq = 1
function Invoke-WorkerMcp {
    param([string]$Token, [string]$Method, [hashtable]$Params = @{}, [string]$SessionId = '')
    $id = $script:RpcSeq
    $script:RpcSeq++
    $headers = @{
        'Authorization'        = "Bearer $Token"
        'Content-Type'         = 'application/json'
        'Accept'               = 'application/json, text/event-stream'
        'MCP-Protocol-Version' = '2025-11-25'
    }
    if ($SessionId) { $headers['Mcp-Session-Id'] = $SessionId }
    $body = @{ jsonrpc = '2.0'; id = $id; method = $Method; params = $Params } | ConvertTo-Json -Depth 15 -Compress
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $resp = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/mcp" -Headers $headers -Body $body -TimeoutMs 45000
    $sw.Stop()
    if ($resp.StatusCode -ne 200) {
        throw "Worker MCP $Method returned HTTP $($resp.StatusCode): $($resp.Body)"
    }
    return [PSCustomObject]@{
        Ms      = $sw.ElapsedMilliseconds
        Headers = $resp.Headers
        Json    = ($resp.Body | ConvertFrom-Json)
    }
}

Write-Host '=== Phase 4 Full-Stack Live E2E Test (Worker <-> mcp-proxy <-> node-core + cbm) ==='

foreach ($port in @(8788, 8789)) {
    if (-not (Test-LoopbackPortFree -Port $port)) {
        throw "Port 127.0.0.1:$port is already in use."
    }
}

$prePids = @{}
foreach ($pName in @('mcp-proxy', 'codebase-memory-mcp', 'workerd')) {
    foreach ($p in @(Get-Process -Name $pName -ErrorAction SilentlyContinue)) {
        $prePids["${pName}:$($p.Id)"] = $true
    }
}

$hadExistingDevVars = Test-Path -LiteralPath $DevVarsPath
$devVarsBackup = if ($hadExistingDevVars) { [System.IO.File]::ReadAllText($DevVarsPath) } else { $null }
$masterKey = New-RandomBase64Key
$mcpToken = "p4-mcp-$(New-RandomHex 12)"
$secretPath = "p4-admin-$(New-RandomHex 8)"
$adminPassword = "p4-pass-$(New-RandomHex 12)"

$tag = "p4e2e-$PID-$(New-RandomHex 4)"
$proxyOut = Join-Path $env:TEMP "${tag}.proxy.out.log"
$proxyErr = Join-Path $env:TEMP "${tag}.proxy.err.log"
$workerOut = Join-Path $env:TEMP "${tag}.worker.out.log"
$workerErr = Join-Path $env:TEMP "${tag}.worker.err.log"
$persistDir = Join-Path $env:TEMP "${tag}.wrangler-state"

$proxyProc = $null
$workerProc = $null

try {
    # Prepare temporary Python fixture
    New-Item -ItemType Directory -Path $TmpPyDir -Force | Out-Null
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $TmpPyDir 'pyproject.toml'), "[project]`nname = `"e2e`"`nversion = `"0.1.0`"`nrequires-python = `">=3.11`"`n", $utf8NoBom)
    [System.IO.File]::WriteAllText((Join-Path $TmpPyDir 'app.py'), "def add(a: int, b: int) -> int:`n    return a + b`n", $utf8NoBom)
    [System.IO.File]::WriteAllText((Join-Path $TmpPyDir 'test_app.py'), "from app import add`n`n`ndef test_add() -> None:`n    assert add(2, 3) == 5`n", $utf8NoBom)

    # Write temporary .dev.vars with ALLOW_LOOPBACK_DEV="true"
    $devVarsContent = @(
        "MASTER_KEY=$masterKey"
        "PREVIOUS_MASTER_KEY="
        "MCP_CLIENT_TOKEN=$mcpToken"
        "ADMIN_SECRET_PATH=$secretPath"
        "ADMIN_PASSWORD=$adminPassword"
        "CF_ACCESS_ENABLED=false"
        "ALLOW_LOOPBACK_DEV=true"
    ) -join "`n"
    [System.IO.File]::WriteAllText($DevVarsPath, $devVarsContent, $utf8NoBom)

    # 1. Start mcp-proxy on 127.0.0.1:8788
    Write-Host "`n[1/6] Starting mcp-proxy.exe on 127.0.0.1:8788 ..."
    $p1 = Start-McpProxyInstance -OutLog $proxyOut -ErrLog $proxyErr -WaitSecs $TimeoutSeconds
    $proxyProc = $p1.Proc
    Write-Host ("  [OK] mcp-proxy /_readyz                  {0,6} ms" -f $p1.ReadyMs)

    # 2. Start wrangler dev on 127.0.0.1:8789
    Write-Host "`n[2/6] Starting wrangler dev --local on 127.0.0.1:8789 ..."
    $wSw = [System.Diagnostics.Stopwatch]::StartNew()
    $workerProc = Start-Process `
        -FilePath 'node.exe' `
        -ArgumentList @("`"$WranglerJs`"", 'dev', '--local', '--ip', '127.0.0.1', '--port', '8789', '--persist-to', "`"$persistDir`"") `
        -WorkingDirectory $GatewayDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $workerOut `
        -RedirectStandardError $workerErr `
        -PassThru
    $null = $workerProc.Handle

    $wDeadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $wReady = $false
    while ((Get-Date) -lt $wDeadline) {
        if ($workerProc.HasExited) {
            [void]$workerProc.WaitForExit(500)
            throw "wrangler dev exited prematurely (code=$($workerProc.ExitCode))."
        }
        try {
            $hr = Invoke-HttpRaw -Method 'GET' -Url "${WorkerUrl}/health" -TimeoutMs 2000
            if ($hr.StatusCode -eq 200) {
                $wReady = $true
                break
            }
        } catch { }
        Start-Sleep -Milliseconds 300
    }
    if (-not $wReady) { throw "Timed out waiting for wrangler dev /health within ${TimeoutSeconds}s." }
    Write-Host ("  [OK] wrangler dev /health                {0,6} ms" -f $wSw.ElapsedMilliseconds)

    # 3. Admin login + register local tunnel_node + live /test probe
    Write-Host "`n[3/6] Registering local tunnel_node via Admin API ..."
    $loginResp = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/${secretPath}/api/login" `
        -Headers @{ 'Content-Type' = 'application/json' } `
        -Body (@{ password = $adminPassword } | ConvertTo-Json -Compress)
    if ($loginResp.StatusCode -ne 200) {
        throw "Admin login failed: HTTP $($loginResp.StatusCode) $($loginResp.Body)"
    }
    $setCookie = Get-HeaderCI -Headers $loginResp.Headers -Name 'Set-Cookie'
    $cookiePair = ($setCookie -split ';')[0]
    $csrf = ($loginResp.Body | ConvertFrom-Json).csrf_token
    $adminHeaders = @{ 'Cookie' = $cookiePair; 'X-CSRF-Token' = $csrf; 'Content-Type' = 'application/json' }

    $createResp = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/${secretPath}/api/connectors" `
        -Headers $adminHeaders `
        -Body (@{
            name         = 'win-local'
            prefix       = ''
            type         = 'tunnel_node'
            endpoint_url = $ProxyUrl
            auth         = @{ headers = @{} }
            enabled      = $true
            read_only    = $false
        } | ConvertTo-Json -Depth 5 -Compress)
    if ($createResp.StatusCode -ne 201) {
        throw "Create connector failed: HTTP $($createResp.StatusCode) $($createResp.Body)"
    }
    $connectorId = [string](($createResp.Body | ConvertFrom-Json).connector.id)

    $tSw = [System.Diagnostics.Stopwatch]::StartNew()
    $testResp = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/${secretPath}/api/connectors/${connectorId}/test" `
        -Headers $adminHeaders -Body '{}'
    $tSw.Stop()
    $testJson = $testResp.Body | ConvertFrom-Json
    if (-not $testJson.ok) {
        throw "Connector /test failed: $($testResp.Body)"
    }
    Write-Host ("  [OK] Admin /test (node + cbm)            {0,6} ms  (status=$($testJson.status_label), tools=$($testJson.tool_count))" -f $tSw.ElapsedMilliseconds)

    # 4. Two-hop MCP protocol checks through Worker
    Write-Host "`n[4/6] Executing two-hop MCP calls through Worker ..."
    $init = Invoke-WorkerMcp -Token $mcpToken -Method 'initialize' -Params @{
        protocolVersion = '2025-11-25'
        capabilities    = @{}
        clientInfo      = @{ name = 'phase4-e2e'; version = '0.4.0' }
    }
    $sessId = Get-HeaderCI -Headers $init.Headers -Name 'Mcp-Session-Id'
    Write-Host ("  [OK] 2-hop initialize                    {0,6} ms  (sessionId=$(if ($sessId) { 'present' } else { 'missing' }))" -f $init.Ms)

    $null = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/mcp" `
        -Headers @{ 'Authorization' = "Bearer $mcpToken"; 'Content-Type' = 'application/json'; 'Mcp-Session-Id' = $sessId } `
        -Body '{"jsonrpc":"2.0","method":"notifications/initialized"}'

    $list = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/list' -SessionId $sessId
    $toolNames = @($list.Json.result.tools | ForEach-Object { [string]$_.name })
    $uniqueCount = @($toolNames | Select-Object -Unique).Count
    if ($toolNames.Count -ne $uniqueCount) {
        throw "Duplicate tool names detected in merged tools/list!"
    }
    foreach ($expected in @('scratch_write','queue_status','queue_drain','node_status','session_init','fs_tree','fs_read','fs_edit_safe','search_code','job_run','job_logs','job_stop','verify_project','list_projects')) {
        if ($toolNames -notcontains $expected) {
            throw "Expected tool '$expected' missing from Worker tools/list!"
        }
    }
    Write-Host ("  [OK] 2-hop tools/list                    {0,6} ms  ($($toolNames.Count) unique tools, 0 duplicates)" -f $list.Ms)

    # 2-hop search_code (rg)
    $srch = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
        name      = 'search_code'
        arguments = @{ mode = 'text'; query = 'resolveSessionToolPolicies'; project_dir = 'packages/shared' }
    }
    $srchData = ([string]$srch.Json.result.content[0].text | ConvertFrom-Json)
    if (@($srchData.matches).Count -lt 1) { throw "2-hop search_code returned 0 matches." }
    Write-Host ("  [OK] 2-hop search_code (rg)              {0,6} ms  (matches=$(@($srchData.matches).Count))" -f $srch.Ms)

    # 2-hop verify_project (real Python fixture: ruff + ty + pytest)
    $ver = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
        name      = 'verify_project'
        arguments = @{ project_dir = '.tmp-phase4-e2e/py-proj'; stack = 'python' }
    }
    $verData = ([string]$ver.Json.result.content[0].text | ConvertFrom-Json)
    if (-not $verData.ok) {
        throw "2-hop verify_project failed: $($ver.Json.result.content[0].text)"
    }
    Write-Host ("  [OK] 2-hop verify_project (python)       {0,6} ms  (ok=true, gates=$(@($verData.gates).Count))" -f $ver.Ms)

    # 2-hop async job_run + job_logs byte-offset streaming
    $job = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
        name      = 'job_run'
        arguments = @{
            command      = 'Write-Output "p4-chunk-1"; Start-Sleep -Seconds 2; Write-Output "p4-chunk-2"'
            project_dir  = '.'
            wait_seconds = 0.5
            request_id   = 'p4-live-async-1'
        }
    }
    $jobData = ([string]$job.Json.result.content[0].text | ConvertFrom-Json)
    $jobId = [string]$jobData.job_id
    $combinedLog = ''
    $offset = 0
    for ($i = 0; $i -lt 25; $i++) {
        $lg = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
            name      = 'job_logs'
            arguments = @{ job_id = $jobId; offset = $offset; limit_kb = 8 }
        }
        $lgData = ([string]$lg.Json.result.content[0].text | ConvertFrom-Json)
        $combinedLog += [string]$lgData.chunk
        $offset = [int]$lgData.next_offset
        if ([bool]$lgData.eof) { break }
        Start-Sleep -Milliseconds 300
    }
    if ($combinedLog -notmatch 'p4-chunk-1' -or $combinedLog -notmatch 'p4-chunk-2') {
        throw "2-hop job_logs did not capture expected chunks: $combinedLog"
    }
    Write-Host ("  [OK] 2-hop job_run + job_logs            {0,6} ms  (job_id=$jobId, bytes=$offset)" -f $job.Ms)

    # 5. Simulated disconnect -> NODE_OFFLINE -> offline_queue -> restart -> queue_drain
    Write-Host "`n[5/6] Simulating local node disconnect & offline queue recovery ..."
    Stop-TreeSafe -Proc $proxyProc
    $proxyProc = $null
    Start-Sleep -Milliseconds 800

    $syncOffline = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
        name      = 'fs_read'
        arguments = @{ path = 'package.json' }
    }
    if ($null -eq $syncOffline.Json.PSObject.Properties['error'] -or [string]$syncOffline.Json.error.data.code -ne 'NODE_OFFLINE') {
        throw "Expected NODE_OFFLINE on sync fs_read while disconnected: $($syncOffline.Json | ConvertTo-Json -Compress)"
    }
    Write-Host ("  [OK] Offline sync fs_read                {0,6} ms  (code=NODE_OFFLINE)" -f $syncOffline.Ms)

    $queued = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
        name      = 'job_run'
        arguments = @{
            command          = 'Write-Output "offline-recovered"'
            project_dir      = '.'
            wait_seconds     = 5
            request_id       = 'p4-offline-job-1'
            queue_if_offline = $true
        }
    }
    $queuedData = ([string]$queued.Json.result.content[0].text | ConvertFrom-Json)
    if (-not [bool]$queuedData.queued -or [string]$queuedData.status -ne 'queued') {
        throw "Expected queued=true on offline job_run: $($queued.Json | ConvertTo-Json -Compress)"
    }
    $queueId = [string]$queuedData.queue_id
    Write-Host ("  [OK] Offline job_run queued              {0,6} ms  (queue_id=$queueId)" -f $queued.Ms)

    # Restart mcp-proxy
    $p2 = Start-McpProxyInstance -OutLog $proxyOut -ErrLog $proxyErr -WaitSecs $TimeoutSeconds
    $proxyProc = $p2.Proc
    Write-Host ("  [OK] Restarted mcp-proxy /_readyz        {0,6} ms" -f $p2.ReadyMs)

    $drain = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
        name      = 'queue_drain'
        arguments = @{ connector_id = $connectorId }
    }
    $drainData = ([string]$drain.Json.result.content[0].text | ConvertFrom-Json)
    if ([int]$drainData.completed -ne 1) {
        throw "Expected queue_drain completed=1, got: $($drain.Json.result.content[0].text)"
    }
    Write-Host ("  [OK] queue_drain completed               {0,6} ms  (completed=$($drainData.completed))" -f $drain.Ms)

    $qStat = Invoke-WorkerMcp -Token $mcpToken -Method 'tools/call' -SessionId $sessId -Params @{
        name      = 'queue_status'
        arguments = @{ queue_id = $queueId }
    }
    $qStatData = ([string]$qStat.Json.result.content[0].text | ConvertFrom-Json)
    if ([string]$qStatData.status -ne 'completed' -or ([string]$qStatData.result.content[0].text) -notmatch 'offline-recovered') {
        throw "Queued job result mismatch: $($qStat.Json.result.content[0].text)"
    }
    Write-Host ("  [OK] queue_status verified               {0,6} ms  (status=completed, output verified)" -f $qStat.Ms)
} finally {
    Write-Host "`n[6/6] Cleaning up processes, temp .dev.vars, and fixtures ..."
    Stop-TreeSafe -Proc $workerProc
    Stop-TreeSafe -Proc $proxyProc

    Start-Sleep -Milliseconds 1500
    foreach ($pName in @('mcp-proxy', 'codebase-memory-mcp', 'workerd')) {
        foreach ($p in @(Get-Process -Name $pName -ErrorAction SilentlyContinue)) {
            $key = "${pName}:$($p.Id)"
            if (-not $prePids.ContainsKey($key)) {
                try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch { }
            }
        }
    }

    if ($hadExistingDevVars) {
        [System.IO.File]::WriteAllText($DevVarsPath, $devVarsBackup)
    } else {
        Remove-Item -LiteralPath $DevVarsPath -Force -ErrorAction SilentlyContinue
    }

    Remove-Item -LiteralPath $TmpFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $persistDir -Recurse -Force -ErrorAction SilentlyContinue

    # Print short stderr tail if either log has errors
    foreach ($logPair in @(@('wrangler', $workerErr), @('mcp-proxy', $proxyErr))) {
        $label = $logPair[0]; $lp = $logPair[1]
        if (Test-Path -LiteralPath $lp) {
            $txt = Get-Content -LiteralPath $lp -Raw -ErrorAction SilentlyContinue
            if (-not [string]::IsNullOrWhiteSpace($txt) -and $txt -match 'ERROR|Error|failed|Fatal') {
                Write-Host "  --- $label stderr (tail) ---"
                $lines = @($txt.TrimEnd() -split "`r?`n")
                for ($i = [Math]::Max(0, $lines.Count - 10); $i -lt $lines.Count; $i++) {
                    Write-Host "    $($lines[$i])"
                }
            }
        }
    }
    Remove-Item -LiteralPath $proxyOut, $proxyErr, $workerOut, $workerErr -Force -ErrorAction SilentlyContinue

    Start-Sleep -Milliseconds 500
    $survivors = @()
    foreach ($pName in @('mcp-proxy', 'codebase-memory-mcp', 'workerd')) {
        foreach ($p in @(Get-Process -Name $pName -ErrorAction SilentlyContinue)) {
            if (-not $prePids.ContainsKey("${pName}:$($p.Id)")) {
                $survivors += "$pName(PID=$($p.Id))"
            }
        }
    }
    if ($survivors.Count -gt 0) {
        Write-Warning "Orphan processes still detected: $($survivors -join ', ')"
    } else {
        Write-Host '  Cleanup OK: zero orphan processes remaining.'
    }
}

Write-Host "`nPASS: Phase 4 full-stack live E2E test completed cleanly."
exit 0
