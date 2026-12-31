#Requires -Version 5.1
<#
.SYNOPSIS
    One-command Cloudflare Worker + Durable Object SQLite deployer (Windows PowerShell 5.1).
    Uses CLOUDFLARE_API_TOKEN env var when set, otherwise reuses any existing Wrangler OAuth
    session or opens browser OAuth automatically. Preserves existing secrets on redeploy
    unless -RotateSecrets is passed, and pipes secrets without trailing CRLF.
#>

[CmdletBinding()]
param(
    [switch]$UseBrowserLogin,
    [switch]$RotateSecrets,
    [switch]$NonInteractive,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$GatewayDir = Join-Path $RepoRoot 'packages\gateway'

function New-RandomBase64 {
    param([int]$Bytes = 32)
    $buf = New-Object byte[] $Bytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($buf) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($buf)
}

function New-RandomBase64Url {
    param([int]$Bytes = 24)
    return (New-RandomBase64 -Bytes $Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function New-RandomHex {
    param([int]$Bytes = 16)
    $buf = New-Object byte[] $Bytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($buf) } finally { $rng.Dispose() }
    return ($buf | ForEach-Object { $_.ToString('x2') }) -join ''
}

function ConvertFrom-SecureStringPlain {
    param([System.Security.SecureString]$Sec)
    $ptr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Sec)
    try { return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

function Test-ProxyReachable {
    param([string]$ProxyUrl)
    if ([string]::IsNullOrWhiteSpace($ProxyUrl)) { return $false }
    $normalized = $ProxyUrl.Trim()
    if ($normalized -notmatch '://') { $normalized = "http://$normalized" }
    try {
        $uri = [Uri]$normalized
        $proxyHost = $uri.Host.Trim('[', ']').ToLowerInvariant()
        if ($proxyHost -ne '127.0.0.1' -and $proxyHost -ne 'localhost' -and $proxyHost -ne '::1') {
            return $true
        }
        $port = $uri.Port
        if ($port -le 0) { return $false }
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $iar = $client.BeginConnect($proxyHost, $port, $null, $null)
            if ($iar.AsyncWaitHandle.WaitOne(400, $false)) {
                $client.EndConnect($iar)
                return $true
            }
            return $false
        } finally {
            $client.Close()
        }
    } catch {
        return $false
    }
}

function Clear-ProxyEnvVars {
    foreach ($k in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy','NODE_USE_ENV_PROXY')) {
        Remove-Item "Env:$k" -ErrorAction SilentlyContinue
    }
}

function Enable-WindowsSystemProxyForNode {
    if ([string]::IsNullOrWhiteSpace($env:NO_PROXY)) {
        $env:NO_PROXY = '127.0.0.1,localhost,::1'
    }
    $existingProxy = if (-not [string]::IsNullOrWhiteSpace($env:HTTPS_PROXY)) { $env:HTTPS_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:https_proxy)) { $env:https_proxy }
        elseif (-not [string]::IsNullOrWhiteSpace($env:HTTP_PROXY)) { $env:HTTP_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:http_proxy)) { $env:http_proxy }
        elseif (-not [string]::IsNullOrWhiteSpace($env:ALL_PROXY)) { $env:ALL_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:all_proxy)) { $env:all_proxy }
        else { '' }

    if (-not [string]::IsNullOrWhiteSpace($existingProxy)) {
        if (Test-ProxyReachable -ProxyUrl $existingProxy) {
            $env:NODE_USE_ENV_PROXY = '1'
            return
        }
        Write-Host "  [NET] Dead local proxy detected ($existingProxy is not listening); bypassing proxy for direct connection." -ForegroundColor Yellow
        Clear-ProxyEnvVars
    }

    try {
        $reg = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
        if ($null -eq $reg -or [int]$reg.ProxyEnable -eq 0) { return }
        $server = [string]$reg.ProxyServer
        if ([string]::IsNullOrWhiteSpace($server)) { return }
        $server = $server.Trim()
        if ($server.Contains('=')) {
            $httpsP = ''; $httpP = ''
            foreach ($part in $server.Split(';')) {
                $p = $part.Trim()
                if ($p -match '^https=(.+)$') { $httpsP = $Matches[1].Trim() }
                elseif ($p -match '^http=(.+)$') { $httpP = $Matches[1].Trim() }
            }
            $server = if ($httpsP) { $httpsP } else { $httpP }
        }
        if ([string]::IsNullOrWhiteSpace($server)) { return }
        if ($server -notmatch '://') { $server = "http://$server" }
        if (-not (Test-ProxyReachable -ProxyUrl $server)) {
            Write-Host "  [NET] Ignoring unreachable Windows System Proxy ($server); connecting directly." -ForegroundColor Yellow
            return
        }
        $env:NODE_USE_ENV_PROXY = '1'
        $env:HTTPS_PROXY = $server
        $env:HTTP_PROXY = $server
        Write-Host "  [NET] Using Windows System Proxy for Cloudflare CLI: $server"
    } catch {
        # Best-effort proxy detection
    }
}

