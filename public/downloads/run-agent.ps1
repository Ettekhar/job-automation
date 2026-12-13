<#
  Finds the Job Radar project and starts the agent.

  Fresh PC: installs Node.js (portable, no admin) if needed, npm dependencies,
  and the Playwright Chromium browser. It can pair with a 6-digit code.

  - Safe to run repeatedly: it will not start a second copy.
  - Used by start-agent.cmd, setup-agent.cmd, the downloadable one-click
    launcher, and the Windows login auto-start.
  - `-Status` shows paths, versions, pairing state, PID and last log lines.
  - `-SetupOnly` installs prerequisites and exits without pairing/starting.
  - `-NoInstall` never downloads anything (fails with instructions instead).
#>
[CmdletBinding()]
param(
  [switch]$Status,
  [switch]$Once,
  [switch]$Foreground,
  [switch]$Prompt,
  [switch]$SetupOnly,
  [switch]$NoInstall,
  [switch]$Reinstall,
  [string]$Code,
  [string]$Server,
  [string]$RepoPath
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

  # Normal case: this script lives in <repo>\scripts.
  $here = Split-Path -Parent $PSScriptRoot
  if ($here -and (Test-Path (Join-Path $here "agent\agent.mjs"))) { return $here }

  # Fallback: look in the usual places if the folder was moved/copied.
  $candidates = @(
    (Join-Path $env:USERPROFILE "job-automation"),
    (Join-Path $env:USERPROFILE "OneDrive\Documents\job-automation"),
    (Join-Path $env:USERPROFILE "Documents\job-automation"),
    (Join-Path $env:USERPROFILE "OneDrive\Desktop\job-automation"),
    (Get-Location).Path,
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

function Get-DefaultServer($repo) {
  if ($env:JOB_AGENT_SERVER) { return $env:JOB_AGENT_SERVER.Trim().TrimEnd('/') }

  $envFile = Join-Path $repo ".env"
  if (Test-Path $envFile) {
    $line = Get-Content $envFile | Where-Object { $_ -match '^\s*WORKER_URL\s*=' } | Select-Object -First 1
    if ($line) {
      $value = ($line -split '=', 2)[1].Trim().Trim('"').Trim("'")
      if ($value -and $value -notmatch '<' -and $value -match '^https?://') {
        return $value.TrimEnd('/')
      }
    }
  }

  return "https://job-automation.taion16240.workers.dev"
}

function Resolve-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $candidates = @()
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe") }
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe") }
  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
    $candidates += (Join-Path $env:LOCALAPPDATA "nodejs\node.exe")
  }
  if ($env:USERPROFILE) {
    $candidates += (Join-Path $env:USERPROFILE "scoop\apps\nodejs\current\node.exe")
  }
  if ($env:APPDATA) {
    $candidates += (Join-Path $env:APPDATA "nvm\node.exe")
  }

  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }

  $portableRoot = Join-Path $env:LOCALAPPDATA "job-agent\node"
  if (Test-Path $portableRoot) {
    $found = Get-ChildItem $portableRoot -Filter node.exe -Recurse -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($found) { return $found.FullName }
  }

  $nvmRoot = Join-Path $env:APPDATA "nvm"
  if (Test-Path $nvmRoot) {
    $found = Get-ChildItem $nvmRoot -Filter node.exe -Recurse -Depth 2 -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($found) { return $found.FullName }
  }

  return $null
}

function Install-PortableNode {
  $archRaw = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  $arch = if ($archRaw -eq "ARM64") { "arm64" } else { "x64" }

  Info "Downloading a portable Node.js LTS for win-$arch (no admin needed)..."
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $index = Invoke-RestMethod "https://nodejs.org/dist/index.json" -UseBasicParsing -TimeoutSec 60
  $release = $index | Where-Object {
    $_.lts -ne $false -and ($_.files -contains "win-$arch-zip")
  } | Select-Object -First 1
  if (-not $release) { throw "No Node.js LTS build found for win-$arch." }

  $version = $release.version
  $zipName = "node-$version-win-$arch.zip"
  $url = "https://nodejs.org/dist/$version/$zipName"
  $dest = Join-Path $env:LOCALAPPDATA "job-agent\node"
  New-Item -ItemType Directory -Force -Path $dest | Out-Null

  $zip = Join-Path $env:TEMP $zipName
  Info "Downloading $url ..."
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 300
  Unblock-File $zip -ErrorAction SilentlyContinue

  Info "Extracting Node.js..."
  Expand-Archive -Path $zip -DestinationPath $dest -Force
  Remove-Item $zip -Force -ErrorAction SilentlyContinue

  $found = Get-ChildItem $dest -Filter node.exe -Recurse | Select-Object -First 1
  if (-not $found) { throw "The Node.js download did not contain node.exe." }
  return $found.FullName
}

