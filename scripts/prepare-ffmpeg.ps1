[CmdletBinding()]
param(
    [switch]$PreferSystem
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# npm may inherit PSModulePath from PowerShell 7 while this script runs under
# Windows PowerShell 5.1. Load the bundled modules by absolute path so hashing
# and extraction cannot depend on the caller's module search path.
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Archive\Microsoft.PowerShell.Archive.psd1') -ErrorAction Stop

$FfmpegVersion = '9.0.2'
$ArchiveName = 'ffmpeg-9.0.2-essentials_build.zip'
$ArchiveUrl = 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip'
$ExpectedSha256 = '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba'
$FfmpegSourceRevision = '946fcce07b6dcd0331c8cc609192aeff5e1924f8'
$LicenseUrl = "https://raw.githubusercontent.com/FFmpeg/FFmpeg/$FfmpegSourceRevision/COPYING.GPLv3"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$TauriRoot = Join-Path $ProjectRoot 'src-tauri'
$BinRoot = Join-Path $TauriRoot 'bin'
$FfmpegTarget = Join-Path $BinRoot 'ffmpeg.exe'
$LicenseTarget = Join-Path $BinRoot 'COPYING.GPLv3'
$NoticeTarget = Join-Path $BinRoot 'FFmpeg-LICENSES.md'
$BuildInfoTarget = Join-Path $BinRoot 'FFmpeg-BUILD-INFO.md'

New-Item -ItemType Directory -Force -Path $BinRoot | Out-Null

function Test-LibX264([string]$Executable) {
    if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { return $false }
    $encoderOutput = & $Executable -hide_banner -encoders 2>&1 | Out-String
    $exitCode = $LASTEXITCODE
    return ($exitCode -eq 0 -and $encoderOutput -match '(?m)^\s*V\S*\s+libx264\s')
}

function Get-FfmpegVersionLine([string]$Executable) {
    $versionOutput = & $Executable -hide_banner -version 2>&1
    if ($LASTEXITCODE -ne 0) { return '' }
    return [string]($versionOutput | Select-Object -First 1)
}

function Test-Gplv3LicenseText([string]$Path) {
    # The bundled license text must actually be the GPLv3: a truncated or
    # tampered file (any file someone planted at the target path) is rejected
    # instead of silently shipped inside the installer.
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $Path).Length -lt 30000) { return $false }
    $text = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    return ($text -match 'GNU GENERAL PUBLIC LICENSE' -and $text -match 'Version 3' -and $text -match 'Free Software Foundation')
}

function Write-ThirdPartyNotices {
    param([string]$VersionLine)

    $licenseIsValid = Test-Gplv3LicenseText $LicenseTarget
    if (-not $licenseIsValid) {
        Write-Host "Downloading FFmpeg GPLv3 license text..."
        Invoke-WebRequest -Uri $LicenseUrl -OutFile $LicenseTarget -UseBasicParsing
        $licenseIsValid = Test-Gplv3LicenseText $LicenseTarget
    }
    if (-not $licenseIsValid) {
        throw 'FFmpeg GPLv3 license text was not downloaded, is incomplete, or does not look like the GPLv3 text.'
    }

    $notice = @"
# Third-party software bundled with microThings

## FFmpeg / libx264

- Component: FFmpeg $FfmpegVersion Essentials, Windows x86-64 static build by Gyan Doshi.
- Runtime executable: ``ffmpeg.exe``.
- Detected build: $VersionLine
- License of this static build: GNU GPL version 3 (Gyan build information: https://www.gyan.dev/ffmpeg/builds/).
- FFmpeg upstream source revision: https://github.com/FFmpeg/FFmpeg/commit/$FfmpegSourceRevision
- Build provider and release artifacts: https://github.com/GyanD/codexffmpeg/releases/tag/$FfmpegVersion
- Original package: $ArchiveUrl
- SHA-256 of package: $ExpectedSha256
- The full GPLv3 license text is provided in ``COPYING.GPLv3`` alongside this notice.

The Essentials build includes ``libx264``. The upstream build page identifies these static builds as GPLv3. The corresponding source and build metadata for the exact redistributed binary must remain available with the microThings source/release distribution. Preserve the source revision and build-provider references above when publishing installers.

This notice applies to the bundled FFmpeg executable only; it does not by itself determine the license of other microThings components.
"@
    Set-Content -LiteralPath $NoticeTarget -Value $notice -Encoding UTF8
}

if ($PreferSystem) {
    if (Test-LibX264 $FfmpegTarget) {
        $line = Get-FfmpegVersionLine $FfmpegTarget
        Write-Host "[microThings][FFMPEG][DEV] existing project binary is usable: $line"
        exit 0
    }

    $systemCommand = Get-Command 'ffmpeg.exe' -ErrorAction SilentlyContinue
    if (-not $systemCommand) { $systemCommand = Get-Command 'ffmpeg' -ErrorAction SilentlyContinue }
    if ($systemCommand -and $systemCommand.Source -and (Test-Path -LiteralPath $systemCommand.Source -PathType Leaf)) {
        $systemFfmpeg = (Resolve-Path -LiteralPath $systemCommand.Source).Path
        if (Test-LibX264 $systemFfmpeg) {
            Copy-Item -LiteralPath $systemFfmpeg -Destination $FfmpegTarget -Force
            $line = Get-FfmpegVersionLine $FfmpegTarget
            Write-Host "[microThings][FFMPEG][DEV] copied system FFmpeg into project resources: $line"
            exit 0
        }
        Write-Warning 'System FFmpeg was found, but it does not expose libx264. The dev app will continue with its existing fallback.'
    }

    Write-Warning 'FFmpeg was not found for the dev build. The app can still start; FFmpeg export optimization will be unavailable until a bundled or system build with libx264 is provided.'
    exit 0
}

# Release builds are deterministic: always use the pinned, checksum-verified build.
# Do not execute or trust an existing binary just because it reports the expected
# version. Reuse the cached archive only after verifying its pinned SHA-256,
# and stage a fresh executable from that verified archive on every release build.

$CacheRoot = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'microThings\ffmpeg-cache' } else { Join-Path $env:TEMP 'microThings\ffmpeg-cache' }
$ArchivePath = Join-Path $CacheRoot $ArchiveName
$ExtractRoot = Join-Path $CacheRoot 'extract-9.0.2'
New-Item -ItemType Directory -Force -Path $CacheRoot | Out-Null