function Test-WranglerAuthenticated {
    param([string]$WranglerJs)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            $out = & node.exe $WranglerJs whoami 2>&1
            if ($LASTEXITCODE -eq 0 -and (($out | Out-String) -notmatch 'You are not authenticated')) {
                return $true
            }
            if ($attempt -lt 2) { Start-Sleep -Seconds 2 }
        }
        return $false
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Invoke-WranglerLoginWithRetry {
    param([string]$WranglerJs)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            if ($attempt -gt 1) {
                Write-Host "`n  [RETRY] Cloudflare OAuth login timed out or failed; retrying browser login (attempt $attempt/2)..."
                Start-Sleep -Seconds 2
            } else {
                Write-Host "`nOpening Cloudflare browser login automatically (approve in browser)..."
            }
            & node.exe $WranglerJs login
            if ($LASTEXITCODE -eq 0) { return }
        }
        throw 'wrangler login failed after 2 attempts.'
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Put-WranglerSecretNoNewline {
    param(
        [string]$WranglerJs,
        [string]$WorkingDir,
        [string]$SecretName,
        [string]$SecretValue
    )
    $delays = @(2, 5)
    for ($attempt = 0; $attempt -le $delays.Count; $attempt++) {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = 'node.exe'
        $psi.Arguments = "`"$WranglerJs`" secret put $SecretName"
        $psi.WorkingDirectory = $WorkingDir
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardInput = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true

        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        if (-not $proc.Start()) {
            throw "Failed to start node.exe for wrangler secret put $SecretName"
        }
        $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($SecretValue)
        $proc.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        $proc.StandardInput.BaseStream.Flush()
        $proc.StandardInput.Close()
        $stdout = $proc.StandardOutput.ReadToEnd()
        $stderr = $proc.StandardError.ReadToEnd()
        $proc.WaitForExit()
        if ($proc.ExitCode -eq 0) {
            return
        }
        if ($attempt -lt $delays.Count) {
            Write-Host "  [RETRY] Secret upload '$SecretName' failed (attempt $($attempt + 1)); retrying in $($delays[$attempt])s..."
            Start-Sleep -Seconds $delays[$attempt]
            continue
        }
        if ($stdout) { Write-Host $stdout }
        if ($stderr) { Write-Host $stderr }
        throw "Failed to upload secret '$SecretName' (exit $($proc.ExitCode))."
    }
}

function Read-AdminPasswordChoice {
    Write-Host "`nCreate your Admin UI password (min 8 chars, or press Enter to auto-generate):"
    while ($true) {
        $sec1 = Read-Host '  New ADMIN_PASSWORD' -AsSecureString
        $pw1 = ConvertFrom-SecureStringPlain -Sec $sec1
        if ([string]::IsNullOrWhiteSpace($pw1)) {
            return @{ Value = (New-RandomBase64Url -Bytes 24); UserDefined = $false }
        }
        if ($pw1.Length -lt 8) {
            Write-Host '  Password must be at least 8 characters. Try again (or press Enter to auto-generate).'
            continue
        }
        $sec2 = Read-Host '  Confirm ADMIN_PASSWORD' -AsSecureString
        $pw2 = ConvertFrom-SecureStringPlain -Sec $sec2
        if ($pw1 -cne $pw2) {
            Write-Host '  Passwords did not match. Try again.'
            continue
        }
        return @{ Value = $pw1; UserDefined = $true }
    }
}

function Ensure-RootTrayExe {
    param([string]$RootDir)
    $rootTrayExe = Join-Path $RootDir 'AllInCodeTray.exe'
    $binDir = Join-Path $RootDir 'tools\bin'
    $binTrayExe = Join-Path $binDir 'AllInCodeTray.exe'
    if (Test-Path -LiteralPath $rootTrayExe) {
        return $rootTrayExe
    }
    if (Test-Path -LiteralPath $binTrayExe) {
        Copy-Item -LiteralPath $binTrayExe -Destination $rootTrayExe -Force -ErrorAction SilentlyContinue
        return $rootTrayExe
    }
    $trayCs = Join-Path $RootDir 'scripts\tray\AllInCodeTray.cs'
    if (-not (Test-Path -LiteralPath $trayCs)) {
        return $null
    }
    $winDir = if (-not [string]::IsNullOrWhiteSpace($env:WINDIR)) { $env:WINDIR } else { 'C:\Windows' }
    $csc = Get-ChildItem (Join-Path $winDir 'Microsoft.NET\Framework64\v4.0*\csc.exe') -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $csc) {
        $csc = Get-ChildItem (Join-Path $winDir 'Microsoft.NET\Framework\v4.0*\csc.exe') -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($null -eq $csc) {
        return $null
    }
    & $csc.FullName /nologo /target:winexe /optimize+ "/out:$rootTrayExe" `
        /reference:System.Windows.Forms.dll `
        /reference:System.Drawing.dll `
        /reference:System.Web.Extensions.dll `
        $trayCs
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not compile AllInCodeTray.exe (exit $LASTEXITCODE)."
        return $null
    }
    Unblock-File -LiteralPath $rootTrayExe -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $binDir) {
        Copy-Item -LiteralPath $rootTrayExe -Destination $binTrayExe -Force -ErrorAction SilentlyContinue
    }
    try {
        $desktopDir = [Environment]::GetFolderPath('Desktop')
        $wsh = New-Object -ComObject WScript.Shell
        $sc = $wsh.CreateShortcut((Join-Path $desktopDir 'AllInCode MCP Tray.lnk'))
        $sc.TargetPath = $rootTrayExe
        $sc.WorkingDirectory = $RootDir
        $sc.Description = 'AllInCode MCP Local Node System Tray Supervisor'
        $sc.Save()
    } catch {
        # Optional Desktop shortcut
    }
    Write-Host "  [OK]   Built AllInCodeTray.exe in repo root: $rootTrayExe"
    return $rootTrayExe
}