function Get-AgentProcesses {
  try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -match 'agent[\\/]agent\.mjs' }
  } catch {
    @()
  }
}

function Test-Deps($repo) {
  (Test-Path (Join-Path $repo "node_modules\playwright\package.json")) -and
  (Test-Path (Join-Path $repo "node_modules\express\package.json"))
}

function Test-Browser {
  $path = if ($env:PLAYWRIGHT_BROWSERS_PATH) {
    $env:PLAYWRIGHT_BROWSERS_PATH
  } else {
    Join-Path $env:LOCALAPPDATA "ms-playwright"
  }
  if (-not (Test-Path $path)) { return $null }
  $dir = Get-ChildItem $path -Directory -Filter "chromium-*" -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
  if ($dir) { return $dir.Name }
  return $null
}

$repo = Find-Repo
if (-not $repo) {
  Warn "Could not find the Job Radar project (agent\agent.mjs)."
  Warn "Copy or clone the job-automation folder, then run this again."
  exit 1
}
Set-Location $repo

$configPath = Join-Path $env:APPDATA "job-agent\config.json"
$logPath = Join-Path $env:APPDATA "job-agent\agent.log"
$server = if ($Server) { $Server.TrimEnd('/') } else { Get-DefaultServer $repo }

$nodeExe = Resolve-Node
$nodeVersion = $null
if ($nodeExe) {
  try { $nodeVersion = (& $nodeExe -v 2>$null) } catch { $nodeVersion = $null }
}
$depsReady = Test-Deps $repo
$browser = Test-Browser
$running = @(Get-AgentProcesses)

if ($Status) {
  Ok "Project: $repo"
  Ok "Server:  $server"
  if ($nodeExe) {
    Ok "Node:    $nodeVersion ($nodeExe)"
  } else {
    Warn "Node:    not found (run start-agent.cmd to install it)"
  }
  if ($depsReady) { Ok "Deps:    ready" } else { Warn "Deps:    missing (run start-agent.cmd)" }
  if ($browser) { Ok "Browser: $browser" } else { Warn "Browser: missing (run start-agent.cmd)" }
  if (Test-Path $configPath) {
    Ok "Paired:  yes"
  } else {
    Warn "Paired:  no"
  }
  if ($running.Count) {
    Ok "Agent:   running (PID $($running.ProcessId -join ', '))"
  } else {
    Warn "Agent:   stopped"
  }
  if (Test-Path $logPath) {
    Write-Host ""
    Write-Host "Last log lines:" -ForegroundColor Cyan
    Get-Content $logPath -Tail 8
  }
  exit 0
}

# Node.js -----------------------------------------------------------------
if (-not $nodeExe -or -not $nodeVersion) {
  if ($NoInstall) {
    Warn "Node.js is not installed. Install Node.js 20+ from https://nodejs.org/ and run this again."
    exit 1
  }
  try {
    $nodeExe = Install-PortableNode
    $nodeVersion = & $nodeExe -v
  } catch {
    Warn "Could not install Node.js automatically: $($_.Exception.Message)"
    Warn "Install Node.js 20+ from https://nodejs.org/en/download and run this again."
    exit 1
  }
}

$nodeDir = Split-Path -Parent $nodeExe
$env:PATH = "$nodeDir;$env:PATH"

$major = 0
try { $major = [int](($nodeVersion -replace '^v', '') -split '\.')[0] } catch { $major = 0 }
if ($major -lt 20) {
  if ($NoInstall) {
    Warn "Node $nodeVersion is too old (need 20+)."
    exit 1
  }
  Warn "Node $nodeVersion is older than 20. Downloading a portable Node.js LTS..."
  try {
    $portable = Install-PortableNode
    $portableVersion = & $portable -v
    $portableMajor = [int](($portableVersion -replace '^v', '') -split '\.')[0]
    if ($portableMajor -ge 20) {
      $nodeExe = $portable
      $nodeVersion = $portableVersion
      $major = $portableMajor
      $nodeDir = Split-Path -Parent $nodeExe
      $env:PATH = "$nodeDir;$env:PATH"
    }
  } catch {
    Warn "Portable Node.js install failed: $($_.Exception.Message)"
  }
  if ($major -lt 20) { Warn "Continuing with Node $nodeVersion. Some commands may fail." }
}
Ok "Node.js $nodeVersion"

$npmCmd = Join-Path $nodeDir "npm.cmd"
$npxCmd = Join-Path $nodeDir "npx.cmd"
$npm = if (Test-Path $npmCmd) { $npmCmd } else { (Get-Command npm -ErrorAction SilentlyContinue).Source }
$npx = if (Test-Path $npxCmd) { $npxCmd } else { (Get-Command npx -ErrorAction SilentlyContinue).Source }
if (-not $npm) {
  Warn "npm was not found next to Node.js. Reinstall Node.js 20+ from https://nodejs.org/."
  exit 1
}

