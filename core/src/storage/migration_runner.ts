import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KinDatabase } from './db.js';
import { EMBEDDED_SCHEMA_SQL } from './schema_sql.js';
import { SecretVault } from '../security/secret_vault.js';

export interface MigrationReport {
  success: boolean;
  tablesVerified: string[];
  integrityCheck: string;
  appliedAt: number;
}

const REQUIRED_TABLES = [
  'workspaces',
  'projects',
  'agent_definitions',
  'agent_identities',
  'agent_runs',
  'channels',
  'channel_members',
  'messages',
  'queued_messages',
  'goals',
  'tasks',
  'task_dependencies',
  'decisions',
  'evidence',
  'memories',
  'memory_versions',
  'skills',
  'skill_versions',
  'skill_experiences',
  'providers',
  'models',
  'approvals',
  'event_journal',
  'checkpoints',
  'schedules',
  'action_records',
  'file_revisions',
  'agent_evaluations',
  'managed_credentials',
  'custom_tools',
  'harness_improvements',
  'wakeup_outbox',
  'exception_queue',
  'artifacts',
];

export class MigrationRunner {
  private db: KinDatabase;
  private forceEmbedded: boolean = false;

  constructor(db: KinDatabase, options?: { forceEmbedded?: boolean }) {
    this.db = db;
    this.forceEmbedded = Boolean(options?.forceEmbedded);
  }

