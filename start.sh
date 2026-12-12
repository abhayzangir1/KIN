#!/usr/bin/env bash
# =====================================================================
# KIN — Local-First AI Workspace (macOS / Linux)
# =====================================================================

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "====================================================================="
echo " KIN — Local-First AI Workspace"
echo " Chats • Projects • Agent Workflows"
echo "====================================================================="
echo ""

# 1. Verify Node.js (see package.json)
if ! command -v node &> /dev/null; then
    echo "[ERROR] Node.js is not installed or not in PATH."
    echo "Please install Node.js 24.12 or later from https://nodejs.org/"
    exit 1
fi
if ! node scripts/check-node.cjs; then
    exit 1
fi

# 2. Check dependencies
if [ ! -d "node_modules" ]; then
    echo "[1/3] Installing workspace dependencies..."
    npm ci
else
    echo "[1/3] Dependencies verified."
fi

# 3. Build workspaces if needed
if [ ! -f "core/dist/start_daemon.js" ]; then
    echo "[2/3] Building KIN Core package..."
    npm run build --workspace=core
fi

if [ ! -f "ui/dist/index.html" ]; then
    echo "[2/3] Building KIN UI package..."
    npm run build --workspace=ui
fi
echo "[2/3] Workspaces verified and ready."

exec node scripts/start-workbench.mjs "$@"
