# KIN Operations & Administration Manual

This manual provides authoritative operational guidelines for running, configuring, monitoring, and maintaining KIN in local development and production workstation environments.

---

## 1. System Requirements & Runtime Prerequisites

| Component | Minimum Version | Recommended Specification |
|---|---|---|
| **Desktop package targets** | Windows x64, macOS Apple Silicon, Linux x64 and ARM64 | [Native release acceptance](./PROJECT_STATUS.md#release-acceptance-checklist) |
| **Node.js** | 24.12 or later | v24 LTS |
| **npm** | v10.0.0 | Latest |
| **Rust / Cargo** | 1.90 or later for the locked Windows dependencies | Use the current stable toolchain when compiling the Tauri desktop shell |
| **SQLite** | Node.js `node:sqlite` (`DatabaseSync`) | Runs in WAL (Write-Ahead Logging) mode |
| **Ollama** | Optional | Runs installed models locally. Memory requirements depend on the model. |

The daemon checks for SQLite FTS5, authorization, and statement metadata before opening a profile. Stock Node.js 22.5.0 lacks these capabilities. Compatibility with that exact runtime remains open.

---

## 2. Booting the Runtime Services

KIN operates as a modular local architecture consisting of a TypeScript Core Daemon and a React desktop UI.

### Step 1: Install Dependencies & Build Workspace
```bash
git clone https://github.com/abhayzangir1/KIN.git
cd KIN
npm ci
npm run build
```

### Step 2: Launch KIN

**Option A: One-Click Production Mode (Default)**
Run KIN directly in production mode. The Core Daemon serves both the backend IPC APIs and the pre-compiled React workbench on `http://127.0.0.1:54321`:
```bash
# Windows
start.bat

# macOS / Linux
chmod +x start.sh && ./start.sh

# Or via npm
npm run start:prod
```
- **Default Listener**: `http://127.0.0.1:54321`
- **Database Initialization**: Automatically executes SQLite migrations on `kin_storage.sqlite`.
- **Health Check**: `GET http://127.0.0.1:54321/api/health` returns comprehensive system diagnostics.

The source launchers wait for the daemon they started, display its actual address, and open a browser without putting the IPC token in the URL. The terminal prints the path to `ipc_auth.token`. Use the value inside that file to pair the browser. The browser keeps the token in page memory. Pair again after refreshing the page or opening a new tab. Pass `--no-open` to suppress automatic browser launch. Start Ollama separately if you want local inference.

**Option B: Browser Development Mode (Vite HMR)**
Run with live Hot Module Replacement (HMR) for frontend development:
```bash
# Windows
start.bat --dev

# macOS / Linux
./start.sh --dev
```
The source launcher tries `http://127.0.0.1:5173` by default. Set `KIN_DEV_UI_PORT=5174` in the launch environment to use a different preferred Vite port. If that port is occupied or reserved, the launcher tries another available loopback port and prints its actual address. Vite routes requests to the actual daemon port, including when `KIN_PORT=0` requests an available port.

**Option C: Tauri Native Desktop Shell**
Launch the unified native desktop shell:
```bash
npm run tauri:dev
```
To package the standalone desktop installer with freshly compiled Node SEA binary sidecars:
```bash
npm run package:desktop
```

On Windows, run the native smoke test from an interactive session with WebView2 installed:

```powershell
npm run tauri:build -- --no-bundle --ci
node scripts/verify-windows-desktop.mjs
```

The smoke test copies both executables to a temporary directory. It uses Windows UI Automation to continue through onboarding, verify the isolated workspace and loaded egress policy, then check close-to-tray behavior and sidecar cleanup. To test executables extracted from a Windows package, run `node scripts/verify-windows-desktop.mjs <desktop-exe> <sidecar-exe>`. Pass `--occupied-port` to verify the startup error and recovery through **Reconnect Now**. Pass `--update-check` to check the release availability control with egress disabled. Signed installer acceptance requires a separate installation run.

A fresh workspace starts with a default project, the `#general` channel, and `@Boss`. Goals and tasks are created by the operator or by agent workflows. Restarting preserves saved channels, conversations, and tasks, including sample records created in earlier versions.

### Linux release installer

The Linux installer selects an exact version and architecture. It uses OpenSSL 3 to verify `SHA256SUMS.txt.sig` against the public key in `scripts/release-signing.pub` before downloading a package. It then verifies the package against the exact filename entry in the signed manifest. An AppImage install uses `flock` from util-linux to prevent overlapping installs. It stages the executable and launcher, then restores the prior launcher if publishing the executable fails. Open KIN from the application menu or run `~/.local/bin/kin`. If a Debian package is selected, the system package manager installs it. Run `bash scripts/test-linux-installer.sh` on Linux to test signatures, asset selection, checksums, concurrent installation, and recovery using a disposable key.

### macOS release installer

The macOS installer selects the exact Apple Silicon DMG and requires one matching entry in `SHA256SUMS.txt` before downloading it. It checks the downloaded DMG against that hash before mounting it read-only. Before replacing `/Applications/KIN.app`, the installer verifies the staged app’s bundle identifier, Developer ID signature, and Apple Team ID from `scripts/release-macos-team-id`. Gatekeeper also assesses the staged app. A failed replacement restores the previous app when its original destination is available. If restoration fails, the installer prints the path to the preserved previous copy. [Apple’s code-signing requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/)

Run `bash scripts/test-mac-installer.sh` to exercise release asset checks, stage verification, lock contention, and rollback with temporary app bundles. Signed installation is a separate acceptance check.

### Windows release installer

The Windows installer accepts `latest` or a stable tag such as `v0.1.4`. It checks the exact GitHub asset URLs and requires one matching entry in `SHA256SUMS.txt` before downloading setup. Before launch it verifies the downloaded hash, a valid timestamped Authenticode signature, and the signing certificate fingerprint in `scripts/release-windows-publisher.sha256`. Run `powershell -File scripts/test-windows-installer.ps1` to exercise these decisions with disposable files and mocked downloads, signature results, and installer launch.

### GitHub desktop release drafts

The desktop release workflow requires a `vMAJOR.MINOR.PATCH` Git tag that matches the workspace and Tauri versions. All platform jobs build the commit identified by the tag. The final job checks the tag again before creating a draft.

- The release workflow checks signing secret presence before starting the build matrix. Configure the values as repository GitHub Actions secrets. Preflight receives presence flags only, and platform jobs validate the credentials during signing.
- Windows requires `WINDOWS_CERTIFICATE` with the base64-encoded PFX and `WINDOWS_CERTIFICATE_PASSWORD`. The runner imports the key into its temporary Windows certificate store and verifies the two timestamped installers against the imported certificate. [Tauri Windows signing](https://v2.tauri.app/distribute/sign/windows/)
- macOS requires `APPLE_CERTIFICATE` with the base64-encoded PKCS#12, `APPLE_CERTIFICATE_PASSWORD`, and `APPLE_SIGNING_IDENTITY` for a Developer ID Application certificate. `APPLE_ID`, `APPLE_PASSWORD` (app-specific password), and `APPLE_TEAM_ID` authorize notarization and identify the expected signing team. [Tauri macOS signing and notarization](https://v2.tauri.app/distribute/sign/macos/)
- Commit the public publisher pins in the tagged checkout. Put the uppercase SHA-256 of the Windows leaf signing certificate’s DER bytes in `scripts/release-windows-publisher.sha256`, and put the 10-character public Apple Developer Team ID in `scripts/release-macos-team-id`. Each file contains one value. The workflow compares both pins with the configured signing identities. The installer scripts obtain their pins from the trusted source checkout. Update the Windows pin when rotating the signing certificate.
- For signed manifests, the maintainer generates an Ed25519 key pair, commits only the public SPKI PEM at `scripts/release-signing.pub`, and adds the base64-encoded private PKCS#8 PEM as the GitHub Actions secret `KIN_RELEASE_SIGNING_KEY`. Keep the private key outside the checkout. The tagged commit must contain the public key. The workflow checks that the private key matches it before uploading the detached `SHA256SUMS.txt.sig`. Distribute the public key through the trusted source checkout.
- The final job verifies the manifest signature and downloads the draft assets to verify their names and bytes, including the manifest and its signature. Rerun the failed draft job with its original build artifacts to resume an interrupted upload. The job checks the workflow run and tagged commit, then verifies assets already uploaded before adding missing files. An unexpected asset, an incomplete asset record, or changed bytes stop the job. Published releases and drafts from other runs are left untouched. Check the workflow result and release acceptance checklist before publishing.

In **Settings → Diagnostics & System**, enable Cloud Egress Consent before checking for updates. If the pinned release key verifies a newer release, choose a platform installer to download. KIN verifies the complete file against the signed manifest before handing it to the browser or webview. Cancel the request before it finishes by selecting **Cancel update download**. Run the downloaded installer manually after checking the platform signature and publisher. Updater metadata is disabled. In-app installation and rollback remain open. [Release acceptance checklist](./PROJECT_STATUS.md#release-acceptance-checklist)

---

## 3. Configuration & Environment Variables

Set environment variables before launching KIN. For a source daemon, the repository `.env` is available when `KIN_DATA_DIR` is unset. With an explicit data directory, the daemon reads `.env` from that directory. Set a desktop port override in the shell's launch environment so the supervisor and webview use the same port.

| Variable | Default Value | Description |
|---|---|---|
| `KIN_PORT` | `54321` | Loopback port for the daemon's HTTP and SSE server. The native shell reads this setting at launch and supplies it to the webview. |
| `KIN_DEV_UI_PORT` | `5173` | Preferred Vite port for the source launcher in `--dev` mode. The launcher accepts integers from 1 to 65535 and prints the actual address. |
| `KIN_DATA_DIR` | Host app-data dir (`getDataDirectory()`) | Overrides the base KIN data directory (`%APPDATA%\kin` on Windows, `~/Library/Application Support/kin` on macOS, `$XDG_DATA_HOME/kin` or `~/.local/share/kin` on Linux). |
| `KIN_DB_PATH` | `<dataDir>/kin_storage.sqlite` | Path to the authoritative SQLite database (supports `:memory:` for isolated ephemeral runs). Give each concurrent daemon its own data directory and database. |
| `KIN_HOME` | `<dataDir>` | Optional override for output spill storage (`<KIN_HOME>/spill/`). |
| `KIN_GLOBAL_CONFIG_DIR` | Unset | Optional compatibility override. When explicitly set, global MCP files use `<KIN_GLOBAL_CONFIG_DIR>/.kin/`. |
| `KIN_VAULT_KEY` | *Unset* | Optional externally supplied passphrase or 32-byte hex key. When set, the daemon uses that value instead of loading a file-backed vault key. Use the same value across restarts. |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Endpoint for model discovery, model pulls and inference. `OLLAMA_BASE_URL` is a fallback when `OLLAMA_HOST` is unset. Remote endpoints require cloud egress consent. |
| `NVIDIA_NIM_API_KEY` | *Unset* | Optional environment key for NVIDIA NIM cloud inference (alongside `OPENROUTER_API_KEY` or other provider BYOK keys). |
| `NODE_ENV` | `development` | Runtime environment (`development` or `production`). |

> **IPC Auth Token File:** On startup, the daemon generates and persists the IPC bearer token at `<dataDir>/ipc_auth.token`.

---

## 4. SQLite Storage & Backup Procedures

KIN stores all operational state (agents, channels, messages, goals, tasks, schedules, memory tiers, and credentials) in `kin_storage.sqlite`.

Only one daemon can open a profile or a persistent database at a time, even when the daemons use different ports. KIN keeps a `*.kin-lock.sqlite` file in the profile and beside the database. The locks are released when the daemon exits or crashes. Leave the lock files in place. To run separate daemons, use separate `KIN_DATA_DIR` values and database paths. Use regular database files with a single filesystem link. KIN resolves an existing database symlink to its target.

### Write-Ahead Logging (WAL) Mode
KIN automatically configures SQLite for maximum multi-agent concurrency:
```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
```
- **Concurrent Readers**: Unlimited simultaneous read operations across all agents and UI views.
- **Dedicated Writer**: Background loggers and schedulers do not block foreground user chat or streaming responses.

### Performing Safe Backups
Because SQLite is running in WAL mode, **do not copy the database while high-throughput writes are active without including sidecar files**.

**Recommended Cold Backup Procedure:**
1. Stop the Core Daemon process (`Ctrl+C` or kill process).
2. Copy the database and its WAL sidecars:
   ```bash
   cp kin_storage.sqlite kin_storage.sqlite.bak
   cp kin_storage.sqlite-wal kin_storage.sqlite-wal.bak 2>/dev/null || true
   cp kin_storage.sqlite-shm kin_storage.sqlite-shm.bak 2>/dev/null || true
   ```
3. Restart the Core Daemon.

**Recommended Online Backup (Without Stopping):**
Use KIN's built-in hot SQLite `VACUUM INTO` endpoint (`GET /api/system/backup`) or SQLite's CLI `.backup` command:
```bash
sqlite3 kin_storage.sqlite ".backup kin_backup_$(date +%Y%m%d).sqlite"
```

To restore a snapshot, keep a separate backup of the current profile, then use **Settings → Database & WAL → Restore Snapshot**. Close other KIN instances using that profile and restart after staging completes. Startup rechecks the staged file, checkpoints any live WAL, and saves the previous database beside the active file as `kin_storage.sqlite.pre-restore-*/kin_storage.sqlite` before replacing it. The daemon logs the recovery path after the restore. To undo the database restore, stage that recovery file the same way and restart again. KIN retains recovery snapshots from earlier restores. These snapshots cover the database, so keep the rest of the profile, including the vault key, separately.

If startup reports an invalid staged snapshot, stop KIN and move `<database>.pending_restore` to a recovery folder before restarting with the current database. If the restored database prevents KIN from opening the workspace, stop KIN and keep copies of the current database and its journal files before staging a copy of the preserved snapshot at `<database>.pending_restore`. Restart to run the same validation and replacement checks.

---

## 5. Security & Trust Hardening

1. **Loopback Confinement**: KIN binds exclusively to `127.0.0.1`. Never expose KIN to public networks without a secure reverse proxy enforcing TLS and strict IP allowlisting.
2. **IPC token authentication**: The daemon requires `Authorization: Bearer <token>` or `x-ipc-token: <token>` for protected routes, including when it chooses an ephemeral port. The token is written to `<dataDir>/ipc_auth.token`.

The desktop shell verifies the daemon it launches before issuing an in-memory session credential to the WebView. The browser pairing token stays in the profile. Stop a separately started KIN daemon before opening the desktop app for the same profile. If the configured port becomes available after a startup failure, select **Reconnect Now** to start the daemon again. To keep another service running on that port, set a different nonzero `KIN_PORT` before launching the desktop app. A new desktop launch creates a new session credential.
3. **Encrypted Secret Vault**: KIN encrypts saved credentials with AES-256-GCM before writing them to SQLite. On Windows, it protects the file-backed master key with DPAPI under the current account. The first successful startup with a legacy cleartext key rewrites it in place while keeping existing credentials and ledger signatures readable. Linux and macOS currently use an owner-only key file. Legacy locations are considered when `KIN_DATA_DIR` is unset. Default cloud egress is disabled until explicitly enabled.

Keep the vault key with the profile when planning recovery. A SQLite backup contains encrypted credentials and omits the vault key. A Windows-protected key requires the Windows credentials and DPAPI profile that can unlock it. An unreadable key stops startup before database migration. If the key is missing, KIN checks the live database, any staged restore, and saved browser cookies before making a new key. A profile with encrypted credentials or keyed audit records requires the original key file or the original `KIN_VAULT_KEY` override. If those are unavailable, preserve the original profile for recovery and reauthorize providers in a new profile.

Attachment preview and download use the local project file API or embedded content. Attach a local copy to preview a file from an external URL. HTML previews run in a sandbox, and Markdown previews render embedded raster images. Markdown links open only when selected.

Global MCP connectors use `mcp.json` in the current data directory. On the default profile's first MCP load, KIN imports connector entries from the legacy home-directory files `~/.kin/mcp_servers.json` and `~/.kin/mcp.json` if the profile has no MCP config. The primary legacy file takes precedence for matching names. The original files stay available for recovery. An explicit `KIN_DATA_DIR` starts with its own connector configuration.

On Windows, KIN retries connector edits when a temporary file lock prevents replacing `mcp.json`. If the lock outlasts the retries, the existing configuration stays in place and the edit returns an error. Release the file lock before retrying the edit.

The packaged KIN sidecar runs the standard connector using its embedded Node.js runtime. Its local calculator, system information, time, and SQLite query tools work without a separate Node.js installation. Source builds require Node.js 24.12 or later, including the SQLite authorizer used by `query_sqlite` to restrict database access. Third-party stdio connectors require the executable and runtime specified in their configuration.

KIN accepts up to 10,485,760 UTF-16 code units per newline-delimited MCP message over stdio. If a connector exceeds that limit, KIN terminates its process and fails its pending requests with a size-limit error. Configure the connector to return smaller responses before restarting it.

Use one `query_sqlite` call per statement that returns rows or uses bound parameters. Returned rows include results from common table expressions and `RETURNING` clauses. Unparameterized batches that start with a statement that returns no rows execute in order and return execution status. File-backed databases must stay inside the workspace.

In Connectors, select **Scan Local Logins** to inspect supported local developer credentials. Review the results before choosing **Import All into Vault**. To use **GitHub SSO**, set `KIN_GITHUB_CLIENT_ID` and enable external network access. Open the verification link, enter the displayed code on GitHub, and return to KIN to select **Verify Login**. Wait for the interval shown if authorization is pending. [Device sign-in API](./API.md)

For an HTTP connector that accepts a bearer token, add it in **Settings → BYOK Credentials** with **MCP Connector** as the provider. The vault starts with no grants. Add `mcp:<connector-name>` under **Connector grants**. In **Connectors**, select **HTTP-SSE** and enter `{"Authorization":"Bearer {{vault:your-key-alias}}"}` under **HTTP headers (JSON)**. Use an alias made of letters, numbers, underscores, hyphens, dots, or colons, or use the credential ID. Select **Test Handshake**, save the connector, and use **Test** on its card to repeat the probe against the saved configuration.

For an OAuth-protected public HTTPS connector, save the URL without an `Authorization` header. Enable external network access, select **Sign in** on the connector card, and enter the OAuth client ID registered with the connector’s authorization server. The registration must support a loopback callback and S256 PKCE. Complete authorization in the system browser, return to KIN, and select **Test**. KIN can refresh a token when the server supplies an expiry and a refresh token. Delete the connector or remove its credential from the vault to disconnect locally. [MCP OAuth API](./API.md#post-apimcpconnectorsoauthauthorize)
4. **Git Worktree Isolation**: All coding tasks execute inside temporary directories (`.kin/worktrees/`). Path traversal outside the active project boundary is rejected by `ToolGateway`.

---

## 6. Observability & Log Monitoring

- **SSE Stream**: Send the IPC token as a request header when subscribing to `GET /api/events`. The browser UI exchanges the token for a one-use stream ticket. See [the API guide](API.md#get-apievents).
- **System Diagnostics**: Inspect memory usage, database size, and Ollama connectivity via:
  ```bash
  curl -H "Authorization: Bearer $KIN_TOKEN" http://127.0.0.1:54321/api/system/health
  ```
- **Daemon Logs**: Tail stdout/stderr in your terminal or redirect to a dedicated logfile (`kin.log`).

---

## 7. Verification, Testing & Build Operations

### Automated Test Execution

Run the following commands from the repository root on the commit being released. Record the exact totals, any failures or skips, and whether a check used a fixture or a real service or desktop session.

**Typecheck & Monorepo Test Command:**
```bash
npm run typecheck
npx --no-install tsc --noEmit --noUnusedLocals -p core/tsconfig.json
npx --no-install tsc --noEmit --noUnusedLocals -p ui/tsconfig.json
npm test
npm run test:e2e
```

**Workspace & Native Test Commands:**
```bash
npm test --workspace=core
npm test --workspace=ui
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml
```

**Individual Test File Execution:**
```bash
npx vitest run core/test/adversarial_r1_concurrency_stress.test.ts
```

### Full Production Builds & SEA Packaging

**Monorepo Build (Core & UI):**
```bash
npm run build
```

**Core Daemon Build (`tsc`):**
```bash
npm run build --workspace=core
```

**Frontend UI Build (`tsc && vite build`):**
```bash
npm run build --workspace=ui
```

**Standalone Node SEA Sidecar Binary:**
```bash
npm run build:binary
```
After `npm run build`, this packages the built core, QuickJS worker, and UI into executables in `src-tauri/binaries/` and `core/binaries/`. Run `node scripts/verify-sidecar.mjs` to boot a copy of the packaged executable with a temporary data directory and an empty `PATH`.

On Windows the packager uses `TAURI_WINDOWS_SIGNTOOL_PATH` if set. Otherwise it looks for SignTool in the Windows SDK and then on `PATH`. The SDK is optional for an unsigned development sidecar. A build configured for Windows signing must sign the executable and verify the resulting signature.

### Running Verification Alongside Other Apps

The standalone smoke test uses a temporary profile and requests a free loopback port. The source workbench launcher in development mode tries another available port when `5173` is occupied or reserved and prints its actual address. The direct Vite development command requires port `5173` by default. Close KIN processes that are using a checkout's generated executable before rebuilding that executable on Windows.
