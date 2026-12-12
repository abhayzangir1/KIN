// ============================================================================
// KIN SENTINEL AUTHORIZATION PLANE
// Rigorous execution barrier enforcing fail-closed capabilities,
// destructive/irreversible action gates, secret resolution, and audit logging.
// ============================================================================

import { AutonomyMode, RiskLevel } from '../domain/types.js';
import { PolicyEngine, ActionEvaluationRequest, PolicyEvaluationResult } from '../policy/policy_engine.js';
import { SecretBroker } from './secret_broker.js';
import type { KinDatabase } from '../storage/db.js';
import * as crypto from 'node:crypto';

function canonicalJson(obj: any): string {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

export interface SentinelCheckRequest {
  agentId: string;
  runId?: string;
  parentRunId?: string;
  toolName: string;
  params: Record<string, any>;
  riskLevel: RiskLevel;
  autonomyMode: AutonomyMode;
  agentCapabilities: string[];
  parentCapabilities?: string[];
  subagentApprovedWhitelist?: {
    permittedPaths?: string[];
    permittedCommands?: string[];
  };
  authorizationToken?: string;
}

export interface SentinelDecision {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
  isDestructive: boolean;
  sanitizedParams: Record<string, any>;
}

export class Sentinel {
  private static instance: Sentinel;
  private policyEngine: PolicyEngine;
  private secretBroker: SecretBroker;
  private validApprovalTokens: Map<string, { toolName: string; runId?: string; paramDigest?: string; expiresAt: number }> = new Map();
  private taintedRuns: Map<string, Set<string>> = new Map();

  private constructor() {
    this.policyEngine = new PolicyEngine();
    this.secretBroker = SecretBroker.getInstance();
  }

  public markRunTainted(runId: string, source: string, db?: KinDatabase): void {
    if (!runId) return;
    db?.execute('UPDATE agent_runs SET external_content_requires_approval = 1 WHERE id = ? AND external_content_requires_approval = 0', runId);
    let sources = this.taintedRuns.get(runId);
    if (!sources) {
      sources = new Set<string>();
      this.taintedRuns.set(runId, sources);
    }
    sources.add(source);
  }

  public isRunTainted(runId?: string): boolean {
    if (!runId) return false;
    const sources = this.taintedRuns.get(runId);
    return !!sources && sources.size > 0;
  }

  public getTaintSources(runId?: string): string[] {
    if (!runId) return [];
    return Array.from(this.taintedRuns.get(runId) || []);
  }

  public clearRunTaint(runId: string): void {
    if (!runId) return;
    this.taintedRuns.delete(runId);
  }

  private isTaintEscalationSink(toolName: string, params: Record<string, any> = {}): boolean {
    const lower = toolName.toLowerCase();
    if (
      lower === 'executeshell' ||
      lower === 'execute_command' ||
      lower === 'shell' ||
      lower === 'execute' ||
      lower === 'terminal' ||
      lower === 'bash' ||
      lower === 'cmd' ||
      lower === 'run_command' ||
      lower === 'execute_code' ||
      lower === 'sendexternalmessage' ||
      lower === 'send_external_message' ||
      lower === 'sendwebhookmessage' ||
      lower === 'send_webhook_message'
    ) {
      return true;
    }
    if (lower === 'writefile' || lower === 'write_file' || lower === 'editfile' || lower === 'edit_file') {
      const target = String(params?.filePath || params?.path || '').replace(/\\/g, '/').toLowerCase();
      if (
        target.includes('.kin/') ||
        target.includes('.git/') ||
        target.endsWith('.env') ||
        target.includes('.env.') ||
        target.endsWith('hooks.json') ||
        target.endsWith('mcp.json') ||
        target.endsWith('plugin.json') ||
        target.endsWith('skill.md') ||
        target.endsWith('package.json')
      ) {
        return true;
      }
    }
    return false;
  }

  public static getInstance(): Sentinel {
    if (!Sentinel.instance) {
      Sentinel.instance = new Sentinel();
    }
    return Sentinel.instance;
  }

  public getPolicyEngine(): PolicyEngine {
    return this.policyEngine;
  }

  public computeApprovalDigest(toolName: string, runId?: string, params?: Record<string, any>): string {
    const canonical = params ? canonicalJson(params) : '';
    return crypto
      .createHash('sha256')
      .update(`${toolName}:${runId || '*'}:${canonical}`)
      .digest('hex');
  }

  public hasApprovalToken(token: string): boolean {
    const entry = this.validApprovalTokens.get(token);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      this.validApprovalTokens.delete(token);
      return false;
    }
    return true;
  }

  /**
   * Registers a single-use authorization token generated by operator approval.
   */
  public registerApprovalToken(
    token: string,
    toolName: string,
    ttlMs: number = 300000,
    runId?: string,
    paramsOrDigest?: Record<string, any> | string
  ): void {
    let paramDigest: string;
    if (typeof paramsOrDigest === 'string') {
      paramDigest = paramsOrDigest;
    } else if (paramsOrDigest && typeof paramsOrDigest === 'object' && Object.keys(paramsOrDigest).length > 0) {
      paramDigest = this.computeApprovalDigest(toolName, runId || '*', paramsOrDigest);
    } else {
      paramDigest = '*';
    }

    this.validApprovalTokens.set(token, {
      toolName,
      runId,
      paramDigest,
      expiresAt: Date.now() + ttlMs,
    });
  }

  /**
   * Consumes a single-use authorization token.
   */
  public consumeApprovalToken(
    token: string,
    toolName: string,
    runId?: string,
    paramsOrDigest?: Record<string, any> | string
  ): boolean {
    const entry = this.validApprovalTokens.get(token);
    if (!entry) return false;

    if (Date.now() > entry.expiresAt) {
      this.validApprovalTokens.delete(token);
      return false;
    }

    if (entry.toolName !== toolName && entry.toolName !== '*') {
      return false;
    }

    if (entry.runId && runId && entry.runId !== '*' && entry.runId !== runId) {
      return false;
    }

    if (!entry.paramDigest) {
      return false;
    }

    if (entry.paramDigest !== '*') {
      let candidateDigest: string | undefined;
      if (typeof paramsOrDigest === 'string') {
        candidateDigest = paramsOrDigest;
      } else if (paramsOrDigest && typeof paramsOrDigest === 'object') {
        candidateDigest = this.computeApprovalDigest(toolName, entry.runId || '*', paramsOrDigest);
      } else {
        candidateDigest = this.computeApprovalDigest(toolName, entry.runId || '*', {});
      }
      if (!candidateDigest || candidateDigest !== entry.paramDigest) {
        return false;
      }
    }

    this.validApprovalTokens.delete(token);
    return true;
  }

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

    if (toolName === 'mcp:call' || toolName === 'mcp_call' || toolName === 'mcpCall') {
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
      toolName === 'load_skill' ||
      toolName === 'loadSkill' ||
      toolName === 'delete_skill' ||
      toolName === 'deleteSkill' ||
      toolName === 'dispose_tool' ||
      toolName === 'disposeTool'
    ) {
      return { primary: 'skills:manage', aliases: ['skills:manage', 'skills', 'skill', 'agent:coordinate', 'create_skill', 'createSkill', 'import_skill', 'importSkill', 'execute_skill', 'executeSkill', 'load_skill', 'loadSkill', 'delete_skill', 'deleteSkill', 'dispose_tool', 'disposeTool', toolName, '*'] };
    }

    switch (toolName) {
      case 'create_skill':
      case 'createSkill':
      case 'import_skill':
      case 'importSkill':
      case 'execute_skill':
      case 'executeSkill':
      case 'load_skill':
      case 'loadSkill':
      case 'delete_skill':
      case 'deleteSkill':
      case 'dispose_tool':
      case 'disposeTool':
        return { primary: 'skills:manage', aliases: ['skills:manage', 'skills', 'skill', 'agent:coordinate', 'create_skill', 'createSkill', 'import_skill', 'importSkill', 'execute_skill', 'executeSkill', 'load_skill', 'loadSkill', 'delete_skill', 'deleteSkill', 'dispose_tool', 'disposeTool', '*'] };

      case 'read_spill':
      case 'readSpill':
      case 'readFile':
      case 'read_file':
      case 'listDirectory':
      case 'list_directory':
      case 'grep':
      case 'glob':
        return { primary: 'fs:read', aliases: ['fs:read', 'fs_read', 'read', 'fs', 'read_spill', 'readSpill', 'readFile', 'read_file', 'listDirectory', 'list_directory', 'grep', 'glob'] };
      case 'writeFile':
      case 'write_file':
      case 'editFile':
      case 'edit_file':
        return { primary: 'fs:write', aliases: ['fs:write', 'fs_write', 'write', 'fs', 'writeFile', 'write_file', 'editFile', 'edit_file'] };
      case 'executeShell':
      case 'execute_command':
      case 'execute_code':
      case 'shell':
      case 'execute':
      case 'terminal':
      case 'bash':
      case 'cmd':
      case 'run_command':
        return { primary: 'shell:exec', aliases: ['shell:exec', 'shell', 'exec', 'execute', 'terminal', 'bash', 'cmd', 'run_command', 'execute_command'] };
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
      case 'launchApp':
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
        return { primary: 'gui:desktop', aliases: ['gui:desktop', 'gui', 'desktop', 'computer', 'launchApp', 'gui_desktop'] };
      case 'schedule':
      case 'cancelSchedule':
      case 'listSchedules':
        return { primary: 'schedule:cron', aliases: ['schedule:cron', 'schedule', 'cron'] };
      case 'rememberPrivate':
      case 'remember_private':
      case 'recallPrivate':
      case 'recall_private':
      case 'rememberProject':
      case 'remember_project':
      case 'rememberChannel':
      case 'remember_channel':
      case 'recallChannel':
      case 'recall_channel':
        return { primary: 'memory:manage', aliases: ['memory:manage', 'memory:write', 'memory:read', 'memory', 'rememberChannel', 'remember_channel', 'agent:coordinate', '*'] };
      case 'sendDirectMessage':
      case 'send_direct_message':
      case 'directMessage':
      case 'channel_post':
      case 'channelPost':
      case 'awaitBoardWakeup':
      case 'await_board_wakeup':
        return { primary: 'chat:write', aliases: ['chat:write', 'chat', 'sendDirectMessage', 'send_direct_message', 'directMessage', 'channel_post', 'awaitBoardWakeup', 'agent:coordinate', 'agent:delegate', 'delegate', 'agent', '*'] };
      case 'delegateToAgent':
      case 'delegate_to_agent':
      case 'coordinateWithAgent':
      case 'coordinate_with_agent':
      case 'delegateTask':
      case 'delegate':
      case 'run_workflow':
      case 'runWorkflow':
        return { primary: 'agent:delegate', aliases: ['agent:delegate', 'delegate', 'agent', 'delegateToAgent', 'delegate_to_agent', 'coordinateWithAgent', 'coordinate_with_agent', 'delegateTask', 'run_workflow', '*'] };
      case 'proposePlanAdjustment':
      case 'propose_plan_adjustment':
        return { primary: 'agent:plan_adjustment', aliases: ['agent:plan_adjustment', 'plan:propose', 'write:goals', 'agent:delegate', 'delegate', 'proposePlanAdjustment', '*'] };
      case 'hireSpecialist':
      case 'hire_specialist':
      case 'hireAgent':
      case 'assignCoworker':
      case 'assign_coworker':
      case 'callMeeting':
      case 'call_meeting':
        return { primary: 'agent:hire', aliases: ['agent:hire', 'agent:delegate', 'delegate', 'agent', 'hireSpecialist', 'hire_specialist', 'hireAgent', 'assignCoworker', 'callMeeting', '*'] };
      default:
        return { primary: 'unknown:deny', aliases: ['unknown:deny', 'deny'] };
    }
  }

  /**
   * Authoritative Sentinel Risk Assessment.
   * Classifies actions according to real system impact, preventing callers from under-declaring risk.
   */
  public evaluateRisk(toolName: string, params: Record<string, any> = {}, callerRisk?: RiskLevel): RiskLevel {
    if (callerRisk === 'CRITICAL') {
      return 'CRITICAL';
    }

    const safeParams = params || {};

    // Root security credential access elevation: direct access to vault.key, kin_storage.sqlite*, or ipc_auth.token is CRITICAL
    const candidatePath = (
      safeParams.filePath ||
      safeParams.path ||
      safeParams.targetFile ||
      safeParams.targetPath ||
      safeParams.dirPath ||
      safeParams.file ||
      ''
    ).toLowerCase();

    if (
      candidatePath.includes('vault.key') ||
      candidatePath.includes('ipc_auth.token') ||
      candidatePath.includes('kin_storage.sqlite')
    ) {
      return 'CRITICAL';
    }

    const lowerTool = toolName.toLowerCase();

    if (
      lowerTool.includes('droptable') ||
      lowerTool.includes('purgedatabase')
    ) {
      return 'CRITICAL';
    }

    // Unified first-class capabilities risk classification
    if (toolName === 'computer') {
      const act = safeParams.action;
      if (act === 'screenshot' || act === 'list_windows' || act === 'cursor_position' || act === 'inspect_ui') return 'LOW';
      if (act === 'type' || act === 'key' || act === 'send_key') return 'HIGH';
      return 'MEDIUM';
    }

    if (toolName === 'application') {
      const act = safeParams.action;
      if (act === 'list' || act === 'list_windows') return 'LOW';
      if (act === 'close') return 'HIGH';
      return 'MEDIUM';
    }

    if (toolName === 'browser') {
      const act = safeParams.action;
      if (act === 'inspect' || act === 'screenshot' || act === 'status') return 'LOW';
      if (act === 'type' || act === 'evaluate' || act === 'step' || act === 'close') return 'HIGH';
      return 'MEDIUM';
    }

    // High consequence UI & OS mutations
    if (
      toolName === 'desktopType' ||
      toolName === 'desktopSendKey' ||
      toolName === 'desktopLaunchApp' ||
      toolName === 'desktopCloseWindow' ||
      toolName === 'browserType' ||
      toolName === 'browserEvaluate' ||
      toolName === 'browserClose' ||
      toolName === 'browserStep'
    ) {
      return 'HIGH';
    }

    // Read-only inspection tools
    if (
      toolName === 'readFile' ||
      toolName === 'listDirectory' ||
      toolName === 'schedule' ||
      toolName === 'cancelSchedule' ||
      toolName === 'listSchedules' ||
      toolName === 'desktopScreenshot' ||
      toolName === 'desktopDiscoverApps' ||
      toolName === 'desktopListWindows' ||
      toolName === 'browserInspect' ||
      toolName === 'browserScreenshot' ||
      toolName === 'rememberPrivate' ||
      toolName === 'remember_private' ||
      toolName === 'recallPrivate' ||
      toolName === 'recall_private' ||
      toolName === 'rememberProject' ||
      toolName === 'remember_project' ||
      toolName === 'sendDirectMessage' ||
      toolName === 'send_direct_message' ||
      toolName === 'directMessage' ||
      toolName === 'webSearch' ||
      toolName === 'web_search' ||
      ((toolName === 'fetchUrl' || toolName === 'fetch_url') && (!safeParams.method || safeParams.method.toUpperCase() === 'GET'))
    ) {
      const targetPath = (safeParams.filePath || safeParams.path || '').toLowerCase();
      if (
        targetPath.includes('.env') ||
        targetPath.includes('.ssh') ||
        targetPath.includes('id_rsa') ||
        targetPath.includes('id_ed25519') ||
        targetPath.includes('vault.key') ||
        targetPath.includes('ipc_auth.token') ||
        targetPath.includes('.aws') ||
        targetPath.includes('.azure') ||
        targetPath.includes('kin_storage.sqlite')
      ) {
        return 'HIGH';
      }
      return 'LOW';
    }

    // Shell tool evaluation
    if (lowerTool === 'executeshell' || lowerTool === 'shell') {
      const rawCmd = (safeParams.command || '').trim();
      const cmd = rawCmd.toLowerCase();

      // Database tampering / DB file manipulation / privilege escalation
      if (
        /\bsqlite3?\b/i.test(cmd) ||
        /\b(kin_storage\.sqlite|\.sqlite)\b/i.test(cmd) ||
        (/\b(workspaces|agent_identities|approvals|event_journal|managed_credentials|vault_items)\b/i.test(cmd) && /\b(update|delete|insert|drop|alter)\b/i.test(cmd))
      ) {
        return 'CRITICAL';
      }

      // Explicit disk format
      if (/\bformat\s+[a-z]:/i.test(cmd)) {
        return 'CRITICAL';
      }

      // Network exfiltration & out-of-band egress
      if (
        /\b(curl|wget|nc|netcat|ncat|socat|telnet|ssh|scp|sftp|rsync|ftp)\b/i.test(cmd) ||
        /\b(invoke-webrequest|invoke-restmethod|iwr|irm)\b/i.test(cmd)
      ) {
        return 'HIGH';
      }

      // Root security credentials access in shell is CRITICAL
      if (
        /\.kin[\\\/](vault\.key|ipc_auth\.token)/i.test(cmd) ||
        /\b(vault\.key|ipc_auth\.token)\b/i.test(cmd)
      ) {
        return 'CRITICAL';
      }

      // Credential theft / private key access / secrets reconnaissance
      if (
        /\.env(\.[a-z0-9_-]+)?\b/i.test(cmd) ||
        /\.ssh[\\\/](id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts)/i.test(cmd) ||
        /\b(id_rsa|id_ed25519|id_ecdsa|id_dsa)\b/i.test(cmd) ||
        /\.aws[\\\/]credentials/i.test(cmd)
      ) {
        return 'HIGH';
      }

      // Arbitrary interpreter / subshell execution
      if (
        /\b(python3?|node|perl|ruby|php)\s+(-c|-e|--eval|-r)\b/i.test(cmd) ||
        /\b(bash|sh|zsh|csh|tcsh|powershell|pwsh)\s+(-c|-enc|-encodedcommand|-command)\b/i.test(cmd) ||
        /\bbase64\s+(-d|--decode)\s*\|\s*(ba|z)?sh\b/i.test(cmd) ||
        /\|\s*(bash|sh|zsh|powershell|pwsh)\b/i.test(cmd)
      ) {
        return 'HIGH';
      }

      // System persistence / process termination / startup modification
      if (
        /\bcrontab\b/i.test(cmd) ||
        />>?\s*~?[\\\/]?(\.bashrc|\.zshrc|\.profile|\.bash_profile)/i.test(cmd) ||
        /\b(pkill|killall|taskkill)\b/i.test(cmd) ||
        /\bkill\s+-9\b/i.test(cmd)
      ) {
        return 'HIGH';
      }

      // System package installation & remote repository mutation
      if (
        /\b(npm|pnpm|yarn)\s+install\s+(-g|--global)\b/i.test(cmd) ||
        /\bpip\s+install\s+(--break-system-packages|-g)\b/i.test(cmd) ||
        /\b(gem|cargo)\s+install\b/i.test(cmd) ||
        /\bgit\s+push\b/i.test(cmd)
      ) {
        return 'HIGH';
      }

      // Destructive file deletion / system mutation
      if (
        cmd.includes('rm -rf') ||
        cmd.includes('remove-item') ||
        cmd.includes('npm install') ||
        cmd.includes('pip install') ||
        cmd.includes('drop table') ||
        cmd.includes('shutdown') ||
        cmd.includes('reboot') ||
        cmd.includes('chmod') ||
        cmd.includes('git reset --hard')
      ) {
        return 'HIGH';
      }

      return callerRisk === 'HIGH' ? 'HIGH' : 'MEDIUM';
    }

    // Safe reversible operations & UI navigation
    if (
      toolName === 'writeFile' ||
      toolName === 'create_skill' ||
      toolName === 'createSkill' ||
      toolName === 'import_skill' ||
      toolName === 'importSkill' ||
      toolName === 'execute_skill' ||
      toolName === 'executeSkill' ||
      toolName === 'delete_skill' ||
      toolName === 'deleteSkill' ||
      toolName === 'dispose_tool' ||
      toolName === 'disposeTool' ||
      toolName === 'hireSpecialist' ||
      toolName === 'hire_specialist' ||
      toolName === 'hireAgent' ||
      toolName === 'assignCoworker' ||
      toolName === 'assign_coworker' ||
      toolName === 'inviteToChannel' ||
      toolName === 'callMeeting' ||
      toolName === 'call_meeting' ||
      toolName === 'conveneMeeting' ||
      toolName === 'delegateToAgent' ||
      toolName === 'delegate_to_agent' ||
      toolName === 'coordinateWithAgent' ||
      toolName === 'coordinate_with_agent' ||
      toolName === 'delegateTask' ||
      toolName === 'delegate' ||
      ((toolName === 'fetchUrl' || toolName === 'fetch_url') && safeParams.method && safeParams.method.toUpperCase() !== 'GET') ||
      toolName === 'sendExternalMessage' ||
      toolName === 'send_external_message' ||
      toolName === 'sendWebhookMessage' ||
      toolName === 'send_webhook_message' ||
      toolName === 'desktopMouseMove' ||
      toolName === 'desktopMouseClick' ||
      toolName === 'desktopFocusWindow' ||
      toolName === 'browserNavigate' ||
      toolName === 'browserClick'
    ) {
      return 'MEDIUM';
    }

    // Filesystem read / write tools targeting sensitive credentials or database
    if (
      lowerTool === 'readfile' ||
      lowerTool === 'read_file' ||
      lowerTool === 'writefile' ||
      lowerTool === 'write_file' ||
      lowerTool === 'editfile' ||
      lowerTool === 'edit_file'
    ) {
      const targetPath = (safeParams.filePath || safeParams.path || '').toLowerCase();
      if (
        targetPath.includes('.env') ||
        targetPath.includes('.ssh') ||
        targetPath.includes('id_rsa') ||
        targetPath.includes('id_ed25519') ||
        targetPath.includes('vault.key') ||
        targetPath.includes('ipc_auth.token') ||
        targetPath.includes('.aws') ||
        targetPath.includes('.azure') ||
        targetPath.includes('kin_storage.sqlite')
      ) {
        return 'HIGH';
      }
    }

    if (callerRisk) return callerRisk;
    return 'MEDIUM';
  }

  /**
   * Authoritative check for non-reversible or destructive operations.
   */
  public isDestructiveAction(toolName: string, params: Record<string, any>): { isDestructive: boolean; reason?: string } {
    const lowerTool = toolName.toLowerCase();

    // Registry management tools (protected by skills:manage capability & built-in guards)
    const normalizedTool = lowerTool.replace(/[-_]/g, '');
    if (normalizedTool === 'deleteskill' || normalizedTool === 'disposetool') {
      return { isDestructive: false };
    }

    // 1. Explicit destructive tool names
    if (
      lowerTool.includes('delete') ||
      normalizedTool.includes('removefile') ||
      normalizedTool.includes('droptable') ||
      normalizedTool.includes('truncatedata') ||
      normalizedTool.includes('purgedatabase')
    ) {
      return {
        isDestructive: true,
        reason: `Tool '${toolName}' is an inherently destructive file/database operation.`,
      };
    }

    // 2. Destructive shell commands
    if (lowerTool === 'executeshell' || lowerTool === 'shell' || lowerTool === 'execute_command' || lowerTool === 'run_command') {
      const rawCmd = (params?.command || '').trim();
      const lowerCmd = rawCmd.toLowerCase();
      const safePrefixes = [
        'echo ', 'git status', 'git diff', 'git log', 'git show',
        'node -v', 'npm test', 'cargo test', 'pwd', 'whoami', 'dir', 'ls '
      ];
      if (safePrefixes.some((p) => lowerCmd.startsWith(p)) && !/[|;&`$<>\r\n]/.test(rawCmd)) {
        return { isDestructive: false };
      }
      const cmd = lowerCmd;
      const destructivePatterns = [
        /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)/i, // rm -rf, rm -fr
        /\brm\s+-r\s+/i,
        /\bdel(\.exe)?\s+\/[a-z]*f/i, // del /f
        /\brmdir\s+\/s/i, // rmdir /s
        /\bformat\s+[a-z]:/i, // format C:
        /\bgit\s+reset\s+--hard\b/i, // git reset --hard
        /\bgit\s+clean\s+-[a-z]*f/i, // git clean -fd
        /\bdrop\s+(table|database|schema)\b/i, // DROP TABLE
        /\btruncate\s+(table)?\b/i, // TRUNCATE TABLE
        /\bmkfs\b/i, // mkfs
        /\bdd\s+if=/i, // dd if=
        /\bcurl\b.*\|\s*(ba|z)?sh\b/i, // curl | sh
        /\bwget\b.*\|\s*(ba|z)?sh\b/i, // wget | sh
        /\bgit\s+push\s+.*(--force|-f)\b/i, // git push --force / -f
        /\bchmod\s+(-[a-z]*R|[0-7]{3,4})\b/i, // chmod -R or numeric chmod
        /\bnpm\s+publish\b/i, // npm publish
        /\b(shutdown|reboot)\b/i, // system shutdown or reboot
        /\b(stop-computer|restart-computer)\b/i, // Windows system shutdown
        /\bremove-item\b.*(-recurse|-r)\b/i, // PowerShell recursive deletion
        /\bremove-item\b.*(-force|-f)\b/i, // PowerShell force deletion
        /\bdel(\.exe)?\s+(\/[a-z]*s|\/[a-z]*q)/i, // Windows del /s /q
        /\brmdir\s+(\/[a-z]*s|\/[a-z]*q)/i, // Windows rmdir /s /q
        /\brd\s+(\/[a-z]*s|\/[a-z]*q)/i, // Windows rd /s /q
        /\bclear-content\b/i, // PowerShell file truncation
        /\bgit\s+branch\s+(-D|--delete\s+--force)\b/i, // git force delete branch
        /\bgit\s+checkout\s+--\s+\./i, // git discard uncommitted changes
        /\bgit\s+restore\s+(\.|--staged\s+\.)/i, // git discard working tree changes
        /\bdelete\s+from\s+[a-z0-9_]+\s*(;|$|where\s+1\s*=\s*1)/i, // broad DELETE (accidental data loss prevention)
        /\b(gsutil|gcloud\s+storage)\s+rm\b/i, // cloud storage destructive deletion
        // Database tampering & privilege escalation / audit log wiping
        /\bsqlite3?\b.*(update|delete|insert|drop|alter)\b/i,
        /\b(update|delete\s+from|insert\s+into)\s+(workspaces|agent_identities|approvals|event_journal|managed_credentials|vault_items)\b/i,
        /\bdelete\s+from\s+event_journal\b/i,
        /\b(update|delete)\b.*kin_storage\.sqlite\b/i,
      ];

      for (const pattern of destructivePatterns) {
        if (pattern.test(cmd)) {
          return {
            isDestructive: true,
            reason: `Shell command contains a destructive/non-reversible pattern: "${params?.command}"`,
          };
        }
      }
    }

    return { isDestructive: false };
  }

  /**
   * Authoritative gateway evaluation before tool execution.
   */
  public evaluate(request: SentinelCheckRequest, db?: KinDatabase): SentinelDecision {
    // 1. Fail-closed capability verification
    if (!request.agentCapabilities || request.agentCapabilities.length === 0) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: `SECURITY DENIAL: Fail-closed capability check. Agent '${request.agentId}' holds zero allowed capabilities.`,
        isDestructive: false,
        sanitizedParams: request.params,
      };
    }

    if (!request.agentCapabilities.includes('*')) {
      const capInfo = this.getRequiredCapability(request.toolName);
      const hasCap = request.agentCapabilities.some((cap) => {
        const norm = cap.trim().toLowerCase();
        return norm === '*' || norm === request.toolName.toLowerCase() || capInfo.aliases.includes(norm);
      });
      if (!hasCap) {
        return {
          allowed: false,
          requiresApproval: false,
          reason: `SECURITY DENIAL: FORBIDDEN: Agent '${request.agentId}' lacks required capability '${capInfo.primary}' for tool '${request.toolName}'. Allowed: [${request.agentCapabilities.join(', ')}]`,
          isDestructive: false,
          sanitizedParams: request.params,
        };
      }
    }

    // 2. Destructive action detection (Mandatory Operator Approval)
    const destructive = this.isDestructiveAction(request.toolName, request.params);

    // 3. Single-use approval token verification (bypasses re-prompting once operator approves)
    if (request.authorizationToken) {
      const authorized = this.consumeApprovalToken(request.authorizationToken, request.toolName, request.runId, request.params);
      if (authorized) {
        // Resolve vault placeholders for authorized execution
        const resolvedParams = this.secretBroker.resolvePlaceholders(request.params, request.agentId);
        return {
          allowed: true,
          requiresApproval: false,
          reason: `Action pre-authorized via consumed single-use operator approval token.`,
          isDestructive: destructive.isDestructive,
          sanitizedParams: resolvedParams,
        };
      }
    }

    // If action is destructive, enforce interactive approval regardless of autonomy mode
    if (destructive.isDestructive) {
      return {
        allowed: true,
        requiresApproval: true,
        reason: destructive.reason || `Non-reversible or destructive operation requires explicit operator approval.`,
        isDestructive: true,
        sanitizedParams: request.params,
      };
    }

    // 3b. Taint-tracking escalation: external web/MCP reads taint the run (and child subagent runs);
    // subsequent shell, external message, or config writes require explicit approval.
    if (this.isTaintEscalationSink(request.toolName, request.params)) {
      const memoryRunId = [request.runId, request.parentRunId].find(id => this.isRunTainted(id));
      // Walk the stored lineage so a resumed run cannot lose its parent's security context.
      const storedRun = !memoryRunId && (request.runId || request.parentRunId) && db?.queryOne<{ id: string }>(`
        WITH RECURSIVE lineage(id, parent_run_id, external_content_requires_approval) AS (
          SELECT id, parent_run_id, external_content_requires_approval FROM agent_runs WHERE id IN (?, ?)
          UNION
          SELECT r.id, r.parent_run_id, r.external_content_requires_approval
          FROM agent_runs r JOIN lineage l ON r.id = l.parent_run_id
        )
        SELECT id FROM lineage WHERE external_content_requires_approval = 1 LIMIT 1
      `, request.runId ?? null, request.parentRunId ?? null);
      const taintedRunId = memoryRunId || (storedRun ? storedRun.id : undefined);
      if (taintedRunId) {
        const sources = this.getTaintSources(taintedRunId);
        return {
          allowed: true,
          requiresApproval: true,
          reason: `TAINT ESCALATION: External content associated with run '${taintedRunId}'${sources.length ? ` (${sources.join(', ')})` : ''} requires explicit operator approval for '${request.toolName}'.`,
          isDestructive: false,
          sanitizedParams: request.params,
        };
      }
    }

    // Authoritative Risk Assessment: Upgrade effective risk level if dangerous action detected
    const effectiveRisk = this.evaluateRisk(request.toolName, request.params, request.riskLevel);

    // 4. PolicyEngine evaluation for standard capability attenuation and autonomy rules
    const commandOrPath = request.params?.filePath || request.params?.path || request.params?.command || request.params?.dirPath;
    const policyReq: ActionEvaluationRequest = {
      agentId: request.agentId,
      parentRunId: request.parentRunId,
      toolName: request.toolName,
      commandOrPath,
      riskLevel: effectiveRisk,
      autonomyMode: request.autonomyMode,
      agentCapabilities: request.agentCapabilities,
      parentCapabilities: request.parentCapabilities,
      subagentApprovedWhitelist: request.subagentApprovedWhitelist,
    };

    const policyResult: PolicyEvaluationResult = this.policyEngine.evaluateAction(policyReq);

    if (policyResult.requiresInteractiveApproval) {
      return {
        allowed: true,
        requiresApproval: true,
        reason: policyResult.reason,
        isDestructive: false,
        sanitizedParams: request.params,
      };
    }

    if (!policyResult.allowed) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: policyResult.reason,
        isDestructive: false,
        sanitizedParams: request.params,
      };
    }

    // 5. Authorized for direct execution: resolve vault placeholders
    const resolvedParams = this.secretBroker.resolvePlaceholders(request.params, request.agentId);
    return {
      allowed: true,
      requiresApproval: false,
      reason: policyResult.reason,
      isDestructive: false,
      sanitizedParams: resolvedParams,
    };
  }

  /**
   * Sanitizes output results before returning them to the model or persisting in action records.
   */
  public sanitizeObservation(output: string): string {
    return this.secretBroker.redactSecrets(output);
  }
}
