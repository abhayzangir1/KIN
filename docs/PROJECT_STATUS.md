# KIN Project Status & Verification Audit

**Release status:** Production acceptance remains open. The current requirements include native desktop parity on Windows, macOS, GNOME Wayland, KDE Plasma Wayland, and X11.

---

## 🏗️ Architecture & Component Inventory

KIN has a TypeScript core, a web interface, and a Rust desktop shell. The core schema declares 34 SQLite tables and two FTS5 virtual tables.

- `core/`: TypeScript daemon with Node's built-in SQLite in WAL mode, multi-agent execution, model and tool gateways, QuickJS-WASM execution for tools and skills, scheduling, and integration clients. The supported Node versions are declared in the root `package.json`.
- `ui/`: React 18, Tailwind CSS, and Zustand desktop interface with embedded static assets, connection status, and custom tool management.
- `src-tauri/`: Tauri v2 and Rust desktop shell providing native windowing, system tray, loopback IPC supervision, and Node SEA sidecar binary execution.
- `docs/`: Developer guides, tutorials, API specifications, and example bot packages.

---

## Subsystem inventory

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
- **Local Ollama**: Discovers installed models from a running Ollama instance, using port `11434` by default.
- **NVIDIA NIM**: Accepts `NVIDIA_NIM_API_KEY` and handles streamed responses and HTTP 429 retries. Confirm account access and model availability against the provider during acceptance.
- **OpenRouter and cloud credentials**: Supports cloud credentials and model discovery subject to the egress policy. The OpenRouter catalog can filter entries marked as free.
- **Instant Auto-Persistence**: Selecting any model in Agent Inspector or Swarm Map updates `agent_identities.active_model_id` in SQLite immediately with visual Saved feedback.

### 3. Autonomous Quota Guard & Recovery
- **Upstream Rate Limit Interception**: Intercepts 429 rate limit exceptions and token exhaustion gracefully without process crashes.
- **Turn Checkpointing**: Turn memories and execution states are persisted to SQLite.
- **Operator-selected model recovery**: `POST /api/system/recovery/switch-model/:runId` accepts an explicit replacement for an interrupted run. The selected model still has to pass credential and egress checks.

### 4. Native Desktop & Browser Control
- **Application Discovery**: Enumerates installed executables from registry and Start Menu shortcuts (`GET /api/system/apps`).
- **GUI Window Inspection**: Enumerate top-level Windows handles, process IDs, and titles (`GET /api/system/windows`).
- **Screen Capture**: KIN captures interactive Windows displays through GDI. If the display or capture backend is unavailable, the API reports an error and the app clears any previous preview. Native macOS and Linux capture remain open release requirements.
- **Browser Automation**: Full Puppeteer Chromium controller (`GET /api/browser/status`, `POST /api/browser/navigate`, `POST /api/browser/act`, `POST /api/browser/inspect`, `POST /api/browser/screenshot`, `POST /api/browser/close`) with SSRF metadata blocking.

### 5. Production Packaging & Embedded Web Serving
- **Node SEA Desktop Sidecar**: `core/scripts/package_binary.js` embeds the SQLite schema, QuickJS worker, standard MCP connector, and built web UI in the sidecar. `scripts/verify-sidecar.mjs` boots a copied executable in a temporary profile with an empty PATH, checks IPC and the embedded UI, and exercises all four standard connector tools.
- **Embedded Web Serving**: `CoreServer` directly serves pre-compiled `ui/dist` assets on `http://127.0.0.1:54321` with SPA routing and cache headers, allowing zero-dependency production web deployment without Vite dev server.
- **Frontend Connection Resilience**: Live connection health banner and automatic exponential backoff retry in `App.tsx` and `kinStore.ts` gracefully recover UI state whenever backend restarts.

### 6. Proactive Background Routines
- **Cron & Interval Scheduler**: Standard 5-field cron parser and millisecond interval scheduler with iteration limits and automatic channel dispatch.

### 7. Path-Jailed Git Worktrees
- **Isolated Worktrees**: Branch creation, canonical path-jail validation, unified diff computation, and rollbacks.

### 8. Modernized UI/UX & Swarm Map Hierarchy
- **2-Tier Workforce Swarm Map**: Visual tree topology clearly separating Tier 1 (Workforce Orchestrator `@Boss`) from Tier 2 (Domain Specialists) with real distribution connectors and collapsible execution telemetry drawer.
- **Theme tokens**: Dark and light themes use semantic `kin-*` tokens. The release checklist calls for contrast and assistive-technology checks on actual screens.
- **Unified Navigation Chrome**: Single authoritative navigation bar in `HeaderBar.tsx` and horizontal collapsible status dock (<40px) eliminating vertical banner clutter.
- **Agent model badges**: `AgentModelBadge` opens the model picker and lets the operator update the agent's assigned model.

