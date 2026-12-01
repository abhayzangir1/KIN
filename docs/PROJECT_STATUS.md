# KIN Project Status & Verification Audit

**Updated:** 2026-11-29  
**Scope:** Source-level inventory and live runtime verification report of this repository.

---

## 🏗️ Architecture & Component Inventory

KIN is organized into three production workspaces backed by 36 authoritative SQLite tables (34 base tables + 2 FTS5 virtual tables):

- `core/`: TypeScript daemon on Node.js 22, SQLite WAL engine (36 tables), multi-agent loop runner, multi-provider model gateway (Ollama, NVIDIA NIM, OpenRouter, OpenAI, Anthropic, Gemini, Groq), tool gateway, dedicated `ToolEngine` QuickJS-WASM sandbox, `SkillEngine` procedural + QuickJS-WASM sandbox, scheduler, and integration clients.
- `ui/`: React 18, Tailwind CSS, and Zustand desktop interface with embedded static asset serving, offline resilience banners, WCAG AAA semantic tokens, and dynamic custom tool management.
- `src-tauri/`: Tauri v2 and Rust desktop shell providing native windowing, system tray, loopback IPC supervision, and Node SEA sidecar binary execution.
- `docs/`: Developer guides, tutorials, API specifications, and example bot packages.

---

## ✅ Verified Subsystems & Capabilities

### 1. Multi-Agent Workforce & Channels
- **Organizational Isolation**: Every project maintains an independent boundary with dedicated channels, agents, task DAGs, and memories.
- **Project Orchestrators (`@Boss`)**: Authoritative lead agent automatically seeded per project for intake and task decomposition.
- **Departmental Channels & Peer DMs**: Multi-channel workforce enrollment (`assignCoworker`), department convening (`callMeeting`), cross-channel broadcasting (`channel_post`), and private peer-to-peer direct messages (`dm-${agentA}-${agentB}`) with participant-only context isolation.
- **7-Scope Memory Storage & 4-Tier Prompt Compilation**: Global, Workspace, Project, Team, Channel, Agent-Private, and Task memory scopes in SQLite projected into 4 prompt-visibility tiers in `ContextCompiler`, with OCC versioning and historical version archiving.
- **Dedicated Machine-Executable ToolEngine**: Clean separation between procedural natural language skills (`SkillEngine`) and machine-executable dynamic tools (`ToolEngine` in `core/src/execution/tool_engine.ts`). Both execute untrusted JavaScript inside QuickJS-WASM (`core/src/execution/worker_quickjs.ts`) with bounded memory, interrupt timeouts, frozen prototypes, and canonical path confinement.
- **Tokenized Jaccard Duplicate Interception**: Tool creation evaluates token similarity against existing tools. If similarity is $\ge 75\%$, a duplicate advisory is returned. Models can supply `forceCreation: true` to bypass directly to operator approval and prevent infinite debating loops.
- **Non-Blocking Approval Resolution**: In `AUTO` or supervised mode, unapproved tools generate approval cards. If denied by the operator, the agent receives an informative denial observation without crashing or halting the run. On approval, the tool activates swarm-wide and is injected into ContextCompiler Block 3 across all project agents.
- **Harness² Recursive Upgrades & Worktree Probing**: Grounded in Google Research Harness², cross-task adaptations and domain fixes are cataloged in `harness_improvements` (`recordImprovement`, `findImprovements`), and prospective tooling patches can be safely verified inside isolated Git worktrees via `WorktreeManager.probeWorktree<T>()`.

### 2. Hybrid Model Gateway & Instant Switching
- **Local Ollama Integration**: Auto-detects local Ollama on port `11434` (`gemma4:e2b`, `qwen2.5-coder:3b`, `nomic-embed-text`) with zero API costs.
- **NVIDIA NIM Enterprise Cloud**: Full environment key support for `NVIDIA_NIM_API_KEY`, supporting Nemotron, Llama 3.1/3.3 (70B & 8B), and DeepSeek R1 models with reasoning token streaming and automated 429 exponential backoff (`core/test/nvidia_nim_provider.test.ts`, 9/9 passed).
- **OpenRouter & Cloud BYOK**: Live model catalog discovery with dedicated **Free Tier** filtering (`nvidia/nemotron-3.5-lightning:free`, `liquid/lfm-2.5-2.6b:free`, `dots-studio/dots-3-note-preview:free`).
- **Instant Auto-Persistence**: Selecting any model in Agent Inspector or Swarm Map updates `agent_identities.active_model_id` in SQLite immediately with visual Saved feedback.

