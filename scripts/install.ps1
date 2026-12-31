#Requires -Version 5.1
<#
.SYNOPSIS
    One-command Windows local installer for AllInCode MCP Gateway & Local Coding Node.
    Installs npm workspaces, builds all packages in dependency order, downloads & SHA-256
    verifies ALL companion binaries (cloudflared, mcp-proxy, codebase-memory-mcp,
    ast-grep, rg, uv) into tools/bin/, installs Serena LSP by default (pass -SkipSerena
    to opt out), generates configs/mcp-proxy.local.json (with optional LOCAL_PROXY_AUTH_TOKEN),
    and compiles the lightweight native Windows System Tray supervisor.
#>

[CmdletBinding()]
param(
    [switch]$SkipSerena,
    [switch]$WithSerena, # Backward-compat alias (Serena is now installed by default)
    [switch]$WithDocker, # Opt-in: run pre-flight safety checks and auto-install WSL2 + Docker Desktop
    [switch]$SkipDocker,
    [switch]$Force,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$BinDir = Join-Path $RepoRoot 'tools\bin'

function Get-WindowsArchInfo {
    $raw = [string]$env:PROCESSOR_ARCHITECTURE
    if ($raw -match 'ARM64') {
        return @{ Arch = 'arm64'; RustTriple = 'aarch64-pc-windows-msvc' }
    }
    return @{ Arch = 'amd64'; RustTriple = 'x86_64-pc-windows-msvc' }
}

$ArchInfo = Get-WindowsArchInfo
$WinArch = $ArchInfo.Arch
$RustTriple = $ArchInfo.RustTriple

$GitHubHeaders = @{ 'User-Agent' = 'allincode-installer' }
if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_TOKEN)) {
    $GitHubHeaders['Authorization'] = "Bearer $($env:GITHUB_TOKEN.Trim())"
}

$BinarySpecs = @(
    @{
        Name            = 'cloudflared.exe'
        Repo            = 'cloudflare/cloudflared'
        Pattern         = '^cloudflared-windows-amd64\.exe$'
        ChecksumPattern = '' # verified via GitHub API asset.digest (sha256:...)
        OptionalOnArm64 = $true
        SkipIfOnPath    = $false
    },
    @{
        Name            = 'mcp-proxy.exe'
        Repo            = 'tbxark/mcp-proxy'
        Pattern         = '^mcp-proxy_.*_windows_amd64\.tar\.gz$'
        ChecksumPattern = 'checksums\.txt$'
        OptionalOnArm64 = $true
        SkipIfOnPath    = $false
    },
    @{
        Name            = 'codebase-memory-mcp.exe'
        Repo            = 'DeusData/codebase-memory-mcp'
        Pattern         = "^codebase-memory-mcp-windows-${WinArch}\.zip$"
        ChecksumPattern = '^checksums\.txt$'
        OptionalOnArm64 = $false
        SkipIfOnPath    = $false
    },
    @{
        Name            = 'ast-grep.exe'
        Repo            = 'ast-grep/ast-grep'
        Pattern         = "^app-${RustTriple}\.zip$"
        ChecksumPattern = '' # verified via GitHub API asset.digest (sha256:...)
        OptionalOnArm64 = $false
        SkipIfOnPath    = $false
    },
    @{
        Name            = 'rg.exe'
        Repo            = 'BurntSushi/ripgrep'
        Pattern         = "^ripgrep-.*-${RustTriple}\.zip$"
        ChecksumPattern = 'per-asset' # verifies <asset>.sha256 (or GitHub API digest)
        OptionalOnArm64 = $false
        SkipIfOnPath    = $true
        PathCmd         = 'rg'
    },
    @{
        Name            = 'uv.exe'
        Repo            = 'astral-sh/uv'
        Pattern         = "^uv-${RustTriple}\.zip$"
        ChecksumPattern = 'per-asset' # verifies <asset>.sha256 (or GitHub API digest)
        OptionalOnArm64 = $false
        SkipIfOnPath    = $true
        PathCmd         = 'uv'
    }
)

function Test-ToolAvailable {
    param([string]$Cmd)
    return ($null -ne (Get-Command $Cmd -ErrorAction SilentlyContinue))
}

function Resolve-SerenaExe {
    $cmd = Get-Command 'serena' -ErrorAction SilentlyContinue
    if ($null -ne $cmd) {
        return $cmd.Source
    }
    $localBin = Join-Path $env:USERPROFILE '.local\bin\serena.exe'
    if (Test-Path -LiteralPath $localBin) {
        return $localBin
    }
    return $null
}

function New-RandomHex {
    param([int]$Bytes = 32)
    $buf = New-Object byte[] $Bytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($buf) } finally { $rng.Dispose() }
    return ($buf | ForEach-Object { $_.ToString('x2') }) -join ''
}

