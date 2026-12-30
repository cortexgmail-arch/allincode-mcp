#Requires -Version 5.1
<#
.SYNOPSIS
    Phase 2 live practical E2E test & latency benchmark over Streamable HTTP
    against tbxark/mcp-proxy (127.0.0.1:8788) fronting:
      - /node/mcp -> packages/node-core/dist/index.js
      - /cbm/mcp  -> tools/bin/codebase-memory-mcp.exe (with search_code blocked)
#>

[CmdletBinding()]
param(
    [int]$TimeoutSeconds = 60,
    [string]$ConfigPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $RepoRoot 'configs\mcp-proxy.local.json'
} else {
    $ConfigPath = (Resolve-Path $ConfigPath).Path
}

$ProxyExe = Join-Path $RepoRoot 'tools\bin\mcp-proxy.exe'
$NodeCoreEntry = Join-Path $RepoRoot 'packages\node-core\dist\index.js'

foreach ($required in @($ProxyExe, $ConfigPath, $NodeCoreEntry)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Required file not found: $required"
    }
}

$cfgObj = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$cfgAddr = [string]$cfgObj.mcpProxy.addr
if ($cfgAddr -ne '127.0.0.1:8788') {
    throw "Phase 2 expects configs/mcp-proxy.local.json to bind strictly to 127.0.0.1:8788 (found '$cfgAddr')."
}

$BaseUrl = "http://${cfgAddr}"
$HealthUrl = "${BaseUrl}/_healthz"
$ReadyUrl = "${BaseUrl}/_readyz"
$NodeMcpUrl = "${BaseUrl}/node/mcp"
$CbmMcpUrl = "${BaseUrl}/cbm/mcp"
$TmpE2eDir = Join-Path $RepoRoot '.tmp-phase2-e2e'
$TmpSampleRel = '.tmp-phase2-e2e/sample.txt'

function Invoke-HttpRaw {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Url,
        [hashtable]$Headers = @{},
        [string]$Body = '',
        [int]$RequestTimeoutMs = 20000
    )

    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = $Method
    $req.Timeout = $RequestTimeoutMs
    $req.ReadWriteTimeout = $RequestTimeoutMs
    $req.AllowAutoRedirect = $false
    $req.AutomaticDecompression = [System.Net.DecompressionMethods]::None

    foreach ($key in $Headers.Keys) {
        if ($key -eq 'Accept') {
            $req.Accept = $Headers[$key]
        } elseif ($key -eq 'Content-Type') {
            $req.ContentType = $Headers[$key]
        } else {
            $req.Headers.Add($key, [string]$Headers[$key])
        }
    }

    if ($Method -eq 'POST' -or $Method -eq 'PUT') {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
        $req.ContentLength = $bytes.Length
        $reqStream = $req.GetRequestStream()
        try {
            $reqStream.Write($bytes, 0, $bytes.Length)
        } finally {
            $reqStream.Dispose()
        }
    }

    $resp = $null
    try {
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
    } catch [System.Net.WebException] {
        if ($null -ne $_.Exception.Response) {
            $resp = [System.Net.HttpWebResponse]$_.Exception.Response
        } else {
            throw
        }
    }

    try {
        $respHeaders = @{}
        foreach ($hName in $resp.Headers.AllKeys) {
            $respHeaders[$hName] = $resp.Headers[$hName]
        }
        $respBody = ''
        $stream = $resp.GetResponseStream()
        if ($null -ne $stream) {
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
            try {
                $respBody = $reader.ReadToEnd()
            } finally {
                $reader.Dispose()
            }
        }
        return [PSCustomObject]@{
            StatusCode  = [int]$resp.StatusCode
            ContentType = [string]$resp.ContentType
            Headers     = $respHeaders
            Body        = $respBody
        }
    } finally {
        if ($null -ne $resp) {
            $resp.Dispose()
        }
    }
}

function ConvertFrom-McpPayload {
    param([string]$Body, [string]$ContentType = '')
    $trimmed = $Body.Trim()
    if ($ContentType -match 'text/event-stream' -or $trimmed.StartsWith('event:') -or $trimmed.StartsWith('data:')) {
        $dataLines = @()
        foreach ($line in ($trimmed -split "`r?`n")) {
            if ($line -match '^data:\s*(.*)$') {
                $chunk = $Matches[1].Trim()
                if ($chunk.Length -gt 0 -and $chunk -ne '[DONE]') {
                    $dataLines += $chunk
                }
            }
        }
        if ($dataLines.Count -eq 0) {
            throw "SSE response contained no data lines: $trimmed"
        }
        return ($dataLines[$dataLines.Count - 1] | ConvertFrom-Json)
    }
    return ($trimmed | ConvertFrom-Json)
}

