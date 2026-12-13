<#
  Teletalk Job Notifier - local helper installer (Windows)

  The hosted dashboard runs in your browser and cannot launch Playwright on
  this PC by itself. This one-time script installs the helper that the hosted
  "Scrape Now" / "Autofill" buttons call over http://127.0.0.1:3000.

  Usage (PowerShell):
    powershell -ExecutionPolicy Bypass -File .\install-local-helper.ps1
    powershell -ExecutionPolicy Bypass -File .\install-local-helper.ps1 -RepoPath C:\path\to\job-automation
    powershell -ExecutionPolicy Bypass -File .\install-local-helper.ps1 -RepoUrl https://github.com/you/job-automation.git
#>
param(
  [string]$RepoPath = (Join-Path $env:USERPROFILE "job-automation"),
  [string]$RepoUrl = "",
  [int]$Port = 3000,
  [switch]$NoStart
)

$ErrorActionPreference = "Stop"
function Info($m) { Write-Host "[helper] $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "[helper] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[helper] $m" -ForegroundColor Yellow }

# 1. Node.js
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Warn "Node.js not found."
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Info "Installing Node.js LTS with winget..."
    winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
      [System.Environment]::GetEnvironmentVariable("Path", "User")
    $node = Get-Command node -ErrorAction SilentlyContinue
  }
}
if (-not $node) {
  Warn "Could not install Node.js automatically."
  Warn "Install Node.js LTS from https://nodejs.org/ and run this script again."
  Start-Process "https://nodejs.org/en/download"
  exit 1
}
Ok "Node.js: $((& node -v))"

# 2. Locate or clone the project
if (-not (Test-Path (Join-Path $RepoPath "server.mjs"))) {
  if ($RepoUrl) {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
      Warn "git is required to clone $RepoUrl"
      exit 1
    }
    Info "Cloning $RepoUrl into $RepoPath ..."
    git clone $RepoUrl $RepoPath
  } else {
    Warn "Project not found at $RepoPath"
    Warn "Pass -RepoPath <folder containing server.mjs> or -RepoUrl <git url>."
    exit 1
  }
}
Set-Location $RepoPath
Ok "Project: $RepoPath"

# 3. Dependencies
if (Test-Path (Join-Path $RepoPath "package-lock.json")) {
  Info "Installing dependencies (npm ci)..."
  npm ci
} else {
  Info "Installing dependencies (npm install)..."
  npm install
}

# 4. Environment file
$envPath = Join-Path $RepoPath ".env"
$examplePath = Join-Path $RepoPath ".env.example"
if (-not (Test-Path $envPath) -and (Test-Path $examplePath)) {
  Copy-Item $examplePath $envPath
  Info "Created .env from .env.example"
}
$envText = if (Test-Path $envPath) { Get-Content $envPath -Raw } else { "" }
if ($envText -notmatch "(?m)^PORT=") {
  Add-Content $envPath "`nPORT=$Port"
}

# 5. Playwright Chromium
try {
  Info "Ensuring Playwright Chromium is installed..."
  npx --yes playwright install chromium
} catch {
  Warn "Playwright browser install skipped: $($_.Exception.Message)"
}

# 6. Start
if ($NoStart) {
  Ok "Setup complete. Start it later with: npm start"
  exit 0
}
if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
  Ok "A server is already listening on port $Port — opening http://localhost:$Port"
  Start-Process "http://localhost:$Port"
  exit 0
}
Info "Starting the local helper..."
Start-Process -FilePath "node" -ArgumentList "server.mjs" -WorkingDirectory $RepoPath -WindowStyle Minimized
Start-Sleep -Seconds 3
Ok "Helper started. Local dashboard: http://localhost:$Port"
Ok "Return to the hosted dashboard and click Retry."
Start-Process "http://localhost:$Port"
