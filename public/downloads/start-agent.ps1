<#
  Job Radar - one-click agent setup for a fresh Windows PC.

  Download this from the dashboard (Devices -> Download start-agent.cmd) and
  double-click the .cmd. It finds the project (or downloads the current source
  from the dashboard), installs the latest launcher, then installs Node.js,
  dependencies, and Chromium, pairs this PC, installs login auto-start, and
  starts the agent.

  Safe to run again: it reuses the existing project and will not start a
  second agent.
#>
[CmdletBinding()]
param(
  [string]$Code,
  [string]$Server,
  [string]$RepoPath,
  [string]$RepoUrl = "https://github.com/Ettekhar/job-automation.git",
  [switch]$NoAutostart,
  [switch]$SetupOnly,
  [switch]$NoInstall,
  [switch]$Status
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Info($m) { Write-Host "[job-radar] $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "[job-radar] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[job-radar] $m" -ForegroundColor Yellow }

$Base = if ($env:JOB_RADAR_BASE) {
  $env:JOB_RADAR_BASE.Trim().TrimEnd('/')
} else {
  "https://job-automation.taion16240.workers.dev"
}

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
    (Join-Path $env:USERPROFILE "OneDrive\Desktop\job-automation"),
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

function Get-ZipUrl($url) {
  if ($url -match '^https?://github\.com/([^/]+)/([^/]+?)(?:\.git)?/?$') {
    return "https://github.com/$($Matches[1])/$($Matches[2])/archive/refs/heads/main.zip"
  }
  return ""
}

function Install-FromZip($url, $dest) {
  $zipUrl = Get-ZipUrl $url
  if (-not $zipUrl) { return $false }

  $zip = Join-Path $env:TEMP ("job-radar-source-" + [guid]::NewGuid().ToString("N") + ".zip")
  $extract = Join-Path $env:TEMP ("job-radar-source-" + [guid]::NewGuid().ToString("N"))
  try {
    Info "Downloading the project ZIP..."
    Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing -TimeoutSec 300
    Unblock-File $zip -ErrorAction SilentlyContinue
    Expand-Archive -Path $zip -DestinationPath $extract -Force
    $inner = Get-ChildItem $extract -Directory | Select-Object -First 1
    if (-not $inner) { return $false }
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item (Join-Path $inner.FullName "*") $dest -Recurse -Force
    return (Test-Path (Join-Path $dest "agent\agent.mjs"))
  } catch {
    Warn "ZIP download failed: $($_.Exception.Message)"
    return $false
  } finally {
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Install-FromBundle($baseUrl, $dest) {
  $zipUrl = "$baseUrl/downloads/job-automation-source.zip"
  $zip = Join-Path $env:TEMP ("job-radar-source-" + [guid]::NewGuid().ToString("N") + ".zip")
  $extract = Join-Path $env:TEMP ("job-radar-source-" + [guid]::NewGuid().ToString("N"))
  try {
    Info "Downloading the current agent source..."
    Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing -TimeoutSec 300
    Unblock-File $zip -ErrorAction SilentlyContinue
    Expand-Archive -Path $zip -DestinationPath $extract -Force
    if (-not (Test-Path (Join-Path $extract "agent\agent.mjs"))) { return $false }
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item (Join-Path $extract "*") $dest -Recurse -Force
    return (Test-Path (Join-Path $dest "agent\agent.mjs"))
  } catch {
    Warn "Source bundle download failed: $($_.Exception.Message)"
    return $false
  } finally {
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$repo = Find-Repo

if (-not $repo -and $Status) {
  Warn "Project not found. Run start-agent.cmd without -Status to install it."
  exit 1
}

if (-not $repo) {
  $dest = if ($RepoPath) { $RepoPath } else { Join-Path $env:USERPROFILE "job-automation" }

  if (Test-Path (Join-Path $dest "agent\agent.mjs")) {
    $repo = (Resolve-Path $dest).Path
  } elseif (Test-Path $dest) {
    Warn "$dest already exists but is not a Job Radar project."
    Warn "Move that folder, or pass -RepoPath C:\path\to\job-automation."
    exit 1
  } else {
    Info "Project not found. Setting it up in $dest ..."

    # The dashboard bundle is the source of truth. A GitHub clone is only a
    # fallback for older deployments that do not have the bundle yet.
    $cloned = Install-FromBundle $Base $dest

    if (-not $cloned -and (Test-Path $dest) -and -not (Test-Path (Join-Path $dest "agent\agent.mjs"))) {
      Remove-Item $dest -Recurse -Force -ErrorAction SilentlyContinue
    }

    if (-not $cloned -and (Get-Command git -ErrorAction SilentlyContinue)) {
      try {
        Info "Source bundle unavailable; cloning $RepoUrl ..."
        & git clone --depth 1 $RepoUrl $dest
        $cloned = ($LASTEXITCODE -eq 0) -and (Test-Path (Join-Path $dest "agent\agent.mjs"))
      } catch {
        $cloned = $false
      }
    }

    if (-not $cloned) {
      Info "Trying the GitHub ZIP download instead..."
      $cloned = Install-FromZip $RepoUrl $dest
    }

    if (-not $cloned -or -not (Test-Path (Join-Path $dest "agent\agent.mjs"))) {
      Warn "Could not download the project automatically."
      Warn "Copy the job-automation folder to $dest and run start-agent.cmd again."
      Warn "Or run: start-agent.cmd -RepoPath C:\path\to\job-automation"
      exit 1
    }
    $repo = (Resolve-Path $dest).Path
  }
}

Ok "Project: $repo"

# Refresh the launcher scripts from the dashboard so an older clone still
# gets the latest setup logic.
$scriptsDir = Join-Path $repo "scripts"
New-Item -ItemType Directory -Force -Path $scriptsDir | Out-Null
$stamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
foreach ($name in @("run-agent.ps1", "install-agent-autostart.ps1")) {
  $target = Join-Path $scriptsDir $name
  $url = "$Base/downloads/$name" + "?t=" + $stamp
  try {
    Info "Fetching the latest $name ..."
    Invoke-WebRequest -Uri $url -OutFile $target -UseBasicParsing -TimeoutSec 60
    Unblock-File $target -ErrorAction SilentlyContinue
  } catch {
    if (Test-Path $target) {
      Warn "Could not refresh $name; using the existing copy."
    } else {
      Warn "Could not download $name from $url"
      Warn "Check your connection and run start-agent.cmd again."
      exit 1
    }
  }
}

$runner = Join-Path $scriptsDir "run-agent.ps1"
if (-not (Test-Path $runner)) {
  Warn "Missing launcher: $runner"
  exit 1
}

$launchArgs = @(
  "-NoProfile", "-ExecutionPolicy", "Bypass",
  "-File", $runner,
  "-RepoPath", $repo
)
if (-not $Status -and -not $SetupOnly) { $launchArgs += "-Prompt" }
if ($Code) { $launchArgs += @("-Code", $Code) }
if ($Server) { $launchArgs += @("-Server", $Server) }
if ($Status) { $launchArgs += "-Status" }
if ($SetupOnly) { $launchArgs += "-SetupOnly" }
if ($NoInstall) { $launchArgs += "-NoInstall" }

& powershell.exe @launchArgs
if ($LASTEXITCODE -ne 0) {
  Warn "Setup did not finish (exit $LASTEXITCODE). Fix the message above and run start-agent.cmd again."
  exit $LASTEXITCODE
}

if ($Status -or $SetupOnly) { exit 0 }

$autostartOk = $true
if ($NoAutostart) {
  Warn "Auto-start: skipped (-NoAutostart)."
} else {
  $auto = Join-Path $scriptsDir "install-agent-autostart.ps1"
  if (Test-Path $auto) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $auto -RepoPath $repo
    $autostartOk = ($LASTEXITCODE -eq 0)
  } else {
    Warn "Missing auto-start installer: $auto"
    $autostartOk = $false
  }
}

Ok "Setup complete."
Ok "Project: $repo"
Ok "Dashboard: $Base/devices"
if ($autostartOk) {
  Ok "The agent is running and will start automatically at login."
} else {
  Warn "The agent is running, but auto-start was not installed."
  Warn "Run: npm run agent:autostart"
}
Ok "Log: $env:APPDATA\job-agent\agent.log"
Ok "Before using Autofill/Apply, save your profile on the dashboard Profile page."

if (-not $autostartOk) { exit 1 }
exit 0