# Pairing ----------------------------------------------------------------
# Pair before the long installs so a 10-minute code does not expire while
# npm/Chromium are downloading.
if (-not $SetupOnly -and -not (Test-Path $configPath)) {
  if (-not $Code -and $Prompt) {
    Warn "This PC is not paired yet."
    Warn "Open $server/devices, click 'Pair a device', and copy the 6-digit code."
    try { $Code = Read-Host "Pairing code" } catch { $Code = "" }
  }
  if ($Code) {
    if ($Code -notmatch '^\d{6}$') {
      Warn "The pairing code must be six digits."
      exit 2
    }
    Info "Pairing with $server ..."
    & $nodeExe agent\pair.mjs --server $server --code $Code
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $configPath)) {
      Warn "Pairing failed. Generate a fresh code and try again."
      exit 2
    }
    Ok "Paired."
  } else {
    Warn "This PC is not paired yet."
    Warn "Open $server/devices, click 'Pair a device', then run:"
    Warn "  start-agent.cmd -Code 123456"
    exit 2
  }
} elseif ($Code) {
  Warn "This PC is already paired; ignoring the supplied code."
  Warn "To replace the pairing, delete $configPath and run this again."
}

# Dependencies -----------------------------------------------------------
if ($Reinstall -or -not (Test-Deps $repo)) {
  if ($NoInstall) {
    Warn "npm dependencies are missing. Run: npm ci"
    exit 1
  }
  Info "Installing npm dependencies (first run, this can take a minute)..."
  Push-Location $repo
  try {
    $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1"
    $npmExit = 1
    if (Test-Path (Join-Path $repo "package-lock.json")) {
      & $npm ci
      $npmExit = $LASTEXITCODE
    }
    if ($npmExit -ne 0) {
      Info "npm ci did not complete; trying npm install..."
      & $npm install
      $npmExit = $LASTEXITCODE
    }
  } finally {
    Remove-Item Env:\PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD -ErrorAction SilentlyContinue
    Pop-Location
  }
  if ($npmExit -ne 0 -or -not (Test-Deps $repo)) {
    Warn "Dependency install failed. Run 'npm install' in $repo to see the full error."
    exit 1
  }
}

# Playwright Chromium ----------------------------------------------------
if (-not (Test-Browser)) {
  if ($NoInstall) {
    Warn "Playwright Chromium is missing. Run: npx playwright install chromium"
    exit 1
  }
  if (-not $npx) {
    Warn "npx was not found next to Node.js. Reinstall Node.js 20+."
    exit 1
  }
  Info "Installing Chromium for Playwright (first run, ~150 MB)..."
  Push-Location $repo
  try { & $npx --yes playwright install chromium } finally { Pop-Location }
  if (-not (Test-Browser)) {
    Warn "Chromium install did not complete. Run: npx playwright install chromium"
    exit 1
  }
}

if ($SetupOnly) {
  Ok "Setup complete."
  if (-not (Test-Path $configPath)) {
    Ok "Next: pair this PC with a code from $server/devices"
    Ok "  start-agent.cmd -Code 123456"
  } else {
    Ok "Next: start it with start-agent.cmd"
  }
  exit 0
}

# Start ------------------------------------------------------------------
$running = @(Get-AgentProcesses)
if ($running.Count -and -not $Once -and -not $Foreground) {
  Ok "Agent is already running (PID $($running.ProcessId -join ', '))."
  Ok "Log: $logPath"
  exit 0
}
if ($running.Count) {
  Warn "Another agent is already running (PID $($running.ProcessId -join ', '))."
  Warn "Starting a second copy may cause command claim conflicts."
}

$agentDir = Join-Path $env:APPDATA "job-agent"
New-Item -ItemType Directory -Force -Path $agentDir | Out-Null
$stdout = Join-Path $agentDir "agent.out.log"
$stderr = Join-Path $agentDir "agent.err.log"

if ($Once) {
  Info "Running one poll cycle..."
  & $nodeExe agent\agent.mjs --once
  exit $LASTEXITCODE
}

if ($Foreground) {
  Info "Starting agent in this window (Ctrl+C to stop)..."
  & $nodeExe agent\agent.mjs
  exit $LASTEXITCODE
}

Info "Starting agent in the background..."
Start-Process -FilePath $nodeExe `
  -ArgumentList "agent/agent.mjs" `
  -WorkingDirectory $repo `
  -WindowStyle Hidden `
  -RedirectStandardOutput $stdout `
  -RedirectStandardError $stderr | Out-Null

Start-Sleep -Seconds 3
$started = @(Get-AgentProcesses)
if ($started.Count) {
  Ok "Agent started (PID $($started.ProcessId -join ', '))."
  Ok "Log: $logPath"
  exit 0
}

Warn "Agent did not stay running. Check $stderr"
if (Test-Path $stderr) { Get-Content $stderr -Tail 10 }
exit 1