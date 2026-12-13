<#
  Installs (or removes) the Job Radar agent auto-start for the current user.

  It creates:
    - A silent entry in the Windows Startup folder (runs at every login).
    - A "Job Radar Agent" desktop shortcut (double-click to start/check).

  No administrator rights are required.

  Usage:
    powershell -ExecutionPolicy Bypass -File scripts\install-agent-autostart.ps1
    powershell -ExecutionPolicy Bypass -File scripts\install-agent-autostart.ps1 -Remove
    powershell -ExecutionPolicy Bypass -File scripts\install-agent-autostart.ps1 -RepoPath C:\path\to\job-automation
#>
[CmdletBinding()]
param(
  [switch]$Remove,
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
$startup = [Environment]::GetFolderPath("Startup")
$entry = Join-Path $startup "JobRadarAgent.vbs"
$desktop = [Environment]::GetFolderPath("Desktop")
$shortcut = Join-Path $desktop "Job Radar Agent.lnk"

if ($Remove) {
  foreach ($file in @($entry, $shortcut)) {
    if (Test-Path $file) {
      Remove-Item $file -Force
      Ok "Removed $file"
    }
  }
  Ok "Auto-start disabled. A running agent is left as-is."
  exit 0
}

if (-not $repo) {
  Warn "Could not find the Job Radar project (agent\agent.mjs)."
  Warn "Pass -RepoPath C:\path\to\job-automation."
  exit 1
}

$runner = Join-Path $repo "scripts\run-agent.ps1"
if (-not (Test-Path $runner)) {
  Warn "Missing launcher: $runner"
  Warn "Download the latest launcher from the dashboard and run it first."
  exit 1
}

# Silent login entry. A .vbs avoids a console window flashing at login.
$runCommand = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`" -RepoPath `"$repo`""
$vbsCommand = $runCommand.Replace('"', '""')
$vbs = @"
Set sh = CreateObject("WScript.Shell")
sh.Run "$vbsCommand", 0, False
"@
New-Item -ItemType Directory -Force -Path $startup | Out-Null
Set-Content -Path $entry -Value $vbs -Encoding ASCII
Ok "Startup entry: $entry"

# Desktop shortcut for starting/checking manually.
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($shortcut)
$link.TargetPath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$link.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$runner`" -Prompt -RepoPath `"$repo`""
$link.WorkingDirectory = $repo
$link.IconLocation = "shell32.dll,21"
$link.Description = "Start the Job Radar agent"
$link.Save()
Ok "Desktop shortcut: $shortcut"

# Start it now too (the launcher refuses to create a duplicate).
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $runner -RepoPath $repo
if ($LASTEXITCODE -ne 0) {
  Warn "Auto-start is installed, but the agent is not running yet."
  Warn "Run start-agent.cmd (or the desktop shortcut) to see what is missing."
  exit $LASTEXITCODE
}
Ok "Agent is running."
Ok "Log: $env:APPDATA\job-agent\agent.log"