$script:NextRpcId = 1
$script:LatencyRows = New-Object System.Collections.Generic.List[object]

function Record-Latency {
    param([string]$Label, [long]$Ms, [string]$Detail = '')
    $script:LatencyRows.Add([PSCustomObject]@{
        Step   = $Label
        Ms     = $Ms
        Detail = $Detail
    })
    if ($Detail) {
        Write-Host ("  [OK] {0,-38} {1,6} ms  ({2})" -f $Label, $Ms, $Detail)
    } else {
        Write-Host ("  [OK] {0,-38} {1,6} ms" -f $Label, $Ms)
    }
}

function Invoke-McpRpc {
    param(
        [string]$Url,
        [string]$Method,
        [hashtable]$Params = @{},
        [string]$ProtocolVersion = '2025-11-25'
    )
    $id = $script:NextRpcId
    $script:NextRpcId++
    $headers = @{
        'Content-Type'         = 'application/json'
        'Accept'               = 'application/json, text/event-stream'
        'MCP-Protocol-Version' = $ProtocolVersion
    }
    $body = @{
        jsonrpc = '2.0'
        id      = $id
        method  = $Method
        params  = $Params
    } | ConvertTo-Json -Depth 15 -Compress

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $resp = Invoke-HttpRaw -Method 'POST' -Url $Url -Headers $headers -Body $body -RequestTimeoutMs 25000
    $sw.Stop()
    if ($resp.StatusCode -ne 200) {
        throw "MCP $Method at $Url returned HTTP $($resp.StatusCode): $($resp.Body)"
    }
    $json = ConvertFrom-McpPayload -Body $resp.Body -ContentType $resp.ContentType
    return [PSCustomObject]@{
        ElapsedMs = $sw.ElapsedMilliseconds
        Payload   = $json
    }
}

function Invoke-McpNotification {
    param([string]$Url, [string]$Method, [string]$ProtocolVersion = '2025-11-25')
    $headers = @{
        'Content-Type'         = 'application/json'
        'Accept'               = 'application/json, text/event-stream'
        'MCP-Protocol-Version' = $ProtocolVersion
    }
    $body = @{ jsonrpc = '2.0'; method = $Method } | ConvertTo-Json -Compress
    $resp = Invoke-HttpRaw -Method 'POST' -Url $Url -Headers $headers -Body $body -RequestTimeoutMs 10000
    return $resp.StatusCode
}

function Parse-ToolJsonResult {
    param($RpcResult)
    if ($null -ne $RpcResult.PSObject.Properties['error']) {
        throw "Unexpected JSON-RPC error: $($RpcResult.error | ConvertTo-Json -Compress)"
    }
    $text = [string]$RpcResult.result.content[0].text
    return [PSCustomObject]@{
        IsError = ($null -ne $RpcResult.result.PSObject.Properties['isError'] -and [bool]$RpcResult.result.isError)
        Data    = ($text | ConvertFrom-Json)
    }
}

function Test-LoopbackPortFree {
    param([int]$CheckPort)
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $CheckPort)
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

function Stop-ProcessSafe {
    param([int]$ProcessId)
    $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $proc) {
        try { Stop-Process -Id $ProcessId -Force -ErrorAction Stop } catch { }
    }
}

Write-Host '=== Phase 2 Practical E2E Local Pipeline Test ==='
Write-Host "RepoRoot : $RepoRoot"
Write-Host "Config   : $ConfigPath"
Write-Host "BaseUrl  : $BaseUrl"

# 1. Validate config
$checkOut = & $ProxyExe -config $ConfigPath -check-config 2>&1
foreach ($line in @($checkOut)) { Write-Host "  $line" }
if ($LASTEXITCODE -ne 0) {
    throw "mcp-proxy -check-config failed with exit code $LASTEXITCODE"
}

if (-not (Test-LoopbackPortFree -CheckPort 8788)) {
    throw "Loopback port 127.0.0.1:8788 is already in use."
}

