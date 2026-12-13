# Installs the agent as a Windows Task Scheduler task that starts at logon.
# Run from an elevated or normal PowerShell prompt as the user who will run
# the browser. Headed portal login needs an interactive session.

param(
  [string]$RepoPath = (Resolve-Path "$PSScriptRoot\..\..").Path,
  [string]$TaskName = "Job Automation Agent",
  [string]$NodeExe = (Get-Command node).Source,
  [string]$User = "$env:USERDOMAIN\$env:USERNAME"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path (Join-Path $RepoPath "agent\agent.mjs"))) {
  throw "agent\agent.mjs not found under $RepoPath"
}
if (-not (Test-Path $NodeExe)) {
  throw "node.exe not found: $NodeExe"
}

$action = New-ScheduledTaskAction `
  -Execute $NodeExe `
  -Argument "agent\agent.mjs" `
  -WorkingDirectory $RepoPath

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $User

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Days 30)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description "Outbound job-automation agent (scans, assisted autofill, review screenshots)." `
  -User $User `
  -Force | Out-Null

Write-Host "Installed scheduled task '$TaskName'."
Write-Host "Start it now with: Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "Logs: $env:APPDATA\job-agent\agent.log"
