@echo off
setlocal
cd /d "%~dp0.."
powershell.exe -NoProfile -Command "try { $r=Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8787/healthz' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1"
if not errorlevel 1 (
  start "" "http://localhost:8787"
  exit /b 0
)
where node >nul 2>nul
if errorlevel 1 ( echo Install Node.js 24 before starting LanShare. & pause & exit /b 1 )
if not exist "apps\client\dist\index.html" goto build
if not exist "apps\signaling\dist\index.js" goto build
goto launch
:build
call npm run build
if errorlevel 1 goto failed
:launch
set NODE_ENV=production
set HOST=0.0.0.0
set PORT=8787
set DISABLE_MDNS=false
set PUBLIC_WS_URL=ws://localhost:8787/ws
set ALLOWED_ORIGINS=http://localhost:8787,http://127.0.0.1:8787,http://localhost,https://localhost
start "" powershell.exe -NoProfile -WindowStyle Hidden -Command "$deadline=(Get-Date).AddSeconds(30); while ((Get-Date) -lt $deadline) { try { $r=Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:8787/readyz' -TimeoutSec 1; if ($r.StatusCode -eq 200) { Start-Process 'http://localhost:8787'; exit } } catch {}; Start-Sleep -Milliseconds 300 }"
call npm start
if errorlevel 1 goto failed
exit /b 0
:failed
echo LanShare could not start. Check the message above.
pause
exit /b 1
