# Official Microsoft Fixed WebView2 Runtime, for no-install portable packaging.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$version = '158.0.4370.61'
$url = 'https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/fb04cb1e-4719-4b6d-adbd-c0733f160944/Microsoft.WebView2.FixedVersionRuntime.158.0.4370.61.x64.cab'
$expected = '46f5d06fa2d0709513f0e92df5ece1d95acd22b2748bb17385bd35e8b0514567'
$cache = Join-Path $root 'test-results/webview2-download'
$destination = Join-Path $root 'src-tauri/webview2-runtime'
if (Test-Path -LiteralPath $destination) { throw 'Refusing existing WebView2 destination' }
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$archive = Join-Path $cache 'runtime.cab'
Invoke-WebRequest -Uri $url -OutFile $archive -TimeoutSec 600
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) { throw 'Microsoft WebView2 archive SHA-256 mismatch' }
$extracted = Join-Path $cache 'extracted'
if (Test-Path -LiteralPath $extracted) { throw 'Refusing stale runtime extraction directory' }
New-Item -ItemType Directory -Path $extracted | Out-Null
& "$env:SystemRoot/System32/expand.exe" $archive '-F:*' $extracted | Out-Null
if ($LASTEXITCODE) { throw 'WebView2 CAB extraction failed' }
$executables = @(Get-ChildItem -LiteralPath $extracted -Recurse -Filter msedgewebview2.exe -File)
if ($executables.Count -ne 1) { throw 'Expected exactly one Microsoft runtime executable' }
$exe = $executables[0]
$signature = Get-AuthenticodeSignature -LiteralPath $exe.FullName
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)') { throw 'Microsoft WebView2 publisher signature validation failed' }
if ($exe.VersionInfo.ProductVersion -ne $version) { throw 'Unexpected Microsoft WebView2 version' }
Copy-Item -LiteralPath $exe.Directory.FullName -Destination $destination -Recurse
$notice = "Microsoft WebView2 Fixed Runtime $version x64`nOfficial product: https://developer.microsoft.com/microsoft-edge/webview2/`nSource archive: $url`nSHA-256: $expected`nPreserve Microsoft notices/license files included with this runtime.`nFixed runtime security updates require updating this pin and rebuilding the portable package."
Set-Content -LiteralPath (Join-Path $destination 'MICROTHINGS-RUNTIME-SOURCE.txt') -Value $notice -Encoding utf8
Write-Output "Verified Microsoft WebView2 $version x64"
