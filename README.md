# KIN — Beyond AI Orchestration: AI Coworkers as Teammates

<div align="center">

![KIN Logo](docs/assets/logo.png)

**The days of simply prompting and orchestrating AI from above are gone. KIN brings AI as a genuine teammate working alongside humans.**  
Local-first execution • Hybrid model routing (Local Ollama, NVIDIA NIM & BYOK Cloud) • Autonomous Quota Guard • Native Desktop & Web Control • Proactive Routines • Path-jailed Git Worktrees • SQLite WAL State & Encrypted Credential Vault.

[![CI Quality Gates](https://github.com/abhayzangir1/KIN/actions/workflows/ci.yml/badge.svg)](https://github.com/abhayzangir1/KIN/actions)
[![Release Packaging](https://github.com/abhayzangir1/KIN/actions/workflows/release.yml/badge.svg)](https://github.com/abhayzangir1/KIN/actions)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?logo=linux&logoColor=white)](https://github.com/abhayzangir1/KIN/releases/latest)
[![Download Windows](https://img.shields.io/badge/Windows-.exe%20%7C%20.msi-2ea44f?logo=windows&logoColor=white)](https://github.com/abhayzangir1/KIN/releases/latest)
[![Download macOS](https://img.shields.io/badge/macOS-.dmg-lightgrey?logo=apple&logoColor=white)](https://github.com/abhayzangir1/KIN/releases/latest)
[![Download Linux](https://img.shields.io/badge/Linux-.AppImage%20%7C%20.deb-orange?logo=linux&logoColor=white)](https://github.com/abhayzangir1/KIN/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node Version](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?logo=node.js)](https://nodejs.org/)
[![Rust](https://img.shields.io/badge/Rust-1.80%2B-orange?logo=rust)](https://www.rust-lang.org/)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri)](https://tauri.app/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL%20Mode-003B57?logo=sqlite)](https://sqlite.org/)
[![Tests](https://img.shields.io/badge/Tests-1%2C447%20Passed-success)](docs/PROJECT_STATUS.md)

[Overview](#-overview) •
[Key Features](#-key-features) •
[Screenshots](#-interface-walkthrough) •
[Quick Start](#-quick-start) •
[Slash Commands](#-slash-commands) •
[Documentation](#-documentation) •
[About the Creator](#-about-the-creator) •
[Contributing](#-contributing)

</div>

---

## 🚀 Overview

**Gone are the days when humans merely orchestrated AI from the outside.** In KIN, AI operates alongside humans as true teammates and specialized coworkers. Instead of isolated chatbots or fragile prompt chains, KIN turns your local desktop into an active, collaborative workspace where you and your AI teammates solve complex problems together.

Every project in KIN forms an isolated organizational boundary equipped with:
- An authoritative **Workspace Orchestrator (`@Boss`)** for intake, coordination, and collaborative delegation.
- Specialized **Domain Coworkers & Teammates** (e.g. `@DocWriter`, `@SecurityAuditor`, `@BackendEngineer`, `@QAEngineer`) with customizable role contracts, system instructions, and tool capabilities.
- **Departmental Channels** (`#general`, `#dev-ops`, `#specs`) where humans and agents converse, debate, and share updates in real time.
- **Private Peer-to-Peer Direct Messages** (`dm-${agentA}-${agentB}`) for deep focus and agent-to-agent collaboration with full operator transparency.
- **Hybrid Model Routing**: Run unmetered local models through Ollama (fully offline, air-gapped, and private, with in-app model pulling), or explicitly opt into external egress (`masterEgressEnabled: false` by default) to connect NVIDIA NIM enterprise cloud models (Nemotron, Llama 3.1/3.3 70B & 8B, DeepSeek R1) or cloud API keys via OpenRouter (with live Free Tier discovery), OpenAI, Anthropic, Google Gemini, and Groq.
- **Autonomous Quota Guard**: Gracefully detects upstream API rate limits (429) or token exhaustion, checkpoints execution state to SQLite, and provides one-click failover to unmetered local Ollama.
- **Native Desktop & Web Control**: Inspect Windows GUI windows, discover installed applications, synthesize keystrokes, capture displays, and automate Chromium via headless Puppeteer.
- **Proactive Background Routines**: Standard 5-field cron expressions and interval timers using a 1-second SQLite scheduler tick loop (`core/src/automation/scheduler.ts`) so agents sleep between runs instead of busy-polling LLM loops.
- **Path-Jailed Git Worktrees**: Isolated worktree sandboxes, live unified diff viewer, and instant rollback preventing rogue writes to your repository.

---

## 🏛️ AI Agent Harness Architecture (18 Production Layers)

KIN implements a comprehensive 18-layer agent harness designed for mission-critical, autonomous multi-agent systems:

| Layer | Harness Component | Implementation & Architectural Specifications |
|---|---|---|
| **L0 (Storage & Persistence)** | SQLite WAL Connection, Schema DDL | Embedded `node:sqlite` (`DatabaseSync` on Node `>=22.5.0`, zero `node-gyp` native addons) in WAL mode (`core/src/storage/db.ts`), migration runner, safe JSON fallback parsing for corrupt rows, and schema DDL. |
| **L1 (Domain Repositories)** | Domain Repositories | Workspace, Agent, Task, Goal, and Memory repositories with resilient fallback parsing (`core/src/domain/`). |
| **L2 (Governance & Policy)** | Policy Engine & Autonomy | Autonomy modes (`AUTO`, `ALWAYS_ASK`, `FULL_ACCESS`), capability attenuation, financial safety gates, and action risk tiers (`core/src/policy/`). |
| **L3 (Security & Perimeter)** | Sentinel & EventLedger | Sentinel fail-closed barrier, single-use approval tokens, AES-256-GCM vault, secret broker redaction, and transactional HMAC/SHA-256 event ledger (`core/src/security/`). |
| **L4 (Execution & Tool Gateway)** | ToolGateway & ToolEngine | Dynamic tool registration, schema introspection, QuickJS-WASM sandboxing (`worker_quickjs.ts`), `execute_code` programmatic tool calling, Workspace Trust SHA-256 quarantine, hardware-gated `LspManager`, `HookRegistry`, tokenized Jaccard similarity checks, operator pre-approval non-blocking gating, dynamic `custom__*` injection, and canonical filesystem jail confinement (`core/src/execution/tool_gateway.ts`, `core/src/execution/tool_engine.ts`). |
| **L5 (Worktree & Git Isolation)** | WorktreeManager | Isolated Git worktrees, branch lifecycle, diff calculation, merge mutex, canonical path containment (`fs.realpathSync`), and `probeWorktree<T>()` candidate patch testing (`core/src/execution/worktree_manager.ts`). |
| **L6 (Model Gateway & Routing)** | ModelGateway | Multi-provider LLM gateway (Ollama, NVIDIA NIM, OpenRouter, OpenAI, Anthropic, Gemini, DeepSeek, Groq), token quota budgeting, key rotation, and upstream error secret redaction (`core/src/execution/model_gateway.ts`). |
| **L7 (Context Compilation)** | ContextCompiler | Sliding token budgets, 5-block prompt compilation, quote-reply thread trees, output spiller, and compaction engine (`core/src/context/`). |
| **L8 (MCP Integration)** | McpClientManager & OAuth | Model Context Protocol client supervisor with binary allowlists, dangerous environment stripping, clean process teardown, live discovery (`core/src/execution/mcp_client.ts`), and OAuth 2.0/2.1 & Device Flow (`core/src/api/oauth_handler.ts`). |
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

---

## 📸 Interface Walkthrough

### 1. Collaborative Multi-Agent Workbench
The core workspace features a 4-pane responsive interface: departmental channels, private peer DMs, live timeline with streaming thinking tokens, 1-click model badges, `Ctrl+K` / `Cmd+K` `CommandPalette` quick-switching, `ArtifactSidePane` for reviewing generated deliverables and diffs, and dynamic project isolation.

![KIN Multi-Agent Workbench](docs/assets/screenshots/01_app_interface_workbench.png)

### 2. Autonomous Workforce Swarm Map
Visualizes the 2-tier organizational hierarchy: Tier 1 Workforce Orchestrator (`@Boss`) leading down through a delegation and tool routing bus to Tier 2 Domain Specialists, paired with a collapsible live telemetry and thought inspection drawer.

![Autonomous Workforce Swarm Map](docs/assets/screenshots/02_swarm_map_topology.png)

### 3. Agent Inspector & Role Contracts
Inspect any agent's active contract, filter models with live Free Tier discovery, configure custom specialist system instructions, review Git file diffs, and inspect live activity telemetry.

![Agent Inspector & Contracts](docs/assets/screenshots/04_agent_inspector_teamwork.png)

### 4. Verified Multi-Agent Collaboration & Resilient Routing
Agents collaborate across organizational channels with automatic routing and failover across verified providers. When upstream models encounter rate limits or temporary hiccups, KIN transparently retries with backoff and automatically routes requests to available verified models or local Ollama instances, ensuring unbroken turn execution.

![Verified Multi-Agent Collaboration](docs/assets/screenshots/09_verified_runtime_multi_agent_chat.png)

### 5. Native Desktop & Browser Control
Enumerate installed desktop apps, inspect top-level GUI windows, review active Puppeteer browser sessions, and trigger human takeover gates for sensitive operations.

![Desktop & Web Control](docs/assets/screenshots/08_desktop_and_web_control.png)

### 6. Architectural Decision Records (ADRs)
Formally propose, debate, vote on, and record team-wide architectural decisions directly in the workspace with multi-agent consensus.

![Decisions and ADR Register](docs/assets/screenshots/07_decisions_and_adr.png)

### 7. Encrypted BYOK Vault & Settings
Manage local Ollama connectivity, configure encrypted API keys (AES-256-GCM) for external providers (OpenRouter, NVIDIA NIM, OpenAI, Anthropic, Gemini), run live model discovery, and toggle autonomy modes.

![Settings and BYOK Vault](docs/assets/screenshots/03_settings_and_credentials.png)

### 8. Team Workforce Hub & Specialist Registry
Centralized multi-agent management console to inspect, tune instructions, allocate models, and monitor capabilities across all project specialists from one unified command surface.

![Team Workforce Hub](docs/assets/screenshots/11_workforce_registry_hub.png)

### 9. In-App Universal File Viewer & Rich Chat Attachments
Preview shared images with smooth pan/zoom, inspect embedded PDFs, browse syntax-highlighted code artifacts, and download deliverables directly within the workspace without cluttering message timelines.

![Universal File Preview & Deliverables](docs/assets/screenshots/12_universal_file_preview_modal.png)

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
- **Local Ollama Integration**: Auto-detects local Ollama instances on `127.0.0.1:11434` and supports in-app model pulling (`POST /api/system/ollama/pull`, e.g., `gemma4:e2b`, `qwen2.5-coder:3b`, `nomic-embed-text`) with zero API costs.
- **NVIDIA NIM Support**: Native environment key integration (`NVIDIA_NIM_API_KEY`) supporting high-throughput cloud models including Nemotron, Llama 3.1/3.3 (70B & 8B), and DeepSeek R1 with reasoning token streaming and automated 429 exponential backoff.
- **OpenRouter & Cloud BYOK**: Live model catalog querying with dedicated **Free Tier** filtering (`liquid/lfm-2.5-2.6b:free`, `google/gemma-4-26b-a4b-it:free`, `nvidia/nemotron-3.5-super-vl:free`, etc.).
- **Instant Auto-Persistence**: Selecting any model in Agent Inspector or Swarm Map updates `agent_identities.active_model_id` in SQLite immediately and broadcasts updates across the UI without manual save clicks.

### 🛡️ Enterprise Crash Recovery & Quota Guard
- **Self-Healing Supervisor**: Detects stale run leases, orphaned processes, or abnormal server termination, automatically loading the latest SQLite checkpoint into the recovery banner.
- **Quota Pause Engine**: Intercepts 429 rate limit exceptions, pauses execution, estimates reset timestamps, and allows 1-click fallback to local Ollama.

### 🖥️ Native Desktop & Web Automation
- **App Launcher**: Discovers installed Windows applications from registry paths and Start Menu shortcuts, launching executables in isolated subprocesses.
- **GUI Window Inspection**: Enumerate top-level Windows handles, process IDs, and titles.
- **Display Capture**: Captures multi-monitor screenshots via GDI without third-party screen-scraping dependencies.
- **Puppeteer Session Controller**: Automates Chromium sessions (navigation, clicking, form filling, evaluated DOM extraction) with full step history.

---

## ⚡ Quick Start & One-Click Installation

### 🚀 One-Click Terminal Installers (Fastest)

Install KIN directly with a single terminal command on your operating system:

#### Windows (PowerShell)
Open PowerShell (as standard user or Administrator) and run:
```powershell
irm https://raw.githubusercontent.com/abhayzangir1/KIN/main/scripts/install.ps1 | iex
```
*Downloads the latest setup executable from GitHub Releases, verifies SHA-256 cryptographic checksum, and launches the installer.*

#### Linux (Debian, Ubuntu, Fedora, Arch)
Open your terminal and run:
```bash
curl -fsSL https://raw.githubusercontent.com/abhayzangir1/KIN/main/scripts/install.sh | bash
```
*Detects system architecture, downloads portable AppImage or .deb, verifies SHA-256 checksum, sets up `~/.local/bin/kin` and desktop launcher.*

#### macOS (Apple Silicon)
Open Terminal and run:
```bash
curl -fsSL https://raw.githubusercontent.com/abhayzangir1/KIN/main/scripts/install-mac.sh | bash
```
*Downloads the Apple Silicon (`aarch64.dmg`) disk image from GitHub Releases, verifies SHA-256 checksum, mounts image, and installs `KIN.app` into `/Applications`. Intel Macs can build from source via `./install.sh` / `npm run package:desktop`.*

---

### 📦 Direct Desktop Package Downloads

Download standalone releases directly from [GitHub Releases](https://github.com/abhayzangir1/KIN/releases/latest):

| Operating System | Package Format | Download Link | Description |
| :--- | :--- | :--- | :--- |
| **Windows** | Setup Executable (`.exe`) | [Download .exe](https://github.com/abhayzangir1/KIN/releases/latest) | NSIS installer with Desktop & Start Menu shortcuts |
| **Windows** | Enterprise Installer (`.msi`) | [Download .msi](https://github.com/abhayzangir1/KIN/releases/latest) | WiX MSI installer for managed enterprise deployments |
| **macOS** | Apple Silicon Disk Image (`.dmg`) | [Download .dmg](https://github.com/abhayzangir1/KIN/releases/latest) | Drag-and-drop `aarch64.dmg` bundle for Apple Silicon (M1/M2/M3/M4); Intel Macs build from source |
| **Linux** | Portable AppImage (`.AppImage`) | [Download .AppImage](https://github.com/abhayzangir1/KIN/releases/latest) | Single self-contained executable (`amd64`, plus `arm64` via `ubuntu-24.04-arm`) |
| **Linux** | Debian Package (`.deb`) | [Download .deb](https://github.com/abhayzangir1/KIN/releases/latest) | Native package for Ubuntu, Debian, Pop!_OS, Mint (`amd64`, plus `arm64` via `ubuntu-24.04-arm`) |

*Every release includes a cryptographic `SHA256SUMS.txt` manifest attached to release assets.*

---

### 💻 Developer Source Installation & Quick Start

Clone and run KIN directly from source code:

1. **Clone the repository:**
   ```bash
   git clone https://github.com/abhayzangir1/KIN.git
   cd KIN
   ```

2. **Automated Setup:**
   - **Windows:** Double-click [`install.bat`](install.bat) (or run in Command Prompt). Automatically checks Node.js, installs dependencies, builds all workspaces, packages the sidecar binary, and creates a desktop shortcut.
   - **macOS / Linux:** Run [`./install.sh`](install.sh).

3. **Manual Setup:**
   ```bash
   npm install
   npm run build
   ```

4. **Launch KIN:**
   - **Production Mode (Headless Daemon + Embedded Web UI):**
     - Windows: `start.bat`
     - macOS / Linux: `./start.sh`
     - Or via npm: `npm run start:prod` (or build standalone Node SEA headless daemon binaries with `npm run build:binary`)
     - Web UI: **`http://127.0.0.1:54321`**
   - **Development Mode (Vite HMR):**
     - Windows: `start.bat --dev`
     - macOS / Linux: `./start.sh --dev`
     - Dev UI: **`http://127.0.0.1:5173`**
   - **Desktop Shell (Tauri v2):**
     - `npm run tauri:dev`

5. **Run Test Suites & Verification:**
   ```bash
   # Typecheck monorepo across all workspaces
   npm run typecheck

   # Run full Vitest suite across core (94 files, 1,355 tests) and UI (5 files, 32 tests)
   npm test

   # Run Tauri Rust supervisor, IPC, jail, and window-state tests (60 tests)
   cargo test --manifest-path src-tauri/Cargo.toml
   ```

---

## ⌨️ Slash Commands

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
- **[Project Status & Verification Audit](docs/PROJECT_STATUS.md)**: Live verification status of all 1,447 tests (1,355 core + 32 UI + 60 Rust), audit remediations, and roadmap.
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

## 👤 About the Creator

<div align="center">

### **Abhay Zangir**
*Creator & Lead Architect of KIN*

[![GitHub](https://img.shields.io/badge/GitHub-abhayzangir1-181717?logo=github)](https://github.com/abhayzangir1)
[![Project Repository](https://img.shields.io/badge/Repository-KIN-blue?logo=git)](https://github.com/abhayzangir1/KIN)

</div>

> *"I created KIN to solve a fundamental disconnect in how we use AI today: we treat language models either as one-off chatbots or as fragile, linear scripts that execute from above. True productivity doesn't come from managing AI from a pedestal; it comes from treating AI agents as autonomous coworkers who share organizational memory, collaborate in departmental channels, navigate Git worktrees safely, and fail over gracefully when clouds hiccup."*

### Vision & Engineering Philosophy
- **Local-First Sovereign AI**: You own your compute, your databases, and your credentials. KIN was built from the ground up so that every critical state boundary lives on your local machine in high-performance SQLite WAL databases.
- **No Fragile Wrappers**: KIN avoids synthetic facades or brittle Python scripts. It is implemented with high-assurance TypeScript, Node.js 22 built-ins, and a native Rust desktop supervisor using Tauri v2.
- **Resilience Over Hype**: Real systems experience network errors, 429 rate limits, and quota exhaustion. KIN was engineered with an autonomous Quota Guard, self-healing supervisor loops, and atomic CAS concurrency gates so that agent workflows never freeze or lose state.
- **Clean Human-Agent Parity**: In KIN, humans and agents share the same communication substrate: departmental channels, private peer DMs, proposal voting, and DAG task execution.

If you have feedback, feature requests, or want to contribute to the future of collaborative autonomous workforces, feel free to open an issue or connect on GitHub at [@abhayzangir1](https://github.com/abhayzangir1).

---

## 📄 License

KIN is released under the open-source **[MIT License](LICENSE)**.