---

## 🧪 Verification & Test Results

### Automated Test Suite
- **Monorepo Vitest Suite (`npm test`)**:
  - Use the core and UI results from the checkout under review.
  - Automated scenarios exercise cold boot, health telemetry, static asset serving (`X-Content-Type-Options: nosniff` + `Vary: Origin`), default-deny cloud egress (`masterEgressEnabled: false`), task lease contention, message ingestion fencing, atomic CAS approval gates, SHA-256 EventLedger cryptographic integrity, NVIDIA NIM streaming backoff, Workspace Trust quarantine, QuickJS-WASM sandboxing, and MCP runtime validation.
  - Provider and UI tests can use fixtures or mocks. Validate live account flows separately. Custom MCP OAuth supports public-client sign-in with well-known metadata, S256 PKCE, and refresh when the issuer supplies refresh and expiry values. Live authorization and compatibility across providers remain open.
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

### Runtime Recovery

- Supervisor recovery updates the task and retry count only while the stale run still owns the claim. Reclaiming an expired lease counts one retry, and recovering an older run preserves any newer execution for the same agent.

### Multi-Platform CI/CD & Packaging
- `.github/workflows/ci.yml` audits the npm lockfile and runs type checks, builds, Vitest, the explicit E2E suite, Rust checks and tests, and the isolated sidecar smoke on Windows, Ubuntu, and macOS. Use the workflow run for the candidate revision as evidence.
- Push a candidate revision to a `codex/release-candidate/` branch or run **KIN CI / CD Quality Gates** in GitHub Actions with **Build unsigned native packages for acceptance testing** selected. The workflow stages Windows x64, macOS Apple Silicon, Linux x64, and Linux ARM64 packages as Actions artifacts with `COMMIT.txt` and `SHA256SUMS.txt`. Use these for build and packaging evidence. Signed installation and native desktop acceptance require their own results.
- `.github/workflows/release.yml` stages Windows NSIS and WiX packages, a macOS Apple Silicon DMG, and Linux x64 and ARM64 AppImages and Debian packages. It checks Windows signatures and timestamps, macOS notarization and signing team, and Linux package architecture before draft creation. It then compares uploaded bytes against `SHA256SUMS.txt`.
- Linux package integrity is covered by a detached Ed25519 signature over the release manifest. The maintainer must commit the public key and configure the matching GitHub Actions secret. **Settings → Diagnostics & System** checks the signed release and verifies a selected installer before transferring it to the operator. This requires Cloud Egress Consent and the pinned key. A signed public download journey, in-app installation, rollback, and signed native acceptance remain open. The workflow leaves Tauri updater metadata disabled.
- The Linux Tauri/GTK dependency graph selects KIN's vendored `glib` 0.18.5 with the upstream fix for RUSTSEC-2024-0429 backported. Verify the optimized Linux regression and package checks on the candidate revision. [Patch provenance](../src-tauri/vendor/README.md)
- Native one-click installers: `scripts/install.ps1` (Windows), `scripts/install.sh` (Linux), `scripts/install-mac.sh` (macOS).

## Release acceptance checklist

For each row, record the commit, package SHA-256, platform and version, architecture, desktop session, exact operator steps, expected and observed outcomes, and redacted evidence. Keep a row open for each required environment or integration with missing evidence.

