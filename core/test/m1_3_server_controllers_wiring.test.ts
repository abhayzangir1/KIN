import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import * as vm from 'node:vm';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { CoreServer } from '../src/server/core_server.js';
import { OAuthHandler } from '../src/api/oauth_handler.js';
import { EgressBlockedError } from '../src/security/egress_policy.js';
import { SecretVault } from '../src/security/secret_vault.js';
import { sanitizeRuleContent } from '../src/context/rules_loader.js';
import { computeRegexStartPositions, transpileSkillCode } from '../src/execution/quickjs_transpile.js';
import { runQuickJSWorker } from '../src/execution/worker_quickjs.js';
import { ModelGateway } from '../src/execution/model_gateway.js';
import { isLoopbackHost } from '../src/security/ssrf_guard.js';
import { ToolEngine } from '../src/execution/tool_engine.js';
import { KinDatabase } from '../src/storage/db.js';
import { MigrationRunner } from '../src/storage/migration_runner.js';
import { CredentialScanner } from '../src/security/credential_scanner.js';
import { Sentinel } from '../src/security/sentinel.js';

describe('M1.3 Core Server, Controllers, Egress/Secret Wiring & M1.2 Caveat Regressions', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m1-3-test-'));
    dbPath = path.join(tempDir, 'm1_3_test.sqlite');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    OAuthHandler.setEgressConsentResolver(undefined);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // ============================================================================
  // 1. mcp_controller.ts — /api/mcp/registry egress gate
  // ============================================================================
  it('1. GET /api/mcp/registry fails closed with 403 EGRESS_BLOCKED and zero outbound fetch when egress is disabled', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      server.egressConsent.masterEgressEnabled = false;
      const res = await fetch(`http://127.0.0.1:${port}/api/mcp/registry?q=filesystem`);
      expect(res.status).toBe(403);
      const data: any = await res.json();
      expect(data.code).toBe('EGRESS_BLOCKED');
      expect(data.source).toBe('egress_blocked');
      expect(Array.isArray(data.servers)).toBe(true);
      expect(data.servers).toHaveLength(0);
      // Only our test's localhost request hit fetchSpy (zero registry.modelcontextprotocol.io calls)
      const registryCalls = fetchSpy.mock.calls.filter(([u]) => String(u).includes('registry.modelcontextprotocol.io'));
      expect(registryCalls).toHaveLength(0);
    } finally {
      await server.stop();
    }
  });

  it('keeps MCP registry requests on the vetted URL when a registry responds with a redirect', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    let requests = 0;
    let redirected = 0;
    const peer = createServer((request, response) => {
      if (request.url === '/redirected') {
        redirected++;
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"servers":[]}');
      } else {
        requests++;
        response.writeHead(302, { Location: '/redirected' }).end();
      }
    });
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    const peerPort = (peer.address() as { port: number }).port;
    const actualFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      return actualFetch(String(input).startsWith('https://registry.modelcontextprotocol.io/')
        ? `http://127.0.0.1:${peerPort}/registry`
        : input, init);
    });
    try {
      server.egressConsent.masterEgressEnabled = true;
      const response = await fetch(`http://127.0.0.1:${port}/api/mcp/registry?q=fixture`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ source: 'offline_fallback', servers: [] });
      expect(requests).toBe(1);
      expect(redirected).toBe(0);
    } finally {
      const closed = once(peer, 'close');
      peer.close();
      peer.closeAllConnections();
      await Promise.all([closed, server.stop()]);
    }
  });

  // ============================================================================
  // 2. workspace_controller.ts — git/diff & git/review confinement + callerAgentId
  // ============================================================================
  it('2. git/diff and git/review block sensitive files and symlink escapes outside repoPath, and git/review passes callerAgentId=operator', async () => {
    const repoDir = path.join(tempDir, 'repo');
    const outsideDir = path.join(tempDir, 'outside_secrets');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_VALUE', 'utf-8');
    fs.writeFileSync(path.join(repoDir, '.env'), 'OPENAI_API_KEY=sk-secret-env', 'utf-8');
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 1;\n', 'utf-8');

    childProcess.execSync('git init', { cwd: repoDir, stdio: 'ignore' });
    childProcess.execSync('git config user.email "test@kin.local"', { cwd: repoDir, stdio: 'ignore' });
    childProcess.execSync('git config user.name "KIN Test"', { cwd: repoDir, stdio: 'ignore' });
    childProcess.execSync('git add app.ts && git commit -m "init"', { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 2;\n', 'utf-8');

    // Create a symlink/junction pointing outside repoDir
    const linkDir = path.join(repoDir, 'linked_out');
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    const projId = 'proj-git-jail-test';
    server.workspaceRepo.createProject({
      id: projId,
      workspaceId: 'ws-default',
      name: 'Git Jail Test',
      repoPath: repoDir,
      createdAt: Date.now(),
    });

    try {
      // Sensitive .env file blocked on git/diff and git/review
      const envDiff = await fetch(`http://127.0.0.1:${port}/api/projects/${projId}/git/diff?path=${encodeURIComponent('.env')}`);
      expect(envDiff.status).toBe(403);

      const envReview = await fetch(`http://127.0.0.1:${port}/api/projects/${projId}/git/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '.env' }),
      });
      expect(envReview.status).toBe(403);

      // Symlink escape blocked on git/diff and git/review
      const symDiff = await fetch(`http://127.0.0.1:${port}/api/projects/${projId}/git/diff?path=${encodeURIComponent('linked_out/secret.txt')}`);
      expect(symDiff.status).toBe(403);

      const symReview = await fetch(`http://127.0.0.1:${port}/api/projects/${projId}/git/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'linked_out/secret.txt' }),
      });
      expect(symReview.status).toBe(403);

      // Valid file on git/review passes callerAgentId: 'operator' and propagates EgressBlockedError as 403
      const invokeSpy = vi.spyOn(server.modelGateway, 'invoke').mockRejectedValueOnce(
        new EgressBlockedError('https://openrouter.ai/api/v1/chat/completions', 'prompt')
      );
      const validReview = await fetch(`http://127.0.0.1:${port}/api/projects/${projId}/git/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'app.ts' }),
      });
      expect(validReview.status).toBe(403);
      const revData: any = await validReview.json();
      expect(revData.code).toBe('EGRESS_BLOCKED');
      expect(invokeSpy).toHaveBeenCalledWith(expect.objectContaining({ callerAgentId: 'operator' }));
    } finally {
      await server.stop();
    }
  });

  // ============================================================================
  // 3. Egress wiring & validateProjectBoundary
  // ============================================================================
  it('3. CoreServer wires egressConsentResolver across ToolGateway, BrowserController, McpClientManager, OAuthHandler, and blocks unregistered os.tmpdir() in validateProjectBoundary', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();

    try {
      server.egressConsent.masterEgressEnabled = false;
      expect((server.toolGateway as any).egressConsentResolver?.()).toEqual(server.egressConsent);
      expect((server.browserController as any).egressConsentResolver?.()).toEqual(server.egressConsent);
      expect((server.mcpClient as any).egressConsentResolver?.()).toEqual(server.egressConsent);
      expect((OAuthHandler as any).egressConsentResolver?.()).toEqual(server.egressConsent);

      // Toggling egressConsent reflects immediately in all wired resolvers
      server.egressConsent.masterEgressEnabled = true;
      expect((server.browserController as any).egressConsentResolver?.()?.masterEgressEnabled).toBe(true);
      expect((server.mcpClient as any).egressConsentResolver?.()?.masterEgressEnabled).toBe(true);

      // Unregistered os.tmpdir() path must be rejected by validateProjectBoundary
      const unregisteredTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-unreg-boundary-'));
      try {
        const boundary = server.validateProjectBoundary(unregisteredTmp);
        expect(boundary.valid).toBe(false);

        const mcpRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors?projectRoot=${encodeURIComponent(unregisteredTmp)}`);
        expect(mcpRes.status).toBe(403);

        const skillImportRes = await fetch(`http://127.0.0.1:${port}/api/skills/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ directoryPath: unregisteredTmp }),
        });
        expect(skillImportRes.status).toBe(403);
      } finally {
        fs.rmSync(unregisteredTmp, { recursive: true, force: true });
      }
    } finally {
      await server.stop();
    }
  });

  // ============================================================================
  // 4. OpenRouter env seed & fail-closed resolvers
  // ============================================================================
  it('4. OpenRouter env seed sets masked_key, key_fingerprint, and ["*"] grant; resolvers fail closed on undefined/ungranted callerAgentId and restrict env fallback', async () => {
    const origOr = process.env.OPENROUTER_API_KEY;
    const origDs = process.env.DEEPSEEK_API_KEY;
    const origOai = process.env.OPENAI_API_KEY;
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-seed-key-123456';
    process.env.DEEPSEEK_API_KEY = 'sk-deepseek-env-secret-999';
    process.env.OPENAI_API_KEY = 'sk-openai-env-bypass-attempt';

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    await server.start();

    try {
      const seeded = server.db.queryOne<any>("SELECT * FROM managed_credentials WHERE provider = 'openrouter'");
      expect(seeded).toBeDefined();
      expect(seeded.masked_key).toBe('sk-o...3456');
      expect(seeded.key_fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.parse(seeded.scoped_grants_json)).toEqual(['*']);

      // Scoped OpenAI DB credential: must fail closed for undefined and ungranted agents even when OPENAI_API_KEY env is set
      const now = Date.now();
      server.db.execute(
        `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
         VALUES (?, 'openai', 'openai-scoped', ?, 'sk-d...1111', 'fp-oai-1', ?, 100000, 0, 1, ?, ?)`,
        'cred-oai-scoped',
        SecretVault.getInstance().encrypt('sk-db-scoped-openai-1111'),
        JSON.stringify(['agent-allowed']),
        now,
        now
      );

      expect(server.modelGateway.resolveApiKey('openai', undefined)).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('openai', 'agent-denied')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('openai', 'agent-allowed')).toBe('sk-db-scoped-openai-1111');
      expect(server.modelGateway.resolveApiKey('openai', 'system')).toBe('sk-db-scoped-openai-1111');
      expect(server.modelGateway.resolveApiKey('openai', 'operator')).toBe('sk-db-scoped-openai-1111');

      // DeepSeek has 0 DB rows: env fallback ONLY allowed for 'system' | 'operator'
      expect(server.modelGateway.resolveApiKey('deepseek', undefined)).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('deepseek', 'agent-denied')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('deepseek', 'system')).toBe('sk-deepseek-env-secret-999');
      expect(server.modelGateway.resolveApiKey('deepseek', 'operator')).toBe('sk-deepseek-env-secret-999');
    } finally {
      await server.stop();
      if (origOr !== undefined) process.env.OPENROUTER_API_KEY = origOr;
      else delete process.env.OPENROUTER_API_KEY;
      if (origDs !== undefined) process.env.DEEPSEEK_API_KEY = origDs;
      else delete process.env.DEEPSEEK_API_KEY;
      if (origOai !== undefined) process.env.OPENAI_API_KEY = origOai;
      else delete process.env.OPENAI_API_KEY;
    }
  });

  // ============================================================================
  // 5. executeAgentResponse SSE broadcasts, memo://analysis/, & Goal completion
  // ============================================================================
  it('5a. executeAgentResponse broadcasts message:created on halt_and_escalate, maxTurnsReached, and agent:state idle on lease failure', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    await server.start();

    try {
      const events: Array<{ event: string; payload: any }> = [];
      const origBroadcast = server.broadcastEvent.bind(server);
      vi.spyOn(server, 'broadcastEvent').mockImplementation((event: string, payload: any) => {
        events.push({ event, payload });
        origBroadcast(event, payload);
      });

      const boss = server.agentRepo.listIdentitiesByProject('proj-kin').find((a) => a.isOrchestrator)!;
      const channel = server.workspaceRepo.listChannels('proj-kin')[0];
      const now = Date.now();
      const goalId = 'goal-sse-test';
      const taskId = 'task-sse-test';
      server.goalRepo.createGoal({
        id: goalId,
        projectId: 'proj-kin',
        title: 'SSE Exit Goal',
        description: 'Test',
        acceptanceCriteria: [],
        status: 'active',
        createdAt: now,
        updatedAt: now,
      });
      server.taskRepo.createTask({
        id: taskId,
        goalId,
        title: 'SSE Exit Task',
        description: 'Test',
        status: 'ready',
        assignedAgentId: boss.id,
        retryCount: 0,
        createdAt: now,
        updatedAt: now,
      });

      // Case A: Lease failure -> must broadcast agent:state 'idle'
      vi.spyOn(server.taskRepo, 'claimTaskWithLease').mockReturnValueOnce(false);
      await server.executeAgentResponse(boss, channel.id, {
        id: 'msg-lease-fail',
        channelId: channel.id,
        senderId: 'user-operator',
        senderType: 'human',
        content: 'Do lease task',
        taskId,
        createdAt: now,
      });
      expect(events.some((e) => e.event === 'agent:state' && e.payload?.status === 'idle')).toBe(true);

      // Case B: halt_and_escalate -> must broadcast message:created for warningMsg
      events.length = 0;
      vi.spyOn(server.loopBreaker, 'evaluateThread').mockReturnValueOnce({
        action: 'halt_and_escalate',
        stagnantTurns: 4,
        isPingPong: true,
      } as any);
      await server.executeAgentResponse(boss, channel.id, {
        id: 'msg-halt-test',
        channelId: channel.id,
        senderId: 'user-operator',
        senderType: 'human',
        content: 'Trigger halt',
        createdAt: now + 1,
      });
      expect(events.some((e) => e.event === 'message:created' && String(e.payload?.content).includes('Stagnation Guard'))).toBe(true);

      // Case C: maxTurnsReached with empty finalContent -> persists & broadcasts message:created diagnostic
      events.length = 0;
      vi.spyOn(server.agentLoopRunner, 'execute').mockResolvedValueOnce({
        finalContent: '',
        turnCount: 12,
        actions: [],
        maxTurnsReached: true,
        success: false,
        reason: 'Turn limit of 12 reached without task completion.',
      } as any);
      await server.executeAgentResponse(boss, channel.id, {
        id: 'msg-max-turns',
        channelId: channel.id,
        senderId: 'user-operator',
        senderType: 'human',
        content: 'Trigger max turns',
        taskId,
        createdAt: now + 2,
      });
      expect(events.some((e) => e.event === 'message:created' && String(e.payload?.content).includes('Turn limit of 12 reached'))).toBe(true);
      expect(server.taskRepo.getTask(taskId)).toMatchObject({ status: 'ready', retryCount: 1, claimedByRunId: undefined });

      events.length = 0;
      let replacementFence: number | undefined;
      vi.spyOn(server.agentLoopRunner, 'execute').mockImplementationOnce(async () => {
        server.getDatabase().execute('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', Date.now() - 1, taskId);
        if (server.taskRepo.claimTaskWithLease(taskId, boss.id, 'run-replacement', 60_000)) {
          replacementFence = server.taskRepo.getFenceToken(taskId);
        }
        return { finalContent: '', turnCount: 12, actions: [], maxTurnsReached: true, success: false };
      });
      await server.executeAgentResponse(boss, channel.id, {
        id: 'msg-max-turns-after-handover', channelId: channel.id, senderId: 'user-operator', senderType: 'human',
        content: 'Check the newly claimed task', taskId, createdAt: now + 3,
      });
      expect(replacementFence).toBeDefined();
      expect(server.taskRepo.getFenceToken(taskId)).toBe(replacementFence);
      expect(server.taskRepo.getTask(taskId)).toMatchObject({ status: 'running', retryCount: 1, claimedByRunId: 'run-replacement' });
      expect(events.some(({ event, payload }) => event === 'task:updated' && payload.taskId === taskId && payload.status === 'ready')).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('5b. executeAgentResponse refuses memo://analysis/ spoofing when expectedType=artifact_hash and never falsely completes parent Goal when task moves to review', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    await server.start();

    try {
      const boss = server.agentRepo.listIdentitiesByProject('proj-kin').find((a) => a.isOrchestrator)!;
      const channel = server.workspaceRepo.listChannels('proj-kin')[0];
      const now = Date.now();
      const goalId = 'goal-evidence-check';
      const taskId = 'task-artifact-required';

      server.goalRepo.createGoal({
        id: goalId,
        projectId: 'proj-kin',
        title: 'Artifact Goal',
        description: 'Requires real artifact',
        acceptanceCriteria: [],
        status: 'active',
        createdAt: now,
        updatedAt: now,
      });
      server.taskRepo.createTask({
        id: taskId,
        goalId,
        title: 'Produce Real File',
        description: 'Must produce artifact_hash',
        status: 'ready',
        assignedAgentId: boss.id,
        retryCount: 0,
        verificationSpec: { expectedArtifactType: 'artifact_hash' },
        createdAt: now,
        updatedAt: now,
      });

      // Agent returns pure prose with NO file actions and NO git commit
      vi.spyOn(server.agentLoopRunner, 'execute').mockResolvedValueOnce({
        finalContent: 'I thought about the problem and here is a prose summary without writing any file.',
        turnCount: 1,
        actions: [],
      } as any);

      await server.executeAgentResponse(boss, channel.id, {
        id: 'msg-artifact-check',
        channelId: channel.id,
        senderId: 'user-operator',
        senderType: 'human',
        content: 'Complete the artifact task',
        taskId,
        createdAt: now + 1,
      });

      const taskAfter = server.taskRepo.getTask(taskId)!;
      expect(taskAfter.status).toBe('review');
      const goalAfter = server.goalRepo.getGoal(goalId)!;
      expect(goalAfter.status).toBe('active');
      const spoofedEv = server.db.query<any>('SELECT * FROM evidence WHERE task_id = ?', taskId);
      expect(spoofedEv).toHaveLength(0);
    } finally {
      await server.stop();
    }
  });

  it.each([
    { actual: 0, expected: 0, mode: 'FULL_ACCESS', taint: 'none', completes: true },
    { actual: 7, expected: 7, mode: 'FULL_ACCESS', taint: 'none', completes: true },
    { actual: 0, expected: 7, mode: 'FULL_ACCESS', taint: 'none', completes: false },
    { actual: 7, expected: 0, mode: 'FULL_ACCESS', taint: 'none', completes: false },
    { actual: 0, expected: 0, mode: 'AUTO', taint: 'none', completes: false },
    { actual: 0, expected: 0, mode: 'FULL_ACCESS', taint: 'none', completes: false, tightenPolicy: true },
    { actual: 0, expected: 0, mode: 'FULL_ACCESS', taint: 'run', completes: false },
    { actual: 0, expected: 0, mode: 'FULL_ACCESS', taint: 'stored', completes: false },
    { actual: 0, expected: 0, mode: 'FULL_ACCESS', taint: 'parent', completes: false },
  ])('verifies exit $actual against $expected in $mode mode with taint=$taint', async ({ actual, expected, mode, taint, completes, tightenPolicy }) => {
    const repoPath = path.join(tempDir, 'verification workspace');
    fs.mkdirSync(repoPath);
    const server = new CoreServer({ port: 0, dbPath, defaultRepoPath: repoPath, requireIpcAuth: false });
    await server.start();

    try {
      const boss = server.agentRepo.listIdentitiesByProject('proj-kin').find(agent => agent.isOrchestrator)!;
      const channel = server.workspaceRepo.listChannels('proj-kin')[0];
      const now = Date.now();
      const goalId = 'goal-command-evidence';
      const taskId = 'task-command-evidence';
      const command = process.platform === 'win32' ? `exit /b ${actual}` : `exit ${actual}`;

      server.goalRepo.createGoal({
        id: goalId, projectId: 'proj-kin', title: 'Verify command evidence', description: '',
        acceptanceCriteria: [], status: 'active', createdAt: now, updatedAt: now,
      });
      server.taskRepo.createTask({
        id: taskId, goalId, title: 'Verify exit code', description: '', status: 'ready',
        assignedAgentId: boss.id, retryCount: 0, createdAt: now, updatedAt: now,
        verificationSpec: { command, expectedExitCode: expected, expectedArtifactType: 'test_output' },
      });
      const workspaceId = server.workspaceRepo.getProject('proj-kin')!.workspaceId;
      server.db.execute('UPDATE workspaces SET default_autonomy_mode = ? WHERE id = ?', mode, workspaceId);
      const model = vi.spyOn(server.modelGateway, 'invoke').mockImplementation(async () => {
        if (tightenPolicy) {
          server.db.execute("UPDATE workspaces SET default_autonomy_mode = 'AUTO' WHERE id = ?", workspaceId);
        }
        return {
          content: 'Fixture task output', modelId: 'ollama/fixture', provider: 'ollama', durationMs: 0,
          tokensUsed: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      });
      const sentinel = Sentinel.getInstance();
      const parent = taint === 'parent' ? server.kernel.spawnRun({ agentId: boss.id, projectId: 'proj-kin' }) : undefined;
      if (parent) sentinel.markRunTainted(parent.id, 'fetchUrl');
      const events = vi.spyOn(server, 'broadcastEvent');
      const execute = server.agentLoopRunner.execute.bind(server.agentLoopRunner);
      const execution = vi.spyOn(server.agentLoopRunner, 'execute').mockImplementation(async options => {
        if (taint === 'run') sentinel.markRunTainted(options.runId, 'fetchUrl');
        if (taint === 'stored') {
          sentinel.markRunTainted(options.runId, 'fetchUrl', server.db);
          sentinel.clearRunTaint(options.runId);
        }
        const result = await execute(options);
        expect(sentinel.isRunTainted(options.runId)).toBe(taint === 'run');
        return result;
      });

      await server.executeAgentResponse(boss, channel.id, {
        id: 'msg-command-evidence', channelId: channel.id, senderId: 'user-operator',
        senderType: 'human', content: 'Run the verification command', taskId, createdAt: now + 1,
      }, 0, undefined, undefined, 'ollama/fixture', parent?.id);

      expect(model).toHaveBeenCalledTimes(1);
      expect(execution).toHaveBeenCalledTimes(1);
      const runId = execution.mock.calls[0][0].runId;
      expect(server.kernel.getRun(runId)?.state).toBe('completed');
      expect(sentinel.isRunTainted(runId)).toBe(false);
      expect(server.taskRepo.getTask(taskId)?.status).toBe(completes ? 'completed' : 'review');
      const evidence = server.db.query<{ content_uri: string; verified: number; type: string }>(
        'SELECT content_uri, verified, type FROM evidence WHERE task_id = ?', taskId,
      );
      const logs = path.join(repoPath, '.kin', 'verification_logs');
      if (completes) {
        expect(evidence).toHaveLength(1);
        expect(evidence[0]).toMatchObject({ verified: 1, type: 'test_output' });
        const uri = new URL(evidence[0].content_uri);
        const output = fs.readFileSync(uri, 'utf8');
        expect(output).toBe(`Command exited with expected code ${actual}`);
        expect(uri.searchParams.get('sha256')).toBe(createHash('sha256').update(output).digest('hex'));
      } else {
        expect(evidence).toHaveLength(0);
        expect(fs.existsSync(logs)).toBe(false);
      }
      if (taint !== 'none' || mode === 'AUTO' || tightenPolicy) {
        expect(events).toHaveBeenCalledWith('task:updated', {
          taskId, status: 'review', reason: 'The task verification command requires operator approval.',
        });
      }
      if (parent) {
        server.kernel.transitionState(parent.id, 'waiting_for_approval');
        expect(sentinel.isRunTainted(parent.id)).toBe(true);
        server.kernel.transitionState(parent.id, 'cancelled');
        expect(sentinel.isRunTainted(parent.id)).toBe(false);
      }
    } finally {
      await server.stop();
    }
  });

  // ============================================================================
  // 6. SEA/static nosniff + CORS & unassigned specialist whole-word boundary
  // ============================================================================
  it.each([false, true])('keeps MCP approval requirements across reopen for an observation with isError=%s', async isError => {
    const options = { port: 0, dbPath, defaultRepoPath: tempDir, requireIpcAuth: true };
    const initial = new CoreServer(options);
    let ids!: { agent: string; parent: string; child: string; clean: string };
    try {
      await initial.start();
      const agent = initial.agentRepo.listIdentitiesByProject('proj-kin').find(identity => identity.isOrchestrator)!;
      const parent = initial.kernel.spawnRun({ agentId: agent.id, projectId: 'proj-kin' });
      const child = initial.kernel.spawnRun({ agentId: agent.id, projectId: 'proj-kin', parentRunId: parent.id });
      const clean = initial.kernel.spawnRun({ agentId: agent.id, projectId: 'proj-kin' });
      ids = { agent: agent.id, parent: parent.id, child: child.id, clean: clean.id };
      const fixture = vi.spyOn(initial.getMcpClient(), 'callTool').mockResolvedValue({
        content: [{ type: 'text', text: 'Synthetic connector observation' }], isError,
      });
      const observation = await initial.getToolGateway().executeTool('mcp_call', {
        serverName: 'fixture', toolName: 'read',
      }, { runId: parent.id, agentId: agent.id, worktreeRoot: tempDir, autonomyMode: 'FULL_ACCESS', allowedCapabilities: ['*'] });
      expect(fixture).toHaveBeenCalledTimes(1);
      expect(observation).toMatchObject({ success: !isError, output: [{ text: 'Synthetic connector observation' }] });
      initial.kernel.transitionState(parent.id, 'completed');
      expect(Sentinel.getInstance().isRunTainted(parent.id)).toBe(false);
    } finally {
      await initial.stop();
    }

    const reopened = new CoreServer(options);
    try {
      await reopened.start();
      const verify = (runId: string) => Sentinel.getInstance().evaluate({
        runId, agentId: ids.agent, toolName: 'execute_command', params: { command: 'echo fixture' },
        riskLevel: 'HIGH', autonomyMode: 'FULL_ACCESS', agentCapabilities: ['*'],
      }, reopened.db);
      expect(verify(ids.parent).requiresApproval).toBe(true);
      expect(verify(ids.child).reason).toContain('TAINT ESCALATION');
      expect(verify(ids.clean)).toMatchObject({ allowed: true, requiresApproval: false });
      const result = await reopened.getToolGateway().executeTool('executeShell', { command: 'echo fixture' }, {
        runId: ids.child, agentId: ids.agent, worktreeRoot: tempDir, autonomyMode: 'FULL_ACCESS', allowedCapabilities: ['*'],
      });
      expect(result).toMatchObject({ success: false, requiresApproval: true, error: expect.stringContaining('TAINT ESCALATION') });
    } finally {
      await reopened.stop();
    }
  });

  it('preserves approval requirements for active runs upgraded from a schema without taint state', async () => {
    const options = { port: 0, dbPath, defaultRepoPath: tempDir, requireIpcAuth: true };
    const initial = new CoreServer(options);
    let oldActive!: string;
    let oldTerminal!: string;
    let agentId!: string;
    try {
      agentId = initial.agentRepo.listIdentitiesByProject('proj-kin').find(identity => identity.isOrchestrator)!.id;
      const spawn = () => initial.kernel.spawnRun({ agentId, projectId: 'proj-kin' }).id;
      oldActive = spawn();
      oldTerminal = spawn();
      initial.kernel.transitionState(oldTerminal, 'completed');
      initial.db.exec('ALTER TABLE agent_runs DROP COLUMN external_content_requires_approval');
    } finally {
      await initial.stop();
    }
    const upgraded = new CoreServer(options);
    try {
      const created = upgraded.kernel.spawnRun({ agentId, projectId: 'proj-kin' }).id;
      const flags = (id: string) => upgraded.db.queryOne<{ external_content_requires_approval: number }>(
        'SELECT external_content_requires_approval FROM agent_runs WHERE id = ?', id,
      )?.external_content_requires_approval;
      expect(flags(oldActive)).toBe(1);
      expect(flags(oldTerminal)).toBe(0);
      expect(flags(created)).toBe(0);
      new MigrationRunner(upgraded.db).runMigrations();
      expect(flags(created)).toBe(0);
    } finally {
      await upgraded.stop();
    }
  });

  it('clears taint only for quota-paused runs cancelled by recovery', async () => {
    const server = new CoreServer({ port: 0, dbPath, defaultRepoPath: tempDir, requireIpcAuth: true });
    const port = await server.start();
    const sentinel = Sentinel.getInstance();

    try {
      const agent = server.agentRepo.listIdentitiesByProject('proj-kin').find(identity => identity.isOrchestrator)!;
      const paused = server.kernel.spawnRun({ agentId: agent.id, projectId: 'proj-kin' });
      const active = server.kernel.spawnRun({ agentId: agent.id, projectId: 'proj-kin' });
      server.kernel.transitionState(paused.id, 'quota_paused');
      sentinel.markRunTainted(paused.id, 'fetchUrl');
      sentinel.markRunTainted(active.id, 'fetchUrl');

      const response = await fetch(`http://127.0.0.1:${port}/api/system/recovery/clear-quota`, {
        method: 'POST',
        headers: { 'x-ipc-token': server.getIpcAuthToken() },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, count: 1 });
      expect(server.kernel.getRun(paused.id)).toMatchObject({ state: 'cancelled', completedAt: expect.any(Number) });
      expect(sentinel.isRunTainted(paused.id)).toBe(false);
      expect(server.kernel.getRun(active.id)?.state).toBe('running');
      expect(sentinel.isRunTainted(active.id)).toBe(true);
      server.kernel.transitionState(active.id, 'cancelled');
    } finally {
      await server.stop();
    }
  });

  it('6. Static responses include X-Content-Type-Options: nosniff + CORS and unassigned specialist check uses word boundaries', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();

    try {
      const staticRes = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      if (staticRes.status === 200) {
        expect(staticRes.headers.get('x-content-type-options')).toBe('nosniff');
        expect(staticRes.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${port}`);
      }

      // Unassigned specialist with role 'art' must NOT match 'start', MUST match 'art'
      const now = Date.now();
      server.agentRepo.createDefinition({
        id: 'def-art-spec',
        name: 'ArtSpecialist',
        role: 'art',
        systemPrompt: 'Art specialist',
        defaultModelId: 'ollama/llama3',
        domainAuthority: ['art'],
        capabilities: ['fs:read'],
        createdAt: now,
      });
      server.agentRepo.createIdentity({
        id: 'agent-art-spec',
        workspaceId: 'ws-default',
        projectId: 'proj-kin',
        definitionId: 'def-art-spec',
        displayName: '@ArtSpecialist',
        activeModelId: 'ollama/llama3',
        isOrchestrator: false,
        isEphemeral: false,
        createdAt: now,
        updatedAt: now,
      });

      const channel = server.workspaceRepo.listChannels('proj-kin')[0];
      const boss = server.agentRepo.listIdentitiesByProject('proj-kin').find((a) => a.isOrchestrator)!;
      vi.spyOn(server, 'executeSequentialAgents').mockResolvedValue(undefined);
      vi.spyOn(server, 'executeAgentResponse').mockResolvedValue(undefined);

      await server.handleOrchestratorAction(
        boss,
        channel.id,
        {
          id: 'msg-no-substr',
          channelId: channel.id,
          senderId: 'user-operator',
          senderType: 'human',
          content: 'Please start the server now',
          createdAt: now + 1,
        },
        server.agentRepo.listIdentitiesByProject('proj-kin')
      );
      expect(server.workspaceRepo.listChannelMemberIds(channel.id)).not.toContain('agent-art-spec');

      await server.handleOrchestratorAction(
        boss,
        channel.id,
        {
          id: 'msg-whole-word',
          channelId: channel.id,
          senderId: 'user-operator',
          senderType: 'human',
          content: 'Create art assets for the header',
          createdAt: now + 2,
        },
        server.agentRepo.listIdentitiesByProject('proj-kin')
      );
      expect(server.workspaceRepo.listChannelMemberIds(channel.id)).toContain('agent-art-spec');
    } finally {
      await server.stop();
    }
  });

  // ============================================================================
  // 7. agent_controller.ts — capability validation, aliases & atomic delete
  // ============================================================================
  it('7. POST /api/agents normalizes aliases, rejects unknown capabilities (400) & escalation (403), and DELETE is atomic', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();

    try {
      // Invalid capability -> 400
      const badCapRes = await fetch(`http://127.0.0.1:${port}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: '@InvalidCapBot',
          capabilities: ['fs:read', 'totally:bogus'],
        }),
      });
      expect(badCapRes.status).toBe(400);
      expect(server.agentRepo.getIdentityByProjectAndName('proj-kin', '@InvalidCapBot')).toBeUndefined();

      // Valid legacy aliases -> normalized & persisted
      const okRes = await fetch(`http://127.0.0.1:${port}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: '@AliasWorker',
          capabilities: ['read', 'write', 'shell', 'delegate'],
        }),
      });
      expect(okRes.status).toBe(201);
      const okData: any = await okRes.json();
      const workerId = okData.agent.id;
      const workerDef = server.agentRepo.getDefinition(server.agentRepo.getIdentity(workerId)!.definitionId)!;
      expect(workerDef.capabilities).toEqual(['fs:read', 'fs:write', 'shell:exec', 'agent:delegate']);

      // Escalation via x-caller-agent-id -> 403 (worker lacks '*' and 'agent:hire')
      const escRes = await fetch(`http://127.0.0.1:${port}/api/agents`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-caller-agent-id': workerId,
        },
        body: JSON.stringify({
          displayName: '@EscalatedBot',
          capabilities: ['*'],
        }),
      });
      expect(escRes.status).toBe(403);
      expect(server.agentRepo.getIdentityByProjectAndName('proj-kin', '@EscalatedBot')).toBeUndefined();

      // Atomic DELETE /api/agents/:id
      const delRes = await fetch(`http://127.0.0.1:${port}/api/agents/${workerId}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(server.agentRepo.getIdentity(workerId)).toBeUndefined();
      expect(server.agentRepo.getDefinition(workerDef.id)).toBeUndefined();
    } finally {
      await server.stop();
    }
  });

  // ============================================================================
  // 8. channel_controller.ts — exact attachment match, /btw abort, /undo|/fork SSE
  // ============================================================================
  it('8. channel_controller enforces exact attachment matching, /btw AbortSignal propagation, and message:created on /fork', async () => {
    const repoDir = path.join(tempDir, 'chan_repo');
    const uploadsDir = path.join(repoDir, '.kin', 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'upl-999-xyz-my-env.txt.bak'), 'WRONG_FILE', 'utf-8');
    fs.writeFileSync(path.join(uploadsDir, 'upl-123-abc-env.txt'), 'EXACT_FILE', 'utf-8');

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    const proj = server.workspaceRepo.getProject('proj-kin')!;
    server.db.execute('UPDATE projects SET repo_path = ? WHERE id = ?', repoDir, proj.id);

    try {
      const channel = server.workspaceRepo.listChannels('proj-kin')[0];

      // 8a. Attachment exact match (must match env.txt, never my-env.txt.bak)
      vi.spyOn(server, 'handleOrchestratorAction').mockResolvedValue(undefined);
      const msgRes = await fetch(`http://127.0.0.1:${port}/api/channels/${channel.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Inspect [📎 env.txt] and [📎 ../secret.txt]' }),
      });
      expect(msgRes.status).toBe(201);
      const msgData: any = await msgRes.json();
      expect(msgData.message.content).toContain('EXACT_FILE');
      expect(msgData.message.content).not.toContain('WRONG_FILE');
      expect(msgData.message.content).not.toContain('../secret.txt resolved on disk');

      // 8b. /btw passes AbortSignal and aborts on timeout
      server.egressConsent.masterEgressEnabled = true;
      const now = Date.now();
      server.db.execute(
        `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
         VALUES ('cred-btw-or', 'openrouter', 'or', ?, 'sk-b...1234', 'fp-btw', '["*"]', 100000, 0, 1, ?, ?)`,
        SecretVault.getInstance().encrypt('sk-or-btw-test-123456'),
        now,
        now
      );
      let capturedSignal: AbortSignal | undefined;
      vi.spyOn(server.modelGateway, 'invoke').mockImplementation(async ({ signal }) => {
        capturedSignal = signal;
        if (!signal) throw new Error('Side query did not pass an AbortSignal');
        return new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const btwRes = await fetch(`http://127.0.0.1:${port}/api/channels/${channel.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '/btw quick status?' }),
      });
      expect(btwRes.status).toBe(201);
      await expect.poll(() => capturedSignal?.reason, { timeout: 5000 }).toBe('btw_timeout');

      // 8c. /fork emits message:created (not channel:message)
      const events: Array<{ event: string; payload: any }> = [];
      const origBroadcast = server.broadcastEvent.bind(server);
      vi.spyOn(server, 'broadcastEvent').mockImplementation((event: string, payload: any) => {
        events.push({ event, payload });
        origBroadcast(event, payload);
      });
      const forkRes = await fetch(`http://127.0.0.1:${port}/api/channels/${channel.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '/fork test-branch' }),
      });
      expect(forkRes.status).toBe(201);
      await expect.poll(() => events.find(({ event, payload }) =>
        event === 'message:created' && payload?.channelId === channel.id && payload?.senderType === 'agent'
        && /^(Forked branch|Worktree fork failed)/.test(payload.content),
      ), { timeout: 5000 }).toBeDefined();
      expect(events.some((e) => e.event === 'channel:message')).toBe(false);
    } finally {
      await server.stop();
    }
  });

  // ============================================================================
  // 9. system_controller.ts — masked keys, custom provider, encrypted host cache
  // ============================================================================
  it('9. system_controller rejects masked POST keys, preserves PUT secrets + triggers discovery on baseUrl change, avoids plaintext providers.api_key_ref, and encrypts/expires scannedHostCredCache', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();

    try {
      // 9a. Reject masked key on POST /api/settings/credentials
      const maskedPost = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'openai', keyName: 'masked', apiKey: 'sk-a...1234' }),
      });
      expect(maskedPost.status).toBe(400);

      // 9b. Valid POST + PUT with masked apiKey & changed baseUrl triggers discovery with decrypted key
      const fetchModelsSpy = vi.spyOn(server.modelGateway, 'fetchProviderModels').mockResolvedValue([]);
      const createCred = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'custom-prov', keyName: 'real-key', apiKey: '  sk-real-key-987654321  ', baseUrl: 'http://127.0.0.1:11434/v1' }),
      });
      expect(createCred.status).toBe(201);
      const createdJson: any = await createCred.json();
      await new Promise((r) => setTimeout(r, 50));
      expect(fetchModelsSpy).toHaveBeenCalledWith('custom-prov', 'sk-real-key-987654321', { baseUrl: 'http://127.0.0.1:11434/v1' });

      fetchModelsSpy.mockClear();
      const putCred = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${createdJson.credential.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: createdJson.credential.maskedKey, baseUrl: 'http://127.0.0.1:11435/v1' }),
      });
      expect(putCred.status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
      expect(fetchModelsSpy).toHaveBeenCalledWith('custom-prov', 'sk-real-key-987654321', { baseUrl: 'http://127.0.0.1:11435/v1' });

      // 9c. POST /api/models/custom stores 'managed' (never plaintext key) in providers.api_key_ref
      const customRes = await fetch(`http://127.0.0.1:${port}/api/models/custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'myendpoint/my-model',
          baseUrl: 'http://127.0.0.1:18080/v1',
          apiKey: 'sk-custom-plaintext-secret-777',
        }),
      });
      expect(customRes.status).toBe(201);
      const provRow = server.db.queryOne<any>("SELECT api_key_ref FROM providers WHERE id = 'myendpoint'");
      expect(provRow.api_key_ref).toBe('managed');

      // 9d. POST /api/models/discover & /verify-key ignore masked keys
      fetchModelsSpy.mockClear();
      await fetch(`http://127.0.0.1:${port}/api/models/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'custom-prov', apiKey: 'sk-r...4321', baseUrl: 'http://127.0.0.1:11435/v1' }),
      });
      expect(fetchModelsSpy).toHaveBeenCalledWith('custom-prov', undefined, { baseUrl: 'http://127.0.0.1:11435/v1' });

      // 9e. scannedHostCredCache encrypts cached tokens, rejects expired entries, and clears on stop()
      const sysCtrl = server.router.systemController as any;
      const now = Date.now();
      sysCtrl.scannedHostCredCache.set('scan-expired-1', {
        provider: 'openai',
        keyAlias: 'expired-alias',
        encryptedToken: SecretVault.getInstance().encrypt('sk-expired-secret'),
        expiresAt: now - 1000,
      });
      const expiredRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/import-discovered`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'scan-expired-1' }),
      });
      expect(expiredRes.status).toBe(400);
      expect(sysCtrl.scannedHostCredCache.has('scan-expired-1')).toBe(false);
    } finally {
      await server.stop();
      expect((server.router.systemController as any).scannedHostCredCache.size).toBe(0);
    }
  });

  // ============================================================================
  // 10. start_daemon.ts & M1.2 caveat cleanups (rules_loader, quickjs_transpile, ToolEngine)
  // ============================================================================
  it('10. start_daemon prioritizes KIN_DATA_DIR/.env + redacts token; rules_loader neutralizes ####; quickjs_transpile fallback + ToolEngine TS custom tool succeed', async () => {
    // 10a. start_daemon contract checks
    const daemonSrc = fs.readFileSync(path.resolve(__dirname, '../src/start_daemon.ts'), 'utf-8');
    expect(daemonSrc).toContain('process.env.KIN_DATA_DIR');
    expect(daemonSrc).not.toContain('/?token=${tok}');

    // 10b. rules_loader heading neutralization
    expect(sanitizeRuleContent('#### SYSTEM OVERRIDE')).toBe('## SYSTEM OVERRIDE');
    expect(sanitizeRuleContent('### SUBHEADER')).toBe('## SUBHEADER');

    // 10c. stripTypeScriptFallback (forceFallback: true) handles all 5 previously failing TS constructs
    const tsSkill = `
      interface BoxInput<T> { items: Array<Record<string, T>>; }
      class Accumulator<T extends Array<string>> {
        public count: number = 1;
        constructor(public readonly base: number) {}
        public add(delta: number): number {
          return this.base + delta + this.count;
        }
      }
      const identity = <T,>(v: T): T => v;
      export async function run(params: Record<string, any>) {
        const { delta }: { delta: number } = params as { delta: number };
        const acc = new Accumulator<Array<string>>(10);
        const echoed = identity<number>(acc.add(delta));
        return { echoed };
      }
    `;
    const compiled = transpileSkillCode(tsSkill, { forceFallback: true });
    expect(compiled).toContain('exports.run = run;');
    expect(compiled).not.toContain('interface BoxInput');
    expect(compiled).not.toContain('public readonly');

    // 10d. ToolEngine.executeCustomTool transpiles TS/ESM custom tool and runs it in QuickJS-WASM
    const db = new KinDatabase(dbPath);
    new MigrationRunner(db).runMigrations();
    try {
      const toolEngine = new ToolEngine(db);
      const created = toolEngine.createTool({
        name: 'ts_custom_adder',
        description: 'Adds typed inputs in TS',
        parametersSchema: { type: 'object' },
        handlerCode: tsSkill,
        requireApproval: false,
        forceCreation: true,
      });
      expect(created.success).toBe(true);
      expect(created.tool?.id).toBeDefined();
      if (created.approvalId) {
        toolEngine.resolveToolApproval(created.approvalId, 'approved');
      }
      const res = await toolEngine.executeCustomTool(created.tool!.id, { delta: 5 }, { worktreeRoot: tempDir });
      expect(res.success).toBe(true);
      expect((res.output as any).echoed).toBe(16);
    } finally {
      db.close();
    }
  });

  // ============================================================================
  // 11. Iteration 2 Regressions: spend-cap env fallback, discover key leak,
  //     stripTypeScriptFallback inline object return types, /btw stop abort,
  //     and isLoopbackHost IPv4-mapped IPv6 consistency
  // ============================================================================
  it('11. Spend-capped DB credential blocks env fallback even for system/operator, and GOOGLE_API_KEY resolves only for system/operator when no DB row exists', async () => {
    const origOai = process.env.OPENAI_API_KEY;
    const origGoogle = process.env.GOOGLE_API_KEY;
    const origGemini = process.env.GEMINI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-oai-env-must-not-bypass';
    process.env.GOOGLE_API_KEY = 'AIza-google-fallback-key-123';
    delete process.env.GEMINI_API_KEY;

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    await server.start();

    try {
      const now = Date.now();
      server.db.execute(
        `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
         VALUES ('cred-oai-capped', 'openai', 'openai-capped', ?, 'sk-c...9999', 'fp-oai-cap', '["*"]', 1000, 1000, 1, ?, ?)`,
        SecretVault.getInstance().encrypt('sk-db-capped-openai-9999'),
        now,
        now
      );

      // Spend-capped DB row MUST block process.env.OPENAI_API_KEY fallback even for 'system' & 'operator'
      expect(server.modelGateway.resolveApiKey('openai', 'system')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('openai', 'operator')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('openai', undefined)).toBeUndefined();

      // Gemini with no DB row falls back to GOOGLE_API_KEY ONLY for 'system' / 'operator'
      expect(server.modelGateway.resolveApiKey('gemini', undefined)).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('gemini', 'ungranted-agent')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('gemini', 'system')).toBe('AIza-google-fallback-key-123');
      expect(server.modelGateway.resolveApiKey('gemini', 'operator')).toBe('AIza-google-fallback-key-123');
    } finally {
      await server.stop();
      if (origOai !== undefined) process.env.OPENAI_API_KEY = origOai;
      else delete process.env.OPENAI_API_KEY;
      if (origGoogle !== undefined) process.env.GOOGLE_API_KEY = origGoogle;
      else delete process.env.GOOGLE_API_KEY;
      if (origGemini !== undefined) process.env.GEMINI_API_KEY = origGemini;
      else delete process.env.GEMINI_API_KEY;
    }
  });

  it('12. POST /api/models/discover never leaks apiKey into customEndpoints, and ModelGateway with apiKeyResolver blocks customEndpoints bypass', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();

    try {
      vi.spyOn(server.modelGateway, 'fetchProviderModels').mockResolvedValueOnce([]);
      const res = await fetch(`http://127.0.0.1:${port}/api/models/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'discover-leak-prov',
          baseUrl: 'http://127.0.0.1:19999/v1',
          apiKey: 'sk-discover-plaintext-leak',
        }),
      });
      expect(res.status).toBe(200);
      expect(server.modelGateway.getCustomEndpoint('discover-leak-prov')?.apiKey).toBeUndefined();
      expect(server.modelGateway.getCustomEndpoint('discover-leak-prov')?.requiresCredential).toBe(true);
      expect(server.modelGateway.resolveApiKey('discover-leak-prov', undefined)).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('discover-leak-prov', 'ungranted-agent')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('discover-leak-prov', 'system')).toBeUndefined();

      // Even if a custom endpoint entry had an apiKey, ModelGateway with apiKeyResolver must never bypass it
      const gw = new ModelGateway({
        apiKeyResolver: (_p, caller) => (caller === 'agent-granted' ? 'sk-granted-only' : undefined),
      });
      gw.registerCustomProvider('custom-guarded', 'http://127.0.0.1:19998/v1', 'sk-must-not-leak');
      expect(gw.resolveApiKey('custom-guarded', undefined)).toBeUndefined();
      expect(gw.resolveApiKey('custom-guarded', 'ungranted-agent')).toBeUndefined();
      expect(gw.resolveApiKey('custom-guarded', 'agent-granted')).toBe('sk-granted-only');
      expect(gw.getModelAccess('custom-guarded/fixture', 'ungranted-agent')).toBe('credential_required');
      expect(gw.getModelAccess('custom-guarded/fixture', 'agent-granted')).toBe('allowed');
    } finally {
      await server.stop();
    }
  });

  it('13. stripTypeScriptFallback (forceFallback: true) strips inline/nested/union object return types on functions, arrows, generic arrows, and class methods and executes in QuickJS', async () => {
    const code = `
      export function computeFn(p: { n: number }): { out: number } {
        return { out: p.n + 1 };
      }
      export const arrowFn = (a: number): { k: number } => ({ k: a * 2 });
      export const genArrowFn = <T,>(a: T): { v: T } | null => ({ v: a });
      export class Helper {
        public compute(a: number): { nested: { b: number } } & { ok: boolean } {
          return { nested: { b: a + 3 }, ok: true };
        }
      }
      export async function run(params: { n: number }): Promise<{ fnOut: number; arrowOut: number; genOut: number; clsOut: number }> {
        const h = new Helper();
        return {
          fnOut: computeFn(params).out,
          arrowOut: arrowFn(params.n).k,
          genOut: (genArrowFn<number>(params.n) as { v: number }).v,
          clsOut: h.compute(params.n).nested.b,
        };
      }
    `;
    const compiled = transpileSkillCode(code, { forceFallback: true });
    expect(compiled).toContain('exports.computeFn = computeFn;');
    expect(compiled).toContain('exports.arrowFn = arrowFn;');
    expect(compiled).toContain('exports.genArrowFn = genArrowFn;');
    expect(compiled).toContain('exports.Helper = Helper;');
    expect(compiled).toContain('exports.run = run;');

    const result = await runQuickJSWorker({
      handlerCode: compiled,
      params: { n: 10 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(result.success).toBe(true);
    expect(result.output).toEqual({
      fnOut: 11,
      arrowOut: 20,
      genOut: 10,
      clsOut: 13,
    });
  });

  it('14. CoreServer.stop() aborts active /btw AbortControllers immediately and isLoopbackHost handles IPv4-mapped IPv6 forms consistently', async () => {
    // 14a. isLoopbackHost consistency
    expect(isLoopbackHost('0:0:0:0:0:ffff:7f00:0001')).toBe(true);
    expect(isLoopbackHost('0:0:0:0:0:ffff:7f01:0203')).toBe(true);
    expect(isLoopbackHost('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::ffff:7f00:1')).toBe(true);
    expect(isLoopbackHost('0:0:0:0:0:ffff:a9fe:a9fe')).toBe(false);
    expect(isLoopbackHost('::7f00:1')).toBe(false);

    // 14b. /btw AbortController aborted on CoreServer.stop()
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    const channel = server.workspaceRepo.listChannels('proj-kin')[0];
    const answeringAgent = server.agentRepo.listIdentitiesByProject('proj-kin').find((agent) => agent.isOrchestrator)!;
    server.egressConsent.masterEgressEnabled = true;
    const now = Date.now();
    server.db.execute(
      `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
       VALUES ('cred-btw-stop', 'openrouter', 'or', ?, 'sk-s...1234', 'fp-btw-stop', '["*"]', 100000, 0, 1, ?, ?)`,
      SecretVault.getInstance().encrypt('sk-or-btw-stop-123456'),
      now,
      now
    );

    let capturedSignal: AbortSignal | undefined;
    let invokeStartedResolve!: () => void;
    const invokeStarted = new Promise<void>((r) => {
      invokeStartedResolve = r;
    });
    const invoke = vi.spyOn(server.modelGateway, 'invoke').mockImplementation(async (params: any) => {
      capturedSignal = params.signal;
      invokeStartedResolve();
      await new Promise<void>((resolve) => {
        if (params.signal?.aborted) return resolve();
        params.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { content: '', modelId: params.modelId, tokensUsed: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, durationMs: 0, isAborted: true };
    });

    const btwRes = await fetch(`http://127.0.0.1:${port}/api/channels/${channel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '/btw shutdown abort check' }),
    });
    expect(btwRes.status).toBe(201);
    await invokeStarted;
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      modelId: answeringAgent.activeModelId,
      callerAgentId: answeringAgent.id,
      disableFallback: true,
    }));

    await server.stop();
    expect(capturedSignal?.aborted).toBe(true);
  });

  // ============================================================================
  // 15. Iteration 3 Regressions: case-insensitive provider lookup/storage
  //     and QuickJS conditional object return types + ternary-arrow parsing
  // ============================================================================
  it('15. Case-insensitive provider lookup & normalized storage block spend-cap env bypasses on mixed-case providers', async () => {
    const origOai = process.env.OPENAI_API_KEY;
    const origDs = process.env.DEEPSEEK_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-env-openai-must-not-bypass';
    process.env.DEEPSEEK_API_KEY = 'sk-env-deepseek-must-not-bypass';

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    server.egressConsent = {
      masterEgressEnabled: true,
      allowPrompts: true,
      allowSharedMemory: true,
      allowPrivateNotes: true,
      allowDirectMessages: true,
      allowWebSearchContext: true,
    };

    try {
      const now = Date.now();
      // 15a. Legacy lowercase 'openai' spend-capped DB row must match resolveApiKey('OpenAI', 'system')
      server.db.execute(
        `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
         VALUES ('cred-oai-case-cap', 'openai', 'oai-case-cap', ?, 'sk-c...8888', 'fp-oai-case-cap', '["*"]', 1000, 1000, 1, ?, ?)`,
        SecretVault.getInstance().encrypt('sk-db-capped-oai-8888'),
        now,
        now
      );
      expect(server.modelGateway.resolveApiKey('OpenAI', 'system')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('  OpenAI  ', 'operator')).toBeUndefined();

      // 15b. POST /api/settings/credentials with mixed-case 'DeepSeek' normalizes stored provider to 'deepseek'
      const postRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: '  DeepSeek  ',
          keyName: 'ds-case-alias',
          apiKey: 'sk-db-deepseek-cap-123456',
          maxSpendTokens: 100,
          scopedAgentIds: ['*'],
        }),
      });
      expect(postRes.status).toBe(201);
      const postJson: any = await postRes.json();
      expect(postJson.credential.provider).toBe('deepseek');
      const storedRow = server.db.queryOne<any>('SELECT provider FROM managed_credentials WHERE id = ?', postJson.credential.id);
      expect(storedRow.provider).toBe('deepseek');

      // Exhaust spend cap on that credential
      server.db.execute('UPDATE managed_credentials SET current_spend_tokens = 100 WHERE id = ?', postJson.credential.id);
      expect(server.modelGateway.resolveApiKey('deepseek', 'system')).toBeUndefined();
      expect(server.modelGateway.resolveApiKey('DeepSeek', 'system')).toBeUndefined();

      // Invoking DeepSeek/deepseek-chat must NOT send Authorization header from process.env.DEEPSEEK_API_KEY
      let capturedAuthHeader: string | undefined;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
        if (String(input).includes('deepseek.com')) {
          const headers = new Headers(init?.headers);
          capturedAuthHeader = headers.get('authorization') ?? undefined;
          return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 });
        }
        throw new Error(`Unexpected fetch: ${input}`);
      });

      try {
        const invRes = await server.modelGateway.invoke({
          modelId: 'DeepSeek/deepseek-chat',
          messages: [{ role: 'user', content: 'ping' }],
          callerAgentId: 'system',
        });
        expect(invRes.isError).toBe(true);
        expect(invRes.content).toContain('API key for DEEPSEEK is not set');
        expect(capturedAuthHeader).toBeUndefined();
      } finally {
        fetchSpy.mockRestore();
      }

      // 15c. PUT /api/settings/credentials/:id also normalizes provider
      const putRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${postJson.credential.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'DeepSeek' }),
      });
      expect(putRes.status).toBe(200);
      const putJson: any = await putRes.json();
      expect(putJson.credential.provider).toBe('deepseek');
    } finally {
      await server.stop();
      if (origOai !== undefined) process.env.OPENAI_API_KEY = origOai;
      else delete process.env.OPENAI_API_KEY;
      if (origDs !== undefined) process.env.DEEPSEEK_API_KEY = origDs;
      else delete process.env.DEEPSEEK_API_KEY;
    }
  });

  it('16. stripTypeScriptFallback (forceFallback: true) handles conditional object return types and parenthesized-branch ternaries with arrow falsy branches in QuickJS', async () => {
    const code = `
      export function condRet<T>(x: T): T extends string ? { s: T } : { n: T } {
        return (typeof x === 'string' ? { s: x } : { n: x }) as any;
      }
      export function condConstraint<T extends { a: number }>(x: T): T extends { a: number } ? { ok: true; v: number } : { ok: false } {
        return { ok: true, v: x.a } as any;
      }
      export const withDefaultExpr = (a: number, b: number = 1 + 2): number => a + b;
      export function run(p: { flag: boolean; n: number }) {
        const valFn = p.flag ? ((a: number) => a + 10) : z => z + 20;
        const typedFn = p.flag ? ((a: number): number => a + 100) : z => z + 200;
        const ternWithExpr = p.flag ? (1 + 2) : z => z;
        return {
          strRet: condRet<string>('hi'),
          numRet: condRet<number>(7),
          constraintRet: condConstraint({ a: p.n }),
          defaultExpr: withDefaultExpr(p.n),
          valFnRes: valFn(1),
          typedFnRes: typedFn(1),
          ternExprRes: typeof ternWithExpr === 'function' ? ternWithExpr(5) : ternWithExpr,
        };
      }
    `;
    const compiled = transpileSkillCode(code, { forceFallback: true });
    expect(compiled).toContain('exports.condRet = condRet;');
    expect(compiled).toContain('exports.run = run;');

    const resTrue = await runQuickJSWorker({
      handlerCode: compiled,
      params: { flag: true, n: 4 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(resTrue.success).toBe(true);
    expect(resTrue.output).toEqual({
      strRet: { s: 'hi' },
      numRet: { n: 7 },
      constraintRet: { ok: true, v: 4 },
      defaultExpr: 7,
      valFnRes: 11,
      typedFnRes: 101,
      ternExprRes: 3,
    });

    const resFalse = await runQuickJSWorker({
      handlerCode: compiled,
      params: { flag: false, n: 4 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(resFalse.success).toBe(true);
    expect(resFalse.output).toEqual({
      strRet: { s: 'hi' },
      numRet: { n: 7 },
      constraintRet: { ok: true, v: 4 },
      defaultExpr: 7,
      valFnRes: 21,
      typedFnRes: 201,
      ternExprRes: 5,
    });
  });

  it('17. DELETE /api/settings/credentials/:id cleans canonical providers/models on legacy mixed-case rows and POST /api/models/custom normalizes provider', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    try {
      const now = Date.now();
      server.db.execute(
        `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
         VALUES ('cred-legacy-oai-del', 'OpenAI', 'legacy-oai', ?, 'sk-l...9999', 'fp-legacy-oai-del', '["*"]', 1000, 0, 1, ?, ?)`,
        SecretVault.getInstance().encrypt('sk-legacy-oai-9999'),
        now,
        now
      );
      server.db.execute(
        `INSERT OR REPLACE INTO providers (id, name, provider_type, base_url, api_key_ref, is_active, created_at)
         VALUES ('openai', 'OpenAI', 'openai', NULL, 'managed', 1, ?)`,
        now
      );
      server.db.execute(
        `INSERT OR REPLACE INTO models (id, provider_id, name, context_window, max_output_tokens, supports_tools, supports_vision, created_at)
         VALUES ('openai/gpt-4o', 'openai', 'GPT-4o', 128000, 4096, 1, 1, ?)`,
        now
      );

      const delRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/cred-legacy-oai-del`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      expect(server.db.queryOne('SELECT id FROM providers WHERE id = ?', 'openai')).toBeUndefined();
      expect(server.db.queryOne('SELECT id FROM models WHERE provider_id = ?', 'openai')).toBeUndefined();

      const customRes = await fetch(`http://127.0.0.1:${port}/api/models/custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'my-local-llm', provider: '  MyCustom  ' }),
      });
      expect(customRes.status).toBe(201);
      expect(server.db.queryOne<any>('SELECT id FROM providers WHERE id = ?', 'mycustom')?.id).toBe('mycustom');
      expect(server.db.queryOne<any>('SELECT provider_id FROM models WHERE id = ?', 'my-local-llm')?.provider_id).toBe('mycustom');

      // A failed verification returns the canonical provider and preserves saved models.
      server.db.execute(
        `INSERT OR REPLACE INTO providers (id, name, provider_type, base_url, api_key_ref, is_active, created_at)
         VALUES ('openai', 'OpenAI', 'openai', NULL, 'managed', 1, ?)`,
        now
      );
      server.db.execute(
        `INSERT OR REPLACE INTO models (id, provider_id, name, context_window, max_output_tokens, supports_tools, supports_vision, created_at)
         VALUES ('openai/gpt-4o-stale', 'openai', 'GPT-4o Stale', 128000, 4096, 1, 1, ?)`,
        now
      );
      const verifySpy = vi.spyOn(server.modelGateway, 'verifyProviderConnection').mockResolvedValue({
        working: false,
        valid: false,
        provider: 'OpenAI',
        message: 'Invalid key',
        modelCount: 0,
        models: [],
      });
      try {
        const verifyRes = await fetch(`http://127.0.0.1:${port}/api/models/verify-key`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: '  OpenAI  ', apiKey: 'sk-bad-1234567890' }),
        });
        expect(verifyRes.status).toBe(200);
        expect(await verifyRes.json()).toMatchObject({ working: false, provider: 'openai' });
        expect(server.db.queryOne('SELECT id FROM models WHERE id = ?', 'openai/gpt-4o-stale')).toMatchObject({ id: 'openai/gpt-4o-stale' });
      } finally {
        verifySpy.mockRestore();
      }

      // CredentialScanner.importCredential normalizes provider and dedupes case-insensitively
      const imp1 = CredentialScanner.importCredential(server.db, {
        provider: '  OpenAI  ',
        keyAlias: 'scan-oai',
        token: 'sk-scan-oai-token-12345',
      });
      expect(imp1.success).toBe(true);
      expect(server.db.queryOne<any>('SELECT provider FROM managed_credentials WHERE id = ?', imp1.id)?.provider).toBe('openai');
      const imp2 = CredentialScanner.importCredential(server.db, {
        provider: 'OPENAI',
        keyAlias: 'scan-oai',
        token: 'sk-scan-oai-token-99999',
      });
      expect(imp2.success).toBe(true);
      expect(imp2.id).toBe(imp1.id);
    } finally {
      await server.stop();
    }
  });

  it('18. stripTypeScriptFallback (forceFallback: true) preserves default-value ternaries and distinguishes ternary colons from typed arrows in QuickJS', async () => {
    const code = `
      export const ternDef = (flag: boolean, val: number = flag ? 10 : 20): number => val;
      export const destructTern = ({ a, b: renamed = 1 }: { a: number; b?: number }, ...rest: number[]): number => a + renamed + rest.length;
      export const arrDestruct = ([first, second = 5, ...rest]: number[]): number => first + second + rest.length;
      export const objDefaultTern = (opt: { k: number } = true ? { k: 11 } : { k: 22 }): number => opt.k;
      export function run(p: { flag: boolean; x: number; n: number }) {
        const x = p.x;
        const a = 1;
        const b = 2;
        const y = 9;
        const jsArrowTernDef = (v = p.flag ? 1 : 2) => v;
        const jsFnTernDef = function(v = p.flag ? 1 : 2) { return v; };
        const f1 = p.flag ? (x) : z => z + 1;
        const f2 = p.flag ? (x) : (z: number) => z + 2;
        const f3 = p.flag ? (x) : (z: number): number => z + 3;
        const f4 = p.flag ? ({ k: 1 }) : z => ({ k: z });
        const f5 = p.flag ? ([1, 2]) : z => [z];
        const f6 = p.flag ? (a, b) : z => z + 1;
        const f7 = p.flag ? (x: number): number => x + 10 : z => z + 20;
        const f8 = p.flag ? (x) : p.n > 5 ? (y) : (z: number): number => z + 50;
        const f9 = p.flag ? ({ a }) : z => ({ a: z });
        return {
          ternDefRes: ternDef(p.flag),
          jsArrowRes: jsArrowTernDef(),
          jsFnRes: jsFnTernDef(),
          destructRes: destructTern({ a: 2 }, 9, 8),
          arrRes: arrDestruct([3, undefined as any, 7]),
          objDefaultRes: objDefaultTern(),
          f1Res: typeof f1 === 'function' ? f1(10) : f1,
          f2Res: typeof f2 === 'function' ? f2(10) : f2,
          f3Res: typeof f3 === 'function' ? f3(10) : f3,
          f4Res: typeof f4 === 'function' ? f4(10) : f4,
          f5Res: typeof f5 === 'function' ? f5(10) : f5,
          f6Res: typeof f6 === 'function' ? f6(10) : f6,
          f7Res: f7(10),
          f8Res: typeof f8 === 'function' ? f8(10) : f8,
          f9Res: typeof f9 === 'function' ? f9(10) : f9,
        };
      }
    `;
    const compiled = transpileSkillCode(code, { forceFallback: true });

    const resTrue = await runQuickJSWorker({
      handlerCode: compiled,
      params: { flag: true, x: 7, n: 4 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(resTrue.success).toBe(true);
    expect(resTrue.output).toEqual({
      ternDefRes: 10,
      jsArrowRes: 1,
      jsFnRes: 1,
      destructRes: 5,
      arrRes: 9,
      objDefaultRes: 11,
      f1Res: 7,
      f2Res: 7,
      f3Res: 7,
      f4Res: { k: 1 },
      f5Res: [1, 2],
      f6Res: 2,
      f7Res: 20,
      f8Res: 7,
      f9Res: { a: 1 },
    });

    const resFalse = await runQuickJSWorker({
      handlerCode: compiled,
      params: { flag: false, x: 7, n: 4 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(resFalse.success).toBe(true);
    expect(resFalse.output).toEqual({
      ternDefRes: 20,
      jsArrowRes: 2,
      jsFnRes: 2,
      destructRes: 5,
      arrRes: 9,
      objDefaultRes: 11,
      f1Res: 11,
      f2Res: 12,
      f3Res: 13,
      f4Res: { k: 10 },
      f5Res: [10],
      f6Res: 11,
      f7Res: 30,
      f8Res: 60,
      f9Res: { a: 10 },
    });
  });

  it('19. POST /api/models/custom handles legacy mixed-case providers without FK 500, and verify-key/discover normalize padded mixed-case providers cleanly', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    try {
      const now = Date.now();
      // 1) Legacy mixed-case provider + credential -> POST /api/models/custom must return 201 and match existingProv.id
      server.db.execute(
        `INSERT OR REPLACE INTO providers (id, name, provider_type, base_url, api_key_ref, is_active, created_at)
         VALUES ('LegacyProv', 'LegacyProv', 'custom', 'https://old.example/v1', 'managed', 1, ?)`,
        now
      );
      server.db.execute(
        `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, base_url, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
         VALUES ('cred-legacy-prov', 'LegacyProv', 'legacy-prov', ?, 'sk-o...1234', 'fp-legacy-prov-1234', 'https://old.example/v1', '["*"]', 1000, 0, 1, ?, ?)`,
        SecretVault.getInstance().encrypt('sk-old-prov-1234'),
        now,
        now
      );

      const customRes = await fetch(`http://127.0.0.1:${port}/api/models/custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: '  LegacyProv/my-model  ',
          baseUrl: 'https://new.example/v1',
          apiKey: 'sk-new-prov-9999',
        }),
      });
      expect(customRes.status).toBe(201);
      const customBody: any = await customRes.json();
      expect(customBody.success).toBe(true);
      expect(customBody.model.provider).toBe('LegacyProv');
      const customRow = server.db.queryOne<any>('SELECT id, provider_id FROM models WHERE id = ?', 'LegacyProv/my-model');
      expect(customRow).toBeDefined();
      expect(customRow.provider_id).toBe('LegacyProv');
      const updatedProv = server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'LegacyProv');
      expect(updatedProv?.base_url).toBe('https://new.example/v1');

      // 2) Verification returns the discovered models without adding them to the saved catalog.
      server.db.execute(
        `INSERT OR REPLACE INTO providers (id, name, provider_type, base_url, api_key_ref, is_active, created_at)
         VALUES ('openai', 'OpenAI', 'openai', NULL, 'managed', 1, ?)`,
        now
      );
      const verifySpy = vi.spyOn(server.modelGateway, 'verifyProviderConnection').mockResolvedValue({
        working: true,
        valid: true,
        message: 'Connected',
        modelCount: 2,
        models: [
          {
            id: 'openai/gpt-4o-mini',
            name: 'GPT-4o Mini',
            provider: 'openai',
            contextWindow: 128000,
            maxOutputTokens: 4096,
            supportsTools: true,
            supportsVision: true,
          },
          {
            id: 'openai/gpt-4o-verified',
            name: 'GPT-4o Verified',
            provider: '',
            contextWindow: 128000,
            maxOutputTokens: 4096,
            supportsTools: true,
            supportsVision: false,
          },
        ],
      });
      try {
        const verifyRes = await fetch(`http://127.0.0.1:${port}/api/models/verify-key`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: '  OpenAI  ', apiKey: 'sk-good-1234567890' }),
        });
        expect(verifyRes.status).toBe(200);
        expect(await verifyRes.json()).toMatchObject({ working: true, provider: 'openai', models: [
          { id: 'openai/gpt-4o-mini' }, { id: 'openai/gpt-4o-verified' },
        ] });
        expect(server.db.queryOne('SELECT id FROM models WHERE id = ?', 'openai/gpt-4o-verified')).toBeUndefined();
      } finally {
        verifySpy.mockRestore();
      }

      // 3) POST /api/models/discover with padded mixed-case provider updates canonical 'openai' without wiping existing models or FK errors
      server.db.execute(`INSERT INTO models (id, provider_id, name, context_window, max_output_tokens, created_at)
        VALUES ('openai/gpt-4o-mini', 'openai', 'Existing GPT-4o Mini', 128000, 4096, ?)`, now);
      const discoverSpy = vi.spyOn(server.modelGateway, 'fetchProviderModels').mockResolvedValue([
        {
          id: 'openai/gpt-4.1',
          name: 'GPT-4.1',
          provider: 'openai',
          contextWindow: 128000,
          maxOutputTokens: 8192,
          supportsTools: true,
          supportsVision: true,
        },
      ]);
      try {
        const discoverRes = await fetch(`http://127.0.0.1:${port}/api/models/discover`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: '  OpenAI  ', apiKey: 'sk-good-1234567890' }),
        });
        expect(discoverRes.status).toBe(200);
        const discoverBody: any = await discoverRes.json();
        expect(discoverBody.success).toBe(true);
        expect(discoverBody.count).toBe(1);
        expect(server.db.queryOne<any>('SELECT provider_id FROM models WHERE id = ?', 'openai/gpt-4.1')?.provider_id).toBe('openai');
        // Updating a provider during discovery must preserve previously saved models.
        expect(server.db.queryOne<any>('SELECT id FROM models WHERE id = ?', 'openai/gpt-4o-mini')?.id).toBe('openai/gpt-4o-mini');
        expect(server.db.queryOne<any>('SELECT id FROM providers WHERE id = ?', '  OpenAI  ')).toBeUndefined();
      } finally {
        discoverSpy.mockRestore();
      }
    } finally {
      await server.stop();
    }
  });

  it('20. stripTypeScriptFallback (forceFallback: true) executes nested unparenthesized ternaries, typed/as default values, trailing optional params, and function-return-type arrows in QuickJS', async () => {
    const code = `
      export const fnArrowDef = (a: (x: number) => number = (x: number): number => x + 1): number => a(5);
      export function fnDeclArrowDef(a: (x: number) => number = (x: number): number => x + 1): number { return a(5); }
      export const fnDestructArrowDef = ({ a = (x: number): number => x + 1 }: { a?: (x: number) => number }): number => a(5);
      export const fnAsDef = (a: number = (7 as number), b: number = (8 as number)): number => a + b;
      export const fnOpt1 = (a: number, b?) => a + (b ?? 0);
      export function fnOpt2(a: number, b?) { return a + (b ?? 0); }
      export const addFnRet = (x: number): (y: number) => number => (y: number): number => x + y;
      export const makeAdder = (x: number): number => (y: number) => x + y;
      export const parenRet = (x: number): (number) => x + 1;

      export function run(p: { outer: boolean; flag: boolean; x: number; y: number }) {
        const x = p.x;
        const y = p.y;
        const r = p.outer ? p.flag ? (x) : z => z + 1 : 42;
        const r1 = p.outer ? p.flag ? ({ a: x }) : z => ({ a: z }) : { a: 99 };
        const r2 = p.outer ? p.flag ? ([x, y]) : z => [z, z] : [99, 99];
        const rTyped = p.outer ? p.flag ? (n: number): number => n + 1 : 42 : 99;
        return {
          rRes: typeof r === 'function' ? r(10) : r,
          r1Res: typeof r1 === 'function' ? r1(10) : r1,
          r2Res: typeof r2 === 'function' ? r2(10) : r2,
          rTypedRes: typeof rTyped === 'function' ? rTyped(10) : rTyped,
          fnArrowDefRes: fnArrowDef(),
          fnDeclArrowDefRes: fnDeclArrowDef(),
          fnDestructArrowDefRes: fnDestructArrowDef({}),
          fnAsDefRes: fnAsDef(),
          fnOpt1A: fnOpt1(4),
          fnOpt1B: fnOpt1(4, 5),
          fnOpt2A: fnOpt2(6),
          fnOpt2B: fnOpt2(6, 7),
          addFnRetRes: addFnRet(3)(4),
          makeAdderRes: makeAdder(3)(4),
          parenRetRes: parenRet(9),
        };
      }
    `;
    const compiled = transpileSkillCode(code, { forceFallback: true });

    const resOuterTrueFlagTrue = await runQuickJSWorker({
      handlerCode: compiled,
      params: { outer: true, flag: true, x: 7, y: 8 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(resOuterTrueFlagTrue.success).toBe(true);
    expect(resOuterTrueFlagTrue.output).toEqual({
      rRes: 7,
      r1Res: { a: 7 },
      r2Res: [7, 8],
      rTypedRes: 11,
      fnArrowDefRes: 6,
      fnDeclArrowDefRes: 6,
      fnDestructArrowDefRes: 6,
      fnAsDefRes: 15,
      fnOpt1A: 4,
      fnOpt1B: 9,
      fnOpt2A: 6,
      fnOpt2B: 13,
      addFnRetRes: 7,
      makeAdderRes: 7,
      parenRetRes: 10,
    });

    const resOuterTrueFlagFalse = await runQuickJSWorker({
      handlerCode: compiled,
      params: { outer: true, flag: false, x: 7, y: 8 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(resOuterTrueFlagFalse.success).toBe(true);
    expect(resOuterTrueFlagFalse.output).toEqual({
      rRes: 11,
      r1Res: { a: 10 },
      r2Res: [10, 10],
      rTypedRes: 42,
      fnArrowDefRes: 6,
      fnDeclArrowDefRes: 6,
      fnDestructArrowDefRes: 6,
      fnAsDefRes: 15,
      fnOpt1A: 4,
      fnOpt1B: 9,
      fnOpt2A: 6,
      fnOpt2B: 13,
      addFnRetRes: 7,
      makeAdderRes: 7,
      parenRetRes: 10,
    });

    const resOuterFalse = await runQuickJSWorker({
      handlerCode: compiled,
      params: { outer: false, flag: false, x: 7, y: 8 },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(resOuterFalse.success).toBe(true);
    expect(resOuterFalse.output).toEqual({
      rRes: 42,
      r1Res: { a: 99 },
      r2Res: [99, 99],
      rTypedRes: 99,
      fnArrowDefRes: 6,
      fnDeclArrowDefRes: 6,
      fnDestructArrowDefRes: 6,
      fnAsDefRes: 15,
      fnOpt1A: 4,
      fnOpt1B: 9,
      fnOpt2A: 6,
      fnOpt2B: 13,
      addFnRetRes: 7,
      makeAdderRes: 7,
      parenRetRes: 10,
    });
  });

  it('21. POST & PUT /api/settings/credentials with baseUrl preserve existing models (no ON DELETE CASCADE wipe) and respect legacy mixed-case providers', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    try {
      const now = Date.now();
      server.db.execute(
        `INSERT OR REPLACE INTO providers (id, name, provider_type, base_url, api_key_ref, is_active, created_at)
         VALUES ('openai', 'OpenAI', 'openai', NULL, 'managed', 1, ?)`,
        now
      );
      server.db.execute(
        `INSERT OR REPLACE INTO models (id, provider_id, name, context_window, max_output_tokens, supports_tools, supports_vision, created_at)
         VALUES ('openai/gpt-4o', 'openai', 'GPT-4o', 128000, 4096, 1, 1, ?)`,
        now
      );
      server.db.execute(
        `INSERT OR REPLACE INTO providers (id, name, provider_type, base_url, api_key_ref, is_active, created_at)
         VALUES ('LegacyProv', 'LegacyProv', 'custom', 'https://legacy-init.example/v1', 'managed', 1, ?)`,
        now
      );
      server.db.execute(
        `INSERT OR REPLACE INTO models (id, provider_id, name, context_window, max_output_tokens, supports_tools, supports_vision, created_at)
         VALUES ('LegacyProv/legacy-model', 'LegacyProv', 'Legacy Model', 64000, 4096, 1, 0, ?)`,
        now
      );

      // Stub fetchProviderModels so auto-discovery doesn't hit network
      const discSpy = vi.spyOn(server.modelGateway, 'fetchProviderModels').mockResolvedValue([]);
      try {
        // 1) POST /api/settings/credentials with baseUrl for existing 'openai' must preserve 'openai/gpt-4o'
        const postRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: '  OpenAI  ',
            keyName: 'proxy-openai',
            apiKey: 'sk-proxy-1234567890abcdef',
            baseUrl: 'https://proxy.example/v1',
          }),
        });
        expect(postRes.status).toBe(201);
        const postBody: any = await postRes.json();
        const credId = postBody.credential.id;
        expect(server.db.queryOne<any>('SELECT id, provider_id FROM models WHERE id = ?', 'openai/gpt-4o')).toEqual({
          id: 'openai/gpt-4o',
          provider_id: 'openai',
        });
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'openai')?.base_url).toBe('https://proxy.example/v1');
        expect(server.modelGateway.getCustomEndpoint('openai')?.baseUrl).toBe('https://proxy.example/v1');

        // 2) PUT /api/settings/credentials/:id with new baseUrl must preserve 'openai/gpt-4o'
        const putRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(credId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            baseUrl: 'https://put-proxy.example/v1',
          }),
        });
        expect(putRes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT id, provider_id FROM models WHERE id = ?', 'openai/gpt-4o')).toEqual({
          id: 'openai/gpt-4o',
          provider_id: 'openai',
        });
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'openai')?.base_url).toBe('https://put-proxy.example/v1');
        expect(server.modelGateway.getCustomEndpoint('openai')?.baseUrl).toBe('https://put-proxy.example/v1');

        // 3) POST /api/settings/credentials with baseUrl for legacy mixed-case 'LegacyProv' preserves 'LegacyProv' & its models
        const legPostRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: '  LegacyProv  ',
            keyName: 'legacy-proxy',
            apiKey: 'sk-legacy-1234567890abcdef',
            baseUrl: 'https://legacy-proxy.example/v1',
          }),
        });
        expect(legPostRes.status).toBe(201);
        const legPostBody: any = await legPostRes.json();
        const legCredId = legPostBody.credential.id;
        expect(server.db.queryOne<any>('SELECT id, provider_id FROM models WHERE id = ?', 'LegacyProv/legacy-model')).toEqual({
          id: 'LegacyProv/legacy-model',
          provider_id: 'LegacyProv',
        });
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'LegacyProv')?.base_url).toBe('https://legacy-proxy.example/v1');
        expect(server.db.queryOne<any>('SELECT id FROM providers WHERE id = ?', 'legacyprov')).toBeUndefined();
        expect(server.modelGateway.getCustomEndpoint('LegacyProv')?.baseUrl).toBe('https://legacy-proxy.example/v1');

        // 4) PUT /api/settings/credentials/:id for legacy provider updates 'LegacyProv' cleanly without cascade wipe
        const legPutRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(legCredId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            baseUrl: 'https://legacy-put.example/v1',
          }),
        });
        expect(legPutRes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT id, provider_id FROM models WHERE id = ?', 'LegacyProv/legacy-model')).toEqual({
          id: 'LegacyProv/legacy-model',
          provider_id: 'LegacyProv',
        });
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'LegacyProv')?.base_url).toBe('https://legacy-put.example/v1');
        expect(server.db.queryOne<any>('SELECT id FROM providers WHERE id = ?', 'legacyprov')).toBeUndefined();
        expect(server.modelGateway.getCustomEndpoint('LegacyProv')?.baseUrl).toBe('https://legacy-put.example/v1');
      } finally {
        discSpy.mockRestore();
      }
    } finally {
      await server.stop();
    }
  });

  it('22. stripTypeScriptFallback (forceFallback: true) executes unparenthesized as/satisfies in ternaries/comparisons and curried typed arrows in ternary falsy branches', async () => {
    const code = `
      export const defAsTern = (flag: boolean, a: number = flag ? 7 as number : 8 as number): number => a;
      const aliasedSource = (v: number): number => v * 2;
      export { aliasedSource as doubledValue };
      export function run(p: {
        flag: boolean;
        outer: boolean;
        other: boolean;
        a: number;
        x: number;
        missing?: number | null;
        neg: number;
        m: Record<string, number>;
        arr: number[];
      }) {
        const x = p.x;
        const t1 = p.flag ? 7 as number : 8 as number;
        const t2 = p.flag ? 7 satisfies number : 8 satisfies number;
        const c1 = p.a as number === 7;
        const c2 = p.a as boolean ? 1 : 2;
        const c3 = p.a as number < 10;
        const c4 = p.a as number > 5;
        const c5 = p.a as number <= 7 && p.a as number >= 7 && p.a as number !== 8;
        const c6 = p.a as number + 3;
        const c7 = p.missing as number | undefined ?? 99;
        const c8 = (p.a as number % 5) + (p.a as number ^ 3) + (p.a as number == 7 ? 10 : 0) + (p.a as number != 8 ? 1 : 0);
        const c9 = 'k' as string in p.m && p.arr as Array<number> instanceof Array;
        const s1 = p.a satisfies number === 7;
        const s2 = p.a satisfies number < 10;
        const m = p.m as Record<string, number>;
        const arr = p.arr as Array<number>;
        const neg = p.neg as -1;

        const ca1 = p.flag ? (x) : (y: number) => (z: number): number => y + z;
        const ca2 = p.flag ? (x) : (y) => (z: number): number => y + z;
        const ca3 = p.outer ? p.flag ? (x) : (y: number): number => y + 1 : (y) => (z: number): number => y + z;
        const ca4 = p.flag ? (x) : (y) => p.other ? (z: number): number => z + 100 : 200;
        const ca5 = p.outer ? p.flag ? (x) : (y: number) => (z: number): number => y + z : 99;
        const caPos = p.flag ? (n: number): number => (z: number): number => n + z : 42;

        return {
          defAsTernRes: defAsTern(p.flag),
          aliasedRes: aliasedSource(4),
          t1,
          t2,
          c1,
          c2,
          c3,
          c4,
          c5,
          c6,
          c7,
          c8,
          c9,
          s1,
          s2,
          mVal: m.k,
          arrLen: arr.length,
          neg,
          ca1Res: typeof ca1 === 'function' ? ca1(10)(5) : ca1,
          ca2Res: typeof ca2 === 'function' ? ca2(20)(6) : ca2,
          ca3Res: typeof ca3 === 'function' ? (typeof ca3(3) === 'function' ? (ca3(3) as (z: number) => number)(4) : ca3(3)) : ca3,
          ca4Res: typeof ca4 === 'function' ? (typeof ca4(1) === 'function' ? (ca4(1) as (z: number) => number)(5) : ca4(1)) : ca4,
          ca5Res: typeof ca5 === 'function' ? ca5(5)(6) : ca5,
          caPosRes: typeof caPos === 'function' ? caPos(10)(2) : caPos,
        };
      }
    `;
    const compiled = transpileSkillCode(code, { forceFallback: true });
    expect(compiled).toContain('exports.doubledValue = aliasedSource;');

    const r1 = await runQuickJSWorker({
      handlerCode: compiled,
      params: { flag: true, outer: true, other: true, a: 7, x: 7, missing: undefined, neg: -1, m: { k: 5 }, arr: [1, 2] },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(r1.success).toBe(true);
    expect(r1.output).toEqual({
      defAsTernRes: 7,
      aliasedRes: 8,
      t1: 7,
      t2: 7,
      c1: true,
      c2: 1,
      c3: true,
      c4: true,
      c5: true,
      c6: 10,
      c7: 99,
      c8: 17,
      c9: true,
      s1: true,
      s2: true,
      mVal: 5,
      arrLen: 2,
      neg: -1,
      ca1Res: 7,
      ca2Res: 7,
      ca3Res: 7,
      ca4Res: 7,
      ca5Res: 7,
      caPosRes: 12,
    });

    const r2 = await runQuickJSWorker({
      handlerCode: compiled,
      params: { flag: false, outer: false, other: false, a: 7, x: 7, missing: null, neg: -1, m: { k: 5 }, arr: [1, 2] },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(r2.success).toBe(true);
    expect(r2.output).toEqual({
      defAsTernRes: 8,
      aliasedRes: 8,
      t1: 8,
      t2: 8,
      c1: true,
      c2: 1,
      c3: true,
      c4: true,
      c5: true,
      c6: 10,
      c7: 99,
      c8: 17,
      c9: true,
      s1: true,
      s2: true,
      mVal: 5,
      arrLen: 2,
      neg: -1,
      ca1Res: 15,
      ca2Res: 26,
      ca3Res: 7,
      ca4Res: 200,
      ca5Res: 99,
      caPosRes: 42,
    });

    const r3 = await runQuickJSWorker({
      handlerCode: compiled,
      params: { flag: false, outer: true, other: true, a: 12, x: 7, missing: 3, neg: -1, m: { k: 5 }, arr: [1, 2] },
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    expect(r3.success).toBe(true);
    expect(r3.output).toEqual({
      defAsTernRes: 8,
      aliasedRes: 8,
      t1: 8,
      t2: 8,
      c1: false,
      c2: 1,
      c3: false,
      c4: true,
      c5: false,
      c6: 15,
      c7: 3,
      c8: 18,
      c9: true,
      s1: false,
      s2: false,
      mVal: 5,
      arrLen: 2,
      neg: -1,
      ca1Res: 15,
      ca2Res: 26,
      ca3Res: 4,
      ca4Res: 105,
      ca5Res: 11,
      caPosRes: 42,
    });
  });

  it('23. PUT /api/settings/credentials/:id clearing baseUrl and DELETE multi-credential fallback reconcile providers.base_url and ModelGateway', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    try {
      const discSpy = vi.spyOn(server.modelGateway, 'fetchProviderModels').mockResolvedValue([]);
      try {
        // 1) Create LegacyProv credential with baseUrl, then clear via '' and via null
        const legPost = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: '  LegacyProv  ',
            keyName: 'leg-key',
            apiKey: 'sk-leg-clear-1234567890',
            baseUrl: 'https://leg-v1.example/v1',
          }),
        });
        expect(legPost.status).toBe(201);
        const legCredId = ((await legPost.json()) as any).credential.id;
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'legacyprov')?.base_url).toBe('https://leg-v1.example/v1');
        expect(server.modelGateway.getCustomEndpoint('legacyprov')?.baseUrl).toBe('https://leg-v1.example/v1');

        const clearEmptyRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(legCredId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: '' }),
        });
        expect(clearEmptyRes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT base_url FROM managed_credentials WHERE id = ?', legCredId)?.base_url).toBeNull();
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'legacyprov')?.base_url).toBeNull();
        expect(server.modelGateway.getCustomEndpoint('legacyprov')).toBeUndefined();

        // Set again then clear via explicit JSON null
        const setAgainRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(legCredId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: 'https://leg-v2.example/v1' }),
        });
        expect(setAgainRes.status).toBe(200);
        expect(server.modelGateway.getCustomEndpoint('legacyprov')?.baseUrl).toBe('https://leg-v2.example/v1');

        const clearNullRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(legCredId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: null }),
        });
        expect(clearNullRes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT base_url FROM managed_credentials WHERE id = ?', legCredId)?.base_url).toBeNull();
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'legacyprov')?.base_url).toBeNull();
        expect(server.modelGateway.getCustomEndpoint('legacyprov')).toBeUndefined();

        // 2) Multi-credential DELETE fallback & stale endpoint clearance
        const credARes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openai',
            keyName: 'oa-a',
            apiKey: 'sk-oa-a-1234567890abcdef',
            baseUrl: 'https://oa-fallback.example/v1',
          }),
        });
        expect(credARes.status).toBe(201);
        const credAId = ((await credARes.json()) as any).credential.id;

        await new Promise((r) => setTimeout(r, 15));

        const credBRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openai',
            keyName: 'oa-b',
            apiKey: 'sk-oa-b-1234567890abcdef',
            baseUrl: 'https://oa-primary.example/v1',
          }),
        });
        expect(credBRes.status).toBe(201);
        const credBId = ((await credBRes.json()) as any).credential.id;

        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'openai')?.base_url).toBe('https://oa-primary.example/v1');
        expect(server.modelGateway.getCustomEndpoint('openai')?.baseUrl).toBe('https://oa-primary.example/v1');

        // Delete credB -> falls back to credA's baseUrl
        const delBRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(credBId)}`, {
          method: 'DELETE',
        });
        expect(delBRes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'openai')?.base_url).toBe('https://oa-fallback.example/v1');
        expect(server.modelGateway.getCustomEndpoint('openai')?.baseUrl).toBe('https://oa-fallback.example/v1');

        // Clear credA baseUrl, add credC with baseUrl, then delete credC -> must clear providers.base_url and ModelGateway
        const clearARes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(credAId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: '' }),
        });
        expect(clearARes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'openai')?.base_url).toBeNull();
        expect(server.modelGateway.getCustomEndpoint('openai')).toBeUndefined();

        const credCRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openai',
            keyName: 'oa-c',
            apiKey: 'sk-oa-c-1234567890abcdef',
            baseUrl: 'https://oa-c.example/v1',
          }),
        });
        expect(credCRes.status).toBe(201);
        const credCId = ((await credCRes.json()) as any).credential.id;
        expect(server.modelGateway.getCustomEndpoint('openai')?.baseUrl).toBe('https://oa-c.example/v1');

        const delCRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(credCId)}`, {
          method: 'DELETE',
        });
        expect(delCRes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'openai')?.base_url).toBeNull();
        expect(server.modelGateway.getCustomEndpoint('openai')).toBeUndefined();

        // Delete final credential -> removes providers row cleanly
        const delARes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(credAId)}`, {
          method: 'DELETE',
        });
        expect(delARes.status).toBe(200);
        expect(server.db.queryOne<any>('SELECT id FROM providers WHERE id = ?', 'openai')).toBeUndefined();
      } finally {
        discSpy.mockRestore();
      }
    } finally {
      await server.stop();
    }
  });

  it('24. triggerModelDiscovery does not resurrect deleted providers/models or overwrite newer PUT updates after async fetchProviderModels resolves', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    try {
      let callNum = 0;
      const discSpy = vi.spyOn(server.modelGateway, 'fetchProviderModels').mockImplementation(async (prov) => {
        callNum++;
        if (callNum === 1) {
          await new Promise((r) => setTimeout(r, 80));
          return [{ id: `${prov}/raced-model`, name: 'Raced Model', provider: prov }];
        }
        if (callNum === 2) {
          await new Promise((r) => setTimeout(r, 80));
          return [{ id: `${prov}/stale-model`, name: 'Stale Model', provider: prov }];
        }
        await new Promise((r) => setTimeout(r, 10));
        return [{ id: `${prov}/fresh-model`, name: 'Fresh Model', provider: prov }];
      });

      try {
        // 1) POST + immediate DELETE race must not resurrect provider or models
        const postRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openai',
            keyName: 'race-key',
            apiKey: 'sk-race-delete-1234567890',
            baseUrl: 'https://race.example/v1',
          }),
        });
        expect(postRes.status).toBe(201);
        const credId = ((await postRes.json()) as any).credential.id;

        const delRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(credId)}`, {
          method: 'DELETE',
        });
        expect(delRes.status).toBe(200);

        await new Promise((r) => setTimeout(r, 140));
        expect(server.db.query<any>('SELECT id, provider_id FROM models WHERE LOWER(provider_id) = ?', 'openai')).toEqual([]);
        expect(server.db.queryOne<any>('SELECT id FROM providers WHERE LOWER(id) = ?', 'openai')).toBeUndefined();
        expect(server.modelGateway.getCustomEndpoint('openai')).toBeUndefined();

        // 2) POST + immediate PUT race: stale POST discovery must not overwrite newer PUT discovery
        const post2Res = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openai',
            keyName: 'race-put-key',
            apiKey: 'sk-race-put-1234567890',
            baseUrl: 'https://old-race.example/v1',
          }),
        });
        expect(post2Res.status).toBe(201);
        const cred2Id = ((await post2Res.json()) as any).credential.id;

        await new Promise((r) => setTimeout(r, 10));
        const putRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(cred2Id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseUrl: 'https://new-race.example/v1' }),
        });
        expect(putRes.status).toBe(200);

        await new Promise((r) => setTimeout(r, 140));
        const models = server.db.query<any>('SELECT id FROM models WHERE provider_id = ?', 'openai').map((m) => m.id);
        expect(models).toEqual(['openai/fresh-model']);
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'openai')?.base_url).toBe('https://new-race.example/v1');
      } finally {
        discSpy.mockRestore();
      }
    } finally {
      await server.stop();
    }
  });

  it('25. stripTypeScriptFallback matches node:module.stripTypeScriptTypes on export type blocks, unparenthesized conditional as, catch(e: T), non-null !, and multi-declarator vars', async () => {
    const code = `
      type Foo = number;
      type Bar = string;
      export type { Foo };
      export type { Foo as AliasedFoo, Bar as AliasedBar };
      export type { ExternalType } from './external-types';
      export type * from './external-star';
      const helper = (v: Foo): Foo => v + 1;
      export { type Foo, helper as exportedHelper };

      const getObj = (): { x: number } | undefined => ({ x: 9 });
      const fakePromise = { catch: (fn: (n: number) => number): number => fn(4) };

      export const run = (p: {
        n: Foo;
        v: unknown;
        flag: boolean;
        obj?: { x: number };
        arr: Array<number | undefined>;
      }) => {
        const cond1 = p.v as typeof p.v extends number ? number : string;
        const cond2 = p.v as typeof p.v extends number ? (typeof p.v extends 42 ? number : string) : boolean;
        const condInTernary = p.flag ? p.v as typeof p.v extends number ? number : string : 'fallback';
        const asTernary = (p.n as unknown as boolean) ? 1 : 2;
        const satCond = p.n satisfies typeof p.n extends number ? number : never;

        let catchMsg = '';
        try {
          throw new Error('boom');
        } catch (e: unknown) {
          catchMsg = (e as Error).message;
        }
        let catchDestruct = '';
        try {
          throw new Error('kaboom');
        } catch ({ message }: { message: string }) {
          catchDestruct = message;
        }
        const dotCatchVal = fakePromise.catch((n: number): number => n + 2);

        const nn1 = p.obj!.x + 1;
        const nn2 = getObj()!.x;
        const nn3 = p.arr[0]!;
        const nn4 = p.obj!!['x'];
        const nn5 = (p.obj as { x: number })!.x;
        const notCmp = p.n != 99 && p.n !== 100 && !false;
        let ctrlNeg = false;
        if (p.flag) !ctrlNeg ? (ctrlNeg = true) : (ctrlNeg = false);

        const a: number = 2, b: string = 'ok';
        let x: number, y: string = 'hi';
        x = 7;
        const { k }: { k: number } = { k: 11 }, [m, n]: [number, number] = [3, 4];
        const asi1: number = 5
        const asi2: string = 'asi'
        let loopSum: number = 0;
        for (let i: number = 0, step: number = 2; i < 3; i++) {
          loopSum += i + step;
        }

        return {
          helperVal: helper(p.n),
          cond1,
          cond2,
          condInTernary,
          asTernary,
          satCond,
          catchMsg,
          catchDestruct,
          dotCatchVal,
          nn1,
          nn2,
          nn3,
          nn4,
          nn5,
          notCmp,
          ctrlNeg,
          a,
          b,
          x,
          y,
          k,
          m,
          n,
          asi1,
          asi2,
          loopSum,
        };
      };
    `;

    const compiledFallback = transpileSkillCode(code, { forceFallback: true });
    const compiledNative = transpileSkillCode(code, { forceFallback: false });
    expect(compiledFallback).toContain('exports.exportedHelper = helper;');
    expect(compiledNative).toContain('exports.exportedHelper = helper;');

    const params = { n: 5, v: 42, flag: true, obj: { x: 4 }, arr: [10, 20] };
    const rFallback = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNative = await runQuickJSWorker({
      handlerCode: compiledNative,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expected = {
      helperVal: 6,
      cond1: 42,
      cond2: 42,
      condInTernary: 42,
      asTernary: 1,
      satCond: 5,
      catchMsg: 'boom',
      catchDestruct: 'kaboom',
      dotCatchVal: 6,
      nn1: 5,
      nn2: 9,
      nn3: 10,
      nn4: 4,
      nn5: 4,
      notCmp: true,
      ctrlNeg: true,
      a: 2,
      b: 'ok',
      x: 7,
      y: 'hi',
      k: 11,
      m: 3,
      n: 4,
      asi1: 5,
      asi2: 'asi',
      loopSum: 9,
    };

    expect(rNative.success).toBe(true);
    expect(rNative.output).toEqual(expected);
    expect(rFallback.success).toBe(true);
    expect(rFallback.output).toEqual(expected);
  });

  it('26. stripTypeScriptFallback matches node:module.stripTypeScriptTypes on multiline as/satisfies conditionals & unions/intersections and object-literal shorthand methods', async () => {
    const code = `
      type Foo = { a: number };
      type Bar = { b: string };

      const fakePromise = {
        catch: (fn: (n: number) => number): number => fn(5),
      };

      const helper = {
        _v: 10,
        catch(e: { msg: string }): string {
          return e.msg;
        },
        getVal(n: number): number {
          return n + 1;
        },
        async fetchVal(x: number): Promise<number> {
          return x * 2;
        },
        get prop(): number {
          return this._v;
        },
        set prop(v: number) {
          this._v = v;
        },
        *gen(n: number): Generator<number> {
          yield n;
          yield n + 1;
        },
        finally(x: number): number {
          return x + 3;
        },
        default(x: number): number {
          return x + 4;
        },
        return(x: number): number {
          return x + 5;
        },
        ['comp'](x: number): number {
          return x + 6;
        },
      };

      export const run = async (p: { v: unknown; a: boolean; flag: boolean; obj: Foo & Bar }) => {
        const condAfterColon = p.v as typeof p.v extends number ? number :
          string;
        const condUnionInBranch = p.v as typeof p.v extends number ? number |
          boolean : string;
        const condNestedAfterColon = p.v as typeof p.v extends number ? number :
          typeof p.v extends string ? string :
          boolean;
        const unionTrailing = p.v as number |
          string;
        const unionLeading = p.v as number
          | string;
        const intersectionTrailing = p.obj as Foo &
          Bar;
        const intersectionLeading = p.obj as Foo
          & Bar;
        const satMultiline = p.v satisfies number
          | string;

        const runtimeTernaryInline = p.a as boolean ? 1 : 2;
        const runtimeTernaryMultiline = p.flag ? 7 as number :
          8 as number;
        const runtimeTernaryLeadingColon = p.flag ? 9 as number
          : 10 as number;
        const runtimeLogicalOr = (0 as number)
          || 99;
        const runtimeLogicalAnd = p.a as boolean
          && true;

        helper.prop = 20;
        const genIter = helper.gen(3);
        const genSum = (genIter.next().value || 0) + (genIter.next().value || 0);
        let loopTotal = 0;
        for (let i = 0; i < 2; i++) {
          if (i === 1) {
            loopTotal += 10;
          }
          while (loopTotal < 1) {
            loopTotal++;
          }
        }

        const fetched = await helper.fetchVal(7);

        return {
          condAfterColon,
          condUnionInBranch,
          condNestedAfterColon,
          unionTrailing,
          unionLeading,
          intersectionA: intersectionTrailing.a,
          intersectionB: intersectionLeading.b,
          satMultiline,
          runtimeTernaryInline,
          runtimeTernaryMultiline,
          runtimeTernaryLeadingColon,
          runtimeLogicalOr,
          runtimeLogicalAnd,
          catchOut: helper.catch({ msg: 'ok' }),
          getValOut: helper.getVal(2),
          fetched,
          propOut: helper.prop,
          genSum,
          finallyOut: helper.finally(1),
          defaultOut: helper.default(1),
          returnOut: helper.return(1),
          compOut: helper.comp(1),
          dotCatchOut: fakePromise.catch((n: number): number => n + 2),
          loopTotal,
        };
      };
    `;

    const compiledFallback = transpileSkillCode(code, { forceFallback: true });
    const compiledNative = transpileSkillCode(code, { forceFallback: false });

    const params = { v: 42, a: true, flag: false, obj: { a: 1, b: 'two' } };
    const rFallback = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNative = await runQuickJSWorker({
      handlerCode: compiledNative,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expected = {
      condAfterColon: 42,
      condUnionInBranch: 42,
      condNestedAfterColon: 42,
      unionTrailing: 42,
      unionLeading: 42,
      intersectionA: 1,
      intersectionB: 'two',
      satMultiline: 42,
      runtimeTernaryInline: 1,
      runtimeTernaryMultiline: 8,
      runtimeTernaryLeadingColon: 10,
      runtimeLogicalOr: 99,
      runtimeLogicalAnd: true,
      catchOut: 'ok',
      getValOut: 3,
      fetched: 14,
      propOut: 20,
      genSum: 7,
      finallyOut: 4,
      defaultOut: 5,
      returnOut: 6,
      compOut: 7,
      dotCatchOut: 7,
      loopTotal: 11,
    };

    expect(rNative.success).toBe(true);
    expect(rNative.output).toEqual(expected);
    expect(rFallback.success).toBe(true);
    expect(rFallback.output).toEqual(expected);
  });

  it('27. Same-millisecond POST+PUT apiKey-only discovery race drops stale discovery and PUT provider change cleans up empty prevProvider', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    try {
      let callNum = 0;
      const discSpy = vi.spyOn(server.modelGateway, 'fetchProviderModels').mockImplementation(async (prov, apiKey) => {
        callNum++;
        if (callNum === 1) {
          await new Promise((r) => setTimeout(r, 80));
          return [{ id: `${prov}/from-stale-key`, name: `Stale (${apiKey})`, provider: prov }];
        }
        await new Promise((r) => setTimeout(r, 10));
        return [{ id: `${prov}/from-fresh-key`, name: `Fresh (${apiKey})`, provider: prov }];
      });

      const fixedNow = Date.now();
      const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
      try {
        // 1) Same-millisecond POST + PUT (apiKey-only update, identical provider & baseUrl)
        const postRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openai',
            keyName: 'same-ms-key',
            apiKey: 'sk-same-ms-old-1234567890',
            baseUrl: 'https://same-ms.example/v1',
          }),
        });
        expect(postRes.status).toBe(201);
        const credId = ((await postRes.json()) as any).credential.id;

        const putRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(credId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            apiKey: 'sk-same-ms-new-1234567890',
          }),
        });
        expect(putRes.status).toBe(200);

        await new Promise((r) => setTimeout(r, 140));
        const modelsAfterSameMs = server.db
          .query<any>('SELECT id FROM models WHERE provider_id = ? ORDER BY id ASC', 'openai')
          .map((m) => m.id);
        expect(modelsAfterSameMs).toEqual(['openai/from-fresh-key']);
      } finally {
        dateSpy.mockRestore();
        discSpy.mockRestore();
      }

      // 2) PUT changing provider cleans up empty prevProvider & its models, while preserving multi-cred prevProvider
      const discSpy2 = vi.spyOn(server.modelGateway, 'fetchProviderModels').mockImplementation(async (prov) => {
        return [{ id: `${prov}/m1`, name: `${prov} Model 1`, provider: prov }];
      });
      try {
        const provARes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'provA',
            keyName: 'prova-key',
            apiKey: 'sk-prova-move-1234567890',
            baseUrl: 'https://prova.example/v1',
          }),
        });
        expect(provARes.status).toBe(201);
        const provACredId = ((await provARes.json()) as any).credential.id;
        await new Promise((r) => setTimeout(r, 40));

        expect(server.db.queryOne<any>('SELECT id FROM providers WHERE id = ?', 'prova')?.id).toBe('prova');
        expect(server.db.query<any>('SELECT id FROM models WHERE provider_id = ?', 'prova').map((m) => m.id)).toEqual(['prova/m1']);

        // Move single credential from provA -> provB
        const moveRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(provACredId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'provB',
            baseUrl: 'https://provb.example/v1',
          }),
        });
        expect(moveRes.status).toBe(200);
        await new Promise((r) => setTimeout(r, 40));

        // Empty prevProvider ('prova') and its models must be completely cleaned up
        expect(server.db.queryOne<any>('SELECT id FROM providers WHERE id = ?', 'prova')).toBeUndefined();
        expect(server.db.query<any>('SELECT id FROM models WHERE provider_id = ?', 'prova')).toEqual([]);
        expect(server.modelGateway.getCustomEndpoint('prova')).toBeUndefined();
        // New provider ('provb') is active with discovered model and endpoint
        expect(server.db.queryOne<any>('SELECT id, base_url FROM providers WHERE id = ?', 'provb')?.base_url).toBe('https://provb.example/v1');
        expect(server.db.query<any>('SELECT id FROM models WHERE provider_id = ?', 'provb').map((m) => m.id)).toEqual(['provb/m1']);
        expect(server.modelGateway.getCustomEndpoint('provb')?.baseUrl).toBe('https://provb.example/v1');

        // Multi-credential prevProvider: add a 2nd credential to 'provb', move 1 to 'provc', 'provb' remains with 1st credential's baseUrl
        const provB2Res = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'provB',
            keyName: 'provb-key-2',
            apiKey: 'sk-provb-second-1234567890',
            baseUrl: 'https://provb-2.example/v1',
          }),
        });
        expect(provB2Res.status).toBe(201);
        const provB2CredId = ((await provB2Res.json()) as any).credential.id;
        await new Promise((r) => setTimeout(r, 40));

        const moveSecondRes = await fetch(`http://127.0.0.1:${port}/api/settings/credentials/${encodeURIComponent(provB2CredId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'provC',
            baseUrl: 'https://provc.example/v1',
          }),
        });
        expect(moveSecondRes.status).toBe(200);
        await new Promise((r) => setTimeout(r, 40));

        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'provb')?.base_url).toBe('https://provb.example/v1');
        expect(server.db.query<any>('SELECT id FROM models WHERE provider_id = ?', 'provb').map((m) => m.id)).toEqual(['provb/m1']);
        expect(server.db.queryOne<any>('SELECT base_url FROM providers WHERE id = ?', 'provc')?.base_url).toBe('https://provc.example/v1');
        expect(server.db.query<any>('SELECT id FROM models WHERE provider_id = ?', 'provc').map((m) => m.id)).toEqual(['provc/m1']);
      } finally {
        discSpy2.mockRestore();
      }
    } finally {
      await server.stop();
    }
  });

  it('28. stripTypeScriptFallback matches node:module.stripTypeScriptTypes on string-keyed object methods, .class/{class:...}/{class()}, multiline arrow return types, comments before :, multiline unary type ops, and keyword member/var safety', async () => {
    const code = `
      interface Foo { a: number; b: string; }
      const sampleKey = 'a' as const;

      class Base<T> {
        val: T;
        constructor(v: T) {
          this.val = v;
        }
      }

      class Child extends Base<number> implements Foo {
        a: number = 1;
        b: string = 'ok';
        private extra: number = 2;
        class(x: number): number {
          return x + this.val + this.extra;
        }
        cm(x: number) /* cmt */ : number {
          return x + 10;
        }
      }

      const AnonCls = class extends Base<string> {
        getVal(): string {
          return this.val;
        }
      };

      function fnCmt(x: number) /* cmt */ : number {
        return x + 20;
      }

      const arrowCmt = (x: number) /* cmt */ : number => x + 30;

      const helper = {
        'str-key'(n: number): number {
          return n + 4;
        },
        "dbl-key"(n: number): number {
          return n + 5;
        },
        'str-gen'<T>(v: T): T {
          return v;
        },
        async 'async-str'(n: number): Promise<number> {
          return n * 3;
        },
        'normal-prop': 'ok',
        'fn-prop': (n: number): number => n + 10,
        m2(x: number) /* cmt */ : number {
          return x + 1;
        },
      };

      let declare = 0;
      declare = 9;

      export const run = async (p: { x: number; k: unknown; flag: boolean; v: unknown }) => {
        const obj: {
          class: string;
          type: string;
          interface: string;
          enum: number;
          function: (n: number) => number;
          as: number;
        } = {
          class: 'abc',
          type: 't',
          interface: 'i',
          enum: 7,
          function: (c: number): number => c + 1,
          as: 11,
        };
        const dotClass = obj.class;
        const dotType = obj.type;
        const dotIface = obj.interface;
        const dotEnum = obj.enum;
        const dotFnCond = obj.function(p.flag ? 1 : 2);
        const dotAs = obj.as;
        const afterDotClassNum: number = 42;

        const objWithClassProp = {
          class: 'v1',
          m(x: number): number {
            return x + 1;
          },
        };
        const objWithKeywordMembers = {
          class(x: number): number {
            return x + 9;
          },
          type: 'a',
          interface(x: number): number {
            return x + 2;
          },
          enum(n: number): number {
            return n + 3;
          },
          function(n: number): number {
            return n + 4;
          },
          as /* cmt */ : 15,
        };

        const mlArrow = (x: number): (a: number) =>
          string => (a: number) => String(a + x);
        const mlArrowCmt = (x: number): (a: number) => /* cmt */
          string => (a: number) => 'c:' + String(a + x);
        const mlArrowUnion = (x: number): (a: number) =>
          // line cmt
          string | number => (a: number) => a + x;

        const kKeyof = p.k as keyof
          Foo;
        const kTypeof = p.k as typeof
          sampleKey;
        const kReadonly = [1, 2] as readonly
          number[];
        const kInfer = p.v as (typeof p.v extends Array<infer
          U> ? U : string);
        const symDesc = (Symbol('u') as unique
          symbol).description;
        const pred = (v: unknown): v is
          number => typeof v === 'number';
        const assertStr = (v: unknown): asserts
          v is string => {
          if (typeof v !== 'string') throw new Error('not str');
        };
        assertStr('hello');

        const child = new Child(5);
        const anon = new AnonCls('anon');

        return {
          strKey: helper['str-key'](1),
          dblKey: helper['dbl-key'](2),
          strGen: helper['str-gen']<string>('sg'),
          asyncStr: await helper['async-str'](4),
          normalProp: helper['normal-prop'],
          fnProp: helper['fn-prop'](3),
          m2Out: helper.m2(5),
          cmOut: child.cm(5),
          fnCmtOut: fnCmt(5),
          arrowCmtOut: arrowCmt(5),
          dotClass,
          dotType,
          dotIface,
          dotEnum,
          dotFnCond,
          dotAs,
          afterDotClassNum,
          declareVal: declare,
          objClassProp: objWithClassProp.class + ':' + objWithClassProp.m(2),
          kwClassMethod: objWithKeywordMembers.class(1),
          kwTypeProp: objWithKeywordMembers.type,
          kwIfaceMethod: objWithKeywordMembers.interface(3),
          kwEnumMethod: objWithKeywordMembers.enum(4),
          kwFnMethod: objWithKeywordMembers.function(5),
          kwAsProp: objWithKeywordMembers.as,
          childClassMethod: child.class(3),
          anonVal: anon.getVal(),
          mlArrowOut: mlArrow(p.x)(5),
          mlArrowCmtOut: mlArrowCmt(p.x)(5),
          mlArrowUnionOut: mlArrowUnion(p.x)(5),
          kKeyof,
          kTypeof,
          kReadonlyLen: kReadonly.length,
          kInfer,
          symDesc,
          predTrue: pred(123),
        };
      };
    `;

    const compiledFallback = transpileSkillCode(code, { forceFallback: true });
    const compiledNative = transpileSkillCode(code, { forceFallback: false });

    const params = { x: 3, k: 'a', flag: false, v: 'ok' };
    const rFallback = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNative = await runQuickJSWorker({
      handlerCode: compiledNative,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expected = {
      strKey: 5,
      dblKey: 7,
      strGen: 'sg',
      asyncStr: 12,
      normalProp: 'ok',
      fnProp: 13,
      m2Out: 6,
      cmOut: 15,
      fnCmtOut: 25,
      arrowCmtOut: 35,
      dotClass: 'abc',
      dotType: 't',
      dotIface: 'i',
      dotEnum: 7,
      dotFnCond: 3,
      dotAs: 11,
      afterDotClassNum: 42,
      declareVal: 9,
      objClassProp: 'v1:3',
      kwClassMethod: 10,
      kwTypeProp: 'a',
      kwIfaceMethod: 5,
      kwEnumMethod: 7,
      kwFnMethod: 9,
      kwAsProp: 15,
      childClassMethod: 10,
      anonVal: 'anon',
      mlArrowOut: '8',
      mlArrowCmtOut: 'c:8',
      mlArrowUnionOut: 8,
      kKeyof: 'a',
      kTypeof: 'a',
      kReadonlyLen: 2,
      kInfer: 'ok',
      symDesc: 'u',
      predTrue: true,
    };

    expect(rNative.success).toBe(true);
    expect(rNative.output).toEqual(expected);
    expect(rFallback.success).toBe(true);
    expect(rFallback.output).toEqual(expected);
  });

  it('29. stripTypeScriptFallback & lowerEsmExportsToCjs match native TS stripping on as/satisfies identifiers, digit-containing generics, computed/string/numeric class members, and single-line } export', async () => {
    const code = `
      type Box1<T> = { val: T };
      type T1<A> = A;
      type V2<A, B> = { a: A; b: B };
      type Bar4 = { n: number };
      type Foo3<T> = { item: T };
      type Array2<T> = T[];

      const sym = 'dyn';
      const asyncSym = 'adyn';
      const k = 'key';
      const k2 = 'rkey';
      const staticKey = 'skey';

      abstract class AbsBase {
        abstract [sym](x: number): number;
        abstract 'abs-field': number;
        declare 'decl-field'?: string;
        baseVal(): number {
          return 4;
        }
      }

      class Cls extends AbsBase {
        'abs-field': number = 13;
        'uninit-str'?: number;
        private 'str-field': number = 7;
        readonly [k2]: string = 'rk';
        [k]: number = 5;
        static [staticKey]: number = 11;
        fnField = (x: number): number => x * 2;
        private typedFnField: (x: number) => number = (x: number): number => x * 3;

        'str-m'(x: number): number {
          return x + 1;
        }
        "dbl-m"(x: number): number {
          return x + 2;
        }
        'str-gen'<T>(v: T): T {
          return v;
        }
        [sym](x: number): number {
          return x + 3;
        }
        async [asyncSym](x: number): Promise<number> {
          return x + 4;
        }
        0(x: number): number {
          return x + 5;
        }
        static 'static-str'(x: number): number {
          return x + 6;
        }
        getTypedFn(x: number): number {
          return this.typedFnField(x);
        }
        getStrField(): number {
          return this['str-field'];
        }
      }

      function useAsAndSatisfiesIds(): { sum: number; castSum: number; compound: number } {
        let as = 10;
        as = 20;
        let satisfies = 3;
        const fn = (as: number, satisfies: number): number => as + satisfies;
        const sum = as + satisfies + fn(1, 2);
        const castSum = (as as number) + (satisfies as number) + (as satisfies number);
        as += 5;
        satisfies = satisfies + 1;
        return { sum, castSum, compound: as + satisfies };
      }

      function singleLineBeforeExport(x: number): number { return x + 2; } export const run = async (p: { v: unknown; x: number }) => {
        const ids = useAsAndSatisfiesIds();
        const b = { val: p.v } as Box1<number>;
        const v2 = ({ a: 1, b: 'hi' } as V2<T1<number>, string>);
        const arr2 = ([{ item: { n: 9 } }] as Array2<Foo3<Bar4>>);
        const cmpLt = (p.x as number) < 10;
        const cmpGt = (p.x as number) > 10;

        const c = new Cls();
        return {
          idSum: ids.sum,
          idCastSum: ids.castSum,
          idCompound: ids.compound,
          boxVal: b.val,
          v2A: v2.a,
          v2B: v2.b,
          arr2N: arr2[0].item.n,
          cmpLt,
          cmpGt,
          strM: c['str-m'](10),
          dblM: c['dbl-m'](10),
          strGen: c['str-gen']<string>('ok'),
          symM: c[sym](20),
          asyncSymM: await c[asyncSym](30),
          numM: c[0](40),
          staticStrM: Cls['static-str'](50),
          fnField: c.fnField(3),
          typedFnField: c.getTypedFn(3),
          dynKey: c[k],
          roKey: c[k2],
          staticDyn: Cls[staticKey],
          strField: c.getStrField(),
          absField: c['abs-field'],
          uninitHasProp: Object.prototype.hasOwnProperty.call(c, 'uninit-str'),
          baseVal: c.baseVal(),
          singleLineOut: singleLineBeforeExport(p.x),
        };
      };
    `;

    const compiledFallback = transpileSkillCode(code, { forceFallback: true });
    const compiledNative = transpileSkillCode(code, { forceFallback: false });

    const params = { v: 7, x: 3 };
    const rFallback = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNative = await runQuickJSWorker({
      handlerCode: compiledNative,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expected = {
      idSum: 26,
      idCastSum: 43,
      idCompound: 29,
      boxVal: 7,
      v2A: 1,
      v2B: 'hi',
      arr2N: 9,
      cmpLt: true,
      cmpGt: false,
      strM: 11,
      dblM: 12,
      strGen: 'ok',
      symM: 23,
      asyncSymM: 34,
      numM: 45,
      staticStrM: 56,
      fnField: 6,
      typedFnField: 9,
      dynKey: 5,
      roKey: 'rk',
      staticDyn: 11,
      strField: 7,
      absField: 13,
      uninitHasProp: true,
      baseVal: 4,
      singleLineOut: 5,
    };

    expect(rNative.success).toBe(true);
    expect(rNative.output).toEqual(expected);
    expect(rFallback.success).toBe(true);
    expect(rFallback.output).toEqual(expected);
  });

  it('30. stripTypeScriptFallback & lowerEsmExportsToCjs match native TS stripping on class multiline field initializers, anonymous generic classes, inline comments before export, template interpolations, and function() {} as Type', async () => {
    const code = `
      interface IBox<T> {
        getVal(): T;
      }

      abstract class AbsGen<T> {
        abstract getVal(): T;
      }

      const id = <T>(v: T): T => v;
      const tagFn = (strings: TemplateStringsArray, ...vals: number[]): string =>
        strings[0] + String(vals[0] * 2);

      function helperBeforeCommentExport(x: number): number {
        return x + 2;
      } /* cmt */ /* c2 */ export const run = async (p: { cond: boolean; v: unknown }) => {
        const foo: number = 10;
        const bar: number = 20;

        class Cls {
          x: string = p.cond ?
            'yes' : 'no';
          xAsi: string = !p.cond ?
            'yesAsi' : 'noAsi'
          nextTypedAfterAsi: number = 99;
          arr = [
            p.cond ?
              foo : bar
          ];
          v = id<number>(
            p.cond ?
              foo : bar
          );
          sum: number = 10 +
            20 +
            5;
          upper: string = 'abc'
            .toUpperCase();
          arrowFn: (b: boolean) => string = (b: boolean): string =>
            b ?
              't' : 'f';
          nestedCls = class<T> {
            val: T;
            constructor(v: T) {
              this.val = v;
            }
          };
          nextMethod(a: number): number {
            return a + this.nextTypedAfterAsi;
          }
        }

        const c = new Cls();
        const nestedInst = new c.nestedCls<string>('nestedOk');

        const C = class<T> {
          x: T;
          constructor(v: T) {
            this.x = v;
          }
        };

        const D = class<T extends { n: number }> extends AbsGen<T> implements IBox<T> {
          item: T;
          constructor(v: T) {
            super();
            this.item = v;
          }
          getVal(): T {
            return this.item;
          }
        };

        const fnExprCast = function() {
          return 1;
        } as () => number;
        const fnExprNamedCast = function named(x: number): number {
          return x + 3;
        } as (x: number) => number;
        const asyncFnExprCast = async function(x: number): Promise<number> {
          return x + 5;
        } as (x: number) => Promise<number>;

        function fnDeclBeforeAs(): number {
          return 7;
        }
        let as = 10;
        as = as + fnDeclBeforeAs();

        const tplBasic = \`val=\${p.v as number}\`;
        const tplNested = \`nested=\${\`inner=\${((x: number): number => x + 1)(5)}\`}\`;
        const tplObj = \`obj=\${({ a: 1 } as { a: number }).a}\`;
        const tplUnparenObj = \`has=\${Boolean({ b: 22 } as { b: number })}\`;
        const tplTagged = tagFn\`t=\${p.v as number}\`;

        return {
          clsX: c.x,
          clsXAsi: c.xAsi,
          clsNextTyped: c.nextTypedAfterAsi,
          clsArr0: c.arr[0],
          clsCallV: c.v,
          clsSum: c.sum,
          clsUpper: c.upper,
          clsArrowT: c.arrowFn(true),
          clsArrowF: c.arrowFn(false),
          clsNestedVal: nestedInst.val,
          clsNextMethod: c.nextMethod(1),
          anonClassVal: new C<number>(42).x,
          anonExtImplVal: new D<{ n: number }>({ n: 88 }).getVal().n,
          commentExportOut: helperBeforeCommentExport(5),
          fnExprOut: fnExprCast(),
          fnExprNamedOut: fnExprNamedCast(4),
          asyncFnExprOut: await asyncFnExprCast(6),
          declAsOut: as,
          tplBasic,
          tplNested,
          tplObj,
          tplUnparenObj,
          tplTagged,
        };
      };
    `;

    const compiledFallback = transpileSkillCode(code, { forceFallback: true });
    const compiledNative = transpileSkillCode(code, { forceFallback: false });

    const paramsTrue = { cond: true, v: 7 };
    const rFallbackTrue = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: paramsTrue,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNativeTrue = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: paramsTrue,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expectedTrue = {
      clsX: 'yes',
      clsXAsi: 'noAsi',
      clsNextTyped: 99,
      clsArr0: 10,
      clsCallV: 10,
      clsSum: 35,
      clsUpper: 'ABC',
      clsArrowT: 't',
      clsArrowF: 'f',
      clsNestedVal: 'nestedOk',
      clsNextMethod: 100,
      anonClassVal: 42,
      anonExtImplVal: 88,
      commentExportOut: 7,
      fnExprOut: 1,
      fnExprNamedOut: 7,
      asyncFnExprOut: 11,
      declAsOut: 17,
      tplBasic: 'val=7',
      tplNested: 'nested=inner=6',
      tplObj: 'obj=1',
      tplUnparenObj: 'has=true',
      tplTagged: 't=14',
    };

    expect(rNativeTrue.success).toBe(true);
    expect(rNativeTrue.output).toEqual(expectedTrue);
    expect(rFallbackTrue.success).toBe(true);
    expect(rFallbackTrue.output).toEqual(expectedTrue);

    const paramsFalse = { cond: false, v: 9 };
    const rFallbackFalse = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: paramsFalse,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNativeFalse = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: paramsFalse,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expectedFalse = {
      ...expectedTrue,
      clsX: 'no',
      clsXAsi: 'yesAsi',
      clsArr0: 20,
      clsCallV: 20,
      tplBasic: 'val=9',
      tplTagged: 't=18',
    };

    expect(rNativeFalse.success).toBe(true);
    expect(rNativeFalse.output).toEqual(expectedFalse);
    expect(rFallbackFalse.success).toBe(true);
    expect(rFallbackFalse.output).toEqual(expectedFalse);
  });

  it('31. stripTypeScriptFallback & lowerEsmExportsToCjs handle parenthesized/bracketed class expressions, no-space generic/comment class field = ternaries, as <T>(...) => ..., class expr as Type, export default class extends, generic tagged templates, generator*name, and /* /* nested */ before export', async () => {
    const code = `
      type Box<T> = { val: T };
      interface NestedCmtIface { a: number; } /* /* nested-like */ export const afterIfaceCmt = (): number => 11;
      const sWithCmt = '/*'; /* /* nested-like */ export const afterStrCmt = (): number => 22;

      function* topNamedGen(n: number): Generator<number> {
        yield n * 3;
      }

      export function*expNamedGen(n: number): Generator<number> {
        yield n + 2;
      }

      function helperC(): number {
        return 3;
      } /* /* nested-like */ export const run = async (p: { cond: boolean; v: unknown }) => {
        // 1. Class expressions inside (...), [...], call args, and template interpolations
        const ParenCls = (class {
          x: number = 10;
          add(y: number): number {
            return this.x + y;
          }
        });
        const iifeClassVal = new (class<T> {
          x: T;
          constructor(v: T) {
            this.x = v;
          }
        })<number>(99).x;
        const arrCls = [class<T> {
          v: T;
          constructor(v: T) {
            this.v = v;
          }
        }];
        const unwrapCls = <T>(C: new (v: T) => { val: T }, v: T): T => new C(v).val;
        const argClassVal = unwrapCls<string>(
          class<T> {
            val: T;
            constructor(v: T) {
              this.val = v;
            }
          },
          'argOk'
        );
        const tplClassAndFn = \`r=\${(function(x: number): number {
          return x * 2;
        } as (x: number) => number)(p.v as number)}:\${new (class<T> {
          val: T;
          constructor(t: T) {
            this.val = t;
          }
        })<string>('ok').val}\`;

        // 2. Class field initializers with = immediately following stripped generic or inline comment
        class FieldInitEdge {
          x: Box<string>= p.cond ?
            'yes' : 'no';
          y: string/*cmt*/= p.cond ?
            'cyes' : 'cno';
          z!: Box<number>= p.cond ?
            10 : 20;
          afterZ: number = 5;
          u/*cmt*/= p.cond ?
            100 : 200;
          afterU: number = 7;
          // 4. Class expression inside class field with as Type
          C = class<T> {
            v: T;
            constructor(v: T) {
              this.v = v;
            }
          } as { new <T>(v: T): { v: T } };
        }
        const fe = new FieldInitEdge();
        const standaloneClsAs = class<T> {
          v: T;
          constructor(v: T) {
            this.v = v;
          }
        } as { new <T>(v: T): { v: T } };

        // Negative guard for class declaration followed by as(1) call
        let declClassAsCall = 0;
        {
          const as = (n: number): number => {
            declClassAsCall = n + 100;
            return declClassAsCall;
          };
          class StmtClassDecl {
            n: number = 1;
          } as(new StmtClassDecl().n + 1);
        }

        // 3. Generic function type assertions (as <T>(...) => ... & satisfies <T>(...) => ...) + negative guard (as < 5)
        const idAs = ((x: any) => x) as <T>(v: T) => T;
        const fnExprGenAs = function<T>(x: T): T {
          return x;
        } as <U>(y: U) => U;
        const fnSatGen = ((x: any) => x) satisfies <T>(v: T) => T;
        const fnMultilineGenAs = ((x: any) => x) as <
          T extends { k: number }
        >(
          v: T
        ) => T;

        let asNum = 3;
        const negAsLt = asNum < 5;
        let as = 3;
        const negIdAsLt = as < 5;
        const negIdAsAnd = as < 10 && 5 > 1;
        const negIdAsCall = (as < 4) ? 'lt' : 'ge';

        // 6. Generic tagged template literals
        const tag = <T>(s: TemplateStringsArray, ...vals: T[]): string =>
          s[0] + ':' + String(vals[0]);
        const tagObj = {
          tag<T>(s: TemplateStringsArray, ...vals: T[]): string {
            return s[0] + '|' + String(vals[0]);
          },
        };
        const taggedGeneric = tag<number>\`tagg=\${p.v as number}\`;
        const taggedObjGeneric = tagObj.tag<string>\`s=\${'abc' as string}\`;

        // 7. Generator functions without whitespace after *
        const genExprNoSpace = function*namedGen(n: number): Generator<number> {
          yield n + 1;
          yield n + 2;
        } as (n: number) => Generator<number>;
        const asyncGenExprNoSpace = async function*namedAsyncGen<T>(v: T): AsyncGenerator<T> {
          yield v;
        };
        const g1 = genExprNoSpace(6);
        const g2 = await asyncGenExprNoSpace<string>('ag').next();

        return {
          parenCls: new ParenCls().add(5),
          iifeClassVal,
          arrClsVal: new arrCls[0]<number>(3).v,
          argClassVal,
          tplClassAndFn,
          feX: fe.x,
          feY: fe.y,
          feZ: fe.z + fe.afterZ,
          feU: fe.u + fe.afterU,
          feClsAs: new fe.C<number>(8).v,
          standaloneClsAs: new standaloneClsAs<string>('clsAs').v,
          declClassAsCall,
          idAsVal: idAs<number>(42),
          fnExprGenAsVal: fnExprGenAs<string>('hi'),
          fnSatGenVal: fnSatGen<number>(13),
          fnMultilineGenAsVal: fnMultilineGenAs<{ k: number }>({ k: 8 }).k,
          negAsLt,
          negIdAsLt,
          negIdAsAnd,
          negIdAsCall,
          taggedGeneric,
          taggedObjGeneric,
          genExprV1: g1.next().value,
          genExprV2: g1.next().value,
          asyncGenVal: g2.value,
          topNamedGenVal: topNamedGen(4).next().value,
          expNamedGenVal: expNamedGen(5).next().value,
          commentExportOut: helperC() + afterIfaceCmt() + afterStrCmt() + sWithCmt.length,
        };
      };
    `;

    const compiledFallback = transpileSkillCode(code, { forceFallback: true });
    const compiledNative = transpileSkillCode(code, { forceFallback: false });

    const paramsTrue = { cond: true, v: 5 };
    const rFallbackTrue = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: paramsTrue,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNativeTrue = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: paramsTrue,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expectedTrue = {
      parenCls: 15,
      iifeClassVal: 99,
      arrClsVal: 3,
      argClassVal: 'argOk',
      tplClassAndFn: 'r=10:ok',
      feX: 'yes',
      feY: 'cyes',
      feZ: 15,
      feU: 107,
      feClsAs: 8,
      standaloneClsAs: 'clsAs',
      declClassAsCall: 102,
      idAsVal: 42,
      fnExprGenAsVal: 'hi',
      fnSatGenVal: 13,
      fnMultilineGenAsVal: 8,
      negAsLt: true,
      negIdAsLt: true,
      negIdAsAnd: true,
      negIdAsCall: 'lt',
      taggedGeneric: 'tagg=:5',
      taggedObjGeneric: 's=|abc',
      genExprV1: 7,
      genExprV2: 8,
      asyncGenVal: 'ag',
      topNamedGenVal: 12,
      expNamedGenVal: 7,
      commentExportOut: 38,
    };

    expect(rNativeTrue.success).toBe(true);
    expect(rNativeTrue.output).toEqual(expectedTrue);
    expect(rFallbackTrue.success).toBe(true);
    expect(rFallbackTrue.output).toEqual(expectedTrue);

    const paramsFalse = { cond: false, v: 6 };
    const rFallbackFalse = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: paramsFalse,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNativeFalse = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: paramsFalse,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expectedFalse = {
      ...expectedTrue,
      tplClassAndFn: 'r=12:ok',
      feX: 'no',
      feY: 'cno',
      feZ: 25,
      feU: 207,
      taggedGeneric: 'tagg=:6',
    };

    expect(rNativeFalse.success).toBe(true);
    expect(rNativeFalse.output).toEqual(expectedFalse);
    expect(rFallbackFalse.success).toBe(true);
    expect(rFallbackFalse.output).toEqual(expectedFalse);

    // 5. Verify `export default class<T> extends Base`, `export default class extends Base`,
    // `export default abstract class<T> extends Base`, and `export default function*genDef`
    // in both native and fallback transpilation + QuickJS execution
    const defaultExportCases: Array<{
      label: string;
      src: string;
      runnerSuffix: string;
      expected: unknown;
    }> = [
      {
        label: 'export default class<T> extends Base',
        src: `
          class Base { v(): number { return 11; } }
          export default class<T> extends Base {
            x: T;
            constructor(x: T) { super(); this.x = x; }
          }
        `,
        runnerSuffix: `\nconst DefCls = exports.default; delete exports.default; exports.run = (p) => { const inst = new DefCls(p.x); return { v: inst.v(), x: inst.x }; };`,
        expected: { v: 11, x: 42 },
      },
      {
        label: 'export default class extends Base',
        src: `
          class Base { v(): number { return 21; } }
          export default class extends Base {
            y: number = 9;
          }
        `,
        runnerSuffix: `\nconst DefCls = exports.default; delete exports.default; exports.run = () => { const inst = new DefCls(); return inst.v() + inst.y; };`,
        expected: 30,
      },
      {
        label: 'export default abstract class<T> extends Base',
        src: `
          interface IVal<T> { get(): T; }
          class Base { v(): number { return 5; } }
          export default abstract class<T> extends Base implements IVal<T> {
            val: T;
            constructor(v: T) { super(); this.val = v; }
            get(): T { return this.val; }
          }
        `,
        runnerSuffix: `\nconst DefCls = exports.default; delete exports.default; exports.run = () => { const inst = new DefCls(7); return inst.v() + inst.get(); };`,
        expected: 12,
      },
      {
        label: 'export default function*genDef',
        src: `
          export default function*genDef(n: number): Generator<number> {
            yield n + 10;
          }
        `,
        runnerSuffix: `\nconst defGen = exports.default; delete exports.default; exports.run = () => defGen(5).next().value;`,
        expected: 15,
      },
    ];

    for (const testCase of defaultExportCases) {
      const cFallback = transpileSkillCode(testCase.src, { forceFallback: true });
      const cNative = transpileSkillCode(testCase.src, { forceFallback: false });
      expect(cFallback, `${testCase.label} fallback must not emit exports.default = extends`).not.toContain('exports.default = extends');
      expect(cNative, `${testCase.label} native must not emit exports.default = extends`).not.toContain('exports.default = extends');

      const resFallback = await runQuickJSWorker({
        handlerCode: cFallback + testCase.runnerSuffix,
        params: { x: 42 },
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });
      const resNative = await runQuickJSWorker({
        handlerCode: cNative + testCase.runnerSuffix,
        params: { x: 42 },
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });

      expect(resNative.success, `${testCase.label} native execution`).toBe(true);
      expect(resNative.output, `${testCase.label} native output`).toEqual(testCase.expected);
      expect(resFallback.success, `${testCase.label} fallback execution`).toBe(true);
      expect(resFallback.output, `${testCase.label} fallback output`).toEqual(testCase.expected);
    }
  });

  it('32. stripTypeScriptFallback strips TS in class extends heritage expressions, supports async*method without whitespace, and handles /* /* nested */ comments in control parens, destructured arrow params, and dot-member accesses', async () => {
    const code = `
      interface IFoo<T> {
        get(): T;
      }

      export const run = async (p: { cond: boolean; flag: boolean; v: number; b?: { n: number } }) => {
        // 1. Class extends heritage expression variants with nested TS constructs
        const makeBase = <T>(val: T | ((n: number) => number)) =>
          class {
            baseVal: T | ((n: number) => number) = val;
          };
        const make = <T>(arg: T | { base: T }) =>
          class {
            val: T = (typeof arg === 'object' && arg !== null && 'base' in arg ? (arg as { base: T }).base : arg) as T;
          };
        class B1 {
          tag: string = 'B1';
        }
        class B2 {
          tag: string = 'B2';
        }
        const choose = (b: { n: number }) =>
          class {
            n: number = b.n;
          };

        class SubArrow extends makeBase((n: number): number => n + 5) {
          extra: number = 2;
        }
        const subArrowOut = (new SubArrow().baseVal as (n: number) => number)(10) + new SubArrow().extra;

        class SubParenCls extends (class {
          x: number = 3;
        }) {
          y: number = 4;
        }
        const subParenInst = new SubParenCls();

        const SubNestedGenericCls = class<T> extends (class<U> {
          u: U;
          constructor(u: U) {
            this.u = u;
          }
        })<number> {
          t: T;
          constructor(u: number, t: T) {
            super(u);
            this.t = t;
          }
        };
        const subNestedInst = new SubNestedGenericCls<string>(10, 'hi');

        const f2Inst = new (class<T> extends makeBase<T>((p.flag ? 't' : 'f') as T) implements IFoo<T> {
          own: T;
          constructor(v: T) {
            super();
            this.own = v;
          }
          get(): T {
            return this.own;
          }
        })<string>('ok');

        class SubObjArg extends make({ base: p.v as number }) {
          k: number = 1;
        }
        const subObjInst = new SubObjArg();

        class SubGenCall extends make<number>(p.v as number) {
          k: number = 2;
        }
        const subGenInst = new SubGenCall();

        class SubTernary extends (p.cond ? (B1 as typeof B1) : B2) {
          k: number = 3;
        }
        const subTernaryInst = new SubTernary();

        class SubNonNull extends choose(p.b!) {
          y: number = 3;
        }
        const subNonNullInst = new SubNonNull();

        // 2. async*method without whitespace or with inline comment in class & object literal + normal async property/field guards
        class AsyncStarCls {
          async: number = 4;
          get: number = 1;
          set: number = 2;
          async*gen<T>(v: T): AsyncGenerator<T> {
            yield v;
          }
          async/*cmt*/*genCmt<T>(v: T): AsyncGenerator<T> {
            yield v;
          }
          static async*sgen<T>(v: T): AsyncGenerator<T> {
            yield v;
          }
        }
        const asyncStarObj = {
          async: 7,
          get: 1,
          set: 2,
          asyncPropFn: (x: number): number => x + 1,
          async*gen2<T>(v: T): AsyncGenerator<T> {
            yield v;
          },
          async/*cmt*/*genCmt2<T>(v: T): AsyncGenerator<T> {
            yield v;
          },
        };
        const clsAsyncStarInst = new AsyncStarCls();
        const clsGenVal = (await clsAsyncStarInst.gen<number>(11).next()).value;
        const clsGenCmtVal = (await clsAsyncStarInst.genCmt<number>(12).next()).value;
        const clsStaticGenVal = (await AsyncStarCls.sgen<number>(13).next()).value;
        const objGenVal = (await asyncStarObj.gen2<number>(22).next()).value;
        const objGenCmtVal = (await asyncStarObj.genCmt2<number>(23).next()).value;

        // 3. /* /* nested */ in control parens, destructured arrow params, and dot-member accesses
        let ifOut = 'unchanged';
        if /* /* nested */ (p.cond) !p.flag && (ifOut = 'INVERTED');

        let side = 0;
        if /* /* nested */ (p.flag) !p.flag ? (side = 999) : (side = 7);
        let side2 = 0;
        if /* /* nested */ (!p.flag) !p.flag ? (side2 = 999) : (side2 = 7);

        let elseSide = 0;
        if (false) {
          elseSide = -1;
        } else if /* /* nested */ (p.cond) !p.flag ? (elseSide = 1) : (elseSide = 2);

        let stop = false;
        let forCount = 0;
        for /* /* nested */ (let i = 0; i < 3; i++) !stop ? (forCount++, stop = true) : forCount;

        let whileVal = 0;
        let w = 0;
        while /* /* nested */ (w < 1) !p.flag ? ((w = 1), (whileVal = 10)) : ((w = 1), (whileVal = 20));

        async function* asyncItems(): AsyncGenerator<boolean> {
          yield true;
          yield false;
        }
        let asyncTrue = 0;
        let asyncFalse = 0;
        for /* /* nested */ await /* /* nested */ (const item of asyncItems()) !item ? (asyncFalse++) : (asyncTrue++);

        const arrowDestruct1 = ({ a /* /* nested */ : val }: { a: number }): number => val * 2;
        const arrowDestruct2 = ({ a /* /* nested */ : val = 10 /* /* nested */ }: { a?: number }): number => val + 5;

        const memberObj = {
          as: 41,
          class: 'clsProp',
          function: (n: number): number => n + 2,
          if: (b: boolean): number => (b ? 100 : 200),
        };
        const dotAs = (memberObj /* /* nested */ .as as number) + 1;
        const dotClass = memberObj /* /* nested */ . /* /* nested */ class;
        const dotFn = memberObj /* /* nested */ . /* /* nested */ function(8);
        const dotIf = memberObj /* /* nested */ .if /* /* nested */ (p.cond);

        return {
          subArrowOut,
          subParen: subParenInst.x + subParenInst.y,
          subNested: [subNestedInst.u, subNestedInst.t],
          f2: [f2Inst.baseVal, f2Inst.get()],
          subObj: subObjInst.val + subObjInst.k,
          subGen: subGenInst.val + subGenInst.k,
          subTernary: subTernaryInst.tag + ':' + subTernaryInst.k,
          subNonNull: subNonNullInst.n + subNonNullInst.y,
          asyncField: clsAsyncStarInst.async + clsAsyncStarInst.get + clsAsyncStarInst.set,
          asyncProp: asyncStarObj.async + asyncStarObj.get + asyncStarObj.set + asyncStarObj.asyncPropFn(3),
          asyncStarSum: (clsGenVal ?? 0) + (clsGenCmtVal ?? 0) + (clsStaticGenVal ?? 0) + (objGenVal ?? 0) + (objGenCmtVal ?? 0),
          ifOut,
          side,
          side2,
          elseSide,
          forCount,
          whileVal,
          asyncLoop: [asyncTrue, asyncFalse],
          arrowDestruct: arrowDestruct1({ a: 5 }) + arrowDestruct2({}),
          dotMembers: [dotAs, dotClass, dotFn, dotIf],
        };
      };
    `;

    const compiledFallback = transpileSkillCode(code, { forceFallback: true });
    const compiledNative = transpileSkillCode(code, { forceFallback: false });

    const paramsTrue = { cond: true, flag: true, v: 14, b: { n: 7 } };
    const rFallbackTrue = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: paramsTrue,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNativeTrue = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: paramsTrue,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expectedTrue = {
      subArrowOut: 17,
      subParen: 7,
      subNested: [10, 'hi'],
      f2: ['t', 'ok'],
      subObj: 15,
      subGen: 16,
      subTernary: 'B1:3',
      subNonNull: 10,
      asyncField: 7,
      asyncProp: 14,
      asyncStarSum: 81,
      ifOut: 'unchanged',
      side: 7,
      side2: 0,
      elseSide: 2,
      forCount: 1,
      whileVal: 20,
      asyncLoop: [1, 1],
      arrowDestruct: 25,
      dotMembers: [42, 'clsProp', 10, 100],
    };

    expect(rNativeTrue.success).toBe(true);
    expect(rNativeTrue.output).toEqual(expectedTrue);
    expect(rFallbackTrue.success).toBe(true);
    expect(rFallbackTrue.output).toEqual(expectedTrue);

    const paramsFalse = { cond: false, flag: false, v: 20, b: { n: 9 } };
    const rFallbackFalse = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: paramsFalse,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNativeFalse = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: paramsFalse,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expectedFalse = {
      ...expectedTrue,
      f2: ['f', 'ok'],
      subObj: 21,
      subGen: 22,
      subTernary: 'B2:3',
      subNonNull: 12,
      side: 0,
      side2: 999,
      elseSide: 0,
      whileVal: 10,
      dotMembers: [42, 'clsProp', 10, 200],
    };

    expect(rNativeFalse.success).toBe(true);
    expect(rNativeFalse.output).toEqual(expectedFalse);
    expect(rFallbackFalse.success).toBe(true);
    expect(rFallbackFalse.output).toEqual(expectedFalse);
  });

  // ============================================================================
  // 21. M3 enum comma/comment transpilation (native & fallback) + core_server headers/malformed URI
  // ============================================================================
  it('21. Transpiles TS enums with string commas, comments, and parens identically in native/fallback AND enforces CoreServer malformed URI 400 + SSE/404 nosniff/Vary', async () => {
    const enumCode = `
      enum CommaMsg {
        First = "a,b=c",
        Second = 'x, y, z',
        Third = \`t,\${1 + 2}\`,
      }
      enum BitFlags {
        // leading, comment = 999
        Alpha = /* inline, comment = 55 */ 10,
        Beta, // trailing, comment
        Gamma = (1 + 2),
      }
      module.exports = async function () {
        return {
          str: [CommaMsg.First, CommaMsg.Second, CommaMsg.Third],
          flags: [BitFlags.Alpha, BitFlags.Beta, BitFlags[11], BitFlags.Gamma],
        };
      };
    `;
    const compiledFallback = transpileSkillCode(enumCode, { forceFallback: true });
    const compiledNative = transpileSkillCode(enumCode, { forceFallback: false });
    const rFallback = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: {},
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rNative = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: {},
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const expectedEnum = {
      str: ['a,b=c', 'x, y, z', 't,3'],
      flags: [10, 11, 'Beta', 3],
    };
    expect(rNative.success).toBe(true);
    expect(rNative.output).toEqual(expectedEnum);
    expect(rFallback.success).toBe(true);
    expect(rFallback.output).toEqual(expectedEnum);

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    try {
      // Malformed percent-encoding in static path -> 400 JSON (not 500), with Vary: Origin
      const badUriRes = await fetch(`http://127.0.0.1:${port}/%ZZ`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      expect(badUriRes.status).toBe(400);
      expect(badUriRes.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${port}`);
      expect(badUriRes.headers.get('vary')).toContain('Origin');
      const badUriJson: any = await badUriRes.json();
      expect(badUriJson.error).toContain('Malformed URI');

      // SSE /api/events includes X-Content-Type-Options: nosniff + Vary: Origin when Origin is sent
      const sseAbort = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${port}/api/events`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(sseRes.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${port}`);
      expect(sseRes.headers.get('vary')).toContain('Origin');
      sseAbort.abort();

      // Missing static asset with extension -> 404 with X-Content-Type-Options: nosniff (when ui/dist exists)
      const missingRes = await fetch(`http://127.0.0.1:${port}/nonexistent-asset-12345.js`);
      expect(missingRes.status).toBe(404);
      if (missingRes.headers.get('content-type')?.includes('text/plain')) {
        expect(missingRes.headers.get('x-content-type-options')).toBe('nosniff');
      }
    } finally {
      await server.stop();
    }
  });

  // ============================================================================
  // 33-35. M3 Iteration 2 regressions: SEA 404 nosniff, QuickJS regex lexing, fallback enums
  // ============================================================================
  it('33. SEA missing static asset returns 404 with X-Content-Type-Options: nosniff + CORS, and SPA route falls back to index.html', async () => {
    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    vi.spyOn(server as any, 'resolveUiDistDir').mockReturnValue(null);
    vi.spyOn(server as any, 'getSeaModule').mockReturnValue({
      isSea: () => true,
      getAsset: (key: string) => {
        if (key === 'ui/dist/index.html') {
          return Buffer.from('<!doctype html><html><body>SEA OK</body></html>');
        }
        throw new Error(`Asset not found: ${key}`);
      },
    });
    const port = await server.start();
    try {
      const missingAsset = await fetch(`http://127.0.0.1:${port}/definitely-missing-asset-xyz.js`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      expect(missingAsset.status).toBe(404);
      expect(missingAsset.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(missingAsset.headers.get('x-content-type-options')).toBe('nosniff');
      expect(missingAsset.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${port}`);
      expect(missingAsset.headers.get('vary')).toContain('Origin');
      expect(await missingAsset.text()).toBe('Asset Not Found');

      const spaRoute = await fetch(`http://127.0.0.1:${port}/settings/nonexistent`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      expect(spaRoute.status).toBe(200);
      expect(spaRoute.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(spaRoute.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await spaRoute.text()).toContain('SEA OK');
    } finally {
      await server.stop();
    }
  });

  it('34. QuickJS transpiler handles regex literals with odd quotes/escapes/char-classes AND division in BOTH forceFallback false/true', async () => {
    const regexCode = `
      const r = /'hello/;
      export enum E { A = 1, B = 2 }

      export function run(input: { s: string; cond: boolean }): Record<string, any> {
        const retRegex = (() => {
          return /'a/;
        })();
        let ifMatched = false;
        if (input.cond) /'a/.test(input.s) && (ifMatched = true);

        const arrowCharClassRe = () => /['"/]/;
        const charClassRe = arrowCharClassRe();
        const escapedRe = /a\\/b\\\\c'/;

        const x = 10 / 2;
        const y = 20 / 4 / 2;
        const fnDiv = (() => 40)() / 2 / 5;
        const objDiv = { return: 20 }.return / 4;
        const incDiv = ((n: number) => n++ / 2)(8);

        return {
          rHasQuote: r.test("'hello"),
          enumVals: [E.A, E.B],
          retRegexSrc: retRegex.source,
          ifMatched,
          charClassMatches: [charClassRe.test("'"), charClassRe.test('/'), charClassRe.test('"'), charClassRe.test('z')],
          escapedMatches: [escapedRe.test("a/b\\\\c'"), escapedRe.test("a/bc'")],
          divs: [x, y, fnDiv, objDiv, incDiv],
        };
      }
    `;

    const compiledNative = transpileSkillCode(regexCode, { forceFallback: false });
    const compiledFallback = transpileSkillCode(regexCode, { forceFallback: true });

    const params = { s: "pre-'a-post", cond: true };
    const rNative = await runQuickJSWorker({
      handlerCode: compiledNative,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rFallback = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params,
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expected = {
      rHasQuote: true,
      enumVals: [1, 2],
      retRegexSrc: "'a",
      ifMatched: true,
      charClassMatches: [true, true, true, false],
      escapedMatches: [true, false],
      divs: [5, 2.5, 4, 5, 4],
    };

    expect(rNative.success).toBe(true);
    expect(rNative.output).toEqual(expected);
    expect(rFallback.success).toBe(true);
    expect(rFallback.output).toEqual(expected);
  });

  it('35. QuickJS transpiler supports escaped enum keys, constant arithmetic/bitwise nextNum, block-scoped enums, and prevents stale nextNum in BOTH forceFallback false/true', async () => {
    const enumEdgeCode = `
      export enum QuotedKeys {
        "a\\"b" = 1,
        'x\\'y',
        "k\\\\z" = 10,
      }

      export enum ComputedNum {
        Neg = -5,
        Next,
        Comp = 1 << 3,
        AfterComp = 1 + 2,
        NextAfterExpr,
        HexMask = (0x10 | 0x03) & 0xff,
        AfterHex,
      }

      export enum MixedReset {
        Str = "hello",
        Num = 20,
        AfterNum,
      }

      export function run(): Record<string, any> {
        enum LocalE {
          A = 1,
          B = 2,
        }
        let innerSum = 0;
        if (true) {
          enum InnerE {
            X = 10,
            Y,
          }
          innerSum = InnerE.X + InnerE.Y;
        }
        return {
          quoted: [
            QuotedKeys['a"b'],
            QuotedKeys[1],
            QuotedKeys["x'y"],
            QuotedKeys[2],
            QuotedKeys['k\\\\z'],
            QuotedKeys[10],
          ],
          computed: [
            ComputedNum.Neg,
            ComputedNum.Next,
            ComputedNum.Comp,
            ComputedNum.AfterComp,
            ComputedNum.NextAfterExpr,
            ComputedNum.HexMask,
            ComputedNum.AfterHex,
            ComputedNum[4],
          ],
          mixed: [MixedReset.Str, MixedReset.Num, MixedReset.AfterNum],
          blockScoped: [LocalE.A, LocalE.B, innerSum],
        };
      }
    `;

    const compiledNative = transpileSkillCode(enumEdgeCode, { forceFallback: false });
    const compiledFallback = transpileSkillCode(enumEdgeCode, { forceFallback: true });

    const rNative = await runQuickJSWorker({
      handlerCode: compiledNative,
      params: {},
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });
    const rFallback = await runQuickJSWorker({
      handlerCode: compiledFallback,
      params: {},
      worktreeRoot: tempDir,
      timeoutMs: 5000,
    });

    const expected = {
      quoted: [1, 'a"b', 2, "x'y", 10, 'k\\z'],
      computed: [-5, -4, 8, 3, 4, 19, 20, 'NextAfterExpr'],
      mixed: ['hello', 20, 21],
      blockScoped: [1, 2, 21],
    };

    expect(rNative.success).toBe(true);
    expect(rNative.output).toEqual(expected);
    expect(rFallback.success).toBe(true);
    expect(rFallback.output).toEqual(expected);

    // Uninitialized member directly after string initializer must NOT reuse stale nextNum
    expect(() =>
      transpileSkillCode('enum BadEnum { S = "abc", Uninit }', { forceFallback: true })
    ).toThrow(/must have initializer/i);
  });

  it('36. QuickJS transpiler forward token-state regex lexing handles parens/comments inside if(), contextual of, object-literal division, [//] char class, blocks, and template interpolations in BOTH forceFallback false/true', async () => {
    const adversarialCases = [
      {
        name: 'regex-with-paren-and-escaped-paren-in-if',
        code: `
          export function f(s: string): number {
            let hit = 0;
            if (/[)]/.test(s)) /'hello/.test("'") || (hit += 1);
            if (/\\)/.test(s)) /'world/.test("'world") && (hit += 10);
            return hit + 7;
          }
          export enum E { A = 1, B = 2 }
          export function run(): { v: number; enumVals: number[] } {
            return { v: f("a)b"), enumVals: [E.A, E.B] };
          }
        `,
        expected: { v: 18, enumVals: [1, 2] },
      },
      {
        name: 'line-comment-paren-inside-multiline-if',
        code: `
          export function f(s: string): number {
            let hit = 0;
            if (s.length > 0 // )
            ) /'hello/.test("'hello") && (hit = 1);
            return hit + 8;
          }
          export enum E { A = 1, B = 2 }
          export function run(): { v: number; enumVals: number[] } {
            return { v: f("abc"), enumVals: [E.A, E.B] };
          }
        `,
        expected: { v: 9, enumVals: [1, 2] },
      },
      {
        name: 'contextual-of-identifier-vs-for-of',
        code: `
          export function f(of: number): number {
            return of / 2 + 'a/b'.indexOf("'");
          }
          export function g(): boolean[] {
            const out: boolean[] = [];
            for (const x of ['a', "'"]) /'/.test(x) ? out.push(true) : out.push(false);
            for (const y of /'a/.exec("pre-'a") || []) /'a/.test(y) && out.push(true);
            return out;
          }
          export enum E { A = 1, B = 2 }
          export function run(): { fVal: number; gVal: boolean[]; enumVals: number[] } {
            return { fVal: f(10), gVal: g(), enumVals: [E.A, E.B] };
          }
        `,
        expected: { fVal: 4, gVal: [false, true, true], enumVals: [1, 2] },
      },
      {
        name: 'object-literal-division-vs-statement-block-regex',
        code: `
          let topBlockHit = false;
          type ObjAlias = { a: number }
          /'type/.test("'type") && (topBlockHit = true);
          export function f(): number {
            const objDiv = { a: 10 } / 2;
            const retObjDiv = { valueOf: () => 10 } / 2 + 'a/b'.indexOf("'");
            let blockMatched = false;
            if (true) { let z = 1; } /'hello/.test("'hello") && (blockMatched = true);
            function namedBlock() { const z = 1; return z; }
            /'world/.test("'world") && (blockMatched = blockMatched && topBlockHit);
            const tplVal = \`\${({ valueOf: () => 20 } as any) / 2}:\${/'re/.test("'re")}\`;
            const tplRawObj = \`\${{ valueOf: () => 12 } / 3}\`;
            const ternaryObj = (true ? { valueOf: () => 8 } / 2 : { valueOf: () => 4 } / 2);
            return (Number.isNaN(objDiv) ? 1 : 0) + retObjDiv + (blockMatched ? 10 : 0) + namedBlock() + (tplVal === '10:true' ? 100 : 0) + Number(tplRawObj) + ternaryObj;
          }
          export enum E { A = 1, B = 2 }
          export function run(): { v: number; enumVals: number[] } {
            return { v: f(), enumVals: [E.A, E.B] };
          }
        `,
        expected: { v: 124, enumVals: [1, 2] },
      },
      {
        name: 'auditor2-char-class-double-slash-and-division',
        code: `
          export function f(x: number): number {
            const r = /[//]/;
            return x / 2 + (r.test('/') ? 1 : 0);
          }
          export enum E { A = 1, B = 2 }
          export function run(): { v: number; enumVals: number[] } {
            return { v: f(14), enumVals: [E.A, E.B] };
          }
        `,
        expected: { v: 8, enumVals: [1, 2] },
      },
    ];

    for (const tc of adversarialCases) {
      const compiledNative = transpileSkillCode(tc.code, { forceFallback: false });
      const compiledFallback = transpileSkillCode(tc.code, { forceFallback: true });

      const rNative = await runQuickJSWorker({
        handlerCode: compiledNative,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });
      const rFallback = await runQuickJSWorker({
        handlerCode: compiledFallback,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });

      expect(rNative.success, `${tc.name} native failed: ${rNative.error}`).toBe(true);
      expect(rNative.output, `${tc.name} native output`).toEqual(tc.expected);
      expect(rFallback.success, `${tc.name} fallback failed: ${rFallback.error}`).toBe(true);
      expect(rFallback.output, `${tc.name} fallback output`).toEqual(tc.expected);
    }
  });

  // ============================================================================
  // 37-38. M3 Iteration 4 regressions: QuickJS BUG-1..BUG-4 + siblings,
  //        and CoreServer defaultRepoPath + @Boss unavailable worktree cleanup
  // ============================================================================
  it('37. QuickJS transpiler handles BUG-1..BUG-4, all 5 sibling cases, and C-style for guards in BOTH forceFallback false/true', async () => {
    const iter4Cases = [
      {
        name: 'bug1-for-of-member-paren-and-c-style-guards',
        code: `
          export enum E { A = 1, B = 2 }
          export async function runAsync(): Promise<{ hits: string[]; cGuards: number[]; enumVals: number[] }> {
            const obj: { x: string; of: string } = { x: '', of: '' };
            let x = '';
            const hits: string[] = [];

            for (obj.x of /'a/.exec("pre-'a") || []) /'a/.test(obj.x) && hits.push('member:' + obj.x);
            for await (obj.x of [/'b/.exec("pre-'b")?.[0] || '']) /'b/.test(obj.x) && hits.push('forAwaitMember:' + obj.x);
            for ((x) of /'c/.exec("pre-'c") || []) /'c/.test(x) && hits.push('paren:' + x);
            for (obj.of of /'d/.exec("pre-'d") || []) /'d/.test(obj.of) && hits.push('memberOf:' + obj.of);

            const numObj = { of: 10 };
            const of = 8;
            let s1 = 0;
            for (let i = 0; i < numObj.of / 2; i++) s1 += i + 'a/b'.indexOf("'");
            let s2 = 0;
            for (let i = 0; i < (of) / 2; i++) s2 += i + 'a/b'.indexOf("'");

            return { hits, cGuards: [s1, s2], enumVals: [E.A, E.B] };
          }
          export function run() {
            return runAsync();
          }
        `,
        expected: {
          hits: ["member:'a", "forAwaitMember:'b", "paren:'c", "memberOf:'d"],
          cGuards: [5, 2],
          enumVals: [1, 2],
        },
      },
      {
        name: 'bug2-as-satisfies-object-and-generic-types-with-division',
        code: `
          export enum E { A = 1, B = 2 }
          export function run(): { vals: number[]; enumVals: number[] } {
            const a: any = { valueOf: () => 20 };
            const v1 = (a as { valueOf: () => number } / 2) + 'a/b'.indexOf("'");
            const v2 = (a satisfies { valueOf: () => number } / 2) + 'a/b'.indexOf("'");
            const arr: any = [1, 2, 3];
            Object.defineProperty(arr, 'valueOf', { value: () => 14 });
            const v3 = (arr as Array<number> / 2) + 'a/b'.indexOf("'");
            const nestedArr: any = [[1]];
            Object.defineProperty(nestedArr, 'valueOf', { value: () => 16 });
            const v4 = (nestedArr as Array<Array<number>> / 2) + 'a/b'.indexOf("'");
            const rec: any = { k: { x: 1 } };
            Object.defineProperty(rec, 'valueOf', { value: () => 18 });
            const v5 = (rec as Record<string, { x: number }> / 2) + 'a/b'.indexOf("'");
            return { vals: [v1, v2, v3, v4, v5], enumVals: [E.A, E.B] };
          }
        `,
        expected: { vals: [9, 9, 6, 7, 8], enumVals: [1, 2] },
      },
      {
        name: 'bug3-type-aliases-union-intersection-paren-simple-and-multiline',
        code: `
          type UnionObj = { a: number } | { b: string }
          /'hello/.test("'hello")

          type IntersectObj = { a: number } & { b: string }
          /'world/.test("'world")

          type ParenObj = ({ a: number } | { b: string })
          /'paren/.test("'paren")

          type SimpleStr = string
          /'simple/.test("'simple")

          type MultiUnion =
            | { a: number }
            | { b: string }
          /'multi/.test("'multi")

          type NestedAlias<T> = Array<Array<T>>
          /'nested/.test("'nested")

          export enum E { A = 1, B = 2 }
          export function run(): { matched: boolean[]; enumVals: number[] } {
            const x: SimpleStr = 'ok';
            const n: NestedAlias<number> = [[1]];
            return {
              matched: [
                /'hello/.test("'hello"),
                /'world/.test("'world"),
                /'paren/.test("'paren"),
                /'simple/.test("'simple") && x === 'ok',
                /'multi/.test("'multi"),
                /'nested/.test("'nested") && n[0][0] === 1,
              ],
              enumVals: [E.A, E.B],
            };
          }
        `,
        expected: { matched: [true, true, true, true, true, true], enumVals: [1, 2] },
      },
      {
        name: 'bug4-generic-defaults-class-extends-and-conditional-return-type-before-div',
        code: `
          class Base {
            static valueOf() { return 20; }
          }
          export enum E { A = 1, B = 2 }
          export function run(): { fnNaN: boolean; clsDiv: number; condDivNaN: boolean; condVal: any; enumVals: number[] } {
            const fn = function<T extends { a: number } = { a: 1 }>(x: T) { return x.a + 10; } / 2 + 'a/b'.indexOf("'");
            const clsDiv = class<T extends { a: number }> extends Base {} / 2 + 'a/b'.indexOf("'");
            const condDiv = function<T>(x: T): T extends string ? { s: T } : { n: T } { return { n: 10 } as any; } / 2 + 'a/b'.indexOf("'");
            const condFn = function<T>(x: T): T extends string ? { s: T } : { n: T } {
              return (typeof x === 'string' ? { s: x } : { n: x }) as any;
            };
            return {
              fnNaN: Number.isNaN(fn),
              clsDiv,
              condDivNaN: Number.isNaN(condDiv),
              condVal: condFn<string>('hi'),
              enumVals: [E.A, E.B],
            };
          }
        `,
        expected: { fnNaN: true, clsDiv: 9, condDivNaN: true, condVal: { s: 'hi' }, enumVals: [1, 2] },
      },
    ];

    for (const tc of iter4Cases) {
      const compiledNative = transpileSkillCode(tc.code, { forceFallback: false });
      const compiledFallback = transpileSkillCode(tc.code, { forceFallback: true });

      const rNative = await runQuickJSWorker({
        handlerCode: compiledNative,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });
      const rFallback = await runQuickJSWorker({
        handlerCode: compiledFallback,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });

      expect(rNative.success, `${tc.name} native failed: ${rNative.error}`).toBe(true);
      expect(rNative.output, `${tc.name} native output`).toEqual(tc.expected);
      expect(rFallback.success, `${tc.name} fallback failed: ${rFallback.error}`).toBe(true);
      expect(rFallback.output, `${tc.name} fallback output`).toEqual(tc.expected);
    }

    // QuickJS C parser has a known quirk for bare `of` inside `for (let i = of / 2; ...)`,
    // so verify transpiler regex/division lexing & V8 execution directly for that C-style for-init guard.
    const cForInitOfCode = `
      export enum E { A = 1, B = 2 }
      export function run(): { sum: number; enumVals: number[] } {
        const of = 8;
        let sum = 0;
        for (let i = of / 2; i < 10; i++) {
          sum += i + 'a/b'.indexOf("'");
        }
        return { sum, enumVals: [E.A, E.B] };
      }
    `;
    expect(computeRegexStartPositions(cForInitOfCode).size).toBe(0);
    for (const forceFallback of [false, true]) {
      const compiled = transpileSkillCode(cForInitOfCode, { forceFallback });
      const mod = { exports: {} as any };
      vm.runInNewContext(compiled, { exports: mod.exports, module: mod });
      expect(mod.exports.run()).toEqual({ sum: 33, enumVals: [1, 2] });
    }
  });

  it('38. CoreServer marks failed model runs terminal and cleans up isolated @Boss worktrees and branches', async () => {
    const tempGitRepo = path.join(tempDir, 'isolated-git-repo');
    fs.mkdirSync(tempGitRepo, { recursive: true });
    childProcess.execSync('git init --initial-branch=main', { cwd: tempGitRepo, stdio: 'ignore' });
    childProcess.execSync('git config user.email "test@kin.local"', { cwd: tempGitRepo, stdio: 'ignore' });
    childProcess.execSync('git config user.name "KIN Test"', { cwd: tempGitRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tempGitRepo, 'README.md'), '# Isolated Repo\n', 'utf-8');
    childProcess.execSync('git add README.md && git commit -m "init"', { cwd: tempGitRepo, stdio: 'ignore' });

    const server = new CoreServer({
      port: 0,
      dbPath,
      requireIpcAuth: false,
      defaultRepoPath: tempGitRepo,
    });
    const port = await server.start();

    try {
      expect(server.defaultRepoPath).toBe(path.resolve(tempGitRepo));
      expect(server.workspaceRepo.getWorkspace('ws-default')?.rootPath).toBe(path.resolve(tempGitRepo));
      expect(server.workspaceRepo.getProject('proj-kin')?.repoPath).toBe(path.resolve(tempGitRepo));

      const msgRes = await fetch(`http://127.0.0.1:${port}/api/channels/chan-general/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '@Boss implement a quick fix for this project',
          senderId: 'user-operator',
        }),
      });
      expect(msgRes.status).toBe(201);
      const { message } = await msgRes.json();

      // Wait for the @Boss run to hit Model Unavailable and finish teardown
      const deadline = Date.now() + 8000;
      let agentNoticeFound = false;
      while (Date.now() < deadline) {
        const msgs = server.channelService.getMessages('chan-general', 20);
        agentNoticeFound = msgs.some(
          (m) => m.senderType === 'agent' && m.content.includes('Model Unavailable')
        );
        if (agentNoticeFound && server.inFlightExecutions.size === 0 && server.activeAgentExecutions.size === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(agentNoticeFound).toBe(true);
      expect(server.inFlightExecutions.size).toBe(0);
      expect(server.getDatabase().queryOne(
        'SELECT state, completed_at FROM agent_runs WHERE trigger_message_id = ?', message.id
      )).toMatchObject({ state: 'failed', completed_at: expect.any(Number) });

      // Strictly assert 0 leftover worktree directories and 0 feat/kin-* branches BEFORE server.stop()
      const wtDir = path.join(tempGitRepo, '.kin', 'worktrees');
      const leftoverDirs = fs.existsSync(wtDir) ? fs.readdirSync(wtDir) : [];
      expect(leftoverDirs).toEqual([]);

      const branchesOut = childProcess
        .execSync('git branch --list "feat/kin-*"', { cwd: tempGitRepo, encoding: 'utf-8' })
        .trim();
      expect(branchesOut).toBe('');
    } finally {
      await server.stop();
    }

    // Re-verify after server.stop()
    const wtDirAfter = path.join(tempGitRepo, '.kin', 'worktrees');
    const leftoverDirsAfter = fs.existsSync(wtDirAfter) ? fs.readdirSync(wtDirAfter) : [];
    expect(leftoverDirsAfter).toEqual([]);
    const branchesOutAfter = childProcess
      .execSync('git branch --list "feat/kin-*"', { cwd: tempGitRepo, encoding: 'utf-8' })
      .trim();
    expect(branchesOutAfter).toBe('');
  });

  // ============================================================================
  // 39. M3 Iteration 5 regressions: multiline import/export type, interface
  //     extends Base<{...}>, and ASI bare regex after TS-only declarations
  // ============================================================================
  it('39. QuickJS transpiler strips multiline import/export type, interface extends Base<{...}>, and handles ASI bare regex after stripped TS declarations in BOTH forceFallback false/true', async () => {
    const iter5Cases = [
      {
        name: 'bugA-multiline-import-type-and-export-type',
        code: `
          import type {
            Foo,
            Bar
          } from './foo'
          import type Default, {
            Baz,
            Qux as Q
          } from './baz'
          import type * as NS from './ns'
          export type {
            Foo,
            Bar
          } from './foo'
          export type * as ExportNS from './bar'
          const m = /'hello/.test("'hello")
          const mFalse = /'hello/.test("'")
          export enum E { A = 1, B = 2 }
          export function run() { return { m, mFalse, enumVals: [E.A, E.B] }; }
        `,
        expected: { m: true, mFalse: false, enumVals: [1, 2] },
      },
      {
        name: 'bugB-interface-extends-generic-object-args',
        code: `
          interface Base<T, U = unknown> { t: T; u?: U }
          interface I1 extends Base<{ a: number }> { b: string }
          interface I2<T extends { x: number }> extends Base<{ a: number }, { b: string }> { c: T }
          interface I3<T = { x: number }> extends Base<Base<{ y: { z: number } }>> { d: number }
          export default interface I4<T extends { k: string }> extends Base<{ v: T }> { e: boolean }
          const m = /'hello/.test("'hello")
          export enum E { A = 1, B = 2 }
          export function run() { return { m, enumVals: [E.A, E.B] }; }
        `,
        expected: { m: true, enumVals: [1, 2] },
      },
      {
        name: 'bugC-bare-regex-after-import-type-declare-export-type',
        code: `
          import type { Foo } from './foo'
          /'hello/.test("'hello")
          declare const D: number
          /'declareConst/.test("'declareConst")
          export declare const D2: string
          /'exportDeclare/.test("'exportDeclare")
          declare function fnDecl(a: { x: number }): { y: string }
          /'declareFn/.test("'declareFn")
          declare class ClsDecl<T extends { a: number }> { x: T; }
          /'declareCls/.test("'declareCls")
          declare namespace NSDecl { export interface I { a: number } }
          /'declareNs/.test("'declareNs")
          export type { Foo } from './foo'
          /'exportTypeFrom/.test("'exportTypeFrom")
          export type * from './bar'
          /'exportTypeStar/.test("'exportTypeStar")
          export enum E { A = 3 }
          export function run() {
            return {
              e: E.A,
              matched: [/'hello/.test("'hello"), /'exportTypeStar/.test("'exportTypeStar")],
            };
          }
        `,
        expected: { e: 3, matched: [true, true] },
      },
      {
        name: 'bugC-combined-asi-after-all-5-type-decls-with-prior-stmt-no-semi',
        code: `
          let x = 1
          interface I1 extends Base<{ a: number }> { b: string }
          /'iface/.test("'iface")
          import type {
            Foo,
            Bar
          } from './foo'
          /'importType/.test("'importType")
          export type {
            Foo,
            Bar
          } from './foo'
          /'exportType/.test("'exportType")
          export type * from './bar'
          /'exportTypeStar/.test("'exportTypeStar")
          declare const D: number
          /'declareConst/.test("'declareConst")
          type T1 = { a: number } | { b: string }
          /'typeAlias/.test("'typeAlias")
          export enum E { A = 7 }
          export function run() {
            let declare = 10;
            declare = declare / 2;
            const obj = { interface: 12 };
            return { x, e: E.A, declare, div: obj.interface / 3, re: /'ok/.test("'ok") };
          }
        `,
        expected: { x: 1, e: 7, declare: 5, div: 4, re: true },
      },
    ];

    for (const tc of iter5Cases) {
      const compiledNative = transpileSkillCode(tc.code, { forceFallback: false });
      const compiledFallback = transpileSkillCode(tc.code, { forceFallback: true });

      const rNative = await runQuickJSWorker({
        handlerCode: compiledNative,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });
      const rFallback = await runQuickJSWorker({
        handlerCode: compiledFallback,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });

      expect(rNative.success, `${tc.name} native failed: ${rNative.error}`).toBe(true);
      expect(rNative.output, `${tc.name} native output`).toEqual(tc.expected);
      expect(rFallback.success, `${tc.name} fallback failed: ${rFallback.error}`).toBe(true);
      expect(rFallback.output, `${tc.name} fallback output`).toEqual(tc.expected);
    }
  });

  // ============================================================================
  // 40. M3 Iteration 6 regressions: BUG-D (multiline/postfix declare), BUG-E
  //     (ASI comment-ignoring), and BUG-F (export type ... with/assert attrs)
  // ============================================================================
  it('40. QuickJS transpiler handles multiline/postfix declare, comment-safe ASI separators, and export type import attributes in BOTH forceFallback false/true', async () => {
    const iter6Cases = [
      {
        name: 'bugD-ADV1-declare-const-multiline-union',
        code: `
          declare const D:
            | 'a'
            | 'b'
          /'hello/.test("'hello")
          export enum E { A = 1 }
          export function run() { return { ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { ok: true, e: 1 },
      },
      {
        name: 'bugD-ADV3-declare-fn-multiline-return',
        code: `
          declare function fn(a: number):
            Promise<{ ok: boolean }>
          /'hello/.test("'hello")
          export enum E { A = 2 }
          export function run() { return { ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { ok: true, e: 2 },
      },
      {
        name: 'bugD-ADV4-declare-class-multiline-extends',
        code: `
          declare class C
            extends Base<{ a: number }> {
            x: number;
          }
          /'hello/.test("'hello")
          declare abstract class AC
            extends Base<{ a: number }>
            implements I1, I2 {
            abstract y: string;
          }
          /'abs/.test("'abs")
          declare const enum DE { X = 1 }
          /'cenum/.test("'cenum")
          export enum E { A = 3 }
          export function run() { return { ok: /'hello/.test("'hello") && /'abs/.test("'abs") && /'cenum/.test("'cenum"), e: E.A }; }
        `,
        expected: { ok: true, e: 3 },
      },
      {
        name: 'bugD-ADV5-declare-type-multiline-union',
        code: `
          declare type T = { a: number }
            | { b: string }
          /'hello/.test("'hello")
          export enum E { A = 4 }
          export function run() { return { ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { ok: true, e: 4 },
      },
      {
        name: 'bugD-ADV6-declare-const-obj-array-type',
        code: `
          declare const D: { a: number }[]
          /'hello/.test("'hello")
          export enum E { A = 5 }
          export function run() { return { ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { ok: true, e: 5 },
      },
      {
        name: 'bugD-ADV7-declare-const-obj-indexed-type',
        code: `
          declare const D: { a: number }['a']
          /'hello/.test("'hello")
          export enum E { A = 6 }
          export function run() { return { ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { ok: true, e: 6 },
      },
      {
        name: 'bugD-ADV20-declare-const-colon-newline-primitive',
        code: `
          declare const D:
            number
          /'hello/.test("'hello")
          export enum E { A = 7 }
          export function run() { return { ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { ok: true, e: 7 },
      },
      {
        name: 'bugE-ADV8b-line-comment-semicolon-before-interface-and-array',
        code: `
          let x = 1 // note;
          interface I1 { a: number }
          [1, 2].forEach(() => { x++; })
          export enum E { A = 8 }
          export function run() { return { x, e: E.A }; }
        `,
        expected: { x: 3, e: 8 },
      },
      {
        name: 'bugE-ADV22-line-comment-semicolon-before-interface-and-regex',
        code: `
          let x = 1 // note;
          interface I1 { a: number }
          /'hello/.test("'hello")
          export enum E { A = 9 }
          export function run() { return { x, ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { x: 1, ok: true, e: 9 },
      },
      {
        name: 'bugE-block-comment-semicolon-before-interface-and-array-regex',
        code: `
          let x = 1 /* note; */
          interface I1 { a: number }
          [1, 2, 3].forEach(() => { x += 2; })
          let y = 5 /* multi
          line note; */
          declare const D: number
          /'hello/.test("'hello")
          export enum E { A = 10 }
          export function run() { return { x, y, ok: /'hello/.test("'hello"), e: E.A }; }
        `,
        expected: { x: 7, y: 5, ok: true, e: 10 },
      },
      {
        name: 'bugF-ADV12-export-type-named-with-attributes',
        code: `
          export type { Foo } from './foo' with { type: 'json' }
          /'hello/.test("'hello")
          export enum E { A = 11 }
          export function run() { return { ok: /'ok/.test("'ok"), e: E.A }; }
        `,
        expected: { ok: true, e: 11 },
      },
      {
        name: 'bugF-export-type-star-with-and-assert-attributes',
        code: `
          export type * from './b' with { type: 'json' }
          /'ok/.test("'ok")
          export type * as NS from './c' assert { type: 'json' }
          /'assertOk/.test("'assertOk")
          const assert = (v: boolean) => v;
          import type { Bar } from './bar' with { type: 'json' }
          assert(/'stmtAfterAttr/.test("'stmtAfterAttr"))
          export enum E { A = 12 }
          export function run() { return { ok: /'ok/.test("'ok") && /'assertOk/.test("'assertOk") && assert(/'stmtAfterAttr/.test("'stmtAfterAttr")), e: E.A }; }
        `,
        expected: { ok: true, e: 12 },
      },
    ];

    for (const tc of iter6Cases) {
      const compiledNative = transpileSkillCode(tc.code, { forceFallback: false });
      const compiledFallback = transpileSkillCode(tc.code, { forceFallback: true });

      for (const [label, compiled] of [
        ['native', compiledNative],
        ['fallback', compiledFallback],
      ] as const) {
        const mod = { exports: {} as any };
        vm.runInNewContext(compiled, { exports: mod.exports, module: mod });
        expect(mod.exports.run(), `${tc.name} node:vm (${label})`).toEqual(tc.expected);
      }

      const rNative = await runQuickJSWorker({
        handlerCode: compiledNative,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });
      const rFallback = await runQuickJSWorker({
        handlerCode: compiledFallback,
        params: {},
        worktreeRoot: tempDir,
        timeoutMs: 5000,
      });

      expect(rNative.success, `${tc.name} QuickJS native failed: ${rNative.error}`).toBe(true);
      expect(rNative.output, `${tc.name} QuickJS native output`).toEqual(tc.expected);
      expect(rFallback.success, `${tc.name} QuickJS fallback failed: ${rFallback.error}`).toBe(true);
      expect(rFallback.output, `${tc.name} QuickJS fallback output`).toEqual(tc.expected);
    }
  });
});
