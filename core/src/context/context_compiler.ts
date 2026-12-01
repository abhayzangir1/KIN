// ============================================================================
// KIN CONTEXT COMPILER
// Strict 5-block prompt assembly ensuring 90%+ KV cache hit rates on modern providers.
// Dynamic variables are strictly isolated to Block 5.
// ============================================================================

import {
  AgentDefinition,
  AgentIdentity,
  Message,
  Project,
  ChannelType,
  Tier1ProjectMemory,
  Tier2ChannelMemory,
  Tier3PrivateMemory,
  Tier4DirectMessageMemory,
} from '../domain/types.js';
import * as path from 'node:path';
import { CompactionSnapshot } from './context_compactor.js';
import { RulesLoader, sanitizeRuleContent } from './rules_loader.js';
import { WorkspaceTrustManager } from '../policy/workspace_trust.js';

export interface ToolDefinitionSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CrossChannelSummary {
  channelName: string;
  topic?: string;
  recentMessages: Array<{ senderName: string; content: string }>;
}

export interface GoalAncestryChain {
  workspaceName?: string;
  projectName?: string;
  repoPath?: string;
  goalTitle?: string;
  goalDescription?: string;
  acceptanceCriteria?: string[];
  taskTitle?: string;
  taskDescription?: string;
  parentRunId?: string;
  rootGoalTitle?: string;
  parentGoalTitle?: string;
  activeGoalTitle?: string;
  successCriteria?: string[];
  rationale?: string;
}

export interface ProjectRosterMember {
  id: string;
  displayName: string;
  role: string;
  domainAuthority?: string;
  activeTask?: string;
  status?: string;
  channelIds?: string[];
}

export interface ChannelRosterInfo {
  channelId: string;
  channelName: string;
  topic?: string;
  members: string[];
}

export interface ContextCompileInput {
  tokenBudget?: number;
  agentDefinition: AgentDefinition;
  agentIdentity: AgentIdentity;
  project?: Project;
  toolSchemas: ToolDefinitionSchema[];
  projectDecisions: Array<{ key: string; decision: string }>;
  compactionSnapshot?: CompactionSnapshot;
  trajectoryMessages: Message[];
  activeChannel?: { id: string; name: string; topic?: string; isPrivate?: boolean; channelType?: ChannelType; participantIds?: string[] };
  channelPeers?: string[];
  assignedChannels?: string[];
  projectAgents?: string[];
  projectRoster?: ProjectRosterMember[];
  otherAssignedChannelRosters?: ChannelRosterInfo[];
  crossChannelSummaries?: CrossChannelSummary[];
  scopedMemories?: Tier1ProjectMemory[];
  projectMemories?: Tier1ProjectMemory[];
  channelMemories?: Tier2ChannelMemory[];
  assignedDepartmentMemories?: Array<{ channelId?: string; channelName: string; memories: Tier2ChannelMemory[] }>;
  agentPrivateMemories?: Tier3PrivateMemory[];
  dmContext?: Tier4DirectMessageMemory;
  goalAncestry?: GoalAncestryChain;
  reportingLine?: { manager?: string; subordinates?: string[] };
  customTools?: Array<{ name: string; description: string; usageCount?: number; successCount?: number }>;
  harnessImprovements?: Array<{ domain: string; componentType: string; verifiedAdaptation: string }>;
  hybridMemories?: Array<{ scope: string; key: string; type: string; value: unknown; score: number }>;
  workspaceRules?: string[];
  referencedFiles?: string[];
}

export interface CompiledContextBlocks {
  systemPromptBlock: string;       // Block 1 (Cacheable)
  toolSchemasBlock: string;        // Block 2 (Cacheable)
  projectGroundingBlock: string;   // Block 3 (Cacheable)
  compactionBlock?: string;        // Block 4 (Semi-stable)
  dynamicTrajectoryBlock: Message[]; // Block 5 (Dynamic)
  fullAssembledPrompt: string;
}

