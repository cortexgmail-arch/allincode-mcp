#Requires -Version 5.1
<#
.SYNOPSIS
    Phase 0 live smoke test for tbxark/mcp-proxy + codebase-memory-mcp (CBM),
    plus lightweight checks for ripgrep (rg) and ast-grep.

.DESCRIPTION
    1. Validates configs/mcp-proxy.local.json with `mcp-proxy.exe -check-config`.
    2. Starts mcp-proxy.exe bound strictly to 127.0.0.1:8788.
    3. Polls /_healthz and /_readyz until HTTP 200 (with timeout).
    4. Sends MCP JSON-RPC `initialize` over Streamable HTTP and verifies 200 OK,
       capabilities, protocolVersion, and optional Mcp-Session-Id header.
    5. Sends `tools/list` (following nextCursor if paginated) and prints every tool name.
    6. Checks `rg --version` and `tools/bin/ast-grep.exe --version`.
    7. Cleanly terminates mcp-proxy.exe and any spawned child processes in `finally`
       so zero orphan processes remain.
#>

[CmdletBinding()]
param(
    [int]$TimeoutSeconds = 60,
    [string]$ConfigPath = '',
    [string]$BindHost = '127.0.0.1',
    [int]$Port = 0,
    [switch]$ShowToolMetadata
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($BindHost -ne '127.0.0.1' -and $BindHost -ne '::1' -and $BindHost -ne 'localhost') {
    throw "Refusing non-loopback BindHost '$BindHost'. Phase 0 must bind strictly to loopback (127.0.0.1)."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $RepoRoot 'configs\mcp-proxy.local.json'
} else {
    $ConfigPath = (Resolve-Path $ConfigPath).Path
}

$BinDir = Join-Path $RepoRoot 'tools\bin'
$ProxyExe = Join-Path $BinDir 'mcp-proxy.exe'
$AstGrepExe = Join-Path $BinDir 'ast-grep.exe'

foreach ($required in @($ProxyExe, $ConfigPath, $AstGrepExe)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Required file not found: $required"
    }
}

# Read config and verify strictly loopback binding
$cfgObj = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$cfgAddr = [string]$cfgObj.mcpProxy.addr
if ($cfgAddr -notmatch '^(127\.0\.0\.1|\[::1\]|localhost):(\d+)$') {
    throw "Config mcpProxy.addr '$cfgAddr' is not strictly loopback!"
}
$cfgHost = $Matches[1]
$cfgPort = [int]$Matches[2]
$EffectivePort = if ($Port -gt 0) { $Port } else { $cfgPort }
$EffectiveConfigPath = $ConfigPath
$TempConfigPath = $null

$BaseUrl = "http://${BindHost}:${EffectivePort}"
$HealthUrl = "${BaseUrl}/_healthz"
$ReadyUrl = "${BaseUrl}/_readyz"
$McpUrl = "${BaseUrl}/cbm/mcp"

