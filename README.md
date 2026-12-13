# KIN

<div align="center">

![KIN Logo](docs/assets/logo.png)

KIN is an open-source, local-first workspace for AI chats and agent workflows. Give each project its own conversations, tasks, and agents, then review their work in one place. Run installed Ollama models locally or opt in to a cloud provider.

**[Run KIN from source](#run-from-source)** · [Build a Windows x64 installer](#build-a-windows-x64-installer-locally) · **[See what’s verified](docs/PROJECT_STATUS.md)**

[![CI Quality Gates](https://github.com/abhayzangir1/KIN/actions/workflows/ci.yml/badge.svg)](https://github.com/abhayzangir1/KIN/actions)
[![Release Packaging](https://github.com/abhayzangir1/KIN/actions/workflows/release.yml/badge.svg)](https://github.com/abhayzangir1/KIN/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node Version](https://img.shields.io/badge/Node.js-24.12%2B-339933?logo=node.js)](https://nodejs.org/)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri)](https://tauri.app/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL%20Mode-003B57?logo=sqlite)](https://sqlite.org/)

[Overview](#-overview) •
[Key Features](#-key-features) •
[First use](#first-use) •
[Quick Start](#quick-start) •
[Slash Commands](#slash-commands) •
[Documentation](#-documentation) •
[Contributing](docs/CONTRIBUTING.md)

</div>

---

## Quick Start

Running from source is the recommended way to use the current KIN checkout.

### Run from source

Install Git and Node.js 24.12 or later to build this checkout from source. The Node.js 22.5.0 compatibility requirement is still open.

```bash
git clone https://github.com/abhayzangir1/KIN.git
cd KIN
npm ci
npm run build
npm run start:prod
```

Open the loopback address printed in the terminal. To pair the browser, paste the contents of `ipc_auth.token`, located next to the database path printed in the terminal. Pair again after a refresh or in a new tab. Then follow [First use](#first-use).

<details>
<summary>Setup scripts, development mode, and tests</summary>

1. **Automated setup**
   - **Windows** runs [`install.bat`](install.bat) from Command Prompt. It checks Node.js, installs dependencies, builds the workspaces, and attempts to package a standalone sidecar. The interactive installer creates **KIN (Workspace Launcher)** shortcuts on the desktop and Start menu. Run `install.bat --non-interactive` to build without creating shortcuts or opening the app.
   - **macOS and Linux** use [`./install.sh`](install.sh).

2. **Launch options**
   - **Production Mode (Headless Daemon + Embedded Web UI):**
     - Windows: `start.bat`
     - macOS / Linux: `./start.sh`
     - Or via npm: `npm run start:prod` (or build standalone Node SEA headless daemon binaries with `npm run build:binary`)
     - Default web UI: **`http://127.0.0.1:54321`**. Follow the browser pairing instructions above. The source launchers open the browser by default. Pass `--no-open` to open it yourself.
   - **Development Mode (Vite HMR):**
     - Windows: `start.bat --dev`
     - macOS / Linux: `./start.sh --dev`
     - The source launcher tries **`http://127.0.0.1:5173`** by default and prints the actual URL. Set `KIN_DEV_UI_PORT=5174` to try port 5174 first. If the preferred port is occupied or reserved by the OS, the launcher tries another available loopback port. The Tauri development shell uses the fixed URL in [`tauri.conf.json`](src-tauri/tauri.conf.json).
   - **Desktop Shell (Tauri v2):**
     - `npm run tauri:dev`

3. **Run verification**
   ```bash
   # Typecheck monorepo across all workspaces
   npm run typecheck

   # Run the core and UI Vitest suites
   npm run build:binary
   npm test
   npm run test:e2e

   # Run Tauri Rust supervisor, IPC, jail, and window-state tests
   cargo test --manifest-path src-tauri/Cargo.toml
   ```

</details>

### Build a Windows x64 installer locally

On Windows x64, use Git and x64 Node.js 24.12 or later. Install the stable Rust MSVC toolchain, Microsoft C++ Build Tools with **Desktop development with C++** and a Windows SDK, and the Microsoft Edge WebView2 Runtime. Open PowerShell in the KIN checkout. [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/)

```powershell
rustup target add x86_64-pc-windows-msvc
npm ci
npm run tauri:build -- --no-sign --bundles nsis --target x86_64-pc-windows-msvc
Get-FileHash .\src-tauri\target\x86_64-pc-windows-msvc\release\bundle\nsis\*-setup.exe -Algorithm SHA256
```

The build creates an unsigned NSIS setup executable under `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`. Use a clean Windows test environment with a disposable KIN profile for installer testing.

> [!WARNING]
> **Known WiX MSI issue.** In a test with KIN already installed, the MSI reused the previous installation directory despite an explicit `INSTALLDIR`. This can overwrite the existing application files. Keep MSI installation tests in a disposable Windows environment. For an existing installation, use the source setup above.

<details>
<summary>Published desktop packages and update status</summary>

The published v0.1.4 release contains Windows x64 NSIS and WiX installers, a macOS Apple Silicon DMG, and Linux x64 AppImage, Debian, and RPM packages. It predates the `SHA256SUMS.txt` manifest required by the installer scripts. The published Windows NSIS executable is unsigned. Use [Run from source](#run-from-source) for the current checkout. [Published v0.1.4 asset filenames](https://github.com/abhayzangir1/KIN/releases/expanded_assets/v0.1.4)

For releases that include the checksum manifest, run the script for your platform from a KIN checkout. Each script checks the downloaded installer's SHA-256 before launching or installing it.

The Windows script checks the installer's timestamped Authenticode signature against the trusted publisher certificate fingerprint. The macOS script checks the app bundle's Developer ID signature, Apple Team ID, and distribution policy before replacing an installed copy.

| Platform | Command |
| --- | --- |
| Windows x64 | `powershell -File scripts/install.ps1` |
| macOS Apple Silicon | `bash scripts/install-mac.sh` |
| Linux x64 or ARM64 | `bash scripts/install.sh` |

The Linux installer requires OpenSSL 3 and a release manifest signed with the public key in the trusted checkout. [Release signing and verification](docs/OPERATIONS.md#github-desktop-release-drafts)

In a build with the release public key, open **Settings → Diagnostics & System → Check for updates** after enabling Cloud Egress Consent. If KIN finds a newer signed release, choose an installer. KIN verifies its SHA-256 against the signed manifest before offering the file. Run the installer manually after checking its platform signature and publisher. In-app installation and rollback remain open. [Update and release instructions](docs/OPERATIONS.md#github-desktop-release-drafts)

The desktop workflow stages builds for all supported architectures and verifies the complete asset set before creating a draft. Published package availability is listed on each release. [GitHub Releases](https://github.com/abhayzangir1/KIN/releases)

</details>

---

## 🚀 Overview

Each project has its own channels, agents, tasks, and memory. The project agent `@Boss` can coordinate tasks, and you can configure specialized agents with instructions and tool permissions. The workbench displays conversations, task status, and artifacts.

![KIN workbench showing a sample project, conversation, and task list](docs/assets/screenshots/workspace-demo.png)

KIN running with a sample conversation and task. The capture uses seeded data with no model connected.

- Select an installed Ollama model for local inference. Cloud providers and model pulls require egress consent. The master egress switch defaults to off.
- Review interrupted runs and choose a replacement model when one is unavailable or rate-limited.
- Schedule recurring or one-off routines and review their runs in the workbench.
- Review changes from Git worktrees and control when they are applied to your project.
- Use Windows desktop controls or a Chromium browser session for supported interactions. Native desktop acceptance for macOS and Linux is open. [Release acceptance checklist](docs/PROJECT_STATUS.md#release-acceptance-checklist)

---

<details>
<summary>Agent harness architecture</summary>

| Layer | Harness Component | Implementation & Architectural Specifications |
|---|---|---|
| **L0 (Storage & Persistence)** | SQLite WAL Connection, Schema DDL | Embedded `node:sqlite` (`DatabaseSync` on Node.js 24.12 or later, zero `node-gyp` native addons) in WAL mode (`core/src/storage/db.ts`), migration runner, safe JSON fallback parsing for corrupt rows, and schema DDL. |
| **L1 (Domain Repositories)** | Domain Repositories | Workspace, Agent, Task, Goal, and Memory repositories with resilient fallback parsing (`core/src/domain/`). |
| **L2 (Governance & Policy)** | Policy Engine & Autonomy | Autonomy modes (`AUTO`, `ALWAYS_ASK`, `FULL_ACCESS`), capability attenuation, financial safety gates, and action risk tiers (`core/src/policy/`). |
| **L3 (Security & Perimeter)** | Sentinel & EventLedger | Sentinel fail-closed barrier, single-use approval tokens, AES-256-GCM vault, secret broker redaction, and transactional HMAC/SHA-256 event ledger (`core/src/security/`). |
| **L4 (Execution & Tool Gateway)** | ToolGateway & ToolEngine | Dynamic tool registration, schema introspection, QuickJS-WASM sandboxing (`worker_quickjs.ts`), `execute_code` programmatic tool calling, Workspace Trust SHA-256 quarantine, hardware-gated `LspManager`, `HookRegistry`, tokenized Jaccard similarity checks, operator pre-approval non-blocking gating, dynamic `custom__*` injection, and canonical filesystem jail confinement (`core/src/execution/tool_gateway.ts`, `core/src/execution/tool_engine.ts`). |
| **L5 (Worktree & Git Isolation)** | WorktreeManager | Isolated Git worktrees, branch lifecycle, diff calculation, merge mutex, canonical path containment (`fs.realpathSync`), and `probeWorktree<T>()` candidate patch testing (`core/src/execution/worktree_manager.ts`). |
| **L6 (Model Gateway & Routing)** | ModelGateway | Multi-provider LLM gateway (Ollama, NVIDIA NIM, OpenRouter, OpenAI, Anthropic, Gemini, DeepSeek, Groq), token quota budgeting, key rotation, and upstream error secret redaction (`core/src/execution/model_gateway.ts`). |
| **L7 (Context Compilation)** | ContextCompiler | Sliding token budgets, 5-block prompt compilation, quote-reply thread trees, output spiller, and compaction engine (`core/src/context/`). |
| **L8 (MCP Integration)** | McpClientManager & OAuth | MCP transports and live tool discovery, GitHub, Google, and Slack authorization-code sign-in, GitHub Device Flow, and MCP OAuth metadata discovery. [OAuth API](docs/API.md) |
| **L9 (Skills Engine & Sandbox)** | SkillEngine & PluginManager | Procedural skills registry, `PluginManager` (`.kin-plugin/plugin.json` / `.claude-plugin/plugin.json` bundles gated by Workspace Trust, `core/src/skills/plugin_manager.ts`), isolated QuickJS-WASM worker sandbox execution (`core/src/execution/worker_quickjs.ts`, 64 MB cap, interrupt timeout, frozen prototypes), and lesson harvesting (`core/src/skills/skill_engine.ts`). |
| **L10 (Kernel & Autonomous Loop)** | AgentLoopRunner & Kernel | Multi-turn ReAct agent loop, lease renewal watchdogs, turn timeouts, state transitions, and coalesced wakeup queue (`core/src/kernel/`). |
| **L11 (Orchestration & DAG Scheduling)** | Task DAG & Scheduling | Task dependency DAG, cycle detection (`wouldCreateCycle`), dependency existence validation, task backlog promotion, and workforce coordination (`core/src/domain/task_repository.ts`, `core/src/kernel/`). |
| **L12 (Automation & Cron)** | SchedulerService | 5-field cron parsing, one-shot timer schedules, iteration limits, and proactive routine execution (`core/src/automation/scheduler.ts`). |
| **L13 (Communication & Channels)** | ChannelService & Routing | Multi-agent departmental channels, private peer DMs with `INSERT OR IGNORE` concurrency resilience, loop breaker, activation engine, and deterministic message ordering (`core/src/communication/`). |
| **L14 (Recovery & Self-Healing)** | RecoveryEngine | Observation verification, pre/post-action state checks, turn checkpointing, and startup crash/timeout self-healing (`core/src/recovery/`). |
| **L15 (Desktop Automation)** | DesktopController | Desktop window controller, host desktop input automation, installed application launcher, and screen capture (`core/src/computer/`). |
| **L16 (Browser Automation)** | BrowserController | Persistent browser context, Puppeteer driver (`puppeteer-core`), DOM inspection, and navigation history (`core/src/browser/`). |
| **L17 (Networking & IPC Server)** | CoreServer | Core HTTP REST and SSE server, loopback IPC token authentication, strict CORS origin filtering, canonical symlink checks (`fs.realpathSync`), and git protected path guards (`core/src/server/core_server.ts`). |
| **L18 (Frontend UI/UX)** | React 18, Zustand, Tauri Shell | 4-pane collaborative workbench (`ui/src/`), Zustand reactive store (`kinStore.ts`), Tailwind CSS, `CommandPalette` (`Ctrl+K` / `Cmd+K`), `ArtifactSidePane`, DAG task dependency selector (`CreateTaskModal.tsx`), and Tauri Rust desktop shell (`src-tauri/`) supervising the Node SEA `kin-core` sidecar. |

</details>

---

## First use

1. Open KIN and create or select a project. Choose a workspace folder for any file or Git work.
2. Open **Team** and assign an installed Ollama model to an agent, or configure a provider in **Settings → BYOK Credentials**. Cloud traffic requires consent under **Cloud Egress Consent**.
3. Open a project channel and address the agent with an @ mention. Use the sidebar to create tasks, review decisions, and open automations.
4. Press **Ctrl+K** or **Cmd+K** to open the command palette. For generated files, review the artifact in KIN before downloading or applying changes.

![KIN command palette with Open Settings selected](docs/assets/screenshots/command-palette.png)

**Settings → Cloud Egress Consent** shows the profile's master switch and data-sharing choices. It starts disabled on a fresh profile.

![KIN cloud egress settings from a fresh profile](docs/assets/screenshots/cloud-egress-settings.png)

---

## 🌟 Key Features

### 🏢 Multi-Agent Workforce Architecture
- **Projects as Organizations**: Complete isolation of tasks, goals, channels, memories, and worktrees per project.
- **Orchestrator Intake (`@Boss`)**: Authoritative project lead that ingests user goals, decomposes them into DAG tasks, and delegates to domain specialists.
- **Multi-Channel Mobility**: Agents can be assigned to multiple departmental channels (`assignCoworker`), convene meetings (`callMeeting`), broadcast updates (`channel_post`), and recruit dynamic specialists (`hireSpecialist`).
- **Private Peer DMs**: Autonomous agent-to-agent private communication channels with a 5-turn depth ceiling, completion token detection, and operator transparency.

### 🧠 7-Scope Memory Storage & 4-Tier Prompt Compilation
State and context are stored across seven privacy scopes (`core/src/domain/types.ts`) with Optimistic Concurrency Control (OCC) version fencing and historical version archiving (`memory_versions` table), and compiled into four prompt-visibility tiers in `ContextCompiler`:
1. **Global Memory**: System-wide configuration and baseline defaults.
2. **Workspace Memory**: Workspace-wide conventions and preferences.
3. **Project Memory (`rememberProject`)**: High-level domain conventions, architecture, and rules shared across all project agents.
4. **Team Memory**: Context shared among dynamic agent teams or sub-swarms.
5. **Channel Memory (`rememberChannel`)**: Departmental context scoped strictly to the current channel.
6. **Agent Private Memory (`rememberPrivate`)**: Confidential specialist scratchpads, personal lessons, and tool histories guarded by caller identity validation.
7. **Task Memory**: Transient task-level evidence and scratchpads.

### 🛠️ Ephemeral Skills & Disposable Dynamic Tools Lifecycle
- **Clean-Break Execution Architecture**: KIN strictly separates natural language procedural instructions (`SkillEngine` — YAML frontmatter, markdown procedures, QuickJS-WASM sandbox) from machine-executable programmatic tools (`ToolEngine` — QuickJS-WASM + jailed `fs` inside `worker_threads` when compiled).
- **Autonomous Tool Creation & Sandboxed Execution**: Agents can synthesize custom dynamic tools at runtime via `create_tool` (`core/src/execution/tool_engine.ts`). Tools execute inside isolated Node.js worker threads restricted to 128MB RAM, configurable execution timeouts (`executionContext.timeoutMs`), canonical path confinement, and frozen global prototypes.
- **Tokenized Duplicate Interception**: Tool synthesis checks incoming specifications against existing tools using tokenized Jaccard similarity. Tools with $\ge 75\%$ similarity return an advisory duplicate warning with instructions to invoke the existing tool. To prevent infinite model debating loops, agents can pass `forceCreation: true` to bypass the similarity advisory directly to operator approval.
- **Non-Blocking Pre-Approval & Graceful Fallback**: In `AUTO` or supervised modes, dynamic tool creation creates a pending approval record. If an operator denies creation, the agent receives a descriptive denial observation without crashing or halting the active ReAct loop. On approval, the tool activates swarm-wide and is injected into ContextCompiler Block 3 across all agents in the project.
- **Harness² Recursive Upgrades & Cross-Task Library**: Grounded in Google Research Harness² principles, agents record proven domain adaptations and self-healing fixes in the `harness_improvements` table (`recordImprovement`, `findImprovements`) and can test prospective code patches within isolated git worktrees via `probeWorktree<T>()`.
- **Autonomous Disposal & Chat Management**: Agents can destroy disposable tools via `delete_custom_tool` or `dispose_tool` without blocking gates. Operators can manage skills and tools via `/skills list`, `/skills create`, `/skills import`, and `/skills delete <idOrName>`.

### 🔀 Hybrid Model Gateway & Instant Switching
- **Local Ollama Integration** runs installed models through the configured Ollama service, which defaults to `127.0.0.1:11434`. Enable Cloud Egress Consent to download models from the app. Disable Ollama cloud features on a separately managed instance to enforce local inference at the server. [Ollama configuration](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)
- **NVIDIA NIM Support**: Native environment key integration (`NVIDIA_NIM_API_KEY`) supporting high-throughput cloud models including Nemotron, Llama 3.1/3.3 (70B & 8B), and DeepSeek R1 with reasoning token streaming and automated 429 exponential backoff.
- **OpenRouter & Cloud BYOK**: Live model catalog querying with dedicated **Free Tier** filtering (`liquid/lfm-2.5-2.6b:free`, `google/gemma-4-26b-a4b-it:free`, `nvidia/nemotron-3.5-super-vl:free`, etc.).
- **Instant Auto-Persistence**: Selecting any model in Agent Inspector or Swarm Map updates `agent_identities.active_model_id` in SQLite immediately and broadcasts updates across the UI without manual save clicks.

### Run recovery and rate limits
- KIN records execution checkpoints in SQLite and surfaces interrupted runs for recovery.
- During quota recovery, the operator can select a configured local or cloud model. Cloud requests still need egress consent.

### 🖥️ Native Desktop & Web Automation
- **App Launcher**: Discovers installed Windows applications from registry paths and Start Menu shortcuts, launching executables in isolated subprocesses.
- **GUI Window Inspection**: Enumerate top-level Windows handles, process IDs, and titles.
- **Display Capture**: Captures multi-monitor screenshots via GDI without third-party screen-scraping dependencies.
- **Puppeteer Session Controller**: Automates Chromium sessions (navigation, clicking, form filling, evaluated DOM extraction) with full step history.

---

## Slash Commands

KIN features built-in compound slash commands accessible from the chat input:

| Command | Description | Example |
| :--- | :--- | :--- |
| `/plan` | Initiates a structured 3-phase planning pipeline (Architecture, Implementation, Verification). | `/plan Upgrade database indexing` |
| `/goal` | Spawns a tracked, long-running project goal with milestone DAG task decomposition. | `/goal Refactor auth module \| Session tokens & tests` |
| `/boost` | Triggers deep multi-perspective analysis and rigorous verification for complex refactors. | `/boost Audit memory leaks in event ledger` |
| `/teamwork-preview` | Activates multi-agent workforce collaboration and peer coordination protocols. | `/teamwork-preview Review API documentation` |
| `/schedule` / `/routine` | Configures a one-shot timer (`/schedule`) or recurring cron/duration routine (`/routine`). | `/routine 0 9 * * 1-5 Daily triage bot` |
| `/decisions` | Proposes an Architectural Decision Record (ADR) for team review (`propose`/`create`/`choose`). | `/decisions propose Migrate to SQLite WAL mode \| Concurrent readers need non-blocking access` |
| `/browser` | Dispatches browser automation commands to the active Puppeteer controller. | `/browser https://news.ycombinator.com` |

See [`docs/SLASH_COMMANDS.md`](docs/SLASH_COMMANDS.md) for the complete command reference including `/skills`, `/mcp`, `/btw`, `/grill-me`, `/compact`, `/learn`, `/undo`, `/redo`, and `/fork`.

---

## 📖 Documentation

Comprehensive guides, technical references, and tutorials are available in the [`docs/`](docs/) directory:

- **[Architecture Guide](docs/ARCHITECTURE.md)**: Deep dive into the 3-tier desktop architecture, process supervision, loopback IPC, and SQLite schema.
- **[REST & IPC API Reference](docs/API.md)**: Full endpoint specification covering Channels, Messages, Agents, Models, Desktop, Browser, and Automations.
- **[Product Requirements Document (PRD)](PRD.md)**: Product vision, user personas, UX architecture, and functional requirements.
- **[Technical Requirements Document (TRD)](docs/TRD.md)**: Non-functional requirements, security model, and performance boundaries.
- **[Project Status & Verification Audit](docs/PROJECT_STATUS.md)** explains the current implementation and release checks.
- **[Tutorials & Guides](docs/TUTORIALS.md)**:
  - [01: Assembling a Research Swarm](docs/TUTORIALS/01-research-swarm.md)
  - [02: Automating Daily Proactive Routines](docs/TUTORIALS/02-daily-routines.md)
  - [03: Parallel Coding & Git Worktrees](docs/TUTORIALS/03-parallel-coding.md)
  - [04: Advanced Workflows & Custom Skills](docs/TUTORIALS/04-advanced-workflows.md)
- **[Example Bots & Automations](docs/EXAMPLES/)**:
  - [Daily Briefing Bot](docs/EXAMPLES/daily-briefing-bot/SKILL.md)
  - [GitHub Triage Bot](docs/EXAMPLES/github-triage-bot/SKILL.md)
  - [Research Analyzer](docs/EXAMPLES/research-analyzer/SKILL.md)
- **[Skills & Tool Gateway Guide](docs/SKILLS_GUIDE.md)**: Authoring, importing, and executing MCP and custom skill packages.
- **[Slash Commands Guide](docs/SLASH_COMMANDS.md)**: Full syntax and behavior of all KIN slash commands.
- **[Operations & Runbook](docs/OPERATIONS.md)**: Backup, restore, WAL checkpointing, and troubleshooting.
- **[Frequently Asked Questions (FAQ)](docs/FAQ.md)**: Privacy, model compatibility, and system requirements.
- **[Contributing Guide](docs/CONTRIBUTING.md)**: Development guidelines, coding standards, and PR workflows.

---

## 🔒 Security Posture & Boundary Hardening

KIN implements defense-in-depth across the entire execution perimeter:
- **Default-Deny Cloud Egress (`masterEgressEnabled: false`)**: External outbound network calls across model discovery, inference, OAuth, browser navigation, web tools, and remote MCP transports are blocked fail-closed by `core/src/security/egress_policy.ts` unless explicitly consented, while local loopback/Ollama remains available offline.
- **QuickJS-WASM Sandbox Isolation**: Both `SkillEngine` (64 MB cap) and `ToolEngine` (128 MB cap) execute untrusted JS handlers inside isolated QuickJS-WASM (`core/src/execution/worker_quickjs.ts`) inside `worker_threads` with interrupt timeouts, numeric timer handles, disabled `eval`/`Function`/constructor traversal, and frozen prototypes.
- **Canonical Symlink Checks**: Endpoints serving artifacts (`/api/projects/:id/artifacts/file`) and validating project boundaries evaluate target paths using `fs.realpathSync`. Canonical targets are verified against project boundaries and denylist patterns (`vault.key`, `ipc_auth.token`, `.env`, `.git/config`, `kin_storage.sqlite*`), eliminating symlink directory traversal escapes.
- **Terminal Environment Sanitization**: Subprocess executions in `core_server.ts` pass sanitized environments via `McpClientManager.sanitizeMcpEnv()`, stripping sensitive variables (`KIN_VAULT_KEY`, `KIN_IPC_TOKEN`, cloud tokens) to prevent secret inheritance by child shell commands.
- **Timing-Safe Sign-Off Tokens**: Manual task completion verification compares operator sign-off tokens using `crypto.timingSafeEqual`, preventing timing side-channel attacks.
- **Strict CORS Origin Filtering**: Loopback CORS matching in `core_server.ts` requires explicit colon/port separators (`origin === 'http://localhost' || origin.startsWith('http://localhost:')`), strictly preventing malicious origins like `http://localhost.attacker.com` from accessing local APIs.
- **Upstream Secret Redaction in Model Gateway**: Raw error strings returned by external providers (Ollama, NVIDIA NIM, OpenRouter, OpenAI, Anthropic) are intercepted and scrubbed by `SecretBroker.getInstance().redactSecrets()` before throwing, ensuring API keys and bearer tokens are never exposed in error logs or trajectories.
- **Git Protected Paths**: Working tree operations (`/api/projects/:id/git/revert` and `/api/projects/:id/git/stage`) resolve canonical paths and explicitly forbid staging or reverting protected directories (`.git`, `.kin`, `.env`).

---

## ⚡ Concurrency & Synchronization Engine

KIN is architected for deterministic high-concurrency multi-agent collaboration:
- **Atomic Compare-And-Swap (CAS) Approval Resolution**: Action approvals resolve via conditional atomic SQL (`UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'`). Exactly one request transitions state with `changes === 1`; concurrent rival attempts receive `changes === 0` and are rejected with **HTTP 409 Conflict**, preventing double execution of privileged tools.
- **Transactional EventLedger Cryptographic Append**: Hash retrieval (`prevHash`), SHA-256 digest computation, and event insertion are wrapped in a single SQLite transaction (`this.db.transactionSync()`). This enforces strict linear continuity without hash chain forks even under heavy parallel event logging.
- **DM Auto-Provisioning Concurrency Resilience**: Peer-to-peer direct message channels utilize `INSERT OR IGNORE INTO channels`, eliminating SQLite unique constraint collisions when two agents initiate contact simultaneously.
- **Task Lease Expiry Reclamation TOCTOU Fencing**: Background lease reclamation executes with timestamp fencing (`AND (lease_expires_at IS NULL OR lease_expires_at < ?)`), preventing the scheduler from stealing a task lease that was legitimately renewed between candidate selection and update execution.
- **Deterministic Message Chronological Ordering**: Message retrieval applies composite sorting (`ORDER BY created_at DESC, id DESC` in the subquery and `ORDER BY created_at ASC, id ASC` in the outer query), eliminating non-deterministic display ordering during same-millisecond bursts.
- **ReAct Loop Lease Renewal Loss Enforcement**: The agent loop actively evaluates `options.onRenewLease` at turn start and terminates execution immediately if the lease was revoked or expired, preventing runaway orphan executions.

---

## 🔀 Frontend Task DAG Dependency Support

KIN provides full visual and operational support for Directed Acyclic Graph (DAG) task scheduling:
- **Prerequisite Task Selection in `CreateTaskModal.tsx`**: Users can view existing tasks for the selected goal or across the entire project, toggling prerequisite dependencies with interactive status indicators (`completed`, `running`, `backlog`).
- **Backlog Initialization Semantics**: Tasks created with unresolved prerequisite dependencies automatically initialize in `backlog` status. When all dependencies reach `completed`, the orchestrator promotes the task to `ready` for agent claim.
- **State Store Contract (`kinStore.ts`)**: `createTask` transparently accepts `dependsOnTaskIds?: string[]` and serializes it in the `POST /api/goals/:id/tasks` request payload.
- **Goal Status Enum Contract**: Aligned across SQLite schema, domain types, server validation, and `GoalItem.status` (`'draft' | 'active' | 'completed' | 'failed' | 'cancelled'`).

---

## 📄 License

KIN is released under the open-source **[MIT License](LICENSE)**.
