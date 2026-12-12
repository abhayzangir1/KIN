# KIN Core REST & IPC API Reference

The KIN Core Daemon runs locally on `http://127.0.0.1:54321` and provides a comprehensive REST API and Server-Sent Events (SSE) stream for desktop shells, web interfaces, and automated clients.

Route handlers are organized into domain controllers under [`core/src/server/controllers/`](../core/src/server/controllers/) (`base_controller.ts`, `workspace_controller.ts`, `channel_controller.ts`, `agent_controller.ts`, `task_controller.ts`, `mcp_controller.ts`, `system_controller.ts`) orchestrated by [`core/src/server/router.ts`](../core/src/server/router.ts) and [`core/src/server/core_server.ts`](../core/src/server/core_server.ts) and backed by SQLite WAL storage in `kin_storage.sqlite`.

---

## 🔐 Authentication & Security

When loopback IPC authentication is active (`requireIpcAuth = true`), API clients authenticate with the token generated in `<dataDir>/ipc_auth.token`. Health probes (`GET /api/health` and `GET /health`) and the web UI assets are public on the loopback listener. The OAuth redirect callback validates its OAuth state. Browsers can use a short-lived ticket for the event stream.

```http
Authorization: Bearer <token>
```
Alternatively, clients can pass `X-IPC-Token: <token>` or `X-KIN-Auth: <token>`.

Requests with a disallowed `Origin` receive `403`. When shutdown begins, new requests on the listener receive `503` and the daemon gives admitted handlers a bounded interval to finish before closing storage.

---

## 📡 1. System & Health

### `GET /api/health`
Public health probe (exempt from token authentication). Returns comprehensive system and storage status.
- **Response `200`**:
  ```json
  {
    "status": "ok",
    "uptime": 42.5,
    "timestamp": 1792900000000,
    "version": "0.1.4",
    "database": { "connected": true, "integrity": "ok", "path": "..." },
    "activeProject": { "id": "proj-kin", "name": "KIN" },
    "autonomyMode": "AUTO",
    "configuredProviders": ["ollama", "openrouter"],
    "activeCredsCount": 2,
    "memory": { "rssMb": 115, "heapUsedMb": 64 }
  }
  ```

### `GET /api/state`
Returns the complete operational state of the active workspace, projects, channels, coworkers, private DMs, goals, tasks, and system flags.
- **Response `200`**:
  ```json
  {
    "workspace": { "id": "ws-default", "name": "Default Workspace", "autonomyMode": "AUTO" },
    "activeProject": { "id": "proj-kin", "name": "KIN", "repoPath": "/workspace/projects/kin" },
    "projects": [{ "id": "proj-kin", "name": "KIN", "repoPath": "/workspace/projects/kin" }],
    "channels": [...],
    "agents": [...],
    "goals": [...],
    "decisions": [...],
    "pendingRecoveries": []
  }
  ```

### `GET /api/events`
Opens a persistent Server-Sent Events (SSE) stream for real-time reactive updates.

Clients that support request headers can authenticate the stream with an IPC token header. Browser clients authenticate `POST /api/events/ticket` with the same header, then connect using the returned `ticket` query parameter. The ticket expires after 15 seconds, is scoped to the requesting origin, and can open one stream. Request a new ticket on reconnect.
- **Event types emitted**:
  - `message:created`: New timeline message authored by human or agent.
  - `agent:token`: Streaming model response token.
  - `agent:thinking_token`: Streaming model thinking token.
  - `message:queued`: Background message queued during active turn.
  - `queue:dequeued`: Message promoted from queue to execution.
  - `agent:state`: Agent status change (`idle`, `thinking`, `working`).
  - `agent:updated`: Agent model or contract update.
  - `quota:paused`: Quota Guard rate-limit pause triggered.
  - `system:recovery-state`: Crash recovery queue status update.
  - `approval:requested` / `approval:resolved`: Action gate events.

### `GET /api/system/governor`
Returns host dynamic memory, CPU utilization, and worker pool capacity.

### `GET /api/system/actions`
Returns audit ledger entries recorded by the security sentinel.

### `GET /api/system/health`
Detailed system diagnostics covering Ollama availability, Chromium detection, Git availability, and database health.

### `POST /api/system/optimize`
Runs SQLite maintenance (`PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA optimize`).

### `POST /api/system/desktop-update/check`
Checks the public GitHub release when the operator requests it. Requires IPC authentication, Cloud Egress Consent, a supported package target, and the pinned release public key. A newer release is reported only after KIN verifies the Ed25519 signature and exact platform installer entries. The request returns a status, the running version, and the verified installer filenames and hashes when available. It reports availability without transferring an installer.

### `POST /api/system/desktop-update/download`

Send `tag`, `name`, and `sha256` from the signed release check as JSON. KIN requires IPC authentication and Cloud Egress Consent again, rechecks the latest signed manifest, and verifies the selected installer in temporary storage before sending attachment headers or bytes. The upstream transfer is capped at 256 MiB and five minutes. A changed selection or concurrent download returns `409`. A disconnected client cancels the transfer. The response delivers the verified installer for manual installation.

### `GET /api/system/backup`
Streams an online SQLite `VACUUM INTO` snapshot download.

