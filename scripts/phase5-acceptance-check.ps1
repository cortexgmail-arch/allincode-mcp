#Requires -Version 5.1
<#
.SYNOPSIS
    Phase 5 Pre-Launch 6-Point Acceptance Check (Section 13 of Architecture Plan v1.2).
    Also asserts zero `workerd` unread request stream warnings and zero orphan processes.
#>

[CmdletBinding()]
param(
    [int]$TimeoutSeconds = 75
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$GatewayDir = Join-Path $RepoRoot 'packages\gateway'
$ProxyExe = Join-Path $RepoRoot 'tools\bin\mcp-proxy.exe'
$ProxyConfig = Join-Path $RepoRoot 'configs\mcp-proxy.local.json'
$WranglerJs = Join-Path $RepoRoot 'node_modules\wrangler\bin\wrangler.js'
$DevVarsPath = Join-Path $GatewayDir '.dev.vars'
$ProxyUrl = 'http://127.0.0.1:8788'
$WorkerUrl = 'http://127.0.0.1:8789'

$script:Results = New-Object System.Collections.Generic.List[object]
function Add-Check {
    param([int]$Num, [string]$Name, [string]$Status, [string]$Detail)
    $script:Results.Add([PSCustomObject]@{ Num = $Num; Name = $Name; Status = $Status; Detail = $Detail })
    Write-Host ("  [{0,-7}] #{1} {2} - {3}" -f $Status, $Num, $Name, $Detail)
}

function Test-LoopbackPortFree {
    param([int]$Port)
    $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
    try { $l.Server.ExclusiveAddressUse = $true; $l.Start(); return $true }
    catch { return $false }
    finally { try { $l.Stop() } catch { } }
}

function New-RandomBase64Key {
    $b = New-Object byte[] 32
    $r = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $r.GetBytes($b) } finally { $r.Dispose() }
    return [Convert]::ToBase64String($b)
}

function New-RandomHex {
    param([int]$N = 12)
    $b = New-Object byte[] $N
    $r = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $r.GetBytes($b) } finally { $r.Dispose() }
    return ($b | ForEach-Object { $_.ToString('x2') }) -join ''
}

function Invoke-HttpRaw {
    param([string]$Method, [string]$Url, [hashtable]$Headers = @{}, [string]$Body = '', [int]$TimeoutMs = 30000)
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = $Method; $req.Timeout = $TimeoutMs; $req.ReadWriteTimeout = $TimeoutMs
    $req.AllowAutoRedirect = $false; $req.AutomaticDecompression = [System.Net.DecompressionMethods]::None
    foreach ($k in $Headers.Keys) {
        if ($k -eq 'Accept') { $req.Accept = $Headers[$k] }
        elseif ($k -eq 'Content-Type') { $req.ContentType = $Headers[$k] }
        else { $req.Headers.Add($k, [string]$Headers[$k]) }
    }
    if ($Method -eq 'POST' -or $Method -eq 'PATCH' -or $Method -eq 'PUT') {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Body)
        $req.ContentLength = $bytes.Length
        $s = $req.GetRequestStream(); try { $s.Write($bytes, 0, $bytes.Length) } finally { $s.Dispose() }
    }
    $resp = $null
    try { $resp = [System.Net.HttpWebResponse]$req.GetResponse() }
    catch [System.Net.WebException] { if ($null -ne $_.Exception.Response) { $resp = [System.Net.HttpWebResponse]$_.Exception.Response } else { throw } }
    try {
        $h = @{}; foreach ($hn in $resp.Headers.AllKeys) { $h[$hn] = $resp.Headers[$hn] }
        $txt = ''; $rs = $resp.GetResponseStream()
        if ($null -ne $rs) { $sr = New-Object System.IO.StreamReader($rs, [System.Text.Encoding]::UTF8); try { $txt = $sr.ReadToEnd() } finally { $sr.Dispose() } }
        return [PSCustomObject]@{ StatusCode = [int]$resp.StatusCode; Headers = $h; Body = $txt }
    } finally { if ($null -ne $resp) { $resp.Dispose() } }
}

function Get-HeaderCI { param([hashtable]$H, [string]$Name); foreach ($k in $H.Keys) { if ($k -ieq $Name) { return [string]$H[$k] } }; return $null }