| Workflow | Manual acceptance |
| --- | --- |
| GitHub and getting started | Start from the public repository as a new user. Follow the README and platform links to the release, confirm version, architecture, checksum and signature, then follow the install and first-launch instructions using a fresh profile. Check source setup separately. Record the public tag and the candidate revision independently. |
| Minimum source runtime | Use the official stock Node.js 22.5.0 binary, verify its upstream checksum, install the locked dependencies, build and test the checkout, and launch with a fresh profile. Also open a disposable profile from a newer checkout and record the migration outcome. This requirement is open. The current source build requires Node.js 24.12 or later. |
| Signed installation and lifecycle | Verify platform signatures and publisher identity before installation. Install and launch as a standard user, and uninstall while retaining a selected profile. Launch from a separate working directory and confirm the packaged shell resolves its own sidecar. Check daemon exit and absence of leftover child processes. Record each supported package format independently. |
| Signed in-app update and rollback | Start from an installed baseline and check a newer signed release through the app. Verify default-deny, explicit consent, cancellation during download, signature and checksum rejection, and retention of the installed application when an update fails. Apply a valid update, confirm the running version and profile, and exercise rollback from the updated app. A signed public download journey, in-app installation, and rollback remain open. |
| Desktop IPC and browser pairing | Verify profile-specific pairing, unauthenticated and disallowed-origin requests, authenticated SSE reconnect, ticket expiration and reuse, and upload response headers. Start the source workbench with port `5173` occupied and pair on the URL it prints. Reload and confirm that the browser asks to pair again. Launch the packaged webview on a nondefault `KIN_PORT` and verify state hydration. Confirm the native shell establishes the identity of the daemon listening on its configured port before delivering the IPC token. |
| Projects and collaboration | Create and switch projects. Run ordered single- and multi-agent turns. Verify project, channel, DM, and memory isolation. Inspect Swarm Map history, decisions, tasks, and evidence. Exercise dynamic hiring, task handoff, cancellation, and run recovery after a restart. |
| Model routing | Confirm model downloads require consent. With external network access and KIN egress disabled, open Team, assign an installed Ollama model, and send a message to that agent. Check that a text-only model can complete the run, and that an unavailable model leaves a failed run and keeps the selected model. Exercise each advertised hosted provider with a test account, including streaming, model selection, cancellation, rate limits, an unavailable model, and consent revocation during activity. |
| Connectors and OAuth | Exercise local stdio and remote transports, tool discovery and cancellation, credential scope, OAuth redirect and device flows, token refresh, disconnection, and default-deny external access. Record a separate outcome for each connector and authentication flow. |
| Credential storage | Upgrade a disposable profile with an encrypted credential and a signed audit ledger. Restart twice, verify credential decryption and ledger integrity, and confirm that the API masks the credential. Remove the fixture key and verify startup requires the original key. On Windows, verify that an account without the original protection credentials cannot open the migrated key. |
| Tools, skills, and approvals | Exercise file, terminal, web search, browser, MCP, skill, and custom tool workflows on disposable projects. Verify workspace trust, sandbox limits, approval, denial, cancellation, handoff, policy changes, and blocked cross-project access. Confirm that a verification command requiring approval leaves the task in review without command evidence. Include external-tool output in the current and parent runs, a workspace policy change during a run, and recovery across a daemon restart. |
| Worktrees and artifacts | Run a real change in a worktree and shadow workspace. Verify an operator edit survives rejected integration. Test review, apply, recovery from conflicts, and file upload, preview, and download. |
| Scheduling | Run one-shot and recurring schedules, including a daylight-saving time transition. Restart during dispatch, verify duplicate protection, and exercise pause, resume, retry, and deletion. |
| Storage and recovery | Open an earlier profile on the candidate. Check schema migration, transaction and run ownership, concurrent writes, and WAL recovery. Download and restore a snapshot. Restart with a corrupt or interrupted restore and verify that the original data can be recovered. |
| Interface workflows | Complete onboarding, use the command palette by keyboard and pointer, choose and change models, recover from a daemon disconnect, and exercise settings, connectors, artifact preview and confirmation dialogs. For each visible action, check its enabled, disabled, success, error and cancellation states where applicable. Check component mount and unmount during repeated navigation. |
| Platform desktop parity | On Windows, macOS, GNOME Wayland, KDE Plasma Wayland, and X11, verify discover, launch, enumerate, focus, close, capture, input, inspect, and handoff against a dedicated test app. Include permission denial and revocation, multi-monitor geometry, and healthy cancellation. |
| Accessibility and performance | Verify keyboard navigation, focus restoration, reduced motion, screen-reader announcements, dark and light contrast, and graph/list parity. Measure startup, streaming responsiveness, memory, storage growth, and cancellation on a documented reference machine. |

KIN stores the approval requirement for external tool output with the run. Shell, external-message, and configuration actions subject to this rule still require approval after daemon recovery or when a child run inherits the context. When upgrading an older profile that lacks this record, KIN applies the approval requirement to runs that were still active at upgrade time. Runs created after the upgrade begin without the requirement.

The Linux packaging job runs both the extracted Debian payload and the AppImage under Xvfb. This checks the native window, bundled daemon and UI, authenticated IPC, default egress settings, and process cleanup. AppImage uses its extract-and-run mode in CI. The interactive desktop and standard-user install cases above require separate evidence.