  public runMigrations(): MigrationReport {
    // Determine path to schema.sql safely across ESM, CJS, and bundled environments
    let currentDir = process.cwd();
    try {
      const moduleUrl = import.meta.url;
      if (moduleUrl) {
        currentDir = path.dirname(fileURLToPath(moduleUrl));
      } else if (typeof __dirname !== 'undefined') {
        currentDir = __dirname;
      }
    } catch (dirErr) {

      console.debug("[migration_runner] Could not resolve current directory:", dirErr);

    }

    // Load only trusted application-local schema files (never untrusted CWD/schema.sql)
    const candidatePaths = [
      path.join(currentDir, 'schema.sql'),
      path.join(currentDir, 'storage', 'schema.sql'),
      path.resolve(currentDir, '../../src/storage/schema.sql'),
      path.resolve(currentDir, '../src/storage/schema.sql'),
      path.resolve(currentDir, '../../storage/schema.sql'),
    ];

    let schemaSql = '';
    if (!this.forceEmbedded) {
      for (const p of candidatePaths) {
        if (fs.existsSync(p)) {
          try {
            const content = fs.readFileSync(p, 'utf-8');
            if (content.trim().length > 0) {
              schemaSql = content;
              break;
            }
          } catch (readErr) {

            console.debug("[migration_runner] Failed reading candidate schema path:", p, readErr);

          }
        }
      }
    }

    // Defensive guard against stale disk schema copies:
    // If EMBEDDED_SCHEMA_SQL has newer features (e.g. provider types or credential accounting)
    // that are missing from schemaSql on disk, always prefer authoritative EMBEDDED_SCHEMA_SQL.
    if (EMBEDDED_SCHEMA_SQL && EMBEDDED_SCHEMA_SQL.trim().length > 0) {
      if (!schemaSql || ['xai', 'usage_month_start', 'external_content_requires_approval'].some(feature =>
        !schemaSql.includes(feature) && EMBEDDED_SCHEMA_SQL.includes(feature))) {
        schemaSql = EMBEDDED_SCHEMA_SQL;
      }
    }

    // Execute schema in a synchronous transaction with foreign keys disabled during alterations
    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.db.transactionSync(() => {
      // Pre-migration: If agent_identities already exists from an earlier version lacking project_id,
      // add the column before executing schemaSql which builds indexes on project_id.
      const existingTables = this.db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table';"
      ).map((t) => t.name);

      if (existingTables.includes('agent_identities')) {
        const agentCols = this.db.query<{ name: string }>("PRAGMA table_info(agent_identities);").map((c) => c.name);
        if (!agentCols.includes('project_id')) {
          if (existingTables.includes('projects')) {
            const defaultProj = this.db.queryOne<{ id: string }>("SELECT id FROM projects WHERE id = 'proj-kin';");
            if (!defaultProj) {
              const ws = existingTables.includes('workspaces')
                ? this.db.queryOne<{ id: string }>("SELECT id FROM workspaces LIMIT 1;")
                : null;
              const wsId = ws?.id || 'ws-default';
              if (existingTables.includes('workspaces') && !ws) {
                this.db.execute(
                  'INSERT OR IGNORE INTO workspaces (id, name, root_path, default_autonomy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?);',
                  wsId,
                  'Default Workspace',
                  '.',
                  'AUTO',
                  Date.now(),
                  Date.now()
                );
              }
              this.db.execute(
                'INSERT OR IGNORE INTO projects (id, workspace_id, name, repo_path, settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?);',
                'proj-kin',
                wsId,
                'Default Project',
                '.',
                '{}',
                Date.now(),
                Date.now()
              );
            }
          }
          this.db.exec('ALTER TABLE agent_identities ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE CASCADE;');
          this.db.exec("UPDATE agent_identities SET project_id = 'proj-kin' WHERE project_id IS NULL;");
        }
        if (!agentCols.includes('parent_agent_id')) {
          this.db.exec('ALTER TABLE agent_identities ADD COLUMN parent_agent_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL;');
        }

        const agentIdentitiesSql = this.db.queryOne<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_identities';"
        )?.sql || '';
        if (!/parent_agent_id\s+TEXT\s+REFERENCES\s+agent_identities\s*\(\s*id\s*\)\s+ON\s+DELETE\s+SET\s+NULL/i.test(agentIdentitiesSql)) {
          const updatedAgentCols = this.db.query<{ name: string }>("PRAGMA table_info(agent_identities);").map((c) => c.name);
          const hasProjectId = updatedAgentCols.includes('project_id');
          const hasParentAgentId = updatedAgentCols.includes('parent_agent_id');
          const hasAvatarUrl = updatedAgentCols.includes('avatar_url');
          const hasFallbackModelId = updatedAgentCols.includes('fallback_model_id');
          const hasIsOrchestrator = updatedAgentCols.includes('is_orchestrator');
          const hasIsEphemeral = updatedAgentCols.includes('is_ephemeral');

          if (hasParentAgentId) {
            this.db.exec(
              'UPDATE agent_identities SET parent_agent_id = NULL WHERE parent_agent_id IS NOT NULL AND parent_agent_id NOT IN (SELECT id FROM agent_identities);'
            );
          }

          this.db.exec(`
            CREATE TABLE agent_identities_dg_tmp (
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
            INSERT INTO agent_identities_dg_tmp (
              id, workspace_id, project_id, definition_id, parent_agent_id,
              display_name, avatar_url, active_model_id, fallback_model_id,
              is_orchestrator, is_ephemeral, created_at, updated_at
            )
            SELECT
              id,
              workspace_id,
              ${hasProjectId ? 'project_id' : 'NULL'},
              definition_id,
              ${hasParentAgentId ? 'parent_agent_id' : 'NULL'},
              display_name,
              ${hasAvatarUrl ? 'avatar_url' : 'NULL'},
              active_model_id,
              ${hasFallbackModelId ? 'fallback_model_id' : 'NULL'},
              ${hasIsOrchestrator ? 'COALESCE(is_orchestrator, 0)' : '0'},
              ${hasIsEphemeral ? 'COALESCE(is_ephemeral, 0)' : '0'},
              created_at,
              updated_at
            FROM agent_identities;
            DROP TABLE agent_identities;
            ALTER TABLE agent_identities_dg_tmp RENAME TO agent_identities;
          `);
        }
      }

      // Pre-migration: skills table learning columns
      if (existingTables.includes('skills')) {
        const skillCols = this.db.query<{ name: string }>("PRAGMA table_info(skills);").map((c) => c.name);
        if (!skillCols.includes('evidence_count')) {
          this.db.exec('ALTER TABLE skills ADD COLUMN evidence_count INTEGER NOT NULL DEFAULT 0;');
        }
        if (!skillCols.includes('success_count')) {
          this.db.exec('ALTER TABLE skills ADD COLUMN success_count INTEGER NOT NULL DEFAULT 0;');
        }
        if (!skillCols.includes('failure_count')) {
          this.db.exec('ALTER TABLE skills ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;');
        }
        if (!skillCols.includes('last_validated_at')) {
          this.db.exec('ALTER TABLE skills ADD COLUMN last_validated_at INTEGER;');
        }
        if (!skillCols.includes('validator_ref')) {
          this.db.exec('ALTER TABLE skills ADD COLUMN validator_ref TEXT;');
        }
        if (!skillCols.includes('parameters_json')) {
          this.db.exec("ALTER TABLE skills ADD COLUMN parameters_json TEXT DEFAULT '{}';");
        }
        if (!skillCols.includes('handler_code')) {
          this.db.exec('ALTER TABLE skills ADD COLUMN handler_code TEXT;');
        }
        if (!skillCols.includes('skill_type')) {
          this.db.exec("ALTER TABLE skills ADD COLUMN skill_type TEXT DEFAULT 'prompt_instruction';");
        }
        if (!skillCols.includes('enabled')) {
          this.db.exec('ALTER TABLE skills ADD COLUMN enabled BOOLEAN DEFAULT 1;');
        }
      }

      // Pre-migration: skill_experiences learning columns
      if (existingTables.includes('skill_experiences')) {
        const expCols = this.db.query<{ name: string }>("PRAGMA table_info(skill_experiences);").map((c) => c.name);
        if (!expCols.includes('tool_name')) {
          this.db.exec('ALTER TABLE skill_experiences ADD COLUMN tool_name TEXT;');
        }
        if (!expCols.includes('lessons_learned')) {
          this.db.exec('ALTER TABLE skill_experiences ADD COLUMN lessons_learned TEXT;');
        }
        if (!expCols.includes('metadata_json')) {
          this.db.exec("ALTER TABLE skill_experiences ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';");
        }
      }

      // Pre-migration: goals table enriched fields
      if (existingTables.includes('goals')) {
        const goalCols = this.db.query<{ name: string }>("PRAGMA table_info(goals);").map((c) => c.name);
        if (!goalCols.includes('deadline')) {
          this.db.exec('ALTER TABLE goals ADD COLUMN deadline INTEGER;');
        }
        if (!goalCols.includes('check_in_policy')) {
          this.db.exec('ALTER TABLE goals ADD COLUMN check_in_policy TEXT;');
        }
        if (!goalCols.includes('progress_summary')) {
          this.db.exec('ALTER TABLE goals ADD COLUMN progress_summary TEXT;');
        }
        if (!goalCols.includes('blocked_state')) {
          this.db.exec('ALTER TABLE goals ADD COLUMN blocked_state TEXT;');
        }
        if (!goalCols.includes('proposed_replanning_json')) {
          this.db.exec('ALTER TABLE goals ADD COLUMN proposed_replanning_json TEXT;');
        }
        if (!goalCols.includes('origin_channel_id')) {
          this.db.exec('ALTER TABLE goals ADD COLUMN origin_channel_id TEXT;');
        }
      }

      // Pre-migration: agent_runs table channel_id, trigger_message_id, quota_paused state & columns
      if (existingTables.includes('agent_runs')) {
        const runCols = this.db.query<{ name: string }>("PRAGMA table_info(agent_runs);").map((c) => c.name);
        if (!runCols.includes('external_content_requires_approval')) {
          this.db.exec(`
            ALTER TABLE agent_runs ADD COLUMN external_content_requires_approval INTEGER NOT NULL DEFAULT 0 CHECK (external_content_requires_approval IN (0, 1));
            UPDATE agent_runs SET external_content_requires_approval = 1
            WHERE state NOT IN ('completed', 'failed', 'cancelled');
          `);
        }
        const agentRunsSql = this.db.queryOne<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs';"
        )?.sql || '';

        if (!agentRunsSql.includes('cancelling') || !agentRunsSql.includes('interrupted') || !agentRunsSql.includes('quota_paused')) {
          const hasModelId = runCols.includes('model_id');
          const hasChannelId = runCols.includes('channel_id');
          const hasTriggerMsgId = runCols.includes('trigger_message_id');
          const hasQuotaResetsAt = runCols.includes('quota_resets_at');
          const hasInterruptedTurn = runCols.includes('interrupted_turn');
          const hasPriority = runCols.includes('priority');
          this.db.exec(`
            CREATE TABLE agent_runs_dg_tmp (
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
              external_content_requires_approval INTEGER NOT NULL DEFAULT 0 CHECK (external_content_requires_approval IN (0, 1)),
              created_at INTEGER NOT NULL,
              completed_at INTEGER
            );
            INSERT INTO agent_runs_dg_tmp (id, agent_id, project_id, parent_run_id, task_id, channel_id, trigger_message_id, state, worktree_path, heartbeat_at, allocated_tokens, used_tokens, quota_resets_at, interrupted_turn, model_id, priority, external_content_requires_approval, created_at, completed_at)
            SELECT id, agent_id, project_id, parent_run_id, task_id, ${hasChannelId ? 'channel_id' : 'NULL'}, ${hasTriggerMsgId ? 'trigger_message_id' : 'NULL'}, state, worktree_path, heartbeat_at, allocated_tokens, used_tokens, ${hasQuotaResetsAt ? 'quota_resets_at' : 'NULL'}, ${hasInterruptedTurn ? 'interrupted_turn' : '0'}, ${hasModelId ? 'model_id' : 'NULL'}, ${hasPriority ? 'COALESCE(priority, 50)' : '50'}, external_content_requires_approval, created_at, completed_at
            FROM agent_runs;
            DROP TABLE agent_runs;
            ALTER TABLE agent_runs_dg_tmp RENAME TO agent_runs;
          `);
        } else {
          if (!runCols.includes('channel_id')) {
            this.db.exec('ALTER TABLE agent_runs ADD COLUMN channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL;');
          }
          if (!runCols.includes('trigger_message_id')) {
            this.db.exec('ALTER TABLE agent_runs ADD COLUMN trigger_message_id TEXT;');
          }
          if (!runCols.includes('quota_resets_at')) {
            this.db.exec('ALTER TABLE agent_runs ADD COLUMN quota_resets_at INTEGER;');
          }
          if (!runCols.includes('interrupted_turn')) {
            this.db.exec('ALTER TABLE agent_runs ADD COLUMN interrupted_turn INTEGER DEFAULT 0;');
          }
          if (!runCols.includes('model_id')) {
            this.db.exec('ALTER TABLE agent_runs ADD COLUMN model_id TEXT;');
          }
          if (!runCols.includes('priority')) {
            this.db.exec('ALTER TABLE agent_runs ADD COLUMN priority INTEGER DEFAULT 50;');
          }
        }
      }

