#Requires -Version 5.1
<#
.SYNOPSIS
    One-command Cloudflare Worker + Durable Object SQLite deployer (Windows PowerShell 5.1).
    Supports CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (env or masked prompt)
    OR browser OAuth via `npx wrangler login`. Preserves existing secrets on redeploy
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

function Put-WranglerSecretNoNewline {
    param(
        [string]$WranglerJs,
        [string]$WorkingDir,
        [string]$SecretName,
        [string]$SecretValue
    )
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
    if ($proc.ExitCode -ne 0) {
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
        Write-Host '  npx wrangler login'
    } else {
        Write-Host '  CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID env vars (or masked prompt), fallback npx wrangler login'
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
    if ($UseBrowserLogin) {
        npx wrangler login
        if ($LASTEXITCODE -ne 0) { throw 'wrangler login failed.' }
    } elseif ([string]::IsNullOrWhiteSpace($env:CLOUDFLARE_API_TOKEN)) {
        Write-Host "`nHow to get your Cloudflare API Token & Account ID (takes ~30 seconds):"
        Write-Host '  1. Open: https://dash.cloudflare.com/profile/api-tokens'
        Write-Host '  2. Click "+ Create token" -> choose the "Edit Cloudflare Workers" template'
        Write-Host '  3. Copy the generated API Token and your Account ID (from Workers & Pages sidebar or dashboard URL)'
        Write-Host "`nPress Enter for browser OAuth login, or paste your API token below (input is masked):"
        $secToken = Read-Host 'CLOUDFLARE_API_TOKEN' -AsSecureString
        $plainToken = ConvertFrom-SecureStringPlain -Sec $secToken
        if ([string]::IsNullOrWhiteSpace($plainToken)) {
            npx wrangler login
            if ($LASTEXITCODE -ne 0) { throw 'wrangler login failed.' }
        } else {
            $env:CLOUDFLARE_API_TOKEN = $plainToken
        }
    }

    # Always validate/prompt CLOUDFLARE_ACCOUNT_ID independently when using API token auth
    if (-not [string]::IsNullOrWhiteSpace($env:CLOUDFLARE_API_TOKEN) -and [string]::IsNullOrWhiteSpace($env:CLOUDFLARE_ACCOUNT_ID)) {
        $env:CLOUDFLARE_ACCOUNT_ID = Read-Host 'CLOUDFLARE_ACCOUNT_ID'
    }

    $wranglerJs = Join-Path $RepoRoot 'node_modules\wrangler\bin\wrangler.js'
    if (-not (Test-Path -LiteralPath $wranglerJs)) {
        throw "Wrangler not found at '$wranglerJs'. Run 'npm install' in the repo root first."
    }

    Write-Host "`n[1/2] Deploying Worker & GatewayStateDO SQLite migrations..."
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $deployOut = & node.exe $wranglerJs deploy 2>&1
        $deployExit = $LASTEXITCODE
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
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $listRaw = (& node.exe $wranglerJs secret list --format json 2>$null | Out-String)
            $listExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($listExit -eq 0 -and -not [string]::IsNullOrWhiteSpace($listRaw)) {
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

    if (-not $NonInteractive -and [Environment]::UserInteractive) {
        if ($trayExePath -and (Test-Path -LiteralPath $trayExePath)) {
            $launchAns = Read-Host "`nLaunch AllInCodeTray.exe now? [Y/n]"
            if ([string]::IsNullOrWhiteSpace($launchAns) -or $launchAns -match '^[Yy]') {
                Start-Process -FilePath $trayExePath -WorkingDirectory $RepoRoot
                Write-Host 'Launched AllInCodeTray.exe! Look for the blue "AI" icon in your Windows system tray.'
            }
        } else {
            [void](Read-Host "`nPress Enter to close")
        }
    }
} finally {
    Pop-Location
}
exit 0
