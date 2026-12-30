#Requires -Version 5.1
<#
.SYNOPSIS
    Self-healing local node watchdog for Windows.
    Monitors http://127.0.0.1:8788/_healthz, verifies process liveness before
    restarting mcp-proxy.exe (preventing duplicate instances during slow CBM warm-up),
    applies exponential backoff (capped at 60s), and prunes temp job logs older than 7 days.
#>

[CmdletBinding()]
param(
    [string]$HealthUrl = 'http://127.0.0.1:8788/_healthz',
    [string]$ConfigPath = '',
    [int]$IntervalSeconds = 15,
    [int]$RetentionDays = 7,
    [int]$FailureThreshold = 3,
    [int]$MaxIterations = 0,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($HealthUrl -notmatch '^http://127\.0\.0\.1:\d+/') {
    throw "Refusing non-loopback HealthUrl '$HealthUrl'. Watchdog only monitors 127.0.0.1."
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ProxyExe = Join-Path $RepoRoot 'tools\bin\mcp-proxy.exe'
if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $RepoRoot 'configs\mcp-proxy.local.json'
} else {
    $ConfigPath = (Resolve-Path -LiteralPath $ConfigPath).Path
}

function Prune-OldJobLogs {
    param([int]$Days, [switch]$WhatIfMode)
    $cutoff = (Get-Date).AddDays(-$Days)
    $dirs = @(Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'allincode-node-core-jobs-*' -ErrorAction SilentlyContinue)
    $pruned = 0
    foreach ($d in $dirs) {
        if ($d.LastWriteTime -lt $cutoff) {
            if (-not $WhatIfMode) {
                Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction SilentlyContinue
            }
            $pruned++
        }
    }
    return $pruned
}

function Test-ProxyHealthy {
    param([string]$Url)
    try {
        $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
        return ($resp.StatusCode -eq 200)
    } catch {
        return $false
    }
}

function Test-ProxyProcessAlive {
    param([string]$ExePath)
    $procs = @(Get-Process -Name 'mcp-proxy' -ErrorAction SilentlyContinue)
    foreach ($p in $procs) {
        try {
            if ($p.Path -and ($p.Path -ieq $ExePath)) {
                return $true
            }
            if (-not $p.Path) {
                return $true
            }
        } catch {
            return $true
        }
    }
    return $false
}

Write-Host '=== AllInCode Local Node Watchdog ==='
Write-Host "HealthUrl        : $HealthUrl"
Write-Host "ProxyExe         : $ProxyExe"
Write-Host "ConfigPath       : $ConfigPath"
Write-Host "RetentionDays    : $RetentionDays"
Write-Host "FailureThreshold : $FailureThreshold"

if ($DryRun) {
    $wouldPrune = Prune-OldJobLogs -Days $RetentionDays -WhatIfMode
    Write-Host "`n[DRY RUN] Would execute on crash (only after $FailureThreshold consecutive failures AND when mcp-proxy.exe is not running):"
    Write-Host "  Start-Process `"$ProxyExe`" -ArgumentList '-config', '`"$ConfigPath`"', '-log-level', 'info' -WorkingDirectory `"$RepoRoot`" -WindowStyle Hidden"
    Write-Host "[DRY RUN] Old job log dirs eligible for pruning (>$RetentionDays days): $wouldPrune"
    exit 0
}

if (-not (Test-Path -LiteralPath $ProxyExe)) {
    throw "mcp-proxy.exe not found: $ProxyExe"
}

$backoffSeconds = 2
$consecutiveFailures = 0
$iteration = 0
$lastPrune = [DateTime]::MinValue

while ($true) {
    $iteration++

    if (((Get-Date) - $lastPrune).TotalHours -ge 1) {
        $count = Prune-OldJobLogs -Days $RetentionDays
        if ($count -gt 0) {
            Write-Host "[$(Get-Date -Format 's')] Pruned $count expired job log dir(s)."
        }
        $lastPrune = Get-Date
    }

    if (Test-ProxyHealthy -Url $HealthUrl) {
        $backoffSeconds = 2
        $consecutiveFailures = 0
    } else {
        $consecutiveFailures++
        $alive = Test-ProxyProcessAlive -ExePath $ProxyExe
        if ($alive -and $consecutiveFailures -lt $FailureThreshold) {
            Write-Host "[$(Get-Date -Format 's')] Health check failed ($consecutiveFailures/$FailureThreshold), but mcp-proxy.exe is still running (warming up)."
        } elseif ($alive) {
            Write-Host "[$(Get-Date -Format 's')] Health check failed ($consecutiveFailures/$FailureThreshold), mcp-proxy.exe process still alive; skipping duplicate spawn."
        } else {
            Write-Host "[$(Get-Date -Format 's')] mcp-proxy.exe not running (failures=$consecutiveFailures); starting (backoff=${backoffSeconds}s)..."
            try {
                if ([string]::IsNullOrWhiteSpace($env:WORKSPACE_ROOT)) {
                    $env:WORKSPACE_ROOT = $RepoRoot.Replace('\', '/')
                } else {
                    $env:WORKSPACE_ROOT = $env:WORKSPACE_ROOT.Replace('\', '/')
                }
                Start-Process `
                    -FilePath $ProxyExe `
                    -ArgumentList @('-config', "`"$ConfigPath`"", '-log-level', 'info') `
                    -WorkingDirectory $RepoRoot `
                    -WindowStyle Hidden | Out-Null
            } catch {
                Write-Warning "Failed to start mcp-proxy.exe: $($_.Exception.Message)"
            }
            $consecutiveFailures = 0
            Start-Sleep -Seconds $backoffSeconds
            $backoffSeconds = [Math]::Min($backoffSeconds * 2, 60)
        }
    }

    if ($MaxIterations -gt 0 -and $iteration -ge $MaxIterations) {
        break
    }
    Start-Sleep -Seconds $IntervalSeconds
}
exit 0