      // Pre-migration: messages table is_background and metadata_json columns
      if (existingTables.includes('messages')) {
        const msgCols = this.db.query<{ name: string }>("PRAGMA table_info(messages);").map((c) => c.name);
        if (!msgCols.includes('is_background')) {
          this.db.exec('ALTER TABLE messages ADD COLUMN is_background BOOLEAN NOT NULL DEFAULT 0;');
        }
        if (!msgCols.includes('metadata_json')) {
          this.db.exec("ALTER TABLE messages ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';");
        }
      }

      // Pre-migration: queued_messages table
      if (!existingTables.includes('queued_messages')) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS queued_messages (
            id TEXT PRIMARY KEY,
            channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
            sender_id TEXT NOT NULL,
            content TEXT NOT NULL,
            metadata_json TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_queued_messages_channel ON queued_messages(channel_id, created_at);
        `);
      }

      // Pre-migration: tasks table lease columns
      if (existingTables.includes('tasks')) {
        const taskCols = this.db.query<{ name: string }>("PRAGMA table_info(tasks);").map((c) => c.name);
        if (!taskCols.includes('claimed_by_run_id')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN claimed_by_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL;');
        }
        if (!taskCols.includes('lease_expires_at')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN lease_expires_at INTEGER;');
        }
        if (!taskCols.includes('retry_count')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;');
        }
      }

      // Pre-migration: schedules table status constraint and last_error column
      if (existingTables.includes('schedules')) {
        const schedCols = this.db.query<{ name: string }>("PRAGMA table_info(schedules);").map((c) => c.name);
        if (!schedCols.includes('last_error')) {
          this.db.exec('ALTER TABLE schedules ADD COLUMN last_error TEXT;');
        }
        const schedSql = this.db.queryOne<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedules';"
        )?.sql || '';
        if (!schedSql.includes("'failed'")) {
          this.db.exec(`
            CREATE TABLE schedules_dg_tmp (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
              target_agent_id TEXT REFERENCES agent_identities(id) ON DELETE SET NULL,
              type TEXT NOT NULL CHECK (type IN ('one_shot', 'cron')),
              prompt TEXT NOT NULL,
              duration_seconds INTEGER,
              cron_expression TEXT,
              timer_condition TEXT DEFAULT 'never',
              max_iterations INTEGER,
              current_iterations INTEGER DEFAULT 0,
              status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'cancelled', 'expired', 'failed', 'paused')),
              next_run_at INTEGER NOT NULL,
              last_run_at INTEGER,
              last_error TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO schedules_dg_tmp (id, project_id, channel_id, target_agent_id, type, prompt, duration_seconds, cron_expression, timer_condition, max_iterations, current_iterations, status, next_run_at, last_run_at, last_error, created_at, updated_at)
            SELECT id, project_id, channel_id, target_agent_id, type, prompt, duration_seconds, cron_expression, timer_condition, max_iterations, current_iterations, status, next_run_at, last_run_at, last_error, created_at, updated_at
            FROM schedules;
            DROP TABLE schedules;
            ALTER TABLE schedules_dg_tmp RENAME TO schedules;
          `);
        }
      }

      // Pre-migration: evidence table verification columns and analysis_summary check constraint
      if (existingTables.includes('evidence')) {
        const evidenceCols = this.db.query<{ name: string }>("PRAGMA table_info(evidence);").map((c) => c.name);
        if (!evidenceCols.includes('verified_by')) {
          this.db.exec('ALTER TABLE evidence ADD COLUMN verified_by TEXT;');
        }
        if (!evidenceCols.includes('verification_payload_json')) {
          this.db.exec('ALTER TABLE evidence ADD COLUMN verification_payload_json TEXT;');
        }
        const evidenceSql = this.db.queryOne<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'evidence';"
        )?.sql || '';
        if (!evidenceSql.includes("'analysis_summary'")) {
          const hasVerifiedBy = evidenceCols.includes('verified_by');
          const hasPayloadJson = evidenceCols.includes('verification_payload_json');
          this.db.exec(`
            CREATE TABLE evidence_dg_tmp (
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
            INSERT INTO evidence_dg_tmp (id, task_id, run_id, type, content_uri, verified, verified_by, verification_payload_json, created_at)
            SELECT id, task_id, run_id, type, content_uri, verified, ${hasVerifiedBy ? 'verified_by' : 'NULL'}, ${hasPayloadJson ? 'verification_payload_json' : 'NULL'}, created_at
            FROM evidence;
            DROP TABLE evidence;
            ALTER TABLE evidence_dg_tmp RENAME TO evidence;
          `);
        }
      }

      // Pre-migration: approvals table status constraint including 'failed'
      if (existingTables.includes('approvals')) {
        const approvalsSql = this.db.queryOne<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approvals';"
        )?.sql || '';
        if (!approvalsSql.includes("'failed'")) {
          this.db.exec(`
            CREATE TABLE approvals_dg_tmp (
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
            INSERT INTO approvals_dg_tmp SELECT * FROM approvals;
            DROP TABLE approvals;
            ALTER TABLE approvals_dg_tmp RENAME TO approvals;
          `);
        }
      }

      // Pre-migration: agent_evaluations table real test suite columns
      if (existingTables.includes('agent_evaluations')) {
        const evalCols = this.db.query<{ name: string }>("PRAGMA table_info(agent_evaluations);").map((c) => c.name);
        if (!evalCols.includes('test_cases_run')) {
          this.db.exec('ALTER TABLE agent_evaluations ADD COLUMN test_cases_run INTEGER NOT NULL DEFAULT 0;');
        }
        if (!evalCols.includes('test_cases_passed')) {
          this.db.exec('ALTER TABLE agent_evaluations ADD COLUMN test_cases_passed INTEGER NOT NULL DEFAULT 0;');
        }
        if (!evalCols.includes('test_cases_json')) {
          this.db.exec("ALTER TABLE agent_evaluations ADD COLUMN test_cases_json TEXT NOT NULL DEFAULT '[]';");
        }
        if (!evalCols.includes('execution_logs')) {
          this.db.exec('ALTER TABLE agent_evaluations ADD COLUMN execution_logs TEXT;');
        }
      }

      // Pre-migration: event_journal hash chain columns
      if (existingTables.includes('event_journal')) {
        const journalCols = this.db.query<{ name: string }>("PRAGMA table_info(event_journal);").map((c) => c.name);
        if (!journalCols.includes('record_hash')) {
          this.db.exec('ALTER TABLE event_journal ADD COLUMN record_hash TEXT;');
        }
        if (!journalCols.includes('prev_hash')) {
          this.db.exec('ALTER TABLE event_journal ADD COLUMN prev_hash TEXT;');
        }
      }

      // Pre-migration: managed_credentials metadata and accounting period
      if (existingTables.includes('managed_credentials')) {
        const credCols = this.db.query<{ name: string }>("PRAGMA table_info(managed_credentials);").map((c) => c.name);
        if (!credCols.includes('masked_key')) {
          this.db.exec('ALTER TABLE managed_credentials ADD COLUMN masked_key TEXT;');
        }
        if (!credCols.includes('base_url')) {
          this.db.exec('ALTER TABLE managed_credentials ADD COLUMN base_url TEXT;');
        }
        if (!credCols.includes('key_fingerprint')) {
          this.db.exec('ALTER TABLE managed_credentials ADD COLUMN key_fingerprint TEXT;');
        }
        if (!credCols.includes('usage_month_start')) {
          this.db.exec('ALTER TABLE managed_credentials ADD COLUMN usage_month_start INTEGER;');
          // Existing usage has no reliable month. Retain it through the current UTC month.
          this.db.exec("UPDATE managed_credentials SET usage_month_start = unixepoch('now', 'start of month') * 1000;");
        }
      }

      // Pre-migration: channels table channel_type column
      if (existingTables.includes('channels')) {
        const channelCols = this.db.query<{ name: string }>("PRAGMA table_info(channels);").map((c) => c.name);
        if (!channelCols.includes('channel_type')) {
          this.db.exec("ALTER TABLE channels ADD COLUMN channel_type TEXT DEFAULT 'channel' CHECK (channel_type IN ('channel', 'direct_message', 'meeting'));");
        }
      }

      // Pre-migration: providers table provider_type CHECK constraint widening and column guarantees
      if (existingTables.includes('providers')) {
        const provCols = this.db.query<{ name: string }>("PRAGMA table_info(providers);").map((c) => c.name);
        if (!provCols.includes('base_url')) {
          this.db.exec('ALTER TABLE providers ADD COLUMN base_url TEXT;');
        }
        if (!provCols.includes('api_key_ref')) {
          this.db.exec('ALTER TABLE providers ADD COLUMN api_key_ref TEXT;');
        }
        if (!provCols.includes('is_active')) {
          this.db.exec('ALTER TABLE providers ADD COLUMN is_active BOOLEAN NOT NULL DEFAULT 1;');
        }

        const providersSql = this.db.queryOne<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'providers';"
        )?.sql || '';

        if (!providersSql.includes('xai') || !providersSql.includes('azure') || !providersSql.includes('nvidia')) {
          this.db.exec(`
            CREATE TABLE providers_dg_tmp (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              provider_type TEXT NOT NULL CHECK (provider_type IN ('ollama', 'openai', 'anthropic', 'gemini', 'deepseek', 'groq', 'xai', 'azure', 'nvidia', 'openrouter', 'together', 'deepinfra', 'fireworks', 'perplexity', 'cerebras', 'lmstudio', 'vllm', 'openai_compatible', 'custom')),
              base_url TEXT,
              api_key_ref TEXT,
              is_active BOOLEAN NOT NULL DEFAULT 1,
              created_at INTEGER NOT NULL
            );
            INSERT INTO providers_dg_tmp (id, name, provider_type, base_url, api_key_ref, is_active, created_at)
            SELECT id, name, provider_type, base_url, api_key_ref, is_active, created_at FROM providers;
            DROP TABLE providers;
            ALTER TABLE providers_dg_tmp RENAME TO providers;
          `);
        }
      }

      // Pre-schema v1 -> v2 column upgrades on existing tables so new indexes/triggers succeed
      const ensureColumns = (table: string, cols: Array<[string, string]>) => {
        const existing = this.db.query<{ name: string }>(`PRAGMA table_info(${table});`).map((c) => c.name);
        if (existing.length === 0) return;
        for (const [col, def] of cols) {
          if (!existing.includes(col)) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
          }
        }
      };
      ensureColumns('memories', [
        ['valid_from', 'INTEGER'],
        ['valid_to', 'INTEGER'],
        ['invalidated_at', 'INTEGER'],
        ['embedding', 'BLOB'],
        ['importance', 'REAL DEFAULT 0.5'],
      ]);
      ensureColumns('action_records', [
        ['step_key', 'TEXT'],
        ['idempotency_result_json', 'TEXT'],
      ]);
      ensureColumns('tasks', [['fence_token', 'INTEGER NOT NULL DEFAULT 0']]);
      ensureColumns('agent_runs', [
        ['session_turns', 'INTEGER NOT NULL DEFAULT 0'],
        ['cumulative_turn', 'INTEGER NOT NULL DEFAULT 0'],
        ['last_session_summary', 'TEXT'],
      ]);
      ensureColumns('schedules', [
        ['name', 'TEXT'],
        ['exact_timing', 'BOOLEAN NOT NULL DEFAULT 0'],
        ['jitter_seconds', 'INTEGER DEFAULT 0'],
        ['dispatch_claim_id', 'TEXT'],
        ['dispatch_owner_pid', 'INTEGER'],
        ['requested_target_agent_id', 'TEXT'],
      ]);
      if (existingTables.includes('schedules')) {
        this.db.exec('UPDATE schedules SET requested_target_agent_id = target_agent_id WHERE requested_target_agent_id IS NULL AND target_agent_id IS NOT NULL;');
      }

      // Ensure updated FTS5 triggers on v1 -> v2 upgrades and idempotent missing-row backfill
      this.db.exec(`
        DROP TRIGGER IF EXISTS trg_memories_fts_insert;
        DROP TRIGGER IF EXISTS trg_memories_fts_update;
        DROP TRIGGER IF EXISTS trg_messages_fts_update;
      `);
      this.db.exec(schemaSql);

      // Idempotent backfill of any missing active memories or messages in FTS5
      this.db.exec(`INSERT INTO memories_fts (memory_id, scope, scope_id, key, content)
        SELECT id, scope, scope_id, key, value_json FROM memories
        WHERE invalidated_at IS NULL AND id NOT IN (SELECT memory_id FROM memories_fts);`);
      this.db.exec(`INSERT INTO messages_fts (message_id, channel_id, sender_id, content)
        SELECT id, channel_id, sender_id, content FROM messages
        WHERE id NOT IN (SELECT message_id FROM messages_fts);`);
      this.db.exec('PRAGMA user_version = 2;');

      // Verify and ensure column and index presence post-schema
      const postCols = this.db.query<{ name: string }>("PRAGMA table_info(agent_identities);").map((c) => c.name);
      if (!postCols.includes('project_id')) {
        this.db.exec('ALTER TABLE agent_identities ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE CASCADE;');
      }
      this.db.exec("UPDATE agent_identities SET project_id = 'proj-kin' WHERE project_id IS NULL;");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_project_name ON agent_identities (project_id, display_name COLLATE NOCASE);");

      const postChannelCols = this.db.query<{ name: string }>("PRAGMA table_info(channels);").map((c) => c.name);
      if (!postChannelCols.includes('channel_type')) {
        this.db.exec("ALTER TABLE channels ADD COLUMN channel_type TEXT DEFAULT 'channel' CHECK (channel_type IN ('channel', 'direct_message', 'meeting'));");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_channel_members_agent ON channel_members(agent_id, channel_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_parent ON agent_runs(parent_run_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_checkpoints_run_id ON checkpoints(run_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_goals_project ON goals(project_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_identities_workspace ON agent_identities(workspace_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs(project_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_message_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_evidence_task ON evidence(task_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence(run_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_managed_creds_fingerprint ON managed_credentials(key_fingerprint);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_state_created ON agent_runs(state, created_at ASC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_task_created ON agent_runs(task_id, created_at DESC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_state_quota ON agent_runs(state, quota_resets_at);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_status_lease ON tasks(status, lease_expires_at);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_goal_created ON tasks(goal_id, created_at ASC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_projects_workspace_created ON projects(workspace_id, created_at ASC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_messages_chan_sender_time ON messages(channel_id, sender_id, created_at);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_run_time ON event_journal(run_id, created_at ASC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_events_entity_schedule ON event_journal(entity_type, entity_id, event_type, id ASC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_memory_versions_mem_ver ON memory_versions(memory_id, version DESC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_decisions_project_created ON decisions(project_id, created_at DESC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_goals_proj_updated ON goals(project_id, updated_at DESC, created_at DESC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_identities_def ON agent_identities(definition_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_approvals_agent ON approvals(agent_id, status);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_goals_channel ON goals(origin_channel_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_channels_project_name ON channels(project_id, name);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_decisions_decided_by ON decisions(decided_by_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_agent_identities_parent ON agent_identities(parent_agent_id);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(name);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_skill_experiences_outcome ON skill_experiences(outcome);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_checkpoints_run_id_created ON checkpoints(run_id, created_at DESC);");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_approvals_run_id ON approvals(run_id);");

      // Custom Tools & Harness Improvements table creation for existing databases
      this.db.exec(`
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
      `);

      // Backfill key_fingerprint for existing credentials that lack it
      try {
        const unhashedRows = this.db.query<{ id: string; secret_hash: string }>(
          "SELECT id, secret_hash FROM managed_credentials WHERE key_fingerprint IS NULL OR key_fingerprint = '';"
        );
        for (const row of unhashedRows) {
          if (row.secret_hash) {
            try {
              const decrypted = SecretVault.getInstance().decrypt(row.secret_hash);
              if (decrypted) {
                const fp = crypto.createHash('sha256').update(decrypted.trim()).digest('hex');
                this.db.execute('UPDATE managed_credentials SET key_fingerprint = ? WHERE id = ?;', fp, row.id);
              }
            } catch (decErr) {

              console.debug("[migration_runner] Decryption failed for key_fingerprint backfill:", decErr);

            }
          }
        }
      } catch (backfillErr) {

        console.debug("[migration_runner] Key fingerprint backfill query failed:", backfillErr);

      }
    });
  } finally {
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  const violations = this.db.query('PRAGMA foreign_key_check;');
  if (violations.length > 0) {
    throw new Error(`Foreign key integrity check failed after migration: ${JSON.stringify(violations)}`);
  }

    // Run integrity check
    const integrityResult = this.db.queryOne<{ integrity_check: string }>('PRAGMA integrity_check(10);');
    const integrityStatus = integrityResult?.integrity_check ?? 'unknown';

    if (integrityStatus !== 'ok') {
      throw new Error(`SQLite integrity check failed with status: ${integrityStatus}`);
    }

    // Verify all 34 base tables exist (excluding SQLite internal & FTS5 shadow tables)
    const existingTables = this.db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%';"
    ).map((row) => row.name);

    for (const requiredTable of REQUIRED_TABLES) {
      if (!existingTables.includes(requiredTable)) {
        throw new Error(`Schema migration incomplete. Missing expected table: ${requiredTable}`);
      }
    }

    return {
      success: true,
      tablesVerified: existingTables,
      integrityCheck: integrityStatus,
      appliedAt: Date.now(),
    };
  }
}