Write-Host '=== AllInCode One-Command Cloudflare Deployer (Windows) ==='
Write-Host "GatewayDir : $GatewayDir"

if ($DryRun) {
    Write-Host "`n[DRY RUN] Would authenticate via:"
    if ($UseBrowserLogin) {
        Write-Host '  node wrangler.js login (auto browser OAuth with retry)'
    } else {
        Write-Host '  CLOUDFLARE_API_TOKEN env var if set, otherwise reuse saved Wrangler session or auto browser OAuth'
    }
    Write-Host "`n[DRY RUN] Would inspect existing Worker secrets via `wrangler secret list`."
    if ($RotateSecrets) {
        Write-Host '[DRY RUN] -RotateSecrets passed: would regenerate and overwrite ALL 5 secrets:'
    } else {
        Write-Host '[DRY RUN] Would preserve existing secrets and generate ONLY missing secrets among:'
    }
    Write-Host '  - MASTER_KEY (32-byte base64)'
    Write-Host '  - MCP_CLIENT_TOKEN (32-byte base64url)'
    Write-Host '  - NODE_BRIDGE_TOKEN (32-byte base64url)'
    Write-Host '  - ADMIN_SECRET_PATH (16-byte hex)'
    Write-Host '  - ADMIN_PASSWORD (24-byte base64url)'
    Write-Host "`n[DRY RUN] Would run inside packages/gateway:"
    Write-Host '  1. node wrangler.js deploy  (auto-provisions GatewayStateDO SQLite; zero KV)'
    Write-Host '  2. node wrangler.js secret put <key>  (stdin without trailing CRLF)'
    Write-Host '  3. Auto-merge gateway_url, admin_url, and bridge tokens into gitignored configs/tray.local.json'
    Write-Host '  4. Print MCP URL, /admin URL, and ONLY newly generated credentials ONCE.'
    exit 0
}

