#!/usr/bin/env pwsh
# Offline mechanical smoke; semantic skill work belongs to the current agent.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'spec-kit-files.json') -Raw | ConvertFrom-Json
function Assert($condition, [string]$message) { if (-not $condition) { throw $message } }
Assert (@($manifest.files | Sort-Object -Unique).Count -eq $manifest.files.Count) 'Duplicate manifest entries'
foreach ($file in $manifest.files) {
    Assert (-not [IO.Path]::IsPathRooted($file) -and $file -notmatch '(^|/)\.\.(/|$)') 'Manifest paths must be relative and contained'
    Assert (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf) "Missing shared file: $file"
}
foreach ($property in $manifest.upstream_sha256.PSObject.Properties) {
    $actual = (Get-FileHash -LiteralPath (Join-Path $root $property.Name) -Algorithm SHA256).Hash.ToLowerInvariant()
    Assert ($actual -eq $property.Value) "Upstream drift: $($property.Name)"
}
foreach ($command in @('specify','clarify','plan','checklist','tasks','analyze','implement','constitution','converge')) {
    $skill = Get-Content -LiteralPath (Join-Path $root ".agents/skills/speckit-$command/SKILL.md") -Raw
    Assert ($skill -match "name: .speckit-$command." -and $skill -match 'version: "1.4.8"') "Invalid skill: $command"
}
$init = Get-Content -LiteralPath (Join-Path $root '.specify/init-options.json') -Raw | ConvertFrom-Json
Assert ($init.speckit_version -eq $manifest.version -and $init.integration -eq 'codex' -and $init.script -eq 'ps') 'Initialization/version mismatch'
# Git checks work after clone; the isolated fixture below intentionally has no Git.
Push-Location $root
try {
    $gitRoot = & git rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -eq 0 -and [IO.Path]::GetFullPath("$gitRoot") -eq [IO.Path]::GetFullPath($root)) {
        foreach ($file in $manifest.files) {
            & git check-ignore --no-index -q -- $file
            Assert ($LASTEXITCODE -eq 1) "Shared file is ignored: $file"
        }
        foreach ($private in @('.agents/auth.json','.agents/skills/other/SKILL.md','.agents/skills/speckit-plan/local.json','.specify/feature.json','.specify/workflows/runs/test.json','.specify/private.json','.codex/config.toml','nested/AGENTS.md','CONTEXT.md','opencode.json','.security-tools/cache','.security-audit/report.log')) {
            & git check-ignore --no-index -q -- $private
            Assert ($LASTEXITCODE -eq 0) "Private state is not ignored: $private"
        }
        $visible = @(& git ls-files --cached --others --exclude-standard -- .agents .specify)
        Assert ($LASTEXITCODE -eq 0) 'Cannot inspect shared file inventory'
        foreach ($file in $visible) { Assert ($file -in $manifest.files) "Unexpected shared agent/tool file: $file" }
    }
} finally { Pop-Location }