function Get-RemoteText {
    param([string]$Uri)
    $resp = Invoke-WebRequest -Uri $Uri -Headers $GitHubHeaders -TimeoutSec 30 -UseBasicParsing
    if ($resp.Content -is [byte[]]) {
        return [System.Text.Encoding]::UTF8.GetString($resp.Content)
    }
    $text = [string]$resp.Content
    # Fallback if raw bytes were returned via RawContentStream
    if ([string]::IsNullOrWhiteSpace($text) -and $null -ne $resp.RawContentStream) {
        $resp.RawContentStream.Position = 0
        $sr = New-Object System.IO.StreamReader($resp.RawContentStream, [System.Text.Encoding]::UTF8)
        try { return $sr.ReadToEnd() } finally { $sr.Dispose() }
    }
    return $text
}

function Verify-AssetChecksum {
    param(
        [object]$Release,
        [object]$Asset,
        [string]$FilePath,
        [string]$ChecksumPattern
    )
    $AssetName = [string]$Asset.name
    $expectedHash = $null
    $sourceLabel = ''

    if ($ChecksumPattern -eq 'per-asset') {
        $csAsset = $Release.assets | Where-Object { $_.name -eq "${AssetName}.sha256" } | Select-Object -First 1
        if ($null -ne $csAsset) {
            $csText = (Get-RemoteText -Uri $csAsset.browser_download_url).Trim()
            if ($csText -match '(?:^|\s|=)([0-9a-fA-F]{64})(?:\s|\*|$)') {
                $expectedHash = $Matches[1].ToLowerInvariant()
                $sourceLabel = $csAsset.name
            } else {
                throw "Could not parse SHA-256 hash from '$($csAsset.name)'."
            }
        }
    } elseif (-not [string]::IsNullOrWhiteSpace($ChecksumPattern)) {
        $csAsset = $Release.assets | Where-Object { $_.name -match $ChecksumPattern } | Select-Object -First 1
        if ($null -ne $csAsset) {
            $csText = Get-RemoteText -Uri $csAsset.browser_download_url
            foreach ($line in ($csText -split "`r?`n")) {
                if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
                    if ($Matches[2] -eq $AssetName) {
                        $expectedHash = $Matches[1].ToLowerInvariant()
                        $sourceLabel = $csAsset.name
                        break
                    }
                }
            }
            if (-not $expectedHash) {
                throw "Could not find SHA-256 entry for '$AssetName' in $($csAsset.name)."
            }
        }
    }

    if (-not $expectedHash -and $null -ne $Asset.PSObject.Properties['digest']) {
        $digest = [string]$Asset.digest
        if ($digest -match '^sha256:([0-9a-fA-F]{64})$') {
            $expectedHash = $Matches[1].ToLowerInvariant()
            $sourceLabel = 'GitHub API asset.digest'
        }
    }

    if (-not $expectedHash) {
        throw "No SHA-256 checksum file or GitHub API digest available for '$AssetName'."
    }

    $actualHash = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "SHA-256 mismatch for '$AssetName': expected $expectedHash ($sourceLabel), got $actualHash."
    }
    Write-Host "    [OK] SHA-256 verified via $sourceLabel ($($actualHash.Substring(0, 12))...)"
}

