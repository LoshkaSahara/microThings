#!/usr/bin/env pwsh
# Development-only recovery. Does not re-run init or overwrite project policy.
[CmdletBinding()]
param([switch]$Offline)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'spec-kit-files.json') -Raw | ConvertFrom-Json
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) { throw 'Install uv first: https://docs.astral.sh/uv/getting-started/installation/' }
$names = @('UV_CACHE_DIR', 'UV_TOOL_DIR', 'UV_TOOL_BIN_DIR', 'UV_PYTHON_INSTALL_DIR')
$saved = @{}
foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
    $env:UV_CACHE_DIR = Join-Path $root '.security-tools/uv-cache'
    $env:UV_TOOL_DIR = Join-Path $root '.security-tools/spec-kit-tools'
    $env:UV_TOOL_BIN_DIR = Join-Path $root '.security-tools/spec-kit-bin'
    $env:UV_PYTHON_INSTALL_DIR = Join-Path $root '.security-tools/uv-python'
    $exe = if ($IsWindows) { 'specify.exe' } else { 'specify' }
    $cli = Join-Path $env:UV_TOOL_BIN_DIR $exe
    $toolEnv = Join-Path $env:UV_TOOL_DIR 'specify-cli'
    $sourceMatches = $false
    if (Test-Path -LiteralPath $toolEnv) {
        $receipts = @(Get-ChildItem -LiteralPath $toolEnv -Recurse -Filter direct_url.json -File | Where-Object { $_.Directory.Name -eq "specify_cli-$($manifest.version).dist-info" })
        foreach ($receipt in $receipts) {
            $source = Get-Content -LiteralPath $receipt.FullName -Raw | ConvertFrom-Json
            if ($source.url -eq 'https://github.com/github/spec-kit.git' -and $source.vcs_info.commit_id -eq $manifest.commit) { $sourceMatches = $true }
        }
    }
    if ($sourceMatches -and (Test-Path -LiteralPath $cli)) {
        $existing = & $cli --version
        if ($LASTEXITCODE -eq 0 -and "$existing" -match [regex]::Escape($manifest.version)) {
            Write-Output "$existing (pinned source verified; already installed)"
            return
        }
    }
    $options = @('tool', 'install', '--force', '--python', '3.13', 'specify-cli', '--from', "git+https://github.com/github/spec-kit.git@$($manifest.commit)")
    if ($Offline) { $options += '--offline' }
    & uv @options
    if ($LASTEXITCODE -ne 0) { throw 'Spec Kit installation failed; no project files were regenerated.' }
    $version = & $cli --version
    if ($LASTEXITCODE -ne 0 -or "$version" -notmatch [regex]::Escape($manifest.version)) { throw 'Installed CLI version does not match the manifest.' }
    Write-Output $version
    Write-Output 'CLI restored under .security-tools/spec-kit-bin. Shared skills/templates are already versioned; do not re-run init over project policy.'
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
}