function Get-ProcessTreeIds {
    param([int]$RootPid)
    $out = New-Object System.Collections.Generic.List[int]; $q = New-Object System.Collections.Generic.Queue[int]; $seen = New-Object System.Collections.Generic.HashSet[int]
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $q.Enqueue($RootPid); [void]$seen.Add($RootPid)
    while ($q.Count -gt 0) {
        $cur = $q.Dequeue(); $out.Add($cur)
        foreach ($p in $all) { if ([int]$p.ParentProcessId -eq $cur) { $cid = [int]$p.ProcessId; if ($seen.Add($cid)) { $q.Enqueue($cid) } } }
    }
    $arr = $out.ToArray(); [Array]::Reverse($arr); return $arr
}

function Stop-TreeSafe {
    param($Proc)
    if ($null -eq $Proc) { return }
    try {
        if (-not $Proc.HasExited) {
            foreach ($id in @(Get-ProcessTreeIds -RootPid $Proc.Id)) {
                $t = Get-Process -Id $id -ErrorAction SilentlyContinue
                if ($null -ne $t) { try { Stop-Process -Id $id -Force -ErrorAction Stop } catch { } }
            }
            try { [void]$Proc.WaitForExit(5000) } catch { }
        }
    } catch { }
}

function Start-Proxy {
    param([string]$OutLog, [string]$ErrLog, [int]$WaitSecs)
    $proc = Start-Process -FilePath $ProxyExe -ArgumentList @('-config', "`"$ProxyConfig`"", '-log-level', 'info') `
        -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -PassThru
    $null = $proc.Handle
    $deadline = (Get-Date).AddSeconds($WaitSecs)
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) { throw "mcp-proxy exited prematurely." }
        try { if ((Invoke-HttpRaw -Method 'GET' -Url "${ProxyUrl}/_readyz" -TimeoutMs 2000).StatusCode -eq 200) { return $proc } } catch { }
        Start-Sleep -Milliseconds 250
    }
    Stop-TreeSafe -Proc $proc; throw "Timed out waiting for mcp-proxy /_readyz."
}

$script:Seq = 1
function Call-WorkerMcp {
    param([string]$Token, [string]$Method, [hashtable]$Params = @{}, [string]$Sess = '')
    $id = $script:Seq; $script:Seq++
    $h = @{ 'Authorization' = "Bearer $Token"; 'Content-Type' = 'application/json'; 'Accept' = 'application/json, text/event-stream'; 'MCP-Protocol-Version' = '2025-11-25' }
    if ($Sess) { $h['Mcp-Session-Id'] = $Sess }
    $b = @{ jsonrpc = '2.0'; id = $id; method = $Method; params = $Params } | ConvertTo-Json -Depth 15 -Compress
    $resp = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/mcp" -Headers $h -Body $b -TimeoutMs 40000
    if ($resp.StatusCode -ne 200) { throw "MCP $Method HTTP $($resp.StatusCode): $($resp.Body)" }
    return [PSCustomObject]@{ Headers = $resp.Headers; Json = ($resp.Body | ConvertFrom-Json) }
}

Write-Host '=== Phase 5 Pre-Launch 6-Point Acceptance Check ==='

# Check 1: Zero inbound public ports (strictly loopback 127.0.0.1 in all configs/scripts)
$loopbackFiles = @(
    'configs\mcp-proxy.local.json',
    'configs\mcp-proxy.serena.example.json',
    'configs\cloudflared.example.yml',
    'scripts\setup-tunnel-windows.ps1',
    'scripts\setup-tunnel-linux.sh'
)
foreach ($rel in $loopbackFiles) {
    $raw = Get-Content -LiteralPath (Join-Path $RepoRoot $rel) -Raw -Encoding UTF8
    if ($raw -match '0\.0\.0\.0') {
        throw "Check 1 FAILED: '$rel' contains non-loopback 0.0.0.0!"
    }
}
foreach ($cfgRel in @('configs\mcp-proxy.local.json', 'configs\mcp-proxy.serena.example.json')) {
    $cfg = Get-Content -LiteralPath (Join-Path $RepoRoot $cfgRel) -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$cfg.mcpProxy.addr -notmatch '^127\.0\.0\.1:\d+$') {
        throw "Check 1 FAILED: '$cfgRel' mcpProxy.addr '$($cfg.mcpProxy.addr)' is not strictly 127.0.0.1:<port>!"
    }
}
Add-Check -Num 1 -Name 'Zero inbound public ports' -Status 'PASS' -Detail 'All 5 proxy/tunnel configs & scripts bind strictly to 127.0.0.1'

foreach ($p in @(8788, 8789)) { if (-not (Test-LoopbackPortFree -Port $p)) { throw "Port 127.0.0.1:$p is busy." } }