function Install-ReleaseBinary {
    param([hashtable]$Spec)
    $dest = Join-Path $BinDir $Spec.Name
    if ((Test-Path -LiteralPath $dest) -and -not $Force) {
        Write-Host "  [SKIP] $($Spec.Name) already exists in tools/bin/ (use -Force to re-download)."
        return
    }
    if ($Spec.SkipIfOnPath -and -not $Force -and (Test-ToolAvailable $Spec.PathCmd)) {
        Write-Host "  [SKIP] $($Spec.PathCmd) already available on PATH."
        return
    }
    if ($WinArch -eq 'arm64' -and $Spec.OptionalOnArm64) {
        Write-Host "  [WARN] $($Spec.Repo) does not publish a native Windows ARM64 binary; attempting amd64 asset (runs under emulation)."
    }
    if ($DryRun) {
        Write-Host "  [DRY RUN] Would fetch $($Spec.Name) from github.com/$($Spec.Repo) matching /$($Spec.Pattern)/ -> $dest"
        return
    }

    $apiUrl = "https://api.github.com/repos/$($Spec.Repo)/releases/latest"
    $release = Invoke-RestMethod -Uri $apiUrl -Headers $GitHubHeaders -TimeoutSec 30
    $asset = $release.assets | Where-Object { $_.name -match $Spec.Pattern } | Select-Object -First 1
    if ($null -eq $asset) {
        throw "Could not find release asset for $($Spec.Repo) matching '$($Spec.Pattern)'."
    }

    $tmpDir = Join-Path $env:TEMP "allincode-install-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    $downloadPath = Join-Path $tmpDir $asset.name
    New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
    try {
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $downloadPath -Headers $GitHubHeaders -UseBasicParsing
        Verify-AssetChecksum -Release $release -Asset $asset -FilePath $downloadPath -ChecksumPattern $Spec.ChecksumPattern

        if ($asset.name -match '\.(tar\.gz|tgz)$') {
            $tarCmd = Get-Command 'tar.exe' -ErrorAction SilentlyContinue
            if ($null -eq $tarCmd) {
                throw "tar.exe is required to extract $($asset.name)."
            }
            & $tarCmd.Source -xzf $downloadPath -C $tmpDir
            if ($LASTEXITCODE -ne 0) {
                throw "tar.exe extraction failed for $($asset.name) (exit $LASTEXITCODE)."
            }
            $exe = Get-ChildItem -Path $tmpDir -Recurse -Filter $Spec.Name | Select-Object -First 1
            if ($null -eq $exe) {
                throw "Extracted archive for $($Spec.Repo) did not contain $($Spec.Name)."
            }
            Copy-Item -LiteralPath $exe.FullName -Destination $dest -Force
        } elseif ($asset.name -match '\.zip$') {
            Expand-Archive -LiteralPath $downloadPath -DestinationPath $tmpDir -Force
            $exe = Get-ChildItem -Path $tmpDir -Recurse -Filter $Spec.Name | Select-Object -First 1
            if ($null -eq $exe) {
                throw "Extracted archive for $($Spec.Repo) did not contain $($Spec.Name)."
            }
            Copy-Item -LiteralPath $exe.FullName -Destination $dest -Force
        } else {
            Copy-Item -LiteralPath $downloadPath -Destination $dest -Force
        }
        Unblock-File -LiteralPath $dest -ErrorAction SilentlyContinue
        Write-Host "  [OK] Installed $($Spec.Name) ($($release.tag_name))"
    } finally {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Ensure-LocalProxyAuthToken {
    if (-not [string]::IsNullOrWhiteSpace($env:LOCAL_PROXY_AUTH_TOKEN)) {
        return $env:LOCAL_PROXY_AUTH_TOKEN.Trim()
    }
    $trayLocalPath = Join-Path $RepoRoot 'configs\tray.local.json'
    if (Test-Path -LiteralPath $trayLocalPath) {
        try {
            $existing = Get-Content -LiteralPath $trayLocalPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $existing.PSObject.Properties['local_proxy_auth_token'] -and -not [string]::IsNullOrWhiteSpace([string]$existing.local_proxy_auth_token)) {
                return ([string]$existing.local_proxy_auth_token).Trim()
            }
        } catch {
            # Regenerate cleanly below if malformed
        }
    }
    return (New-RandomHex -Bytes 32)
}

function Write-LocalProxyConfig {
    $examplePath = Join-Path $RepoRoot 'configs\mcp-proxy.example.json'
    $localPath = Join-Path $RepoRoot 'configs\mcp-proxy.local.json'
    $trayExamplePath = Join-Path $RepoRoot 'configs\tray.example.json'
    $trayLocalPath = Join-Path $RepoRoot 'configs\tray.local.json'
    if (-not (Test-Path -LiteralPath $examplePath)) {
        throw "Missing template: $examplePath"
    }
    if ($DryRun) {
        $authNote = if ([string]::IsNullOrWhiteSpace($env:LOCAL_PROXY_AUTH_TOKEN)) { 'with generated 32-byte hex authTokens saved to configs/tray.local.json' } else { 'with authTokens: ["${LOCAL_PROXY_AUTH_TOKEN}"]' }
        Write-Host "  [DRY RUN] Would generate $localPath from template ($authNote)"
        return
    }
    $token = Ensure-LocalProxyAuthToken
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)

    # Persist token in gitignored configs/tray.local.json so AllInCodeTray.exe launches mcp-proxy with it
    $trayObj = $null
    if (Test-Path -LiteralPath $trayLocalPath) {
        try {
            $trayObj = Get-Content -LiteralPath $trayLocalPath -Raw -Encoding UTF8 | ConvertFrom-Json
        } catch {
            $trayObj = $null
        }
    }
    if ($null -eq $trayObj -and (Test-Path -LiteralPath $trayExamplePath)) {
        $trayObj = Get-Content -LiteralPath $trayExamplePath -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    if ($null -eq $trayObj) {
        $trayObj = [PSCustomObject]@{ local_proxy_auth_token = $token }
    } else {
        $trayObj | Add-Member -NotePropertyName 'local_proxy_auth_token' -NotePropertyValue $token -Force
    }
    [System.IO.File]::WriteAllText($trayLocalPath, ($trayObj | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)

    $cfg = Get-Content -LiteralPath $examplePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $cfg.mcpServers.cbm.command = 'tools/bin/codebase-memory-mcp.exe'
    # Forward slashes avoid Go os/expand JSON escape errors on Windows (e.g. C:\Projects -> \P)
    $cfg.mcpServers.node.env.WORKSPACE_ROOT = $RepoRoot.Replace('\', '/')
    $cfg.mcpProxy.options | Add-Member -NotePropertyName 'authTokens' -NotePropertyValue @('${LOCAL_PROXY_AUTH_TOKEN}') -Force
    $json = $cfg | ConvertTo-Json -Depth 12
    [System.IO.File]::WriteAllText($localPath, $json + "`n", $utf8NoBom)
    Write-Host "  [OK] Generated $localPath (authTokens enforced; token saved in gitignored configs/tray.local.json)"
}

function Build-TraySupervisor {
    $trayCs = Join-Path $RepoRoot 'scripts\tray\AllInCodeTray.cs'
    $rootTrayExe = Join-Path $RepoRoot 'AllInCodeTray.exe'
    $binTrayExe = Join-Path $BinDir 'AllInCodeTray.exe'
    if (-not (Test-Path -LiteralPath $trayCs)) {
        Write-Host '  [SKIP] scripts/tray/AllInCodeTray.cs not found.'
        return
    }
    $winDir = if (-not [string]::IsNullOrWhiteSpace($env:WINDIR)) { $env:WINDIR } else { 'C:\Windows' }
    $csc = Get-ChildItem (Join-Path $winDir 'Microsoft.NET\Framework64\v4.0*\csc.exe') -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $csc) {
        $csc = Get-ChildItem (Join-Path $winDir 'Microsoft.NET\Framework\v4.0*\csc.exe') -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($DryRun) {
        Write-Host "  [DRY RUN] Would compile $trayCs -> $rootTrayExe (and $binTrayExe) and create Desktop shortcut."
        return
    }
    if ($null -eq $csc) {
        Write-Warning '.NET Framework csc.exe not found; skipping native tray supervisor build.'
        return
    }
    & $csc.FullName /nologo /target:winexe /optimize+ "/out:$rootTrayExe" `
        /reference:System.Windows.Forms.dll `
        /reference:System.Drawing.dll `
        /reference:System.Web.Extensions.dll `
        $trayCs
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to compile AllInCodeTray.cs (exit $LASTEXITCODE)."
    }
    Unblock-File -LiteralPath $rootTrayExe -ErrorAction SilentlyContinue
    Copy-Item -LiteralPath $rootTrayExe -Destination $binTrayExe -Force -ErrorAction SilentlyContinue
    Write-Host "  [OK] Compiled $rootTrayExe (and tools/bin/AllInCodeTray.exe)"

    $desktopDir = [Environment]::GetFolderPath('Desktop')
    $shortcutPaths = @(
        (Join-Path $desktopDir 'AllInCode MCP Tray.lnk')
    )
    $wsh = New-Object -ComObject WScript.Shell
    foreach ($sp in $shortcutPaths) {
        try {
            $sc = $wsh.CreateShortcut($sp)
            $sc.TargetPath = $rootTrayExe
            $sc.WorkingDirectory = $RepoRoot
            $sc.Description = 'AllInCode MCP Local Node System Tray Supervisor'
            $sc.Save()
            Write-Host "  [OK] Created Desktop shortcut: $sp"
        } catch {
            Write-Warning "Could not create shortcut '$sp': $($_.Exception.Message)"
        }
    }
}

function Test-IsAdministrator {
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Refresh-SessionPath {
    try {
        $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        $parts = @()
        foreach ($segment in @($machinePath, $userPath, $env:Path)) {
            if (-not [string]::IsNullOrWhiteSpace($segment)) {
                foreach ($p in ($segment -split ';')) {
                    $trimmed = $p.Trim()
                    if ($trimmed -ne '' -and ($parts -notcontains $trimmed)) {
                        $parts += $trimmed
                    }
                }
            }
        }
        $dockerBin = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin'
        if ((Test-Path -LiteralPath $dockerBin) -and ($parts -notcontains $dockerBin)) {
            $parts += $dockerBin
        }
        $env:Path = ($parts -join ';')
    } catch {}
}

function Invoke-ElevatedProcess {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string]$ArgumentList
    )
    if (Test-IsAdministrator) {
        try {
            $proc = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -Wait -PassThru -NoNewWindow
            return [PSCustomObject]@{ ExitCode = $proc.ExitCode; Canceled = $false; Error = $null }
        } catch {
            return [PSCustomObject]@{ ExitCode = -1; Canceled = $false; Error = $_.Exception.Message }
        }
    }
    try {
        $proc = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -Verb RunAs -Wait -PassThru
        return [PSCustomObject]@{ ExitCode = $proc.ExitCode; Canceled = $false; Error = $null }
    } catch {
        $msg = $_.Exception.Message
        $canceled = ($msg -match 'canceled by the user' -or $msg -match 'The operation was canceled')
        return [PSCustomObject]@{ ExitCode = -1; Canceled = $canceled; Error = $msg }
    }
}

function Test-Wsl2Status {
    $wslCmd = Get-Command 'wsl.exe' -ErrorAction SilentlyContinue
    if ($null -eq $wslCmd) {
        return [PSCustomObject]@{ Available = $false; Ready = $false; Reason = 'wsl.exe not found' }
    }
    try {
        $raw = (& $wslCmd.Source --status 2>&1 | Out-String) -replace "`0", ''
        $code = $LASTEXITCODE
        if ($code -eq 0 -and $raw -notmatch 'Usage:\s*wsl\.exe' -and $raw -notmatch 'is not installed') {
            return [PSCustomObject]@{ Available = $true; Ready = $true; Reason = 'ok' }
        }
        return [PSCustomObject]@{ Available = $true; Ready = $false; Reason = $raw.Trim() }
    } catch {
        return [PSCustomObject]@{ Available = $true; Ready = $false; Reason = $_.Exception.Message }
    }
}

function Ensure-Wsl2Ready {
    $status = Test-Wsl2Status
    if (-not $status.Available) {
        Write-Host '  [WARN] wsl.exe not found on this Windows build. Docker Desktop requires WSL2 on Windows 10/11.' -ForegroundColor Yellow
        return [PSCustomObject]@{ Ready = $false; RebootRequired = $false; Failed = $true }
    }
    if ($status.Ready) {
        Write-Host '  [OK] WSL2 is already installed and ready.'
        try { & wsl.exe --set-default-version 2 2>$null | Out-Null } catch {}
        return [PSCustomObject]@{ Ready = $true; RebootRequired = $false; Failed = $false }
    }

    Write-Host '  WSL2 is not enabled yet. Installing WSL2 (wsl --install --no-distribution)...'
    $res = Invoke-ElevatedProcess -FilePath 'wsl.exe' -ArgumentList '--install --no-distribution'
    if ($res.Canceled) {
        Write-Host '  [WARN] Administrator UAC prompt was canceled for WSL2 setup. Run in Admin PowerShell: wsl --install --no-distribution' -ForegroundColor Yellow
        return [PSCustomObject]@{ Ready = $false; RebootRequired = $false; Failed = $true }
    }

    $rebootRequired = ($res.ExitCode -eq 3010)
    if ($res.ExitCode -ne 0 -and -not $rebootRequired) {
        Write-Host "  wsl --install --no-distribution exited with code $($res.ExitCode). Trying DISM feature enable fallback..." -ForegroundColor Yellow
        $dism1 = Invoke-ElevatedProcess -FilePath 'dism.exe' -ArgumentList '/online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart'
        $dism2 = Invoke-ElevatedProcess -FilePath 'dism.exe' -ArgumentList '/online /enable-feature /featurename:VirtualMachinePlatform /all /norestart'
        if ($dism1.Canceled -or $dism2.Canceled) {
            Write-Host '  [WARN] Administrator UAC prompt was canceled for DISM WSL2 features. Run in Admin PowerShell: wsl --install --no-distribution' -ForegroundColor Yellow
            return [PSCustomObject]@{ Ready = $false; RebootRequired = $false; Failed = $true }
        }
        if ($dism1.ExitCode -eq 3010 -or $dism2.ExitCode -eq 3010) {
            $rebootRequired = $true
        }
        if (($dism1.ExitCode -ne 0 -and $dism1.ExitCode -ne 3010) -or ($dism2.ExitCode -ne 0 -and $dism2.ExitCode -ne 3010)) {
            Write-Host "  [WARN] DISM WSL2 fallback failed (WSL=$($dism1.ExitCode), VMP=$($dism2.ExitCode)). Verify virtualization is enabled in BIOS and run: wsl --install --no-distribution" -ForegroundColor Yellow
            return [PSCustomObject]@{ Ready = $false; RebootRequired = $false; Failed = $true }
        }
        Invoke-ElevatedProcess -FilePath 'wsl.exe' -ArgumentList '--update' | Out-Null
    }

    try { & wsl.exe --set-default-version 2 2>$null | Out-Null } catch {}
    $after = Test-Wsl2Status
    if ($after.Ready -and -not $rebootRequired) {
        Write-Host '  [OK] WSL2 installed and ready.'
        return [PSCustomObject]@{ Ready = $true; RebootRequired = $false; Failed = $false }
    }

    Write-Host '  [INFO] WSL2 features were enabled; Windows requires a reboot before the WSL2 kernel becomes active.' -ForegroundColor Yellow
    return [PSCustomObject]@{ Ready = $false; RebootRequired = $true; Failed = $false }
}

function Test-DockerDaemonReady {
    $dockerExe = $null
    $dockerCmd = Get-Command 'docker' -ErrorAction SilentlyContinue
    if ($null -ne $dockerCmd) {
        $dockerExe = $dockerCmd.Source
    } else {
        $defaultDockerBin = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'
        if (Test-Path -LiteralPath $defaultDockerBin) {
            $dockerExe = $defaultDockerBin
        }
    }
    if ($null -ne $dockerExe) {
        try {
            $ver = (& $dockerExe info --format '{{.ServerVersion}}' 2>$null | Out-String).Trim()
            if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($ver)) {
                return $true
            }
        } catch {}
    }
    $wslCmd = Get-Command 'wsl.exe' -ErrorAction SilentlyContinue
    if ($null -ne $wslCmd) {
        try {
            $rawDistros = (& $wslCmd.Source -l -q 2>$null | Out-String) -replace "`0", ''
            $distros = $rawDistros -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object {
                $_ -ne '' -and $_ -notmatch '^docker-desktop' -and $_ -notmatch '^Usage:'
            }
            foreach ($d in $distros) {
                $ver = (& $wslCmd.Source -d $d -- docker info --format '{{.ServerVersion}}' 2>$null | Out-String).Trim()
                if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($ver)) {
                    return $true
                }
                $verSudo = (& $wslCmd.Source -d $d -- sudo -n docker info --format '{{.ServerVersion}}' 2>$null | Out-String).Trim()
                if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($verSudo)) {
                    return $true
                }
            }
        } catch {}
    }
    return $false
}