### `POST /api/system/restore`
Uploads a standalone SQLite snapshot of up to 256 MiB. KIN checks SQLite integrity and the required KIN tables before staging it for the next restart. A rejected or interrupted upload preserves any previously staged snapshot. Before applying a restore, startup preserves the current database in a recovery snapshot. Send `x-kin-restore: 1` together with the normal IPC authentication headers. [Database recovery](./OPERATIONS.md#performing-safe-backups)

### `POST /api/system/dialog/browse-folder`
Opens the native host folder picker dialog and returns the selected directory path.

### `POST /api/supervisor/recover`
Triggers a manual supervisor scan for stale or interrupted agent runs.

### `GET /api/exceptions` & `POST /api/exceptions/:id/resolve`
Lists and resolves queued runtime exceptions.

### `GET /api/artifacts`
Queries persisted file-write, file-edit, and verification records from the `artifacts` table.

---

## 📁 2. Projects & Workspace Confinement

### `GET /api/projects`
List all registered organizational projects.

### `POST /api/projects`
Create a new project container.
- **Request Body**:
  ```json
  { "name": "Backend API", "repoPath": "/workspace/projects/backend_api" }
  ```

### `POST /api/projects/:id/activate`
Activates the target project. Automatically hot-reloads MCP servers, re-seeds the project-scoped `@Boss` orchestrator, and switches Git worktree confinement.

### `GET /api/projects/:id/git/status`
Returns modified, staged, untracked, added, and deleted files relative to `HEAD`.

### `GET /api/projects/:id/git/diff?path=<path>`
Computes a unified Git diff for a specified file.

### `POST /api/projects/:id/git/revert`
Reverts working tree modifications for a specified file path.
- **Request Body**:
  ```json
  { "path": "src/utils.ts" }
  ```

### `DELETE /api/projects/:id`
Deletes a registered project and its scoped metadata.

### `GET /api/projects/:id/teamwork-preview` (alias `GET /api/teamwork-preview`)
Returns project workforce counts, active agents, their configured models, and model availability under the current prompt policy and credential grants.

### `GET /api/projects/:id/analytics`
Returns project-level execution, task, and agent analytics.

### `GET /api/projects/:id/artifacts/file?path=<path>`
Downloads or previews a project file after canonical `fs.realpathSync` boundary and denylist validation.

### `POST /api/projects/:id/git/stage` & `POST /api/projects/:id/git/review`
Stages a project-bounded file path or triggers an AI review of working tree changes.

### `POST /api/channels/:id/worktree/undo` (and `/redo`, `/fork`)
Reverts, restores, or forks the active git worktree branch for a channel.

### `GET /api/projects/:id/trust` & `POST /api/projects/:id/trust`
Inspects or approves SHA-256 Workspace Trust for repository-local `.kin/*` and `.kin-plugin/*` configs.

### `DELETE /api/projects/:id/uploads/:uploadId` & `GET /api/projects/:id/uploads/:uploadId/download`
Deletes or downloads a specific uploaded project attachment.

---

## 💬 3. Channels & Timeline Communication

### `GET /api/channels`
List all accessible channels and active 1-on-1 direct messages.

### `POST /api/channels`
Create a new departmental collaboration channel.
- **Request Body**:
  ```json
  { "name": "verification-suite", "topic": "Automated test verification channel" }
  ```

### `GET /api/channels/:id/messages`
Retrieve the latest timeline messages for a channel (up to 100 messages).

### `POST /api/channels/:id/messages`
Post a message to a channel or direct message thread. Triggers agent activation if an agent is mentioned (`@AgentName`) or directly messaged.
- **Request Body**:
  ```json
  {
    "content": "@Boss Please coordinate the documentation refactor.",
    "isSteer": false
  }
  ```
- **Response `201`**:
  ```json
  {
    "message": {
      "id": "msg-1792216850",
      "channelId": "chan-general",
      "senderId": "user-operator",
      "content": "..."
    },
    "triggeredCount": 1,
    "routing": { "matchedAgentId": "agent-boss", "matchReason": "DIRECT_MENTION" }
  }
  ```

### `GET /api/channels/:id` & `DELETE /api/channels/:id`
Retrieve or delete a specific channel.

### `GET /api/channels/:id/members`, `POST /api/channels/:id/members`, `DELETE /api/channels/:id/members/:agentId`
List, enroll, or remove agent members on a channel.

### `GET /api/channels/:id/queue`
Retrieve currently queued messages awaiting turn admission.

### `POST /api/channels/:id/queue`
Enqueue a message during an active agent loop turn without race conditions.

### `DELETE /api/channels/:channelId/queue/:msgId`
Remove a pending message from a channel's admission queue.

---

## 🤖 4. Autonomous Workforce & Agents

### `GET /api/projects/:id/agents`
List all active agent identities for the specified project.

Agent entries in this response, `GET /api/state`, `GET /api/channels/:id/members`, and the teamwork preview include `activeModelId` (the saved selection) and `effectiveModelId` (the configured model for new turns). When the saved selection is `inherit` or empty, KIN uses the model from that agent's definition. If the definition also has no concrete model, `effectiveModelId` is `null` and inference requires a model selection.

`modelStatus` is `ready` for an installed Ollama model whose endpoint is permitted, or `unverified` for another endpoint that passes the current policy and credential checks. `egress_blocked` indicates missing prompt consent. `credential_required` indicates the agent has no usable credential for the selected endpoint. `offline` indicates Ollama discovery could not reach the configured service. `unconfigured` covers missing selections, invalid Ollama configuration, and models absent from a reachable Ollama service. `modelAvailable` and the `availableOnly=1` filter indicate eligibility to attempt inference (`ready` or `unverified`). These status checks do not send inference prompts.

### `POST /api/agents`
Recruit a new specialist coworker into the workforce.
- **Request Body**:
  ```json
  {
    "displayName": "SecurityAuditor",
    "roleTitle": "Application Security Specialist",
    "activeModelId": "ollama/qwen2.5-coder:3b",
    "systemPrompt": "You are a specialized application security auditor...",
    "channelId": "chan-general"
  }
  ```

### `PATCH /api/agents/:id/model`
Update an agent's active model assignment. The model can be assigned before it is installed. Ollama readiness requires an exact installed name and tag, with `:latest` implied when no tag is given. A change during an active run returns `409`. An identity outside the requested project returns `404`. The model and direct update routes use the current project when `projectId` is omitted. A contract update addressed by exact agent ID defaults to that agent's project. A rejected contract update leaves the existing model, role, and capabilities intact.
- **Request Body**:
  ```json
  {
    "activeModelId": "openrouter/liquid/lfm-2.5-2.6b:free",
    "fallbackModelId": "ollama/gemma4:e2b"
  }
  ```

### `PATCH /api/agents/:id/contract`
Update an agent's role title, active model, and custom specialist instructions.
- **Request Body**:
  ```json
  {
    "roleTitle": "Lead Documentation Engineer",
    "activeModelId": "ollama/gemma4:e2b",
    "systemPrompt": "Maintain strict documentation consistency..."
  }
  ```

### `DELETE /api/agents/:id`
Decommission an agent from the active workforce.

### `GET /api/agents/:id/execution-details`
Retrieve detailed telemetry for an agent (turn count, explored files, tool calls, thinking duration, and peer coordination logs).

### `GET /api/agents/:id/evaluations`
Fetch the saved results of agent configuration checks.

### `POST /api/agents/:id/evaluate`
Run and save 12 deterministic checks of the agent configuration, workspace and model bindings, and built-in policy and redaction rules. The score weights the three check groups at 35%, 30%, and 35%. The current evaluator uses fixed estimates for the legacy memory and token fields. Assess reasoning or task quality by running representative tasks with the selected model and reviewing their outcomes.

### `PATCH /api/agents/:id`
Directly update an agent's model, contract, or capability set.

### `GET /api/agents/:id/analytics`
Retrieve per-agent run and evaluation analytics.

### `GET /api/runs/active`
List currently executing or paused active agent runs.

### `POST /api/runs/:runId/pause`, `POST /api/runs/:runId/resume`, `POST /api/runs/:runId/abort`
Pause, resume, or abort a specific agent run.

---

## 🧠 5. Model Gateway & Provider Credentials

### `GET /api/models` (or `GET /api/system/models`)
Retrieve the model catalog combining installed Ollama chat models and discovered cloud models. For Ollama, KIN uses the model server’s details for tool, vision, and thinking capabilities and for the model’s context limit. A model stays selectable when capability details are unavailable. The picker shows an unknown context limit and omits unverified capability badges. Models that explicitly lack chat completion are excluded from the picker.
- **Query Parameters**:
  - `freeOnly=true`: Filter to catalog entries marked as free by the provider or a `:free` model suffix.
  - `omitUnconfigured=1`: Exclude unconfigured entries and generic fallback entries. Manually registered models with a configured endpoint remain selectable with `validated: false` until discovery returns their exact model ID.

### `GET /api/models/readiness` (alias `GET /api/system/models/readiness`)
Inspect provider configuration and model-list validation. Custom providers start unverified and reflect the latest completed discovery for their configured endpoint. Provider validation does not check inference or grant credentials to an agent.
```json
{
  "success": true,
  "providerReadiness": {
    "ollama": { "configured": true, "validated": true, "modelCount": 3 },
    "openrouter": { "configured": true, "validated": true, "modelCount": 472 },
    "openai": { "configured": false, "validated": false },
    "anthropic": { "configured": false, "validated": false }
  }
}
```

### `POST /api/models/discover`
Trigger live model discovery against a configured provider using API credentials.
- **Request Body**:
  ```json
  { "provider": "openrouter" }
  ```

### `POST /api/models/custom`
Register a user-defined model ID with optional `name`, `contextWindow`, `baseUrl`, and `apiKey` fields. The creation response has `validated: false`. Use the model catalog to discover the exact ID, then submit a representative prompt to verify inference.
- **Request Body**:
  ```json
  { "modelId": "custom/my-fine-tune:7b", "baseUrl": "http://127.0.0.1:8000/v1" }
  ```

### `POST /api/system/ollama/start`
Connect to the configured Ollama instance or launch a local loopback server with Ollama cloud features disabled.

### `POST /api/system/ollama/pull`
Ask the configured Ollama instance to download a model. The request body is `{ "model": "qwen2.5-coder:3b" }`. This route requires the Cloud Egress Consent master switch because even a local Ollama instance can download from an external registry. It returns `403` with `code: "EGRESS_BLOCKED"` if consent is missing, `400` for invalid inputs or endpoint configuration, `502` for an upstream failure, and `504` for a timeout. On success, the response includes `ok`, `model`, `status`, and the refreshed list of available local `models`.

Ollama inference requires a completed response from the model server. If it reports a generation error after HTTP 200 or closes the stream before completion, KIN reports the invocation as failed and discards any tool calls buffered for that turn. KIN sends native tool schemas only when the installed model reports that capability. A model without native tool support can still respond using the agent’s text prompt. When the selected model is unavailable during a workforce run, KIN marks the run failed and moves its still-owned task to review.

### `POST /api/models/verify-key`
Validate a provider API key and optional base URL (`{ "provider": "...", "apiKey"?: "...", "baseUrl"?: "..." }`).

Verification returns the models observed during the probe. Use discovery or custom model registration to update the saved catalog.

Discovery, verification, and inference use the configured provider endpoint. An explicit `baseUrl` and `apiKey` can test a separate endpoint without validating the saved connection. Stored credentials with a `baseUrl` are used only for that endpoint. A stored key without a base URL is used for the provider's default endpoint. Set the credential's base URL in Settings when using a custom gateway.

### `POST /api/system/model/invoke`
Direct test invocation probe verifying model responsiveness and latency.

### `GET /api/settings/credentials`
Retrieve masked credential records stored in the AES-256-GCM vault.

`usedTokens` reports usage for the current UTC calendar month. A new month makes the next access see a fresh balance. KIN records charges when the provider reports usage, so concurrent calls may cross a limit. During upgrade, KIN carries usage without a recorded period into the current month and preserves the existing cap until the next rollover.

### `POST /api/settings/credentials`
Store or update an encrypted provider API key.
- **Request Body**:
  ```json
  { "provider": "openrouter", "keyAlias": "Production Key", "apiKey": "sk-or-..." }
  ```

### `DELETE /api/settings/credentials/:id`
Revoke and purge a credential from the vault.

### `PUT /api/settings/credentials/:id`
Update an existing encrypted provider credential record.

### `GET /api/settings/credentials/scan-host` (alias `GET /api/credentials/scan-host`)
In Connectors, select **Scan Local Logins** to start a scan. Opening Connectors does not scan local logins.
Scan supported host environment variables and local provider configurations for importable credentials.

### `POST /api/settings/credentials/import-discovered` (alias `POST /api/credentials/import-discovered`)
Import a discovered host credential into the encrypted vault by sending `{ "id": "..." }` using its scan result ID. Scan again if the ID has expired.

### `GET /api/settings/egress` & `POST /api/settings/egress`
Read or update the current profile's cloud egress policy. A POST accepts a partial object of boolean settings. Send only the fields the operator changed. A successful response includes the policy saved to disk. If SQLite cannot save the policy, KIN returns HTTP `500`. If saving a master-switch revocation fails, cloud egress is disabled for the running daemon. Retry and confirm the policy was saved before restarting KIN.

### `POST /api/oauth/github/device`, `POST /api/oauth/github/device/poll`, `POST /api/oauth/mcp/discover`, `POST /api/oauth/authorize/:provider`, `GET /api/oauth/callback`
OAuth device-flow, MCP OAuth discovery, provider authorization initiation, and browser redirect callback handling. External requests require the master egress switch.

The authorization endpoint accepts `github`, `google`, or `slack`. It returns an HTTPS provider URL with one-time PKCE state bound to the current daemon and callback port. KIN returns HTTP `403` with `code: "EGRESS_BLOCKED"` when cloud egress is disabled. Desktop clients can send `{ "openInSystemBrowser": true }` to open that URL in the system browser. Browser clients can display the returned link. A successful callback saves the access token in the vault and returns an HTML confirmation. New credentials start without agent or connector access grants.

Slack requires a registered app configured for desktop PKCE and the callback `http://localhost:<KIN_PORT>/api/oauth/callback`. Set `KIN_SLACK_CLIENT_ID`. KIN requests Slack user scopes and exchanges the code using PKCE. Configure the Slack MCP preset separately with a bot token and team ID. [Slack desktop PKCE setup](https://docs.slack.dev/authentication/using-pkce/)

Sign in again when a built-in provider token expires or is revoked. Custom MCP connectors can refresh an expiring access token when their authorization server supplies a refresh token and expiry.

Send `{ "resourceUrl": "https://mcp.example.com/endpoint" }` to `POST /api/oauth/mcp/discover` to retrieve metadata for a public HTTPS resource. KIN supports unsigned metadata at the resource's well-known path and uses the first advertised issuer. It checks that the documents identify the exact resource and issuer, and tries the issuer's OAuth and OpenID Connect well-known paths. Success returns `{ "success": true, "metadata": { ... } }`. Sign-in requests use the saved-connector endpoint below. [Protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728.html) · [Authorization server metadata](https://www.rfc-editor.org/rfc/rfc8414.html)

### `POST /api/mcp/connectors/oauth/authorize`

Send `{ "scope": "project", "name": "my-connector", "clientId": "registered-public-client" }` for a saved and enabled public HTTPS connector. The optional `projectId` selects the project, `requestedScope` supplies a space-delimited scope request, and `openInSystemBrowser` opens the system browser for desktop callers. Register the OAuth client as a public native client with loopback callback `http://127.0.0.1:<KIN_PORT>/api/oauth/callback`. The issuer must advertise S256 PKCE. The API returns an HTTPS `authUrl` and uses one-time state bound to the daemon profile and connector. Tokens are encrypted in the local vault and used at the exact saved resource URL. Use the credential vault to disconnect by deleting the entry named for the connector. If the connector uses an operator-issued bearer token, configure an `Authorization` header with a vault reference instead. [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

GitHub device sign-in requires `KIN_GITHUB_CLIENT_ID` or a `clientId` in the start request, with Device Flow enabled on the GitHub app. The optional `scope` field defaults to `repo read:user`. Open the returned `verification_uri` and enter `user_code` before `expires_in` seconds elapse. Send `{ "sessionId": "..." }` to the poll endpoint. A pending response includes `retryAfter` in seconds. Wait before retrying a pending or HTTP 429 response. A successful authorization returns `status: "authorized"` and the stored `credentialId`. To abandon the flow, send the same session ID to `POST /api/oauth/github/device/cancel`. Start a new sign-in after expiry, cancellation, or a daemon restart. [GitHub device-flow setup](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)

---

## 🛡️ 6. Autonomy & Action Gates

### `PATCH /api/workspace/autonomy` (also `POST`)
Set global autonomy policy:
- `AUTO`: Low and medium-risk tools execute autonomously; high-risk tools require operator approval.
- `ALWAYS_ASK`: All write, execute, or network operations prompt for approval.
- `FULL_ACCESS`: All verified tools execute without manual approval gates.
- `READ_ONLY`: Restricts workspace execution to read-only inspection operations.

### `GET /api/approvals`
List pending action approvals.

### `POST /api/approvals`
Create a new approval request record.

### `POST /api/approvals/:id/resolve`
Approve or reject a gated tool invocation using atomic Compare-And-Swap (CAS) resolution.
- **Request Body**:
  ```json
  { "approved": true }
  ```
  *(Also accepts `{ "status": "approved" }` or `{ "decision": "approve" }`)*
- **Responses**:
  - `200 OK`:
    ```json
    {
      "success": true,
      "approvalId": "appr-1730000000",
      "status": "approved",
      "result": { ... }
    }
    ```
    Approval state successfully transitioned to `approved` or `rejected`. The gated tool execution proceeds only for the winning request.
  - `409 Conflict`:
    ```json
    { "error": "Approval was already resolved by another request." }
    ```
    Returned when concurrent or duplicate resolution attempts are received (`changes === 0`). Prevents double-execution of privileged tools under concurrent caller races.
  - `400 Bad Request`: Returned if the approval does not exist or has expired.

---

## 🎯 7. Goals, DAG Tasks & Decision Records

### `GET /api/projects/:id/goals`
List all goals and milestone tasks for a project. Goal status values: `draft`, `active`, `completed`, `failed`, `cancelled`.

### `POST /api/projects/:id/goals`
Create a high-level goal.
- **Request Body**:
  ```json
  {
    "title": "Migrate Database Schema",
    "description": "Refactor foreign key constraints",
    "acceptanceCriteria": ["All tests pass", "No data loss"]
  }
  ```

### `POST /api/goals/:id/tasks`
Create a task node in the goal's Directed Acyclic Graph (DAG) with prerequisite dependency ordering.
- **Request Body**:
  ```json
  {
    "title": "Implement SQLite WAL stress test runner",
    "description": "Verify concurrent write throughput under multi-agent load",
    "assignedAgentId": "agent-orchestrator",
    "dependsOnTaskIds": ["task-1", "task-2"],
    "status": "backlog",
    "verificationSpec": {}
  }
  ```
- **Parameters**:
  - `title` *(string, required)*: Task title.
  - `description` *(string, optional)*: Task description and instructions.
  - `assignedAgentId` *(string, optional)*: ID of assigned agent.
  - `dependsOnTaskIds` *(string[], optional)*: Array of prerequisite task IDs that must complete before this task can start.
  - `status` *(string, optional)*: Initial status (`backlog`, `ready`, etc.).
- **Backlog Initialization & DAG Semantics**:
  - If `dependsOnTaskIds` is provided and non-empty (or if `status === 'pending'`), the task automatically initializes in `'backlog'` status.
  - If no dependencies are specified, the task initializes in `'ready'` status.
  - Dependency existence is strictly validated: every task ID in `dependsOnTaskIds` must already exist in the database, or an error is thrown.
  - Depth-first cycle detection (`wouldCreateCycle`) prevents circular dependency deadlocks.
  - When prerequisite tasks reach `'completed'`, the orchestrator evaluates downstream dependencies and promotes eligible tasks from `'backlog'` to `'ready'`.
- **Response `201`**:
  ```json
  {
    "task": {
      "id": "task-1730000000",
      "goalId": "goal-1",
      "title": "Implement SQLite WAL stress test runner",
      "description": "...",
      "status": "backlog",
      "createdAt": 1730000000000,
      "updatedAt": 1730000000000
    },
    "dependsOnTaskIds": ["task-1", "task-2"]
  }
  ```

### `PATCH /api/tasks/:id`
Update task DAG prerequisites (`{ "dependsOnTaskIds": ["task-1"] }`).

### `PATCH /api/tasks/:id/status`
Update task progress (`backlog`, `ready`, `running`, `completed`, `failed`, `blocked`) and handle operator verification sign-off. Transitioning to `completed` requires an IPC auth token along with `evidenceId` or an HMAC `operatorSignoff`.

### `GET /api/goals`, `GET /api/goals/:id`, `PATCH /api/goals/:id`, `DELETE /api/goals/:id`
List, inspect, update, or delete goals across/within projects.

### `GET /api/tasks` & `DELETE /api/tasks/:id`
List or delete tasks.

### `GET /api/projects/:id/decisions`
List Architectural Decision Records (ADRs).

### `POST /api/projects/:id/decisions`
Submit a new architectural proposal.

### `PATCH /api/decisions/:id/status`
Update decision status (`proposed`, `authoritative`, `superseded`, `rejected`).

### `GET /api/decisions`, `POST /api/decisions`, `DELETE /api/decisions/:id`, `POST /api/decisions/grill-me-answers`
Query, create, delete Architectural Decision Records, or submit interactive `/grill-me` questionnaire selections.

---

## ⏰ 8. Proactive Routines & Automations

### `GET /api/projects/:id/schedules` (also `/api/schedules`, `/api/automations`, `/api/projects/:id/automations`)
Consolidated endpoint listing all proactive schedules and automations for the project (or across the workspace).
- **Response `200`**:
  ```json
  {
    "automations": [
      {
        "id": "sched-1730000000",
        "projectId": "proj-kin",
        "projectName": "KIN",
        "repoPath": "/workspace/projects/kin",
        "channelId": "chan-general",
        "channelName": "#general",
        "targetAgentId": "agent-orchestrator",
        "agentName": "@Boss",
        "type": "cron",
        "cronExpression": "0 9 * * 1-5",
        "prompt": "Daily triage bot",
        "status": "active",
        "createdAt": 1730000000000
      }
    ],
    "schedules": [
      {
        "id": "sched-1730000000",
        "projectId": "proj-kin",
        "channelId": "chan-general",
        "targetAgentId": "agent-orchestrator",
        "type": "cron",
        "cronExpression": "0 9 * * 1-5",
        "prompt": "Daily triage bot",
        "status": "active",
        "createdAt": 1730000000000
      }
    ]
  }
  ```

### `POST /api/projects/:id/schedules`
Register a proactive background automation.
- **Request Body**:
  ```json
  {
    "type": "cron",
    "name": "Morning Briefing",
    "cronExpression": "0 9 * * 1-5",
    "channelId": "chan-general",
    "prompt": "Summarize yesterday's project commits and open tasks."
  }
  ```

### `POST /api/schedules/:id/trigger`
Immediately trigger a scheduled routine out-of-band.

### `DELETE /api/schedules/:id`
Cancel and remove a schedule.

### `POST /api/schedules/:id/retry` (alias `POST /api/automations/:id/retry`)
Reset failure state and retry a failed schedule immediately.

### `GET /api/schedules/:id/attempts` (alias `GET /api/automations/:id/attempts`)
Retrieve execution attempt history (`event_journal` entries) for a schedule.

### `GET /api/projects/:id/routines`, `POST /api/projects/:id/routines`, `DELETE /api/routines/:id`
List, create, or delete project routines.

---

## 🖥️ 9. Desktop & Browser Control

### `GET /api/system/apps`
Enumerate discovered installed desktop applications.

### `POST /api/system/apps/launch`
Launch a discovered desktop application.
- **Request Body**:
  ```json
  { "appNameOrPath": "notepad.exe" }
  ```

### `GET /api/system/windows`
Enumerate active top-level GUI windows.

### `POST /api/system/desktop/screenshot`
Capture the primary display in an interactive Windows session. Set `fullScreen` to `true` to request the full virtual desktop, or `format` to `jpeg` for JPEG output. On success the response contains the Base64 image, MIME type, pixel dimensions, and session identifier. HTTP `503` means capture is unavailable or failed and the response contains an `error` field. Closing the request cancels the capture.

### `POST /api/system/desktop/interact`
Send simulated mouse or keyboard actions (`click`, `move`, `type`, `key`).

### `GET /api/browser/status`
Retrieve status of active Puppeteer browser session.

If `KIN_REMOTE_DEBUG_URL` is configured, KIN checks both the CDP discovery URL and the returned WebSocket against browser egress policy. Neither connection follows redirects. If attachment fails, KIN tries its managed local browser. Closing KIN disconnects from an attached browser session.

### `POST /api/browser/navigate`
Navigate headless browser to a specified URL.
- **Request Body**:
  ```json
  { "url": "https://example.com" }
  ```

### `POST /api/browser/act`
Execute browser click, type, scroll, or step actions.

### `POST /api/browser/inspect`
Extract interactive DOM elements, Set-of-Mark bounding boxes, CDP Accessibility Tree (`axNodes`), and console/network ring buffers.

### `POST /api/browser/screenshot`
Capture screenshot of current browser web page.

### `POST /api/browser/close`
Close the active Puppeteer browser session.

### `POST /api/system/windows/focus` & `POST /api/system/windows/close`
Focus or close a top-level desktop GUI window.

---

## 🩹 10. Crash Recovery & Quota Guard

### `GET /api/system/recovery-state`
Inspect crash recovery queue and interrupted runs.

### `POST /api/system/recovery/resume-all`
Resume all interrupted runs from their latest SQLite checkpoints, optionally passing `{ "modelOverride": "..." }` in the JSON body to resume all runs on a specified model.

### `POST /api/system/recovery/resume-run/:runId`
Resume a specific interrupted run, optionally passing `{ "modelOverride": "..." }` in the JSON body to switch model upon resuming.

### `POST /api/system/recovery/switch-model/:runId`
Failover an interrupted or quota-paused run to any configured LLM (e.g. OpenRouter, Gemini, Anthropic, OpenAI, DeepSeek, Groq, Ollama) and resume execution from checkpoint.
- **Request Body**:
  ```json
  { "targetModelId": "openrouter/google/gemini-2.0-flash-001" }
  ```

### `POST /api/system/recovery/switch-to-ollama/:runId`
Failover an interrupted or quota-paused run to local unmetered Ollama and update the agent identity.

### `POST /api/system/recovery/discard`
Discard interrupted run checkpoints.

### `POST /api/system/recovery/clear-quota`
Clear active quota-pause state after rate-limit cooldown or provider switch.

---

## 💻 11. Interactive Terminal & Files

### `POST /api/system/terminal`
Execute a command in the project directory using the local shell (alias: `POST /api/terminal/exec`).
- **Request Body**:
  ```json
  { "command": "git status -s" }
  ```

### `GET /api/projects/:id/artifacts`
List project deliverables and generated artifact files.

### `GET /api/projects/:id/uploads`
List files uploaded to the project.

### `POST /api/projects/:id/uploads`
Upload a file attachment to the project.

---

## 🛠️ 12. Dynamic Tools & Custom Tools (`ToolEngine`)

### `GET /api/custom-tools`
List registered dynamic machine-executable tools for a project.
- **Query Parameters**:
  - `projectId` (string, required): Active project identifier.
  - `status` (string, optional): Filter by tool status (`'candidate'`, `'active'`, `'denied'`, `'archived'`, `'all'`).
- **Response `200`**:
  ```json
  {
    "tools": [
      {
        "id": "tool-uuid-1",
        "projectId": "proj-kin",
        "name": "parse_csv_columns",
        "description": "Extract column headers and row count from CSV files.",
        "parametersSchema": {
          "type": "object",
          "properties": { "path": { "type": "string" } },
          "required": ["path"]
        },
        "status": "active",
        "createdByAgentId": "agent-boss-proj-kin",
        "createdAt": 1792900000000,
        "updatedAt": 1792900000000
      }
    ]
  }
  ```

### `POST /api/custom-tools`
Register or synthesize a new dynamic machine-executable tool. Runs tokenized Jaccard similarity checks against existing tools.
- **Request Body**:
  ```json
  {
    "projectId": "proj-kin",
    "name": "parse_csv_columns",
    "description": "Extract column headers and row count from CSV files.",
    "parametersSchema": {
      "type": "object",
      "properties": { "path": { "type": "string" } },
      "required": ["path"]
    },
    "handlerCode": "module.exports = async function(args) { return { ok: true }; };",
    "agentId": "agent-boss-proj-kin",
    "forceCreation": false
  }
  ```
- **Response `201` (Direct Active in `FULL_ACCESS`)**:
  ```json
  {
    "success": true,
    "tool": { "id": "tool-uuid-1", "name": "parse_csv_columns", "status": "active" },
    "status": "created_active"
  }
  ```
- **Response `409` (Duplicate Advisory if $\ge 75\%$ similarity)**:
  ```json
  {
    "success": false,
    "status": "duplicate_advisory",
    "existingSimilarTool": "read_csv_header",
    "similarityScore": 0.82,
    "message": "Similar tool already registered. Invoke existing tool or pass forceCreation: true."
  }
  ```
- **Response `201` (Pending Approval in `AUTO` / Supervised)**:
  ```json
  {
    "success": true,
    "tool": { "id": "tool-uuid-1", "name": "parse_csv_columns", "status": "candidate" },
    "status": "created_pending_approval",
    "approvalId": "appr-uuid-1"
  }
  ```

### `POST /api/custom-tools/:id/test`
Dry-run execute a dynamic tool inside QuickJS-WASM sandbox.
- **Request Body**:
  ```json
  {
    "params": { "path": "data/sample.csv" }
  }
  ```
- **Response `200`**:
  ```json
  {
    "success": true,
    "output": { "headers": ["id", "name", "email"], "rowCount": 42 },
    "executionTimeMs": 18
  }
  ```

### `DELETE /api/custom-tools/:id`
Deactivate and delete a custom tool. Emits SSE event `custom_tool:deleted`.
- **Response `200`**:
  ```json
  {
    "success": true
  }
  ```

---

## 🧬 13. Harness² Domain Adaptations & Cross-Task Library

### `GET /api/harness-improvements`
List cross-task recursive adaptations and proven failure mitigations.
- **Query Parameters**:
  - `projectId` (string, required): Active project identifier.
  - `domain` (string, optional): Target problem domain filter (e.g. `sqlite_concurrency`, `network_timeout`).
- **Response `200`**:
  ```json
  {
    "improvements": [
      {
        "id": "imp-uuid-1",
        "projectId": "proj-kin",
        "domain": "sqlite_concurrency",
        "componentType": "tool",
        "problemSignature": "database_is_locked",
        "verifiedAdaptation": "Apply exponential jitter retry on SQLITE_BUSY before re-querying.",
        "successRuns": 1,
        "createdAt": 1792900000000
      }
    ]
  }
  ```

### `POST /api/harness-improvements`
Record a verified cross-task adaptation or domain lesson into the Harness² improvement library.
- **Request Body**:
  ```json
  {
    "projectId": "proj-kin",
    "domain": "sqlite_concurrency",
    "componentType": "tool",
    "problemSignature": "database_is_locked",
    "verifiedAdaptation": "Apply exponential jitter retry on SQLITE_BUSY before re-querying."
  }
  ```
- **Response `201`**:
  ```json
  {
    "success": true,
    "id": { "id": "imp-uuid-1", "domain": "sqlite_concurrency", "componentType": "tool" }
  }
  ```

---

## 📚 14. Skills, Learning & Memory

### `GET /api/skills`, `POST /api/skills`, `PATCH`/`PUT /api/skills/:id`, `DELETE /api/skills/:id`
List, register, update, or delete procedural skills.

### `POST /api/skills/import`, `GET /api/skills/:id/export`, `GET /api/skills/export-all`
Import skill bundles or export individual/all skills.

### `GET /api/skills/:id/versions` & `POST /api/skills/:id/rollback`
List version history and rollback a skill to an earlier revision.

### `GET /api/skills/experiences` & `POST /api/skills/experiences` (alias `/api/learning/experiences`)
List or record skill execution experiences.

### `GET /api/learning/candidates`, `POST /api/learning/harvest`, `POST /api/learning/candidates/:id/validate`, `GET /api/learning/metrics`
Manage harvested learning candidates, trigger lesson harvesting, validate candidates, and query learning metrics.

### `GET /api/memories`, `POST /api/memories`, `DELETE /api/memories/:id`
Query, store, or delete scoped memories across the 7 memory scopes.

---

## 🔌 15. MCP Connectors & Elicitations (`mcp_controller.ts`)

### `GET /api/mcp/tools`, `GET /api/mcp/servers`, `POST /api/mcp/reload`
List discovered MCP tools, active MCP servers, or hot-reload configured MCP servers.

### `GET /api/mcp/connectors`, `GET /api/mcp/connectors/:name`, `POST /api/mcp/connectors/save` (alias `/api/mcp/connectors`), `POST /api/mcp/connectors/toggle`, `DELETE /api/mcp/connectors/:name` (alias `POST /api/mcp/connectors/delete`), `POST /api/mcp/connectors/test` (alias `/api/mcp/test`)
List, inspect, save, enable/disable, delete, or connection-test MCP connectors.

Connection tests run in isolation and report `success: true` only after initialization and tool discovery. A server with no tools can pass this check. Send either `{ "config": { "name": "...", ... } }` for a draft or `{ "connector": { "scope": "project", "name": "..." } }` for a saved connector. The saved test reads its configuration in the daemon. HTTP probes send the configured headers and reject redirects. Grant `mcp:<connector-name>` for an HTTP vault reference or `mcp` for a stdio vault reference. The configuration retains the reference. Connector stderr stays out of application logs and test responses.

KIN starts HTTP connectors with Streamable HTTP initialization. It carries the session ID and negotiated protocol version on subsequent requests, handles JSON and streamed responses, and can resume a response stream using its last event ID. When the server expires an active session with HTTP `404`, KIN creates a fresh session. The failed tool call is reported to its caller and is never replayed automatically. KIN attempts to terminate the session when the connector stops.

When an in-flight request is aborted or times out, KIN sends `notifications/cancelled` over HTTP or stdio and stops waiting locally. The connector decides whether it can stop work already underway. [MCP cancellation specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)

If initialization returns HTTP `400`, `404`, or `405`, KIN can fall back to the legacy HTTP+SSE transport. That transport requires an endpoint event with a same-origin URL and keeps the stream open for subsequent tool calls until the connector stops or the server closes it. [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

The save API accepts `config.headers` as a string-to-string object for HTTP connectors. Use vault references for credentials. Saving an unchanged URL without a `headers` field preserves the existing headers. Changing the URL without supplying headers or passing an empty object clears them. Connector lists report `hasHttpHeaders` without returning the header values.

### `GET /api/mcp/registry`, `GET /api/mcp/apps/read`, `GET /api/mcp/elicitations`, `POST /api/mcp/elicitation/:id/respond`
Search the Official MCP Registry (gated by `EgressConsentPolicy`), discover or fetch `ui://` MCP App HTML resources, and list or respond to pending MCP elicitation requests. Registry requests reject redirects and return the offline fallback when the configured registry request fails. Use `GET /api/mcp/apps?server=<name>` to list a connector’s HTML app resources and `GET /api/mcp/apps/read?server=<name>&uri=<ui-resource>` to read one. In **Connectors → MCP Apps**, select a connector and an app resource. The workbench renders a read-only preview. Closing the preview cancels an outstanding request. An interactive MCP App bridge remains open.
