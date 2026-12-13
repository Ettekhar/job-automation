@echo off
setlocal
set "BASE=%JOB_RADAR_BASE%"
if "%BASE%"=="" set "BASE=https://job-automation.taion16240.workers.dev"
set "JOB_RADAR_BASE=%BASE%"
set "PS1=%TEMP%\job-radar-start-agent.ps1"
set "PSEXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PSEXE%" set "PSEXE=powershell"

echo.
echo  Job Radar - one-click PC setup
echo  Downloading the latest setup script...
echo.

"%PSEXE%" -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing '%BASE%/downloads/start-agent.ps1?t=%RANDOM%' -OutFile '%PS1%'; Unblock-File -LiteralPath '%PS1%' -ErrorAction SilentlyContinue } catch { Write-Host $_.Exception.Message; exit 1 }"
if errorlevel 1 (
  echo.
  echo Could not download the setup script.
  echo Open %BASE%/downloads/start-agent.ps1 in a browser, save it, and run it with PowerShell.
  echo.
  pause
  exit /b 1
)

"%PSEXE%" -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
set "RC=%ERRORLEVEL%"

echo.
if not "%RC%"=="0" (
  echo Job Radar setup stopped with exit code %RC%.
  echo Press any key to close.
  pause >nul
) else (
  echo Job Radar is ready. This window closes in 15 seconds.
  ping -n 16 127.0.0.1 >nul
)
endlocal & exit /b %RC%