function Invoke-HttpRaw {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Url,
        [hashtable]$Headers = @{},
        [string]$Body = '',
        [int]$RequestTimeoutMs = 15000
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

function Get-HeaderValueCaseInsensitive {
    param(
        [hashtable]$Headers,
        [string]$Name
    )
    foreach ($k in $Headers.Keys) {
        if ($k -ieq $Name) {
            return [string]$Headers[$k]
        }
    }
    return $null
}

function ConvertFrom-McpPayload {
    param(
        [Parameter(Mandatory = $true)][string]$Body,
        [string]$ContentType = ''
    )
    $trimmed = $Body.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) {
        throw "Empty MCP response body."
    }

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

function Get-ProcessTreeIds {
    param([int]$RootPid)
    $result = New-Object System.Collections.Generic.List[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    $seen = New-Object System.Collections.Generic.HashSet[int]

    $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $queue.Enqueue($RootPid)
    [void]$seen.Add($RootPid)

    while ($queue.Count -gt 0) {
        $current = $queue.Dequeue()
        $result.Add($current)
        foreach ($p in $allProcs) {
            if ([int]$p.ParentProcessId -eq $current) {
                $childId = [int]$p.ProcessId
                if ($seen.Add($childId)) {
                    $queue.Enqueue($childId)
                }
            }
        }
    }
    # Reverse so children are stopped before parents
    $arr = $result.ToArray()
    [Array]::Reverse($arr)
    return $arr
}

function Stop-ProcessSafe {
    param([int]$ProcessId)
    $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $proc) {
        try {
            Stop-Process -Id $ProcessId -Force -ErrorAction Stop
        } catch {
            # Process may have exited concurrently between lookup and stop
        }
    }
}

function Test-LoopbackPortFree {
    param(
        [string]$Address,
        [int]$CheckPort
    )
    $ip = if ($Address -eq '::1' -or $Address -eq '[::1]') {
        [System.Net.IPAddress]::IPv6Loopback
    } else {
        [System.Net.IPAddress]::Loopback
    }
    $listener = New-Object System.Net.Sockets.TcpListener($ip, $CheckPort)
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

Write-Host '=== Phase 0 Smoke Test ==='
Write-Host "RepoRoot  : $RepoRoot"
Write-Host "Config    : $ConfigPath"
if ($EffectivePort -ne $cfgPort) {
    Write-Host "Port Ovrd : $EffectivePort (config default is $cfgPort; using temp config copy)"
}
Write-Host "Endpoint  : $McpUrl"

# Step 1: Validate base config with mcp-proxy.exe -check-config
Write-Host "`n[1/6] Validating config with mcp-proxy.exe -check-config ..."
$checkOutput = & $ProxyExe -config $ConfigPath -check-config 2>&1
$checkExit = $LASTEXITCODE
foreach ($line in @($checkOutput)) { Write-Host "  $line" }
if ($checkExit -ne 0) {
    throw "mcp-proxy -check-config failed with exit code $checkExit"
}

# Confirm target loopback port is free before spawning proxy
if (-not (Test-LoopbackPortFree -Address $BindHost -CheckPort $EffectivePort)) {
    throw "Loopback port ${BindHost}:${EffectivePort} is already in use. Free that port or re-run with -Port <free-port> (e.g. -Port 8788)."
}

# Snapshot pre-existing CBM/proxy PIDs so cleanup only touches processes spawned by this run
$preExistingCbmPids = @{}
foreach ($p in @(Get-Process -Name 'codebase-memory-mcp' -ErrorAction SilentlyContinue)) {
    $preExistingCbmPids[[int]$p.Id] = $true
}
$preExistingProxyPids = @{}
foreach ($p in @(Get-Process -Name 'mcp-proxy' -ErrorAction SilentlyContinue)) {
    $preExistingProxyPids[[int]$p.Id] = $true
}

$tempPrefix = "phase0-mcp-proxy-$PID-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$stdoutLog = Join-Path $env:TEMP "${tempPrefix}.stdout.log"
$stderrLog = Join-Path $env:TEMP "${tempPrefix}.stderr.log"
$proxyProc = $null
$sessionId = $null
$startedAt = [System.Diagnostics.Stopwatch]::StartNew()

try {
    if ($EffectivePort -ne $cfgPort -or $BindHost -ne $cfgHost) {
        $TempConfigPath = Join-Path $env:TEMP "${tempPrefix}.config.json"
        $overrideCfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $formattedHost = if ($BindHost -eq '::1') { '[::1]' } else { $BindHost }
        $overrideCfg.mcpProxy.addr = "${formattedHost}:${EffectivePort}"
        $overrideCfg.mcpProxy.baseURL = "http://${formattedHost}:${EffectivePort}"
        $jsonText = $overrideCfg | ConvertTo-Json -Depth 20
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($TempConfigPath, $jsonText, $utf8NoBom)
        $EffectiveConfigPath = $TempConfigPath
    }

    # Step 2: Start mcp-proxy in background
    Write-Host "`n[2/6] Starting mcp-proxy.exe on ${BindHost}:${EffectivePort} ..."
    $proxyArgs = @('-config', "`"$EffectiveConfigPath`"", '-log-level', 'info')
    $proxyProc = Start-Process `
        -FilePath $ProxyExe `
        -ArgumentList $proxyArgs `
        -WorkingDirectory $RepoRoot `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru
    # Touch .Handle immediately so PS 5.1 retains ExitCode after termination
    $null = $proxyProc.Handle

    Write-Host "  Started mcp-proxy.exe (PID=$($proxyProc.Id))"

    # Step 3: Wait until /_healthz and /_readyz return 200 OK
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $healthOk = $false
    $readyOk = $false
    $healthMs = -1
    $readyMs = -1
    $lastReadyBody = ''

    while ((Get-Date) -lt $deadline) {
        if ($proxyProc.HasExited) {
            [void]$proxyProc.WaitForExit(1000)
            $codeDisplay = if ($null -ne $proxyProc.ExitCode) { $proxyProc.ExitCode } else { 'unknown' }
            throw "mcp-proxy.exe exited prematurely with exit code $codeDisplay."
        }

        if (-not $healthOk) {
            try {
                $hr = Invoke-HttpRaw -Method 'GET' -Url $HealthUrl -RequestTimeoutMs 2000
                if ($hr.StatusCode -eq 200) {
                    $hJson = $hr.Body | ConvertFrom-Json
                    if ([string]$hJson.name -ne [string]$cfgObj.mcpProxy.name) {
                        throw "Unexpected server at $HealthUrl : $($hr.Body.Trim())"
                    }
                    $healthOk = $true
                    $healthMs = $startedAt.ElapsedMilliseconds
                    Write-Host "  /_healthz -> HTTP 200 (${healthMs}ms): $($hr.Body.Trim())"
                }
            } catch {
                if ($_.Exception.Message -like 'Unexpected server at*') { throw }
                # Server socket not listening yet
            }
        }

        if ($healthOk -and -not $readyOk) {
            try {
                $rr = Invoke-HttpRaw -Method 'GET' -Url $ReadyUrl -RequestTimeoutMs 2000
                $lastReadyBody = $rr.Body.Trim()
                if ($rr.StatusCode -eq 200) {
                    $readyOk = $true
                    $readyMs = $startedAt.ElapsedMilliseconds
                    Write-Host "  /_readyz  -> HTTP 200 (${readyMs}ms): $lastReadyBody"
                    break
                }
            } catch {
                # Retry until deadline
            }
        }

        Start-Sleep -Milliseconds 200
    }

    if (-not $healthOk) {
        throw "Timed out waiting for /_healthz within ${TimeoutSeconds}s."
    }
    if (-not $readyOk) {
        throw "Timed out waiting for /_readyz HTTP 200 within ${TimeoutSeconds}s. Last body: $lastReadyBody"
    }

    # Step 3: Send MCP JSON-RPC initialize
    Write-Host "`n[3/6] Sending MCP JSON-RPC initialize to $McpUrl ..."
    $initHeaders = @{
        'Content-Type' = 'application/json'
        'Accept'       = 'application/json, text/event-stream'
    }
    $initPayload = @{
        jsonrpc = '2.0'
        id      = 1
        method  = 'initialize'
        params  = @{
            protocolVersion = '2025-11-25'
            capabilities    = @{}
            clientInfo      = @{
                name    = 'phase0-smoke-test'
                version = '0.1.0'
            }
        }
    } | ConvertTo-Json -Depth 10 -Compress

    $initSw = [System.Diagnostics.Stopwatch]::StartNew()
    $initResp = Invoke-HttpRaw -Method 'POST' -Url $McpUrl -Headers $initHeaders -Body $initPayload -RequestTimeoutMs 15000
    $initSw.Stop()

    Write-Host "  HTTP Status     : $($initResp.StatusCode) ($($initSw.ElapsedMilliseconds)ms)"
    Write-Host "  Content-Type    : $($initResp.ContentType)"
    $sessionId = Get-HeaderValueCaseInsensitive -Headers $initResp.Headers -Name 'Mcp-Session-Id'
    if ([string]::IsNullOrEmpty($sessionId)) {
        Write-Host '  Mcp-Session-Id  : (none returned - stateless Streamable HTTP mode)'
    } else {
        Write-Host "  Mcp-Session-Id  : $sessionId"
    }

    if ($initResp.StatusCode -ne 200) {
        throw "initialize returned HTTP $($initResp.StatusCode): $($initResp.Body)"
    }

    $initJson = ConvertFrom-McpPayload -Body $initResp.Body -ContentType $initResp.ContentType
    if ($null -ne $initJson.PSObject.Properties['error']) {
        throw "initialize returned JSON-RPC error: $($initJson.error | ConvertTo-Json -Compress)"
    }
    if ($null -eq $initJson.PSObject.Properties['result'] -or $null -eq $initJson.result.PSObject.Properties['capabilities']) {
        throw "initialize response missing result.capabilities: $($initResp.Body)"
    }

    Write-Host "  protocolVersion : $($initJson.result.protocolVersion)"
    Write-Host "  serverInfo      : $($initJson.result.serverInfo.name) v$($initJson.result.serverInfo.version)"
    Write-Host "  capabilities    : $($initJson.result.capabilities | ConvertTo-Json -Depth 10 -Compress)"

    $commonHeaders = @{
        'Content-Type' = 'application/json'
        'Accept'       = 'application/json, text/event-stream'
    }
    if (-not [string]::IsNullOrEmpty($sessionId)) {
        $commonHeaders['Mcp-Session-Id'] = $sessionId
    }
    if (-not [string]::IsNullOrEmpty([string]$initJson.result.protocolVersion)) {
        $commonHeaders['MCP-Protocol-Version'] = [string]$initJson.result.protocolVersion
    }

    # Best-effort notifications/initialized per MCP lifecycle
    $notifPayload = @{
        jsonrpc = '2.0'
        method  = 'notifications/initialized'
    } | ConvertTo-Json -Compress
    $notifResp = Invoke-HttpRaw -Method 'POST' -Url $McpUrl -Headers $commonHeaders -Body $notifPayload -RequestTimeoutMs 5000
    Write-Host "  initialized notif: HTTP $($notifResp.StatusCode)"

    # Step 4: Send tools/list (handle pagination if nextCursor is returned)
    Write-Host "`n[4/6] Sending MCP JSON-RPC tools/list ..."
    $allTools = New-Object System.Collections.Generic.List[object]
    $cursor = $null
    $reqId = 2
    $pageCount = 0

    do {
        $pageCount++
        $paramsObj = @{}
        if (-not [string]::IsNullOrEmpty($cursor)) {
            $paramsObj['cursor'] = $cursor
        }
        $listPayload = @{
            jsonrpc = '2.0'
            id      = $reqId
            method  = 'tools/list'
            params  = $paramsObj
        } | ConvertTo-Json -Depth 5 -Compress
        $reqId++

        $listSw = [System.Diagnostics.Stopwatch]::StartNew()
        $listResp = Invoke-HttpRaw -Method 'POST' -Url $McpUrl -Headers $commonHeaders -Body $listPayload -RequestTimeoutMs 15000
        $listSw.Stop()

        if ($listResp.StatusCode -ne 200) {
            throw "tools/list returned HTTP $($listResp.StatusCode): $($listResp.Body)"
        }

        $listJson = ConvertFrom-McpPayload -Body $listResp.Body -ContentType $listResp.ContentType
        if ($null -ne $listJson.PSObject.Properties['error']) {
            throw "tools/list returned JSON-RPC error: $($listJson.error | ConvertTo-Json -Compress)"
        }

        $pageTools = @($listJson.result.tools)
        foreach ($t in $pageTools) {
            $allTools.Add($t)
        }

        $cursor = $null
        if ($null -ne $listJson.result.PSObject.Properties['nextCursor']) {
            $cursor = [string]$listJson.result.nextCursor
        }
        Write-Host "  Page $pageCount -> $($pageTools.Count) tools ($($listSw.ElapsedMilliseconds)ms)"
    } while (-not [string]::IsNullOrEmpty($cursor))

    if ($allTools.Count -eq 0) {
        throw "tools/list returned 0 tools!"
    }

    Write-Host "  Total CBM tools exposed: $($allTools.Count)"
    $sortedTools = @($allTools | Sort-Object { [string]$_.name })
    $i = 1
    foreach ($tool in $sortedTools) {
        $name = [string]$tool.name
        if ($ShowToolMetadata) {
            $ro = 'n/a'
            if ($null -ne $tool.PSObject.Properties['annotations'] -and $null -ne $tool.annotations) {
                if ($null -ne $tool.annotations.PSObject.Properties['readOnlyHint']) {
                    $ro = [string]$tool.annotations.readOnlyHint
                }
            }
            $desc = ''
            if ($null -ne $tool.PSObject.Properties['description'] -and -not [string]::IsNullOrEmpty([string]$tool.description)) {
                $desc = ([string]$tool.description -replace '\s+', ' ').Trim()
                if ($desc.Length -gt 100) { $desc = $desc.Substring(0, 97) + '...' }
            }
            Write-Host ("    {0,2}. {1,-24} [readOnlyHint={2,-5}] {3}" -f $i, $name, $ro, $desc)
        } else {
            Write-Host ("    {0,2}. {1}" -f $i, $name)
        }
        $i++
    }

    # Step 5: Lightweight rg and ast-grep checks
    Write-Host "`n[5/6] Checking rg and ast-grep versions ..."
    $rgCmd = Get-Command 'rg' -ErrorAction Stop
    $rgVer = @(& $rgCmd.Source --version 2>&1)
    if ($LASTEXITCODE -ne 0) {
        throw "rg --version exited with code $LASTEXITCODE"
    }
    Write-Host "  rg       : $($rgVer[0]) ($($rgCmd.Source))"

    $agSw = [System.Diagnostics.Stopwatch]::StartNew()
    $agVer = @(& $AstGrepExe --version 2>&1)
    $agSw.Stop()
    if ($LASTEXITCODE -ne 0) {
        throw "ast-grep --version exited with code $LASTEXITCODE"
    }
    Write-Host "  ast-grep : $($agVer[0]) ($AstGrepExe, $($agSw.ElapsedMilliseconds)ms)"
} finally {
    Write-Host "`n[6/6] Stopping background mcp-proxy.exe and child processes ..."
    $stoppedIds = New-Object System.Collections.Generic.List[int]

    if ($null -ne $proxyProc -and -not $proxyProc.HasExited) {
        $treeIds = @(Get-ProcessTreeIds -RootPid $proxyProc.Id)
        foreach ($procId in $treeIds) {
            Stop-ProcessSafe -ProcessId $procId
            $stoppedIds.Add($procId)
        }
        try {
            [void]$proxyProc.WaitForExit(5000)
        } catch {
            # Already terminated
        }
    }

    # Give any session-managed CBM coordination daemon a brief moment to self-exit
    Start-Sleep -Milliseconds 1500

    # Clean up any leftover newly-spawned codebase-memory-mcp / mcp-proxy processes from this run
    foreach ($procName in @('mcp-proxy', 'codebase-memory-mcp')) {
        $preMap = if ($procName -eq 'mcp-proxy') { $preExistingProxyPids } else { $preExistingCbmPids }
        foreach ($p in @(Get-Process -Name $procName -ErrorAction SilentlyContinue)) {
            $procId = [int]$p.Id
            if (-not $preMap.ContainsKey($procId)) {
                Write-Host "  Terminating lingering $procName (PID=$procId)"
                Stop-ProcessSafe -ProcessId $procId
                $stoppedIds.Add($procId)
            }
        }
    }

    # Brief wait and verify zero orphan processes remain from this run
    Start-Sleep -Milliseconds 500
    $survivors = @()
    foreach ($procName in @('mcp-proxy', 'codebase-memory-mcp')) {
        $preMap = if ($procName -eq 'mcp-proxy') { $preExistingProxyPids } else { $preExistingCbmPids }
        foreach ($p in @(Get-Process -Name $procName -ErrorAction SilentlyContinue)) {
            $procId = [int]$p.Id
            if (-not $preMap.ContainsKey($procId)) {
                $survivors += "$procName(PID=$procId)"
            }
        }
    }

    # Surface proxy logs briefly if something failed or for diagnostics
    if (Test-Path -LiteralPath $stderrLog) {
        $errText = (Get-Content -LiteralPath $stderrLog -Raw -ErrorAction SilentlyContinue)
        if (-not [string]::IsNullOrWhiteSpace($errText)) {
            Write-Host "  --- mcp-proxy stderr (tail) ---"
            $lines = @($errText.TrimEnd() -split "`r?`n")
            $startIdx = [Math]::Max(0, $lines.Count - 20)
            for ($idx = $startIdx; $idx -lt $lines.Count; $idx++) {
                Write-Host "    $($lines[$idx])"
            }
        }
    }
    if (Test-Path -LiteralPath $stdoutLog) {
        $outText = (Get-Content -LiteralPath $stdoutLog -Raw -ErrorAction SilentlyContinue)
        if (-not [string]::IsNullOrWhiteSpace($outText)) {
            Write-Host "  --- mcp-proxy stdout (tail) ---"
            $lines = @($outText.TrimEnd() -split "`r?`n")
            $startIdx = [Math]::Max(0, $lines.Count - 20)
            for ($idx = $startIdx; $idx -lt $lines.Count; $idx++) {
                Write-Host "    $($lines[$idx])"
            }
        }
    }

    Remove-Item -LiteralPath $stdoutLog, $stderrLog -Force -ErrorAction SilentlyContinue
    if ($null -ne $TempConfigPath) {
        Remove-Item -LiteralPath $TempConfigPath -Force -ErrorAction SilentlyContinue
    }

    if ($survivors.Count -gt 0) {
        Write-Warning "Orphan processes still detected: $($survivors -join ', ')"
    } else {
        Write-Host "  Cleanup OK: stopped PIDs [$($stoppedIds -join ', ')], zero orphans remaining."
    }
}

Write-Host "`nPASS: Phase 0 smoke test completed cleanly."
exit 0