### 3. Autonomous Quota Guard & Recovery
- **Upstream Rate Limit Interception**: Intercepts 429 rate limit exceptions and token exhaustion gracefully without process crashes.
- **Turn Checkpointing**: Turn memories and execution states are persisted to SQLite.
- **1-Click Dynamic Model Switching & Failover**: Allows instant switching to any configured LLM (NVIDIA NIM, OpenRouter, Gemini, Anthropic, OpenAI, DeepSeek, Groq, Ollama) on interrupted or quota-paused runs (`POST /api/system/recovery/switch-model/:runId`), seamlessly continuing from SQLite checkpoints.

### 4. Native Desktop & Browser Control
- **Application Discovery**: Enumerates installed executables from registry and Start Menu shortcuts (`GET /api/system/apps`).
- **GUI Window Inspection**: Enumerate top-level Windows handles, process IDs, and titles (`GET /api/system/windows`).
- **Screen Capture**: Native GDI display capture (`POST /api/system/desktop/screenshot`).
- **Browser Automation**: Full Puppeteer Chromium controller (`GET /api/browser/status`, `POST /api/browser/navigate`, `POST /api/browser/act`, `POST /api/browser/inspect`, `POST /api/browser/screenshot`, `POST /api/browser/close`) with SSRF metadata blocking.

### 5. Production Packaging & Embedded Web Serving
- **Node SEA Desktop Sidecar**: Single-executable binary packaging via Node Single Executable Applications (`core/scripts/package_binary.js`), embedding current SQLite schemas, `worker_quickjs.cjs`, and `ui/dist/**` into `src-tauri/binaries/kin-core-<target-triple><ext>` (and `kin-core<ext>`) as well as `core/binaries/`.
- **Embedded Web Serving**: `CoreServer` directly serves pre-compiled `ui/dist` assets on `http://127.0.0.1:54321` with SPA routing and cache headers, allowing zero-dependency production web deployment without Vite dev server.
- **Frontend Connection Resilience**: Live connection health banner and automatic exponential backoff retry in `App.tsx` and `kinStore.ts` gracefully recover UI state whenever backend restarts.

### 6. Proactive Background Routines
- **Cron & Interval Scheduler**: Standard 5-field cron parser and millisecond interval scheduler with iteration limits and automatic channel dispatch.

### 7. Path-Jailed Git Worktrees
- **Isolated Worktrees**: Branch creation, canonical path-jail validation, unified diff computation, and rollbacks.

### 8. Modernized UI/UX & Swarm Map Hierarchy
- **2-Tier Workforce Swarm Map**: Visual tree topology clearly separating Tier 1 (Workforce Orchestrator `@Boss`) from Tier 2 (Domain Specialists) with real distribution connectors and collapsible execution telemetry drawer.
- **WCAG AAA Contrast Standard**: Purged 268 lines of `!important` hex color overrides in favor of semantic `kin-*` tokens meeting WCAG AAA contrast ratios across dark and light themes.
- **Unified Navigation Chrome**: Single authoritative navigation bar in `HeaderBar.tsx` and horizontal collapsible status dock (<40px) eliminating vertical banner clutter.
- **Simplified Agent Model Badges**: 1-click `<AgentModelBadge>` selection with catalog dialog integration and zero SQLite shadow-state race conditions.

---

## 🧪 Verification & Test Results

