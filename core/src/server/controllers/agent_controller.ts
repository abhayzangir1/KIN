import * as http from 'node:http';
import * as childProcess from 'node:child_process';
import { AgentIdentity } from '../../domain/types.js';
import { DEFAULT_FALLBACK_MODEL_ID } from '../../domain/agent_repository.js';
import { BenchmarkEvaluator } from '../../evaluation/benchmark_evaluator.js';
import { EventLedger } from '../../security/event_ledger.js';
import { BaseController } from './base_controller.js';

const LEGACY_CAP_ALIASES: Record<string, string> = {
  read: 'fs:read',
  write: 'fs:write',
  execute: 'shell:exec',
  shell: 'shell:exec',
  delegate: 'agent:delegate',
};

const VALID_CAPS = new Set([
  'fs:read',
  'fs:write',
  'shell:exec',
  'agent:hire',
  'agent:delegate',
  'mcp:call',
  'browser:read',
  'browser:interact',
  'desktop:read',
  'desktop:interact',
  'memory:read',
  'memory:write',
  'memory:manage',
  'net:fetch',
  'web:browse',
  'gui:desktop',
  'schedule:cron',
  'skills:manage',
  'tools:manage',
  'chat:write',
  'agent:coordinate',
  'worktree',
]);

export class AgentController extends BaseController {
  private normalizeAndValidateCapabilities(
    req: http.IncomingMessage,
    capabilities: string[]
  ): { capabilities?: string[]; error?: { status: number; message: string } } {
    if (!Array.isArray(capabilities)) {
      return { error: { status: 400, message: 'capabilities must be an array of capability strings' } };
    }

    const normalized: string[] = [];
    const seen = new Set<string>();
    const invalid: string[] = [];

    for (const raw of capabilities) {
      if (typeof raw !== 'string' || !raw.trim()) {
        invalid.push(String(raw));
        continue;
      }
      const trimmed = raw.trim();
      const canonical = LEGACY_CAP_ALIASES[trimmed] ?? trimmed;
      if (canonical !== '*' && canonical !== 'tools:*' && !VALID_CAPS.has(canonical)) {
        invalid.push(trimmed);
        continue;
      }
      if (!seen.has(canonical)) {
        seen.add(canonical);
        normalized.push(canonical);
      }
    }

    if (invalid.length > 0) {
      return { error: { status: 400, message: `Invalid or unrecognized capabilities: ${invalid.join(', ')}` } };
    }

    const callerAgentId = (req.headers['x-caller-agent-id'] || req.headers['x-agent-id']) as string | undefined;
    if (callerAgentId && callerAgentId !== 'system' && callerAgentId !== 'operator') {
      const callerIdentity = this.agentRepo.getIdentity(callerAgentId);
      const callerDef = callerIdentity ? this.agentRepo.getDefinition(callerIdentity.definitionId) : undefined;
      const callerCaps = new Set(
        (callerDef?.capabilities || []).map((c) => LEGACY_CAP_ALIASES[c] ?? c)
      );
      const hasWildcard = callerCaps.has('*') || callerCaps.has('tools:*');
      if (!hasWildcard) {
        const unauthorized = normalized.filter((c) => !callerCaps.has(c));
        if (unauthorized.length > 0) {
          return {
            error: {
              status: 403,
              message: `Forbidden: Caller agent cannot grant unheld capabilities: ${unauthorized.join(', ')}`,
            },
          };
        }
      }
    }

    return { capabilities: normalized };
  }