# Only generated fixture content is removed. Never mutate the real feature pointer.
$tempRoot = [IO.Path]::GetTempPath()
$trial = Join-Path $tempRoot ('microthings-speckit-' + [guid]::NewGuid().ToString('N'))
$oldInit = $env:SPECIFY_INIT_DIR
$oldFeature = $env:SPECIFY_FEATURE_DIRECTORY
$oldFeatureName = $env:SPECIFY_FEATURE
function Run-Script([string]$name, [string[]]$arguments) {
    $lines = & pwsh -NoProfile -File (Join-Path $trial ".specify/scripts/powershell/$name.ps1") @arguments
    Assert ($LASTEXITCODE -eq 0) "Official script failed: $name"
    $json = @($lines | Where-Object { "$_" -match '^\{' })
    Assert ($json.Count -gt 0) "No JSON from $name"
    return ($json[-1] | ConvertFrom-Json)
}
try {
    New-Item -ItemType Directory -Path $trial | Out-Null
    foreach ($file in $manifest.files | Where-Object { $_ -like '.specify/*' -or $_ -like '.agents/*' }) {
        $target = Join-Path $trial $file
        New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
        Copy-Item -LiteralPath (Join-Path $root $file) -Destination $target
    }
    $env:SPECIFY_INIT_DIR = $trial
    $env:SPECIFY_FEATURE_DIRECTORY = 'specs/001-docs-smoke'
    $env:SPECIFY_FEATURE = $null
    $feature = Join-Path $trial $env:SPECIFY_FEATURE_DIRECTORY
    New-Item -ItemType Directory -Path (Join-Path $feature 'checklists') -Force | Out-Null
    $spec = Run-Script 'resolve-template' @('spec-template','-Json')
    Assert ($spec.TEMPLATE_CONTENT -match 'User Scenarios') 'Spec template did not resolve'
    @'
# Feature Specification: fixture documentation
## User Scenarios & Testing
US1: A maintainer can read a synthetic greeting. Given the fixture, when opened, it says Hello.
## Requirements
FR-001: Add greeting.md containing Hello; touch no application code.
## Success Criteria
SC-001: greeting.md is exactly Hello followed by a newline.
## Clarifications
Scope, privacy and acceptance are explicit; no material ambiguity.
'@ | Set-Content -LiteralPath (Join-Path $feature 'spec.md') -Encoding utf8
    $paths = Run-Script 'check-prerequisites' @('-Json','-PathsOnly')
    Assert ($paths.FEATURE_SPEC -eq (Join-Path $feature 'spec.md')) 'Feature resolution failed'
    $plan = Run-Script 'setup-plan' @('-Json')
    Assert (Test-Path -LiteralPath $plan.IMPL_PLAN) 'Plan was not created'
    '# Plan: write synthetic greeting.md; no runtime, network, dependencies or protected changes. Constitution gates pass.' | Set-Content -LiteralPath $plan.IMPL_PLAN
    '- [x] Requirements specify exact greeting, scope and success criterion. Reviewer: fixture harness.' | Set-Content -LiteralPath (Join-Path $feature 'checklists/requirements.md')
    $tasks = Run-Script 'setup-tasks' @('-Json')
    Assert ($tasks.TASKS_TEMPLATE_CONTENT -match 'регрессий обязательно') 'Project mandatory-test override was not resolved'
    '- [ ] T001 [US1] Write greeting.md and verify exact Hello newline (FR-001/SC-001).' | Set-Content -LiteralPath (Join-Path $feature 'tasks.md')
    $ready = Run-Script 'check-prerequisites' @('-Json','-RequireSpec','-RequireTasks','-IncludeTasks')
    Assert ($ready.AVAILABLE_DOCS -contains 'tasks.md') 'Analyze/Implement prerequisites failed'
    # Mechanical fixture implementation, not AI invocation or proof of semantic analysis.
    [IO.File]::WriteAllText((Join-Path $feature 'greeting.md'), "Hello`n")
    Assert ([IO.File]::ReadAllText((Join-Path $feature 'greeting.md')) -ceq "Hello`n") 'Fixture verification failed'
    '- [x] T001 [US1] greeting.md verified against FR-001/SC-001.' | Set-Content -LiteralPath (Join-Path $feature 'tasks.md')
    Write-Output "PASS: $($manifest.files.Count) shared files; upstream hashes; 9 skills; template/feature/plan/checklist/tasks/prerequisites; fixture implementation."
} finally {
    $env:SPECIFY_INIT_DIR = $oldInit
    $env:SPECIFY_FEATURE_DIRECTORY = $oldFeature
    $env:SPECIFY_FEATURE = $oldFeatureName
    $resolved = [IO.Path]::GetFullPath($trial)
    $allowed = [IO.Path]::GetFullPath($tempRoot).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    Assert ($resolved.StartsWith($allowed, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path $resolved -Leaf) -like 'microthings-speckit-*') 'Unsafe cleanup target'
    if (Test-Path -LiteralPath $resolved) { Remove-Item -LiteralPath $resolved -Recurse -Force }
}