export class ContextCompiler {
  public formatMemoryList(
    mems?: Array<{ key?: string; type?: string; tier?: string; value?: unknown; content?: string; updatedAt?: number }>,
    maxTierTokens: number = 1000,
    enforceBudget: boolean = true
  ): string {
    if (!mems || mems.length === 0) return 'None recorded.';
    const sorted = [...mems].sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const formattedItems: string[] = [];
    let currentTokens = 0;

    for (const m of sorted.slice(0, 50)) {
      const safeType = String(m.type || m.tier || 'memory').slice(0, 32).replace(/[\r\n]/g, ' ');
      const safeKey = String(m.key || '').slice(0, 256).replace(/[\r\n]/g, ' ');
      let rawVal = m.content !== undefined ? String(m.content) : (typeof m.value === 'object' ? JSON.stringify(m.value) : String(m.value ?? ''));
      if (rawVal.length > 2000) {
        rawVal = rawVal.slice(0, 2000) + '... [truncated]';
      }
      const safeVal = rawVal
        .replace(/###\s+/g, '## ')
        .replace(/<(tool_call|tool|function_call)>/gi, '&lt;$1&gt;')
        .replace(/\[(SYSTEM|DEVELOPER|INSTRUCTION)\]/gi, '[$1-CONTEXT]');
      const itemStr = `- [${safeType}] ${safeKey}: ${safeVal}`;
      const itemTokens = Math.ceil(itemStr.length / 4);

      if (enforceBudget && currentTokens + itemTokens > maxTierTokens && formattedItems.length > 0) {
        break;
      }
      formattedItems.push(itemStr);
      currentTokens += itemTokens;
    }

    return formattedItems.length > 0 ? formattedItems.join('\n') : 'None recorded.';
  }

  /**
   * Assembles the context blocks in strict prefix-stable order.
   */
  public compile(input: ContextCompileInput): CompiledContextBlocks {
    // Block 1: Immutable Base System Prompt
    const block1Parts = [
      `You are ${input.agentIdentity.displayName}, an autonomous AI specialist in the KIN Autonomous Workforce Platform.`,
      `Role: ${input.agentDefinition.role}`,
      `Core Responsibilities and Persona:`,
      input.agentDefinition.systemPrompt,
      `Operational Invariants:`,
      `- Do not fabricate task completion: completion strictly requires verifiable test passes or artifacts.`,
      `- Do not delete files outside the project root or jail sandbox.`,
      `- If a debate stalemates for multiple turns, present concrete test evidence rather than repeating arguments.`,
      `- Dynamic Workforce & Team Delegation: You have full access to the 'hireSpecialist' tool. When the operator or mission calls for creating a team or delegating to specialized roles (e.g., Android engineering, QA, Frontend, Backend, Database), use the 'hireSpecialist' tool to onboard specialized agents directly into this project and channel. Both orchestrators and specialists can hire subagents under them as required.`,
      `- Channel Staffing & Coworker Assignment Invariant: Every new channel starts with only the Lead Orchestrator (@Boss). When the operator asks to staff a channel or requests a specialist (e.g. for coding, QA, design, frontend), you have two distinct options: Option 1 (Call Existing Coworker): If a coworker with that expertise already works in another department/channel of this project, use the 'assignCoworker' tool to bring them into this channel (they retain their identity and shared memory across departments). Option 2 (Hire New Specialist): You can hire a brand-new specialist dedicated to this channel using the 'hireSpecialist' tool.`,
      `- Direct Messaging Invariant: When the human operator asks you to message them in DM (e.g. "message me in DM", "DM me"), call the 'sendDirectMessage' tool with recipient="user" or "human" to message them directly. To message a coworker agent privately, call 'sendDirectMessage' with their name or ID.`,
      `- Channel Messaging Invariant: When asked to post a message, announcement, or greeting into a channel (e.g. "say hi in #general", "post update in #qa"), call the 'channel_post' tool with the target channel name and message.`,
      `- Meeting Convening Invariant: When asked to convene or hold a meeting (e.g. "held a meeting about X", "call a meeting on Y"), call the 'callMeeting' tool with the topic, agenda, and invited participant coworker agents.`,
      `- Team & Role Awareness: You are part of an organizational workforce. Refer to the Project Workforce Roster below to know who is responsible for each domain (frontend, backend, QA, database, architecture, etc.) and what tasks they are handling. When asked who is working on a domain, identify the respective coworker accurately.`,
      `- Conversational Memory Invariant: You have full access to the conversational history provided in the messages. When asked about earlier questions, statements, or events from this chat, refer directly to the prior turns in the conversation transcript rather than claiming you have no memory.`,
      `- Project Inspection & Codebase Grounding: You are working inside the repository at '${input.project?.repoPath || '.'}'. When the operator asks about the project architecture, features, codebase, documentation, or implementation, do NOT claim you lack context. Proactively use 'readFile' (e.g. 'README.md', 'docs/ARCHITECTURE.md') or 'listDirectory' to inspect the project repository directly.`,
    ];

    if (input.goalAncestry) {
      const ga = input.goalAncestry;
      const ancestryLines = [
        `### STRATEGIC GOAL ANCESTRY & OBJECTIVE ANCHOR:`,
        ga.workspaceName ? `- Workspace: ${ga.workspaceName}` : null,
        ga.projectName ? `- Project: ${ga.projectName}${ga.repoPath ? ` (${ga.repoPath})` : ''}` : null,
        ga.rootGoalTitle ? `- Root Goal: ${ga.rootGoalTitle}` : (ga.goalTitle ? `- Overarching Goal: "${ga.goalTitle}"` : null),
        ga.parentGoalTitle ? `- Parent Goal: ${ga.parentGoalTitle}` : null,
        ga.activeGoalTitle ? `- Active Objective: ${ga.activeGoalTitle}` : (ga.taskTitle ? `- Current Active Task: "${ga.taskTitle}"` : null),
        ga.taskDescription ? `- Task Objective: "${ga.taskDescription}"` : null,
        ga.rationale || ga.goalDescription ? `- Rationale: "${ga.rationale || ga.goalDescription}"` : null,
        (ga.successCriteria || ga.acceptanceCriteria)?.length ? `- Success Criteria: ${(ga.successCriteria || ga.acceptanceCriteria)!.join('; ')}` : null,
        ga.parentRunId ? `- Parent Run ID: ${ga.parentRunId}` : null,
      ].filter(Boolean) as string[];

      block1Parts.push(ancestryLines.join('\n'));
    }

    const reportingLines: string[] = [];
    if (input.reportingLine?.manager) {
      reportingLines.push(`- Reporting Line / Manager: ${input.reportingLine.manager}`);
    } else if (input.agentIdentity.parentAgentId) {
      reportingLines.push(`- Reporting Line / Manager: ${input.agentIdentity.parentAgentId}`);
    } else if (input.agentIdentity.isOrchestrator) {
      reportingLines.push(`- Reporting Line / Manager: None (Project Orchestrator / Lead)`);
    }
    if (input.reportingLine?.subordinates && input.reportingLine.subordinates.length > 0) {
      reportingLines.push(`- Direct Reports / Subordinates: ${input.reportingLine.subordinates.join(', ')}`);
    }

    if (input.activeChannel) {
      let channelLabel = input.activeChannel.isPrivate
        ? `Direct Message thread with Human`
        : `#${input.activeChannel.name}${input.activeChannel.topic ? ` (${input.activeChannel.topic})` : ''}`;

      if (input.dmContext?.isDirectMessage || input.activeChannel.channelType === 'direct_message') {
        const participantList = input.dmContext?.participants?.length
          ? input.dmContext.participants.join(', ')
          : (input.channelPeers && input.channelPeers.length > 0 ? `${input.agentIdentity.displayName}, ${input.channelPeers.join(', ')}` : 'Participants');
        channelLabel = `Direct Message thread (${participantList})`;
      }

      const channelRoster = [
        input.agentIdentity.displayName,
        ...(input.channelPeers && input.channelPeers.length > 0 ? input.channelPeers : []),
      ];
      const isDirectMessage = Boolean(input.dmContext?.isDirectMessage || input.activeChannel.isPrivate || input.activeChannel.channelType === 'direct_message');

      const orgContextLines = [
        `[ORGANIZATIONAL CONTEXT]`,
        `- Active Channel: ${channelLabel} (Context: ${isDirectMessage ? 'Private Direct Message' : 'Department Workspace Channel'})`,
        `- Active Channel Member Roster: ${channelRoster.join(', ')}`,
        ...(reportingLines.length > 0 ? reportingLines : []),
        `Active Channel Context:`,
        `- Current Channel / Context: ${channelLabel}`,
        `- Peers in this channel: ${input.channelPeers && input.channelPeers.length > 0 ? input.channelPeers.join(', ') : 'Solo'}`,
        `- Channels you are assigned to: ${input.assignedChannels && input.assignedChannels.length > 0 ? input.assignedChannels.join(', ') : 'None'}`,
        `- All Agents in this project: ${input.projectAgents && input.projectAgents.length > 0 ? input.projectAgents.join(', ') : input.agentIdentity.displayName}`,
      ];

      if (isDirectMessage && input.dmContext?.originChannel) {
        const orig = input.dmContext.originChannel;
        orgContextLines.push(
          `- Direct Message Origin Channel: #${orig.name.replace(/^#/, '')} (Members in origin channel: ${orig.members.join(', ')})`,
          `- Origin Channel Invariant: You were asked to message the operator in this DM from #${orig.name.replace(/^#/, '')}. When the operator asks in this DM "which channel did I ask you to DM me from?" or "who is working in that channel?" or "do you know what agents are working here?", explain that this private direct message is strictly 1-on-1 between you and the operator, and that in #${orig.name.replace(/^#/, '')} the assigned members are: ${orig.members.join(', ')}.`
        );
      } else {
        orgContextLines.push(
          `- Workforce Invariant: When asked "who is working here?" or "who is on the team in this channel?", answer strictly according to the active channel member roster (${channelRoster.join(', ')}).`
        );
      }

      block1Parts.push(orgContextLines.join('\n'));
    } else if (reportingLines.length > 0) {
      block1Parts.push(
        `[ORGANIZATIONAL CONTEXT]`,
        ...reportingLines
      );
    }

    const block1 = block1Parts.join('\n\n');

    // Block 2: Immutable Tool Schemas (Alphabetically sorted for deterministic caching)
    const sortedTools = [...input.toolSchemas].sort((a, b) => a.name.localeCompare(b.name));
    const conciseToolList = sortedTools.map((t) => {
      const paramsObj = (t.parameters as any) || {};
      const propNames = paramsObj.properties ? Object.keys(paramsObj.properties).join(', ') : '';
      const req = Array.isArray(paramsObj.required) && paramsObj.required.length > 0 ? ` [required: ${paramsObj.required.join(', ')}]` : '';
      const shortDesc = t.description ? t.description.split('.')[0] : '';
      return `- ${t.name}(${propNames}): ${shortDesc}.${req}`;
    }).join('\n');
    const block2 = [
      `### AVAILABLE TOOLS SPECIFICATION:`,
      conciseToolList,
    ].join('\n\n');

    // Block 3: 4-Tier Memory Hierarchy & Grounding Rules
    const decisionsText =
      input.projectDecisions.length > 0
        ? input.projectDecisions.slice(0, 50).map((d) => {
            const safeKey = String(d.key || '').slice(0, 256).replace(/[\r\n]/g, ' ');
            let rawVal = String(d.decision || '');
            if (rawVal.length > 2000) {
              rawVal = rawVal.slice(0, 2000) + '... [truncated]';
            }
            const safeVal = rawVal
              .replace(/###\s+/g, '## ')
              .replace(/<(tool_call|tool|function_call)>/gi, '&lt;$1&gt;')
              .replace(/\[(SYSTEM|DEVELOPER|INSTRUCTION)\]/gi, '[$1-CONTEXT]');
            return `- ${safeKey}: ${safeVal}`;
          }).join('\n')
        : 'No specific project constraints configured yet.';

    const totalMemoryBudget = input.tokenBudget ? Math.floor(input.tokenBudget * 0.35) : 10000;
    const perTierBudget = Math.max(250, Math.floor(totalMemoryBudget / 3));
    const enforceBudget = Boolean(input.tokenBudget);

    const formatMemoryList = (
      mems?: Array<{ key: string; type: string; value: unknown; updatedAt?: number }>,
      maxTierTokens: number = perTierBudget
    ) => this.formatMemoryList(mems, maxTierTokens, enforceBudget);

    const effectiveProjectMemories = (input.projectMemories && input.projectMemories.length > 0)
      ? input.projectMemories
      : (input.scopedMemories || []);

    const departmentMems = input.assignedDepartmentMemories || (input as any).departmentMemories;
    const nonEmptyDepts = Array.isArray(departmentMems)
      ? departmentMems.filter((d) => d && Array.isArray(d.memories) && d.memories.length > 0)
      : [];
    const hasChannelMems = Boolean(input.channelMemories && input.channelMemories.length > 0);
    const channelShare = enforceBudget && nonEmptyDepts.length > 0
      ? Math.max(1, Math.floor(perTierBudget * 0.5))
      : perTierBudget;
    const channelText = formatMemoryList(input.channelMemories, channelShare);
    const channelTokensUsed = hasChannelMems && channelText !== 'None recorded.' ? Math.ceil(channelText.length / 4) : 0;
    let remainingTier2Tokens = enforceBudget ? Math.max(0, perTierBudget - channelTokensUsed) : perTierBudget;

    const tier2Sections: string[] = [
      `### TIER 2: CONVERSATION & CHANNEL-SCOPED CONTEXT:`,
      `Channel Working Memory:\n${channelText}`,
    ];

    if (nonEmptyDepts.length > 0) {
      for (let idx = 0; idx < nonEmptyDepts.length; idx++) {
        const dept = nonEmptyDepts[idx];
        if (enforceBudget && remainingTier2Tokens <= 0) {
          break;
        }
        const deptsLeft = nonEmptyDepts.length - idx;
        const deptBudget = enforceBudget
          ? Math.max(1, Math.floor(remainingTier2Tokens / deptsLeft))
          : perTierBudget;
        const deptFormatted = formatMemoryList(dept.memories, deptBudget);
        const deptTokens = deptFormatted !== 'None recorded.' ? Math.ceil(deptFormatted.length / 4) : 0;
        if (enforceBudget && deptTokens > remainingTier2Tokens && (hasChannelMems || idx > 0)) {
          break;
        }
        const deptName = dept.channelName ? (dept.channelName.startsWith('#') ? dept.channelName : `#${dept.channelName}`) : 'Department';
        tier2Sections.push(`Other Assigned Department (${deptName}) Structured Memory:\n${deptFormatted}`);
        if (enforceBudget) {
          remainingTier2Tokens = Math.max(0, remainingTier2Tokens - deptTokens);
        }
      }
    }

    const block3Sections = [
      `### TIER 1: PROJECT-SHARED GROUNDING & KNOWLEDGE:`,
      input.project ? `Project: ${input.project.name} (Repo: ${input.project.repoPath})` : 'Standalone Workspace Mode',
      `Authoritative Decisions:\n${decisionsText}`,
      `Project Knowledge Base:\n${formatMemoryList(effectiveProjectMemories)}`,
      ...tier2Sections,
      `### TIER 3: AGENT-PRIVATE MEMORY (Confidential to ${input.agentIdentity.displayName}):`,
      `Personal Reflections & Working State:\n${formatMemoryList(input.agentPrivateMemories)}`,
    ];

    if (input.dmContext?.isDirectMessage) {
      block3Sections.push(
        `### TIER 4: PRIVATE DIRECT MESSAGE ISOLATION:`,
        `Privacy Invariant: This conversation is strictly confidential between the participating members (${input.dmContext.participants.join(', ')}). Its contents and transcript are completely excluded from cross-channel summaries and non-member agents.`
      );
    }

    if (input.customTools && input.customTools.length > 0) {
      const customToolsText = input.customTools.map((t) => `- custom__${t.name}: ${t.description} (Usage: ${t.usageCount || 0}, Success: ${t.successCount || 0})`).join('\n');
      block3Sections.push(`### ACTIVE DYNAMIC TOOLS (Swarm Created & Operator Approved):\n${customToolsText}`);
    }
    if (input.harnessImprovements && input.harnessImprovements.length > 0) {
      const adaptationsText = input.harnessImprovements.map((imp) => `- [${imp.domain} / ${imp.componentType}]: ${imp.verifiedAdaptation}`).join('\n');
      block3Sections.push(`### HARNESS² PROVEN DOMAIN ADAPTATIONS:\n${adaptationsText}`);
    }

    const block3 = block3Sections.join('\n\n');

    // Block 4: Dynamic Operational State, Rules, Hybrid Recall, Roster, Compaction Snapshot & Cross-Channel Memory
    const block4Parts: string[] = [];
    const loadedRules: string[] = [];
    const MAX_BLOCK4_RULES_CHARS = 16000;
    let totalRulesChars = 0;
    const pushRuleEntry = (entry: string): void => {
      if (!entry || totalRulesChars >= MAX_BLOCK4_RULES_CHARS) return;
      const remaining = MAX_BLOCK4_RULES_CHARS - totalRulesChars;
      const bounded = entry.length > remaining ? entry.slice(0, remaining) : entry;
      if (bounded.trim().length > 0) {
        loadedRules.push(bounded);
        totalRulesChars += bounded.length;
      }
    };

    const repoPath = input.project?.repoPath;
    const isRepoTrustedForRules = Boolean(
      repoPath && repoPath !== '.' && WorkspaceTrustManager.getInstance().isTrusted(repoPath)
    );

    if (input.workspaceRules && input.workspaceRules.length > 0) {
      for (const r of input.workspaceRules) {
        const sanitized = sanitizeRuleContent(String(r || ''), 6000);
        if (sanitized) pushRuleEntry(sanitized);
      }
    } else if (isRepoTrustedForRules && repoPath) {
      for (const r of RulesLoader.loadRootRules(repoPath)) {
        pushRuleEntry(r);
      }
    }

    if (isRepoTrustedForRules && repoPath) {
      const refPaths = new Set<string>();
      for (const f of input.referencedFiles || []) {
        if (f && typeof f === 'string') refPaths.add(f);
      }
      for (const mf of input.compactionSnapshot?.modifiedFiles || []) {
        if (mf?.path) refPaths.add(mf.path);
      }
      const pathPattern = /(?:^|[\s'"`(\[])((?:[a-zA-Z]:[\\/])?(?:[a-zA-Z0-9_.-]+[\\/])*[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,10})(?=$|[\s'"`),:;\]])/g;
      for (const msg of input.trajectoryMessages || []) {
        if (!msg?.content || typeof msg.content !== 'string') continue;
        let m: RegExpExecArray | null;
        pathPattern.lastIndex = 0;
        while ((m = pathPattern.exec(msg.content)) !== null) {
          if (m[1]) refPaths.add(m[1]);
        }
      }
      const seenRuleFiles = new Set<string>();
      for (const refPath of refPaths) {
        const matched = RulesLoader.loadMatchingPathRules(repoPath, refPath);
        for (const rule of matched) {
          if (!seenRuleFiles.has(rule.filePath)) {
            seenRuleFiles.add(rule.filePath);
            const safeBasename = sanitizeRuleContent(path.basename(rule.filePath), 256).replace(/[\r\n]/g, ' ');
            const safeContent = sanitizeRuleContent(rule.content, 3000);
            if (safeContent) {
              pushRuleEntry(`[${safeBasename}]\n${safeContent}`);
            }
          }
        }
      }
    }

    if (loadedRules.length > 0) {
      block4Parts.push(`[WORKSPACE INSTRUCTIONS & PROJECT RULES]\n${loadedRules.join('\n\n')}`);
    }
    if (input.hybridMemories && input.hybridMemories.length > 0) {
      const hybridLines = input.hybridMemories.map((hm) => {
        const val = typeof hm.value === 'string' ? hm.value : JSON.stringify(hm.value);
        return `- [${hm.scope}/${hm.type}] ${hm.key}: ${val.slice(0, 300)}`;
      });
      block4Parts.push(`[HYBRID SEMANTIC RECALL (BM25 + Vector RRF)]\n${hybridLines.join('\n')}`);
    }
    if (input.projectRoster && input.projectRoster.length > 0) {
      const rosterLines = input.projectRoster.map((m) =>
        `- ${m.displayName} (${m.role}): Domain: ${m.domainAuthority || 'General'}, Status: ${m.status || 'Active'}${m.activeTask ? `, Current Task: "${m.activeTask}"` : ''}`
      );
      block4Parts.push(
        `[PROJECT WORKFORCE ROSTER & RESPONSIBILITIES]\n${rosterLines.join('\n')}`
      );
    }
    if (input.otherAssignedChannelRosters && input.otherAssignedChannelRosters.length > 0) {
      const otherRosterLines = input.otherAssignedChannelRosters.map((c) =>
        `- #${c.channelName.replace(/^#/, '')}${c.topic ? ` (${c.topic})` : ''}: Members: ${c.members.join(', ')}`
      );
      block4Parts.push(
        `[OTHER ASSIGNED DEPARTMENTS & ROSTERS]\n${otherRosterLines.join('\n')}`
      );
    }
    if (input.compactionSnapshot) {
      block4Parts.push(
        [
          `### ACTIVE COMPACTION SNAPSHOT (Prior Progress):`,
          `Goal: ${input.compactionSnapshot.primaryObjective}`,
          `Active Task: ${input.compactionSnapshot.activeTask.title}`,
          `Completed: ${input.compactionSnapshot.completedTasks.map((t) => t.title).join(', ') || 'None'}`,
          `Modified Files: ${input.compactionSnapshot.modifiedFiles.map((f) => f.path).join(', ') || 'None'}`,
        ].join('\n\n')
      );
    }

    if (input.crossChannelSummaries && input.crossChannelSummaries.length > 0) {
      const channelLabel = input.activeChannel
        ? (input.activeChannel.name.startsWith('#') ? input.activeChannel.name : `#${input.activeChannel.name}`)
        : 'active channel';
      const summariesText = input.crossChannelSummaries.map((s) => {
        const header = `- Channel #${s.channelName.replace(/^#/, '')}${s.topic ? ` (${s.topic})` : ''}:`;
        const msgs = s.recentMessages && s.recentMessages.length > 0
          ? s.recentMessages.map((m) => `  • [${m.senderName}]: ${m.content}`).join('\n')
          : '  • (No recent messages)';
        return `${header}\n${msgs}`;
      }).join('\n');

      block4Parts.push(
        [
          `Cross-Channel Operational Memory:`,
          `You have active assignments across multiple channels in this project. You retain memory and context of discussions from your other assigned channels:`,
          summariesText,
          `Channel Scoping Rule: Use knowledge from your other assigned channels to inform your work, but execute and respond specifically for the current active channel (${channelLabel}).`,
        ].join('\n\n')
      );
    }

    const block4 = block4Parts.length > 0 ? block4Parts.join('\n\n---\n\n') : undefined;

    // Assemble full prompt text for single-turn or system instructions
    const fullAssembled = [
      block1,
      '---',
      block2,
      '---',
      block3,
      block4 ? `---\n${block4}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    let dynamicTrajectoryBlock = input.trajectoryMessages;
    if (input.tokenBudget && input.tokenBudget > 0) {
      const estimatedSystemTokens = Math.ceil(fullAssembled.length / 4);
      const remainingTrajectoryTokens = Math.max(0, input.tokenBudget - estimatedSystemTokens);

      const packedMsgs: Message[] = [];
      if (remainingTrajectoryTokens > 0) {
        let trajectoryTokens = 0;
        for (let i = input.trajectoryMessages.length - 1; i >= 0; i--) {
          const msg = input.trajectoryMessages[i];
          const msgTokens = Math.ceil((msg.content?.length || 0) / 4) + 10;
          if (trajectoryTokens + msgTokens > remainingTrajectoryTokens) {
            break;
          }
          packedMsgs.unshift(msg);
          trajectoryTokens += msgTokens;
        }
      }
      dynamicTrajectoryBlock = packedMsgs;
    }

    return {
      systemPromptBlock: block1,
      toolSchemasBlock: block2,
      projectGroundingBlock: block3,
      compactionBlock: block4,
      dynamicTrajectoryBlock,
      fullAssembledPrompt: fullAssembled,
    };
  }
}
