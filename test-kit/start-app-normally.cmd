@echo off
rem Restarts the person.ai app with its normal server. You will need to connect it again there.
setlocal
set PERSONAI_BACKEND_URL=
set "EXE="
if exist "%LOCALAPPDATA%\person.ai\person.ai.exe" set "EXE=%LOCALAPPDATA%\person.ai\person.ai.exe"
if not defined EXE if exist "%LOCALAPPDATA%\Programs\person.ai\person.ai.exe" set "EXE=%LOCALAPPDATA%\Programs\person.ai\person.ai.exe"
if not defined EXE if exist "%ProgramFiles%\person.ai\person.ai.exe" set "EXE=%ProgramFiles%\person.ai\person.ai.exe"
if not defined EXE (
  echo Couldn't find person.ai on this PC.
  pause
  exit /b 1
)
taskkill /IM "person.ai.exe" /F >nul 2>&1
timeout /t 2 >nul
start "" "%EXE%"