$archiveIsValid = $false
if (Test-Path -LiteralPath $ArchivePath -PathType Leaf) {
    $existingHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $archiveIsValid = ($existingHash -eq $ExpectedSha256)
    if (-not $archiveIsValid) {
        Remove-Item -LiteralPath $ArchivePath -Force
    }
}

if (-not $archiveIsValid) {
    Write-Host "[microThings][FFMPEG][BUNDLE] downloading pinned FFmpeg $FfmpegVersion Essentials (about 109 MB)..."
    Invoke-WebRequest -Uri $ArchiveUrl -OutFile $ArchivePath -UseBasicParsing
    $downloadHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($downloadHash -ne $ExpectedSha256) {
        Remove-Item -LiteralPath $ArchivePath -Force -ErrorAction SilentlyContinue
        throw "FFmpeg archive SHA-256 mismatch. Expected $ExpectedSha256, got $downloadHash."
    }
}

if (Test-Path -LiteralPath $ExtractRoot) {
    $resolvedCache = (Resolve-Path -LiteralPath $CacheRoot).Path.TrimEnd('\', '/')
    $resolvedExtract = (Resolve-Path -LiteralPath $ExtractRoot).Path
    if ($resolvedExtract -ne (Join-Path $resolvedCache 'extract-9.0.2') -or
        (Get-Item -LiteralPath $ExtractRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Refusing to remove an extraction path outside the expected cache directory or a reparse point.'
    }
    Remove-Item -LiteralPath $ExtractRoot -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $ExtractRoot | Out-Null
Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractRoot -Force

$ffmpegCandidate = Get-ChildItem -LiteralPath $ExtractRoot -Filter 'ffmpeg.exe' -File -Recurse |
    Where-Object { $_.Directory.Name -eq 'bin' } |
    Select-Object -First 1
if (-not $ffmpegCandidate) {
    throw 'The verified FFmpeg archive did not contain bin\ffmpeg.exe.'
}

$stagedExe = Join-Path $BinRoot 'ffmpeg.staged.exe'
Copy-Item -LiteralPath $ffmpegCandidate.FullName -Destination $stagedExe -Force
if (-not (Test-LibX264 $stagedExe)) {
    Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
    throw 'The downloaded FFmpeg binary failed the libx264 encoder check.'
}
$stagedVersion = Get-FfmpegVersionLine $stagedExe
if ($stagedVersion -notmatch "\b$([regex]::Escape($FfmpegVersion))\b") {
    Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
    throw "Unexpected FFmpeg binary version: $stagedVersion"
}
Move-Item -LiteralPath $stagedExe -Destination $FfmpegTarget -Force

# Preserve upstream build metadata when the archive provides it.
$upstreamReadme = Get-ChildItem -LiteralPath $ExtractRoot -Filter 'README.txt' -File -Recurse | Select-Object -First 1
if ($upstreamReadme) {
    Copy-Item -LiteralPath $upstreamReadme.FullName -Destination $BuildInfoTarget -Force
}

Write-ThirdPartyNotices -VersionLine (Get-FfmpegVersionLine $FfmpegTarget)
Write-Host "[microThings][FFMPEG][BUNDLE] ready: $FfmpegTarget"
