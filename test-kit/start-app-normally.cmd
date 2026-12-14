@echo off
rem Restarts the person.ai app with its normal server. You will need to connect it again there.
setlocal
set PERSONAI_BACKEND_URL=
set "APP=personai-desktop.exe"
set "EXE="
if exist "%LOCALAPPDATA%\person.ai\%APP%" (set "EXE=%LOCALAPPDATA%\person.ai\%APP%")
if not defined EXE if exist "%LOCALAPPDATA%\Programs\person.ai\%APP%" (set "EXE=%LOCALAPPDATA%\Programs\person.ai\%APP%")
if not defined EXE if exist "%ProgramFiles%\person.ai\%APP%" (set "EXE=%ProgramFiles%\person.ai\%APP%")
if not defined EXE (
  echo Couldn't find person.ai on this PC.
  pause
  exit /b 1
)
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
start "" "%EXE%" --minimized