Push-Location $GatewayDir
try {
    Enable-WindowsSystemProxyForNode

    $wranglerJs = Join-Path $RepoRoot 'node_modules\wrangler\bin\wrangler.js'
    if (-not (Test-Path -LiteralPath $wranglerJs)) {
        throw "Wrangler not found at '$wranglerJs'. Run 'npm install' in the repo root first."
    }

    if ($UseBrowserLogin) {
        Invoke-WranglerLoginWithRetry -WranglerJs $wranglerJs
    } elseif ([string]::IsNullOrWhiteSpace($env:CLOUDFLARE_API_TOKEN)) {
        if (Test-WranglerAuthenticated -WranglerJs $wranglerJs) {
            Write-Host '  [OK] Already signed in to Cloudflare (reusing saved Wrangler session).'
        } else {
            Invoke-WranglerLoginWithRetry -WranglerJs $wranglerJs
        }
    }

    # Always validate/prompt CLOUDFLARE_ACCOUNT_ID independently when using API token auth
    if (-not [string]::IsNullOrWhiteSpace($env:CLOUDFLARE_API_TOKEN) -and [string]::IsNullOrWhiteSpace($env:CLOUDFLARE_ACCOUNT_ID)) {
        $env:CLOUDFLARE_ACCOUNT_ID = Read-Host 'CLOUDFLARE_ACCOUNT_ID'
    }

    Write-Host "`n[1/2] Deploying Worker & GatewayStateDO SQLite migrations..."
    $deployDelays = @(3, 6, 10)
    $deployOut = @()
    $deployExit = 1
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        for ($attempt = 0; $attempt -le $deployDelays.Count; $attempt++) {
            if ($attempt -gt 0) {
                $waitSec = $deployDelays[$attempt - 1]
                Write-Host "  [RETRY] wrangler deploy hit a transient error; retrying in ${waitSec}s (attempt $($attempt + 1)/$($deployDelays.Count + 1))..."
                Start-Sleep -Seconds $waitSec
            }
            $deployOut = & node.exe $wranglerJs deploy 2>&1
            $deployExit = $LASTEXITCODE
            if ($deployExit -eq 0) { break }
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($deployExit -ne 0) {
        $deployOut | ForEach-Object { Write-Host $_ }
        throw 'wrangler deploy failed.'
    }
    $workerUrl = ''
    foreach ($line in @($deployOut)) {
        $lineStr = [string]$line
        Write-Host "  $lineStr"
        if ($lineStr -match '(https://[a-zA-Z0-9.-]+\.workers\.dev)') {
            $workerUrl = $Matches[1]
        }
    }
    if (-not $workerUrl) { $workerUrl = 'https://<your-worker>.workers.dev' }

    # Inspect existing secrets so redeploys never clobber MASTER_KEY or tokens
    $existingSecrets = New-Object 'System.Collections.Generic.HashSet[string]'
    if (-not $RotateSecrets) {
        $listRaw = ''
        $listExit = 1
        $listDelays = @(2, 5)
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            for ($attempt = 0; $attempt -le $listDelays.Count; $attempt++) {
                if ($attempt -gt 0) {
                    Start-Sleep -Seconds $listDelays[$attempt - 1]
                }
                $listRaw = (& node.exe $wranglerJs secret list --format json 2>$null | Out-String)
                $listExit = $LASTEXITCODE
                if ($listExit -eq 0 -and -not [string]::IsNullOrWhiteSpace($listRaw)) { break }
            }
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($listExit -ne 0) {
            Write-Warning 'Could not query existing Worker secrets via `wrangler secret list` (transient network/API error).'
            throw 'Aborting secret upload to protect existing secrets. Please re-run when Cloudflare API is reachable (or pass -RotateSecrets to intentionally rotate all secrets).'
        }
        if (-not [string]::IsNullOrWhiteSpace($listRaw)) {
            try {
                $parsed = $listRaw | ConvertFrom-Json
                foreach ($item in @($parsed)) {
                    if ($null -ne $item.PSObject.Properties['name'] -and -not [string]::IsNullOrWhiteSpace([string]$item.name)) {
                        [void]$existingSecrets.Add([string]$item.name)
                    }
                }
            } catch {
                Write-Warning 'Could not parse `wrangler secret list --format json`; refusing to overwrite unknown secrets.'
                throw 'Aborting secret upload to protect existing secrets. Re-run with -RotateSecrets to intentionally rotate all secrets.'
            }
        }
    }

    Write-Host "`n[2/2] Checking & uploading Worker secrets..."
    $generators = [ordered]@{
        MASTER_KEY        = { New-RandomBase64 -Bytes 32 }
        MCP_CLIENT_TOKEN  = { New-RandomBase64Url -Bytes 32 }
        NODE_BRIDGE_TOKEN = { New-RandomBase64Url -Bytes 32 }
        ADMIN_SECRET_PATH = { New-RandomHex -Bytes 16 }
        ADMIN_PASSWORD    = { New-RandomBase64Url -Bytes 24 }
    }
    $generated = [ordered]@{}
    $userDefinedAdminPw = $false
    foreach ($key in $generators.Keys) {
        if (-not $RotateSecrets -and $existingSecrets.Contains($key)) {
            Write-Host "  [KEEP] Secret already set: $key"
            continue
        }
        if ($key -eq 'ADMIN_PASSWORD' -and -not $NonInteractive -and [Environment]::UserInteractive) {
            $pwChoice = Read-AdminPasswordChoice
            $val = [string]$pwChoice.Value
            $userDefinedAdminPw = [bool]$pwChoice.UserDefined
        } else {
            $val = & $generators[$key]
        }
        Put-WranglerSecretNoNewline -WranglerJs $wranglerJs -WorkingDir $GatewayDir -SecretName $key -SecretValue $val
        $generated[$key] = $val
        Write-Host "  [OK]   Secret uploaded: $key"
    }

    # Auto-populate gitignored configs/tray.local.json so AllInCodeTray.exe works out of the box
    $trayLocalPath = Join-Path $RepoRoot 'configs\tray.local.json'
    $trayCfg = [ordered]@{
        gateway_url            = ''
        admin_url              = ''
        mcp_client_token       = ''
        node_bridge_token      = ''
        local_proxy_auth_token = ''
        serena_port            = 8791
        enable_serena          = $true
        enable_bridge          = $true
    }
    if (Test-Path -LiteralPath $trayLocalPath) {
        try {
            $existingTray = Get-Content -LiteralPath $trayLocalPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($prop in $existingTray.PSObject.Properties) {
                $trayCfg[$prop.Name] = $prop.Value
            }
        } catch {
            Write-Warning "Could not parse existing '$trayLocalPath'; recreating with defaults."
        }
    }
    if ($workerUrl -and $workerUrl -notmatch '<your-worker>') {
        $trayCfg['gateway_url'] = $workerUrl
        if ($generated.Contains('ADMIN_SECRET_PATH')) {
            $trayCfg['admin_url'] = "${workerUrl}/$($generated['ADMIN_SECRET_PATH'])/admin"
        }
    }
    if ($generated.Contains('MCP_CLIENT_TOKEN')) {
        $trayCfg['mcp_client_token'] = $generated['MCP_CLIENT_TOKEN']
    }
    if ($generated.Contains('NODE_BRIDGE_TOKEN')) {
        $trayCfg['node_bridge_token'] = $generated['NODE_BRIDGE_TOKEN']
    }
    $trayDir = Split-Path -Parent $trayLocalPath
    if (-not (Test-Path -LiteralPath $trayDir)) {
        New-Item -ItemType Directory -Path $trayDir -Force | Out-Null
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($trayLocalPath, ($trayCfg | ConvertTo-Json -Depth 4) + "`n", $utf8NoBom)
    Write-Host "  [OK]   Updated local tray config: configs/tray.local.json (gitignored)"

    # Ensure AllInCodeTray.exe is present right in the repo root (even if user ran deploy before install)
    $trayExePath = Ensure-RootTrayExe -RootDir $RepoRoot

    Write-Host "`n================================================================"
    Write-Host 'DEPLOYMENT COMPLETE:'
    Write-Host "  MCP Endpoint URL  : ${workerUrl}/mcp"
    if ($generated.Contains('ADMIN_SECRET_PATH')) {
        Write-Host "  Admin UI URL      : ${workerUrl}/$($generated['ADMIN_SECRET_PATH'])/admin"
    } else {
        Write-Host "  Admin UI URL      : ${workerUrl}/<existing ADMIN_SECRET_PATH>/admin"
    }
    if ($generated.Count -eq 0) {
        Write-Host '  All 5 secrets were preserved (pass -RotateSecrets to rotate).'
    } else {
        Write-Host '  NEWLY CONFIGURED SECRETS (save now — shown once):'
        foreach ($key in $generated.Keys) {
            if ($key -eq 'ADMIN_PASSWORD' -and $userDefinedAdminPw) {
                Write-Host ("    {0,-18}: {1}" -f $key, '<saved — your chosen password>')
            } else {
                Write-Host ("    {0,-18}: {1}" -f $key, $generated[$key])
            }
        }
    }
    Write-Host ''
    Write-Host 'NEXT STEPS:'
    Write-Host '  1. Double-click AllInCodeTray.exe in the repo root folder (or AllInCode MCP Tray on Desktop).'
    Write-Host '  2. Right-click the blue tray icon -> Open Admin UI.'
    Write-Host '  3. Sign in with your ADMIN_PASSWORD.'
    Write-Host '  4. Inside Admin UI, copy your MCP Endpoint URL & OAuth Client ID / Secret (or MCP_CLIENT_TOKEN) into your AI client.'
    Write-Host '================================================================'

    if ($trayExePath -and (Test-Path -LiteralPath $trayExePath)) {
        $runningTray = Get-Process -Name 'AllInCodeTray' -ErrorAction SilentlyContinue
        if ($runningTray) {
            $runningTray | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 500
        }
        Start-Process -FilePath $trayExePath -WorkingDirectory $RepoRoot
        Write-Host "`nLaunched AllInCodeTray.exe automatically! Look for the blue `"AI`" icon in your Windows system tray."
    }
    if (-not $NonInteractive -and [Environment]::UserInteractive -and $generated.Count -gt 0) {
        [void](Read-Host "`nSave the new credentials shown above, then press Enter to close")
    }
} finally {
    Pop-Location
}
exit 0