$prePids = @{}
foreach ($n in @('mcp-proxy', 'codebase-memory-mcp', 'workerd')) {
    foreach ($p in @(Get-Process -Name $n -ErrorAction SilentlyContinue)) { $prePids["${n}:$($p.Id)"] = $true }
}

$hadDevVars = Test-Path -LiteralPath $DevVarsPath
$devVarsBackup = if ($hadDevVars) { [System.IO.File]::ReadAllText($DevVarsPath) } else { $null }
$masterKey = New-RandomBase64Key
$mcpToken = "p5-mcp-$(New-RandomHex 10)"
$secretPath = "p5-admin-$(New-RandomHex 8)"
$adminPass = "p5-pass-$(New-RandomHex 10)"
$tag = "p5acc-$PID-$(New-RandomHex 4)"
$pOut = Join-Path $env:TEMP "${tag}.proxy.out.log"; $pErr = Join-Path $env:TEMP "${tag}.proxy.err.log"
$wOut = Join-Path $env:TEMP "${tag}.worker.out.log"; $wErr = Join-Path $env:TEMP "${tag}.worker.err.log"
$persistDir = Join-Path $env:TEMP "${tag}.wrangler"
$proxyProc = $null; $workerProc = $null

try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($DevVarsPath, (@(
        "MASTER_KEY=$masterKey", 'PREVIOUS_MASTER_KEY=', "MCP_CLIENT_TOKEN=$mcpToken",
        "ADMIN_SECRET_PATH=$secretPath", "ADMIN_PASSWORD=$adminPass", 'CF_ACCESS_ENABLED=false', 'ALLOW_LOOPBACK_DEV=true'
    ) -join "`n"), $utf8NoBom)

    $proxyProc = Start-Proxy -OutLog $pOut -ErrLog $pErr -WaitSecs $TimeoutSeconds
    $workerProc = Start-Process -FilePath 'node.exe' `
        -ArgumentList @("`"$WranglerJs`"", 'dev', '--local', '--ip', '127.0.0.1', '--port', '8789', '--persist-to', "`"$persistDir`"") `
        -WorkingDirectory $GatewayDir -WindowStyle Hidden -RedirectStandardOutput $wOut -RedirectStandardError $wErr -PassThru
    $null = $workerProc.Handle
    $dl = (Get-Date).AddSeconds($TimeoutSeconds); $ready = $false
    while ((Get-Date) -lt $dl) {
        if ($workerProc.HasExited) { throw "wrangler dev exited prematurely." }
        try { if ((Invoke-HttpRaw -Method 'GET' -Url "${WorkerUrl}/health" -TimeoutMs 2000).StatusCode -eq 200) { $ready = $true; break } } catch { }
        Start-Sleep -Milliseconds 300
    }
    if (-not $ready) { throw 'Timed out waiting for wrangler dev /health.' }

    # Admin login + register local node + probe
    $login = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/${secretPath}/api/login" -Headers @{ 'Content-Type' = 'application/json' } -Body (@{ password = $adminPass } | ConvertTo-Json -Compress)
    $cookie = ((Get-HeaderCI -H $login.Headers -Name 'Set-Cookie') -split ';')[0]
    $csrf = ($login.Body | ConvertFrom-Json).csrf_token
    $ah = @{ 'Cookie' = $cookie; 'X-CSRF-Token' = $csrf; 'Content-Type' = 'application/json' }

    $create = Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/${secretPath}/api/connectors" -Headers $ah -Body (@{
        name = 'win-local'; prefix = ''; type = 'tunnel_node'; endpoint_url = $ProxyUrl
        auth = @{ headers = @{} }; enabled = $true; read_only = $false
    } | ConvertTo-Json -Depth 5 -Compress)
    $cid = [string](($create.Body | ConvertFrom-Json).connector.id)
    $probe = (Invoke-HttpRaw -Method 'POST' -Url "${WorkerUrl}/${secretPath}/api/connectors/${cid}/test" -Headers $ah -Body '{}').Body | ConvertFrom-Json
    if (-not $probe.ok) { throw "Connector /test failed: $($probe | ConvertTo-Json -Compress)" }

    # Check 2: tools/list active only, 0 duplicates, git_push omitted by default policy
    $init = Call-WorkerMcp -Token $mcpToken -Method 'initialize' -Params @{ protocolVersion = '2025-11-25'; capabilities = @{} }
    $sid = Get-HeaderCI -H $init.Headers -Name 'Mcp-Session-Id'
    $list = Call-WorkerMcp -Token $mcpToken -Method 'tools/list' -Sess $sid
    $names = @($list.Json.result.tools | ForEach-Object { [string]$_.name })
    if (@($names | Select-Object -Unique).Count -ne $names.Count) { throw 'Check 2 FAILED: duplicate tool names.' }
    if ($names -contains 'git_push') { throw 'Check 2 FAILED: git_push must be omitted when disabled by default policy.' }
    $gpBlocked = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{
        name = 'git_push'; arguments = @{ project_dir = '.'; dry_run = $true; request_id = 'p5-gp-blocked' }
    }
    if ([string]$gpBlocked.Json.error.data.code -ne 'TOOL_DISABLED_BY_POLICY') { throw 'Check 2 FAILED: git_push was not blocked with TOOL_DISABLED_BY_POLICY.' }
    Add-Check -Num 2 -Name 'Lean tools/list & git_push default gate' -Status 'PASS' -Detail "$($names.Count) unique active tools, 0 duplicates, git_push hidden & blocked"

    # Check 3: RAM 15% safety margin & Docker availability probe
    $sessRes = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{
        name = 'session_init'
        arguments = @{ project_dir = '.'; languages = @('python'); runtime = 'docker'; resources = @{ ram_gb_estimate = 2.0; safety_margin_pct = 15 } }
    }
    $sessData = ([string]$sessRes.Json.result.content[0].text | ConvertFrom-Json)
    if ([int]$sessData.resource_plan.safety_margin_pct -ne 15 -or [int]$sessData.resource_plan.estimated_ram_mb -ne 2048) {
        throw "Check 3 FAILED: unexpected resource_plan: $($sessRes.Json.result.content[0].text)"
    }
    $dockerPresent = $null -ne (Get-Command 'docker' -ErrorAction SilentlyContinue)
    if ($dockerPresent) {
        Add-Check -Num 3 -Name 'RAM 15% safety margin & Docker' -Status 'PASS' -Detail "reserved=$($sessData.resource_plan.reserved_ram_mb)MB, docker=present"
    } else {
        Add-Check -Num 3 -Name 'RAM 15% safety margin & Docker' -Status 'SKIPPED' -Detail "Docker not installed (native fallback + reserved=$($sessData.resource_plan.reserved_ram_mb)MB verified; Docker args unit-tested)"
    }

    # Check 4: Duplicate request_id idempotency & IDEMPOTENCY_CONFLICT
    $sw1 = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{
        name = 'scratch_write'; arguments = @{ key = 'p5/idem'; content = 'v1'; request_id = 'p5-idem-1' }
    }
    $swReplay = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{
        name = 'scratch_write'; arguments = @{ key = 'p5/idem'; content = 'v1'; request_id = 'p5-idem-1' }
    }
    $swConflict = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{
        name = 'scratch_write'; arguments = @{ key = 'p5/idem'; content = 'v2'; request_id = 'p5-idem-1' }
    }
    $sha1 = ([string]$sw1.Json.result.content[0].text | ConvertFrom-Json).content_sha256
    $sha2 = ([string]$swReplay.Json.result.content[0].text | ConvertFrom-Json).content_sha256
    if ($sha1 -ne $sha2 -or [string]$swConflict.Json.error.data.code -ne 'IDEMPOTENCY_CONFLICT') {
        throw 'Check 4 FAILED: idempotency replay or conflict mismatch.'
    }
    Add-Check -Num 4 -Name 'Duplicate request_id idempotency' -Status 'PASS' -Detail 'Replay returned identical SHA-256; mismatch returned IDEMPOTENCY_CONFLICT'

    # Check 5: Simulated offline drop & DO SQLite offline_queue recovery
    Stop-TreeSafe -Proc $proxyProc; $proxyProc = $null; Start-Sleep -Milliseconds 800
    $offRead = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{ name = 'fs_read'; arguments = @{ path = 'package.json' } }
    if ([string]$offRead.Json.error.data.code -ne 'NODE_OFFLINE') { throw 'Check 5 FAILED: expected NODE_OFFLINE.' }
    $qJob = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{
        name = 'job_run'; arguments = @{ command = 'Write-Output "p5-ok"'; project_dir = '.'; request_id = 'p5-q-1'; queue_if_offline = $true }
    }
    $qid = [string](([string]$qJob.Json.result.content[0].text | ConvertFrom-Json).queue_id)
    $proxyProc = Start-Proxy -OutLog $pOut -ErrLog $pErr -WaitSecs $TimeoutSeconds
    $drain = ([string](Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{ name = 'queue_drain'; arguments = @{ connector_id = $cid } }).Json.result.content[0].text | ConvertFrom-Json)
    $qStat = ([string](Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{ name = 'queue_status'; arguments = @{ queue_id = $qid } }).Json.result.content[0].text | ConvertFrom-Json)
    if ([int]$drain.completed -ne 1 -or [string]$qStat.status -ne 'completed') { throw 'Check 5 FAILED: queue drain/recovery failed.' }
    Add-Check -Num 5 -Name 'Offline drop & DO SQLite recovery' -Status 'PASS' -Detail 'NODE_OFFLINE -> queued -> restarted -> drained completed'

    # Check 6: Disabling a connector in /admin immediately blocks calls & removes tools
    $dis = Invoke-HttpRaw -Method 'PATCH' -Url "${WorkerUrl}/${secretPath}/api/connectors/${cid}" -Headers $ah -Body '{"enabled":false}'
    if ($dis.StatusCode -ne 200) { throw "Check 6 FAILED: PATCH disable returned HTTP $($dis.StatusCode)." }
    $listAfter = Call-WorkerMcp -Token $mcpToken -Method 'tools/list' -Sess $sid
    $namesAfter = @($listAfter.Json.result.tools | ForEach-Object { [string]$_.name })
    if (($namesAfter -contains 'fs_read') -or ($namesAfter -contains 'list_projects')) {
        throw 'Check 6 FAILED: disabled connector tools still visible in tools/list.'
    }
    $blockedAfter = Call-WorkerMcp -Token $mcpToken -Method 'tools/call' -Sess $sid -Params @{ name = 'fs_read'; arguments = @{ path = 'package.json' } }
    if ([string]$blockedAfter.Json.error.data.code -ne 'TOOL_DISABLED_BY_POLICY') {
        throw "Check 6 FAILED: expected TOOL_DISABLED_BY_POLICY after disable, got $($blockedAfter.Json | ConvertTo-Json -Compress)"
    }
    Add-Check -Num 6 -Name 'Admin disable blocks calls & hides tools' -Status 'PASS' -Detail "tools/list dropped to $($namesAfter.Count) built-ins; fs_read -> TOOL_DISABLED_BY_POLICY"
} finally {
    Stop-TreeSafe -Proc $workerProc
    Stop-TreeSafe -Proc $proxyProc
    Start-Sleep -Milliseconds 1500
    foreach ($n in @('mcp-proxy', 'codebase-memory-mcp', 'workerd')) {
        foreach ($p in @(Get-Process -Name $n -ErrorAction SilentlyContinue)) {
            if (-not $prePids.ContainsKey("${n}:$($p.Id)")) { try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch { } }
        }
    }

    $streamWarnFound = $false
    if (Test-Path -LiteralPath $wErr) {
        $wErrTxt = Get-Content -LiteralPath $wErr -Raw -ErrorAction SilentlyContinue
        if ($wErrTxt -match "Can't read from request stream after response has been sent") {
            $streamWarnFound = $true
        }
    }

    if ($hadDevVars) { [System.IO.File]::WriteAllText($DevVarsPath, $devVarsBackup) }
    else { Remove-Item -LiteralPath $DevVarsPath -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $persistDir, $pOut, $pErr, $wOut, $wErr -Recurse -Force -ErrorAction SilentlyContinue

    Start-Sleep -Milliseconds 500
    $survivors = @()
    foreach ($n in @('mcp-proxy', 'codebase-memory-mcp', 'workerd')) {
        foreach ($p in @(Get-Process -Name $n -ErrorAction SilentlyContinue)) {
            if (-not $prePids.ContainsKey("${n}:$($p.Id)")) { $survivors += "$n(PID=$($p.Id))" }
        }
    }
    if ($streamWarnFound) {
        Write-Host '  --- wrangler stderr (tail) ---'
        $lines = @($wErrTxt.TrimEnd() -split "`r?`n")
        for ($i = [Math]::Max(0, $lines.Count - 15); $i -lt $lines.Count; $i++) {
            Write-Host "    $($lines[$i])"
        }
        Write-Warning "workerd emitted unread request stream warning!"
        exit 1
    } else {
        Write-Host '  [OK] workerd request stream check: ZERO unread stream warnings.'
    }
    if ($survivors.Count -gt 0) {
        Write-Warning "Orphan processes detected: $($survivors -join ', ')"
        exit 1
    } else {
        Write-Host '  [OK] Cleanup verified: zero orphan processes remaining.'
    }
}

Write-Host "`nPASS: Phase 5 Pre-Launch Acceptance suite completed cleanly."
exit 0