function Resolve-DockerDesktopExe {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Docker\Docker\Docker Desktop.exe')
    )
    foreach ($p in $candidates) {
        if (-not [string]::IsNullOrWhiteSpace($p) -and (Test-Path -LiteralPath $p)) {
            return $p
        }
    }
    return $null
}

function Install-DockerDesktopSmart {
    $rebootRequired = $false
    $wingetCmd = Get-Command 'winget' -ErrorAction SilentlyContinue
    if ($null -ne $wingetCmd) {
        Write-Host '  Installing Docker Desktop via winget...'
        try {
            & $wingetCmd.Source install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements --silent
            if ($LASTEXITCODE -eq 3010) {
                $rebootRequired = $true
            } elseif ($LASTEXITCODE -ne 0) {
                Write-Host "  winget exited with code $LASTEXITCODE. Falling back to direct official Docker Desktop installer..." -ForegroundColor Yellow
            }
        } catch {
            Write-Host "  winget install error: $($_.Exception.Message). Falling back to direct official Docker Desktop installer..." -ForegroundColor Yellow
        }
        Refresh-SessionPath
        $exe = Resolve-DockerDesktopExe
        if ($null -ne $exe) {
            return [PSCustomObject]@{ ExePath = $exe; RebootRequired = $rebootRequired }
        }
    } else {
        Write-Host '  winget not found. Downloading official Docker Desktop installer directly...'
    }

    $dockerArch = if ($WinArch -eq 'arm64') { 'arm64' } else { 'amd64' }
    $installerUrl = "https://desktop.docker.com/win/main/$dockerArch/Docker%20Desktop%20Installer.exe"
    $installerPath = Join-Path $env:TEMP 'DockerDesktopInstaller.exe'
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Write-Host "  Downloading $installerUrl ..."
        Invoke-WebRequest -Uri $installerUrl -OutFile $installerPath -UseBasicParsing
        Write-Host '  Running Docker Desktop Installer (quiet, WSL2 backend)...'
        $installRes = Invoke-ElevatedProcess -FilePath $installerPath -ArgumentList 'install --quiet --accept-license --backend=wsl-2'
        if ($installRes.Canceled) {
            Write-Host '  [WARN] Administrator UAC prompt was canceled for Docker Desktop Installer.' -ForegroundColor Yellow
            return [PSCustomObject]@{ ExePath = $null; RebootRequired = $false }
        }
        if ($installRes.ExitCode -eq 3010) {
            $rebootRequired = $true
        } elseif ($installRes.ExitCode -ne 0) {
            Write-Host "  [WARN] Docker Desktop Installer exited with code $($installRes.ExitCode)." -ForegroundColor Yellow
        }
    } catch {
        Write-Host "  [WARN] Direct Docker Desktop download/install failed: $($_.Exception.Message)" -ForegroundColor Yellow
    } finally {
        if (Test-Path -LiteralPath $installerPath) {
            Remove-Item -LiteralPath $installerPath -Force -ErrorAction SilentlyContinue
        }
    }

    Refresh-SessionPath
    return [PSCustomObject]@{ ExePath = (Resolve-DockerDesktopExe); RebootRequired = $rebootRequired }
}

