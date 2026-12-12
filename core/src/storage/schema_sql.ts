// Auto-generated from core/src/storage/schema.sql by core/scripts/sync_schema_sql.mjs
// Do not edit manually.
export const EMBEDDED_SCHEMA_SQL = `-- ============================================================================
-- KIN CORE — AUTHORITATIVE SQLITE DATABASE SCHEMA
-- Version: 2.0 (FTS5 Hybrid Memory, Step Journal, Fencing, Outbox & Exceptions)
-- ============================================================================
PRAGMA user_version = 2;

-- Workspaces & Projects
CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    default_autonomy_mode TEXT NOT NULL CHECK (default_autonomy_mode IN ('AUTO', 'ALWAYS_ASK', 'FULL_ACCESS')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    settings_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Agent Personas & Definitions
CREATE TABLE IF NOT EXISTS agent_definitions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    default_model_id TEXT NOT NULL,
    domain_authority_json TEXT NOT NULL DEFAULT '[]',
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
);

-- Agent Persistent Identities (Explicit User-Configured Models)
CREATE TABLE IF NOT EXISTS agent_identities (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    definition_id TEXT NOT NULL REFERENCES agent_definitions(id),
    parent_agent_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
    display_name TEXT NOT NULL COLLATE NOCASE,
    avatar_url TEXT,
    active_model_id TEXT NOT NULL,
    fallback_model_id TEXT,
    is_orchestrator BOOLEAN NOT NULL DEFAULT 0,
    is_ephemeral BOOLEAN NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(project_id, display_name COLLATE NOCASE)
);

-- Agent Runs & Execution Lifecycle
CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agent_identities(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    parent_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
    task_id TEXT,
    channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
    trigger_message_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('created', 'queued', 'running', 'paused_approval', 'paused_rate_limit', 'paused_user', 'resuming', 'cancelling', 'cancelled', 'completed', 'failed', 'quota_paused', 'interrupted', 'waiting_for_tool', 'waiting_for_approval', 'waiting_for_agent', 'waiting_for_model', 'recovering', 'paused')),
    worktree_path TEXT,
    heartbeat_at INTEGER NOT NULL,
    allocated_tokens INTEGER NOT NULL DEFAULT 0,
    used_tokens INTEGER NOT NULL DEFAULT 0,
    quota_resets_at INTEGER,
    interrupted_turn INTEGER DEFAULT 0,
    model_id TEXT,
    priority INTEGER DEFAULT 50,
    session_turns INTEGER NOT NULL DEFAULT 0,
    cumulative_turn INTEGER NOT NULL DEFAULT 0,
    last_session_summary TEXT,
    external_content_requires_approval INTEGER NOT NULL DEFAULT 0 CHECK (external_content_requires_approval IN (0, 1)),
    created_at INTEGER NOT NULL,
    completed_at INTEGER
);

-- Communication (Channels, DMs, Threads, Messages)
CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    topic TEXT,
    channel_type TEXT DEFAULT 'channel' CHECK (channel_type IN ('channel', 'direct_message', 'meeting')),
    is_private BOOLEAN NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_members (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agent_identities(id) ON DELETE CASCADE,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (channel_id, agent_id)
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL,
    sender_type TEXT NOT NULL CHECK (sender_type IN ('human', 'agent', 'system')),
    content TEXT NOT NULL,
    parent_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    productivity_score INTEGER NOT NULL DEFAULT 0,
    is_background BOOLEAN NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS queued_messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    sender_id TEXT NOT NULL,
    content TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queued_messages_channel ON queued_messages(channel_id, created_at);

-- Goals, Tasks & Dependencies
CREATE TABLE IF NOT EXISTS goals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    acceptance_criteria_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'completed', 'failed', 'cancelled')),
    deadline INTEGER,
    check_in_policy TEXT,
    progress_summary TEXT,
    blocked_state TEXT,
    proposed_replanning_json TEXT,
    origin_channel_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    assigned_agent_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('backlog', 'ready', 'assigned', 'running', 'blocked', 'review', 'completed', 'failed', 'cancelled')),
    verification_spec_json TEXT NOT NULL DEFAULT '{}',
    evidence_bundle_id TEXT,
    claimed_by_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
    lease_expires_at INTEGER,
    retry_count INTEGER NOT NULL DEFAULT 0,
    fence_token INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_dependencies (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    PRIMARY KEY (task_id, depends_on_task_id)
);

-- Architectural Decisions & Verification Evidence
CREATE TABLE IF NOT EXISTS decisions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    decided_by_id TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    alternatives_considered_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK (status IN ('proposed', 'authoritative', 'superseded', 'rejected')),
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('test_output', 'build_log', 'artifact_hash', 'human_signoff', 'analysis_summary')),
    content_uri TEXT NOT NULL,
    verified BOOLEAN NOT NULL DEFAULT 0,
    verified_by TEXT,
    verification_payload_json TEXT,
    created_at INTEGER NOT NULL
);

-- Memory Fabric with Optimistic Concurrency Control (OCC)
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'workspace', 'project', 'team', 'channel', 'agent_private', 'task')),
    scope_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('semantic', 'episodic', 'procedural', 'decision', 'preference', 'working_state')),
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    evidence_ref TEXT,
    valid_from INTEGER,
    valid_to INTEGER,
    invalidated_at INTEGER,
    embedding BLOB,
    importance REAL DEFAULT 0.5,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(scope, scope_id, key)
);

CREATE TABLE IF NOT EXISTS memory_versions (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    value_json TEXT NOT NULL,
    updated_by_run_id TEXT,
    created_at INTEGER NOT NULL
);

-- Skills, Versions & Experience Records (Evidence-Driven Continuous Improvement)
CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    description TEXT NOT NULL,
    instructions TEXT NOT NULL,
    required_tools_json TEXT NOT NULL DEFAULT '[]',
    trigger_patterns_json TEXT NOT NULL DEFAULT '[]',
    is_built_in BOOLEAN NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('candidate', 'active', 'deprecated', 'disabled')),
    evidence_count INTEGER NOT NULL DEFAULT 0,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    parameters_json TEXT DEFAULT '{}',
    handler_code TEXT,
    skill_type TEXT DEFAULT 'prompt_instruction',
    enabled BOOLEAN DEFAULT 1,
    last_validated_at INTEGER,
    validator_ref TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_versions (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    version TEXT NOT NULL,
    description TEXT NOT NULL,
    instructions TEXT NOT NULL,
    trigger_patterns_json TEXT NOT NULL DEFAULT '[]',
    promoted_by TEXT NOT NULL,
    change_summary TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_experiences (
    id TEXT PRIMARY KEY,
    skill_id TEXT REFERENCES skills(id) ON DELETE SET NULL,
    run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    tool_name TEXT,
    objective TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
    failure_reason TEXT,
    repair_strategy TEXT,
    lessons_learned TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);

-- Models & Providers Library
CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider_type TEXT NOT NULL CHECK (provider_type IN ('ollama', 'openai', 'anthropic', 'gemini', 'deepseek', 'groq', 'xai', 'azure', 'nvidia', 'openrouter', 'together', 'deepinfra', 'fireworks', 'perplexity', 'cerebras', 'lmstudio', 'vllm', 'openai_compatible', 'custom')),
    base_url TEXT,
    api_key_ref TEXT,
    is_active BOOLEAN NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    context_window INTEGER NOT NULL,
    max_output_tokens INTEGER NOT NULL,
    supports_tools BOOLEAN NOT NULL DEFAULT 1,
    supports_vision BOOLEAN NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

-- Policy, Approvals & Auditing
CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agent_identities(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL,
    action_payload_json TEXT NOT NULL,
    risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'failed')),
    commit_sha TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
);

CREATE TABLE IF NOT EXISTS event_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    run_id TEXT,
    payload_json TEXT NOT NULL,
    record_hash TEXT,
    prev_hash TEXT,
    created_at INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_event_journal_prevent_update
BEFORE UPDATE ON event_journal
BEGIN
    SELECT RAISE(ABORT, 'event_journal is append-only and cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_event_journal_prevent_delete
BEFORE DELETE ON event_journal
BEGIN
    SELECT RAISE(ABORT, 'event_journal is append-only and cannot be deleted');
END;

CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    snapshot_json TEXT NOT NULL,
    worktree_commit_sha TEXT,
    created_at INTEGER NOT NULL
);

-- In-App Scheduler & Timed Autonomy (One-shot timers and recurring cron)
CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    target_agent_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
    requested_target_agent_id TEXT,
    type TEXT NOT NULL CHECK (type IN ('one_shot', 'cron')),
    name TEXT,
    prompt TEXT NOT NULL,
    duration_seconds INTEGER,
    cron_expression TEXT,
    timer_condition TEXT DEFAULT 'never',
    exact_timing BOOLEAN NOT NULL DEFAULT 0,
    jitter_seconds INTEGER DEFAULT 0,
    max_iterations INTEGER,
    current_iterations INTEGER DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'cancelled', 'expired', 'failed', 'paused')),
    next_run_at INTEGER NOT NULL,
    last_run_at INTEGER,
    last_error TEXT,
    dispatch_claim_id TEXT,
    dispatch_owner_pid INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Tool Execution Auditing & Action Records
CREATE TABLE IF NOT EXISTS action_records (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    agent_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    params_json TEXT NOT NULL,
    output_snippet TEXT,
    status TEXT NOT NULL CHECK (status IN ('success', 'failure', 'requires_approval', 'aborted')),
    duration_ms INTEGER NOT NULL,
    step_key TEXT,
    idempotency_result_json TEXT,
    created_at INTEGER NOT NULL
);

-- Optimistic Concurrency Control (OCC) File Revision Tracking
CREATE TABLE IF NOT EXISTS file_revisions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    mtime INTEGER NOT NULL,
    last_modified_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(project_id, file_path)
);

-- High-performance indexes for fast lookups & constraint enforcement
CREATE INDEX IF NOT EXISTS idx_runs_heartbeat ON agent_runs(heartbeat_at) WHERE state = 'running';
CREATE INDEX IF NOT EXISTS idx_agent_runs_channel ON agent_runs(channel_id);
CREATE INDEX IF NOT EXISTS idx_action_records_run ON action_records(run_id);
CREATE INDEX IF NOT EXISTS idx_action_records_agent ON action_records(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_action_records_tool ON action_records(tool_name);
CREATE INDEX IF NOT EXISTS idx_file_revisions_project_path ON file_revisions(project_id, file_path);
CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages(channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_goal_status ON tasks(goal_id, status);
CREATE INDEX IF NOT EXISTS idx_memories_scope_key ON memories(scope, scope_id, key);
CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approvals(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_events_type_time ON event_journal(event_type, created_at);
CREATE INDEX IF NOT EXISTS idx_decisions_project ON decisions(project_id, status);
CREATE INDEX IF NOT EXISTS idx_schedules_next_run ON schedules(next_run_at, status) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_project_name ON agent_identities(project_id, display_name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_time ON agent_runs(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_channels_project ON channels(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_agent ON tasks(assigned_agent_id);
CREATE INDEX IF NOT EXISTS idx_task_deps_reverse ON task_dependencies(depends_on_task_id);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id, created_at);
CREATE INDEX IF NOT EXISTS idx_schedules_project ON schedules(project_id, status);
CREATE INDEX IF NOT EXISTS idx_skills_status ON skills(status);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill ON skill_versions(skill_id, created_at);
CREATE INDEX IF NOT EXISTS idx_skill_exp_tool ON skill_experiences(tool_name);

-- Formal Agent Evaluation Benchmarking System
CREATE TABLE IF NOT EXISTS agent_evaluations (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agent_identities(id) ON DELETE CASCADE,
    test_suite_name TEXT NOT NULL,
    score INTEGER NOT NULL,
    passed BOOLEAN NOT NULL DEFAULT 0,
    rubric_metrics_json TEXT NOT NULL DEFAULT '{}',
    test_cases_run INTEGER NOT NULL DEFAULT 0,
    test_cases_passed INTEGER NOT NULL DEFAULT 0,
    test_cases_json TEXT NOT NULL DEFAULT '[]',
    execution_logs TEXT,
    evaluator_notes TEXT,
    created_at INTEGER NOT NULL
);

-- Managed Credentials Vault (BYOK)
CREATE TABLE IF NOT EXISTS managed_credentials (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    key_alias TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    masked_key TEXT,
    key_fingerprint TEXT,
    base_url TEXT,
    scoped_grants_json TEXT NOT NULL DEFAULT '[]',
    max_spend_tokens INTEGER,
    current_spend_tokens INTEGER NOT NULL DEFAULT 0,
    usage_month_start INTEGER,
    is_active BOOLEAN NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_claimed_run ON tasks(claimed_by_run_id);
CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(lease_expires_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_agent_evals_agent ON agent_evaluations(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_managed_creds_provider ON managed_credentials(provider, key_alias);
CREATE INDEX IF NOT EXISTS idx_managed_creds_fingerprint ON managed_credentials(key_fingerprint);
CREATE INDEX IF NOT EXISTS idx_channel_members_agent ON channel_members(agent_id, channel_id);
CREATE INDEX IF NOT EXISTS idx_agent_runs_parent ON agent_runs(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_checkpoints_run_id ON checkpoints(run_id);
CREATE INDEX IF NOT EXISTS idx_goals_project ON goals(project_id);
CREATE INDEX IF NOT EXISTS idx_agent_identities_workspace ON agent_identities(workspace_id);
CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs(project_id);
CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_message_id);
CREATE INDEX IF NOT EXISTS idx_evidence_task ON evidence(task_id);
CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence(run_id);

-- Dynamic Custom Tools Registry
CREATE TABLE IF NOT EXISTS custom_tools (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL,
    parameters_schema TEXT NOT NULL,
    handler_code TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('candidate', 'active', 'denied', 'archived')),
    approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
    created_by_agent_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
    usage_count INTEGER NOT NULL DEFAULT 0,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(project_id, name COLLATE NOCASE)
);
CREATE INDEX IF NOT EXISTS idx_custom_tools_project ON custom_tools(project_id, status);
CREATE INDEX IF NOT EXISTS idx_custom_tools_name ON custom_tools(name COLLATE NOCASE);

-- Google Research Harness² Persistent Cross-Task Improvement Library
CREATE TABLE IF NOT EXISTS harness_improvements (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    domain TEXT NOT NULL,
    component_type TEXT NOT NULL CHECK (component_type IN ('tool', 'prompt_guidance', 'subagent_role', 'skill_recipe')),
    problem_signature TEXT NOT NULL,
    verified_adaptation TEXT NOT NULL,
    evidence_metrics_json TEXT NOT NULL DEFAULT '{}',
    success_runs INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_harness_improvements_domain ON harness_improvements(domain, component_type);
CREATE INDEX IF NOT EXISTS idx_harness_improvements_sig ON harness_improvements(problem_signature);
-- High-Performance Composite Indexes
CREATE INDEX IF NOT EXISTS idx_agent_runs_state_created ON agent_runs(state, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_task_created ON agent_runs(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_state_quota ON agent_runs(state, quota_resets_at);
CREATE INDEX IF NOT EXISTS idx_tasks_status_lease ON tasks(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_tasks_goal_created ON tasks(goal_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_projects_workspace_created ON projects(workspace_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_chan_sender_time ON messages(channel_id, sender_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_run_time ON event_journal(run_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_events_entity_schedule ON event_journal(entity_type, entity_id, event_type, id ASC);
CREATE INDEX IF NOT EXISTS idx_memory_versions_mem_ver ON memory_versions(memory_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_project_created ON decisions(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_goals_proj_updated ON goals(project_id, updated_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_identities_def ON agent_identities(definition_id);
CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id);
CREATE INDEX IF NOT EXISTS idx_approvals_agent ON approvals(agent_id, status);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
CREATE INDEX IF NOT EXISTS idx_goals_channel ON goals(origin_channel_id);
CREATE INDEX IF NOT EXISTS idx_channels_project_name ON channels(project_id, name);
CREATE INDEX IF NOT EXISTS idx_decisions_decided_by ON decisions(decided_by_id);
CREATE INDEX IF NOT EXISTS idx_agent_identities_parent ON agent_identities(parent_agent_id);
CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_skill_experiences_outcome ON skill_experiences(outcome, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_checkpoints_run_id_created ON checkpoints(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_run_id ON approvals(run_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_records_step_key ON action_records(run_id, step_key) WHERE step_key IS NOT NULL;

-- Durable Wakeup Outbox (Wave 1 Schema v2)
CREATE TABLE IF NOT EXISTS wakeup_outbox (
    id TEXT PRIMARY KEY,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'dispatched', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wakeup_outbox_pending ON wakeup_outbox(status, next_retry_at) WHERE status = 'pending';

-- Structured Exception Queue (Wave 1 Schema v2)
CREATE TABLE IF NOT EXISTS exception_queue (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    category TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    title TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_exception_queue_status ON exception_queue(project_id, status, created_at DESC);

-- Verified Artifacts Registry (Wave 1 Schema v2)
CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    uri TEXT NOT NULL,
    sha256 TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_project ON artifacts(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);

-- FTS5 Full-Text Search Indexes for Hybrid Memory & Channel Search
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    memory_id UNINDEXED,
    scope UNINDEXED,
    scope_id UNINDEXED,
    key,
    content
);

CREATE TRIGGER IF NOT EXISTS trg_memories_fts_insert AFTER INSERT ON memories WHEN NEW.invalidated_at IS NULL BEGIN
    INSERT INTO memories_fts (memory_id, scope, scope_id, key, content)
    VALUES (NEW.id, NEW.scope, NEW.scope_id, NEW.key, NEW.value_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_fts_update AFTER UPDATE OF scope, scope_id, key, value_json, invalidated_at ON memories BEGIN
    DELETE FROM memories_fts WHERE memory_id = OLD.id;
    INSERT INTO memories_fts (memory_id, scope, scope_id, key, content)
    SELECT NEW.id, NEW.scope, NEW.scope_id, NEW.key, NEW.value_json WHERE NEW.invalidated_at IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_fts_delete AFTER DELETE ON memories BEGIN
    DELETE FROM memories_fts WHERE memory_id = OLD.id;
END;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED,
    channel_id UNINDEXED,
    sender_id UNINDEXED,
    content
);

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (message_id, channel_id, sender_id, content)
    VALUES (NEW.id, NEW.channel_id, NEW.sender_id, NEW.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_update AFTER UPDATE OF channel_id, sender_id, content ON messages BEGIN
    DELETE FROM messages_fts WHERE message_id = OLD.id;
    INSERT INTO messages_fts (message_id, channel_id, sender_id, content)
    VALUES (NEW.id, NEW.channel_id, NEW.sender_id, NEW.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE message_id = OLD.id;
END;
`;
