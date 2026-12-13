# Build the downloadable agent bundle into public/downloads/job-agent.zip
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$src = Join-Path $repoRoot "agent"
$outDir = Join-Path $repoRoot "public\downloads"
$out = Join-Path $outDir "job-agent.zip"

if (-not (Test-Path $src)) {
    Write-Host "no agent/ directory - skipping bundle"
    exit 0
}

New-Item -ItemType Directory -Force -Path $outDir | Out-Null
if (Test-Path $out) { Remove-Item $out -Force }
Compress-Archive -Path (Join-Path $src "*") -DestinationPath $out -Force
Write-Host "agent bundle: $out"