function Test-PendingReboot {
    $regPaths = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending',
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired'
    )
    foreach ($rp in $regPaths) {
        if (Test-Path -LiteralPath $rp) {
            return $true
        }
    }
    return $false
}

function Test-HyperVCpuCompatibility {
    try {
        # When Hyper-V is already running, Windows hides VT-x/SLAT flags in Win32_Processor (returning False).
        # Check Win32_ComputerSystem.HypervisorPresent first to avoid false negatives on ready hosts.
        $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $cs -and $cs.HypervisorPresent -eq $true) {
            return [PSCustomObject]@{ Compatible = $true; Reason = 'hypervisor_already_active' }
        }
        $cpu = Get-CimInstance -ClassName Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $cpu) {
            if ($cpu.SecondLevelAddressTranslationExtensions -eq $false) {
                return [PSCustomObject]@{
                    Compatible = $false
                    Reason     = 'CPU does not support SLAT (Second Level Address Translation / EPT / RVI), which is required for Hyper-V and WSL2.'
                }
            }
            if ($cpu.VirtualizationFirmwareEnabled -eq $false) {
                return [PSCustomObject]@{
                    Compatible = $false
                    Reason     = 'Hardware virtualization (Intel VT-x / AMD-V) is disabled in BIOS/UEFI.'
                }
            }
        }
    } catch {}
    return [PSCustomObject]@{ Compatible = $true; Reason = 'ok' }
}

