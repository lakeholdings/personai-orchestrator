@echo off
rem Restarts the person.ai app so it talks to the local test server instead of person.ai.
rem Run start-app-normally.cmd (or restart the PC) to go back.
setlocal
set PERSONAI_BACKEND_URL=http://127.0.0.1:8787
set "EXE="
if exist "%LOCALAPPDATA%\person.ai\person.ai.exe" (set "EXE=%LOCALAPPDATA%\person.ai\person.ai.exe")
if not defined EXE if exist "%LOCALAPPDATA%\Programs\person.ai\person.ai.exe" (set "EXE=%LOCALAPPDATA%\Programs\person.ai\person.ai.exe")
if not defined EXE if exist "%ProgramFiles%\person.ai\person.ai.exe" (set "EXE=%ProgramFiles%\person.ai\person.ai.exe")
if not defined EXE (
  echo Couldn't find person.ai on this PC. Install it first, then run this again.
  pause
  exit /b 1
)
taskkill /IM "person.ai.exe" /F >nul 2>&1
timeout /t 2 >nul
start "" "%EXE%"
echo person.ai restarted on the test server. In the app, click Connect and approve the code in the test console.
timeout /t 6 >nul