### Automated Test Suite
- **Monorepo Vitest Suite (`npm test`)**:
  - **94 Core Test Files (`1,355` core tests passed)** and **5 UI Test Files (`32` UI tests passed)** = **`1,387` JS/TS tests passed** (0 failed, 0 skipped).
  - Full regression coverage spans all production layers: cold boot, health telemetry, static asset serving (`X-Content-Type-Options: nosniff` + `Vary: Origin`), default-deny cloud egress (`masterEgressEnabled: false`), task lease contention, message ingestion fencing, atomic CAS approval gates, SHA-256 EventLedger cryptographic integrity, NVIDIA NIM streaming backoff, Workspace Trust quarantine, QuickJS-WASM sandboxing, and MCP runtime validation.
  - Zero mock data or synthetic score facades: dynamic rubric evaluation from database records, authentic credential-gated model discovery, and centralized fallback model configuration (`DEFAULT_FALLBACK_MODEL_ID`).
  - Cross-project DAG isolation: child task advancement strictly queries parent goal project identity and origin channel.
  - `tool_engine_adversarial.test.ts` explicitly verifies:
    1. Infinite loop and CPU starvation timeouts (`executionContext.timeoutMs`).
    2. Out-of-memory worker termination (128MB limit).
    3. Global namespace prototype poisoning immunity (`Object.prototype` freezing).
    4. Canonical filesystem jail escape containment (`/etc/passwd`, `..` traversal).
    5. Tokenized Jaccard duplicate detection (75% advisory).
    6. Non-blocking operator approval with graceful fallback observation on denial.
    7. Multi-agent concurrent tool execution without state pollution.
    8. Harness² worktree probe candidate patch testing with isolated stdout capture.
    9. Cross-task domain improvement cataloging and retrievability.
  - Test suites utilize isolated temporary directories in the system temp directory to prevent any dirty git working tree artifacts.

### Native Desktop & Production Builds
- `cargo test --manifest-path src-tauri/Cargo.toml`: Succeeded (`60/60` tests passed across `src/lib.rs`, `src/main.rs`, `ipc_adversarial.rs`, `jail_adversarial.rs`, `supervisor_adversarial.rs`, and `window_state_adversarial.rs`).
- `cargo check --manifest-path src-tauri/Cargo.toml`: Succeeded with 0 warnings/errors.
- `npm run typecheck`: Succeeded with zero diagnostic errors across `@kin/core` and `@kin/ui`.
- `npm run build`: Succeeded with zero errors (Vite production bundle + TypeScript core compilation).
- `npm run build:binary` (`node core/scripts/package_binary.js`): Succeeded, producing `src-tauri/binaries/kin-core-<target-triple><ext>`, `src-tauri/binaries/kin-core<ext>`, and matching `core/binaries/` artifacts plus `schema.sql`.

### Multi-Platform CI/CD & Packaging
- `.github/workflows/ci.yml`: Automated 6-gate quality pipeline across Windows, Ubuntu, and macOS (running `npm test` for both `@kin/core` and `@kin/ui`, `cargo test`, and isolated Gate 6 SEA binary health + `/` `nosniff` verification).
- `.github/workflows/release.yml`: Automated packaging via `tauri-apps/tauri-action@v0` producing Windows NSIS `.exe` / WiX `.msi`, macOS Apple Silicon `aarch64.dmg`, and Linux `amd64` / `arm64` `.AppImage` / `.deb` bundles with cryptographic `SHA256SUMS.txt`.
- Native one-click installers: `scripts/install.ps1` (Windows), `scripts/install.sh` (Linux), `scripts/install-mac.sh` (macOS).

### Live Runtime Verification (Isolated External Workspace)
- Deployed and executed live agent turns in an isolated temporary workspace outside the KIN monorepo, plus isolated `%TEMP%` Node SEA smoke checks (`KIN_DB_PATH=:memory:`, `KIN_PORT=54399`) verifying `GET /api/health` (`200`) and `GET /` (`200` + `X-Content-Type-Options: nosniff`).
- Verified `@Boss` intake, model assignment, and structured plan/task generation.
- Real-time DOM inspection and high-DPI screenshot verification across Workbench, Swarm Map, Settings Modal, Agent Inspector, ADR Register, and Desktop Control.