function Get-ConflictingAntivirusProducts {
    $found = @()
    try {
        $products = Get-CimInstance -Namespace 'root\SecurityCenter2' -ClassName 'AntiVirusProduct' -ErrorAction SilentlyContinue
        foreach ($p in $products) {
            $name = [string]$p.displayName
            if ($name -match 'Kaspersky|ESET|Avast|AVG|Bitdefender|Norton|McAfee') {
                $found += $name
            }
        }
    } catch {}
    return $found
}

function Ensure-SafeWslConfig {
    $wslCfgPath = Join-Path $env:USERPROFILE '.wslconfig'
    if (Test-Path -LiteralPath $wslCfgPath) {
        return
    }
    try {
        $os = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue
        $totalRamGb = if ($null -ne $os -and $os.TotalPhysicalMemory -gt 0) {
            [math]::Floor($os.TotalPhysicalMemory / 1GB)
        } else {
            8
        }
        $logicalCpus = if ($null -ne $os -and $os.NumberOfLogicalProcessors -gt 0) {
            [int]$os.NumberOfLogicalProcessors
        } else {
            2
        }
        $memCapGb = if ($totalRamGb -le 8) { 2 } elseif ($totalRamGb -le 16) { 4 } else { 6 }
        $cpuCap = [math]::Max(1, [math]::Floor($logicalCpus / 2))
        $content = @(
            '[wsl2]'
            "memory=${memCapGb}GB"
            "processors=$cpuCap"
            'swap=1GB'
            'autoMemoryReclaim=gradual'
        ) -join "`r`n"
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($wslCfgPath, $content + "`r`n", $utf8NoBom)
        Write-Host "  [OK] Created safe $wslCfgPath (memory=${memCapGb}GB, processors=$cpuCap) to prevent WSL2 host starvation."
    } catch {}
}