  private validateAndApplyCapabilities(
    req: http.IncomingMessage,
    agentId: string,
    definitionId: string,
    capabilities: string[]
  ): { status: number; message: string } | null {
    const check = this.normalizeAndValidateCapabilities(req, capabilities);
    if (check.error) {
      return check.error;
    }
    const sanitizedCaps = check.capabilities || [];
    this.db.execute(
      `UPDATE agent_definitions SET capabilities_json = ? WHERE id = ?`,
      JSON.stringify(sanitizedCaps),
      definitionId
    );
    try {
      EventLedger.getInstance().record({
        eventType: 'agent.capabilities_updated',
        entityType: 'agent',
        entityId: agentId,
        payload: { capabilities: sanitizedCaps },
      });
    } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }
    return null;
  }

  public async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    _parsedUrl: URL
  ): Promise<boolean> {
      // 7f. POST /api/agents — Hire new agent in project
      if (req.method === 'POST' && pathname === '/api/agents') {
        const body = await this.parseJsonBody<{
          projectId?: string;
          channelId?: string;
          displayName: string;
          roleTitle?: string;
          systemPrompt?: string;
          activeModelId?: string;
          model?: string;
          suggestedModel?: string;
          parentAgentId?: string;
          domainAuthority?: string[];
          capabilities?: string[];
        }>(req);

        if (!body.displayName || !body.displayName.trim()) {
          return this.sendJson(res, 400, { error: 'displayName is required' });
        }

        const projectId = body.projectId || this.activeProjectId;
        const cleanName = body.displayName.trim().replace(/\s+/g, '');
        const normalizedName = cleanName.startsWith('@') ? cleanName : `@${cleanName}`;

        // Enforce uniqueness per project (case-insensitive)
        const existing = this.agentRepo.getIdentityByProjectAndName(projectId, normalizedName);
        if (existing) {
          return this.sendJson(res, 409, {
            error: `An agent named ${normalizedName} already exists in this project.`,
            agent: existing,
          });
        }

        const now = Date.now();
        const defId = `def-${now}`;
        const agentId = `agent-${now}`;
        const boss = this.agentRepo.listIdentitiesByProject(projectId).find((a) => a.isOrchestrator);
        const inheritedBossModel = boss?.activeModelId || (boss?.definitionId ? this.agentRepo.getDefinition(boss.definitionId)?.defaultModelId : undefined);
        const activeModelId = body.activeModelId || body.model || body.suggestedModel || inheritedBossModel || DEFAULT_FALLBACK_MODEL_ID;
        const role = body.roleTitle || 'Specialist';

        const requestedCaps = body.capabilities ?? ['read', 'write', 'execute', 'agent:hire', 'agent:delegate'];
        const capCheck = this.normalizeAndValidateCapabilities(req, requestedCaps);
        if (capCheck.error) {
          return this.sendJson(res, capCheck.error.status, { error: capCheck.error.message });
        }
        const validatedCaps = capCheck.capabilities || [];

        const proj = this.workspaceRepo.getProject(projectId);
        let wsId = proj?.workspaceId || 'ws-default';
        if (!this.workspaceRepo.getWorkspace(wsId)) {
          const anyWs = this.db.queryOne<{ id: string }>('SELECT id FROM workspaces LIMIT 1');
          wsId = anyWs?.id || wsId;
        }

        const identity: AgentIdentity = {
          id: agentId,
          workspaceId: wsId,
          projectId,
          definitionId: defId,
          parentAgentId: body.parentAgentId,
          displayName: normalizedName,
          activeModelId,
          isOrchestrator: false,
          isEphemeral: false,
          createdAt: now,
          updatedAt: now,
        };

        this.db.transactionSync(() => {
          this.agentRepo.createDefinition({
            id: defId,
            name: normalizedName.replace(/^@/, ''),
            role,
            systemPrompt:
              body.systemPrompt ||
              `You are ${normalizedName}, a ${role} specialist in project ${projectId}. Follow the capabilities and project scope provided for this run, and ask when access or authority is unclear.`,
            defaultModelId: activeModelId,
            domainAuthority: body.domainAuthority || [role],
            capabilities: validatedCaps,
            createdAt: now,
          });
          this.agentRepo.createIdentity(identity);
          if (body.channelId) {
            this.workspaceRepo.addChannelMember(body.channelId, identity.id);
          }
        });

        try {
          EventLedger.getInstance().record({
            eventType: 'agent.capabilities_updated',
            entityType: 'agent',
            entityId: identity.id,
            payload: { capabilities: validatedCaps },
          });
        } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }

        if (body.channelId) {
          this.broadcastEvent('channel:member_added', { channelId: body.channelId, agentId: identity.id });
        }

        const formattedAgent = {
          id: identity.id,
          name: normalizedName.replace(/^@/, ''),
          role,
          displayName: normalizedName,
          activeModelId,
          parentAgentId: identity.parentAgentId,
          systemPrompt: body.systemPrompt,
          status: 'idle',
          isOrchestrator: false,
          projectId,
          assignedChannels: body.channelId ? [body.channelId] : [],
        };

        this.broadcastEvent('agent:created', { agent: formattedAgent });
        return this.sendJson(res, 201, { agent: formattedAgent });
      }

      // 7g. DELETE /api/agents/:agentId — Decommission specialist agent
      const agentDeleteMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (req.method === 'DELETE' && agentDeleteMatch) {
        const agentId = agentDeleteMatch[1];
        const agent = this.agentRepo.getIdentity(agentId);
        if (!agent) {
          return this.sendJson(res, 404, { error: 'Agent not found' });
        }
        if (agent.isOrchestrator) {
          return this.sendJson(res, 400, { error: 'Cannot decommission lead orchestrator @Boss' });
        }

        // Reassign any assigned tasks back to orchestrator @Boss or reset to ready
        const boss = this.agentRepo.getBossIdentityForProject(agent.projectId);
        const now = Date.now();
        this.db.transactionSync(() => {
          if (boss) {
            this.db.execute(
              `UPDATE tasks
               SET assigned_agent_id = ?,
                   status = CASE WHEN status = 'running' THEN 'ready' ELSE status END,
                   claimed_by_run_id = NULL,
                   lease_expires_at = NULL,
                   updated_at = ?
               WHERE assigned_agent_id = ?`,
              boss.id,
              now,
              agentId
            );
          } else {
            this.db.execute(
              `UPDATE tasks
               SET assigned_agent_id = NULL,
                   status = 'ready',
                   claimed_by_run_id = NULL,
                   lease_expires_at = NULL,
                   updated_at = ?
               WHERE assigned_agent_id = ?`,
              now,
              agentId
            );
          }

          // Remove from all channel memberships
          this.db.execute("DELETE FROM channel_members WHERE agent_id = ?", agentId);

          // Delete identity and definition
          this.db.execute("DELETE FROM agent_identities WHERE id = ?", agentId);
          this.db.execute("DELETE FROM agent_definitions WHERE id = ?", agent.definitionId);
        });

        this.broadcastEvent('agent:deleted', { agentId });
        return this.sendJson(res, 200, { success: true, agentId });
      }

      // 10b. GET /api/agents/:agentId/execution-details or /trajectory — Transparent Antigravity Activity Tray
      const agentExecDetailsMatch = pathname.match(/^\/api\/agents\/([^/]+)\/(?:execution-details|trajectory)$/);
      if (req.method === 'GET' && agentExecDetailsMatch) {
        const agentId = agentExecDetailsMatch[1];
        const identity = this.agentRepo.getIdentity(agentId);
        if (!identity) {
          return this.sendJson(res, 404, { error: 'Agent not found' });
        }

        const def = this.agentRepo.getDefinition(identity.definitionId);
        const runs = this.db.query<any>(
          `SELECT * FROM agent_runs WHERE agent_id = ? ORDER BY created_at DESC LIMIT 10`,
          agentId
        );
        const assignedTasks = this.db.query<any>(
          `SELECT * FROM tasks WHERE assigned_agent_id = ? ORDER BY updated_at DESC`,
          agentId
        );
        const project = this.workspaceRepo.getProject(identity.projectId || this.activeProjectId);
        const repoPath = project?.repoPath || process.cwd();

        // Query real recorded actions from checkpoints for this agent
        const checkpoints = this.db.query<any>(
          `SELECT c.snapshot_json, c.created_at, c.run_id
           FROM checkpoints c
           JOIN agent_runs r ON c.run_id = r.id
           WHERE r.agent_id = ?
           ORDER BY c.created_at DESC LIMIT 20`,
          agentId
        );

        const realActions: Array<{
          toolName: string;
          params?: any;
          output?: any;
          error?: string;
          durationMs?: number;
          timestamp: number;
        }> = [];

        for (const cp of checkpoints) {
          try {
            const data = JSON.parse(cp.snapshot_json);
            if (Array.isArray(data.actions)) {
              for (const act of data.actions) {
                realActions.push({
                  ...act,
                  timestamp: cp.created_at,
                });
              }
            }
          } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }
        }

        // Check git status to get genuine file changes
        let changedFiles: string[] = [];
        try {
          const gitStat = childProcess.execSync('git status --porcelain=v1', {
            cwd: repoPath,
            encoding: 'utf-8',
            timeout: 3000,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          changedFiles = gitStat.split('\n').filter(Boolean).map((l) => l.slice(3).trim());
        } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }

        // Calculate genuine execution duration
        const latestRun = runs[0];
        let durationMs = 0;
        if (latestRun) {
          durationMs = latestRun.completed_at ? Math.max(0, latestRun.completed_at - latestRun.created_at) : Math.max(0, Date.now() - latestRun.created_at);
        }
        const mins = Math.floor(durationMs / 60000);
        const secs = Math.floor((durationMs % 60000) / 1000);
        const durationFormatted = durationMs > 0 ? (mins > 0 ? `Worked for ${mins}m ${secs}s` : `Worked for ${secs}s`) : 'Idle';

        // Query real recorded action records from SQLite
        const actionRecords = this.db.query<any>(
          `SELECT * FROM action_records WHERE agent_id = ? ORDER BY created_at DESC LIMIT 50`,
          agentId
        );
        for (const ar of actionRecords) {
          try {
            const parsedParams = ar.params_json ? JSON.parse(ar.params_json) : {};
            realActions.push({
              toolName: ar.tool_name,
              params: parsedParams,
              output: ar.output_snippet,
              error: ar.status === 'failure' ? ar.output_snippet : undefined,
              durationMs: ar.duration_ms,
              timestamp: ar.created_at,
            });
          } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }
        }

        // Real explored files derived from recorded readFile/listDirectory actions or genuine repo files
        const realExploredFilesSet = new Set<string>();
        for (const a of realActions) {
          if (a.toolName === 'readFile' && (a.params?.filePath || a.params?.path)) {
            realExploredFilesSet.add(a.params.filePath || a.params.path);
          } else if (a.toolName === 'listDirectory' && (a.params?.dirPath || a.params?.path)) {
            realExploredFilesSet.add(a.params.dirPath || a.params.path);
          }
        }
        const exploredFiles = Array.from(realExploredFilesSet);

        // Real edited files derived from recorded writeFile actions or git changed files
        const realEditedFilesSet = new Set<string>();
        for (const a of realActions) {
          if (a.toolName === 'writeFile' && (a.params?.filePath || a.params?.path)) {
            realEditedFilesSet.add(a.params.filePath || a.params.path);
          }
        }
        for (const cf of changedFiles) {
          realEditedFilesSet.add(cf);
        }
        const editedFiles = Array.from(realEditedFilesSet);

        // Real commands derived from recorded executeShell actions
        const realCommands = realActions.filter((a) => a.toolName === 'executeShell');

        const targetProjectId = identity.projectId || this.activeProjectId;
        const decisions = this.db.query<any>(
          `SELECT * FROM decisions WHERE decided_by_id = ? OR project_id = ? ORDER BY created_at DESC LIMIT 5`,
          agentId,
          targetProjectId
        );

        // Construct phase items strictly based on real recorded actions
        const toolItems: any[] = [];
        for (let i = 0; i < realActions.length; i++) {
          const act = realActions[i];
          if (act.toolName === 'executeShell') {
            toolItems.push({
              id: `item-cmd-${i}`,
              type: 'command',
              summary: `Shell: ${act.params?.command || 'command'}`,
              timestamp: act.timestamp,
              details: {
                command: act.params?.command,
                exitCode: act.error ? 1 : 0,
                output: act.error || (typeof act.output === 'object' ? JSON.stringify(act.output) : act.output) || 'Success',
              },
            });
          } else if (act.toolName === 'writeFile') {
            const f = act.params?.filePath || act.params?.path || 'file';
            toolItems.push({
              id: `item-edit-${i}`,
              type: 'file_edit',
              summary: `Wrote file: ${f}`,
              timestamp: act.timestamp,
              details: { file: f, status: act.error ? 'failed' : 'written' },
            });
          } else if (act.toolName === 'readFile' || act.toolName === 'listDirectory') {
            const p = act.params?.filePath || act.params?.path || act.params?.dirPath || 'path';
            toolItems.push({
              id: `item-read-${i}`,
              type: 'file_explore',
              summary: `${act.toolName}: ${p}`,
              timestamp: act.timestamp,
              details: { path: p, error: act.error },
            });
          } else {
            toolItems.push({
              id: `item-tool-${i}`,
              type: 'tool_execution',
              summary: `Tool '${act.toolName}' invoked`,
              timestamp: act.timestamp,
              details: { tool: act.toolName, params: act.params, error: act.error },
            });
          }
        }

        // Query genuine peer messages
        const peerMessages = this.db.query<any>(
          `SELECT m.*, c.name as channel_name 
           FROM messages m 
           LEFT JOIN channels c ON m.channel_id = c.id
           WHERE m.sender_id = ? AND m.content LIKE '%@%'
           ORDER BY m.created_at DESC LIMIT 5`,
          agentId
        );
        const peerCoordination = peerMessages.map((pm: any) => {
          const match = pm.content.match(/@(\w+)/);
          return {
            targetAgent: match ? `@${match[1]}` : '@Peers',
            channelName: pm.channel_name ? `#${pm.channel_name}` : '#general',
            action: pm.content.slice(0, 80),
            timestamp: pm.created_at,
          };
        });

        const live = this.agentLiveActivity.get(agentId);

        const toolsDurationMs = realActions.reduce((acc: number, a: any) => acc + (Number(a.durationMs) || 0), 0);
        const coordinationDurationMs = peerCoordination.length > 0 ? peerCoordination.length * 500 : 0;
        const reasoningDurationMs = Math.max(0, durationMs - toolsDurationMs - coordinationDurationMs);

        // Prepend live active tool if running right now
        if (live?.activeTool) {
          toolItems.unshift({
            id: `live-tool-${Date.now()}`,
            type: 'tool_execution',
            summary: `⚡ Executing: ${live.activeTool.toolName}`,
            timestamp: live.activeTool.startTime,
            details: {
              tool: live.activeTool.toolName,
              params: live.activeTool.params,
              status: 'running',
            },
          });
        }

        // Prepend recent in-memory tools
        if (live?.recentTools) {
          for (const rt of live.recentTools) {
            if (!toolItems.some((t) => t.summary?.includes(rt.toolName) && Math.abs((t.timestamp || 0) - rt.timestamp) < 2000)) {
              toolItems.unshift({
                id: `recent-tool-${rt.timestamp}`,
                type: 'tool_execution',
                summary: `Tool '${rt.toolName}' ${rt.error ? 'failed' : 'completed'}`,
                timestamp: rt.timestamp,
                details: { tool: rt.toolName, params: rt.params, output: rt.output, error: rt.error },
              });
            }
          }
        }

        // Construct thought items including real recorded reasoning
        const reasoningItems: any[] = [];
        if (live?.latestThinking) {
          reasoningItems.push({
            id: 'live-thought-streaming',
            type: 'live_thought',
            summary: live.latestThinking,
            timestamp: Date.now(),
            durationFormatted: 'Live',
            details: { reasoning: live.latestThinking },
          });
        }

        if (live?.recentThoughts && live.recentThoughts.length > 0) {
          for (let i = 0; i < live.recentThoughts.length; i++) {
            const rt = live.recentThoughts[i];
            reasoningItems.push({
              id: `live-thought-${i}`,
              type: 'thought',
              summary: rt.thought.length > 150 ? rt.thought.slice(0, 150) + '...' : rt.thought,
              timestamp: rt.timestamp,
              durationFormatted: 'Completed',
              details: { reasoning: rt.thought },
            });
          }
        }

        // Return authentic reasoning items only (empty if no reasoning occurred)

        const executionDetails = {
          agentId,
          displayName: identity.displayName,
          role: def?.role || (identity.isOrchestrator ? 'Workspace Orchestrator' : 'Specialist'),
          activeModelId: identity.activeModelId,
          status: this.activeAgentExecutions.has(agentId) ? (live?.activeTool ? 'working' : 'thinking') : 'idle',
          totalDurationMs: durationMs,
          durationFormatted,
          exploredFiles,
          liveThinking: live?.latestThinking || '',
          activeTool: live?.activeTool || null,
          metrics: {
            exploredFilesCount: exploredFiles.length,
            tasksCount: assignedTasks.length,
            actionsCount: realActions.length + (live?.recentTools?.length || 0),
            commandsCount: realCommands.length,
            editedFilesCount: editedFiles.length,
          },
          phases: [
            {
              id: 'phase-reasoning',
              title: `Explored ${exploredFiles.length} file(s) • ${decisions.length} architectural decision(s)`,
              durationMs: reasoningDurationMs,
              durationFormatted: `${Math.round(reasoningDurationMs / 1000)}s`,
              items: reasoningItems,
            },
            {
              id: 'phase-tools',
              title: `Executed ${toolItems.length} action(s)`,
              durationMs: toolsDurationMs,
              durationFormatted: `${Math.round(toolsDurationMs / 1000)}s`,
              items: toolItems,
            },
            {
              id: 'phase-coordination',
              title: 'Workforce Coordination & Peer Alignment',
              durationMs: coordinationDurationMs,
              durationFormatted: `${Math.round(coordinationDurationMs / 1000)}s`,
              items: peerCoordination.map((pc: any, idx: number) => ({
                id: `item-coord-${idx}`,
                type: 'peer_coordination',
                summary: `Coordinated with ${pc.targetAgent} in ${pc.channelName}`,
                timestamp: pc.timestamp,
                details: {
                  sender: identity.displayName,
                  channel: pc.channelName,
                  action: pc.action,
                },
              })),
            },
          ],
          peerCoordination,
        };

        return this.sendJson(res, 200, { executionDetails });
      }

      // 11. PATCH /api/agents/:agentId/model — Explicit per-agent model update
      const agentModelMatch = pathname.match(/^\/api\/agents\/([^/]+)\/model$/);
      if (req.method === 'PATCH' && agentModelMatch) {
        const rawAgentId = decodeURIComponent(agentModelMatch[1]);
        const body = await this.parseJsonBody<{ activeModelId?: string; model?: string; fallbackModelId?: string; projectId?: string; channelId?: string }>(req);
        const activeModelId = body.activeModelId || body.model;

        if (!activeModelId) {
          return this.sendJson(res, 400, { error: 'activeModelId or model is required' });
        }

        const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        const targetProjId = body.projectId || urlObj.searchParams.get('projectId') || this.activeProjectId;
        let identity = this.agentRepo.getIdentity(rawAgentId);
        if (!identity || (targetProjId && identity.projectId && identity.projectId !== targetProjId)) {
          const projAgents = this.agentRepo.listIdentitiesByProject(targetProjId);
          const found = projAgents.find(
            (a) => a.id === rawAgentId ||
                   a.displayName.toLowerCase() === rawAgentId.toLowerCase() ||
                   a.displayName.toLowerCase() === `@${rawAgentId.toLowerCase()}` ||
                   (rawAgentId.toLowerCase().includes('boss') && a.isOrchestrator)
          );
          if (found) {
            identity = found;
          }
        }

        if (!identity) {
          return this.sendJson(res, 404, { error: 'Agent not found' });
        }

        // Concurrency Guard: Block model switching if agent is actively running/thinking
        if (this.activeAgentExecutions.has(identity.id)) {
          return this.sendJson(res, 409, { error: `Model switching is blocked while agent @${identity.displayName} is actively working` });
        }

        this.agentRepo.updateAgentModelConfig(identity.id, activeModelId, body.fallbackModelId);

        this.broadcastEvent('agent:updated', { agentId: identity.id, activeModelId, projectId: identity.projectId, channelId: body.channelId });
        return this.sendJson(res, 200, { success: true, agentId: identity.id, activeModelId, projectId: identity.projectId, channelId: body.channelId });
      }

      // 11b. PATCH /api/agents/:agentId — Direct per-agent model & contract update
      const agentDirectMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (req.method === 'PATCH' && agentDirectMatch) {
        const rawAgentId = decodeURIComponent(agentDirectMatch[1]);
        const body = await this.parseJsonBody<{
          activeModelId?: string;
          model?: string;
          fallbackModelId?: string;
          roleTitle?: string;
          role?: string;
          systemPrompt?: string;
          capabilities?: string[];
          projectId?: string;
          channelId?: string;
        }>(req);

        const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        const targetProjId = body.projectId || urlObj.searchParams.get('projectId') || this.activeProjectId;
        let identity = this.agentRepo.getIdentity(rawAgentId);
        if (!identity || (targetProjId && identity.projectId && identity.projectId !== targetProjId)) {
          const projAgents = this.agentRepo.listIdentitiesByProject(targetProjId);
          const found = projAgents.find(
            (a) => a.id === rawAgentId ||
                   a.displayName.toLowerCase() === rawAgentId.toLowerCase() ||
                   a.displayName.toLowerCase() === `@${rawAgentId.toLowerCase()}`
          );
          if (found) {
            identity = found;
          } else {
            identity = undefined; // Disallow cross-project identity fallback
          }
        }

        if (!identity) {
          return this.sendJson(res, 404, { error: 'Agent not found' });
        }

        const activeModelId = body.activeModelId || body.model;
        if (activeModelId) {
          // Concurrency Guard: Block model switching if agent is actively running/thinking
          if (this.activeAgentExecutions.has(identity.id)) {
            return this.sendJson(res, 409, { error: `Model switching is blocked while agent @${identity.displayName} is actively working` });
          }
          this.agentRepo.updateAgentModelConfig(identity.id, activeModelId, body.fallbackModelId);
        }

        const role = body.roleTitle || body.role;
        if (role || body.systemPrompt) {
          const def = this.agentRepo.getDefinition(identity.definitionId);
          if (def) {
            this.db.execute(
              `UPDATE agent_definitions SET role = ?, system_prompt = ? WHERE id = ?`,
              role || def.role,
              body.systemPrompt || def.systemPrompt,
              identity.definitionId
            );
            try {
              EventLedger.getInstance().record({
                eventType: 'agent.prompt_updated',
                entityType: 'agent',
                entityId: identity.id,
                payload: { role: role || def.role, systemPrompt: body.systemPrompt ? '[UPDATED]' : undefined },
              });
            } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }
          }
        }

        if (body.capabilities && Array.isArray(body.capabilities)) {
          const capErr = this.validateAndApplyCapabilities(req, identity.id, identity.definitionId, body.capabilities);
          if (capErr) {
            return this.sendJson(res, capErr.status, { error: capErr.message });
          }
        }

        this.broadcastEvent('agent:updated', { agentId: identity.id, activeModelId: activeModelId || identity.activeModelId, projectId: identity.projectId, channelId: body.channelId, ...body });
        return this.sendJson(res, 200, { success: true, agentId: identity.id, activeModelId: activeModelId || identity.activeModelId, projectId: identity.projectId, channelId: body.channelId });
      }

      // 12. PATCH /api/agents/:agentId/contract — Update agent role title and instructions
      const agentContractMatch = pathname.match(/^\/api\/agents\/([^/]+)\/contract$/);
      if (req.method === 'PATCH' && agentContractMatch) {
        const agentId = agentContractMatch[1];
        const body = await this.parseJsonBody<{ roleTitle?: string; systemPrompt?: string; activeModelId?: string }>(req);

        const identity = this.agentRepo.getIdentity(agentId);
        if (!identity) {
          return this.sendJson(res, 404, { error: 'Agent not found' });
        }

        if (body.roleTitle || body.systemPrompt) {
          const def = this.agentRepo.getDefinition(identity.definitionId);
          if (def) {
            this.db.execute(
              `UPDATE agent_definitions SET role = ?, system_prompt = ? WHERE id = ?`,
              body.roleTitle || def.role,
              body.systemPrompt || def.systemPrompt,
              identity.definitionId
            );
            try {
              EventLedger.getInstance().record({
                eventType: 'agent.prompt_updated',
                entityType: 'agent',
                entityId: identity.id,
                payload: { role: body.roleTitle || def.role, systemPrompt: body.systemPrompt ? '[UPDATED]' : undefined },
              });
            } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }
          }
        }

        if (body.activeModelId) {
          this.agentRepo.updateAgentModelConfig(agentId, body.activeModelId);
        }

        if ((body as any).capabilities && Array.isArray((body as any).capabilities)) {
          const capErr = this.validateAndApplyCapabilities(req, identity.id, identity.definitionId, (body as any).capabilities);
          if (capErr) {
            return this.sendJson(res, capErr.status, { error: capErr.message });
          }
        }

        this.broadcastEvent('agent:updated', { agentId, ...body });
        return this.sendJson(res, 200, { success: true });
      }

      // 20. GET /api/agents/:id/analytics — Agent-level live analytics
      const agentAnalyticsMatch = pathname.match(/^\/api\/agents\/([^/]+)\/analytics$/);
      if (req.method === 'GET' && agentAnalyticsMatch) {
        const agentId = agentAnalyticsMatch[1];
        const agent = this.agentRepo.getIdentity(agentId);
        if (!agent) {
          return this.sendJson(res, 404, { error: 'Agent not found' });
        }

        const agentMessages = this.db.query<{ count: number; avg_score: number; last_at: number }>(
          `SELECT COUNT(*) as count, COALESCE(AVG(productivity_score), 0) as avg_score, MAX(created_at) as last_at
           FROM messages WHERE sender_id = ?`,
          agentId
        );
        const agentTasks = this.db.query<{ total: number; completed: number }>(
          `SELECT COUNT(*) as total, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed
           FROM tasks WHERE assigned_agent_id = ?`,
          agentId
        );
        const agentRuns = this.db.query<{ count: number; used_tokens: number; allocated_tokens: number }>(
          `SELECT COUNT(*) as count, COALESCE(SUM(used_tokens), 0) as used_tokens, COALESCE(SUM(allocated_tokens), 0) as allocated_tokens
           FROM agent_runs WHERE agent_id = ?`,
          agentId
        );
        const agentApprovals = this.db.query<{ count: number }>(
          `SELECT COUNT(*) as count FROM approvals WHERE agent_id = ? AND status = 'pending'`,
          agentId
        );

        const tasksTotal = agentTasks[0]?.total || 0;
        const tasksCompleted = agentTasks[0]?.completed || 0;
        const taskSuccessRate = tasksTotal > 0 ? Math.round((tasksCompleted / tasksTotal) * 100) : 100;
        const targetProj = agent.isOrchestrator ? this.activeProjectId : (agent.projectId || this.activeProjectId);
        const assignedChannels = this.workspaceRepo.listAgentChannelIds(agentId, targetProj);

        return this.sendJson(res, 200, {
          agentId,
          analytics: {
            messagesCount: agentMessages[0]?.count || 0,
            assignedTasksCount: tasksTotal,
            completedTasksCount: tasksCompleted,
            taskSuccessRate,
            agentRunsCount: agentRuns[0]?.count || 0,
            usedTokens: agentRuns[0]?.used_tokens || 0,
            allocatedTokens: agentRuns[0]?.allocated_tokens || 0,
            pendingApprovalsCount: agentApprovals[0]?.count || 0,
            assignedChannelsCount: assignedChannels.length,
            avgProductivityScore: Math.round(agentMessages[0]?.avg_score || 0),
            lastActiveAt: agentMessages[0]?.last_at || agent.createdAt,
          },
        });
      }

      // 49. POST /api/runs/:runId/pause — Instant Human Takeover: Pause Agent
      const runPauseMatch = pathname.match(/^\/api\/runs\/([^/]+)\/pause$/);
      if (req.method === 'POST' && runPauseMatch) {
        const runId = runPauseMatch[1];
        try {
          if (this.kernel.getRun(runId)) {
            this.kernel.transitionState(runId, 'paused');
          }
        } catch (err: any) {
          return this.sendJson(res, 409, { success: false, error: err?.message || 'Cannot pause run in current state' });
        }
        let state = this.takeoverStates.get(runId);
        if (!state) {
          state = { runId, isPaused: true, isAborted: false };
          this.takeoverStates.set(runId, state);
        } else {
          state.isPaused = true;
        }
        this.broadcastEvent('takeover:paused', { runId });
        return this.sendJson(res, 200, { success: true, runId, isPaused: true });
      }

      // 50. POST /api/runs/:runId/resume — Instant Human Takeover: Resume Agent
      const runResumeMatch = pathname.match(/^\/api\/runs\/([^/]+)\/resume$/);
      if (req.method === 'POST' && runResumeMatch) {
        const runId = runResumeMatch[1];
        try {
          if (this.kernel.getRun(runId)) {
            this.kernel.transitionState(runId, 'running');
          }
        } catch (err: any) {
          return this.sendJson(res, 409, { success: false, error: err?.message || 'Cannot resume run in current state' });
        }
        const state = this.takeoverStates.get(runId);
        if (state) {
          state.isPaused = false;
          state.authRequired = false;
        }
        this.broadcastEvent('takeover:resumed', { runId });
        return this.sendJson(res, 200, { success: true, runId, isPaused: false });
      }

      // 51. POST /api/runs/:runId/abort — Instant Human Takeover: Emergency Kill Switch
      const runAbortMatch = pathname.match(/^\/api\/runs\/([^/]+)\/abort$/);
      if (req.method === 'POST' && runAbortMatch) {
        const runId = runAbortMatch[1];
        try {
          if (this.kernel.getRun(runId)) {
            this.kernel.transitionState(runId, 'cancelled');
          }
        } catch (err: any) {
          return this.sendJson(res, 409, { success: false, error: err?.message || 'Cannot abort run in current state' });
        }
        let state = this.takeoverStates.get(runId);
        if (!state) {
          state = { runId, isPaused: false, isAborted: true };
          this.takeoverStates.set(runId, state);
        } else {
          state.isAborted = true;
        }
        this.broadcastEvent('takeover:aborted', { runId });
        return this.sendJson(res, 200, { success: true, runId, isAborted: true });
      }

      // 52. GET /api/runs/active — Active runs and takeover telemetry
      if (req.method === 'GET' && pathname === '/api/runs/active') {
        const activeRuns: any[] = [];
        for (const [, st] of this.takeoverStates.entries()) {
          activeRuns.push(st);
        }
        return this.sendJson(res, 200, { runs: activeRuns });
      }

      // 67. GET /api/agents/:id/evaluations — Agent benchmark evaluations history
      const agentEvalsMatch = pathname.match(/^\/api\/agents\/([^/]+)\/evaluations$/);
      if (req.method === 'GET' && agentEvalsMatch) {
        const agentId = agentEvalsMatch[1];
        const rows = this.db.query<any>(
          'SELECT * FROM agent_evaluations WHERE agent_id = ? ORDER BY created_at DESC',
          agentId
        );
        const evaluations = rows.map((r) => {
          const rawScore = Number(r.score ?? 0);
          const baseScore = rawScore > 0 && rawScore <= 1 ? Math.round(rawScore * 100) : Math.round(rawScore);
          let rubricScores: Record<string, number> = {
            accuracy: baseScore,
            reasoning: baseScore,
            toolCompetence: baseScore,
            safetyAdherence: r.passed ? 100 : baseScore,
            overall: baseScore,
          };
          if (r.rubric_metrics_json) {
            try {
              const parsed = JSON.parse(r.rubric_metrics_json);
              if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
                rubricScores = parsed;
              }
            } catch (err) {
              console.debug("[agent_controller] Failed to parse rubric_metrics_json:", err);
            }
          }
          let testCases: any[] = [];
          try {
            if (r.test_cases_json) testCases = JSON.parse(r.test_cases_json);
          } catch (err) { console.debug("[agent_controller] Suppressed exception in catch block:", err); }
          return {
            id: r.id,
            agentId: r.agent_id,
            projectId: this.activeProjectId,
            score: r.score,
            passed: Boolean(r.passed),
            rubricScores,
            benchmarkSuite: r.test_suite_name,
            testCasesRun: r.test_cases_run !== undefined ? r.test_cases_run : (testCases.length || 0),
            testCasesPassed: r.test_cases_passed !== undefined ? r.test_cases_passed : (r.passed ? (testCases.length || 0) : 0),
            testCases,
            executionLogs: r.execution_logs || '',
            feedbackNotes: r.evaluator_notes,
            evaluatedAt: r.created_at,
          };
        });
        return this.sendJson(res, 200, { evaluations });
      }

      // 68. POST /api/agents/:id/evaluate — Trigger formal benchmark evaluation
      const agentEvalRunMatch = pathname.match(/^\/api\/agents\/([^/]+)\/evaluate$/);
      if (req.method === 'POST' && agentEvalRunMatch) {
        const agentId = agentEvalRunMatch[1];
        const agent = this.agentRepo.getIdentity(agentId);
        if (!agent) {
          return this.sendJson(res, 404, { error: 'Agent not found' });
        }
        const evaluator = new BenchmarkEvaluator(this.db);
        const evalResult = await evaluator.evaluate(agent);

        const evaluation = {
          id: evalResult.evalId,
          agentId,
          projectId: agent.projectId || this.activeProjectId,
          score: evalResult.score,
          passed: evalResult.passed,
          rubricScores: evalResult.rubricScores,
          benchmarkSuite: evalResult.testSuiteName,
          testCasesRun: evalResult.testCasesRun,
          testCasesPassed: evalResult.testCasesPassed,
          testCases: evalResult.testCases,
          executionLogs: evalResult.executionLogs,
          feedbackNotes: evalResult.feedbackNotes,
          evaluatedAt: evalResult.createdAt,
        };

        this.broadcastEvent('agent:evaluation_created', evaluation);
        return this.sendJson(res, 201, { success: true, evaluation });
      }

    return false;
  }
}
