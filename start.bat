@echo off
setlocal disabledelayedexpansion
title KIN — Local-First AI Workspace

echo =====================================================================
echo  KIN — Local-First AI Workspace
echo  Chats • Projects • Agent Workflows
echo =====================================================================
echo.

cd /d "%~dp0" || exit /b 1

:: 1. Verify Node.js
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js is not installed or not in PATH.
    echo Please install Node.js 24.12 or later from https://nodejs.org/
    pause
    exit /b 1
)
call node scripts/check-node.cjs
if errorlevel 1 (
    pause
    exit /b 1
)

:: 2. Check dependencies
if not exist "node_modules" (
    echo [1/3] Installing workspace dependencies...
    call npm ci
    if errorlevel 1 (
        echo [ERROR] Failed to install dependencies.
        pause
        exit /b 1
    )
) else (
    echo [1/3] Dependencies verified.
)

:: 3. Build workspaces if needed
if not exist "core\dist\start_daemon.js" (
    echo [2/3] Building KIN Core package...
    call npm run build --workspace=core
    if errorlevel 1 (
        echo [ERROR] Core build failed.
        pause
        exit /b 1
    )
)

if not exist "ui\dist\index.html" (
    echo [2/3] Building KIN UI package...
    call npm run build --workspace=ui
    if errorlevel 1 (
        echo [ERROR] UI build failed.
        pause
        exit /b 1
    )
)
echo [2/3] Workspaces verified and ready.

node scripts/start-workbench.mjs %*
exit /b %ERRORLEVEL%