function Ensure-DockerRuntime {
    if ($SkipDocker) {
        Write-Host '  [SKIP] -SkipDocker passed; skipping Docker setup (native host runtime remains active).'
        return
    }
    if ($DryRun) {
        if ($WithDocker) {
            Write-Host '  [DRY RUN] -WithDocker: would run pre-flight safety checks (pending reboot, BIOS VT-x/AMD-V, AV conflicts), create safe .wslconfig, install WSL2 + Docker Desktop, and wait for Docker Engine.'
        } else {
            Write-Host '  [DRY RUN] Safe default: would detect existing Docker daemon/installation without modifying Windows Hyper-V/WSL2 kernel features (pass -WithDocker to auto-install WSL2 + Docker Desktop).'
        }
        return
    }
    Refresh-SessionPath
    if (Test-DockerDaemonReady) {
        Write-Host '  [OK] Docker Engine is running (Linux container runtime ready).'
        return
    }

    $dockerExe = Resolve-DockerDesktopExe
    if ($null -eq $dockerExe -and -not $WithDocker) {
        Write-Host '  [INFO] Docker Desktop is not installed. Skipping automatic WSL2/Hyper-V changes by default to avoid OS/driver freezes.' -ForegroundColor Cyan
        Write-Host '         Native host runtime is active. To run pre-flight checks & auto-install WSL2 + Docker Desktop, run: .\scripts\install.ps1 -WithDocker' -ForegroundColor Cyan
        return
    }

    # Pre-flight safety checks before touching WSL2/Hyper-V or launching Docker Desktop
    if (Test-PendingReboot) {
        Write-Host '  [WARN] Windows has a pending reboot (from Windows Update or WSL feature servicing).' -ForegroundColor Yellow
        Write-Host '         Skipping WSL2/Docker startup now to prevent a kernel freeze. Reboot Windows once, then re-run: .\scripts\install.ps1 -WithDocker' -ForegroundColor Yellow
        return
    }

    $cpuCompat = Test-HyperVCpuCompatibility
    if (-not $cpuCompat.Compatible) {
        Write-Host "  [WARN] $($cpuCompat.Reason)" -ForegroundColor Yellow
        Write-Host '         Skipping WSL2/Docker setup to prevent Windows freezes/reboots (native runtime remains active).' -ForegroundColor Yellow
        return
    }

    $conflictAv = @(Get-ConflictingAntivirusProducts)
    if ($conflictAv.Count -gt 0) {
        Write-Host "  [WARN] Third-party antivirus detected ($($conflictAv -join ', ')). Its Hardware Virtualization feature can conflict with Hyper-V/WSL2 and freeze Windows." -ForegroundColor Yellow
        Write-Host '         If WSL2 hangs, disable Hardware Virtualization in your antivirus settings or use native runtime (-SkipDocker).' -ForegroundColor Yellow
    }

    Ensure-SafeWslConfig

    # Step 1: Ensure WSL2 is enabled/ready first (only when -WithDocker is explicitly requested)
    $rebootRequired = $false
    if ($WithDocker) {
        $wslResult = Ensure-Wsl2Ready
        $rebootRequired = [bool]$wslResult.RebootRequired
    }

    # Step 2: Ensure Docker Desktop is installed (when -WithDocker is explicitly requested)
    if ($null -eq $dockerExe -and $WithDocker) {
        $installResult = Install-DockerDesktopSmart
        $dockerExe = $installResult.ExePath
        if ($installResult.RebootRequired) {
            $rebootRequired = $true
        }
        if ($null -eq $dockerExe) {
            Write-Host '  [WARN] Docker Desktop could not be installed automatically. Install manually from https://www.docker.com/products/docker-desktop/ or re-run in Admin PowerShell: .\scripts\install.ps1 -WithDocker (native runtime remains active).' -ForegroundColor Yellow
            return
        }
        Write-Host "  [OK] Docker Desktop installed at $dockerExe"
    }

    if ($null -eq $dockerExe) {
        return
    }

    # Step 3: If Windows requires a reboot to activate WSL2/Hyper-V, instruct clearly instead of hanging
    if ($rebootRequired) {
        Write-Host '  [ACTION REQUIRED] WSL2 and Docker Desktop are installed, but Windows requires ONE reboot to activate the WSL2 kernel.' -ForegroundColor Yellow
        Write-Host "  After rebooting, open Docker Desktop (or run '.\scripts\install.ps1 -WithDocker') and restart AllInCodeTray.exe so node_status reports docker: true." -ForegroundColor Yellow
        Write-Host '  Tip: If WSL2/Hyper-V causes freezes on your PC, roll back in Admin PowerShell: dism.exe /online /disable-feature /featurename:VirtualMachinePlatform /norestart' -ForegroundColor DarkGray
        return
    }

    # Step 4: Start Docker Desktop and wait up to 90s for Docker Engine to come online
    $runningDocker = Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue
    if (-not $runningDocker) {
        Write-Host "  Starting Docker Desktop ($dockerExe)..."
        try {
            Start-Process -FilePath $dockerExe -ErrorAction Stop
        } catch {
            Write-Host "  [WARN] Could not start Docker Desktop: $($_.Exception.Message). Start it manually and restart AllInCodeTray.exe." -ForegroundColor Yellow
            return
        }
    } else {
        Write-Host '  Docker Desktop process is running; waiting for Docker Engine...'
    }

    $maxChecks = 18
    for ($i = 1; $i -le $maxChecks; $i++) {
        Start-Sleep -Seconds 5
        Refresh-SessionPath
        if (Test-DockerDaemonReady) {
            Write-Host "  [OK] Docker Desktop started and Docker Engine is ready (after $($i * 5)s)."
            return
        }
        if ($i % 3 -eq 0) {
            Write-Host "  Still waiting for Docker Engine... ($($i * 5)s / $($maxChecks * 5)s)"
        }
    }

    # Step 5: Smart diagnostic if Engine still did not come up
    Write-Host "  [WARN] Docker Desktop is installed and started, but Docker Engine did not respond within 90s." -ForegroundColor Yellow
    Write-Host "  Next step: accept any first-run prompt inside the Docker Desktop window (or reboot once if WSL2 was just installed), verify with 'docker info', then restart AllInCodeTray.exe. Native runtime remains active in the meantime." -ForegroundColor Yellow
}

