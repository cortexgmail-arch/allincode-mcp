#Requires -Version 5.1
<#
.SYNOPSIS
    One-click Windows setup & launcher called by Start-AllInCode.bat.
    Runs install.ps1 (if needed) and deploy-cloudflare.ps1 (if not yet deployed)
    inside a single terminal window, then launches AllInCodeTray.exe.
#>

[CmdletBinding()]
param(
    [switch]$SkipSerena,
    [switch]$WithDocker,
    [switch]$SkipDocker,
    [switch]$ForceSetup,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$TrayExe = Join-Path $RepoRoot 'AllInCodeTray.exe'
$ProxyExe = Join-Path $RepoRoot 'tools\bin\mcp-proxy.exe'
$ProxyCfg = Join-Path $RepoRoot 'configs\mcp-proxy.local.json'
$TrayCfgPath = Join-Path $RepoRoot 'configs\tray.local.json'
$StampPath = Join-Path $RepoRoot 'logs\.last-built-commit'

function Get-GitHead {
    if (-not (Get-Command 'git' -ErrorAction SilentlyContinue)) { return '' }
    try {
        $head = (& git -C $RepoRoot rev-parse HEAD 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -eq 0 -and $head.Length -ge 7) { return $head }
    } catch {}
    return ''
}

function Get-LastBuiltCommit {
    if (-not (Test-Path -LiteralPath $StampPath)) { return '' }
    try { return (Get-Content -LiteralPath $StampPath -Raw -Encoding UTF8).Trim() } catch { return '' }
}

function Save-LastBuiltCommit {
    param([string]$Commit)
    if ([string]::IsNullOrWhiteSpace($Commit)) { return }
    $logDir = Split-Path -Parent $StampPath
    if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($StampPath, $Commit + "`n", $utf8NoBom)
}

function Stop-RunningTray {
    $procs = Get-Process -Name 'AllInCodeTray' -ErrorAction SilentlyContinue
    if ($procs) {
        Write-Host '  Stopping running AllInCodeTray.exe before rebuild...'
        $procs | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 600
    }
}

function Test-IsInstalled {
    return (Test-Path -LiteralPath $TrayExe) -and (Test-Path -LiteralPath $ProxyExe) -and (Test-Path -LiteralPath $ProxyCfg)
}

function Test-IsDeployed {
    if (-not (Test-Path -LiteralPath $TrayCfgPath)) { return $false }
    try {
        $cfg = Get-Content -LiteralPath $TrayCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $gw = [string]$cfg.gateway_url
        if ([string]::IsNullOrWhiteSpace($gw) -or $gw -match '<your-worker>') {
            return $false
        }
        return $true
    } catch {
        return $false
    }
}

function Clear-DeadLoopbackProxy {
    $existingProxy = if (-not [string]::IsNullOrWhiteSpace($env:HTTPS_PROXY)) { $env:HTTPS_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:https_proxy)) { $env:https_proxy }
        elseif (-not [string]::IsNullOrWhiteSpace($env:HTTP_PROXY)) { $env:HTTP_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:http_proxy)) { $env:http_proxy }
        elseif (-not [string]::IsNullOrWhiteSpace($env:ALL_PROXY)) { $env:ALL_PROXY }
        elseif (-not [string]::IsNullOrWhiteSpace($env:all_proxy)) { $env:all_proxy }
        else { '' }
    if ([string]::IsNullOrWhiteSpace($existingProxy)) { return }
    $normalized = $existingProxy.Trim()
    if ($normalized -notmatch '://') { $normalized = "http://$normalized" }
    try {
        $uri = [Uri]$normalized
        $proxyHost = $uri.Host.Trim('[', ']').ToLowerInvariant()
        if ($proxyHost -ne '127.0.0.1' -and $proxyHost -ne 'localhost' -and $proxyHost -ne '::1') { return }
        $port = $uri.Port
        $reachable = $false
        if ($port -gt 0) {
            $client = New-Object System.Net.Sockets.TcpClient
            try {
                $iar = $client.BeginConnect($proxyHost, $port, $null, $null)
                if ($iar.AsyncWaitHandle.WaitOne(400, $false)) {
                    $client.EndConnect($iar)
                    $reachable = $true
                }
            } finally {
                $client.Close()
            }
        }
        if (-not $reachable) {
            Write-Host "  [NET] Dead local proxy detected ($existingProxy is not listening); bypassing for this session." -ForegroundColor Yellow
            foreach ($k in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy','NODE_USE_ENV_PROXY')) {
                Remove-Item "Env:$k" -ErrorAction SilentlyContinue
            }
        }
    } catch {}
}

