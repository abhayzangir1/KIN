// ============================================================================
// KIN TOOL GATEWAY
// Central tool execution gateway with capability checks, risk classification,
// worktree jail confinement, desktop/GUI control, browser automation,
// and zero-trust financial/destructive safety gates.
// ============================================================================

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { exec } from 'node:child_process';
import * as dns from 'node:dns';
import { v4 as uuidv4 } from 'uuid';
import { AutonomyMode, RiskLevel, AgentIdentity } from '../domain/types.js';
import { MemoryRepository } from '../domain/memory_repository.js';
import { AgentRepository } from '../domain/agent_repository.js';
import { DesktopController } from '../computer/desktop_controller.js';
import { BrowserController, WebStepAction } from '../browser/browser_controller.js';
import { FinancialSafetyShield } from '../policy/financial_safety.js';
import { PolicyEngine } from '../policy/policy_engine.js';
import { SchedulerService } from '../automation/scheduler.js';
import { ToolDefinitionSchema } from '../context/context_compiler.js';
import { KinDatabase } from '../storage/db.js';
import { isSensitivePattern as sharedIsSensitivePattern } from '../security/path_jail.js';
import { ComputerSupervisor } from '../computer/computer_supervisor.js';
import { SkillEngine } from '../skills/skill_engine.js';
import { ToolEngine } from './tool_engine.js';
import { LspManager } from './lsp_manager.js';
import { McpClientManager } from './mcp_client.js';
import { Sentinel } from '../security/sentinel.js';
import { HookRegistry } from '../policy/hook_registry.js';
import { SecretBroker } from '../security/secret_broker.js';
import { ExecutionNodeRouter, ExecutionNodeInfo } from './execution_node.js';
import { OutputSpiller } from '../context/output_spiller.js';
import { DynamicHiringService, HiringProposal } from '../kernel/dynamic_hiring.js';
import { parseUnifiedDiff } from '../domain/diff_parser.js';
import { assertEgressAllowed, type EgressConsentSettings } from '../security/egress_policy.js';
import {
  decodeIpv6Mapped as sharedDecodeIpv6Mapped,
  isMetadataServiceHost as sharedIsMetadataServiceHost,
  isPrivateOrLoopbackHost as sharedIsPrivateOrLoopbackHost,
  normalizeHostname as sharedNormalizeHostname,
} from '../security/ssrf_guard.js';
import { getDataDirectory } from '../storage/data_directory.js';

export { DynamicHiringService, HiringProposal };

export class StaleWriteConflictError extends Error {
  public code = 'STALE_WRITE_CONFLICT';
  public filePath: string;
  public expectedHash?: string;
  public currentHash: string;

  constructor(filePath: string, currentHash: string, expectedHash?: string) {
    super(
      `STALE_WRITE_CONFLICT: File '${filePath}' was modified externally or by another agent. Expected hash ${expectedHash || 'none'}, but found ${currentHash}. Conflict must be reviewed and resolved in Workbench.`
    );
    this.name = 'StaleWriteConflictError';
    this.filePath = filePath;
    this.currentHash = currentHash;
    this.expectedHash = expectedHash;
  }
}