Write-Host "=== AllInCode Local Installer (Windows/$WinArch) ==="
Write-Host "RepoRoot : $RepoRoot"
Write-Host "BinDir   : $BinDir"

if ($DryRun) {
    Write-Host "`n[DRY RUN] Would verify upfront tools: tar.exe, node, npm"
    Write-Host "[DRY RUN] Would run: npm install && npm run build (shared -> node-core -> gateway)"
} else {
    if (-not (Test-ToolAvailable 'tar.exe')) {
        throw 'tar.exe is required (built into Windows 10/11). Aborting.'
    }
    if (-not (Test-ToolAvailable 'node') -or -not (Test-ToolAvailable 'npm')) {
        throw 'Node.js and npm are required. Install Node 22+ from https://nodejs.org/'
    }
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    Write-Host "`n[1/7] Installing npm workspace dependencies..."
    Push-Location $RepoRoot
    try {
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)" }
        Write-Host "`n[2/7] Building monorepo packages (shared -> node-core -> gateway)..."
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed (exit $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
}

Write-Host "`n[3/7] Staging native binaries into tools/bin/..."
foreach ($spec in $BinarySpecs) {
    Install-ReleaseBinary -Spec $spec
}

Write-Host "`n[4/7] Serena LSP setup..."
if ($SkipSerena -and -not $WithSerena) {
    Write-Host '  [SKIP] -SkipSerena passed; skipping Serena LSP (GPL-3.0 standalone external process).'
} elseif ($DryRun) {
    Write-Host '  [DRY RUN] Would run: uv tool install -p 3.13 serena-agent && serena init'
} else {
    $localUv = Join-Path $BinDir 'uv.exe'
    $uvExe = if (Test-Path -LiteralPath $localUv) { $localUv } else {
        $uvCmd = Get-Command 'uv' -ErrorAction SilentlyContinue
        if ($null -ne $uvCmd) { $uvCmd.Source } else { $null }
    }
    if ($null -eq $uvExe) {
        throw 'uv executable not found in tools/bin/ or on PATH.'
    }
    $serenaExe = Resolve-SerenaExe
    if ($null -eq $serenaExe -or $Force) {
        & $uvExe tool install -p 3.13 serena-agent
        if ($LASTEXITCODE -ne 0) { throw "uv tool install serena-agent failed (exit $LASTEXITCODE)." }
        $serenaExe = Resolve-SerenaExe
        if ($null -ne $serenaExe) {
            & $serenaExe init
        }
        Write-Host '  [OK] Installed Serena LSP.'
    } else {
        Write-Host "  [SKIP] serena already installed at $serenaExe (use -Force to reinstall)."
    }
}

Write-Host "`n[5/7] Docker runtime setup (optional Linux containers)..."
Ensure-DockerRuntime

Write-Host "`n[6/7] Generating local mcp-proxy config..."
Write-LocalProxyConfig

Write-Host "`n[7/7] Building native Windows System Tray supervisor..."
Build-TraySupervisor

Write-Host "`nDone. AllInCodeTray.exe is ready in the repo root (and Desktop shortcut)."
Write-Host "Next: run .\scripts\deploy-cloudflare.ps1 to deploy your Worker and set your Admin password."
exit 0
