@echo off
cd /d "%~dp0"
echo ============================================
echo MLV Noise and Vibration Team - Year End Quiz
echo Starting server...
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 goto NO_NODE

netstat -ano | findstr ":3000" | findstr "LISTENING" >nul
if not errorlevel 1 goto PORT_BUSY

if exist node_modules goto RUN_SERVER

echo [First run] Installing dependencies. Internet connection required...
call npm install
if errorlevel 1 goto INSTALL_FAILED

:RUN_SERVER
echo.
echo Server starting. Do NOT close this window.
echo Host screen address: http://localhost:3000/host
echo.
node server.js

echo.
echo [Server stopped] Check the messages above for errors.
pause
goto END

:NO_NODE
echo [ERROR] Node.js is not installed.
echo Install it from https://nodejs.org then run this again.
echo.
pause
goto END

:PORT_BUSY
echo [ERROR] Port 3000 is already in use by another program.
echo Check if the server is already running in another window.
echo Or restart the PC and try again.
echo.
pause
goto END

:INSTALL_FAILED
echo.
echo [ERROR] Install failed. Check your internet connection.
pause
goto END

:END