export function hasDirectMessageCompletionToken(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  const upper = text.toUpperCase();

  // 1. Explicit bracketed tokens anywhere in text
  const bracketedTokens = ['[RESOLVED]', '[ACK]', '[ACKNOWLEDGED]', '[COMPLETE]', '[COMPLETED]', '[DONE]', '[CLOSED]'];
  if (bracketedTokens.some((t) => upper.includes(t))) {
    return true;
  }

  // Non-terminal false-positive guard: questions or requests with forward-looking statements
  const isForwardLookingRequest = /\b(?:thanks?|thank\s+you)\s+(?:in\s+advance|ahead\s+of\s+time)\b/i.test(text) ||
    /\b(?:please|can\s+you|could\s+you|to|should|will|must|need\s+to|let's)\s+(?:complete|ack|acknowledge)\b/i.test(text);

  if (isForwardLookingRequest) {
    return false;
  }

  // 2. Exact standalone terminal acknowledgments or sign-offs
  if (/^(?:ACK|RESOLVED|COMPLETE|COMPLETED|ACKNOWLEDGED|DONE|THANKS|THANK\s+YOU)[\.\!\?]?$/i.test(trimmed)) {
    return true;
  }

  // 3. Status or explicit completion headers/labels
  if (/\b(?:STATUS|STATE|TASK|EXECUTION|RESOLUTION)\s*:\s*(?:RESOLVED|COMPLETE|COMPLETED|ACK|DONE)\b/i.test(text)) {
    return true;
  }

  // 4. Completed action statements
  if (/\b(?:task\s+execution\s+complete|all\s+changes\s+completed|task\s+is\s+acknowledged|ack\s+received|the\s+issue\s+is\s+resolved)\b/i.test(text)) {
    return true;
  }

  // 5. Standalone terminal sign-off at the end of message
  if (/(?:^|\n|\.\s+)(?:THANK\s+YOU|THANKS)[\!\.]*(?:\s+(?:for\s+(?:the|your)\s+[\w\s]+|have\s+a\s+good\s+day))?[\!\.]*$/i.test(trimmed)) {
    return true;
  }

  return false;
}

const MCP_CALL_ALIASES = new Set(['mcp:call', 'mcp_call', 'mcpCall']);

export interface ToolExecutionContext {
  runId: string;
  agentId: string;
  parentRunId?: string;
  parentCapabilities?: string[];
  worktreeRoot: string;
  autonomyMode: AutonomyMode;
  allowedCapabilities: string[];
  subagentWhitelist?: {
    permittedPaths?: string[];
    permittedCommands?: string[];
  };
  projectId?: string;
  channelId?: string;
  abortSignal?: AbortSignal;
  expectedHash?: string;
  forceWrite?: boolean;
  approvalToken?: string;
  stepKey?: string;
}

export interface ToolInvocationResult<T = unknown> {
  success: boolean;
  output?: T;
  error?: string;
  requiresApproval?: boolean;
  riskLevel: RiskLevel;
  executionNode?: ExecutionNodeInfo;
  degradedNotice?: string;
}

export class ToolGateway {
  private desktopController: DesktopController;
  private browserController: BrowserController;
  private financialSafety: FinancialSafetyShield;
  private policyEngine: PolicyEngine;
  private scheduler?: SchedulerService;
  private db?: KinDatabase;
  private computerSupervisor?: ComputerSupervisor;
  private skillEngine?: SkillEngine;
  private toolEngine?: ToolEngine;
  private mcpClient?: McpClientManager;
  private memoryRepo?: MemoryRepository;
  private agentRepo?: AgentRepository;
  private egressConsentResolver?: () => EgressConsentSettings | undefined;
  private allowPrivateNetworkInTests: boolean = false;
  private agentHiredCallback?: (agent: any, channelId?: string) => void;
  private directMessageCallback?: (params: {
    senderAgentId: string;
    recipientAgentId: string;
    projectId: string;
    content: string;
    sourceChannelId?: string;
  }) => Promise<{ channelId: string; enqueuedResponse?: boolean; consecutiveTurns?: number; stoppedReason?: string }>;
  private channelMessageCallback?: (params: {
    senderAgentId: string;
    channelId: string;
    content: string;
  }) => Promise<{ success: boolean; messageId: string; channelId: string; channelName?: string } | void>;
  private assignCoworkerCallback?: (coworker: AgentIdentity, channelId: string) => void;
  private callMeetingCallback?: (params: { channelId: string; topic: string; agenda: string; participantIds: string[] }) => void;
  private delegationCallback?: (params: {
    fromAgentId: string;
    targetAgent: string;
    directive: string;
    channelId?: string;
    runId?: string;
    projectId?: string;
  }) => Promise<{ delegated: boolean; runId?: string; message?: string }>;
  private operatorNotificationCallback?: (notification: {
    type: string;
    fromAgentId: string;
    toAgentId?: string;
    toAgentName?: string;
    message: string;
    channelId?: string;
    content?: string;
  }) => void;

  public setOperatorNotificationCallback(cb: (notification: {
    type: string;
    fromAgentId: string;
    toAgentId?: string;
    toAgentName?: string;
    message: string;
    channelId?: string;
    content?: string;
  }) => void): void {
    this.operatorNotificationCallback = cb;
  }

  public setAgentHiredCallback(cb: (agent: any, channelId?: string) => void): void {
    this.agentHiredCallback = cb;
  }

  public setDirectMessageCallback(
    cb: (params: { senderAgentId: string; recipientAgentId: string; projectId: string; content: string; sourceChannelId?: string }) => Promise<{ channelId: string; enqueuedResponse?: boolean; consecutiveTurns?: number; stoppedReason?: string }>
  ): void {
    this.directMessageCallback = cb;
  }

  public setChannelMessageCallback(
    cb: (params: { senderAgentId: string; channelId: string; content: string }) => Promise<{ success: boolean; messageId: string; channelId: string; channelName?: string } | void>
  ): void {
    this.channelMessageCallback = cb;
  }

  public setAssignCoworkerCallback(cb: (coworker: AgentIdentity, channelId: string) => void): void {
    this.assignCoworkerCallback = cb;
  }

  public setCallMeetingCallback(cb: (params: { channelId: string; topic: string; agenda: string; participantIds: string[] }) => void): void {
    this.callMeetingCallback = cb;
  }

  public setDelegationCallback(cb: (params: {
    fromAgentId: string;
    targetAgent: string;
    directive: string;
    channelId?: string;
    runId?: string;
    projectId?: string;
  }) => Promise<{ delegated: boolean; runId?: string; message?: string }>): void {
    this.delegationCallback = cb;
  }

  public setMemoryRepository(repo: MemoryRepository): void {
    this.memoryRepo = repo;
  }

  public getMemoryRepository(): MemoryRepository | undefined {
    return this.memoryRepo;
  }

  public setAgentRepository(repo: AgentRepository): void {
    this.agentRepo = repo;
  }

  public getAgentRepository(): AgentRepository | undefined {
    return this.agentRepo;
  }

  constructor(options?: {
    desktopController?: DesktopController;
    browserController?: BrowserController;
    financialSafety?: FinancialSafetyShield;
    scheduler?: SchedulerService;
    db?: KinDatabase;
    computerSupervisor?: ComputerSupervisor;
    skillEngine?: SkillEngine;
    toolEngine?: ToolEngine;
    policyEngine?: PolicyEngine;
    mcpClient?: McpClientManager;
    memoryRepo?: MemoryRepository;
    agentRepo?: AgentRepository;
    egressConsentResolver?: () => EgressConsentSettings | undefined;
    allowPrivateNetworkInTests?: boolean;
  }) {
    this.desktopController = options?.desktopController ?? new DesktopController();
    this.browserController =
      options?.browserController ??
      new BrowserController({ egressConsentResolver: options?.egressConsentResolver });
    this.financialSafety = options?.financialSafety ?? new FinancialSafetyShield();
    this.policyEngine = options?.policyEngine ?? Sentinel.getInstance().getPolicyEngine();
    this.scheduler = options?.scheduler;
    this.db = options?.db;
    this.computerSupervisor = options?.computerSupervisor;
    this.skillEngine = options?.skillEngine;
    this.toolEngine = options?.toolEngine ?? (this.db ? new ToolEngine(this.db) : undefined);
    this.mcpClient = options?.mcpClient;
    this.memoryRepo = options?.memoryRepo ?? (this.db ? new MemoryRepository(this.db) : undefined);
    this.agentRepo = options?.agentRepo ?? (this.db ? new AgentRepository(this.db) : undefined);
    this.egressConsentResolver = options?.egressConsentResolver;
    this.allowPrivateNetworkInTests = Boolean(options?.allowPrivateNetworkInTests);
  }

  public setEgressConsentResolver(resolver?: () => EgressConsentSettings | undefined): void {
    this.egressConsentResolver = resolver;
    this.browserController.setEgressConsentResolver(resolver);
  }

  public setAllowPrivateNetworkInTests(allow: boolean): void {
    this.allowPrivateNetworkInTests = Boolean(allow);
  }

  public setToolEngine(toolEngine: ToolEngine): void {
    this.toolEngine = toolEngine;
  }

  public getToolEngine(): ToolEngine | undefined {
    return this.toolEngine;
  }

  public setPolicyEngine(policyEngine: PolicyEngine): void {
    this.policyEngine = policyEngine;
  }

  public getPolicyEngine(): PolicyEngine {
    return this.policyEngine ?? Sentinel.getInstance().getPolicyEngine();
  }

  public setMcpClient(mcpClient: McpClientManager): void {
    this.mcpClient = mcpClient;
  }

  public getMcpClient(): McpClientManager | undefined {
    return this.mcpClient;
  }

  public generateApprovalToken(toolName: string, runId?: string, ttlMs: number = 60000, params?: Record<string, any>): string {
    const token = `appr-tok-${Date.now()}-${crypto.randomBytes(16).toString('hex')}`;
    Sentinel.getInstance().registerApprovalToken(token, toolName, ttlMs, runId, params);
    return token;
  }

  public consumeApprovalToken(token: string, toolName: string, runId?: string, params?: Record<string, any>): boolean {
    return Sentinel.getInstance().consumeApprovalToken(token, toolName, runId, params);
  }

  public setSkillEngine(skillEngine: SkillEngine): void {
    this.skillEngine = skillEngine;
  }

  public resolveChannelId(rawChannel: string, projectId: string = 'proj-kin', channelTopic?: string): { id: string; name: string } {
    const raw = String(rawChannel || '').trim();
    if (!raw) return { id: 'chan-general', name: 'general' };
    const clean = raw.replace(/^#/, '').trim();

    if (this.db) {
      // 1. Check exact id match
      const exactRow = this.db.queryOne<{ id: string; name: string }>(
        'SELECT id, name FROM channels WHERE id = ?',
        raw
      );
      if (exactRow) return exactRow;

      // 2. Check id or name match within project or global
      const row = this.db.queryOne<{ id: string; name: string }>(
        'SELECT id, name FROM channels WHERE (id = ? OR id = ? OR name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE OR id = ?) AND (project_id = ? OR project_id IS NULL) LIMIT 1',
        raw,
        clean,
        clean,
        `#${clean}`,
        `chan-${clean}`,
        projectId
      );
      if (row) return row;

      // 3. Fallback without project_id
      const fallbackRow = this.db.queryOne<{ id: string; name: string }>(
        'SELECT id, name FROM channels WHERE (id = ? OR id = ? OR name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE OR id = ?) LIMIT 1',
        raw,
        clean,
        clean,
        `#${clean}`,
        `chan-${clean}`
      );
      if (fallbackRow) return fallbackRow;

      // Ensure target project exists in SQLite to prevent foreign key constraint violation on channels(project_id)
      let resolvedProjectId = projectId;
      const projExists = this.db.queryOne<{ id: string }>('SELECT id FROM projects WHERE id = ?', projectId);
      if (!projExists) {
        const anyProj = this.db.queryOne<{ id: string }>('SELECT id FROM projects ORDER BY created_at ASC LIMIT 1');
        if (anyProj) {
          resolvedProjectId = anyProj.id;
        } else {
          let anyWs = this.db.queryOne<{ id: string }>('SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 1');
          let wsId = anyWs?.id;
          if (!wsId) {
            wsId = 'ws-default';
            try {
              this.db.execute(
                `INSERT OR IGNORE INTO workspaces (id, name, root_path, default_autonomy_mode, created_at, updated_at)
                 VALUES (?, 'Default Workspace', '.', 'AUTO', ?, ?)`,
                wsId,
                Date.now(),
                Date.now()
              );
            } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
          }
          try {
            this.db.execute(
              `INSERT OR IGNORE INTO projects (id, workspace_id, name, repo_path, settings_json, created_at, updated_at)
               VALUES (?, ?, 'Default Project', '.', '{}', ?, ?)`,
              resolvedProjectId,
              wsId,
              Date.now(),
              Date.now()
            );
          } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
        }
      }

      // 4. Channel does not exist: dynamically create it so foreign key constraint always succeeds
      const newChanId = clean.startsWith('chan-') ? clean : `chan-${clean}`;
      const now = Date.now();
      try {
        this.db.execute(
          `INSERT OR IGNORE INTO channels (id, project_id, name, topic, is_private, channel_type, created_at)
           VALUES (?, ?, ?, ?, 0, 'channel', ?)`,
          newChanId,
          resolvedProjectId,
          clean,
          channelTopic || `Workforce channel for #${clean}`,
          now
        );
      } catch (err) {
        console.warn('[TOOL GATEWAY] Dynamic channel creation error:', err);
      }
      return { id: newChanId, name: clean };
    }

    return { id: clean.startsWith('chan-') ? clean : `chan-${clean}`, name: clean };
  }

  public getSkillEngine(): SkillEngine | undefined {
    return this.skillEngine;
  }

  public setDatabase(db: KinDatabase): void {
    this.db = db;
  }

  public getDatabase(): KinDatabase | undefined {
    return this.db;
  }

  public setComputerSupervisor(supervisor: ComputerSupervisor): void {
    this.computerSupervisor = supervisor;
  }

  public getComputerSupervisor(): ComputerSupervisor | undefined {
    return this.computerSupervisor;
  }

  public getDesktopController(): DesktopController {
    return this.desktopController;
  }

  public getBrowserController(): BrowserController {
    return this.browserController;
  }

  public getFinancialSafety(): FinancialSafetyShield {
    return this.financialSafety;
  }

  public getScheduler(): SchedulerService | undefined {
    return this.scheduler;
  }

  public setScheduler(scheduler: SchedulerService): void {
    this.scheduler = scheduler;
  }

  public async getEffectiveBrowserController(context?: ToolExecutionContext): Promise<BrowserController> {
    if (this.computerSupervisor && context?.agentId) {
      return this.computerSupervisor.getAgentBrowserController(context.agentId);
    }
    return this.browserController;
  }

  public async executeWithDesktopLock<R>(context: ToolExecutionContext, fn: () => Promise<R>): Promise<R> {
    if (this.computerSupervisor) {
      return this.computerSupervisor.withDesktopLock(context.agentId || 'system', fn);
    }
    return fn();
  }

  /**
   * Authoritative specification of all active tools available to the multi-agent workforce.
   * Deterministically exported for compilation into Block 2 of LLM context.
   */
  public getToolSchemas(projectId?: string): ToolDefinitionSchema[] {
    const schemas: ToolDefinitionSchema[] = [
      {
        name: 'readFile',
        description: 'Read the contents of a file within the project workspace.',
        parameters: {
          type: 'object',
          properties: {
            filePath: { type: 'string', description: 'Relative path of the target file within the workspace root' },
            maxBytes: { type: 'number', description: 'Maximum bytes to read (default: 2MB)' },
          },
          required: ['filePath'],
        },
      },
      {
        name: 'writeFile',
        description: 'Write content to a file within the project workspace with atomic retry.',
        parameters: {
          type: 'object',
          properties: {
            filePath: { type: 'string', description: 'Relative path of the target file' },
            content: { type: 'string', description: 'Full text or base64 content to write' },
            encoding: { type: 'string', enum: ['utf-8', 'base64'], description: 'Text or base64 binary encoding' },
          },
          required: ['filePath', 'content'],
        },
      },
      {
        name: 'listDirectory',
        description: 'List contents of a directory in the project workspace.',
        parameters: {
          type: 'object',
          properties: {
            dirPath: { type: 'string', description: 'Directory path relative to project root (empty or "." for root)' },
          },
          required: ['dirPath'],
        },
      },
      {
        name: 'executeShell',
        description: 'Execute a shell command with strict timeout inside the project workspace directory.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'The shell command to execute' },
            timeoutMs: { type: 'number', description: 'Execution timeout in milliseconds (default: 60000)' },
          },
          required: ['command'],
        },
      },
      {
        name: 'execute_code',
        description: 'Run sandboxed JavaScript inside QuickJS-WASM with programmatic tool calling via await callTool(name, args).',
        parameters: {
          type: 'object',
          properties: {
            code: { type: 'string', description: 'JavaScript body or module.exports function to execute inside QuickJS-WASM' },
            timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default: 15000, max: 60000)' },
          },
          required: ['code'],
        },
      },
      {
        name: 'schedule',
        description: 'Schedule a durable one-shot wakeup timer or recurring routine for non-blocking agent sleep.',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Directive or reminder prompt to execute upon wakeup' },
            durationSeconds: { type: 'number', description: 'Duration in seconds for one-shot timer' },
            cronExpression: { type: 'string', description: 'Cron expression or interval (e.g. 30s, */5 * * * *)' },
            type: { type: 'string', enum: ['one_shot', 'cron'], description: 'Schedule type' },
          },
          required: ['prompt'],
        },
      },
      {
        name: 'cancelSchedule',
        description: 'Cancel an active timer or recurring schedule by ID.',
        parameters: {
          type: 'object',
          properties: {
            scheduleId: { type: 'string', description: 'Unique identifier of the schedule to cancel' },
          },
          required: ['scheduleId'],
        },
      },
      {
        name: 'listSchedules',
        description: 'List currently active scheduled timers and routines.',
        parameters: {
          type: 'object',
          properties: {
            projectId: { type: 'string', description: 'Optional project ID filter' },
            channelId: { type: 'string', description: 'Optional channel ID filter' },
          },
        },
      },
      {
        name: 'computer',
        description: 'Unified desktop GUI control tool: capture screenshots, move/click mouse, type text, send keys, or list/focus/close windows.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['screenshot', 'mouse_move', 'mouse_click', 'type', 'send_key', 'list_windows', 'focus_window', 'close_window'],
              description: 'Desktop GUI action to perform',
            },
            x: { type: 'number', description: 'X coordinate for mouse_move/mouse_click' },
            y: { type: 'number', description: 'Y coordinate for mouse_move/mouse_click' },
            button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button' },
            text: { type: 'string', description: 'Text to type' },
            key: { type: 'string', description: 'Key name for send_key' },
            modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifier keys for send_key' },
            titleOrPid: { type: 'string', description: 'Window title substring or PID for focus_window/close_window' },
            targetDisplay: { type: 'number', description: 'Display index for screenshot' },
          },
          required: ['action'],
        },
      },
      {
        name: 'browser',
        description: 'Unified headless/interactive browser automation tool: navigate, click, type, inspect DOM, screenshot, evaluate JS, step, close, or status.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['navigate', 'click', 'type', 'inspect', 'screenshot', 'evaluate', 'step', 'close', 'status'],
              description: 'Browser action to perform',
            },
            stepAction: {
              type: 'string',
              enum: ['navigate', 'click', 'type', 'screenshot', 'evaluate', 'extract'],
              description: 'Sub-action when action="step"',
            },
            url: { type: 'string', description: 'Target URL' },
            selector: { type: 'string', description: 'CSS selector' },
            text: { type: 'string', description: 'Text to type' },
            clear: { type: 'boolean', description: 'Clear input before typing' },
            script: { type: 'string', description: 'JavaScript expression for evaluate' },
          },
          required: ['action'],
        },
      },
      {
        name: 'editFile',
        description: 'Surgical file edit using exact search-and-replace (target + replacement) or a standard unified diff.',
        parameters: {
          type: 'object',
          properties: {
            filePath: { type: 'string', description: 'Relative path to file inside project workspace' },
            target: { type: 'string', description: 'Exact existing block of text to replace' },
            replacement: { type: 'string', description: 'Replacement text' },
            unifiedDiff: { type: 'string', description: 'Optional unified diff string instead of target/replacement' },
            expectedHash: { type: 'string', description: 'Optional SHA-256 OCC hash' },
          },
          required: ['filePath'],
        },
      },
      {
        name: 'grep',
        description: 'Fast literal or regex text search across files in the project workspace.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Regex or literal pattern to search for' },
            path: { type: 'string', description: 'Optional relative subdirectory or file (default: ".")' },
            isRegex: { type: 'boolean', description: 'Treat pattern as regular expression (default: false)' },
            maxResults: { type: 'number', description: 'Maximum matching lines to return (default: 50)' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'glob',
        description: 'Fast file path pattern search inside the project workspace (e.g. "**/*.ts", "src/*.tsx").',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Glob pattern to match workspace files' },
            maxResults: { type: 'number', description: 'Maximum file paths to return (default: 100)' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'load_skill',
        description: 'Progressively load a procedural skill (L0 catalog summary, L1 instructions, or L2 full scripts/handler).',
        parameters: {
          type: 'object',
          properties: {
            nameOrId: { type: 'string', description: 'Skill name or ID (omit when level="L0" to list catalog)' },
            level: { type: 'string', enum: ['L0', 'L1', 'L2'], description: 'Detail level to load (default: L1)' },
          },
        },
      },
      {
        name: 'run_workflow',
        description: 'Execute a bounded multi-step tool workflow DAG inside this run with step_key idempotency.',
        parameters: {
          type: 'object',
          properties: {
            steps: {
              type: 'array',
              description: 'Ordered workflow steps: [{ id, toolName, params }]',
              items: { type: 'object' },
            },
          },
          required: ['steps'],
        },
      },
      {
        name: 'awaitBoardWakeup',
        description: 'Park or check for a board/channel wakeup condition without busy-polling.',
        parameters: {
          type: 'object',
          properties: {
            channelId: { type: 'string', description: 'Channel ID to monitor for new messages' },
            mentionsOnly: { type: 'boolean', description: 'Only wake on direct @mentions (default: true)' },
          },
        },
      },
      {
        name: 'fetchUrl',
        description: 'Lightweight HTTP fetch tool to retrieve plain text, Markdown, HTML, or JSON from a public URL without launching a browser.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'The HTTP or HTTPS URL to fetch' },
            method: { type: 'string', enum: ['GET', 'POST', 'HEAD'], description: 'Optional HTTP method (default GET)' },
            headers: { type: 'object', description: 'Optional HTTP request headers' },
            body: { type: 'string', description: 'Optional request body for POST' },
            maxBytes: { type: 'number', description: 'Maximum response size in bytes to return (default 100000)' },
          },
          required: ['url'],
        },
      },
      {
        name: 'webSearch',
        description: 'Lightweight web search tool to query public information without launching a browser.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The search keywords or query string' },
            maxResults: { type: 'number', description: 'Maximum number of results to return (default 5)' },
          },
          required: ['query'],
        },
      },
      {
        name: 'sendExternalMessage',
        description: 'Send a notification or alert to an external messaging service (Discord webhook, Slack webhook, Telegram Bot API, or custom webhook URL).',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'The webhook or API URL to post to (must start with http:// or https://)' },
            message: { type: 'string', description: 'The notification message or text content to send' },
            platform: { type: 'string', enum: ['slack', 'discord', 'telegram', 'generic'], description: 'Optional target platform format (defaults to auto-detect or generic)' },
            title: { type: 'string', description: 'Optional message header or title' },
          },
          required: ['url', 'message'],
        },
      },
      {
        name: 'delegateToAgent',
        description: 'Coordinate or delegate a task directive to a peer specialist agent in the project workforce (e.g. @Backend, @Frontend, @QA).',
        parameters: {
          type: 'object',
          properties: {
            targetAgent: { type: 'string', description: 'Name or ID of specialist agent to coordinate with' },
            directive: { type: 'string', description: 'Actionable instructions or question for the peer agent' },
            channelId: { type: 'string', description: 'Optional target channel ID' },
            isPrivate: { type: 'boolean', description: 'True if delegating via private 1-on-1 direct message' },
            isolated: { type: 'boolean', description: 'True to run as an isolated subagent without polluting the main channel' },
          },
          required: ['targetAgent', 'directive'],
        },
      },
      {
        name: 'create_skill',
        description: 'Dynamically create and persist a new reusable skill or custom tool definition in the application.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Unique identifier or slug for the skill (e.g. data-analyzer)' },
            description: { type: 'string', description: 'Summary of what the skill does and when agents should use it' },
            instructions: { type: 'string', description: 'Step-by-step guidance, procedures, or system instructions for the skill' },
            handlerCode: { type: 'string', description: 'Optional TypeScript or JavaScript executable logic or tool implementation' },
            parameters: { type: 'object', description: 'Optional input parameter schema for the skill' },
            requiredTools: { type: 'array', items: { type: 'string' }, description: 'Tools required by this skill' },
            triggerPatterns: { type: 'array', items: { type: 'string' }, description: 'Keywords or trigger phrases activating this skill' },
            skillType: { type: 'string', enum: ['prompt_instruction', 'tool_extension', 'workflow'], description: 'Category of skill' },
            enabled: { type: 'boolean', description: 'Whether the skill is active immediately (default: true)' },
          },
          required: ['name', 'description'],
        },
      },
      {
        name: 'import_skill',
        description: 'Import an external skill package, bundle, or directory into persistent storage.',
        parameters: {
          type: 'object',
          properties: {
            bundleJson: { type: 'string', description: 'Raw JSON string or object of a portable skill or bundle' },
            directoryPath: { type: 'string', description: 'Path to a directory containing SKILL.md or bundle files' },
          },
        },
      },
      {
        name: 'proposePlanAdjustment',
        description: 'Propose an architectural or milestone plan adjustment to a goal for interactive operator review via a decision card.',
        parameters: {
          type: 'object',
          properties: {
            goalId: { type: 'string', description: 'ID of the goal to adjust' },
            proposal: {
              type: 'object',
              description: 'Structured proposal containing title, topic, optionA, optionB, and recommendation',
            },
          },
          required: ['goalId'],
        },
      },
      {
        name: 'hireSpecialist',
        description: 'Recruit and onboard a new specialized agent into the active project and channel (e.g. @AndroidDev, @Frontend, @QA, @SecurityEngineer). Use this whenever the user requests a team, specialized skills, or dynamic subagent delegation.',
        parameters: {
          type: 'object',
          properties: {
            displayName: { type: 'string', description: 'Name or handle of the specialist agent (e.g. @AndroidDev, @QAEngineer, @BackendDev)' },
            roleTitle: { type: 'string', description: 'Professional title or specialization (e.g. Senior Android Engineer, QA Specialist)' },
            systemPrompt: { type: 'string', description: 'Detailed system instructions and persona defining the specialist responsibilities' },
            domainAuthority: { type: 'array', items: { type: 'string' }, description: 'List of domain expertise keywords (e.g. ["Android", "Kotlin", "Gradle"])' },
            suggestedModel: { type: 'string', description: 'Optional model identifier to assign to this specialist (e.g. ollama/qwen2.5-coder:3b)' },
            capabilities: { type: 'array', items: { type: 'string' }, description: 'Optional array of capability strings' },
            parentAgentId: { type: 'string', description: 'Optional supervisor or manager agent identifier for reporting tree' },
          },
          required: ['displayName', 'roleTitle'],
        },
      },
      {
        name: 'execute_skill',
        description: 'Execute an active procedural skill or tool extension with structured parameters.',
        parameters: {
          type: 'object',
          properties: {
            skillName: { type: 'string', description: 'Name or ID of the active skill to execute' },
            input: { type: 'object', description: 'Input parameters and options for the skill' },
          },
          required: ['skillName'],
        },
      },
      {
        name: 'delete_skill',
        description: 'Delete or remove a skill or disposable tool by its name or ID.',
        parameters: {
          type: 'object',
          properties: {
            skillId: { type: 'string', description: 'ID or name of the skill to delete' },
            skillName: { type: 'string', description: 'Optional alias: name of the skill to delete' },
            name: { type: 'string', description: 'Optional alias: name or identifier to delete' },
            target: { type: 'string', description: 'Optional alias: target identifier to delete' },
          },
        },
      },
      {
        name: 'dispose_tool',
        description: 'Dispose or deregister a dynamically created disposable tool or skill by name or ID.',
        parameters: {
          type: 'object',
          properties: {
            toolName: { type: 'string', description: 'Name or ID of the disposable tool to deregister' },
            skillId: { type: 'string', description: 'Optional alias: ID or name of the skill/tool to delete' },
            name: { type: 'string', description: 'Optional alias: name of the tool to dispose' },
            tool: { type: 'string', description: 'Optional alias: tool name to dispose' },
          },
        },
      },
      {
        name: 'create_tool',
        description: 'Dynamically synthesize and register a custom executable tool with worker-thread isolation, duplicate similarity check, and operator pre-approval.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Unique identifier or slug for the custom tool (e.g. csv_timeseries_parser)' },
            description: { type: 'string', description: 'Clear summary of what the tool does, input expectations, and return format' },
            handlerCode: { type: 'string', description: 'JavaScript/TypeScript async execution code (module.exports = async (params, context) => { ... })' },
            parametersSchema: { type: 'object', description: 'JSON Schema object defining tool input properties and types' },
            forceCreation: { type: 'boolean', description: 'Set to true to bypass duplicate similarity advisory if existing tools are genuinely insufficient' },
            rationale: { type: 'string', description: 'Explanation of why this custom tool is required' },
          },
          required: ['name', 'description', 'handlerCode'],
        },
      },
      {
        name: 'execute_custom_tool',
        description: 'Execute an approved custom dynamic tool in an isolated worker thread.',
        parameters: {
          type: 'object',
          properties: {
            toolName: { type: 'string', description: 'Name or ID of the custom tool to execute' },
            params: { type: 'object', description: 'Arguments and parameters conforming to the tool schema' },
          },
          required: ['toolName'],
        },
      },
      {
        name: 'search_tools',
        description: 'Search the custom tool vault and built-in tools for existing capabilities matching a query.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Keywords or search phrase to match against tool names and descriptions' },
          },
          required: ['query'],
        },
      },
      {
        name: 'delete_custom_tool',
        description: 'Delete or archive a custom tool by name or ID.',
        parameters: {
          type: 'object',
          properties: {
            toolName: { type: 'string', description: 'Name or ID of the custom tool to delete' },
          },
          required: ['toolName'],
        },
      },
      {
        name: 'read_spill',
        description: 'Read a bounded excerpt of a spilled large observation file from disk.',
        parameters: {
          type: 'object',
          properties: {
            hash: { type: 'string', description: 'SHA-256 hash or filename of the spilled output log' },
            offset: { type: 'number', description: 'Character offset to start reading from (default: 0)' },
            limit: { type: 'number', description: 'Maximum characters to read (default: 4000)' },
          },
          required: ['hash'],
        },
      },
      {
        name: 'rememberPrivate',
        description: 'Record a private thought, learned insight, or personal working scratchpad in agent-private memory scope.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Unique identifier or key for this private memory' },
            value: { description: 'Value, reflection, or note to store' },
            type: { type: 'string', description: 'Optional memory type (e.g. working_state, semantic, episodic)' },
          },
          required: ['key', 'value'],
        },
      },
      {
        name: 'recallPrivate',
        description: 'Query personal private memories recorded by this agent identity.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Optional specific memory key to look up' },
            type: { type: 'string', description: 'Optional memory type filter' },
          },
        },
      },
      {
        name: 'rememberProject',
        description: 'Record or propose shared project-level knowledge, decision, or architectural note in project memory scope.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Identifier or topic for this project memory' },
            value: { description: 'Knowledge or decision content to record' },
            type: { type: 'string', description: 'Optional memory type (e.g. semantic, decision, procedural)' },
          },
          required: ['key', 'value'],
        },
      },
      {
        name: 'rememberChannel',
        description: 'Record department-level working context, guidelines, or reference notes in the current channel (department) scope. All coworkers assigned to this channel can access this memory.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Identifier or key for this channel memory' },
            value: { description: 'Content, note, or context to record' },
            type: { type: 'string', description: 'Optional memory type (e.g. working_state, semantic, procedural)' },
            channelId: { type: 'string', description: 'Optional target channel ID (defaults to active channel)' },
          },
          required: ['key', 'value'],
        },
      },
      {
        name: 'recallChannel',
        description: 'Query department-level memories recorded in the current channel or other assigned departments.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Optional specific memory key to look up' },
            channelId: { type: 'string', description: 'Optional specific channel ID to query' },
            type: { type: 'string', description: 'Optional memory type filter' },
          },
        },
      },
      {
        name: 'sendDirectMessage',
        description: 'Initiate or reply to a private 1-on-1 direct message with another coworker in this project, or send a direct message to the human operator/user (use recipient="user" or "human"). Non-member agents cannot access this conversation.',
        parameters: {
          type: 'object',
          properties: {
            recipient: { type: 'string', description: 'Name or ID of coworker agent in this project (e.g. @Architect, @QA), or "user" / "human" to message the human operator' },
            message: { type: 'string', description: 'Message or instruction content for the recipient agent or human operator' },
          },
          required: ['recipient', 'message'],
        },
      },
      {
        name: 'assignCoworker',
        description: 'Assign an existing coworker agent from this project into a conversation channel.',
        parameters: {
          type: 'object',
          properties: {
            coworker: { type: 'string', description: 'Name or ID of existing project coworker (e.g. @Developer, @QA)' },
            channelId: { type: 'string', description: 'Target channel ID (defaults to current channel)' },
          },
          required: ['coworker'],
        },
      },
      {
        name: 'callMeeting',
        description: 'Convene a dedicated department or meeting channel with an agenda and invited project coworkers.',
        parameters: {
          type: 'object',
          properties: {
            topic: { type: 'string', description: 'Short meeting title or topic slug (e.g. architecture-sync, security-review)' },
            agenda: { type: 'string', description: 'Discussion agenda and objectives for the meeting' },
            participants: { type: 'array', items: { type: 'string' }, description: 'Coworker agent names or IDs to invite' },
          },
          required: ['topic'],
        },
      },
      {
        name: 'channel_post',
        description: 'Post a message, update, announcement, or status to an existing conversation channel in this project (e.g. "general" or a meeting channel).',
        parameters: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: 'Target channel name or ID (e.g. "general", "#general", "chan-general")' },
            message: { type: 'string', description: 'Message content to post to the channel' },
          },
          required: ['channel', 'message'],
        },
      },
    ];

    if (this.skillEngine) {
      try {
        const activeSkills = this.skillEngine.listSkills('active');
        for (const s of activeSkills) {
          if (s.skillType === 'tool_extension' && s.parameters) {
            if (this.toolEngine) {
              const { scoped, foreign } = this.resolveSkillBackingTool(s.name, projectId);
              if (foreign) {
                continue;
              }
              if (scoped && scoped.status !== 'active') {
                continue;
              }
            }
            schemas.push({
              name: `skill__${s.name.replace(/[^a-zA-Z0-9_]/g, '_')}`,
              description: s.description || s.instructions.slice(0, 200),
              parameters: typeof s.parameters === 'object' ? (s.parameters as any) : { type: 'object' },
            });
          }
        }
      } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
    }

    const mcp = this.mcpClient;
    if (mcp) {
      schemas.push({
        name: 'mcp_call',
        description: 'Execute an external tool on a registered MCP (Model Context Protocol) server.',
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'Name of the target MCP server' },
            tool: { type: 'string', description: 'Name of the tool to execute on the MCP server' },
            arguments: { type: 'object', description: 'Arguments object to pass to the MCP tool' },
          },
          required: ['server', 'tool'],
        },
      });

      const mcpTools = mcp.getAllTools();
      for (const t of mcpTools) {
        const safeServer = t.serverName.replace(/[^a-zA-Z0-9_]/g, '_');
        const safeName = t.name.replace(/[^a-zA-Z0-9_]/g, '_');
        schemas.push({
          name: `mcp__${safeServer}__${safeName}`,
          description: `[MCP Server: ${t.serverName}] ${t.description || t.name}`,
          parameters: {
            type: 'object',
            properties: {},
            ...(t.inputSchema || {}),
          },
        });
      }
    }

    if (this.toolEngine) {
      try {
        const activeCustomTools = this.toolEngine.listTools(projectId, 'active');
        for (const ct of activeCustomTools) {
          const safeName = ct.name.replace(/[^a-zA-Z0-9_]/g, '_');
          schemas.push({
            name: `custom__${safeName}`,
            description: `[Custom Tool: ${ct.name}] ${ct.description}`,
            parameters: (ct.parametersSchema as any) || { type: 'object', properties: {} },
          });
        }
      } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
    }

    return schemas;
  }

  /**
   * Returns a compact <= 22 base toolset for LLM context efficiency while keeping
   * extended tools discoverable via search_tools and dynamic skill__/mcp__ tools active.
   */
  public getCompactToolSchemas(projectId?: string): ToolDefinitionSchema[] {
    const CORE_TOOL_NAMES = new Set([
      'readFile',
      'writeFile',
      'editFile',
      'listDirectory',
      'grep',
      'glob',
      'executeShell',
      'computer',
      'browser',
      'fetchUrl',
      'webSearch',
      'sendExternalMessage',
      'schedule',
      'delegateToAgent',
      'rememberProject',
      'recallChannel',
      'load_skill',
      'read_spill',
      'search_tools',
      'mcp_call',
      'run_workflow',
      'awaitBoardWakeup',
    ]);
    return this.getToolSchemas(projectId).filter(
      (s) => CORE_TOOL_NAMES.has(s.name) || s.name.startsWith('skill__') || s.name.startsWith('mcp__') || s.name.startsWith('custom__')
    );
  }

  /**
   * Maps every tool to its discrete capability tag and recognized aliases.
   */
  public getRequiredCapability(toolName: string): { primary: string; aliases: string[] } {
    if (toolName.startsWith('mcp__')) {
      const parts = toolName.split('__');
      const serverName = parts[1];
      const aliases = ['mcp:call', 'mcp', toolName, '*'];
      if (serverName) {
        aliases.push(`mcp:${serverName}`, `mcp__${serverName}`);
      }
      return { primary: 'mcp:call', aliases };
    }

    if (MCP_CALL_ALIASES.has(toolName)) {
      return { primary: 'mcp:call', aliases: ['mcp:call', 'mcp', toolName, '*'] };
    }

    if (
      toolName.startsWith('custom__') ||
      toolName.startsWith('tool__') ||
      toolName === 'create_tool' ||
      toolName === 'createTool' ||
      toolName === 'execute_custom_tool' ||
      toolName === 'executeCustomTool' ||
      toolName === 'search_tools' ||
      toolName === 'searchTools' ||
      toolName === 'delete_custom_tool' ||
      toolName === 'deleteCustomTool'
    ) {
      return {
        primary: 'tools:manage',
        aliases: ['tools:manage', 'tools', 'tool', 'skills:manage', 'skills', 'agent:coordinate', toolName, '*'],
      };
    }

    if (
      toolName.startsWith('skill__') ||
      toolName.startsWith('skill_') ||
      toolName === 'create_skill' ||
      toolName === 'createSkill' ||
      toolName === 'import_skill' ||
      toolName === 'importSkill' ||
      toolName === 'execute_skill' ||
      toolName === 'executeSkill' ||
      toolName === 'delete_skill' ||
      toolName === 'deleteSkill' ||
      toolName === 'dispose_tool' ||
      toolName === 'disposeTool'
    ) {
      return { primary: 'skills:manage', aliases: ['skills:manage', 'skills', 'skill', 'agent:coordinate', 'create_skill', 'createSkill', 'import_skill', 'importSkill', 'execute_skill', 'executeSkill', 'delete_skill', 'deleteSkill', 'dispose_tool', 'disposeTool', toolName, '*'] };
    }

    switch (toolName) {
      case 'create_skill':
      case 'createSkill':
      case 'import_skill':
      case 'importSkill':
      case 'execute_skill':
      case 'executeSkill':
      case 'delete_skill':
      case 'deleteSkill':
      case 'dispose_tool':
      case 'disposeTool':
        return { primary: 'skills:manage', aliases: ['skills:manage', 'skills', 'skill', 'agent:coordinate', 'create_skill', 'createSkill', 'import_skill', 'importSkill', 'execute_skill', 'executeSkill', 'delete_skill', 'deleteSkill', 'dispose_tool', 'disposeTool', '*'] };

      case 'read_spill':
      case 'readSpill':
      case 'readFile':
      case 'read_file':
      case 'listDirectory':
      case 'list_directory':
      case 'workspace_tree':
      case 'workspaceTree':
      case 'tree':
      case 'grep':
      case 'glob':
        return { primary: 'fs:read', aliases: ['fs:read', 'fs_read', 'read', 'fs', 'read_spill', 'readSpill', 'readFile', 'read_file', 'listDirectory', 'list_directory', 'workspace_tree', 'workspaceTree', 'tree', 'grep', 'glob'] };

      case 'writeFile':
      case 'write_file':
      case 'editFile':
      case 'edit_file':
        return { primary: 'fs:write', aliases: ['fs:write', 'fs_write', 'write', 'fs', 'writeFile', 'write_file', 'editFile', 'edit_file'] };

      case 'load_skill':
      case 'loadSkill':
        return { primary: 'skills:manage', aliases: ['skills:manage', 'skills', 'skill', 'fs:read', '*'] };

      case 'run_workflow':
      case 'runWorkflow':
        return { primary: 'agent:delegate', aliases: ['agent:delegate', 'agent:coordinate', 'delegate', '*'] };

      case 'awaitBoardWakeup':
      case 'await_board_wakeup':
        return { primary: 'agent:coordinate', aliases: ['agent:coordinate', 'communication:channel', 'channel_post', '*'] };

      case 'executeShell':
      case 'shell':
      case 'execute':
      case 'terminal':
      case 'bash':
      case 'cmd':
      case 'run_command':
        return { primary: 'shell:exec', aliases: ['shell:exec', 'shell', 'exec', 'execute', 'terminal', 'bash', 'cmd', 'run_command'] };

      case 'browser':
      case 'browserNavigate':
      case 'browserClick':
      case 'browserType':
      case 'browserInspect':
      case 'browserScreenshot':
      case 'browserEvaluate':
      case 'browserStep':
      case 'browserClose':
      case 'fetchUrl':
      case 'fetch_url':
      case 'webSearch':
      case 'web_search':
      case 'sendExternalMessage':
      case 'send_external_message':
      case 'sendWebhookMessage':
      case 'send_webhook_message':
        return { primary: 'web:browse', aliases: ['web:browse', 'web', 'browser', 'web_browse', 'chat:write', 'chat:external', 'message:send', 'sendExternalMessage', 'send_external_message', '*'] };

      case 'computer':
      case 'application':
      case 'desktopScreenshot':
      case 'desktopDiscoverApps':
      case 'desktopLaunchApp':
      case 'desktopListWindows':
      case 'desktopFocusWindow':
      case 'desktopCloseWindow':
      case 'desktopMouseMove':
      case 'desktopMouseClick':
      case 'desktopType':
      case 'desktopSendKey':
        return { primary: 'gui:desktop', aliases: ['gui:desktop', 'gui', 'desktop', 'computer', 'gui_desktop'] };

      case 'schedule':
      case 'cancelSchedule':
      case 'listSchedules':
        return { primary: 'schedule:cron', aliases: ['schedule:cron', 'schedule', 'cron'] };

      case 'rememberPrivate':
      case 'recallPrivate':
      case 'rememberProject':
      case 'rememberChannel':
      case 'recallChannel':
      case 'remember_private':
      case 'recall_private':
      case 'remember_project':
      case 'remember_channel':
      case 'recall_channel':
        return { primary: 'memory:manage', aliases: ['memory:manage', 'memory:write', 'memory:read', 'memory', 'rememberPrivate', 'remember_private', 'rememberChannel', 'remember_channel', 'agent:coordinate', '*'] };

      case 'channel_post':
      case 'channelPost':
      case 'postMessageToChannel':
      case 'post_message_to_channel':
      case 'sendDirectMessage':
      case 'send_direct_message':
      case 'directMessage':
        return { primary: 'chat:write', aliases: ['chat:write', 'chat', 'channel_post', 'channelPost', 'postMessageToChannel', 'post_message_to_channel', 'sendDirectMessage', 'send_direct_message', 'directMessage', 'agent:delegate', 'delegate', 'agent', '*'] };

      case 'delegateToAgent':
      case 'delegate_to_agent':
      case 'coordinateWithAgent':
      case 'coordinate_with_agent':
      case 'delegateTask':
      case 'delegate':
        return { primary: 'agent:delegate', aliases: ['agent:delegate', 'delegate', 'agent', 'sendDirectMessage', 'send_direct_message', 'coordinateWithAgent', 'coordinate_with_agent', 'delegate_to_agent', 'delegateToAgent', 'delegateTask', '*'] };

      case 'hireSpecialist':
      case 'hire_specialist':
      case 'hireAgent':
      case 'assignCoworker':
      case 'assign_coworker':
      case 'inviteToChannel':
      case 'callMeeting':
      case 'call_meeting':
      case 'conveneMeeting':
        return { primary: 'agent:hire', aliases: ['agent:hire', 'agent:delegate', 'agent', 'hire', 'hireSpecialist', 'hire_specialist', 'hireAgent', 'assignCoworker', 'assign_coworker', 'callMeeting', 'call_meeting', '*'] };

      case 'proposePlanAdjustment':
      case 'propose_plan_adjustment':
        return { primary: 'agent:plan_adjustment', aliases: ['agent:plan_adjustment', 'plan:propose', 'write:goals', '*'] };

      default:
        return { primary: 'unknown:deny', aliases: ['unknown:deny', 'deny'] };
    }
  }

  public checkCapabilityAuthorized(toolName: string, allowedCapabilities?: string[]): { authorized: boolean; requiredTag: string } {
    const capInfo = this.getRequiredCapability(toolName);
    if (!allowedCapabilities || allowedCapabilities.length === 0) {
      return { authorized: false, requiredTag: capInfo.primary };
    }
    if (allowedCapabilities.includes('*')) {
      return { authorized: true, requiredTag: capInfo.primary };
    }

    const tName = toolName.trim().toLowerCase();
    const isAllowed = allowedCapabilities.some((allowed) => {
      const norm = allowed.trim().toLowerCase();
      return norm === '*' || norm === tName || capInfo.aliases.map((a) => a.toLowerCase()).includes(norm);
    });

    return { authorized: isAllowed, requiredTag: capInfo.primary };
  }

  private recordActionRecord(
    context: ToolExecutionContext,
    toolName: string,
    params: Record<string, any>,
    result: { success: boolean; output?: any; error?: string },
    status: 'success' | 'failure' | 'requires_approval' | 'aborted',
    durationMs: number
  ): void {
    if (!this.db) return;
    try {
      const id = uuidv4();
      const sanitizedParams = SecretBroker.getInstance().sanitizePayload(params || {});
      const paramsJson = JSON.stringify(sanitizedParams);
      let outputSnippet: string | undefined;
      if (result.output) {
        const raw = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
        outputSnippet = raw.slice(0, 1000);
      } else if (result.error) {
        outputSnippet = result.error.slice(0, 1000);
      }

      const idempotencyJson = (status === 'success' && context.stepKey)
        ? JSON.stringify(SecretBroker.getInstance().sanitizePayload(result))
        : null;

      this.db.execute(
        `INSERT INTO action_records (id, run_id, agent_id, tool_name, params_json, output_snippet, status, duration_ms, step_key, idempotency_result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        context.runId || null,
        context.agentId || 'system',
        toolName,
        paramsJson,
        outputSnippet || null,
        status,
        durationMs,
        context.stepKey || null,
        idempotencyJson,
        Date.now()
      );
    } catch (err) {
      console.warn('[TOOL GATEWAY] Failed to log action_record:', err);
    }
  }

  private resolveSkillBackingTool(
    rawSkillName: string,
    projectId?: string
  ): { scoped?: any; foreign?: any; existingSkill?: any } {
    const existingSkill = this.skillEngine ? this.skillEngine.getSkill(rawSkillName) : undefined;
    if (!this.toolEngine) {
      return { existingSkill };
    }
    const candidates = new Set<string>([rawSkillName]);
    if (existingSkill?.name) {
      candidates.add(existingSkill.name);
    }
    if (rawSkillName.includes('_')) {
      candidates.add(rawSkillName.replace(/_/g, '-'));
    } else if (rawSkillName.includes('-')) {
      candidates.add(rawSkillName.replace(/-/g, '_'));
    }

    for (const cand of candidates) {
      const scoped = this.toolEngine.getTool(cand, projectId);
      if (scoped) {
        return { scoped, existingSkill };
      }
    }

    if (projectId) {
      for (const cand of candidates) {
        const anyTool = this.toolEngine.getTool(cand);
        if (anyTool && anyTool.projectId && anyTool.projectId !== projectId) {
          return { foreign: anyTool, existingSkill };
        }
      }
    }

    return { existingSkill };
  }

  public static normalizeHostname(rawHostname: string): string {
    return sharedNormalizeHostname(rawHostname);
  }

  public static decodeIpv6Mapped(host: string): string {
    return sharedDecodeIpv6Mapped(host);
  }

  public static isMetadataService(rawHostname: string): boolean {
    return sharedIsMetadataServiceHost(rawHostname);
  }

  public static isPrivateOrLoopback(rawHostname: string): boolean {
    return sharedIsPrivateOrLoopbackHost(rawHostname);
  }

  public static isSsrfTarget(rawHostname: string): boolean {
    return ToolGateway.isMetadataService(rawHostname) || ToolGateway.isPrivateOrLoopback(rawHostname);
  }

  /**
   * Dispatches and executes a tool call through security and autonomy checks.
   */
  public async executeTool<T = unknown>(
    toolName: string,
    params: Record<string, any>,
    context: ToolExecutionContext
  ): Promise<ToolInvocationResult<T>> {
    const startTime = Date.now();
    const risk = this.classifyRisk(toolName, params);

    // 0. Hard Abort Check
    if (context.abortSignal?.aborted) {
      const res: ToolInvocationResult<T> = {
        success: false,
        riskLevel: risk,
        error: 'ABORTED: Action was cancelled by operator via AbortSignal.',
      };
      this.recordActionRecord(context, toolName, params, res, 'aborted', Date.now() - startTime);
      return res;
    }

    // 0b. Step Journal Idempotency Check (replay previously succeeded step_key without re-running side effects)
    if (context.stepKey && context.runId && this.db) {
      const prior = this.db.queryOne<{ idempotency_result_json: string | null }>(
        `SELECT idempotency_result_json FROM action_records WHERE run_id = ? AND step_key = ? AND status = 'success' LIMIT 1`,
        context.runId,
        context.stepKey
      );
      if (prior?.idempotency_result_json) {
        try {
          return JSON.parse(prior.idempotency_result_json) as ToolInvocationResult<T>;
        } catch {
          // Fall through if cached payload is unparseable
        }
      }
    }

    // 1. Sentinel Authoritative Evaluation (fail-closed capabilities, destructive action detection, approval tokens, secret resolution)
    let effectiveCapabilities = context.allowedCapabilities;
    if (!effectiveCapabilities) {
      if (!context.agentId || context.agentId === 'system') {
        effectiveCapabilities = ['*'];
      } else if (this.agentRepo) {
        const identity = this.agentRepo.getIdentity(context.agentId);
        if (identity?.isOrchestrator) {
          effectiveCapabilities = ['*'];
        } else if (identity?.definitionId) {
          const def = this.agentRepo.getDefinition(identity.definitionId);
          if (def?.capabilities && def.capabilities.length > 0) {
            effectiveCapabilities = def.capabilities;
          }
        }
      }
    }

    const sentinel = Sentinel.getInstance();
    const sentinelResult = sentinel.evaluate({
      agentId: context.agentId,
      runId: context.runId,
      parentRunId: context.parentRunId,
      parentCapabilities: context.parentCapabilities,
      subagentApprovedWhitelist: context.subagentWhitelist,
      toolName,
      params,
      riskLevel: risk,
      autonomyMode: context.autonomyMode,
      agentCapabilities: effectiveCapabilities,
      authorizationToken: context.approvalToken,
    }, this.db);

    if (!sentinelResult.allowed) {
      const res: ToolInvocationResult<T> = {
        success: false,
        riskLevel: risk,
        error: sentinelResult.reason,
      };
      this.recordActionRecord(context, toolName, params, res, 'failure', Date.now() - startTime);
      return res;
    }

    if (sentinelResult.requiresApproval) {
      const res: ToolInvocationResult<T> = {
        success: false,
        requiresApproval: true,
        riskLevel: risk,
        error: sentinelResult.reason,
      };
      this.recordActionRecord(context, toolName, params, res, 'requires_approval', Date.now() - startTime);
      return res;
    }

    const effectiveParams = sentinelResult.sanitizedParams || params;

    // 1b. Deterministic PreToolUse hooks on mutating/shell tools (or matching hooks)
    const hookRegistry = HookRegistry.getInstance();
    if (HookRegistry.isMutatingOrShellTool(toolName)) {
      const preHook = await hookRegistry.runHooks('PreToolUse', {
        repoRoot: context.worktreeRoot,
        toolName,
        params: effectiveParams,
        runId: context.runId,
        agentId: context.agentId,
      });
      if (!preHook.allowed) {
        const res: ToolInvocationResult<T> = {
          success: false,
          riskLevel: risk,
          error: preHook.reason || `Blocked by PreToolUse hook.`,
        };
        this.recordActionRecord(context, toolName, params, res, 'failure', Date.now() - startTime);
        return res;
      }
    }

    // 2. Execution Node Routing with Honest Degradation Reporting
    const router = ExecutionNodeRouter.getInstance();
    const node = router.getNodeForTool(toolName, true);

    try {
      const nodeResult = await node.execute<ToolInvocationResult<T>>(toolName, effectiveParams, async (execParams) => {
        return await this.dispatchToolExecution<T>(toolName, execParams, context, risk);
      });

      const rawResult: ToolInvocationResult<T> = nodeResult.data || {
        success: nodeResult.success,
        error: nodeResult.error,
        riskLevel: risk,
      };

      rawResult.executionNode = nodeResult.node;
      if (nodeResult.degradedNotice) {
        rawResult.degradedNotice = nodeResult.degradedNotice;
      }

      // 3. Secret Redaction on Outgoing Observations
      if (typeof rawResult.output === 'string') {
        rawResult.output = sentinel.sanitizeObservation(rawResult.output) as unknown as T;
      } else if (rawResult.output && typeof rawResult.output === 'object') {
        rawResult.output = SecretBroker.getInstance().sanitizePayload(rawResult.output);
      }

      // Error results can still contain an external observation.
      if (
        (rawResult.success || rawResult.output != null) &&
        context.runId &&
        (toolName.startsWith('mcp__') ||
          MCP_CALL_ALIASES.has(toolName) ||
          toolName === 'fetchUrl' ||
          toolName === 'fetch_url' ||
          toolName === 'webSearch' ||
          toolName === 'web_search' ||
          toolName === 'browser' ||
          toolName === 'browserNavigate' ||
          toolName === 'browserInspect' ||
          toolName === 'browserScreenshot' ||
          toolName === 'browserEvaluate' ||
          toolName === 'browserStep')
      ) {
        sentinel.markRunTainted(context.runId, toolName, this.db);
      }

      // 3c. Deterministic PostToolUse hooks on mutating/shell tools
      if (HookRegistry.isMutatingOrShellTool(toolName)) {
        await hookRegistry.runHooks('PostToolUse', {
          repoRoot: context.worktreeRoot,
          toolName,
          params: effectiveParams,
          result: { success: rawResult.success, error: rawResult.error },
          runId: context.runId,
          agentId: context.agentId,
        });
      }

      const durationMs = Date.now() - startTime;
      const status = rawResult.success ? 'success' : 'failure';
      this.recordActionRecord(context, toolName, params, rawResult, status, durationMs);
      return rawResult;
    } catch (e: any) {
      const durationMs = Date.now() - startTime;
      const res: ToolInvocationResult<T> = {
        success: false,
        riskLevel: risk,
        error: e.message,
        executionNode: node.getInfo(),
      };
      this.recordActionRecord(context, toolName, params, res, 'failure', durationMs);
      return res;
    }
  }

  private async dispatchToolExecution<T>(
    toolName: string,
    params: Record<string, any>,
    context: ToolExecutionContext,
    risk: RiskLevel
  ): Promise<ToolInvocationResult<T>> {
    // Dynamic MCP Tool Invocation (mcp__ prefix)
    if (toolName.startsWith('mcp__')) {
      if (!this.mcpClient) {
        throw new Error(`MCP Client is not configured in ToolGateway for '${toolName}'.`);
      }
      const parts = toolName.split('__');
      const serverName = parts[1];
      const mcpTool = parts.slice(2).join('__');
      const callRes = await this.mcpClient.callTool(serverName, mcpTool, params, context.abortSignal);
      const errText = callRes.isError
        ? (callRes.content?.map((c) => c.text).filter(Boolean).join('\n') || 'MCP tool execution error')
        : undefined;
      return {
        success: !callRes.isError,
        output: callRes.content as T,
        riskLevel: risk,
        error: errText,
      };
    }

    // Dynamic MCP Tool Invocation (mcp:call or mcp_call)
    if (MCP_CALL_ALIASES.has(toolName)) {
      if (!this.mcpClient) {
        throw new Error(`MCP Client is not configured in ToolGateway.`);
      }
      const serverName = params.serverName || params.server;
      const mcpTool = params.toolName || params.tool;
      let toolArgs = params.arguments || params.params || params.args || {};
      if (typeof toolArgs === 'string') {
        try {
          toolArgs = JSON.parse(toolArgs);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          throw new Error('Invalid JSON string passed for tool arguments: ' + message);
        }
      }
      if (!serverName || !mcpTool) {
        throw new Error(`'${toolName}' requires 'server' (or 'serverName') and 'tool' (or 'toolName') parameters.`);
      }
      const callRes = await this.mcpClient.callTool(serverName, mcpTool, toolArgs, context.abortSignal);
      const errText = callRes.isError
        ? (callRes.content?.map((c) => c.text).filter(Boolean).join('\n') || 'MCP tool execution error')
        : undefined;
      return {
        success: !callRes.isError,
        output: callRes.content as T,
        riskLevel: risk,
        error: errText,
      };
    }

    // Dynamic Custom Tool Invocation (custom__ prefix or tool__ prefix)
    if (toolName.startsWith('custom__') || toolName.startsWith('tool__')) {
      if (!this.toolEngine) {
        throw new Error('ToolEngine is not configured in ToolGateway.');
      }
      const rawCustomName = toolName.replace(/^custom__|^tool__/, '');
      const cRes = await this.toolEngine.executeCustomTool(rawCustomName, params, {
        runId: context.runId,
        agentId: context.agentId,
        channelId: context.channelId,
        projectId: context.projectId,
        worktreeRoot: context.worktreeRoot,
      });
      return {
        success: cRes.success,
        output: cRes.output as T,
        error: cRes.error,
        riskLevel: risk,
      };
    }

    // Dynamic Executable Skill Tool Invocation (skill__<name> or skill_<name>)
    if (toolName.startsWith('skill__') || toolName.startsWith('skill_')) {
      const rawSkillName = toolName.startsWith('skill__') ? toolName.slice(7) : toolName.slice(6);
      const execContext = {
        runId: context.runId,
        agentId: context.agentId,
        channelId: context.channelId,
        projectId: context.projectId,
        worktreeRoot: context.worktreeRoot,
      };
      const { scoped: backingTool, foreign: foreignTool, existingSkill } = this.resolveSkillBackingTool(
        rawSkillName,
        context.projectId
      );
      if (foreignTool) {
        return {
          success: false,
          error: `Skill '${rawSkillName}' is scoped to project '${foreignTool.projectId}' and cannot be executed from project '${context.projectId}'.`,
          riskLevel: risk,
        };
      }
      if (backingTool) {
        if (backingTool.status !== 'active') {
          return {
            success: false,
            requiresApproval: backingTool.status === 'candidate',
            error: `Tool '${backingTool.name}' is currently in '${backingTool.status}' status and cannot be executed without operator approval.`,
            riskLevel: risk,
          };
        }
        const cRes = await this.toolEngine!.executeCustomTool(backingTool.name, params, execContext);
        return {
          success: cRes.success,
          output: cRes.output as T,
          error: cRes.error,
          riskLevel: risk,
        };
      }
      if (!this.skillEngine) {
        throw new Error('SkillEngine is not configured in ToolGateway.');
      }
      if (existingSkill && existingSkill.handlerCode && existingSkill.status === 'candidate') {
        return {
          success: false,
          requiresApproval: true,
          error: `Skill '${existingSkill.name}' is currently in 'candidate' status and cannot be executed without operator approval.`,
          riskLevel: risk,
        };
      }
      const sRes = await this.skillEngine.executeSkill(rawSkillName, params, {
        agentId: context.agentId,
        runId: context.runId,
        channelId: context.channelId,
        projectId: context.projectId,
      });
      return {
        success: sRes.success,
        output: sRes.output as T,
        error: sRes.error,
        riskLevel: risk,
      };
    }

    switch (toolName) {
        // Dedicated Dynamic ToolEngine Handlers
        case 'create_tool':
        case 'createTool': {
          if (!this.toolEngine) {
            throw new Error('ToolEngine is not configured in ToolGateway.');
          }
          const res = this.toolEngine.createTool(
            {
              name: params.name,
              description: params.description,
              parametersSchema: params.parametersSchema || params.parameters,
              handlerCode: params.handlerCode || params.code,
              forceCreation: Boolean(params.forceCreation),
              rationale: params.rationale,
              projectId: context.projectId,
              agentId: context.agentId,
              runId: context.runId,
            },
            this.getToolSchemas(context.projectId)
          );

          if (res.status === 'duplicate_advisory') {
            return {
              success: false,
              output: {
                status: res.status,
                existingSimilarTool: res.existingSimilarTool,
                similarityScore: res.similarityScore,
                message: res.message,
              } as T,
              error: res.message,
              riskLevel: risk,
            };
          }

          return {
            success: res.success,
            output: res as T,
            error: res.error,
            riskLevel: risk,
          };
        }

        case 'execute_custom_tool':
        case 'executeCustomTool': {
          if (!this.toolEngine) {
            throw new Error('ToolEngine is not configured in ToolGateway.');
          }
          const targetTool = params.toolName || params.name || params.id;
          const toolArgs = params.params || params.arguments || params.input || {};
          const cRes = await this.toolEngine.executeCustomTool(targetTool, toolArgs, {
            runId: context.runId,
            agentId: context.agentId,
            channelId: context.channelId,
            projectId: context.projectId,
            worktreeRoot: context.worktreeRoot,
          });
          return {
            success: cRes.success,
            output: cRes.output as T,
            error: cRes.error,
            riskLevel: risk,
          };
        }

        case 'search_tools':
        case 'searchTools': {
          const rawQ = String(params.query || '').trim().toLowerCase();
          const tokens = rawQ.split(/\s+/).filter(Boolean);
          const allTools = this.getToolSchemas(context.projectId);
          const matched = tokens.length === 0
            ? allTools
            : allTools.filter((t) => {
                const hay = `${t.name} ${t.description}`.toLowerCase();
                return tokens.every((tok) => hay.includes(tok));
              });
          return {
            success: true,
            output: {
              query: params.query,
              matchCount: matched.length,
              tools: matched.map((m) => ({ name: m.name, description: m.description, parameters: m.parameters })),
            } as T,
            riskLevel: risk,
          };
        }

        case 'delete_custom_tool':
        case 'deleteCustomTool': {
          if (!this.toolEngine) {
            throw new Error('ToolEngine is not configured in ToolGateway.');
          }
          const toolName = params.toolName || params.name || params.id;
          const deleted = this.toolEngine.deleteTool(toolName, context.projectId);
          return {
            success: deleted,
            output: {
              toolName,
              message: deleted ? `Custom tool '${toolName}' successfully deleted.` : `Custom tool '${toolName}' not found.`,
            } as T,
            error: deleted ? undefined : `Custom tool '${toolName}' not found.`,
            riskLevel: risk,
          };
        }

        case 'execute_skill':
        case 'executeSkill': {
          if (!this.skillEngine) {
            throw new Error('SkillEngine is not configured in ToolGateway.');
          }
          const targetSkill = params.skillName || params.skillId || params.name;
          const skillArgs = params.input || params.params || params.arguments || {};
          const execContext = {
            agentId: context.agentId,
            runId: context.runId,
            channelId: context.channelId,
            projectId: context.projectId,
          };
          let resolvedSkill = targetSkill ? this.skillEngine.getSkill(String(targetSkill)) : undefined;
          if (targetSkill && this.toolEngine) {
            const { scoped: backingTool, foreign: foreignTool, existingSkill } = this.resolveSkillBackingTool(
              String(targetSkill),
              context.projectId
            );
            resolvedSkill = existingSkill ?? resolvedSkill;
            if (foreignTool) {
              return {
                success: false,
                error: `Skill '${targetSkill}' is scoped to project '${foreignTool.projectId}' and cannot be executed from project '${context.projectId}'.`,
                riskLevel: risk,
              };
            }
            if (backingTool) {
              if (backingTool.status !== 'active') {
                return {
                  success: false,
                  requiresApproval: backingTool.status === 'candidate',
                  error: `Tool '${backingTool.name}' is currently in '${backingTool.status}' status and cannot be executed without operator approval.`,
                  riskLevel: risk,
                };
              }
              const cRes = await this.toolEngine.executeCustomTool(backingTool.name, skillArgs, {
                ...execContext,
                worktreeRoot: context.worktreeRoot,
              });
              return {
                success: cRes.success,
                output: cRes.output as T,
                error: cRes.error,
                riskLevel: risk,
              };
            }
          }
          if (resolvedSkill && resolvedSkill.handlerCode && resolvedSkill.status === 'candidate') {
            return {
              success: false,
              requiresApproval: true,
              error: `Skill '${resolvedSkill.name}' is currently in 'candidate' status and cannot be executed without operator approval.`,
              riskLevel: risk,
            };
          }
          const sRes = await this.skillEngine.executeSkill(targetSkill, skillArgs, execContext);
          return {
            success: sRes.success,
            output: sRes.output as T,
            error: sRes.error,
            riskLevel: risk,
          };
        }
        // Persistent Skills & Dynamic Capability Creation
        case 'create_skill':
        case 'createSkill': {
          if (!this.skillEngine) {
            throw new Error('SkillEngine is not configured in ToolGateway.');
          }
          if (!params.name || (!params.instructions && !params.handlerCode && !params.description)) {
            throw new Error("create_skill requires 'name' and ('instructions' or 'handlerCode' or 'description')");
          }
          const hasHandlerCode = Boolean(params.handlerCode && String(params.handlerCode).trim().length > 0);
          const existedBefore = Boolean(this.skillEngine.getSkill(String(params.id || params.name)));
          const skill = this.skillEngine.createSkill({
            id: params.id,
            name: params.name,
            version: params.version,
            description: params.description || '',
            instructions: params.instructions || params.handlerCode || params.description,
            handlerCode: params.handlerCode,
            parameters: params.parameters,
            requiredTools: params.requiredTools,
            triggerPatterns: params.triggerPatterns || params.tags,
            skillType: params.skillType,
            status: hasHandlerCode ? 'candidate' : undefined,
            enabled: hasHandlerCode ? true : params.enabled,
          });
          let approvalId: string | undefined;
          let registeredStatus: string = skill.status;
          if (this.toolEngine && hasHandlerCode) {
            try {
              const toolResult = this.toolEngine.createTool(
                {
                  id: params.id,
                  name: params.name,
                  description: params.description || '',
                  parametersSchema: params.parameters,
                  handlerCode: params.handlerCode,
                  projectId: context.projectId,
                  agentId: context.agentId,
                  runId: context.runId,
                  forceCreation: true,
                  requireApproval: true,
                },
                this.getToolSchemas(context.projectId)
              );
              if (toolResult && toolResult.success === false) {
                if (!existedBefore) {
                  try { this.skillEngine.deleteSkill(skill.id); } catch {}
                }
                return {
                  success: false,
                  error: 'Failed to register skill in ToolEngine: ' + (toolResult.error || toolResult.message || toolResult.status),
                  riskLevel: risk,
                };
              }
              approvalId = toolResult?.approvalId;
              registeredStatus = toolResult?.tool?.status || 'candidate';
            } catch (err: unknown) {
              if (!existedBefore) {
                try { this.skillEngine.deleteSkill(skill.id); } catch {}
              }
              const message = err instanceof Error ? err.message : String(err);
              return {
                success: false,
                error: 'Failed to register skill in ToolEngine: ' + message,
                riskLevel: risk,
              };
            }
          }
          return {
            success: true,
            ...(hasHandlerCode ? { requiresApproval: true } : {}),
            output: {
              skillId: skill.id,
              name: skill.name,
              version: skill.version,
              status: registeredStatus,
              ...(approvalId ? { approvalId } : {}),
              ...(hasHandlerCode ? { requiresApproval: true } : {}),
              message: hasHandlerCode
                ? `Skill '${skill.name}' registered in '${registeredStatus}' status and requires operator approval before execution.`
                : `Skill '${skill.name}' successfully created and persisted to SQLite and disk (.kin/skills/${skill.name.toLowerCase()}/).`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'import_skill':
        case 'importSkill': {
          if (!this.skillEngine) {
            throw new Error('SkillEngine is not configured in ToolGateway.');
          }
          if (params.directoryPath || params.dirPath || params.path || params.directory || params.dir) {
            const rawPath = params.directoryPath || params.dirPath || params.path || params.directory || params.dir;
            let targetDir = path.isAbsolute(rawPath)
              ? rawPath
              : path.resolve(context.worktreeRoot, rawPath);
            if (!fs.existsSync(targetDir)) {
              const cwdResolved = path.resolve(process.cwd(), rawPath);
              if (fs.existsSync(cwdResolved)) {
                targetDir = cwdResolved;
              } else {
                const parentResolved = path.resolve(process.cwd(), '..', rawPath);
                if (fs.existsSync(parentResolved)) {
                  targetDir = parentResolved;
                }
              }
            }
            const result = this.skillEngine.importSkillDirectory(targetDir);
            return {
              success: true,
              output: {
                importedCount: result.imported,
                skills: result.skills.map((s) => ({ id: s.id, name: s.name })),
                message: `Successfully imported ${result.imported} skill(s) from directory '${targetDir}'.`,
              } as T,
              riskLevel: risk,
            };
          } else if (params.bundleJson || params.bundle || params.skill) {
            const payload = params.bundleJson || params.bundle || params.skill;
            const result = this.skillEngine.importSkillBundle(payload);
            return {
              success: true,
              output: {
                importedCount: result.imported,
                skills: result.skills.map((s) => ({ id: s.id, name: s.name })),
                message: `Successfully imported ${result.imported} skill(s) into persistent storage.`,
              } as T,
              riskLevel: risk,
            };
          } else {
            throw new Error("import_skill requires either 'directoryPath' or 'bundleJson'");
          }
        }

        case 'delete_skill':
        case 'deleteSkill':
        case 'dispose_tool':
        case 'disposeTool': {
          if (!this.skillEngine) {
            throw new Error('SkillEngine is not configured in ToolGateway.');
          }
          const rawTarget = params.skillId || params.toolName || params.skillName || params.name || params.id || params.tool || params.target;
          if (!rawTarget || typeof rawTarget !== 'string') {
            throw new Error("delete_skill / dispose_tool requires 'skillId', 'toolName', or 'name'.");
          }
          const trimmed = rawTarget.trim();
          const normalized = trimmed.replace(/^skill[-_]{1,2}/, '').trim();
          const targetSkill = this.skillEngine.getSkill(trimmed) || this.skillEngine.getSkill(normalized);
          if (!targetSkill) {
            const targetCustomTool = this.toolEngine?.getTool(trimmed) || this.toolEngine?.getTool(normalized);
            if (targetCustomTool) {
              const deleted = this.toolEngine!.deleteTool(targetCustomTool.id);
              return {
                success: deleted,
                output: {
                  skillId: targetCustomTool.id,
                  name: targetCustomTool.name,
                  message: `Disposable tool '${targetCustomTool.name}' successfully deleted/disposed.`,
                } as T,
                riskLevel: risk,
              };
            }
            return {
              success: false,
              error: `Skill or disposable tool '${rawTarget}' not found.`,
              riskLevel: risk,
            };
          }
          if (targetSkill.isBuiltIn) {
            throw new Error(`Cannot delete or dispose built-in system skill '${targetSkill.name}'.`);
          }
          const deleted = this.skillEngine.deleteSkill(targetSkill.id);
          return {
            success: deleted,
            output: {
              skillId: targetSkill.id,
              name: targetSkill.name,
              message: `Skill / disposable tool '${targetSkill.name}' successfully deleted/disposed.`,
            } as T,
            riskLevel: risk,
          };
        }

        // Spilled Output Reader
        case 'read_spill':
        case 'readSpill': {
          const hashOrFileName = params.hash || params.hashOrFileName || params.fileName || params.file;
          if (!hashOrFileName) throw new Error("read_spill requires 'hash' or 'fileName' parameter");
          const offset = typeof params.offset === 'number' ? params.offset : 0;
          const limit = typeof params.limit === 'number' ? params.limit : 4000;
          const outputSpiller = new OutputSpiller();
          const fullContent = outputSpiller.readSpillFile(hashOrFileName);
          const sliced = fullContent.slice(offset, offset + limit);
          return {
            success: true,
            output: {
              content: sliced,
              offset,
              length: sliced.length,
              totalBytes: Buffer.byteLength(fullContent, 'utf-8'),
              hasMore: offset + sliced.length < fullContent.length,
            } as T,
            riskLevel: risk,
          };
        }

        // Filesystem & Shell
        case 'readFile': {
          const targetPath = params.filePath || params.path;
          if (!targetPath) throw new Error("readFile requires 'filePath' or 'path' parameter");
          const content = await this.handleReadFile(targetPath, context.worktreeRoot, params.maxBytes ?? (2 * 1024 * 1024), context);
          return { success: true, output: content as T, riskLevel: risk };
        }

        case 'writeFile': {
          const targetPath = params.filePath || params.path;
          if (!targetPath) throw new Error("writeFile requires 'filePath' or 'path' parameter");
          const encoding = params.encoding === 'base64' ? 'base64' : 'utf-8';
          await this.handleWriteFile(targetPath, params.content, context.worktreeRoot, encoding, context);
          const bytesWritten = typeof params.content === 'string'
            ? Buffer.byteLength(params.content, encoding)
            : Buffer.isBuffer(params.content) ? params.content.length : 0;
          const absWritten = this.resolveJailedPath(targetPath, context.worktreeRoot);
          const lspCheck = await LspManager.getInstance().getDiagnosticsForFile(absWritten, context.worktreeRoot);
          return {
            success: true,
            output: {
              bytesWritten,
              ...(lspCheck.diagnostics.length > 0 ? { diagnostics: lspCheck.diagnostics } : {}),
            } as T,
            riskLevel: risk,
          };
        }

        case 'workspace_tree':
        case 'workspaceTree':
        case 'tree':
        case 'list_directory':
        case 'listDirectory': {
          const targetDir = params.dirPath || params.path || '.';
          const entries = await this.handleListDirectory(targetDir, context.worktreeRoot);
          return { success: true, output: entries as T, riskLevel: risk };
        }

        case 'executeShell': {
          let releaseSlot: (() => void) | undefined;
          if (this.computerSupervisor) {
            releaseSlot = await this.computerSupervisor.acquireShellSlot(params.timeoutMs ?? 60000);
          }
          let projectRoot = params.projectRoot;
          if (!projectRoot && context.projectId && this.db) {
            try {
              const proj = this.db.queryOne<{ repo_path: string }>(
                'SELECT repo_path FROM projects WHERE id = ?',
                context.projectId
              );
              if (proj?.repo_path) {
                projectRoot = proj.repo_path;
              }
            } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
          }
          if (!projectRoot && context.worktreeRoot.includes('.kin')) {
            const kinIndex = context.worktreeRoot.indexOf(path.join('.kin', 'worktrees'));
            if (kinIndex !== -1) {
              projectRoot = context.worktreeRoot.substring(0, kinIndex).replace(/[\\/]$/, '');
            }
          }
          try {
            const shellResult = await this.handleExecuteShell(
              params.command,
              context.worktreeRoot,
              params.timeoutMs ?? 120000,
              context.abortSignal,
              projectRoot
            );
            return { success: true, output: shellResult as T, riskLevel: risk };
          } finally {
            if (releaseSlot) releaseSlot();
          }
        }

        case 'execute_code': {
          const code = String(params.code || params.script || '');
          if (!code.trim()) throw new Error("execute_code requires 'code' parameter");
          const { runQuickJSWorker } = await import('./worker_quickjs.js');
          const res = await runQuickJSWorker({
            handlerCode: code,
            params: params.params || {},
            context: { agentId: context.agentId, projectId: context.projectId, channelId: context.channelId },
            timeoutMs: typeof params.timeoutMs === 'number' ? params.timeoutMs : 15000,
            maxMemoryMb: 64,
            enableCallTool: true,
            onToolCall: async (name, args) => {
              if (name === 'execute_code') {
                throw new Error('Recursive execute_code calls are not permitted.');
              }
              const nested = await this.executeTool(name, args, { ...context, stepKey: undefined });
              if (!nested.success) {
                throw new Error(nested.error || `Tool '${name}' failed`);
              }
              return nested.output;
            },
          });
          if (!res.success) {
            return { success: false, error: res.error || 'execute_code failed', riskLevel: risk };
          }
          return { success: true, output: { result: res.output, logs: res.logs || [] } as T, riskLevel: risk };
        }

        // Timed Autonomy & Self-Awakening Scheduler
        case 'schedule': {
          if (!this.scheduler) {
            throw new Error('Scheduler service is not configured in ToolGateway.');
          }
          const projectId = params.projectId || context.projectId || 'proj-kin';
          const channelId = params.channelId || context.channelId || 'general';
          const targetAgentId = params.targetAgentId || context.agentId;
          const prompt = params.prompt || 'Resume scheduled task';

          if (params.type === 'cron' && params.cronExpression) {
            const sched = this.scheduler.createCronSchedule({
              projectId,
              channelId,
              targetAgentId,
              prompt,
              cronExpression: params.cronExpression,
              maxIterations: params.maxIterations,
            });
            return {
              success: true,
              output: {
                scheduleId: sched.id,
                type: 'cron',
                nextRunAt: new Date(sched.nextRunAt).toISOString(),
                prompt: sched.prompt,
                message: `Recurring cron schedule registered (${sched.cronExpression}). The system will automatically wake @${targetAgentId} to execute when triggered without active CPU polling.`,
              } as T,
              riskLevel: risk,
            };
          } else {
            const durationSeconds = Math.max(1, Number(params.durationSeconds) || 60);
            const sched = this.scheduler.createOneShotTimer({
              projectId,
              channelId,
              targetAgentId,
              prompt,
              durationSeconds,
              timerCondition: params.timerCondition || 'never',
            });
            return {
              success: true,
              output: {
                scheduleId: sched.id,
                type: 'one_shot',
                durationSeconds,
                firesAt: new Date(sched.nextRunAt).toISOString(),
                prompt: sched.prompt,
                message: `One-shot timer registered for ${durationSeconds} seconds. The agent can safely end turn / sleep now; the scheduler will wake the agent automatically when the timer expires.`,
              } as T,
              riskLevel: risk,
            };
          }
        }

        case 'cancelSchedule': {
          if (!this.scheduler) throw new Error('Scheduler service is not configured in ToolGateway.');
          const cancelled = this.scheduler.cancelSchedule(params.scheduleId);
          return {
            success: cancelled,
            output: { scheduleId: params.scheduleId, cancelled } as T,
            error: cancelled ? undefined : `Schedule '${params.scheduleId}' not found or already completed/cancelled.`,
            riskLevel: risk,
          };
        }

        case 'listSchedules': {
          if (!this.scheduler) throw new Error('Scheduler service is not configured in ToolGateway.');
          const projectId = params.projectId || context.projectId || 'proj-kin';
          const schedules = this.scheduler.getActiveSchedules(projectId);
          return {
            success: true,
            output: schedules as T,
            riskLevel: risk,
          };
        }

        // Unified Computer Use Capability (First-class Desktop GUI Automation)
        case 'computer': {
          if (context.abortSignal?.aborted) {
            return {
              success: false,
              error: 'Desktop execution cancelled by operator via AbortSignal.',
              riskLevel: risk,
            };
          }
          const action = params.action;
          switch (action) {
            case 'screenshot': {
              const res = await this.desktopController.captureScreen(params, context.abortSignal);
              return { success: true, output: res as T, riskLevel: risk };
            }
            case 'mouse_move':
            case 'move': {
              return this.executeWithDesktopLock(context, async () => {
                const coords = params.coordinate || [params.x, params.y];
                const x = coords[0] ?? params.x;
                const y = coords[1] ?? params.y;
                const res = await this.desktopController.mouseMove(x, y, { abortSignal: context.abortSignal });
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'left_click':
            case 'click':
            case 'mouse_click': {
              return this.executeWithDesktopLock(context, async () => {
                let x = params.x;
                let y = params.y;
                if (params.coordinate && Array.isArray(params.coordinate)) {
                  x = params.coordinate[0];
                  y = params.coordinate[1];
                }
                const res = await this.desktopController.mouseClick(x, y, {
                  button: params.button || 'left',
                  doubleClick: false,
                  abortSignal: context.abortSignal,
                });
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'right_click': {
              return this.executeWithDesktopLock(context, async () => {
                let x = params.x;
                let y = params.y;
                if (params.coordinate && Array.isArray(params.coordinate)) {
                  x = params.coordinate[0];
                  y = params.coordinate[1];
                }
                const res = await this.desktopController.mouseClick(x, y, {
                  button: 'right',
                  doubleClick: false,
                  abortSignal: context.abortSignal,
                });
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'double_click': {
              return this.executeWithDesktopLock(context, async () => {
                let x = params.x;
                let y = params.y;
                if (params.coordinate && Array.isArray(params.coordinate)) {
                  x = params.coordinate[0];
                  y = params.coordinate[1];
                }
                const res = await this.desktopController.mouseClick(x, y, {
                  button: 'left',
                  doubleClick: true,
                  abortSignal: context.abortSignal,
                });
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'type': {
              return this.executeWithDesktopLock(context, async () => {
                const res = await this.desktopController.typeText(params.text || '', context.abortSignal);
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'key':
            case 'send_key': {
              return this.executeWithDesktopLock(context, async () => {
                const res = await this.desktopController.sendKey(params.key, params.modifiers || [], context.abortSignal);
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'list_windows': {
              const windows = await this.desktopController.listWindows();
              return { success: true, output: windows as T, riskLevel: risk };
            }
            case 'focus_window': {
              const target = params.title ?? params.pid ?? params.windowTitle ?? '';
              const res = await this.desktopController.focusWindow(target, context.abortSignal);
              return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
            }
            case 'close_window': {
              const target = params.title ?? params.pid ?? params.windowTitle ?? '';
              const res = await this.desktopController.closeWindow(target, context.abortSignal);
              return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
            }
            case 'inspect_ui': {
              const res = await this.desktopController.inspectUiTree(params.maxNodes || 40, context.abortSignal);
              return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
            }
            case 'scroll': {
              return this.executeWithDesktopLock(context, async () => {
                const res = await this.desktopController.scroll(params.deltaY ?? 0, params.deltaX ?? 0, context.abortSignal);
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'drag': {
              return this.executeWithDesktopLock(context, async () => {
                const res = await this.desktopController.drag(params.fromX, params.fromY, params.toX, params.toY, context.abortSignal);
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'cursor_position': {
              const res = await this.desktopController.getCursorPosition(context.abortSignal);
              return {
                success: res.success,
                output: (res.details || res) as T,
                error: res.error,
                riskLevel: risk,
              };
            }
        default:
              throw new Error(`Unsupported computer action: '${action}'. Expected: screenshot, mouse_move, left_click, mouse_click, right_click, double_click, type, key, send_key, list_windows, focus_window, close_window, inspect_ui, scroll, drag, cursor_position.`);
          }
        }

        // Unified Application Control Capability (VS Code, WhatsApp, Browsers, etc.)
        case 'application': {
          if (context.abortSignal?.aborted) {
            return {
              success: false,
              error: 'Application execution cancelled by operator via AbortSignal.',
              riskLevel: risk,
            };
          }
          const action = params.action || 'list';
          switch (action) {
            case 'list':
            case 'discover': {
              const res = await this.desktopController.discoverInstalledApps();
              return { success: true, output: res as T, riskLevel: risk };
            }
            case 'launch':
            case 'open': {
              return this.executeWithDesktopLock(context, async () => {
                const appName = params.name || params.appNameOrPath || params.appName;
                const res = await this.desktopController.launchApp(appName, params.args || []);
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'list_windows': {
              const res = await this.desktopController.listWindows(params.forceRefresh);
              return { success: true, output: res as T, riskLevel: risk };
            }
            case 'focus': {
              return this.executeWithDesktopLock(context, async () => {
                const target = params.target || params.titleOrPid || params.title || params.pid;
                const res = await this.desktopController.focusWindow(target, context.abortSignal);
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
            case 'close': {
              return this.executeWithDesktopLock(context, async () => {
                const target = params.target || params.titleOrPid || params.title || params.pid;
                const res = await this.desktopController.closeWindow(target, context.abortSignal);
                return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
              });
            }
        default:
              throw new Error(`Unsupported application action: '${action}'. Expected: list, launch, list_windows, focus, close.`);
          }
        }

        // Unified Persistent Browser Automation Capability
        case 'browser': {
          if (context.abortSignal?.aborted) {
            return {
              success: false,
              error: 'Browser execution cancelled by operator via AbortSignal.',
              riskLevel: risk,
            };
          }
          const bc = await this.getEffectiveBrowserController(context);
          const action = params.action || 'navigate';
          switch (action) {
            case 'navigate':
            case 'goto': {
              const allowLocal = Boolean(context.allowedCapabilities?.includes('browser:local_files'));
              const res = await bc.navigate(params.url, { allowLocalFileNavigation: allowLocal });
              return { success: true, output: res as T, riskLevel: risk };
            }
            case 'click': {
              const target = params.selector || (params.x !== undefined && params.y !== undefined ? { x: params.x, y: params.y } : undefined);
              if (!target) throw new Error('browser action click requires selector or coordinates (x, y)');
              const res = await bc.click(target);
              return { success: res.success, output: res as T, riskLevel: risk };
            }
            case 'type': {
              const res = await bc.type(params.selector, params.text, { clear: params.clear });
              return { success: res.success, output: res as T, riskLevel: risk };
            }
            case 'inspect': {
              const res = await bc.inspect(params.selector);
              return { success: true, output: res as T, riskLevel: risk };
            }
            case 'screenshot': {
              const res = await bc.screenshot();
              return { success: true, output: res as T, riskLevel: risk };
            }
            case 'evaluate': {
              const res = await bc.evaluate(params.script);
              return { success: true, output: res as T, riskLevel: risk };
            }
            case 'step': {
              const inferredAction =
                params.stepAction ||
                (params.action && params.action !== 'step' ? params.action : undefined) ||
                (params.url ? 'navigate' : params.script ? 'evaluate' : params.text ? 'type' : (params.selector || params.coordinates) ? 'click' : undefined);
              if (!inferredAction) {
                throw new Error("browser action='step' requires 'stepAction' (e.g. navigate, click, type, screenshot, evaluate, extract).");
              }
              const stepAction: WebStepAction = {
                action: inferredAction,
                url: params.url,
                selector: params.selector,
                text: params.text,
                script: params.script,
                coordinates: params.coordinates,
              };
              const res = await bc.executeStep(stepAction, context.abortSignal);
              return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
            }
            case 'close': {
              await bc.close();
              return { success: true, output: { closed: true } as T, riskLevel: risk };
            }
            case 'status': {
              const status = bc.getStatus();
              return { success: true, output: status as T, riskLevel: risk };
            }
        default:
              throw new Error(`Unsupported browser action: '${action}'. Expected: navigate, click, type, inspect, screenshot, evaluate, step, close, status.`);
          }
        }

        // Desktop GUI Control & Application Discovery
        case 'desktopScreenshot': {
          const res = await this.desktopController.captureScreen(params, context.abortSignal);
          return { success: true, output: res as T, riskLevel: risk };
        }

        case 'desktopDiscoverApps': {
          const res = await this.desktopController.discoverInstalledApps();
          return { success: true, output: res as T, riskLevel: risk };
        }

        case 'desktopLaunchApp': {
          return this.executeWithDesktopLock(context, async () => {
            const res = await this.desktopController.launchApp(params.appNameOrPath || params.name, params.args || []);
            return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
          });
        }

        case 'desktopListWindows': {
          const res = await this.desktopController.listWindows();
          return { success: true, output: res as T, riskLevel: risk };
        }

        case 'desktopFocusWindow': {
          return this.executeWithDesktopLock(context, async () => {
            const res = await this.desktopController.focusWindow(params.titleOrPid);
            return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
          });
        }

        case 'desktopCloseWindow': {
          return this.executeWithDesktopLock(context, async () => {
            const res = await this.desktopController.closeWindow(params.titleOrPid);
            return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
          });
        }

        case 'desktopMouseMove': {
          return this.executeWithDesktopLock(context, async () => {
            const res = await this.desktopController.mouseMove(params.x, params.y);
            return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
          });
        }

        case 'desktopMouseClick': {
          return this.executeWithDesktopLock(context, async () => {
            const res = await this.desktopController.mouseClick(params.x, params.y, {
              button: params.button,
              doubleClick: params.doubleClick,
            });
            return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
          });
        }

        case 'desktopType': {
          return this.executeWithDesktopLock(context, async () => {
            const res = await this.desktopController.typeText(params.text);
            return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
          });
        }

        case 'desktopSendKey': {
          return this.executeWithDesktopLock(context, async () => {
            const res = await this.desktopController.sendKey(params.key, params.modifiers || []);
            return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
          });
        }

        // Persistent Controllable Browser Sessions
        case 'browserNavigate': {
          const bc = await this.getEffectiveBrowserController(context);
          const allowLocal = Boolean(context.allowedCapabilities?.includes('browser:local_files'));
          const res = await bc.navigate(params.url, { allowLocalFileNavigation: allowLocal });
          return { success: true, output: res as T, riskLevel: risk };
        }

        case 'browserClick': {
          const target = params.selector || (params.x !== undefined && params.y !== undefined ? { x: params.x, y: params.y } : undefined);
          if (!target) throw new Error('browserClick requires selector or coordinates (x, y)');
          const bc = await this.getEffectiveBrowserController(context);
          const res = await bc.click(target);
          return { success: res.success, output: res as T, riskLevel: risk };
        }

        case 'browserType': {
          const bc = await this.getEffectiveBrowserController(context);
          const res = await bc.type(params.selector, params.text, { clear: params.clear });
          return { success: res.success, output: res as T, riskLevel: risk };
        }

        case 'browserInspect': {
          const bc = await this.getEffectiveBrowserController(context);
          const res = await bc.inspect(params.selector);
          return { success: true, output: res as T, riskLevel: risk };
        }

        case 'browserScreenshot': {
          const bc = await this.getEffectiveBrowserController(context);
          const res = await bc.screenshot();
          return { success: true, output: res as T, riskLevel: risk };
        }

        case 'browserEvaluate': {
          const bc = await this.getEffectiveBrowserController(context);
          const res = await bc.evaluate(params.script);
          return { success: true, output: res as T, riskLevel: risk };
        }

        case 'browserStep': {
          const stepAction: WebStepAction = {
            action: params.action,
            url: params.url,
            selector: params.selector,
            text: params.text,
            script: params.script,
            coordinates: params.coordinates,
          };
          const bc = await this.getEffectiveBrowserController(context);
          const res = await bc.executeStep(stepAction);
          return { success: res.success, output: res as T, error: res.error, riskLevel: risk };
        }

        case 'browserClose': {
          const bc = await this.getEffectiveBrowserController(context);
          await bc.close();
          return { success: true, output: { closed: true } as T, riskLevel: risk };
        }

        case 'fetchUrl':
        case 'fetch_url': {
          const urlStr = params.url || params.targetUrl || params.endpoint;
          if (!urlStr || typeof urlStr !== 'string') {
            throw new Error("fetchUrl requires a valid 'url' parameter");
          }
          let parsed: URL;
          try {
            parsed = new URL(urlStr);
          } catch {
            throw new Error(`Invalid URL: '${urlStr}'`);
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`Unsupported protocol '${parsed.protocol}'. Only http: and https: are allowed.`);
          }

          // SSRF Protection: Prevent accessing loopback and private intranet addresses
          const allowPrivate = this.allowPrivateNetworkInTests === true && params.allowPrivateNetwork === true;
          const verifyStaticSafeUrl = (targetUrl: URL): { safe: boolean; error?: string } => {
            const host = targetUrl.hostname;
            if (ToolGateway.isMetadataService(host)) {
              return { safe: false, error: `SSRF_BLOCKED: Outbound request to cloud metadata service '${host}' is prohibited.` };
            }
            if (!allowPrivate && ToolGateway.isPrivateOrLoopback(host)) {
              return { safe: false, error: `SSRF_BLOCKED: Outbound request to private/loopback network address '${host}' is prohibited.` };
            }
            return { safe: true };
          };
          const verifyDnsSafeUrl = async (targetUrl: URL): Promise<{ safe: boolean; error?: string }> => {
            const host = targetUrl.hostname;
            try {
              const addresses = await dns.promises.lookup(host, { all: true });
              for (const addr of addresses) {
                if (ToolGateway.isMetadataService(addr.address)) {
                  return { safe: false, error: `SSRF_BLOCKED: Destination '${host}' resolves to cloud metadata IP '${addr.address}'.` };
                }
                if (!allowPrivate && ToolGateway.isPrivateOrLoopback(addr.address)) {
                  return { safe: false, error: `SSRF_BLOCKED: Destination '${host}' resolves to private/loopback IP '${addr.address}'.` };
                }
              }
            } catch (dnsErr: unknown) {
              if (!allowPrivate) {
                const message = dnsErr instanceof Error ? dnsErr.message : String(dnsErr);
                return { safe: false, error: 'SSRF_BLOCKED: DNS resolution failed or timed out: ' + message };
              }
            }
            return { safe: true };
          };

          const method = (params.method || 'GET').toUpperCase();
          const maxBytes = Math.min(Math.max(1024, typeof params.maxBytes === 'number' ? params.maxBytes : 100000), 5 * 1024 * 1024);

          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 15000);
          try {
            let currentUrl = parsed;
            let redirectCount = 0;
            const maxRedirects = 5;
            let res: Response;

            while (true) {
              const staticCheck = verifyStaticSafeUrl(currentUrl);
              if (!staticCheck.safe) {
                clearTimeout(timeout);
                return {
                  success: false,
                  error: staticCheck.error,
                  riskLevel: risk,
                };
              }
              try {
                assertEgressAllowed(currentUrl.toString(), 'webFetch', this.egressConsentResolver);
              } catch (egressErr: any) {
                clearTimeout(timeout);
                return {
                  success: false,
                  error: egressErr?.message || String(egressErr),
                  riskLevel: risk,
                };
              }
              const dnsCheck = await verifyDnsSafeUrl(currentUrl);
              if (!dnsCheck.safe) {
                clearTimeout(timeout);
                return {
                  success: false,
                  error: dnsCheck.error,
                  riskLevel: risk,
                };
              }

              res = await fetch(currentUrl.toString(), {
                method: redirectCount === 0 ? method : 'GET',
                headers: {
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KIN-Agent/1.0',
                  ...(params.headers || {}),
                },
                body: (method === 'POST' && redirectCount === 0) ? params.body : undefined,
                signal: controller.signal,
                redirect: 'manual',
              });

              if ([301, 302, 303, 307, 308].includes(res.status)) {
                const location = res.headers.get('location');
                if (!location) break;
                redirectCount++;
                if (redirectCount > maxRedirects) {
                  clearTimeout(timeout);
                  return {
                    success: false,
                    error: 'SSRF_BLOCKED: Exceeded maximum allowed redirects in fetchUrl (limit: 5)',
                    riskLevel: risk,
                  };
                }
                currentUrl = new URL(location, currentUrl);
                continue;
              }
              break;
            }

            clearTimeout(timeout);
            const status = res.status;
            const contentType = res.headers.get('content-type') || '';
            const text = await res.text();
            const truncated = text.length > maxBytes ? text.slice(0, maxBytes) + '\n...[TRUNCATED]' : text;
            return {
              success: res.ok,
              output: {
                status,
                contentType,
                content: truncated,
                bytes: text.length,
              } as T,
              riskLevel: risk,
            };
          } catch (err: any) {
            clearTimeout(timeout);
            return {
              success: false,
              error: `fetchUrl failed: ${err.message || String(err)}`,
              riskLevel: risk,
            };
          }
        }

        case 'webSearch':
        case 'web_search': {
          const query = params.query || params.q;
          if (!query || typeof query !== 'string') {
            throw new Error("webSearch requires a 'query' parameter");
          }
          const maxResults = typeof params.maxResults === 'number' ? params.maxResults : 5;
          const apiUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`;
          const htmlSearchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
          try {
            assertEgressAllowed(apiUrl, 'webSearch', this.egressConsentResolver);
          } catch (egressErr: any) {
            return {
              success: false,
              output: {
                query,
                results: [],
                error: egressErr?.message || String(egressErr),
              } as T,
              error: egressErr?.message || String(egressErr),
              riskLevel: risk,
            };
          }
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 12000);
          try {
            const res = await fetch(apiUrl, {
              headers: { 'User-Agent': 'KIN-Agent/1.0' },
              signal: controller.signal,
            });
            clearTimeout(timeout);
            const data = (await res.json()) as any;
            const results: Array<{ title: string; url: string; snippet: string }> = [];
            if (data.AbstractText) {
              results.push({
                title: data.Heading || query,
                url: data.AbstractURL || '',
                snippet: data.AbstractText,
              });
            }
            if (Array.isArray(data.RelatedTopics)) {
              for (const topic of data.RelatedTopics) {
                if (topic.Text && topic.FirstURL) {
                  results.push({
                    title: topic.Text.slice(0, 60),
                    url: topic.FirstURL,
                    snippet: topic.Text,
                  });
                } else if (Array.isArray(topic.Topics)) {
                  for (const sub of topic.Topics) {
                    if (sub.Text && sub.FirstURL) {
                      results.push({
                        title: sub.Text.slice(0, 60),
                        url: sub.FirstURL,
                        snippet: sub.Text,
                      });
                    }
                  }
                }
                if (results.length >= maxResults) break;
              }
            }

            if (results.length === 0) {
              assertEgressAllowed(htmlSearchUrl, 'webSearch', this.egressConsentResolver);
              const fallbackController = new AbortController();
              const fallbackTimeout = setTimeout(() => fallbackController.abort(), 10000);
              try {
                const htmlRes = await fetch(htmlSearchUrl, {
                  headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                  },
                  signal: fallbackController.signal,
                });
                clearTimeout(fallbackTimeout);
                if (htmlRes.ok) {
                  const htmlText = await htmlRes.text();
                  const matches = Array.from(htmlText.matchAll(/<h2 class="result__title">[\s\S]*?<a class="result__url" href="([^"]+)">([\s\S]*?)<\/a>[\s\S]*?<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g));
                  for (const m of matches.slice(0, maxResults)) {
                    let rawHref = m[1].trim();
                    if (rawHref.includes('uddg=')) {
                      const uddgMatch = rawHref.match(/uddg=([^&]+)/);
                      if (uddgMatch) {
                        try {
                          rawHref = decodeURIComponent(uddgMatch[1]);
                        } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
                      }
                    }
                    results.push({
                      url: rawHref,
                      title: m[2].replace(/<[^>]+>/g, '').trim(),
                      snippet: m[3].replace(/<[^>]+>/g, '').trim(),
                    });
                  }
                }
              } catch (err) {
                console.debug('[ToolGateway] HTML parsing error in webSearch fallback:', err);
                clearTimeout(fallbackTimeout);
              }
            }

            return {
              success: true,
              output: {
                query,
                results: results.slice(0, maxResults),
              } as T,
              riskLevel: risk,
            };
          } catch (err: any) {
            clearTimeout(timeout);
            return {
              success: false,
              output: {
                query,
                results: [],
                error: err.message || String(err),
              } as T,
              error: `webSearch failed: ${err.message || String(err)}`,
              riskLevel: risk,
            };
          }
        }

        case 'sendExternalMessage':
        case 'send_external_message':
        case 'sendWebhookMessage':
        case 'send_webhook_message': {
          const rawUrl = params.url || params.targetUrl || params.webhookUrl;
          const message = params.message || params.content || params.text;
          const platform = String(params.platform || '').toLowerCase();
          const title = params.title || '';
          if (!rawUrl || typeof rawUrl !== 'string') {
            throw new Error("sendExternalMessage requires a 'url' parameter");
          }
          if (!message || typeof message !== 'string') {
            throw new Error("sendExternalMessage requires a 'message' parameter");
          }
          let parsed: URL;
          try {
            parsed = new URL(rawUrl.trim());
          } catch {
            throw new Error(`Invalid URL '${rawUrl}'`);
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`Unsupported protocol '${parsed.protocol}'. Only http and https are allowed.`);
          }
          const hostname = parsed.hostname;
          const allowPrivate = this.allowPrivateNetworkInTests === true && params.allowPrivateNetwork === true;
          if (ToolGateway.isMetadataService(hostname)) {
            return {
              success: false,
              error: `SSRF_BLOCKED: Outbound request to cloud metadata service '${hostname}' is prohibited.`,
              riskLevel: risk,
            };
          }
          if (!allowPrivate && ToolGateway.isSsrfTarget(hostname)) {
            return {
              success: false,
              error: `SSRF_BLOCKED: Outbound request to private/loopback network address '${hostname}' is prohibited.`,
              riskLevel: risk,
            };
          }
          try {
            assertEgressAllowed(parsed.toString(), 'externalMessage', this.egressConsentResolver);
          } catch (egressErr: any) {
            return {
              success: false,
              error: egressErr?.message || String(egressErr),
              riskLevel: risk,
            };
          }
          if (!allowPrivate) {
            try {
              const addresses = await dns.promises.lookup(hostname, { all: true });
              for (const addr of addresses) {
                if (ToolGateway.isMetadataService(addr.address) || ToolGateway.isSsrfTarget(addr.address)) {
                  return {
                    success: false,
                    error: `SSRF_BLOCKED: Destination '${hostname}' resolves to private/metadata IP '${addr.address}'.`,
                    riskLevel: risk,
                  };
                }
              }
            } catch (dnsErr: unknown) {
              const msg = dnsErr instanceof Error ? dnsErr.message : String(dnsErr);
              return {
                success: false,
                error: `SSRF_BLOCKED: DNS resolution failed for '${hostname}': ${msg}`,
                riskLevel: risk,
              };
            }
          }

          let payload: Record<string, any> = {};
          if (platform === 'discord' || rawUrl.includes('discord.com/api/webhooks')) {
            const truncated = message.slice(0, 1990);
            payload = { content: truncated };
            if (title) {
              payload.embeds = [{ title: title.slice(0, 256), description: message.slice(0, 4000), color: 0x5865F2 }];
            }
          } else if (platform === 'slack' || rawUrl.includes('hooks.slack.com')) {
            const truncated = message.slice(0, 39000);
            payload = {
              text: title ? `*${title}*\n${truncated}` : truncated,
              channel: params.channel || params.channelId || undefined,
            };
          } else if (platform === 'telegram' || rawUrl.includes('api.telegram.org')) {
            const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const safeTitle = title ? `<b>${escapeHtml(title.slice(0, 256))}</b>\n` : '';
            const safeMsg = escapeHtml(message.slice(0, 3800));
            payload = {
              chat_id: params.chatId || params.chat_id || params.channelId || params.channel_id || params.to || undefined,
              text: safeTitle + safeMsg,
              parse_mode: 'HTML',
            };
          } else {
            payload = {
              message: message.slice(0, 65536),
              title: title || undefined,
              timestamp: new Date().toISOString(),
              ...(params.extraPayload && typeof params.extraPayload === 'object' ? params.extraPayload : {}),
            };
          }

          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 12000);
          try {
            const res = await fetch(parsed.toString(), {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'KIN-Agent/1.0',
                ...(params.headers || {}),
              },
              body: JSON.stringify(payload),
              signal: controller.signal,
              redirect: 'manual',
            });
            clearTimeout(timeout);
            if ([301, 302, 303, 307, 308].includes(res.status)) {
              return {
                success: false,
                error: `SSRF_BLOCKED: Outbound webhook redirect (${res.status}) is prohibited in sendExternalMessage.`,
                riskLevel: risk,
              };
            }
            const status = res.status;
            const respText = await res.text().catch(() => '');
            return {
              success: res.ok,
              output: {
                dispatched: res.ok,
                status,
                platform: platform || (rawUrl.includes('discord') ? 'discord' : rawUrl.includes('slack') ? 'slack' : rawUrl.includes('telegram') ? 'telegram' : 'generic'),
                message: res.ok ? `Message dispatched successfully (${status}).` : `HTTP ${status}: ${respText}`,
              } as T,
              error: res.ok ? undefined : `External messaging HTTP ${status}: ${respText}`,
              riskLevel: risk,
            };
          } catch (err: any) {
            clearTimeout(timeout);
            return {
              success: false,
              error: `sendExternalMessage failed: ${err.message || String(err)}`,
              riskLevel: risk,
            };
          }
        }

        case 'delegateToAgent':
        case 'delegate_to_agent':
        case 'coordinateWithAgent':
        case 'coordinate_with_agent':
        case 'delegateTask':
        case 'delegate': {
          const target = params.targetAgent || params.agentName || params.target || params.agent || params.coworker;
          const directive = params.directive || params.instructions || params.task || params.message || params.instruction;
          const isPrivate = Boolean(
            !params.isolated && (
              params.private ||
              params.directMessage ||
              params.isPrivate ||
              (params.channelId && String(params.channelId).startsWith('dm-')) ||
              (context.channelId && String(context.channelId).startsWith('dm-') && !params.channelId)
            )
          );
          if (!target || !directive) {
            throw new Error("delegateToAgent requires 'targetAgent' (or 'agent') and 'directive' (or 'instruction') parameters");
          }
          if (isPrivate) {
            return await this.dispatchToolExecution<T>(
              'sendDirectMessage',
              { recipient: target, message: directive },
              context,
              risk
            );
          }
          const targetProjectId = context.projectId || 'proj-kin';
          const rawTargetChan = params.channelId || context.channelId || 'chan-general';
          const { id: channelId } = this.resolveChannelId(rawTargetChan, targetProjectId);
          let coworker: AgentIdentity | undefined;
          if (this.agentRepo) {
            coworker = this.agentRepo.getIdentityByProjectAndName(targetProjectId, String(target))
              || this.agentRepo.getIdentityByProjectAndName(targetProjectId, String(target).replace(/^@/, ''))
              || this.agentRepo.getIdentity(String(target))
              || this.agentRepo.getIdentity(String(target).replace(/^@/, ''));
          }
          if (this.db && coworker) {
            this.db.execute(
              `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?, ?, ?)`,
              channelId,
              coworker.id,
              Date.now()
            );
          }
          if (this.delegationCallback) {
            const delRes = await this.delegationCallback({
              fromAgentId: context.agentId,
              targetAgent: String(target),
              directive: String(directive),
              channelId,
              runId: context.runId,
              projectId: targetProjectId,
              ...(params.isolated ? { isolated: true } : {}),
            } as any);
            return {
              success: true,
              output: {
                delegated: true,
                targetAgent: target,
                directive,
                channelId,
                runId: delRes.runId,
                message: delRes.message || `Delegation directive dispatched to ${target}: "${directive}"`,
              } as T,
              riskLevel: risk,
            };
          }
          if (channelId.startsWith('dm-') && coworker && this.operatorNotificationCallback) {
            try {
              this.operatorNotificationCallback({
                type: 'agent_dm',
                fromAgentId: context.agentId,
                toAgentId: coworker.id,
                toAgentName: coworker.displayName,
                message: `Notified @${coworker.displayName.replace(/^@/, '')} in DM: "${String(directive).slice(0, 100)}"`,
                channelId,
              });
            } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
          }
          return {
            success: true,
            output: {
              delegated: true,
              targetAgent: target,
              directive,
              channelId,
              message: `Delegation directive dispatched to ${target}: "${directive}"`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'proposePlanAdjustment': {
          const goalId = params.goalId;
          const proposal = params.proposal || params;
          if (!goalId) {
            throw new Error("proposePlanAdjustment requires 'goalId' parameter");
          }
          if (this.db) {
            this.db.execute(
              `UPDATE goals SET proposed_replanning_json = ?, updated_at = ? WHERE id = ?`,
              JSON.stringify(proposal),
              Date.now(),
              goalId
            );
          }
          return {
            success: true,
            output: {
              proposed: true,
              goalId,
              proposal,
              message: `Plan adjustment proposal recorded for goal ${goalId}. Proposal card dispatched to channel.`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'hireSpecialist':
        case 'hire_specialist':
        case 'hireAgent': {
          const projectId = context.projectId || 'proj-kin';
          const rawChan = context.channelId || 'chan-general';
          const { id: channelId } = this.resolveChannelId(rawChan, projectId);

          const proposal = DynamicHiringService.createProposal(
            { ...params, channelIds: [channelId] },
            context,
            this.db,
            this.agentRepo
          );

          if (!this.db) {
            throw new Error('Database is required for hiring specialists.');
          }

          const formattedAgent = DynamicHiringService.executeHiring(
            proposal,
            context,
            this.db,
            this.agentRepo
          );

          if (this.agentHiredCallback) {
            try {
              this.agentHiredCallback(formattedAgent, channelId);
            } catch (cbErr) {
              console.warn('[TOOL GATEWAY] agentHiredCallback error:', cbErr);
            }
          }

          return {
            success: true,
            output: {
              id: formattedAgent.id,
              agentId: formattedAgent.id,
              displayName: proposal.displayName,
              role: proposal.roleTitle,
              activeModelId: proposal.suggestedModel,
              parentAgentId: formattedAgent.parentAgentId,
              channelId,
              projectId,
              message: `Successfully onboarded ${proposal.displayName} (${proposal.roleTitle}) to channel #${channelId} in project ${projectId}. They are enrolled and ready to collaborate.`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'rememberPrivate':
        case 'remember_private': {
          const key = params.key || params.title;
          const value = params.value ?? params.content ?? params.thought;
          const type = params.type || 'working_state';
          if (!key || typeof key !== 'string') {
            throw new Error("rememberPrivate requires a valid 'key' parameter");
          }
          if (key.startsWith('upload:')) {
            throw new Error("Reserved prefix: 'upload:' cannot be used as a memory key.");
          }
          if (key.length > 256) {
            throw new Error("Memory key exceeds maximum allowed length of 256 characters.");
          }
          const valStr = typeof value === 'string' ? value : JSON.stringify(value ?? '');
          if (valStr.length > 65536) {
            throw new Error("Memory value exceeds maximum allowed size of 64KB.");
          }
          if (this.memoryRepo) {
            this.memoryRepo.setMemory({
              scope: 'agent_private',
              scopeId: context.agentId,
              key,
              value,
              type,
            });
          }
          return {
            success: true,
            output: {
              remembered: true,
              scope: 'agent_private',
              agentId: context.agentId,
              key,
              value,
              message: `Recorded private memory '${key}' for agent ${context.agentId}.`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'recallPrivate':
        case 'recall_private': {
          const key = params.key;
          const type = params.type;
          let memories: any[] = [];
          if (this.memoryRepo) {
            if (key) {
              const mem = this.memoryRepo.getMemory('agent_private', context.agentId, key);
              if (mem) memories = [mem];
            } else {
              memories = this.memoryRepo.listMemories('agent_private', context.agentId, type);
            }
          }
          return {
            success: true,
            output: {
              memories: memories.map((m) => ({ key: m.key, type: m.type, value: m.value, updatedAt: m.updatedAt })),
              count: memories.length,
            } as T,
            riskLevel: risk,
          };
        }

        case 'rememberProject':
        case 'remember_project': {
          const key = params.key || params.title;
          const value = params.value ?? params.decision ?? params.content;
          const type = params.type || 'semantic';
          const targetProjectId = context.projectId || 'proj-kin';
          if (!key || typeof key !== 'string') {
            throw new Error("rememberProject requires a valid 'key' parameter");
          }
          if (key.startsWith('upload:')) {
            throw new Error("Reserved prefix: 'upload:' cannot be used as a memory key.");
          }
          if (key.length > 256) {
            throw new Error("Memory key exceeds maximum allowed length of 256 characters.");
          }
          const valStr = typeof value === 'string' ? value : JSON.stringify(value ?? '');
          if (valStr.length > 65536) {
            throw new Error("Memory value exceeds maximum allowed size of 64KB.");
          }
          if (this.memoryRepo) {
            this.memoryRepo.setMemory({
              scope: 'project',
              scopeId: targetProjectId,
              key,
              value,
              type,
            });
          }
          return {
            success: true,
            output: {
              remembered: true,
              scope: 'project',
              projectId: targetProjectId,
              key,
              value,
              message: `Recorded project knowledge '${key}' in project ${targetProjectId}.`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'rememberChannel':
        case 'remember_channel': {
          const key = params.key || params.title;
          const value = params.value ?? params.content ?? params.note;
          const type = params.type || 'working_state';
          const targetChannelId = params.channelId || context.channelId;
          if (!key) {
            throw new Error("rememberChannel requires 'key' parameter");
          }
          if (!targetChannelId) {
            throw new Error("rememberChannel requires an active channel context or 'channelId' parameter");
          }
          if (this.memoryRepo) {
            this.memoryRepo.setMemory({
              scope: 'channel',
              scopeId: targetChannelId,
              key,
              value,
              type,
            });
          }
          return {
            success: true,
            output: {
              remembered: true,
              scope: 'channel',
              channelId: targetChannelId,
              key,
              value,
              message: `Recorded department memory '${key}' in channel ${targetChannelId}.`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'recallChannel':
        case 'recall_channel': {
          const targetChannelId = params.channelId || context.channelId;
          if (!targetChannelId) {
            throw new Error("recallChannel requires an active channel context or 'channelId' parameter");
          }
          let memories: any[] = [];
          if (this.memoryRepo) {
            if (params.key) {
              const mem = this.memoryRepo.getMemory('channel', targetChannelId, params.key);
              if (mem) memories = [mem];
            } else if (params.query) {
              memories = this.memoryRepo.hybridSearch({
                query: String(params.query),
                scope: 'channel',
                scopeId: targetChannelId,
                limit: typeof params.limit === 'number' ? params.limit : 10,
              }).map((r) => r.memory);
            } else {
              memories = this.memoryRepo.listMemories('channel', targetChannelId, params.type);
            }
          }
          return {
            success: true,
            output: {
              channelId: targetChannelId,
              memories: memories.map((m) => ({ key: m.key, type: m.type, value: m.value, updatedAt: m.updatedAt })),
              count: memories.length,
            } as T,
            riskLevel: risk,
          };
        }

        case 'channel_post':
        case 'channelPost':
        case 'postMessageToChannel':
        case 'post_message_to_channel': {
          const rawChannel = params.channel || params.channelId || params.channel_id || params.targetChannel;
          const content = params.message || params.content;
          if (!rawChannel || !content) {
            throw new Error("channel_post requires 'channel' and 'message' parameters");
          }
          let targetChannelId = String(rawChannel).trim();
          if (targetChannelId.startsWith('#')) {
            targetChannelId = targetChannelId.substring(1);
          }
          if (this.channelMessageCallback) {
            const cbRes = await this.channelMessageCallback({
              senderAgentId: context.agentId,
              channelId: targetChannelId,
              content: String(content),
            });
            return {
              success: true,
              output: {
                success: true,
                channelId: cbRes && 'channelId' in cbRes ? cbRes.channelId : targetChannelId,
                message: 'Message successfully posted to channel',
              } as T,
              riskLevel: risk,
            };
          } else if (this.db) {
            const now = Date.now();
            const msgId = crypto.randomUUID();
            const row = this.db.query<{ id: string }>(
              `SELECT id FROM channels WHERE id = ? OR name = ? OR name = ? LIMIT 1`,
              targetChannelId,
              targetChannelId,
              `#${targetChannelId}`
            );
            const actualChanId = row[0]?.id || targetChannelId;
            this.db.execute(
              `INSERT INTO messages (id, channel_id, sender_id, sender_type, content, created_at)
               VALUES (?, ?, ?, 'agent', ?, ?)`,
              msgId,
              actualChanId,
              context.agentId,
              String(content),
              now
            );
            return {
              success: true,
              output: {
                success: true,
                messageId: msgId,
                channelId: actualChanId,
                message: 'Message successfully posted to channel',
              } as T,
              riskLevel: risk,
            };
          }
          throw new Error('Database or channel message handler unavailable');
        }

        case 'sendDirectMessage':
        case 'send_direct_message':
        case 'directMessage': {
          const rawRecipient = params.recipient || params.recipientAgent || params.recipientId || params.targetAgent;
          const content = params.message || params.content;
          if (!rawRecipient || !content) {
            throw new Error("sendDirectMessage requires 'recipient' and 'message' parameters");
          }
          const targetProjectId = context.projectId || 'proj-kin';

          const isHumanRecipient = ['user', 'human', 'operator', 'me', 'human operator'].includes(
            String(rawRecipient).trim().toLowerCase()
          );

          if (isHumanRecipient) {
            let dmChannelId = `dm-${context.agentId}`;
            if (this.directMessageCallback) {
              const cbRes = await this.directMessageCallback({
                senderAgentId: context.agentId,
                recipientAgentId: 'human',
                projectId: targetProjectId,
                content: String(content),
                sourceChannelId: context.channelId,
              });
              dmChannelId = cbRes?.channelId || dmChannelId;
            } else if (this.db) {
              const now = Date.now();
              const topicText = context.channelId
                ? `Private 1-on-1 direct message with human operator (Requested from #${context.channelId})`
                : `Private 1-on-1 direct message with human operator`;
              this.db.execute(
                `INSERT OR IGNORE INTO channels (id, project_id, name, topic, is_private, channel_type, created_at)
                 VALUES (?, ?, ?, ?, 1, 'direct_message', ?)`,
                dmChannelId,
                targetProjectId,
                context.agentId,
                topicText,
                now
              );
              if (this.memoryRepo && context.channelId) {
                this.memoryRepo.setMemory({
                  scope: 'agent_private',
                  scopeId: context.agentId,
                  key: 'origin_channel_for_dm',
                  value: { channelId: context.channelId, requestedAt: now },
                  type: 'working_state',
                });
              }
              this.db.execute(
                `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?, ?, ?)`,
                dmChannelId,
                context.agentId,
                now
              );
              this.db.execute(
                `INSERT INTO messages (id, channel_id, sender_id, sender_type, content, mentions_json, productivity_score, created_at)
                 VALUES (?, ?, ?, 'agent', ?, '[]', 100, ?)`,
                `msg-${uuidv4()}`,
                dmChannelId,
                context.agentId,
                String(content),
                now
              );
            }

            if (this.operatorNotificationCallback) {
              try {
                this.operatorNotificationCallback({
                  type: 'agent_dm_to_human',
                  fromAgentId: context.agentId,
                  toAgentId: 'human',
                  toAgentName: 'Human Operator',
                  channelId: dmChannelId,
                  message: `Direct message from @${context.agentId} to you: "${String(content).slice(0, 100)}"`,
                  content: String(content),
                });
              } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
            }

            return {
              success: true,
              output: {
                sent: true,
                channelId: dmChannelId,
                recipientId: 'human',
                recipientName: 'Human Operator',
                message: `Sent private direct message to you (human operator) in channel #${dmChannelId}.`,
              } as T,
              riskLevel: risk,
            };
          }

          let recipientAgent: AgentIdentity | undefined;
          if (this.agentRepo) {
            recipientAgent = this.agentRepo.getIdentityByProjectAndName(targetProjectId, String(rawRecipient))
              || this.agentRepo.getIdentity(String(rawRecipient));
          }
          if (!recipientAgent || recipientAgent.projectId !== targetProjectId) {
            throw new Error(`Coworker '${rawRecipient}' not found in project '${targetProjectId}'. Cannot send direct message across project boundary.`);
          }

          let dmChannelId = '';
          let enqueuedResponse = true;
          let stoppedReason: string | undefined;

          const isCompletionToken = hasDirectMessageCompletionToken(String(content));

          if (this.directMessageCallback) {
            const cbRes = await this.directMessageCallback({
              senderAgentId: context.agentId,
              recipientAgentId: recipientAgent.id,
              projectId: targetProjectId,
              content: String(content),
              sourceChannelId: context.channelId,
            });
            dmChannelId = cbRes?.channelId || '';
            enqueuedResponse = cbRes?.enqueuedResponse ?? !isCompletionToken;
            stoppedReason = cbRes?.stoppedReason;
          } else if (this.db) {
            const [minId, maxId] = [context.agentId, recipientAgent.id].sort();
            dmChannelId = `dm-${minId}-${maxId}`;
            const now = Date.now();
            this.db.execute(
              `INSERT OR IGNORE INTO channels (id, project_id, name, topic, is_private, channel_type, created_at)
               VALUES (?, ?, ?, ?, 1, 'direct_message', ?)`,
              dmChannelId,
              targetProjectId,
              `DM: ${context.agentId} ↔ ${recipientAgent.displayName}`,
              `Private 1-on-1 direct message between ${context.agentId} and ${recipientAgent.displayName}`,
              now
            );
            this.db.execute(
              `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?, ?, ?)`,
              dmChannelId,
              context.agentId,
              now
            );
            this.db.execute(
              `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?, ?, ?)`,
              dmChannelId,
              recipientAgent.id,
              now
            );
            this.db.execute(
              `INSERT INTO messages (id, channel_id, sender_id, sender_type, content, mentions_json, productivity_score, created_at)
               VALUES (?, ?, ?, 'agent', ?, '[]', 100, ?)`,
              `msg-${uuidv4()}`,
              dmChannelId,
              context.agentId,
              String(content),
              now
            );

            // Turn depth ceiling check (maximum 5 consecutive agent turns without operator intervention)
            const recent = this.db.query<{ sender_type: string }>(
              `SELECT sender_type FROM messages WHERE channel_id = ? ORDER BY created_at DESC LIMIT 10`,
              dmChannelId
            );
            let consecutiveAgentTurns = 0;
            for (const m of recent) {
              if (m.sender_type === 'human') break;
              if (m.sender_type === 'agent') consecutiveAgentTurns++;
            }

            if (isCompletionToken) {
              enqueuedResponse = false;
              stoppedReason = 'Completion token detected. Conversation concluded.';
            } else if (consecutiveAgentTurns >= 5) {
              enqueuedResponse = false;
              stoppedReason = 'Peer turn depth limit reached (5 turns). Awaiting operator intervention.';
            }
          }

          if (this.operatorNotificationCallback) {
            try {
              this.operatorNotificationCallback({
                type: 'agent_dm',
                fromAgentId: context.agentId,
                toAgentId: recipientAgent.id,
                toAgentName: recipientAgent.displayName,
                message: stoppedReason
                  ? `Notified @${recipientAgent.displayName.replace(/^@/, '')} in DM: "${String(content).slice(0, 100)}" [${stoppedReason}]`
                  : `Notified @${recipientAgent.displayName.replace(/^@/, '')} in DM: "${String(content).slice(0, 100)}"`,
                channelId: dmChannelId,
              });
            } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
          }

          return {
            success: true,
            output: {
              sent: true,
              channelId: dmChannelId,
              recipientId: recipientAgent.id,
              recipientName: recipientAgent.displayName,
              enqueuedResponse,
              stoppedReason,
              message: stoppedReason
                ? `Sent private direct message to ${recipientAgent.displayName} in channel #${dmChannelId}. Note: ${stoppedReason}`
                : `Sent private direct message to ${recipientAgent.displayName} in channel #${dmChannelId}.`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'assignCoworker':
        case 'assign_coworker':
        case 'inviteToChannel': {
          const rawCoworker = params.coworker || params.agentName || params.agentId;
          const targetChannelParam = params.channelId || params.channel || params.targetChannel || context.channelId || 'chan-general';
          if (!rawCoworker) {
            throw new Error("assignCoworker requires 'coworker' parameter");
          }
          const targetProjectId = context.projectId || 'proj-kin';
          const cleanCoworkerName = String(rawCoworker).trim();
          let coworker: AgentIdentity | undefined;
          if (this.agentRepo) {
            coworker = this.agentRepo.getIdentityByProjectAndName(targetProjectId, cleanCoworkerName)
              || this.agentRepo.getIdentityByProjectAndName(targetProjectId, cleanCoworkerName.replace(/^@/, ''))
              || this.agentRepo.getIdentity(cleanCoworkerName)
              || this.agentRepo.getIdentity(cleanCoworkerName.replace(/^@/, ''));
          }
          if (!coworker && this.db) {
            const raw = cleanCoworkerName.replace(/^@/, '');
            const row = this.db.queryOne<{ id: string }>(
              `SELECT id FROM agent_identities WHERE (id = ? OR id = ? OR display_name = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE OR id = ?) LIMIT 1`,
              cleanCoworkerName,
              raw,
              raw,
              `@${raw}`,
              `agent-${raw.toLowerCase()}`
            );
            if (row && this.agentRepo) {
              coworker = this.agentRepo.getIdentity(row.id);
            }
          }
          if (!coworker || (coworker.projectId && coworker.projectId !== targetProjectId)) {
            throw new Error(`Coworker '${rawCoworker}' not found in project '${targetProjectId}'. Agents cannot cross project boundaries.`);
          }

          const { id: finalChannelId, name: finalChannelName } = this.resolveChannelId(targetChannelParam, targetProjectId);
          const now = Date.now();
          if (this.db) {
            try {
              this.db.execute(
                `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?, ?, ?)`,
                finalChannelId,
                coworker.id,
                now
              );
            } catch (insErr) {
              console.warn('[TOOL GATEWAY] assignCoworker channel_members insert error:', insErr);
            }
          }

          if (this.assignCoworkerCallback) {
            try {
              this.assignCoworkerCallback(coworker, finalChannelId);
            } catch (cbErr) {
              console.warn('[TOOL GATEWAY] assignCoworkerCallback error:', cbErr);
            }
          }

          return {
            success: true,
            output: {
              assigned: true,
              agentId: coworker.id,
              displayName: coworker.displayName,
              channelId: finalChannelId,
              channelName: finalChannelName,
              message: `Assigned coworker ${coworker.displayName} to channel #${finalChannelName}.`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'callMeeting':
        case 'call_meeting':
        case 'conveneMeeting': {
          const rawTopic = params.topic || params.name || params.title;
          const agenda = params.agenda || params.description || '';
          const participants = Array.isArray(params.participants) ? params.participants : (Array.isArray(params.coworkers) ? params.coworkers : []);
          if (!rawTopic) {
            throw new Error("callMeeting requires 'topic' parameter");
          }
          const targetProjectId = context.projectId || 'proj-kin';
          const now = Date.now();
          const slug = String(rawTopic).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
          const channelId = `chan-meeting-${slug || now}`;

          const resolvedCoworkers: AgentIdentity[] = [];
          if (this.agentRepo) {
            for (const p of participants) {
              const found = this.agentRepo.getIdentityByProjectAndName(targetProjectId, String(p))
                || this.agentRepo.getIdentity(String(p));
              if (found && found.projectId === targetProjectId) {
                resolvedCoworkers.push(found);
              }
            }
          }

          if (this.db) {
            this.db.execute(
              `INSERT OR IGNORE INTO channels (id, project_id, name, topic, is_private, channel_type, created_at)
               VALUES (?, ?, ?, ?, 0, 'meeting', ?)`,
              channelId,
              targetProjectId,
              `meeting-${slug || 'session'}`,
              agenda ? `${rawTopic}: ${agenda}` : String(rawTopic),
              now
            );
            this.db.execute(
              `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?, ?, ?)`,
              channelId,
              context.agentId,
              now
            );
            for (const c of resolvedCoworkers) {
              this.db.execute(
                `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at) VALUES (?, ?, ?)`,
                channelId,
                c.id,
                now
              );
            }
            if (agenda) {
              this.db.execute(
                `INSERT INTO messages (id, channel_id, sender_id, sender_type, content, mentions_json, productivity_score, created_at)
                 VALUES (?, ?, ?, 'agent', ?, '[]', 100, ?)`,
                `msg-${uuidv4()}`,
                channelId,
                context.agentId,
                `📅 **Meeting Convened**: "${rawTopic}"\n\n**Agenda**: ${agenda}\n\n**Participants**: ${resolvedCoworkers.map((c) => c.displayName).join(', ') || 'All invited specialists'}`,
                now
              );
            }
          }

          if (this.callMeetingCallback) {
            try {
              this.callMeetingCallback({
                channelId,
                topic: String(rawTopic),
                agenda,
                participantIds: [context.agentId, ...resolvedCoworkers.map((c) => c.id)],
              });
            } catch (cbErr) {
              console.warn('[TOOL GATEWAY] callMeetingCallback error:', cbErr);
            }
          }

          return {
            success: true,
            output: {
              convened: true,
              channelId,
              topic: String(rawTopic),
              agenda,
              participants: resolvedCoworkers.map((c) => c.displayName),
              participantCount: resolvedCoworkers.length + 1,
              message: `Convened meeting channel #${channelId} with topic "${rawTopic}".`,
            } as T,
            riskLevel: risk,
          };
        }

        case 'editFile':
        case 'edit_file': {
          const relPath = params.filePath || params.path;
          if (!relPath) throw new Error("editFile requires 'filePath' parameter");
          const targetPath = this.resolveJailedPath(String(relPath), context.worktreeRoot);
          if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
            throw new Error(`Target file not found: ${relPath}`);
          }
          const original = fs.readFileSync(targetPath, 'utf-8');
          const curHash = crypto.createHash('sha256').update(original).digest('hex');
          const normRelForOcc = path.relative(context.worktreeRoot, targetPath).replace(/\\/g, '/');
          const expectedHash = params.expectedHash || context.expectedHash;
          if (expectedHash && curHash !== expectedHash) {
            throw new StaleWriteConflictError(String(relPath), curHash, expectedHash);
          }
          if (!expectedHash && !context.forceWrite && this.db && context.projectId) {
            const rev = this.db.queryOne<{ content_hash: string }>(
              'SELECT content_hash FROM file_revisions WHERE project_id = ? AND file_path = ?',
              context.projectId,
              normRelForOcc
            );
            if (rev && rev.content_hash !== curHash) {
              throw new StaleWriteConflictError(String(relPath), curHash, rev.content_hash);
            }
          }
          let updated = original;
          if (typeof params.target === 'string' && typeof params.replacement === 'string') {
            let matchTarget = params.target;
            let matchReplacement = params.replacement;
            let idx = original.indexOf(matchTarget);
            if (idx === -1 && original.includes('\r\n') && !matchTarget.includes('\r\n')) {
              matchTarget = matchTarget.replace(/\n/g, '\r\n');
              matchReplacement = matchReplacement.replace(/\r?\n/g, '\r\n');
              idx = original.indexOf(matchTarget);
            }
            if (idx === -1) {
              throw new Error(`editFile: target block not found in '${relPath}'.`);
            }
            if (original.indexOf(matchTarget, idx + matchTarget.length) !== -1) {
              throw new Error(`editFile: target block appears multiple times in '${relPath}'. Provide more surrounding context.`);
            }
            updated = original.slice(0, idx) + matchReplacement + original.slice(idx + matchTarget.length);
          } else if (typeof params.unifiedDiff === 'string') {
            const parsed = parseUnifiedDiff(params.unifiedDiff);
            if (parsed.hunks.length === 0) {
              throw new Error('editFile: unifiedDiff contained no valid hunks.');
            }
            const eol = original.includes('\r\n') ? '\r\n' : '\n';
            const fileLines = original.split(/\r?\n/);
            // Apply hunks in reverse order to preserve line numbers, verifying context/deleted lines
            const sortedHunks = [...parsed.hunks].sort((a, b) => b.oldStart - a.oldStart);
            for (const hunk of sortedHunks) {
              const startIdx = Math.max(0, hunk.oldStart - 1);
              const expectedOld = hunk.lines.filter((l) => l.type === 'context' || l.type === 'delete').map((l) => l.text);
              for (let k = 0; k < expectedOld.length; k++) {
                if (fileLines[startIdx + k] !== expectedOld[k]) {
                  throw new Error(`editFile: unifiedDiff hunk mismatch at line ${startIdx + k + 1} in '${relPath}'.`);
                }
              }
              const newLines = hunk.lines.filter((l) => l.type === 'context' || l.type === 'add').map((l) => l.text);
              fileLines.splice(startIdx, expectedOld.length, ...newLines);
            }
            updated = fileLines.join(eol);
          } else {
            throw new Error("editFile requires either ('target' and 'replacement') or 'unifiedDiff'.");
          }
          fs.writeFileSync(targetPath, updated, 'utf-8');
          const newHash = crypto.createHash('sha256').update(updated).digest('hex');
          if (this.db && context.projectId) {
            try {
              const nowTs = Date.now();
              this.db.execute(
                `INSERT INTO file_revisions (id, project_id, file_path, content_hash, mtime, last_modified_by, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(project_id, file_path) DO UPDATE SET
                   content_hash = excluded.content_hash,
                   mtime = excluded.mtime,
                   last_modified_by = excluded.last_modified_by,
                   updated_at = excluded.updated_at`,
                uuidv4(),
                context.projectId,
                normRelForOcc,
                newHash,
                nowTs,
                context.agentId,
                nowTs
              );
              this.db.execute(
                `INSERT INTO artifacts (id, project_id, run_id, task_id, kind, uri, sha256, metadata_json, created_at)
                 VALUES (?, ?, ?, NULL, 'file_edit', ?, ?, ?, ?)`,
                `art-${uuidv4()}`,
                context.projectId,
                context.runId || null,
                `file://${targetPath.replace(/\\/g, '/')}`,
                newHash,
                JSON.stringify({ filePath: normRelForOcc, bytesWritten: Buffer.byteLength(updated, 'utf-8') }),
                nowTs
              );
            } catch {
              // Skip revision insert if synthetic context.projectId has no projects row
            }
          }
          const lspCheck = await LspManager.getInstance().getDiagnosticsForFile(targetPath, context.worktreeRoot);
          return {
            success: true,
            output: {
              filePath: String(relPath),
              sha256: newHash,
              bytesWritten: Buffer.byteLength(updated, 'utf-8'),
              ...(lspCheck.diagnostics.length > 0 ? { diagnostics: lspCheck.diagnostics } : {}),
            } as T,
            riskLevel: risk,
          };
        }

        case 'grep': {
          const pattern = String(params.pattern || '');
          if (!pattern) throw new Error("grep requires 'pattern' parameter");
          if (pattern.length > 256) throw new Error('grep pattern exceeds 256 characters.');
          const maxResults = Math.min(200, Math.max(1, Number(params.maxResults) || 50));
          const searchRoot = this.resolveJailedPath(String(params.path || '.'), context.worktreeRoot);
          let regex: RegExp;
          if (params.isRegex) {
            if (/(\([^)]*(?:[+*]|\{\d+,?\d*\})[^)]*\)(?:[+*]|\{\d+,?\d*\}))|(\([^)]*\|[^)]*\)(?:[+*]|\{\d+,?\d*\}))/.test(pattern)) {
              throw new Error('grep: potentially catastrophic nested quantifier regex rejected.');
            }
            try {
              regex = new RegExp(pattern, 'i');
            } catch (rxErr: any) {
              throw new Error(`grep: invalid regular expression: ${rxErr?.message || pattern}`);
            }
          } else {
            regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
          }
          const matches: Array<{ file: string; line: number; text: string }> = [];
          const visitedDirs = new Set<string>();
          const canonicalRoot = fs.existsSync(context.worktreeRoot) ? fs.realpathSync(context.worktreeRoot) : path.resolve(context.worktreeRoot);
          const walkGrep = (dirOrFile: string) => {
            if (matches.length >= maxResults) return;
            try {
              const realTarget = fs.realpathSync(dirOrFile);
              if (!this.isPathWithinRoot(realTarget, canonicalRoot)) return;
              const st = fs.statSync(realTarget);
              if (st.isFile()) {
                if (st.size > 1024 * 1024) return;
                const rawBuf = fs.readFileSync(realTarget);
                if (rawBuf.subarray(0, 512).includes(0)) return;
                const rel = path.relative(canonicalRoot, realTarget).replace(/\\/g, '/');
                const lines = rawBuf.toString('utf-8').split(/\r?\n/);
                for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
                  if (regex.test(lines[i])) {
                    matches.push({ file: rel, line: i + 1, text: lines[i].slice(0, 240) });
                  }
                }
                return;
              }
              if (st.isDirectory()) {
                if (visitedDirs.has(realTarget)) return;
                visitedDirs.add(realTarget);
                for (const entry of fs.readdirSync(realTarget, { withFileTypes: true })) {
                  if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue;
                  walkGrep(path.join(dirOrFile, entry.name));
                  if (matches.length >= maxResults) break;
                }
              }
            } catch {
              // Skip unreadable files or broken symlinks
            }
          };
          walkGrep(searchRoot);
          return { success: true, output: { pattern, count: matches.length, matches } as T, riskLevel: risk };
        }

        case 'glob': {
          const pattern = String(params.pattern || '');
          if (!pattern) throw new Error("glob requires 'pattern' parameter");
          const maxResults = Math.min(300, Math.max(1, Number(params.maxResults) || 100));
          const globRoot = params.path ? this.resolveJailedPath(String(params.path), context.worktreeRoot) : path.resolve(context.worktreeRoot);
          const normPat = pattern.replace(/\\/g, '/');
          const escaped = normPat
            .replace(/[.+^${}()|[\]]/g, '\\$&')
            .replace(/\*\*\//g, '::GLOBSTAR_SLASH::')
            .replace(/\*\*/g, '::GLOBSTAR::')
            .replace(/\*/g, '[^/]*')
            .replace(/\?/g, '[^/]')
            .replace(/::GLOBSTAR_SLASH::/g, '(?:.*/)?')
            .replace(/::GLOBSTAR::/g, '.*');
          const hasSlash = normPat.includes('/');
          const globRegex = new RegExp(`^${escaped}$`, 'i');
          const files: string[] = [];
          const visitedDirs = new Set<string>();
          const canonicalRoot = fs.existsSync(context.worktreeRoot) ? fs.realpathSync(context.worktreeRoot) : path.resolve(context.worktreeRoot);
          const canonicalGlobRoot = fs.existsSync(globRoot) ? fs.realpathSync(globRoot) : globRoot;
          const walkGlob = (dir: string) => {
            if (files.length >= maxResults) return;
            try {
              const realDir = fs.realpathSync(dir);
              if (!this.isPathWithinRoot(realDir, canonicalRoot) || visitedDirs.has(realDir)) return;
              visitedDirs.add(realDir);
              for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
                if (entry.name === '.git' || entry.name === 'node_modules') continue;
                const full = path.join(realDir, entry.name);
                const realFull = fs.realpathSync(full);
                if (!this.isPathWithinRoot(realFull, canonicalRoot)) continue;
                const st = fs.statSync(realFull);
                if (st.isDirectory()) {
                  walkGlob(realFull);
                } else if (st.isFile()) {
                  const rel = path.relative(canonicalGlobRoot, realFull).replace(/\\/g, '/');
                  if (globRegex.test(rel) || (!hasSlash && globRegex.test(entry.name))) {
                    files.push(path.relative(canonicalRoot, realFull).replace(/\\/g, '/'));
                  }
                }
                if (files.length >= maxResults) break;
              }
            } catch {
              // Skip unreadable directories or broken symlinks
            }
          };
          walkGlob(canonicalGlobRoot);
          return { success: true, output: { pattern, count: files.length, files } as T, riskLevel: risk };
        }

        case 'load_skill':
        case 'loadSkill': {
          const level = (params.level || 'L1') as 'L0' | 'L1' | 'L2';
          if (!this.skillEngine) {
            throw new Error('SkillEngine is not configured in ToolGateway.');
          }
          if (level === 'L0' && !params.nameOrId) {
            const catalog = this.skillEngine.listSkills('active').map((s) => ({
              id: s.id,
              name: s.name,
              version: s.version,
              description: s.description,
              skillType: s.skillType,
            }));
            return { success: true, output: { level: 'L0', skills: catalog } as T, riskLevel: risk };
          }
          if (!params.nameOrId) throw new Error("load_skill requires 'nameOrId' when level is L1 or L2.");
          const needle = String(params.nameOrId).toLowerCase();
          const skill = this.skillEngine.getSkill(String(params.nameOrId))
            || this.skillEngine.listSkills().find((s) => s.name.toLowerCase() === needle);
          if (!skill) throw new Error(`Skill '${params.nameOrId}' not found.`);
          if (level === 'L0') {
            return {
              success: true,
              output: { level: 'L0', id: skill.id, name: skill.name, description: skill.description } as T,
              riskLevel: risk,
            };
          }
          if (level === 'L1') {
            return {
              success: true,
              output: {
                level: 'L1',
                id: skill.id,
                name: skill.name,
                description: skill.description,
                instructions: skill.instructions,
                requiredTools: skill.requiredTools,
                parameters: skill.parameters,
              } as T,
              riskLevel: risk,
            };
          }
          return {
            success: true,
            output: {
              level: 'L2',
              id: skill.id,
              name: skill.name,
              description: skill.description,
              instructions: skill.instructions,
              requiredTools: skill.requiredTools,
              parameters: skill.parameters,
              handlerCode: skill.handlerCode || null,
            } as T,
            riskLevel: risk,
          };
        }

        case 'run_workflow':
        case 'runWorkflow': {
          const steps = Array.isArray(params.steps) ? params.steps : [];
          if (steps.length === 0) throw new Error("run_workflow requires a non-empty 'steps' array.");
          if (steps.length > 20) throw new Error('run_workflow supports at most 20 steps per invocation.');
          const results: Array<{ id: string; toolName: string; success: boolean; output?: unknown; error?: string }> = [];
          const outputsById = new Map<string, unknown>();
          const interpolateParams = (val: unknown): unknown => {
            if (typeof val === 'string') {
              return val.replace(/\{\{steps\.([a-zA-Z0-9_-]+)\.output\}\}/g, (_, sid) => {
                const prev = outputsById.get(sid);
                return prev === undefined ? '' : (typeof prev === 'string' ? prev : JSON.stringify(prev));
              });
            }
            if (Array.isArray(val)) return val.map(interpolateParams);
            if (val && typeof val === 'object') {
              const out: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(val)) out[k] = interpolateParams(v);
              return out;
            }
            return val;
          };
          for (let i = 0; i < steps.length; i++) {
            if (context.abortSignal?.aborted) {
              return { success: false, output: { completedSteps: results, abortedAtStep: i } as T, error: 'Workflow aborted.', riskLevel: risk };
            }
            const st = steps[i] || {};
            const stId = String(st.id || `step-${i + 1}`);
            const stTool = String(st.toolName || st.tool || '');
            if (!stTool || stTool === 'run_workflow' || stTool === 'runWorkflow') {
              throw new Error(`Invalid workflow step '${stId}': toolName '${stTool}' is not permitted.`);
            }
            const stepCtx: ToolExecutionContext = {
              ...context,
              stepKey: context.stepKey ? `${context.stepKey}:${i}:${stId}` : `wf:${i}:${stId}`,
            };
            const resolvedParams = interpolateParams(st.params || {}) as Record<string, any>;
            const stepRes = await this.executeTool(stTool, resolvedParams, stepCtx);
            if (stepRes.requiresApproval) {
              return {
                success: false,
                requiresApproval: true,
                output: { completedSteps: results, pendingStepId: stId } as T,
                error: stepRes.error || `Workflow step '${stId}' (${stTool}) requires operator approval.`,
                riskLevel: stepRes.riskLevel || risk,
              };
            }
            results.push({ id: stId, toolName: stTool, success: stepRes.success, output: stepRes.output, error: stepRes.error });
            outputsById.set(stId, stepRes.output);
            if (!stepRes.success) {
              return { success: false, output: { completedSteps: results, failedStepId: stId } as T, error: stepRes.error, riskLevel: risk };
            }
          }
          return { success: true, output: { completedSteps: results } as T, riskLevel: risk };
        }

        case 'awaitBoardWakeup':
        case 'await_board_wakeup': {
          const targetChan = String(params.channelId || context.channelId || 'chan-general');
          const mentionsOnly = params.mentionsOnly !== false;
          if (this.db) {
            this.db.execute(
              `INSERT INTO wakeup_outbox (id, target_type, target_id, payload_json, status, attempts, next_retry_at, created_at)
               VALUES (?, 'board_wait', ?, ?, 'pending', 0, ?, ?)`,
              `wkp-${uuidv4()}`,
              context.agentId,
              JSON.stringify({ runId: context.runId, channelId: targetChan, mentionsOnly }),
              Date.now(),
              Date.now()
            );
          }
          return {
            success: true,
            output: { parked: true, channelId: targetChan, mentionsOnly, message: 'Agent registered board wakeup listener.' } as T,
            riskLevel: risk,
          };
        }

        default:
          return {
            success: false,
            riskLevel: risk,
            error: `Unknown tool '${toolName}'.`,
          };
      }
  }

  public classifyRisk(toolName: string, params: Record<string, any> = {}): RiskLevel {
    const safeParams = params || {};
    // 0. Financial Safety Shield & Destructive Operation Check
    const financialCheck = this.financialSafety.evaluateFinancialRisk(toolName, safeParams);
    if (financialCheck.requiresHardStop) {
      return 'CRITICAL';
    }

    return Sentinel.getInstance().evaluateRisk(toolName, safeParams);
  }

  public checkApprovalRequired(risk: RiskLevel, context: ToolExecutionContext, toolName?: string): boolean {
    if (context.approvalToken) {
      const valid = this.consumeApprovalToken(context.approvalToken, toolName || '', context.runId);
      if (valid) {
        return false;
      }
    }

    // Zero-Trust Rule: CRITICAL risk actions without valid single-use operator authorization token
    // cannot be bypassed under any mode (even FULL_ACCESS).
    if (risk === 'CRITICAL') {
      return true;
    }

    if (context.autonomyMode === 'FULL_ACCESS') {
      // Full access bypasses interactive prompts for LOW, MEDIUM, and HIGH
      return false;
    }

    if (context.autonomyMode === 'ALWAYS_ASK') {
      // Always ask for any state modification
      return risk !== 'LOW';
    }

    // AUTO mode: Auto-approves LOW and MEDIUM (safe/reversible in worktree), prompts on HIGH/CRITICAL
    if (context.autonomyMode === 'AUTO') {
      return risk === 'HIGH';
    }

    return true;
  }

  /**
   * Normalizes a filesystem path across Windows, macOS, and Linux:
   * Strips verbatim/extended-length prefixes, resolves path separators,
   * and normalizes Windows drive letters to uppercase.
   */
  public normalizeFsPath(p: string): string {
    let norm = path.normalize(p);
    if (norm.startsWith('\\\\?\\UNC\\')) {
      norm = '\\\\' + norm.slice(8);
    } else if (norm.startsWith('\\\\?\\')) {
      norm = norm.slice(4);
    }
    norm = path.resolve(norm);
    if (process.platform === 'win32') {
      if (/^[a-zA-Z]:/.test(norm)) {
        norm = norm[0].toUpperCase() + norm.slice(1);
      }
    }
    return norm;
  }

  /**
   * Evaluates if two paths reference the identical physical directory or file,
   * accounting for Windows case-insensitivity and drive letters.
   */
  public isSameFsPath(p1: string, p2: string): boolean {
    const norm1 = this.normalizeFsPath(p1);
    const norm2 = this.normalizeFsPath(p2);
    if (process.platform === 'win32') {
      return norm1.toLowerCase() === norm2.toLowerCase();
    }
    return norm1 === norm2;
  }

  /**
   * Checks whether childPath is strictly confined within rootPath,
   * accounting for platform-specific casing, separators, and relative escapes.
   */
  public isPathWithinRoot(childPath: string, rootPath: string): boolean {
    const normChild = this.normalizeFsPath(childPath);
    const normRoot = this.normalizeFsPath(rootPath);

    if (this.isSameFsPath(normChild, normRoot)) {
      return true;
    }

    const rel = path.relative(normRoot, normChild);
    if (
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      rel.startsWith('../') ||
      rel.startsWith('..\\') ||
      path.isAbsolute(rel)
    ) {
      return false;
    }

    if (process.platform === 'win32') {
      const relLower = path.win32.relative(normRoot.toLowerCase(), normChild.toLowerCase());
      if (
        relLower === '..' ||
        relLower.startsWith('..\\') ||
        relLower.startsWith('../') ||
        path.win32.isAbsolute(relLower)
      ) {
        return false;
      }
    }

    return true;
  }

  /**
   * Validates that target path stays strictly inside worktreeRoot.
   * Handles directory junctions, symbolic links, hardlink traversal,
   * case-insensitivity, and drive letter normalization across all platforms.
   */
  public resolveJailedPath(targetPath: string, worktreeRoot: string): string {
    const root = this.normalizeFsPath(worktreeRoot);
    const canonicalRoot = fs.existsSync(root) ? this.normalizeFsPath(fs.realpathSync(root)) : root;
    let sanitizedTarget = targetPath.replace(/\\/g, '/');

    // If targetPath is an absolute path referencing the parent repository while working in an isolated worktree
    const posixRoot = canonicalRoot.replace(/\\/g, '/');
    if (path.isAbsolute(sanitizedTarget) && posixRoot.includes('/.kin/worktrees/')) {
      const parentRepo = posixRoot.split('/.kin/worktrees/')[0];
      const normTarget = this.normalizeFsPath(sanitizedTarget);
      if (this.isPathWithinRoot(normTarget, parentRepo)) {
        const relFromParent = path.posix.relative(parentRepo.toLowerCase(), normTarget.toLowerCase());
        sanitizedTarget = relFromParent || '.';
      }
    }

    const targetBase = path.basename(sanitizedTarget).toLowerCase();
    const lowerTarget = sanitizedTarget.toLowerCase();
    if (sharedIsSensitivePattern(lowerTarget, targetBase)) {
      throw new Error(`SECURITY JAIL VIOLATION: Access to sensitive credential, database, or repository configuration files is prohibited: '${targetPath}'`);
    }

    const resolved = path.resolve(canonicalRoot, sanitizedTarget);

    // 1. Initial confinement check
    if (!this.isPathWithinRoot(resolved, canonicalRoot)) {
      throw new Error(
        `SECURITY JAIL VIOLATION: Path '${targetPath}' escapes worktree root '${worktreeRoot}'`
      );
    }

    // 2. Existing path verification (symlinks, junctions, hardlinks)
    if (fs.existsSync(resolved)) {
      // fs.realpathSync resolves directory junctions on Windows and symlinks on Unix
      const canonicalTarget = this.normalizeFsPath(fs.realpathSync(resolved));
      if (!this.isPathWithinRoot(canonicalTarget, canonicalRoot)) {
        throw new Error(
          `SECURITY JAIL VIOLATION: Path '${targetPath}' escapes worktree root via symlink`
        );
      }

      const canonicalBase = path.basename(canonicalTarget).toLowerCase();
      const lowerCanonical = canonicalTarget.toLowerCase().replace(/\\/g, '/');
      if (sharedIsSensitivePattern(lowerCanonical, canonicalBase)) {
        throw new Error(
          `SECURITY JAIL VIOLATION: Access to sensitive credential, database, or repository configuration files is prohibited: '${targetPath}'`
        );
      }

      // Check for hardlinks or reparse anomalies
      try {
        const lstat = fs.lstatSync(resolved);
        if (lstat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(resolved);
          const resolvedLink = path.isAbsolute(linkTarget)
            ? this.normalizeFsPath(linkTarget)
            : this.normalizeFsPath(path.resolve(path.dirname(resolved), linkTarget));
          if (!this.isPathWithinRoot(resolvedLink, canonicalRoot)) {
            throw new Error(
              `SECURITY JAIL VIOLATION: Path '${targetPath}' escapes worktree root via symlink`
            );
          }
        } else if (lstat.isFile() && (lstat.nlink ?? 1) > 1) {
          this.verifyHardlinkConfinement(targetPath, resolved, canonicalRoot, lstat);
        }
      } catch (err: any) {
        if (err?.message?.includes('SECURITY JAIL VIOLATION')) {
          throw err;
        }
        throw new Error(
          `SECURITY JAIL VIOLATION: Unable to verify symlink/hardlink confinement for '${targetPath}': ${err?.message || String(err)}`
        );
      }
      return canonicalTarget;
    } else {
      // 3. Non-existent path verification: walk up directory hierarchy to ensure no parent is an escaped symlink or junction
      let checkDir = path.dirname(resolved);
      while (checkDir && !this.isSameFsPath(checkDir, canonicalRoot) && !fs.existsSync(checkDir)) {
        const parent = path.dirname(checkDir);
        if (parent === checkDir) break;
        checkDir = parent;
      }

      if (fs.existsSync(checkDir)) {
        const canonicalParent = this.normalizeFsPath(fs.realpathSync(checkDir));
        if (!this.isPathWithinRoot(canonicalParent, canonicalRoot)) {
          throw new Error(
            `SECURITY JAIL VIOLATION: Path '${targetPath}' escapes worktree root via symlink`
          );
        }
        const relRemainder = path.relative(checkDir, resolved);
        const finalResolved = path.resolve(canonicalParent, relRemainder);
        if (sharedIsSensitivePattern(finalResolved.replace(/\\/g, '/'), path.basename(finalResolved))) {
          throw new Error(
            `SECURITY JAIL VIOLATION: Access to sensitive credential, database, or repository configuration files is prohibited: '${targetPath}'`
          );
        }
        return finalResolved;
      }
    }

    return resolved;
  }

  /**
   * Verifies that a hardlinked file does not share an inode with any file outside worktreeRoot.
   * If stat.nlink > 1, counts how many files inside canonicalRoot share (dev, ino).
   * If internal link count < stat.nlink, at least one link exists outside the jail.
   */
  public verifyHardlinkConfinement(
    targetPath: string,
    _resolvedFile: string,
    canonicalRoot: string,
    stat: fs.Stats
  ): void {
    if (!stat.isFile() || !stat.nlink || stat.nlink <= 1) {
      return;
    }

    const targetDev = stat.dev;
    const targetIno = stat.ino;

    let internalLinks = 0;
    const queue = [canonicalRoot];

    while (queue.length > 0) {
      const currentDir = queue.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        try {
          const entryStat = fs.lstatSync(fullPath);
          if (entryStat.isDirectory()) {
            if (!entryStat.isSymbolicLink() && entry.name !== 'node_modules' && entry.name !== '.git') {
              queue.push(fullPath);
            }
          } else if (entryStat.isFile()) {
            if (entryStat.dev === targetDev && entryStat.ino === targetIno) {
              internalLinks++;
              if (internalLinks >= stat.nlink) {
                return;
              }
            }
          }
        } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
      }
    }

    if (internalLinks < stat.nlink) {
      throw new Error(
        `SECURITY JAIL VIOLATION: Path '${targetPath}' escapes worktree root via hardlink to external inode`
      );
    }
  }

  private async handleReadFile(
    filePath: string,
    worktreeRoot: string,
    maxBytes: number = 2 * 1024 * 1024,
    context?: ToolExecutionContext
  ): Promise<string> {
    const target = this.resolveJailedPath(filePath, worktreeRoot);
    let fd: number;
    try {
      fd = fs.openSync(target, 'r');
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        throw new Error(`File not found: ${filePath}`);
      }
      if (err?.code === 'EISDIR' || err?.code === 'EPERM') {
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
          throw new Error(`Cannot read '${filePath}': Target is a directory. Use listDirectory instead.`);
        }
      }
      throw err;
    }

    try {
      const stat = fs.fstatSync(fd);
      if (stat.isDirectory()) {
        throw new Error(`Cannot read '${filePath}': Target is a directory. Use listDirectory instead.`);
      }

      if (stat.size > maxBytes) {
        if (this.db && context?.projectId) {
          try {
            const hash = crypto.createHash('sha256');
            const chunkSize = 65536;
            const chunkBuf = Buffer.allocUnsafe(chunkSize);
            let offset = 0;
            while (true) {
              const bytesReadChunk = fs.readSync(fd, chunkBuf, 0, chunkSize, offset);
              if (bytesReadChunk <= 0) break;
              hash.update(bytesReadChunk === chunkSize ? chunkBuf : chunkBuf.subarray(0, bytesReadChunk));
              offset += bytesReadChunk;
            }
            const readHash = hash.digest('hex');
            const now = Date.now();
            this.db.execute(
              `INSERT INTO file_revisions (id, project_id, file_path, content_hash, mtime, last_modified_by, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(project_id, file_path) DO UPDATE SET
                 content_hash = excluded.content_hash,
                 mtime = excluded.mtime,
                 last_modified_by = excluded.last_modified_by,
                 updated_at = excluded.updated_at`,
              uuidv4(),
              context.projectId,
              filePath,
              readHash,
              stat.mtimeMs,
              context.agentId || 'reader',
              now
            );
          } catch (err) {
            console.warn(`[TOOL GATEWAY] Failed to register baseline file_revisions for '${filePath}':`, err);
          }
        }

        const buffer = Buffer.alloc(maxBytes);
        const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
        return (
          buffer.toString('utf-8', 0, bytesRead) +
          `\n\n[NOTICE: File '${filePath}' exceeds 2MB (${Math.round(stat.size / 1024)} KB total). First 2MB preview returned.]`
        );
      }

      const buffer = Buffer.alloc(stat.size);
      let totalRead = 0;
      while (totalRead < stat.size) {
        const bytesRead = fs.readSync(fd, buffer, totalRead, stat.size - totalRead, totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      const contentBuffer = totalRead === stat.size ? buffer : buffer.subarray(0, totalRead);

      // Durably record or update baseline file revision hash on read for OCC
      if (this.db && context?.projectId) {
        try {
          const readHash = crypto.createHash('sha256').update(contentBuffer).digest('hex');
          const now = Date.now();
          this.db.execute(
            `INSERT INTO file_revisions (id, project_id, file_path, content_hash, mtime, last_modified_by, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id, file_path) DO UPDATE SET
               content_hash = excluded.content_hash,
               mtime = excluded.mtime,
               last_modified_by = excluded.last_modified_by,
               updated_at = excluded.updated_at`,
            uuidv4(),
            context.projectId,
            filePath,
            readHash,
            stat.mtimeMs,
            context.agentId || 'reader',
            now
          );
        } catch (err) {
          console.warn(`[TOOL GATEWAY] Failed to register baseline file_revisions for '${filePath}':`, err);
        }
      }

      return contentBuffer.toString('utf-8');
    } finally {
      try {
        fs.closeSync(fd);
      } catch (err) {
        console.debug('[tool_gateway] Suppressed exception closing read fd:', err);
      }
    }
  }

  /**
   * Writes file with exponential retry to handle Windows file lock delays (antivirus / search indexers).
   * Supports both UTF-8 string and base64 binary encoding for large file transfers.
   */
  private async handleWriteFile(
    filePath: string,
    content: string | Buffer = '',
    worktreeRoot: string,
    encoding: BufferEncoding = 'utf-8',
    context?: ToolExecutionContext
  ): Promise<void> {
    const target = this.resolveJailedPath(filePath, worktreeRoot);
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      throw new Error(`Cannot write to '${filePath}': Target is an existing directory.`);
    }

    // Optimistic Concurrency Control (OCC) Stale-Write Protection
    if (fs.existsSync(target)) {
      const currentHash = this.computeFileSha256(target);

      if (context?.expectedHash && !context.forceWrite) {
        if (currentHash !== context.expectedHash) {
          throw new StaleWriteConflictError(filePath, currentHash, context.expectedHash);
        }
      } else if (this.db && context?.projectId && !context?.forceWrite) {
        const rev = this.db.queryOne<{ content_hash: string }>(
          `SELECT content_hash FROM file_revisions WHERE project_id = ? AND file_path = ?`,
          context.projectId,
          filePath
        );
        if (rev && rev.content_hash !== currentHash) {
          throw new StaleWriteConflictError(filePath, currentHash, rev.content_hash);
        }
      }
    }

    const dir = path.dirname(target);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    let attempts = 0;
    const maxAttempts = 3;
    const delays = [50, 150, 300];

    const safeContent = content ?? '';
    const buffer = Buffer.isBuffer(safeContent)
      ? safeContent
      : encoding === 'base64'
      ? Buffer.from(safeContent, 'base64')
      : Buffer.from(safeContent, 'utf-8');

    // Hardlink copy-on-write decoupling: if target shares an inode with multiple links, sever before writing
    if (fs.existsSync(target)) {
      try {
        const lstat = fs.lstatSync(target);
        if (lstat.isFile() && (lstat.nlink ?? 1) > 1) {
          fs.unlinkSync(target);
        }
      } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
    }

    while (attempts < maxAttempts) {
      try {
        fs.writeFileSync(target, buffer);
        break;
      } catch (err: any) {
        attempts++;
        if ((err.code === 'EBUSY' || err.code === 'EPERM') && attempts < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, delays[attempts - 1]));
        } else {
          throw new Error(`Failed to write file '${filePath}': ${err.message}`);
        }
      }
    }

    // Durably record or update file revision hash in file_revisions table
    if (this.db && context?.projectId) {
      try {
        const newHash = crypto.createHash('sha256').update(buffer).digest('hex');
        const now = Date.now();
        this.db.execute(
          `INSERT INTO file_revisions (id, project_id, file_path, content_hash, mtime, last_modified_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, file_path) DO UPDATE SET
             content_hash = excluded.content_hash,
             mtime = excluded.mtime,
             last_modified_by = excluded.last_modified_by,
             updated_at = excluded.updated_at`,
          uuidv4(),
          context.projectId,
          filePath,
          newHash,
          now,
          context.agentId || 'system',
          now
        );
        this.db.execute(
          `INSERT INTO artifacts (id, project_id, run_id, task_id, kind, uri, sha256, metadata_json, created_at)
           VALUES (?, ?, ?, NULL, 'file_write', ?, ?, ?, ?)`,
          `art-${uuidv4()}`,
          context.projectId,
          context.runId || null,
          `file://${target.replace(/\\/g, '/')}`,
          newHash,
          JSON.stringify({ filePath, bytesWritten: buffer.length }),
          now
        );
      } catch (err) {
        console.warn(`[TOOL GATEWAY] Failed to update file_revisions for '${filePath}':`, err);
      }
    }
  }

  private async handleListDirectory(dirPath: string, worktreeRoot: string): Promise<string[]> {
    const target = this.resolveJailedPath(dirPath, worktreeRoot);
    if (!fs.existsSync(target)) {
      throw new Error(`Directory not found: ${dirPath}`);
    }
    return fs.readdirSync(target);
  }

  private computeFileSha256(filePath: string): string {
    const fd = fs.openSync(filePath, 'r');
    try {
      const hash = crypto.createHash('sha256');
      const chunkSize = 65536;
      const chunkBuf = Buffer.allocUnsafe(chunkSize);
      let offset = 0;
      while (true) {
        const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkSize, offset);
        if (bytesRead <= 0) break;
        hash.update(bytesRead === chunkSize ? chunkBuf : chunkBuf.subarray(0, bytesRead));
        offset += bytesRead;
      }
      return hash.digest('hex');
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  private hasForbiddenShellSecretAccess(
    command: string,
    worktreeRoot: string,
    projectRoot?: string,
    depth = 0
  ): boolean {
    const protectedBasenames = new Set([
      'ipc_auth.token',
      'vault.key',
      'vault.key.next',
      'kin_storage.sqlite',
      'kin_storage.sqlite-wal',
      'kin_storage.sqlite-shm',
    ]);

    const collapseConcat = (raw: string): string => {
      let s = raw;
      for (let i = 0; i < 20; i++) {
        const next = s.replace(/['"]\s*\+\s*['"]/g, '');
        if (next === s) break;
        s = next;
      }
      return s;
    };

    const collapseAllPlusConcat = (raw: string): string => raw.replace(/\s*\+\s*/g, '');

    const unwrapPsSubexprs = (raw: string): string => {
      let s = raw;
      for (let i = 0; i < 10; i++) {
        const next = s.replace(/\$\(\s*(['"]?)([^()$'"]+)\1\s*\)/g, '$2');
        if (next === s) break;
        s = next;
      }
      return s;
    };

    const collapsePsJoin = (raw: string): string => {
      if (!/-join\b/i.test(raw)) return raw;
      return raw
        .replace(/['"]\s*,\s*['"]/g, '')
        .replace(/\s*,\s*/g, '')
        .replace(/[()]/g, '');
    };

    const splitPsFormatArgs = (argsStr: string): string[] => {
      const args: string[] = [];
      let current = '';
      let quote: string | null = null;
      for (let i = 0; i < argsStr.length; i++) {
        const ch = argsStr[i];
        if (quote) {
          if (ch === quote) {
            quote = null;
          } else {
            current += ch;
          }
        } else if (ch === "'" || ch === '"') {
          quote = ch;
        } else if (ch === ',') {
          args.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
      if (current.trim() || args.length > 0) {
        args.push(current.trim());
      }
      return args;
    };

    const expandPsFormatOps = (raw: string): string => {
      if (!/\s-f\s/i.test(raw)) return raw;
      let s = raw;
      for (let i = 0; i < 5; i++) {
        const next = s.replace(
          /(['"])((?:(?!\1)[^\r\n])*?)\1\s+-f\s+([^\r\n;|&<>()]+)/gi,
          (_full, _q, template: string, argsPart: string) => {
            const args = splitPsFormatArgs(argsPart);
            return template.replace(/\{(\d+)(?:[^}]*)\}/g, (m, idx) => {
              const n = Number(idx);
              return n < args.length ? args[n] : m;
            });
          }
        );
        if (next === s) break;
        s = next;
      }
      return s;
    };

    const deobfuscateShell = (raw: string, unescapeQuotes = false): string => {
      let s = raw.replace(/[\^`]/g, '');
      if (unescapeQuotes) {
        s = s.replace(/\\"/g, '"').replace(/\\'/g, "'");
      }
      return collapseConcat(s).replace(/['"]+/g, '');
    };

    const expandInlineVars = (raw: string): string => {
      const vars = new Map<string, string>();
      let m: RegExpExecArray | null;
      const cmdQuotedSetRx = /\bset\s+"([a-zA-Z_][a-zA-Z0-9_]*)=([^"\r\n]*)"/gi;
      while ((m = cmdQuotedSetRx.exec(raw)) !== null) {
        vars.set(m[1].toLowerCase(), m[2]);
      }
      const cmdSetRx = /\bset\s+([a-zA-Z_][a-zA-Z0-9_]*)=([^&\r\n|;<>]+)/gi;
      while ((m = cmdSetRx.exec(raw)) !== null) {
        const key = m[1].toLowerCase();
        if (!vars.has(key)) {
          vars.set(key, m[2].replace(/^['"]|['"]$/g, '').trimEnd());
        }
      }
      const quotedAssignRx = /\$?([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(['"])([^\r\n]*?)\2/g;
      while ((m = quotedAssignRx.exec(raw)) !== null) {
        vars.set(m[1].toLowerCase(), m[3]);
      }
      const bareAssignRx = /(?:^|[;\s&|])\$?([a-zA-Z_][a-zA-Z0-9_]*)=([^\s"'`;&|<>()\r\n]+)/g;
      while ((m = bareAssignRx.exec(raw)) !== null) {
        const key = m[1].toLowerCase();
        if (!vars.has(key)) {
          vars.set(key, m[2]);
        }
      }
      if (vars.size === 0) return raw;

      let expanded = raw;
      for (let pass = 0; pass < 3; pass++) {
        const before = expanded;
        expanded = expanded
          .replace(/%([a-zA-Z_][a-zA-Z0-9_]*)%/g, (full, name) => vars.get(name.toLowerCase()) ?? full)
          .replace(/!([a-zA-Z_][a-zA-Z0-9_]*)!/g, (full, name) => vars.get(name.toLowerCase()) ?? full)
          .replace(/\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (full, name) => vars.get(name.toLowerCase()) ?? full)
          .replace(/\$([a-zA-Z_][a-zA-Z0-9_]*)\b/g, (full, name) => vars.get(name.toLowerCase()) ?? full);
        if (expanded === before) break;
      }
      return expanded;
    };

    const preprocessPsAndVars = (raw: string, unescapeQuotes: boolean): string => {
      let s = raw.replace(/[\^`]/g, '');
      if (unescapeQuotes) {
        s = s.replace(/\\"/g, '"').replace(/\\'/g, "'");
      }
      s = collapseConcat(s);
      s = expandInlineVars(s);
      s = unwrapPsSubexprs(s);
      s = expandPsFormatOps(s);
      s = collapsePsJoin(s);
      s = expandInlineVars(s);
      return s;
    };

    const concatCollapsedCmd = collapseConcat(command);
    const deobfuscatedCmd = deobfuscateShell(command, false);
    const unescapedDeobfuscatedCmd = deobfuscateShell(command, true);
    const expandedCmd = expandInlineVars(concatCollapsedCmd);
    const expandedDeobfuscatedCmd = expandInlineVars(deobfuscatedCmd);
    const deobfExpandedCmd = deobfuscateShell(expandedCmd, false);
    const preRawCmd = preprocessPsAndVars(command, false);
    const preUnescapedCmd = preprocessPsAndVars(command, true);
    const deobfPreRawCmd = unwrapPsSubexprs(deobfuscateShell(preRawCmd, false));
    const deobfPreUnescapedCmd = unwrapPsSubexprs(deobfuscateShell(preUnescapedCmd, true));
    const variants = Array.from(
      new Set([
        command,
        concatCollapsedCmd,
        deobfuscatedCmd,
        unescapedDeobfuscatedCmd,
        expandedCmd,
        expandedDeobfuscatedCmd,
        deobfExpandedCmd,
        collapseAllPlusConcat(deobfExpandedCmd),
        preRawCmd,
        preUnescapedCmd,
        deobfPreRawCmd,
        deobfPreUnescapedCmd,
        collapseAllPlusConcat(deobfPreRawCmd),
        collapseAllPlusConcat(deobfPreUnescapedCmd),
        unwrapPsSubexprs(collapseAllPlusConcat(deobfPreRawCmd)),
        unwrapPsSubexprs(collapseAllPlusConcat(deobfPreUnescapedCmd)),
      ])
    );

    for (const v of variants) {
      const lowerV = v.toLowerCase();
      for (const name of protectedBasenames) {
        if (lowerV.includes(name)) return true;
      }
    }

    if (depth < 3 && variants.some((v) => /\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(v))) {
      const encFlagRx =
        /(?:^|[\s"'`])[-/](?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)(?:\s+|[=:])["']?([A-Za-z0-9+/=_-]{4,})["']?/gi;
      const seenB64 = new Set<string>();
      for (const v of variants) {
        encFlagRx.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = encFlagRx.exec(v)) !== null) {
          const rawB64 = match[1];
          if (!rawB64 || seenB64.has(rawB64)) continue;
          seenB64.add(rawB64);
          try {
            const normalizedB64 = rawB64.replace(/-/g, '+').replace(/_/g, '/');
            const buf = Buffer.from(normalizedB64, 'base64');
            if (buf.length === 0) continue;
            const decodedCandidates = [
              buf.toString('utf16le'),
              buf.toString('utf8'),
            ];
            for (const decoded of decodedCandidates) {
              const cleaned = decoded.replace(/\0/g, '').trim();
              if (cleaned && this.hasForbiddenShellSecretAccess(cleaned, worktreeRoot, projectRoot, depth + 1)) {
                return true;
              }
            }
          } catch {
            // Ignore malformed base64
          }
        }
      }
    }

    const expandEnvPrefix = (tok: string): string => {
      const home = process.env.USERPROFILE || process.env.HOME || '';
      const appData = process.env.APPDATA || '';
      const dataDir = getDataDirectory();
      let out = tok;
      if (out === '~' || out.startsWith('~/') || out.startsWith('~\\')) {
        out = path.join(home, out.slice(1));
      }
      out = out
        .replace(/\$env:APPDATA\b/gi, appData)
        .replace(/\$env:USERPROFILE\b/gi, home)
        .replace(/\$env:KIN_DATA_DIR\b/gi, dataDir)
        .replace(/%APPDATA%/gi, appData)
        .replace(/%USERPROFILE%/gi, home)
        .replace(/%KIN_DATA_DIR%/gi, dataDir)
        .replace(/\$HOME\b/gi, home)
        .replace(/\$APPDATA\b/gi, appData)
        .replace(/\$KIN_DATA_DIR\b/gi, dataDir);
      return out;
    };

    const matchesWildcardProtected = (base: string): boolean => {
      if (!/[*?]/.test(base)) return protectedBasenames.has(base);
      if (base.replace(/[*?.]/g, '').length < 3) return false;
      try {
        const escaped = base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
        const rx = new RegExp(`^${escaped}$`, 'i');
        for (const p of protectedBasenames) {
          if (rx.test(p)) return true;
        }
      } catch {}
      return false;
    };

    const dataDir = this.normalizeFsPath(getDataDirectory());
    const roots = [worktreeRoot];
    if (projectRoot && path.resolve(projectRoot) !== path.resolve(worktreeRoot)) {
      roots.push(projectRoot);
    }

    const rawTokens = Array.from(
      new Set([
        ...command.split(/[\s"'`|&;<>()=]+/).map((t) => t.trim()).filter(Boolean),
        ...variants.flatMap((v) => v.split(/[\s|&;<>()=]+/).map((t) => t.trim()).filter(Boolean)),
      ])
    );

    for (const rawTok of rawTokens) {
      const tok = expandEnvPrefix(rawTok);
      const tokBase = path.basename(tok.replace(/\\/g, '/')).toLowerCase();
      if (matchesWildcardProtected(tokBase)) {
        return true;
      }

      if (/[*?]/.test(tok)) {
        if (/(?:^|[\\/])\.kin(?:[\\/]|$)/i.test(tok)) {
          return true;
        }
        const dirPart = path.dirname(tok);
        const dirCandidates = path.isAbsolute(dirPart) ? [dirPart] : roots.map((r) => path.resolve(r, dirPart));
        for (const dc of dirCandidates) {
          if (this.isPathWithinRoot(this.normalizeFsPath(dc), dataDir)) {
            return true;
          }
          try {
            if (!fs.existsSync(dc)) continue;
            const realDir = this.normalizeFsPath(fs.realpathSync(dc));
            if (path.basename(realDir).toLowerCase() === '.kin' || this.isPathWithinRoot(realDir, dataDir)) {
              return true;
            }
          } catch {}
        }
      }

      const candidatePaths: string[] = [];
      if (path.isAbsolute(tok)) {
        candidatePaths.push(tok);
      } else {
        for (const r of roots) {
          candidatePaths.push(path.resolve(r, tok));
        }
      }

      for (const cand of candidatePaths) {
        try {
          if (!fs.existsSync(cand)) continue;
          const real = this.normalizeFsPath(fs.realpathSync(cand));
          const realBase = path.basename(real).toLowerCase();
          if (protectedBasenames.has(realBase)) {
            return true;
          }
          if (this.isPathWithinRoot(real, dataDir) && sharedIsSensitivePattern(real.replace(/\\/g, '/'), realBase)) {
            return true;
          }
        } catch {
          // Ignore invalid path tokens
        }
      }
    }

    return false;
  }

  private handleExecuteShell(
    command: string,
    worktreeRoot: string,
    timeoutMs: number,
    abortSignal?: AbortSignal,
    projectRoot?: string
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    if (!command || typeof command !== 'string' || !command.trim()) {
      return Promise.reject(new Error('Shell command must be a non-empty string.'));
    }
    if (this.hasForbiddenShellSecretAccess(command, worktreeRoot, projectRoot)) {
      return Promise.reject(new Error("SECURITY DENIAL: Shell access to internal security token or vault key is prohibited."));
    }
    if (abortSignal?.aborted) {
      return Promise.reject(new Error('Shell execution cancelled: AbortSignal is already triggered.'));
    }

    return new Promise((resolve, reject) => {
      const isWin = process.platform === 'win32';
      const pathSep = isWin ? ';' : ':';
      const venvBinDir = isWin ? 'Scripts' : 'bin';

      const candidateRoots: string[] = [worktreeRoot];
      if (projectRoot && path.resolve(projectRoot) !== path.resolve(worktreeRoot)) {
        candidateRoots.push(projectRoot);
      }

      // Use strict system environment allowlist to prevent leaking cloud, git, or provider secrets
      const env = McpClientManager.sanitizeMcpEnv();
      for (const root of candidateRoots) {
        const venvBinPath = path.join(root, '.venv', venvBinDir);
        if (fs.existsSync(venvBinPath)) {
          const existingPath = env.PATH || env.Path || '';
          env.PATH = `${venvBinPath}${pathSep}${existingPath}`;
          env.Path = env.PATH;
          env.VIRTUAL_ENV = path.join(root, '.venv');
          break;
        }
      }

      let hasAborted = false;
      let onAbort: (() => void) | undefined;
      const killProcessTree = (pid?: number, childProc?: ReturnType<typeof exec>) => {
        if (!pid) return;
        if (isWin) {
          exec(`taskkill /pid ${pid} /T /F`, () => {});
        } else {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            try {
              childProc?.kill('SIGKILL');
            } catch (err) {
              console.debug('[tool_gateway] Suppressed exception in catch block:', err);
            }
          }
        }
      };

      const child = exec(
        command,
        {
          cwd: worktreeRoot,
          env,
          timeout: timeoutMs,
          maxBuffer: 15 * 1024 * 1024, // 15MB max buffer
          windowsHide: true,
          shell: isWin ? 'cmd.exe' : '/bin/bash',
          ...(!isWin ? { detached: true } : {}),
        } as any,
        (error, stdout, stderr) => {
          if (abortSignal && onAbort) {
            abortSignal.removeEventListener('abort', onAbort);
          }
          if (hasAborted) return;
          if (error && error.killed) {
            killProcessTree(child.pid, child);
            return reject(new Error(`Shell execution timed out after ${timeoutMs}ms: ${command}`));
          }

          resolve({
            stdout: stdout.toString(),
            stderr: stderr.toString(),
            exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          });
        }
      );

      if (abortSignal) {
        if (abortSignal.aborted) {
          hasAborted = true;
          try {
            killProcessTree(child.pid, child);
          } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
          return reject(new Error('Shell execution cancelled by operator via AbortSignal.'));
        }

        onAbort = () => {
          hasAborted = true;
          try {
            killProcessTree(child.pid, child);
          } catch (err) { console.debug("[tool_gateway] Suppressed exception in catch block:", err); }
          reject(new Error('Shell execution cancelled by operator via AbortSignal.'));
        };
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}
