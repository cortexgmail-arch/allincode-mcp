#Requires -Version 5.1
<#
.SYNOPSIS
    One-command Windows local installer for AllInCode MCP Gateway & Local Coding Node.
    Installs npm workspaces, builds all packages, downloads latest official binaries into tools/bin/,
    unblocks them, and optionally installs Serena LSP via uv.
#>

[CmdletBinding()]
param(
    [switch]$WithSerena,
    [switch]$Force,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$BinDir = Join-Path $RepoRoot 'tools\bin'

$BinarySpecs = @(
    @{
        Name      = 'cloudflared.exe'
        Repo      = 'cloudflare/cloudflared'
        DirectUrl = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
        IsArchive = $false
    },
    @{
        Name      = 'mcp-proxy.exe'
        Repo      = 'tbxark/mcp-proxy'
        Pattern   = 'windows.*(amd64|x86_64).*\.zip$'
        IsArchive = $true
    },
    @{
        Name      = 'codebase-memory-mcp.exe'
        Repo      = 'DeusData/codebase-memory-mcp'
        Pattern   = 'windows.*(amd64|x86_64).*\.zip$'
        IsArchive = $true
    },
    @{
        Name      = 'ast-grep.exe'
        Repo      = 'ast-grep/ast-grep'
        Pattern   = 'x86_64-pc-windows-msvc\.zip$'
        IsArchive = $true
    }
)

function Install-ReleaseBinary {
    param([hashtable]$Spec)
    $dest = Join-Path $BinDir $Spec.Name
    if ((Test-Path -LiteralPath $dest) -and -not $Force) {
        Write-Host "  [SKIP] $($Spec.Name) already exists (use -Force to re-download)."
        return
    }
    if ($DryRun) {
        Write-Host "  [DRY RUN] Would fetch latest $($Spec.Name) from github.com/$($Spec.Repo) -> $dest"
        return
    }

    if ($Spec.ContainsKey('DirectUrl')) {
        Invoke-WebRequest -Uri $Spec.DirectUrl -OutFile $dest -UseBasicParsing
        Unblock-File -LiteralPath $dest -ErrorAction SilentlyContinue
        Write-Host "  [OK] Downloaded $($Spec.Name)"
        return
    }

    $apiUrl = "https://api.github.com/repos/$($Spec.Repo)/releases/latest"
    $release = Invoke-RestMethod -Uri $apiUrl -Headers @{ 'User-Agent' = 'allincode-installer' }
    $asset = $release.assets | Where-Object { $_.name -match $Spec.Pattern } | Select-Object -First 1
    if ($null -eq $asset) {
        throw "Could not find Windows amd64 release asset for $($Spec.Repo) matching '$($Spec.Pattern)'."
    }

    $tmpDir = Join-Path $env:TEMP "allincode-install-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    $zipPath = Join-Path $tmpDir $asset.name
    New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
    try {
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath -UseBasicParsing
        Expand-Archive -LiteralPath $zipPath -DestinationPath $tmpDir -Force
        $exe = Get-ChildItem -Path $tmpDir -Recurse -Filter $Spec.Name | Select-Object -First 1
        if ($null -eq $exe) {
            throw "Extracted archive for $($Spec.Repo) did not contain $($Spec.Name)."
        }
        Copy-Item -LiteralPath $exe.FullName -Destination $dest -Force
        Unblock-File -LiteralPath $dest -ErrorAction SilentlyContinue
        Write-Host "  [OK] Installed $($Spec.Name) ($($release.tag_name))"
    } finally {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host '=== AllInCode Local Installer (Windows) ==='
Write-Host "RepoRoot : $RepoRoot"
Write-Host "BinDir   : $BinDir"

if ($DryRun) {
    Write-Host "`n[DRY RUN] Would run: npm install"
    Write-Host "[DRY RUN] Would run: npm run build"
    Write-Host "[DRY RUN] Would ensure directory: $BinDir"
} else {
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    Write-Host "`n[1/4] Installing npm workspace dependencies..."
    Push-Location $RepoRoot
    try {
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)" }
        Write-Host "`n[2/4] Building monorepo packages..."
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed (exit $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
}

Write-Host "`n[3/4] Staging native binaries into tools/bin/..."
foreach ($spec in $BinarySpecs) {
    Install-ReleaseBinary -Spec $spec
}

Write-Host "`n[4/4] Optional Serena LSP setup..."
if ($WithSerena) {
    if ($DryRun) {
        Write-Host '  [DRY RUN] Would run: uv tool install -p 3.13 serena-agent && serena init'
    } else {
        $uvCmd = Get-Command 'uv' -ErrorAction SilentlyContinue
        if ($null -eq $uvCmd) {
            throw 'uv is required for -WithSerena. Install from https://docs.astral.sh/uv/'
        }
        & $uvCmd.Source tool install -p 3.13 serena-agent
        if ($LASTEXITCODE -ne 0) { throw "uv tool install serena-agent failed." }
        serena init
    }
} else {
    Write-Host '  [SKIP] Pass -WithSerena to install optional Serena LSP (GPL-3.0 standalone external process).'
}

Write-Host "`nDone. Next: run .\scripts\deploy-cloudflare.ps1 (or see docs\DEPLOYMENT.md)."
exit 0
