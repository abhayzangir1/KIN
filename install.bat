@echo off
setlocal disabledelayedexpansion
set "KIN_NON_INTERACTIVE="
if /i "%~1"=="--non-interactive" set "KIN_NON_INTERACTIVE=1"
title KIN — One-Click Installer

echo =====================================================================
echo    _  _____ _   _ 
echo   ^| ^|/ /_ _^| \ ^| ^|   KIN — Autonomous Multi-Agent AI Workforce
echo   ^| ' / ^| ^|^|  \^| ^|   One-Click Installation ^& Setup
echo   ^| . \ ^| ^|^| ^|\  ^|   https://github.com/abhayzangir1/KIN
echo   ^|_^|\_\___^|_^| \_^|   
echo =====================================================================
echo.

cd /d "%~dp0" || exit /b 1

:: 1. Check for Node.js
echo [1/5] Checking Node.js runtime environment...
where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Node.js is not found on your system.
    echo KIN requires Node.js 24.12 or later.
    echo.
    echo Install Node.js from https://nodejs.org/ and run install.bat again.
    if not defined KIN_NON_INTERACTIVE pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODE_VERSION=%%v
call node scripts/check-node.cjs
if %ERRORLEVEL% neq 0 (
    if not defined KIN_NON_INTERACTIVE pause
    exit /b 1
)
echo       Found Node.js %NODE_VERSION% - OK.

:: 2. Install Dependencies
echo.
echo [2/5] Installing workspace dependencies via npm...
call npm ci
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Failed to install dependencies. Check your internet connection.
    if not defined KIN_NON_INTERACTIVE pause
    exit /b 1
)
echo       Dependencies installed successfully.

:: 3. Build Core & UI
echo.
echo [3/5] Compiling KIN Core and Web UI packages...
call npm run build
if %ERRORLEVEL% neq 0 (
    echo [ERROR] Workspace build failed.
    if not defined KIN_NON_INTERACTIVE pause
    exit /b 1
)
echo       Build completed successfully.

:: 4. Package Native Desktop Binary Sidecar
echo.
echo [4/5] Packaging standalone sidecar binary...
call node core/scripts/package_binary.js
if %ERRORLEVEL% neq 0 (
    echo [WARNING] Standalone packaging notice: Continuing with standard runtime...
) else (
    echo       Standalone binary sidecar ready.
)

:: 5. Create source launcher shortcuts for interactive installs.
if not defined KIN_NON_INTERACTIVE (
    echo.
    echo [5/5] Creating Workspace Launcher shortcuts...
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\create-source-shortcuts.ps1
    if errorlevel 1 (
        echo [WARNING] Shortcut creation failed. Run start.bat from this checkout.
    )
)

echo.
echo Source build ready. Run start.bat from this checkout.
if defined KIN_NON_INTERACTIVE exit /b 0

set /p LAUNCH="Would you like to launch KIN now? (Y/n): "
if /i "%LAUNCH%"=="n" goto :DONE

echo Starting KIN...
start "" "%~dp0start.bat"

:DONE
echo.
pause
