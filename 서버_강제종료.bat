@echo off
echo ============================================
echo MLV Quiz Server - Force Stop
echo ============================================
echo.

for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":3000" ^| findstr "LISTENING"') do (
  echo Found process using port 3000: PID %%p
  taskkill /F /PID %%p
)

echo.
echo Also stopping any remaining node.exe processes...
taskkill /F /IM node.exe >nul 2>nul

echo.
echo Done. Port 3000 should now be free.
pause
