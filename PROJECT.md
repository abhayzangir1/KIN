# Project: kin-workforce (v0.1.4) — Local-First Autonomous AI Workforce Platform

## Architecture
KIN is a local-first desktop and web application combining:
1. **Frontend (`ui/`)**: React 18.3.1 + TypeScript 5.8 + Tailwind CSS 3.4 + Lucide Icons + Zustand 5.0.3 (`kinStore.ts`) + Vite 6.2, packaged in a multi-pane workbench (`TitleBar`, `HeaderBar`, `Sidebar`, `CenterView`, `AgentInspector`).
2. **Backend Daemon / Sidecar (`core/`)**: Node.js (`>=22.5.0`) pure `node:http` REST/SSE daemon (`core_server.ts`, zero Express) + `node:sqlite` `DatabaseSync` WAL storage (34 base tables + 2 FTS5 virtual tables = 36 tables) + QuickJS-WASM worker sandbox (`worker_quickjs.ts`) + `EgressConsentPolicy` (`masterEgressEnabled: false` default) + Agent Kernel & Execution Loop (`agent_kernel.ts`, `agent_loop.ts`, `model_gateway.ts`, `tool_gateway.ts`, `tool_engine.ts`).
3. **Desktop Shell (`src-tauri/`)**: Rust + Tauri v2.2.5 native wrapper (`kin-desktop`) managing multi-monitor window state persistence, system tray, Windows Job Object / Unix PGID sidecar supervision, IPC token delivery, native folder picker, `FilesystemJail`, and embedding the `kin-core` Node SEA sidecar (`kin-core-<target-triple>`).
4. **SEA Packaging (`core/scripts/package_binary.js`)**: Bundles `start_daemon.js`, `worker_quickjs.cjs`, and `ui/dist/**` into Node Single Executable Application (SEA) binaries in `src-tauri/binaries/` and `core/binaries/` alongside `schema.sql`.
5. **CI/CD & Release Automation (`.github/workflows/`)**: Multi-platform quality gates (`ci.yml`) and release packaging (`release.yml`) across `windows-latest`, `macos-latest`, `ubuntu-latest`, and `ubuntu-24.04-arm`.

## Core Invariants
1. Open-source, local-first AI workforce (`kin-workforce` v0.1.4)
2. `masterEgressEnabled: false` default — outbound network calls across model discovery, inference, OAuth, browser, web tools, and remote MCP require explicit consent while local loopback/Ollama stays usable offline
3. Built-in `node:sqlite` (`Node >=22.5.0`)
4. Pure-JS/WASM + Rust `src-tauri`
5. Zero `node-gyp` C++ native addons
6. Zero mandatory external daemons

## Workspace Layout
- `core/src/` — Core HTTP/SSE server (`server/router.ts`, `server/controllers/*.ts`), kernel, storage (`schema.sql`), security (`egress_policy.ts`, `secret_vault.ts`, `secret_broker.ts`, `sentinel.ts`, `ssrf_guard.ts`), execution (`tool_gateway.ts`, `tool_engine.ts`, `worker_quickjs.ts`, `quickjs_transpile.ts`, `model_gateway.ts`, `mcp_client.ts`, `worktree_manager.ts`), skills, context, browser (`puppeteer-core`), computer control, automation (`scheduler.ts`, `cron_calendar.ts`), and communication
- `core/test/` — Vitest core test suites (`94` files, `1,355` tests)
- `core/scripts/` — `package_binary.js`, `sync_schema_sql.mjs`
- `ui/src/` — React 18 + Zustand 5 frontend components, stores, theme engine, URL sanitizer
- `ui/test/` — Vitest UI test suites (`5` files, `32` tests)
- `src-tauri/src/`, `src-tauri/tests/` — Rust Tauri v2 shell, supervisor, IPC, jail, window state, and adversarial tests (`60` tests)
- `src-tauri/binaries/`, `core/binaries/` — Generated Node SEA sidecar binaries (`kin-core` / `kin-core-<target-triple>`) and `schema.sql`
- `.github/workflows/`, `scripts/`, `docs/`, `README.md` — CI/release pipelines, installers, and repository documentation

## Interface & Workflow Contracts
- **CI Quality Gates (`.github/workflows/ci.yml`)**: Runs `npm ci`, `npm run typecheck`, `npm run build`, `node core/scripts/package_binary.js`, `npm test` (both `@kin/core` and `@kin/ui`), `cargo check --manifest-path src-tauri/Cargo.toml`, `cargo test --manifest-path src-tauri/Cargo.toml`, and isolated Gate 6 standalone binary smoke verification (`KIN_DB_PATH=":memory:"`, `KIN_DATA_DIR` temp dir, `KIN_PORT=54399`, checking `/api/health` 200 + `/` 200 with `X-Content-Type-Options: nosniff`).
- **Release Packaging (`.github/workflows/release.yml`)**: Runs the same 6 quality gates and builds desktop artifacts via `tauri-apps/tauri-action@v0`, publishing Windows (`KIN_<version>_x64-setup.exe`, `KIN_<version>_x64.msi`), macOS Apple Silicon (`KIN_<version>_aarch64.dmg`), Linux (`KIN_<version>_amd64.AppImage`, `kin_<version>_amd64.deb`, plus `ubuntu-24.04-arm`), and `SHA256SUMS.txt`.
- **Verified Test Baseline**: `94` core files (`1,355` tests) + `5` UI files (`32` tests) + `60` Rust tests = **`1,447` passing tests**.