# Snapshot pre-existing PIDs
$prePids = @{}
foreach ($pName in @('mcp-proxy', 'codebase-memory-mcp', 'node')) {
    foreach ($p in @(Get-Process -Name $pName -ErrorAction SilentlyContinue)) {
        $prePids["${pName}:$($p.Id)"] = $true
    }
}

$tempPrefix = "phase2-mcp-proxy-$PID-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$stdoutLog = Join-Path $env:TEMP "${tempPrefix}.stdout.log"
$stderrLog = Join-Path $env:TEMP "${tempPrefix}.stderr.log"
$proxyProc = $null
$bootSw = [System.Diagnostics.Stopwatch]::StartNew()

try {
    Write-Host "`n[1/5] Starting mcp-proxy.exe on 127.0.0.1:8788 ..."
    $proxyProc = Start-Process `
        -FilePath $ProxyExe `
        -ArgumentList @('-config', "`"$ConfigPath`"", '-log-level', 'info') `
        -WorkingDirectory $RepoRoot `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru
    $null = $proxyProc.Handle

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $healthOk = $false
    $readyOk = $false
    while ((Get-Date) -lt $deadline) {
        if ($proxyProc.HasExited) {
            [void]$proxyProc.WaitForExit(1000)
            throw "mcp-proxy.exe exited prematurely (code=$($proxyProc.ExitCode))."
        }
        if (-not $healthOk) {
            try {
                $hr = Invoke-HttpRaw -Method 'GET' -Url $HealthUrl -RequestTimeoutMs 2000
                if ($hr.StatusCode -eq 200) {
                    $healthOk = $true
                    Record-Latency -Label '/_healthz' -Ms $bootSw.ElapsedMilliseconds -Detail $hr.Body.Trim()
                }
            } catch { }
        }
        if ($healthOk -and -not $readyOk) {
            try {
                $rr = Invoke-HttpRaw -Method 'GET' -Url $ReadyUrl -RequestTimeoutMs 2000
                if ($rr.StatusCode -eq 200) {
                    $readyOk = $true
                    Record-Latency -Label '/_readyz (node + cbm)' -Ms $bootSw.ElapsedMilliseconds -Detail $rr.Body.Trim()
                    break
                }
            } catch { }
        }
        Start-Sleep -Milliseconds 200
    }
    if (-not $readyOk) {
        throw "Timed out waiting for /_readyz HTTP 200 within ${TimeoutSeconds}s."
    }

    # 2. Initialize + tools/list on BOTH /node/mcp and /cbm/mcp
    Write-Host "`n[2/5] Initializing & listing tools on /node/mcp and /cbm/mcp ..."
    $nodeInit = Invoke-McpRpc -Url $NodeMcpUrl -Method 'initialize' -Params @{
        protocolVersion = '2025-11-25'
        capabilities    = @{}
        clientInfo      = @{ name = 'phase2-e2e'; version = '0.2.0' }
    }
    $nodeProto = [string]$nodeInit.Payload.result.protocolVersion
    Record-Latency -Label 'node initialize' -Ms $nodeInit.ElapsedMs -Detail "proto=$nodeProto"
    [void](Invoke-McpNotification -Url $NodeMcpUrl -Method 'notifications/initialized' -ProtocolVersion $nodeProto)

    $nodeList = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/list' -ProtocolVersion $nodeProto
    $nodeTools = @($nodeList.Payload.result.tools | ForEach-Object { [string]$_.name } | Sort-Object)
    Record-Latency -Label 'node tools/list' -Ms $nodeList.ElapsedMs -Detail "$($nodeTools.Count) tools: $($nodeTools -join ', ')"

    $cbmInit = Invoke-McpRpc -Url $CbmMcpUrl -Method 'initialize' -Params @{
        protocolVersion = '2025-11-25'
        capabilities    = @{}
        clientInfo      = @{ name = 'phase2-e2e'; version = '0.2.0' }
    }
    $cbmProto = [string]$cbmInit.Payload.result.protocolVersion
    Record-Latency -Label 'cbm initialize' -Ms $cbmInit.ElapsedMs -Detail "proto=$cbmProto"
    [void](Invoke-McpNotification -Url $CbmMcpUrl -Method 'notifications/initialized' -ProtocolVersion $cbmProto)

    $cbmList = Invoke-McpRpc -Url $CbmMcpUrl -Method 'tools/list' -ProtocolVersion $cbmProto
    $cbmTools = @($cbmList.Payload.result.tools | ForEach-Object { [string]$_.name } | Sort-Object)
    Record-Latency -Label 'cbm tools/list' -Ms $cbmList.ElapsedMs -Detail "$($cbmTools.Count) tools"

    # Assert CBM search_code is blocked and zero duplicate tool names exist across both servers
    if ($cbmTools -contains 'search_code') {
        throw "FAIL: CBM 'search_code' was NOT blocked by options.toolFilter!"
    }
    $duplicates = @($nodeTools | Where-Object { $cbmTools -contains $_ })
    if ($duplicates.Count -gt 0) {
        throw "FAIL: Duplicate tool names across node and cbm: $($duplicates -join ', ')"
    }
    Write-Host "  [OK] Tool collision check passed: 0 duplicates across $($nodeTools.Count) node + $($cbmTools.Count) cbm = $($nodeTools.Count + $cbmTools.Count) total tools."

    # 3. Real node-core tool calls
    Write-Host "`n[3/5] Executing practical node-core tool calls ..."
    $statusCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'node_status'
        arguments = @{}
    } -ProtocolVersion $nodeProto
    $statusData = (Parse-ToolJsonResult $statusCall.Payload)
    if ($statusData.IsError -or -not $statusData.Data.runtimes.native) {
        throw "node_status failed: $($statusData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: node_status' -Ms $statusCall.ElapsedMs -Detail "docker=$($statusData.Data.runtimes.docker), rg=$($statusData.Data.binaries.rg.available), ast-grep=$($statusData.Data.binaries.ast_grep.available), uv=$($statusData.Data.binaries.uv.available), serena=$($statusData.Data.binaries.serena.available)"

    # Note: git_push defaults to enabled=false, ai_locked=true.
    # Pass enable:["git_push"] to prove ai_locked blocks turning a locked-OFF tool ON.
    $sessCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'session_init'
        arguments = @{
            project_dir = 'packages/shared'
            languages   = @('typescript')
            runtime     = 'docker'
            enable      = @('git_push')
            disable     = @('playwright')
        }
    } -ProtocolVersion $nodeProto
    $sessData = (Parse-ToolJsonResult $sessCall.Payload)
    if ($sessData.IsError) {
        throw "session_init failed: $($sessData.Data | ConvertTo-Json -Compress)"
    }
    if (-not $statusData.Data.runtimes.docker) {
        if ([string]$sessData.Data.effective_runtime -ne 'native' -or [string]::IsNullOrWhiteSpace([string]$sessData.Data.runtime_fallback_warning)) {
            throw "Expected docker->native fallback warning: $($sessData.Data | ConvertTo-Json -Compress)"
        }
    }
    $lockedKeys = @($sessData.Data.locked_overrides_ignored | ForEach-Object { [string]$_.tool_key })
    if ($lockedKeys -notcontains 'git_push') {
        throw "Expected git_push in locked_overrides_ignored: $($sessData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: session_init' -Ms $sessCall.ElapsedMs -Detail "effective=$($sessData.Data.effective_runtime), locked_ignored=$($lockedKeys -join ',')"

    $treeCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'fs_tree'
        arguments = @{ project_dir = 'packages/shared'; max_depth = 3 }
    } -ProtocolVersion $nodeProto
    $treeData = (Parse-ToolJsonResult $treeCall.Payload)
    if ($treeData.IsError -or $treeData.Data.total_entries -lt 1) {
        throw "fs_tree failed: $($treeData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: fs_tree' -Ms $treeCall.ElapsedMs -Detail "entries=$($treeData.Data.total_entries)"

    $textSearch = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'search_code'
        arguments = @{ mode = 'text'; query = 'resolveSessionToolPolicies'; project_dir = 'packages/shared' }
    } -ProtocolVersion $nodeProto
    $textData = (Parse-ToolJsonResult $textSearch.Payload)
    if ($textData.IsError -or @($textData.Data.matches).Count -lt 1) {
        throw "search_code (text) failed: $($textData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: search_code (text/rg)' -Ms $textSearch.ElapsedMs -Detail "matches=$(@($textData.Data.matches).Count)"

    $astSearch = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'search_code'
        arguments = @{
            mode        = 'ast'
            pattern     = 'function $NAME($$$ARGS): $RET { $$$BODY }'
            lang        = 'ts'
            project_dir = 'packages/shared/src'
        }
    } -ProtocolVersion $nodeProto
    $astData = (Parse-ToolJsonResult $astSearch.Payload)
    if ($astData.IsError -or @($astData.Data.matches).Count -lt 1) {
        throw "search_code (ast) failed: $($astData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: search_code (ast-grep)' -Ms $astSearch.ElapsedMs -Detail "matches=$(@($astData.Data.matches).Count)"

    # Safe write + read + replace + SHA256_MISMATCH + replay + IDEMPOTENCY_CONFLICT
    $writeCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'fs_edit_safe'
        arguments = @{
            path       = $TmpSampleRel
            mode       = 'write'
            content    = "phase2-e2e-line-1`nphase2-e2e-target`n"
            request_id = 'e2e-write-1'
        }
    } -ProtocolVersion $nodeProto
    $writeData = (Parse-ToolJsonResult $writeCall.Payload)
    if ($writeData.IsError -or -not $writeData.Data.ok) {
        throw "fs_edit_safe (write) failed: $($writeData.Data | ConvertTo-Json -Compress)"
    }
    $sha1 = [string]$writeData.Data.sha256
    Record-Latency -Label 'node: fs_edit_safe (write)' -Ms $writeCall.ElapsedMs -Detail "sha=$($sha1.Substring(0,8))..."

    $readCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'fs_read'
        arguments = @{ path = $TmpSampleRel }
    } -ProtocolVersion $nodeProto
    $readData = (Parse-ToolJsonResult $readCall.Payload)
    if ($readData.IsError -or [string]$readData.Data.sha256 -ne $sha1) {
        throw "fs_read SHA-256 verification failed: $($readData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: fs_read' -Ms $readCall.ElapsedMs -Detail "bytes=$($readData.Data.size_bytes)"

    $badShaCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'fs_edit_safe'
        arguments = @{
            path            = $TmpSampleRel
            mode            = 'replace'
            search          = 'phase2-e2e-target'
            replace         = 'updated'
            expected_sha256 = ('0' * 64)
            request_id      = 'e2e-bad-sha'
        }
    } -ProtocolVersion $nodeProto
    $badShaData = (Parse-ToolJsonResult $badShaCall.Payload)
    if (-not $badShaData.IsError -or [string]$badShaData.Data.code -ne 'SHA256_MISMATCH') {
        throw "Expected SHA256_MISMATCH, got: $($badShaData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: fs_edit_safe (SHA mismatch)' -Ms $badShaCall.ElapsedMs -Detail "code=$($badShaData.Data.code)"

    $replaceCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'fs_edit_safe'
        arguments = @{
            path            = $TmpSampleRel
            mode            = 'replace'
            search          = 'phase2-e2e-target'
            replace         = 'phase2-e2e-updated'
            expected_sha256 = $sha1
            request_id      = 'e2e-replace-1'
        }
    } -ProtocolVersion $nodeProto
    $replaceData = (Parse-ToolJsonResult $replaceCall.Payload)
    if ($replaceData.IsError -or [bool]$replaceData.Data.replayed) {
        throw "fs_edit_safe (replace) failed: $($replaceData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: fs_edit_safe (replace)' -Ms $replaceCall.ElapsedMs -Detail "sha=$([string]$replaceData.Data.sha256.Substring(0,8))..."

    $replayCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'fs_edit_safe'
        arguments = @{
            path            = $TmpSampleRel
            mode            = 'replace'
            search          = 'phase2-e2e-target'
            replace         = 'phase2-e2e-updated'
            expected_sha256 = $sha1
            request_id      = 'e2e-replace-1'
        }
    } -ProtocolVersion $nodeProto
    $replayData = (Parse-ToolJsonResult $replayCall.Payload)
    if ($replayData.IsError -or -not [bool]$replayData.Data.replayed) {
        throw "Expected idempotent replay=true, got: $($replayData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: fs_edit_safe (replay)' -Ms $replayCall.ElapsedMs -Detail "replayed=true"

    $conflictCall = Invoke-McpRpc -Url $NodeMcpUrl -Method 'tools/call' -Params @{
        name      = 'fs_edit_safe'
        arguments = @{
            path            = $TmpSampleRel
            mode            = 'replace'
            search          = 'phase2-e2e-target'
            replace         = 'CONFLICTING'
            expected_sha256 = $sha1
            request_id      = 'e2e-replace-1'
        }
    } -ProtocolVersion $nodeProto
    $conflictData = (Parse-ToolJsonResult $conflictCall.Payload)
    if (-not $conflictData.IsError -or [string]$conflictData.Data.code -ne 'IDEMPOTENCY_CONFLICT') {
        throw "Expected IDEMPOTENCY_CONFLICT, got: $($conflictData.Data | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'node: fs_edit_safe (idem conflict)' -Ms $conflictCall.ElapsedMs -Detail "code=$($conflictData.Data.code)"

    # 4. Real CBM call
    Write-Host "`n[4/5] Executing real CBM tool call (list_projects) ..."
    $cbmCall = Invoke-McpRpc -Url $CbmMcpUrl -Method 'tools/call' -Params @{
        name      = 'list_projects'
        arguments = @{}
    } -ProtocolVersion $cbmProto
    if ($null -ne $cbmCall.Payload.PSObject.Properties['error']) {
        throw "CBM list_projects returned error: $($cbmCall.Payload.error | ConvertTo-Json -Compress)"
    }
    Record-Latency -Label 'cbm: list_projects' -Ms $cbmCall.ElapsedMs -Detail "ok"
} finally {
    Write-Host "`n[5/5] Cleaning up .tmp-phase2-e2e/ and stopping process tree ..."
    if (Test-Path -LiteralPath $TmpE2eDir) {
        Remove-Item -LiteralPath $TmpE2eDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    $stoppedIds = New-Object System.Collections.Generic.List[int]
    if ($null -ne $proxyProc -and -not $proxyProc.HasExited) {
        foreach ($procId in @(Get-ProcessTreeIds -RootPid $proxyProc.Id)) {
            Stop-ProcessSafe -ProcessId $procId
            $stoppedIds.Add($procId)
        }
        try { [void]$proxyProc.WaitForExit(5000) } catch { }
    }

    Start-Sleep -Milliseconds 1500
    foreach ($pName in @('mcp-proxy', 'codebase-memory-mcp', 'node')) {
        foreach ($p in @(Get-Process -Name $pName -ErrorAction SilentlyContinue)) {
            $key = "${pName}:$($p.Id)"
            if (-not $prePids.ContainsKey($key)) {
                # Only stop lingering node if it's our child? Pre-snapshot ensures only newly spawned processes
                if ($pName -ne 'node') {
                    Write-Host "  Terminating lingering $pName (PID=$($p.Id))"
                    Stop-ProcessSafe -ProcessId ([int]$p.Id)
                    $stoppedIds.Add([int]$p.Id)
                }
            }
        }
    }

    Start-Sleep -Milliseconds 500
    $survivors = @()
    foreach ($pName in @('mcp-proxy', 'codebase-memory-mcp')) {
        foreach ($p in @(Get-Process -Name $pName -ErrorAction SilentlyContinue)) {
            $key = "${pName}:$($p.Id)"
            if (-not $prePids.ContainsKey($key)) {
                $survivors += "$pName(PID=$($p.Id))"
            }
        }
    }

    if (Test-Path -LiteralPath $stderrLog) {
        $errText = (Get-Content -LiteralPath $stderrLog -Raw -ErrorAction SilentlyContinue)
        if (-not [string]::IsNullOrWhiteSpace($errText)) {
            Write-Host "  --- mcp-proxy stderr (tail) ---"
            $lines = @($errText.TrimEnd() -split "`r?`n")
            $startIdx = [Math]::Max(0, $lines.Count - 25)
            for ($idx = $startIdx; $idx -lt $lines.Count; $idx++) {
                Write-Host "    $($lines[$idx])"
            }
        }
    }

    Remove-Item -LiteralPath $stdoutLog, $stderrLog -Force -ErrorAction SilentlyContinue

    if ($survivors.Count -gt 0) {
        Write-Warning "Orphan processes still detected: $($survivors -join ', ')"
    } else {
        Write-Host "  Cleanup OK: stopped PIDs [$($stoppedIds -join ', ')], zero orphans remaining."
    }
}

Write-Host "`nPASS: Phase 2 practical E2E local pipeline test completed cleanly."
exit 0
