# Project: kin-workforce (v0.1.4) — Local-First Autonomous AI Workforce Platform

## Architecture
KIN is a local-first desktop and web application combining:
1. **Frontend (`ui/`)** uses React, TypeScript, Tailwind CSS, Lucide, Zustand, and Vite. The workspace manifest and npm lockfile specify the dependency versions.
2. **Backend Daemon / Sidecar (`core/`)**: Node.js (`>=24.12.0`) pure `node:http` REST/SSE daemon (`core_server.ts`, zero Express) + `node:sqlite` `DatabaseSync` WAL storage (34 base tables + 2 FTS5 virtual tables = 36 tables) + QuickJS-WASM worker sandbox (`worker_quickjs.ts`) + `EgressConsentPolicy` (`masterEgressEnabled: false` default) + Agent Kernel & Execution Loop (`agent_kernel.ts`, `agent_loop.ts`, `model_gateway.ts`, `tool_gateway.ts`, `tool_engine.ts`).
3. **Desktop shell (`src-tauri/`)** uses Rust and Tauri 2 for window state, the system tray, sidecar supervision, IPC token delivery, folder selection, and filesystem confinement. See `src-tauri/Cargo.lock` for the resolved Tauri version.
4. **SEA Packaging (`core/scripts/package_binary.js`)** bundles `start_daemon.js`, `worker_quickjs.cjs`, and `ui/dist/**` into Node Single Executable Application (SEA) binaries in `src-tauri/binaries/` and `core/binaries/` alongside `schema.sql`. Each run builds and signs its template in a private staging directory. The packager publishes each output with a same-directory rename after template preparation succeeds.
5. **CI/CD & Release Automation (`.github/workflows/`)**: Multi-platform quality gates (`ci.yml`) and release packaging (`release.yml`) across `windows-latest`, `macos-latest`, `ubuntu-latest`, and `ubuntu-24.04-arm`.

## Core Invariants
1. Open-source, local-first AI workforce (`kin-workforce` v0.1.4)
2. `masterEgressEnabled: false` default — outbound network calls across model discovery, inference, OAuth, browser, web tools, and remote MCP require explicit consent while local loopback/Ollama stays usable offline
3. Built-in `node:sqlite` (`Node >=24.12.0`)
4. Pure-JS/WASM + Rust `src-tauri`
5. Zero `node-gyp` C++ native addons
6. Zero mandatory external daemons

## Workspace Layout
- `core/src/` — Core HTTP/SSE server (`server/router.ts`, `server/controllers/*.ts`), kernel, storage (`schema.sql`), security (`egress_policy.ts`, `secret_vault.ts`, `secret_broker.ts`, `sentinel.ts`, `ssrf_guard.ts`), execution (`tool_gateway.ts`, `tool_engine.ts`, `worker_quickjs.ts`, `quickjs_transpile.ts`, `model_gateway.ts`, `mcp_client.ts`, `worktree_manager.ts`), skills, context, browser (`puppeteer-core`), computer control, automation (`scheduler.ts`, `cron_calendar.ts`), and communication
- `core/test/` — Vitest core test suites
- `core/scripts/` — `package_binary.js`, `sync_schema_sql.mjs`
- `ui/src/` — React 18 + Zustand 5 frontend components, stores, theme engine, URL sanitizer
- `ui/test/` — Vitest UI test suites
- `src-tauri/src/`, `src-tauri/tests/` — Rust shell, supervisor, IPC, jail, window state, and native tests
- `src-tauri/binaries/`, `core/binaries/` — Generated Node SEA sidecar binaries (`kin-core` / `kin-core-<target-triple>`) and `schema.sql`
- `.github/workflows/`, `scripts/`, `docs/`, `README.md` — CI/release pipelines, installers, and repository documentation

## Interface & Workflow Contracts
- **CI quality gates (`.github/workflows/ci.yml`)** run a clean install, strict TypeScript checks, production builds, core and UI Vitest, explicit end-to-end tests, Rust checks and tests, and an isolated sidecar smoke. The smoke uses an ephemeral loopback port and a temporary SQLite profile and checks the embedded UI, IPC authentication, origin handling, event streaming, and shutdown.
- **Release packaging (`.github/workflows/release.yml`)** builds Windows NSIS and WiX, macOS Apple Silicon DMG, and Linux x64 and ARM64 AppImage and Debian packages. The workflow verifies the expected files and adds `SHA256SUMS.txt` and its Ed25519 signature to the GitHub draft. See the [release acceptance checklist](docs/PROJECT_STATUS.md#release-acceptance-checklist) for open requirements.
- **Verification**: Consult the test results for the commit you intend to ship.
