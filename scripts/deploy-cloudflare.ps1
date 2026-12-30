#Requires -Version 5.1
<#
.SYNOPSIS
    One-command Cloudflare Worker + Durable Object SQLite deployer (Windows PowerShell 5.1).
    Supports CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (env or masked prompt)
    OR browser OAuth via `npx wrangler login`. Generates strong random secrets locally
    and pushes them via `wrangler secret put` without writing secrets to git.
#>

[CmdletBinding()]
param(
    [switch]$UseBrowserLogin,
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

Write-Host '=== AllInCode One-Command Cloudflare Deployer (Windows) ==='
Write-Host "GatewayDir : $GatewayDir"

if ($DryRun) {
    Write-Host "`n[DRY RUN] Would authenticate via:"
    if ($UseBrowserLogin) {
        Write-Host '  npx wrangler login'
    } else {
        Write-Host '  CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID env vars (or masked prompt), fallback npx wrangler login'
    }
    Write-Host "`n[DRY RUN] Would generate cryptographically random values for:"
    Write-Host '  - MASTER_KEY (32-byte base64)'
    Write-Host '  - MCP_CLIENT_TOKEN (32-byte base64url)'
    Write-Host '  - ADMIN_SECRET_PATH (16-byte hex)'
    Write-Host '  - ADMIN_PASSWORD (24-byte base64url)'
    Write-Host "`n[DRY RUN] Would run inside packages/gateway:"
    Write-Host '  1. npx wrangler deploy  (auto-provisions GatewayStateDO SQLite; zero KV)'
    Write-Host '  2. npx wrangler secret put MASTER_KEY / MCP_CLIENT_TOKEN / ADMIN_SECRET_PATH / ADMIN_PASSWORD'
    Write-Host '  3. Print MCP URL, /admin URL, and credentials ONCE on screen (never saved to git).'
    exit 0
}

Push-Location $GatewayDir
try {
    if ($UseBrowserLogin) {
        npx wrangler login
        if ($LASTEXITCODE -ne 0) { throw 'wrangler login failed.' }
    } elseif ([string]::IsNullOrWhiteSpace($env:CLOUDFLARE_API_TOKEN)) {
        Write-Host 'No CLOUDFLARE_API_TOKEN set. Press Enter for browser OAuth login, or paste an API token:'
        $secToken = Read-Host 'CLOUDFLARE_API_TOKEN' -AsSecureString
        $plainToken = ConvertFrom-SecureStringPlain -Sec $secToken
        if ([string]::IsNullOrWhiteSpace($plainToken)) {
            npx wrangler login
            if ($LASTEXITCODE -ne 0) { throw 'wrangler login failed.' }
        } else {
            $env:CLOUDFLARE_API_TOKEN = $plainToken
            if ([string]::IsNullOrWhiteSpace($env:CLOUDFLARE_ACCOUNT_ID)) {
                $env:CLOUDFLARE_ACCOUNT_ID = Read-Host 'CLOUDFLARE_ACCOUNT_ID'
            }
        }
    }

    $masterKey = New-RandomBase64 -Bytes 32
    $mcpToken = New-RandomBase64Url -Bytes 32
    $secretPath = New-RandomHex -Bytes 16
    $adminPassword = New-RandomBase64Url -Bytes 24

    Write-Host "`n[1/2] Deploying Worker & GatewayStateDO SQLite migrations..."
    $deployOut = npx wrangler deploy 2>&1
    if ($LASTEXITCODE -ne 0) {
        $deployOut | ForEach-Object { Write-Host $_ }
        throw 'wrangler deploy failed.'
    }
    $workerUrl = ''
    foreach ($line in @($deployOut)) {
        Write-Host "  $line"
        if ([string]$line -match '(https://[a-zA-Z0-9.-]+\.workers\.dev)') {
            $workerUrl = $Matches[1]
        }
    }
    if (-not $workerUrl) { $workerUrl = 'https://<your-worker>.workers.dev' }

    Write-Host "`n[2/2] Uploading encrypted Worker secrets..."
    $secrets = @{
        MASTER_KEY        = $masterKey
        MCP_CLIENT_TOKEN  = $mcpToken
        ADMIN_SECRET_PATH = $secretPath
        ADMIN_PASSWORD    = $adminPassword
    }
    foreach ($key in $secrets.Keys) {
        $secrets[$key] | npx wrangler secret put $key | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to upload secret '$key'." }
        Write-Host "  [OK] Secret uploaded: $key"
    }

    Write-Host "`n================================================================"
    Write-Host 'DEPLOYMENT COMPLETE — SAVE THESE CREDENTIALS NOW (shown once):'
    Write-Host "  MCP Endpoint URL  : ${workerUrl}/mcp"
    Write-Host "  Admin UI URL      : ${workerUrl}/${secretPath}/admin"
    Write-Host "  MCP_CLIENT_TOKEN  : $mcpToken"
    Write-Host "  ADMIN_PASSWORD    : $adminPassword"
    Write-Host "  ADMIN_SECRET_PATH : $secretPath"
    Write-Host "  MASTER_KEY        : $masterKey"
    Write-Host '================================================================'
} finally {
    Pop-Location
}
exit 0
