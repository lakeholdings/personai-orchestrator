@echo off
rem person.ai local test server: the orchestrator (relay, MCP gateway, device API) on this PC only.
rem Nothing to install. Close this window to stop it. Data is kept in the "data" folder next to this file.
setlocal
cd /d "%~dp0"
set NODE_ENV=development
set TEST_MODE=1
set HOST=127.0.0.1
set PORT=8787
set DATABASE_URL=pglite:%~dp0data
set INTERNAL_SECRET_REPLIT_TO_ORCH=local-test-server-only-not-a-real-secret-0123
set PUBLIC_API_URL=http://127.0.0.1:8787
set RELAY_PUBLIC_URL=ws://127.0.0.1:8787/device
set MCP_PUBLIC_URL=http://127.0.0.1:8787/mcp
set LINK_PAGE_URL=http://127.0.0.1:8787/test
set INSTANCE_ID=local-test
set LOG_LEVEL=warn
echo.
echo   person.ai test server
echo   --------------------
echo   Test console:  http://127.0.0.1:8787/test   (opens in your browser)
echo   MCP endpoint:  http://127.0.0.1:8787/mcp
echo   Only this PC can reach it. Close this window to stop it.
echo.
start "" /min cmd /c "timeout /t 4 >nul & start http://127.0.0.1:8787/test"
"%~dp0node\node.exe" "%~dp0server\dist\main.js"
echo.
echo The test server stopped. If that wasn't you, the lines above say why.
pause
