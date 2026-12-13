<#
  One-time setup for a Windows PC that already has the job-automation folder.

  Installs Node.js (portable if needed), npm dependencies, Playwright Chromium,
  pairs with a 6-digit code, installs login auto-start, and starts the agent.

  For a fresh PC, download start-agent.cmd from the dashboard instead.
#>
[CmdletBinding()]
param(
  [string]$Code,
  [string]$Server,
  [string]$RepoPath,
  [switch]$NoAutostart,
  [switch]$SetupOnly,
  [switch]$NoInstall
)

$ErrorActionPreference = "Stop"

function Info($m) { Write-Host "[job-agent] $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "[job-agent] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[job-agent] $m" -ForegroundColor Yellow }

function Find-Repo {
  if ($RepoPath) {
    if (Test-Path (Join-Path $RepoPath "agent\agent.mjs")) {
      return (Resolve-Path $RepoPath).Path
    }
    return $null
  }
  $here = Split-Path -Parent $PSScriptRoot
  if ($here -and (Test-Path (Join-Path $here "agent\agent.mjs"))) { return $here }
  $candidates = @(
    (Join-Path $env:USERPROFILE "job-automation"),
    (Join-Path $env:USERPROFILE "OneDrive\Documents\job-automation"),
    (Join-Path $env:USERPROFILE "Documents\job-automation"),
    "C:\job-automation",
    "D:\job-automation"
  )
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path (Join-Path $candidate "agent\agent.mjs"))) {
      return (Resolve-Path $candidate).Path
    }
  }
  return $null
}

$repo = Find-Repo
if (-not $repo) {
  Warn "Could not find the Job Radar project (agent\agent.mjs)."
  Warn "Pass -RepoPath C:\path\to\job-automation."
  exit 1
}

$runner = Join-Path $repo "scripts\run-agent.ps1"
$autostart = Join-Path $repo "scripts\install-agent-autostart.ps1"
if (-not (Test-Path $runner)) {
  Warn "Missing launcher: $runner"
  exit 1
}

$launchArgs = @(
  "-NoProfile", "-ExecutionPolicy", "Bypass",
  "-File", $runner,
  "-RepoPath", $repo,
  "-Prompt"
)
if ($Code) { $launchArgs += @("-Code", $Code) }
if ($Server) { $launchArgs += @("-Server", $Server) }
if ($SetupOnly) { $launchArgs += "-SetupOnly" }
if ($NoInstall) { $launchArgs += "-NoInstall" }

& powershell.exe @launchArgs
if ($LASTEXITCODE -ne 0) {
  Warn "Setup did not finish (exit $LASTEXITCODE). Fix the message above and run setup-agent.cmd again."
  exit $LASTEXITCODE
}

if (-not $SetupOnly -and -not $NoAutostart) {
  if (-not (Test-Path $autostart)) {
    Warn "Missing auto-start installer: $autostart"
    exit 1
  }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $autostart -RepoPath $repo
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Ok "Setup complete."
Ok "Project: $repo"
Ok "Log: $env:APPDATA\job-agent\agent.log"
Ok "Check anytime with: npm run agent:status"