Write-Host '================================================================'
Write-Host '  AllInCode MCP - One-Click Setup & Launcher (Windows)'
Write-Host '================================================================'
Clear-DeadLoopbackProxy

if (-not (Get-Command 'node' -ErrorAction SilentlyContinue) -or -not (Get-Command 'npm' -ErrorAction SilentlyContinue)) {
    Write-Host ''
    Write-Host '[MISSING PREREQUISITE] Node.js 22+ is required before running AllInCode MCP.' -ForegroundColor Yellow
    Write-Host 'Download & install it from: https://nodejs.org/'
    Write-Host 'Then double-click Start-AllInCode.bat again.'
    if (-not $DryRun -and [Environment]::UserInteractive) {
        [void](Read-Host "`nPress Enter to close")
    }
    exit 1
}

$currentCommit = Get-GitHead
$lastBuiltCommit = Get-LastBuiltCommit
$commitChanged = (-not [string]::IsNullOrWhiteSpace($currentCommit)) -and ($currentCommit -ne $lastBuiltCommit)

$needInstall = $ForceSetup -or (-not (Test-IsInstalled)) -or $commitChanged
$needDeploy = $ForceSetup -or (-not (Test-IsDeployed)) -or $commitChanged

if ($DryRun) {
    Write-Host "[DRY RUN] currentCommit=$currentCommit, lastBuiltCommit=$lastBuiltCommit, commitChanged=$commitChanged"
    Write-Host "[DRY RUN] needInstall=$needInstall, needDeploy=$needDeploy"
    Write-Host "[DRY RUN] Would run install.ps1 (if needed) -> deploy-cloudflare.ps1 (if needed) -> launch $TrayExe"
    exit 0
}

if ($commitChanged -and (Test-IsInstalled)) {
    Write-Host "`n[UPDATE DETECTED] New code commit ($($currentCommit.Substring(0,7))) detected since last build. Rebuilding & redeploying..."
}

if ($needInstall) {
    Stop-RunningTray
    Write-Host "`n[Step 1/2] Installing dependencies, tools, and AllInCodeTray.exe..."
    $installArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'install.ps1'))
    if ($SkipSerena) { $installArgs += '-SkipSerena' }
    if ($WithDocker) { $installArgs += '-WithDocker' }
    if ($SkipDocker) { $installArgs += '-SkipDocker' }
    & powershell.exe @installArgs
    if ($LASTEXITCODE -ne 0) {
        throw "install.ps1 failed with exit code $LASTEXITCODE"
    }
}

if ($needDeploy) {
    Write-Host "`n[Step 2/2] Deploying Cloudflare Gateway & configuring your Admin password..."
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'deploy-cloudflare.ps1')
    if ($LASTEXITCODE -ne 0) {
        throw "deploy-cloudflare.ps1 failed with exit code $LASTEXITCODE"
    }
    Save-LastBuiltCommit -Commit $currentCommit
    # deploy-cloudflare.ps1 already auto-launches AllInCodeTray.exe
    exit 0
}

Save-LastBuiltCommit -Commit $currentCommit
# Already installed and deployed: avoid duplicate tray popup if already running
$existingTray = Get-Process -Name 'AllInCodeTray' -ErrorAction SilentlyContinue
if ($existingTray) {
    Write-Host "`nAllInCode MCP is already up to date and running in your system tray."
} else {
    Write-Host "`nAllInCode MCP is already up to date. Launching AllInCodeTray.exe..."
    Start-Process -FilePath $TrayExe -WorkingDirectory $RepoRoot
}
exit 0
