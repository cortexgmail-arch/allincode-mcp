#Requires -Version 5.1
<#
.SYNOPSIS
    Registers or unregisters a hidden per-user Windows Startup shortcut launching
    scripts/node-watchdog.ps1 silently at login.
#>

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$WatchdogScript = Join-Path $RepoRoot 'scripts\node-watchdog.ps1'
$StartupDir = [Environment]::GetFolderPath('Startup')
$ShortcutPath = Join-Path $StartupDir 'AllInCode-MCP-Watchdog.lnk'
$PsExe = (Get-Command 'powershell.exe' -ErrorAction Stop).Source
$ShortcutArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$WatchdogScript`""

Write-Host '=== AllInCode Windows Autostart Installer ==='
Write-Host "ShortcutPath : $ShortcutPath"
Write-Host "Target       : $PsExe $ShortcutArgs"

if ($Uninstall) {
    if ($DryRun) {
        Write-Host "`n[DRY RUN] Would remove startup shortcut: $ShortcutPath"
        exit 0
    }
    if (Test-Path -LiteralPath $ShortcutPath) {
        Remove-Item -LiteralPath $ShortcutPath -Force
        Write-Host 'Removed startup shortcut.'
    } else {
        Write-Host 'Startup shortcut was not installed.'
    }
    exit 0
}

if ($DryRun) {
    Write-Host "`n[DRY RUN] Would create hidden per-user Startup shortcut at:"
    Write-Host "  $ShortcutPath"
    exit 0
}

if (-not (Test-Path -LiteralPath $WatchdogScript)) {
    throw "Watchdog script not found: $WatchdogScript"
}

$wsh = New-Object -ComObject WScript.Shell
$shortcut = $wsh.CreateShortcut($ShortcutPath)
$shortcut.TargetPath = $PsExe
$shortcut.Arguments = $ShortcutArgs
$shortcut.WorkingDirectory = $RepoRoot
$shortcut.WindowStyle = 7  # Minimized/hidden helper
$shortcut.Description = 'AllInCode MCP Local Node Watchdog'
$shortcut.Save()

Write-Host 'Installed hidden Windows Startup shortcut successfully.'
exit 0
