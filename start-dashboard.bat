@echo off
setlocal
title Job Automation Dashboard
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node 20 or newer from https://nodejs.org
  pause
  exit /b 1
)

if not exist ".env" (
  echo WARNING: .env not found.
  echo Copy .env.example to .env and fill in DASHBOARD_PASS and your SMTP settings.
  echo.
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm install --no-audit --no-fund
  if errorlevel 1 goto :fail
)

echo.
echo Starting dashboard at http://localhost:3000
echo Press Ctrl+C in this window to stop it.
echo.

start "" /min cmd /c "timeout /t 4 /nobreak >nul & explorer http://localhost:3000"
call npm run dashboard
goto :eof

:fail
echo.
echo Setup failed - see the error above.
pause
