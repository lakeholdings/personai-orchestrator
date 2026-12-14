@echo off
rem Restarts the person.ai app so it talks to a person.ai test server instead of person.ai.
rem The address is asked once and kept in test-server-url.txt next to this file.
rem Run start-app-normally.cmd to go back.
rem Note: if person.ai crashes or hangs, Windows restarts it on the normal server.
rem Run this file again to put it back on the test server.
setlocal
cd /d "%~dp0"
set "URL="
if exist test-server-url.txt set /p URL=<test-server-url.txt
if defined URL (
  echo Test server: %URL%
  echo Press Enter to use it, or type a different address.
)
set "NEWURL="
set /p NEWURL=Test server address (for example https://personai-test.onrender.com):
if defined NEWURL set "URL=%NEWURL%"
if not defined URL set "URL=http://127.0.0.1:8787"
if "%URL:~-1%"=="/" set "URL=%URL:~0,-1%"
> test-server-url.txt echo %URL%

set "APP=personai-desktop.exe"
set "EXE="
if exist "%LOCALAPPDATA%\person.ai\%APP%" (set "EXE=%LOCALAPPDATA%\person.ai\%APP%")
if not defined EXE if exist "%LOCALAPPDATA%\Programs\person.ai\%APP%" (set "EXE=%LOCALAPPDATA%\Programs\person.ai\%APP%")
if not defined EXE if exist "%ProgramFiles%\person.ai\%APP%" (set "EXE=%ProgramFiles%\person.ai\%APP%")
if not defined EXE (
  echo Couldn't find person.ai on this PC. Install it first, then run this again.
  pause
  exit /b 1
)

rem Check the server answers before switching the app over.
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 '%URL%/readyz'; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo The test server at %URL% isn't answering. Check the address, and that the server is running.
  echo A Render server that just started can take a minute: try again shortly.
  pause
  exit /b 1
)

rem person.ai runs once at a time: the old copy must be fully gone, or the new one just hands over to it.
taskkill /IM "%APP%" /F >nul 2>&1
set /a tries=0
:wait
tasklist /FI "IMAGENAME eq %APP%" 2>nul | find /I "%APP%" >nul || goto gone
set /a tries+=1
if %tries% GEQ 30 (
  echo person.ai didn't close. Quit it from the tray icon, then run this again.
  pause
  exit /b 1
)
timeout /t 1 >nul
goto wait
:gone

set "PERSONAI_BACKEND_URL=%URL%"
start "" "%EXE%" --minimized
echo.
echo person.ai restarted on the test server %URL%.
echo Open it from the tray, click Connect, and approve the code in the test console: %URL%/test
echo If person.ai ever crashes and Windows restarts it, it is back on the normal server: run this file again.
timeout /t 15 >nul
