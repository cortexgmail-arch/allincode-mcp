#Requires -Version 5.1
<#
.SYNOPSIS
    Zero Trust outbound Cloudflare Tunnel launcher for Windows.
    Forwards strictly to local loopback http://127.0.0.1:8788 (zero open inbound ports).

.DESCRIPTION
    Set $env:CLOUDFLARE_TUNNEL_TOKEN in your shell or Windows user environment
    before running (never hardcode real tunnel tokens in scripts or git).

.EXAMPLE
    .\scripts\setup-tunnel-windows.ps1 -DryRun
    $env:CLOUDFLARE_TUNNEL_TOKEN = "<token-from-zero-trust-dashboard>"
    .\scripts\setup-tunnel-windows.ps1
#>

[CmdletBinding()]
param(
    [switch]$DryRun,
    [string]$LocalOrigin = 'http://127.0.0.1:8788',
    [string]$ConfigFile = '',
    [ValidateSet('http2', 'quic', 'auto')][string]$Protocol = 'http2',
    [int]$HaConnections = 4,
    [int]$Retries = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($LocalOrigin -notmatch '^http://127\.0\.0\.1:\d+$') {
    throw "Refusing non-loopback LocalOrigin '$LocalOrigin'. Expected http://127.0.0.1:<port> (default 8788)."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$CloudflaredExe = Join-Path $RepoRoot 'tools\bin\cloudflared.exe'
if (-not (Test-Path -LiteralPath $CloudflaredExe)) {
    $cmd = Get-Command 'cloudflared' -ErrorAction SilentlyContinue
    if ($null -ne $cmd) {
        $CloudflaredExe = $cmd.Source
    } else {
        throw "cloudflared executable not found at tools\bin\cloudflared.exe or on PATH."
    }
}

Write-Host '=== Cloudflare Tunnel Setup (Windows) ==='
Write-Host "Binary      : $CloudflaredExe"
Write-Host "LocalOrigin : $LocalOrigin"

$ver = (& $CloudflaredExe --version 2>&1 | Select-Object -First 1)
Write-Host "Version     : $ver"

if (-not [string]::IsNullOrWhiteSpace($ConfigFile)) {
    $ResolvedCfg = (Resolve-Path -LiteralPath $ConfigFile).Path
    $tunnelArgs = @('tunnel', '--config', $ResolvedCfg, '--protocol', $Protocol, '--ha-connections', "$HaConnections", '--retries', "$Retries", 'run')
} else {
    if ($DryRun) {
        $tunnelArgs = @('tunnel', 'run', '--protocol', $Protocol, '--ha-connections', "$HaConnections", '--retries', "$Retries", '--url', $LocalOrigin, '--token', '<CLOUDFLARE_TUNNEL_TOKEN>')
    } else {
        if ([string]::IsNullOrWhiteSpace($env:CLOUDFLARE_TUNNEL_TOKEN)) {
            throw 'CLOUDFLARE_TUNNEL_TOKEN environment variable is required (or pass -DryRun).'
        }
        $tunnelArgs = @('tunnel', 'run', '--protocol', $Protocol, '--ha-connections', "$HaConnections", '--retries', "$Retries", '--url', $LocalOrigin, '--token', $env:CLOUDFLARE_TUNNEL_TOKEN)
    }
}

if ($DryRun) {
    Write-Host "`n[DRY RUN] Would execute:"
    Write-Host "  `"$CloudflaredExe`" $($tunnelArgs -join ' ')"
    Write-Host "`nCloudflare Zero Trust setup checklist:"
    Write-Host '  1. Create a remotely-managed Tunnel in Cloudflare Zero Trust -> Networks -> Tunnels.'
    Write-Host "  2. Point Public Hostname ingress strictly to $LocalOrigin (zero inbound ports open)."
    Write-Host '  3. Protect the hostname with a Cloudflare Access Service Token policy.'
    Write-Host '  4. Add CF-Access-Client-Id & CF-Access-Client-Secret in Gateway /admin -> MCP Servers.'
    exit 0
}

Write-Host "`nStarting outbound tunnel (Ctrl+C to stop)..."
& $CloudflaredExe @tunnelArgs
exit $LASTEXITCODE
