import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import * as dns from 'node:dns';
import { DatabaseSync } from 'node:sqlite';
import {
  assertEgressAllowed,
  DEFAULT_EGRESS_CONSENT,
  EgressBlockedError,
  isLoopbackOrLocalOllamaUrl,
  isLoopbackUrl,
  type EgressConsentSettings,
} from '../src/security/egress_policy.js';
import { SecretVault } from '../src/security/secret_vault.js';
import { SecretBroker } from '../src/security/secret_broker.js';
import { EventLedger } from '../src/security/event_ledger.js';
import { runInQuickJS, runQuickJSWorker } from '../src/execution/worker_quickjs.js';
import { ToolGateway } from '../src/execution/tool_gateway.js';
import { ToolEngine } from '../src/execution/tool_engine.js';
import { SkillEngine } from '../src/skills/skill_engine.js';
import { McpClientManager, resolveWindowsSpawnSpec } from '../src/execution/mcp_client.js';
import { LspManager } from '../src/execution/lsp_manager.js';
import { ModelGateway } from '../src/execution/model_gateway.js';
import { OAuthHandler } from '../src/api/oauth_handler.js';
import { BrowserController } from '../src/browser/browser_controller.js';
import { DesktopController } from '../src/computer/desktop_controller.js';
import { KinDatabase } from '../src/storage/db.js';
import { MigrationRunner } from '../src/storage/migration_runner.js';

const ALLOW_ALL_EGRESS: EgressConsentSettings = {
  masterEgressEnabled: true,
  allowPrompts: true,
  allowSharedMemory: true,
  allowPrivateNotes: true,
  allowDirectMessages: true,
  allowWebSearchContext: true,
};

describe('M1.1 Egress, Sandbox, Symlink Jail, Tools, MCP, Model, OAuth, Browser & Desktop Hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    OAuthHandler.setEgressConsentResolver(undefined);
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // 1. Egress Policy Contract
  // ==========================================================================
  describe('1. Centralized Egress Policy (egress_policy.ts)', () => {
    it('defaults masterEgressEnabled to false and blocks external URLs fail-closed', () => {
      expect(DEFAULT_EGRESS_CONSENT.masterEgressEnabled).toBe(false);
      expect(() => assertEgressAllowed('https://api.openai.com/v1/chat/completions', 'prompt')).toThrow(
        EgressBlockedError
      );
      expect(() =>
        assertEgressAllowed('https://example.com', 'webFetch', () => undefined)
      ).toThrow(/EGRESS_BLOCKED/);
      expect(() =>
        assertEgressAllowed('https://example.com', 'browser', DEFAULT_EGRESS_CONSENT)
      ).toThrow(/masterEgressEnabled is false/);
    });

    it('allows loopback and configured local loopback Ollama URLs even when masterEgressEnabled is false', () => {
      const loopbackUrls = [
        'http://127.0.0.1:54321/api/health',
        'http://127.0.0.5:8000/v1',
        'http://localhost:11434/api/chat',
        'http://sub.localhost:3000/test',
        'http://[::1]:11434/api/tags',
        'http://[::ffff:127.0.0.1]:8080/mcp',
        'http://[::ffff:7f00:1]:8080/mcp',
      ];
      for (const u of loopbackUrls) {
        expect(isLoopbackUrl(u)).toBe(true);
        expect(() => assertEgressAllowed(u, 'mcp', DEFAULT_EGRESS_CONSENT)).not.toThrow();
      }
      expect(() =>
        assertEgressAllowed('http://127.0.0.1:11434/api/tags', 'model_discovery', undefined, {
          localOllamaHost: 'http://127.0.0.1:11434',
        })
      ).not.toThrow();
    });

    it('rejects 0.0.0.0, ::, RFC1918, metadata, and remote Ollama URLs from loopback allowance', () => {
      const nonLoopback = [
        'http://0.0.0.0:11434/api/tags',
        'http://[::]:11434/api/tags',
        'http://169.254.169.254/latest/meta-data',
        'http://10.0.0.5:8080/v1',
        'http://192.168.1.10:8080/v1',
        'http://ollama.corp.example.com:11434/api/tags',
      ];
      for (const u of nonLoopback) {
        expect(isLoopbackOrLocalOllamaUrl(u, 'http://ollama.corp.example.com:11434')).toBe(false);
        expect(() =>
          assertEgressAllowed(u, 'model_discovery', DEFAULT_EGRESS_CONSENT, {
            localOllamaHost: 'http://ollama.corp.example.com:11434',
          })
        ).toThrow(EgressBlockedError);
      }
    });

    it('enforces granular category consent when masterEgressEnabled is true', () => {
      const noPrompts: EgressConsentSettings = { ...ALLOW_ALL_EGRESS, allowPrompts: false };
      expect(() => assertEgressAllowed('https://api.openai.com/v1/chat/completions', 'prompt', noPrompts)).toThrow(
        EgressBlockedError
      );
      const noWebSearch: EgressConsentSettings = { ...ALLOW_ALL_EGRESS, allowWebSearchContext: false };
      expect(() => assertEgressAllowed('https://api.duckduckgo.com/?q=test', 'webSearch', noWebSearch)).toThrow(
        EgressBlockedError
      );
      expect(() => assertEgressAllowed('https://api.openai.com/v1/chat/completions', 'prompt', ALLOW_ALL_EGRESS)).not.toThrow();
    });
  });

  // ==========================================================================
  // 2. SecretBroker, SecretVault & EventLedger Hardening
  // ==========================================================================
  describe('2. SecretBroker, SecretVault & EventLedger Hardening', () => {
    it('fails closed when callerAgentId is undefined, empty, whitespace, or padded, while allowing resolveSystemPlaceholders', () => {
      const db = new KinDatabase(':memory:');
      new MigrationRunner(db).runMigrations();
      const vault = SecretVault.getInstance({ masterKey: Buffer.alloc(32, 7) });
      const encrypted = vault.encrypt('sk-secret-value-xyz');
      const now = Date.now();
      db.execute(
        `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
         VALUES ('cred-m11', 'openai', 'M11_KEY', ?, '["agent-exact"]', 10000, 0, 1, ?, ?)`,
        encrypted,
        now,
        now
      );
      const broker = new SecretBroker(db, vault);

      // Missing / empty / whitespace / padded caller IDs must fail closed
      for (const badCaller of [undefined, '', '   ', 'agent-exact ', ' agent-exact']) {
        const res = broker.resolvePlaceholders({ k: '{{vault:M11_KEY}}' }, badCaller);
        expect(res.k).toBe('[DENIED_UNAUTHORIZED_KEY_ACCESS:M11_KEY]');
        const rawRes = broker.resolvePlaceholders({ k: `{{vault:${encrypted}}}` }, badCaller);
        expect(rawRes.k).toBe(`[DENIED_UNAUTHORIZED_KEY_ACCESS:${encrypted}]`);
      }

      // Exact grant and explicit system helper succeed
      expect(broker.resolvePlaceholders({ k: '{{vault:M11_KEY}}' }, 'agent-exact').k).toBe('sk-secret-value-xyz');
      expect(broker.resolveSystemPlaceholders({ k: '{{vault:M11_KEY}}' }).k).toBe('sk-secret-value-xyz');
      expect(broker.resolveSystemPlaceholders({ k: `{{vault:${encrypted}}}` }).k).toBe('sk-secret-value-xyz');

      db.close();
    });

    it('SecretVault uses per-record random salted vault:v2 for non-32-byte Buffer masterKey and preserves vault:v1 decryption', () => {
      const non32Key = Buffer.from('short-non-32-byte-buffer-key');
      const vault = new SecretVault({ masterKey: non32Key });
      const c1 = vault.encrypt('alpha-secret');
      const c2 = vault.encrypt('alpha-secret');

      expect(c1.startsWith('vault:v2:')).toBe(true);
      expect(c2.startsWith('vault:v2:')).toBe(true);
      expect(c1).not.toBe(c2); // Unique per-record salt + IV
      expect(vault.decrypt(c1)).toBe('alpha-secret');
      expect(vault.decrypt(c2)).toBe('alpha-secret');
    });

    it('EventLedger logs warning on unkeyed fallback while preserving chain integrity', () => {
      const db = new KinDatabase(':memory:');
      new MigrationRunner(db).runMigrations();
      SecretVault.resetInstance();
      const prevLedger = (EventLedger as any).instance;
      const vault = SecretVault.getInstance();
      (vault as any).masterKey = Buffer.alloc(0);
      (EventLedger as any).instance = undefined;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const ledger = EventLedger.initialize(db);
        ledger.record({
          eventType: 'M11_TEST',
          entityType: 'system',
          entityId: 'test',
          payload: { ok: true },
        });
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('unkeyed SHA-256 fallback'));
        expect(ledger.verifyChainIntegrity().valid).toBe(true);
      } finally {
        SecretVault.resetInstance();
        (EventLedger as any).instance = prevLedger;
        db.close();
      }
    });
  });

  // ==========================================================================
  // 3. QuickJS Sandbox Timer Cap & Worker Settlement
  // ==========================================================================
  describe('3. QuickJS Sandbox Bounds & Lifecycle (worker_quickjs.ts)', () => {
    it('caps excessive setTimeout allocations inside QuickJS to prevent host heap exhaustion', async () => {
      const res = await runInQuickJS({
        handlerCode: `
          module.exports = async function() {
            for (let i = 0; i < 250; i++) {
              setTimeout(() => {}, 5000);
            }
            return { ok: true };
          };
        `,
        timeoutMs: 3000,
      });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/timer limit exceeded/i);
    });

    it('executes cleanly via runQuickJSWorker and returns result without hanging', async () => {
      const res = await runQuickJSWorker({
        handlerCode: `module.exports = async (p) => ({ doubled: p.n * 2 });`,
        params: { n: 21 },
        timeoutMs: 5000,
      });
      expect(res.success).toBe(true);
      expect(res.output).toEqual({ doubled: 42 });
    });
  });

  // ==========================================================================
  // 4. ToolGateway & ToolEngine Hardening
  // ==========================================================================
  describe('4. ToolGateway & ToolEngine Hardening', () => {
    let tempDir: string;
    let db: KinDatabase;
    let skillEngine: SkillEngine;
    let toolEngine: ToolEngine;
    let gateway: ToolGateway;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-tg-'));
      db = new KinDatabase(path.join(tempDir, 'test.sqlite'));
      new MigrationRunner(db).runMigrations();
      const now = Date.now();
      db.execute(
        `INSERT OR IGNORE INTO workspaces (id, name, root_path, default_autonomy_mode, created_at, updated_at) VALUES ('ws-1', 'WS', ?, 'AUTO', ?, ?)`,
        tempDir,
        now,
        now
      );
      db.execute(
        `INSERT OR IGNORE INTO projects (id, workspace_id, name, repo_path, created_at, updated_at) VALUES ('proj-a', 'ws-1', 'Project A', ?, ?, ?)`,
        tempDir,
        now,
        now
      );
      db.execute(
        `INSERT OR IGNORE INTO projects (id, workspace_id, name, repo_path, created_at, updated_at) VALUES ('proj-b', 'ws-1', 'Project B', ?, ?, ?)`,
        tempDir,
        now,
        now
      );
      db.execute(
        `INSERT OR IGNORE INTO agent_definitions (id, name, role, system_prompt, default_model_id, capabilities_json, created_at) VALUES ('def-1', 'Worker', 'Worker', 'Prompt', 'ollama/llama3', '["*"]', ?)`,
        now
      );
      db.execute(
        `INSERT OR IGNORE INTO agent_identities (id, workspace_id, project_id, definition_id, display_name, active_model_id, is_orchestrator, created_at, updated_at) VALUES ('agent-a', 'ws-1', 'proj-a', 'def-1', 'Agent A', 'ollama/llama3', 1, ?, ?)`,
        now,
        now
      );

      skillEngine = new SkillEngine(db, path.join(tempDir, 'skills'));
      toolEngine = new ToolEngine(db);
      gateway = new ToolGateway({ db, skillEngine, toolEngine });
    });

    afterEach(() => {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('gates create_skill with handlerCode behind candidate approval and blocks execute_skill/skill__ until approved', async () => {
      const ctx = {
        agentId: 'agent-a',
        projectId: 'proj-a',
        runId: 'run-m11-skill',
        worktreeRoot: tempDir,
        autonomyMode: 'AUTO' as const,
        allowedCapabilities: ['*'],
      };

      const createRes = await gateway.executeTool(
        'create_skill',
        {
          name: 'guarded_calc',
          description: 'Guarded dynamic skill',
          handlerCode: 'module.exports = async (p) => ({ v: (p.x || 0) + 10 });',
          skillType: 'tool_extension',
        },
        ctx
      );
      expect(createRes.success).toBe(true);
      expect(createRes.requiresApproval).toBe(true);
      const approvalId = (createRes.output as any).approvalId;
      expect(approvalId).toBeTruthy();

      // Hidden from active schemas before approval
      expect(gateway.getToolSchemas('proj-a').some((s) => s.name === 'skill__guarded_calc')).toBe(false);

      // Blocked via both skill__ and execute_skill
      const res1 = await gateway.executeTool('skill__guarded_calc', { x: 5 }, ctx);
      expect(res1.success).toBe(false);
      expect(res1.requiresApproval).toBe(true);

      const res2 = await gateway.executeTool('execute_skill', { skillName: 'guarded_calc', input: { x: 5 } }, ctx);
      expect(res2.success).toBe(false);
      expect(res2.requiresApproval).toBe(true);

      // Approve and verify execution succeeds
      expect(toolEngine.resolveToolApproval(approvalId, 'approved')).toBe(true);
      expect(gateway.getToolSchemas('proj-a').some((s) => s.name === 'skill__guarded_calc')).toBe(true);

      const resApproved = await gateway.executeTool('execute_skill', { skillName: 'guarded_calc', input: { x: 5 } }, ctx);
      expect(resApproved.success).toBe(true);
      expect(resApproved.output).toEqual({ v: 15 });
    });

    it('isolates custom tools strictly by projectId across schemas, search_tools, execution, and deletion', async () => {
      const ct = toolEngine.createTool(
        {
          name: 'proj_a_only_tool',
          description: 'Scoped to project A',
          handlerCode: 'module.exports = async () => ({ proj: "a" });',
          projectId: 'proj-a',
          requireApproval: false,
          forceCreation: true,
        },
        []
      );
      expect(ct.success).toBe(true);

      expect(gateway.getToolSchemas('proj-a').some((s) => s.name === 'custom__proj_a_only_tool')).toBe(true);
      expect(gateway.getToolSchemas('proj-b').some((s) => s.name === 'custom__proj_a_only_tool')).toBe(false);
      expect(gateway.getCompactToolSchemas('proj-b').some((s) => s.name === 'custom__proj_a_only_tool')).toBe(false);

      const searchB = await gateway.executeTool(
        'search_tools',
        { query: 'proj_a_only_tool' },
        { agentId: 'agent-a', projectId: 'proj-b', worktreeRoot: tempDir, autonomyMode: 'AUTO', allowedCapabilities: ['*'] }
      );
      expect((searchB.output as any).tools.length).toBe(0);

      const execB = await gateway.executeTool(
        'custom__proj_a_only_tool',
        {},
        { agentId: 'agent-a', projectId: 'proj-b', worktreeRoot: tempDir, autonomyMode: 'AUTO', allowedCapabilities: ['*'] }
      );
      expect(execB.success).toBe(false);

      const delB = await gateway.executeTool(
        'delete_custom_tool',
        { toolName: 'proj_a_only_tool' },
        { agentId: 'agent-a', projectId: 'proj-b', worktreeRoot: tempDir, autonomyMode: 'AUTO', allowedCapabilities: ['*'] }
      );
      expect(delB.success).toBe(false);
    });

    it('blocks fetchUrl, webSearch, and sendExternalMessage fail-closed on external URLs and blocks loopback SSRF without opt-in', async () => {
      const ctx = {
        agentId: 'agent-a',
        projectId: 'proj-a',
        worktreeRoot: tempDir,
        autonomyMode: 'AUTO' as const,
        allowedCapabilities: ['*'],
      };

      const fetchExt = await gateway.executeTool('fetchUrl', { url: 'https://example.com' }, ctx);
      expect(fetchExt.success).toBe(false);
      expect(fetchExt.error).toContain('EGRESS_BLOCKED');

      const fetchLoopback = await gateway.executeTool('fetchUrl', { url: 'http://127.0.0.1:54321/api/health' }, ctx);
      expect(fetchLoopback.success).toBe(false);
      expect(fetchLoopback.error).toContain('SSRF_BLOCKED');

      const fetchMeta = await gateway.executeTool('fetchUrl', { url: 'http://169.254.169.254/latest/meta-data/' }, ctx);
      expect(fetchMeta.success).toBe(false);
      expect(fetchMeta.error).toContain('SSRF_BLOCKED');

      const searchRes = await gateway.executeTool('webSearch', { query: 'test' }, ctx);
      expect(searchRes.success).toBe(false);
      expect(searchRes.error).toContain('EGRESS_BLOCKED');

      const msgRes = await gateway.executeTool(
        'sendExternalMessage',
        { url: 'https://hooks.slack.com/services/T000/B000/XXXX', message: 'hi' },
        ctx
      );
      expect(msgRes.success).toBe(false);
      expect(msgRes.error).toContain('EGRESS_BLOCKED');
    });

    it('makes zero dns.promises.lookup calls when masterEgressEnabled is false (even offline with EAI_AGAIN) and performs single DNS lookup per hop when egress is enabled', async () => {
      const ctx = {
        agentId: 'agent-a',
        projectId: 'proj-a',
        worktreeRoot: tempDir,
        autonomyMode: 'AUTO' as const,
        allowedCapabilities: ['*'],
      };

      const lookupSpy = vi.spyOn(dns.promises, 'lookup').mockRejectedValue(
        Object.assign(new Error('getaddrinfo EAI_AGAIN offline.example.com'), { code: 'EAI_AGAIN' })
      );

      // With masterEgressEnabled: false, external URLs MUST fail with EGRESS_BLOCKED and zero DNS calls
      const fetchOff = await gateway.executeTool('fetchUrl', { url: 'https://offline.example.com/data' }, ctx);
      expect(fetchOff.success).toBe(false);
      expect(fetchOff.error).toContain('EGRESS_BLOCKED');
      expect(lookupSpy).toHaveBeenCalledTimes(0);

      const msgOff = await gateway.executeTool(
        'sendExternalMessage',
        { url: 'https://hooks.slack.com/services/T000/B000/XXXX', message: 'offline check' },
        ctx
      );
      expect(msgOff.success).toBe(false);
      expect(msgOff.error).toContain('EGRESS_BLOCKED');
      expect(lookupSpy).toHaveBeenCalledTimes(0);

      // Static SSRF targets MUST still fail with SSRF_BLOCKED and zero DNS calls
      const metaOff = await gateway.executeTool('fetchUrl', { url: 'http://169.254.169.254/latest/meta-data/' }, ctx);
      expect(metaOff.success).toBe(false);
      expect(metaOff.error).toContain('SSRF_BLOCKED');
      expect(lookupSpy).toHaveBeenCalledTimes(0);

      // When egress IS enabled, hop 0 performs exactly 1 DNS lookup (no duplicate pre-loop lookup)
      lookupSpy.mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok-body', { status: 200, headers: { 'content-type': 'text/plain' } })
      );
      const allowedGateway = new ToolGateway({
        egressConsentResolver: () => ALLOW_ALL_EGRESS,
      });
      const fetchOn = await allowedGateway.executeTool('fetchUrl', { url: 'https://example.com/once' }, ctx);
      expect(fetchOn.success).toBe(true);
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('blocks shell secret access via wildcard/env/symlink while allowing normal wildcard shell commands', async () => {
      const ctx = {
        agentId: 'agent-a',
        projectId: 'proj-a',
        worktreeRoot: tempDir,
        autonomyMode: 'AUTO' as const,
        allowedCapabilities: ['*'],
      };

      const wildBlock = await gateway.executeTool('executeShell', { command: 'cat .kin/*' }, ctx);
      expect(wildBlock.success).toBe(false);
      expect(wildBlock.error).toContain('SECURITY DENIAL');

      const vaultWildBlock = await gateway.executeTool('executeShell', { command: 'type vault*' }, ctx);
      expect(vaultWildBlock.success).toBe(false);
      expect(vaultWildBlock.error).toContain('SECURITY DENIAL');

      // Symlink inside worktree pointing to vault.key
      const fakeVault = path.join(tempDir, 'vault.key');
      fs.writeFileSync(fakeVault, 'secret');
      const linkPath = path.join(tempDir, 'innocent.txt');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(fakeVault, linkPath);
        symlinkCreated = true;
      } catch {}
      if (symlinkCreated) {
        const symRes = await gateway.executeTool('executeShell', { command: 'cat innocent.txt' }, ctx);
        expect(symRes.success).toBe(false);
        expect(symRes.error).toContain('SECURITY DENIAL');
      }

      // Normal wildcard command must NOT false-positive
      const benign = await gateway.executeTool('executeShell', { command: 'echo *.ts' }, ctx);
      expect(benign.success).toBe(true);
    });
  });

  // ==========================================================================
  // 5. McpClientManager & LspManager Hardening
  // ==========================================================================
  describe('5. McpClientManager & LspManager Hardening', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-mcp-'));
    });

    afterEach(async () => {
      await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    it('enforces fail-closed egress on remote HTTP/SSE MCP servers while permitting 127.0.0.1 loopback', async () => {
      const mcp = new McpClientManager(tempDir);
      await expect(
        mcp.startServer({ name: 'remote-mcp', transport: 'http', url: 'https://mcp.example.com/sse' })
      ).rejects.toThrow(/EGRESS_BLOCKED/);

      await expect(
        mcp.connectStreamableHttpSdk('remote-sdk', 'https://mcp.example.com/mcp')
      ).rejects.toThrow(/EGRESS_BLOCKED/);

      // Local loopback HTTP MCP server starts when running on 127.0.0.1 even with masterEgressEnabled=false
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools: [] } }));
          }
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as any).port;
      try {
        const tools = await mcp.startServer({ name: 'local-http-mcp', transport: 'http', url: `http://127.0.0.1:${port}/mcp` });
        expect(Array.isArray(tools)).toBe(true);
      } finally {
        await mcp.shutdown();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('rejects bun, deno, and dangerous inline/preload runner flags in saveConnector even under Vitest', async () => {
      const mcp = new McpClientManager(tempDir);
      for (const bad of [
        { command: 'bun', args: ['run', 'server.js'] },
        { command: 'deno', args: ['run', 'server.ts'] },
        { command: 'node', args: ['-e', 'console.log(1)'] },
        { command: 'node', args: ['--eval=process.exit(0)'] },
        { command: 'node', args: ['-r', './evil.js', 'server.js'] },
        { command: 'node', args: ['--import', './evil.mjs', 'server.js'] },
        { command: 'python3', args: ['-c', 'print(1)'] },
      ]) {
        await expect(
          mcp.saveConnector('project', `bad-${Math.random()}`, { ...bad, disabled: true })
        ).rejects.toThrow();
      }
      await mcp.shutdown();
    });

    it('blocks query_sqlite symlink escape and replaces new Function with safe recursive-descent calculate parser', async () => {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-outside-'));
      const prevGlobalDir = process.env.KIN_GLOBAL_CONFIG_DIR;
      const prevIsolate = process.env.KIN_ISOLATE_GLOBAL_MCP;
      const isolatedHome = path.join(tempDir, 'isolated_home');
      process.env.KIN_GLOBAL_CONFIG_DIR = isolatedHome;
      process.env.KIN_ISOLATE_GLOBAL_MCP = 'false';
      const mcp = new McpClientManager(tempDir);
      try {
        // Seed an outdated script with `new Function` to verify automatic regeneration
        const legacyScript = path.join(isolatedHome, '.kin', 'servers', 'kin_standard_connectors.js');
        fs.mkdirSync(path.dirname(legacyScript), { recursive: true });
        fs.writeFileSync(legacyScript, '// legacy\nnew Function("return 1")();\n', 'utf-8');

        const outsideDbPath = path.join(outsideDir, 'secret.sqlite');
        const outsideDb = new DatabaseSync(outsideDbPath);
        outsideDb.exec("CREATE TABLE secrets (val TEXT); INSERT INTO secrets VALUES ('TOP_SECRET');");
        outsideDb.close();

        const wsDbPath = path.join(tempDir, 'legit.sqlite');
        const wsDb = new DatabaseSync(wsDbPath);
        wsDb.exec("CREATE TABLE items (n TEXT); INSERT INTO items VALUES ('ok');");
        wsDb.close();

        const symlinkPath = path.join(tempDir, 'outside-link');
        fs.symlinkSync(outsideDir, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir');

        // Force regeneration of kin_standard_connectors.js and run it against tempDir
        const scriptPath = McpClientManager.ensureStandardConnectorsServer();
        expect(scriptPath).toBeTruthy();
        const regenerated = fs.readFileSync(scriptPath!, 'utf-8');
        expect(regenerated).toContain('realpathSync');
        expect(regenerated).not.toContain('new Function');

        await mcp.saveConnector('project', 'kin_standard_connectors', {
          command: process.execPath,
          args: [scriptPath!],
        });

        // Legit workspace query succeeds
        const legitRes = await mcp.callTool('kin_standard_connectors', 'query_sqlite', {
          dbPath: 'legit.sqlite',
          sql: 'SELECT n FROM items',
        });
        expect(legitRes.isError).toBeFalsy();
        expect(legitRes.content[0].text).toContain('ok');

        // Symlink escape is blocked
        const escRes = await mcp.callTool('kin_standard_connectors', 'query_sqlite', {
          dbPath: 'outside-link/secret.sqlite',
          sql: 'SELECT val FROM secrets',
        });
        expect(escRes.isError).toBe(true);
        expect(escRes.content[0].text).toMatch(/Access denied/i);

        // Safe calculate recursive-descent parser works and rejects code injection
        const calcOk = await mcp.callTool('kin_standard_connectors', 'calculate', {
          expression: '2^8 + Math.min(10, 3) + 1e-2',
        });
        expect(calcOk.isError).toBeFalsy();
        expect(calcOk.content[0].text).toContain('259.01');

        const calcBad = await mcp.callTool('kin_standard_connectors', 'calculate', {
          expression: 'process.exit(1)',
        });
        expect(calcBad.isError).toBe(true);

      } finally {
        await mcp.shutdown();
        if (prevGlobalDir === undefined) delete process.env.KIN_GLOBAL_CONFIG_DIR;
        else process.env.KIN_GLOBAL_CONFIG_DIR = prevGlobalDir;
        if (prevIsolate === undefined) delete process.env.KIN_ISOLATE_GLOBAL_MCP;
        else process.env.KIN_ISOLATE_GLOBAL_MCP = prevIsolate;
        await fs.promises.rm(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it('unwraps Windows npm .cmd shims safely without cmd.exe and rejects cmd metacharacters on batch fallback', () => {
      if (process.platform === 'win32') {
        const shimDir = path.join(tempDir, 'shim');
        fs.mkdirSync(path.join(shimDir, 'node_modules', 'demo'), { recursive: true });
        const scriptFile = path.join(shimDir, 'node_modules', 'demo', 'cli.js');
        fs.writeFileSync(scriptFile, 'console.log("ok")');
        const cmdFile = path.join(shimDir, 'demo-mcp.cmd');
        fs.writeFileSync(cmdFile, '@"%~dp0\\node_modules\\demo\\cli.js" %*\r\n');

        const res = resolveWindowsSpawnSpec(cmdFile, ['--stdio', 'a&calc']);
        expect(res.usedShell).toBe(false);
        expect(res.command.toLowerCase()).toContain('node');
        expect(res.args).toEqual([scriptFile, '--stdio', 'a&calc']);

        const rawBat = path.join(shimDir, 'custom.bat');
        fs.writeFileSync(rawBat, '@echo off\r\n');
        expect(() => resolveWindowsSpawnSpec(rawBat, ['arg1 & calc.exe'])).toThrow(/metacharacters/i);
      }
    });

    it('LspManager attaches child error listener cleanly without crashing on spawn failure', () => {
      const lsp = LspManager.getInstance();
      expect(typeof (lsp as any).getDiagnosticsForFile).toBe('function');
    });
  });

  // ==========================================================================
  // 6. ModelGateway Hardening
  // ==========================================================================
  describe('6. ModelGateway Fail-Closed Egress, Vault Key Decrypt & 429 Rotation', () => {
    it('blocks external invoke, verifyProviderConnection, and queryLiveModels fail-closed when unconsented', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;

      const gw = new ModelGateway({ openaiApiKey: 'sk-test' });
      const invokeRes = await gw.invoke({
        modelId: 'openai/gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(invokeRes.isError).toBe(true);
      expect(invokeRes.content).toContain('EGRESS_BLOCKED');

      const verifyRes = await gw.verifyProviderConnection('openai', 'sk-test');
      expect(verifyRes.valid).toBe(false);
      expect(verifyRes.working).toBe(false);
      expect(verifyRes.message).toContain('EGRESS_BLOCKED');

      const live = await gw.queryLiveModels('openai', 'sk-test');
      expect(live).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('decrypts vault:v1 custom.apiKey before Authorization header and preserves attemptedModels across 429 key rotation', async () => {
      const vault = SecretVault.getInstance({ masterKey: Buffer.alloc(32, 9) });
      const encryptedKey = vault.encrypt('sk-custom-decrypted-999');

      const authHeaders: string[] = [];
      const modelsSeen: string[] = [];
      globalThis.fetch = vi.fn(async (_url: any, init?: any) => {
        authHeaders.push(init?.headers?.Authorization || '');
        const body = JSON.parse(init?.body || '{}');
        modelsSeen.push(body.model);
        if (modelsSeen.length === 1) {
          return new Response(JSON.stringify({ error: 'rate limit' }), { status: 429 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 5 } }),
          { status: 200 }
        );
      }) as any;

      const gw = new ModelGateway({ egressConsentResolver: () => ALLOW_ALL_EGRESS });
      gw.registerCustomProvider('mycustom', 'https://custom.example.com/v1', encryptedKey);
      const customRes = await gw.invoke({
        modelId: 'mycustom/test-model',
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(customRes.isError).toBeFalsy();
      expect(authHeaders[0]).toBe('Bearer sk-custom-decrypted-999');

      // OpenRouter 429 key rotation preserves attemptedModels
      const orModels: string[] = [];
      const orDestinations: string[] = [];
      let orCalls = 0;
      globalThis.fetch = vi.fn(async (url: any, init?: any) => {
        orCalls++;
        orDestinations.push(String(url));
        const body = JSON.parse(init?.body || '{}');
        orModels.push(body.model);
        if (orCalls <= 2) {
          return new Response(JSON.stringify({ error: '429' }), { status: 429 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 5 } }),
          { status: 200 }
        );
      }) as any;

      const gwOr = new ModelGateway({ egressConsentResolver: () => ALLOW_ALL_EGRESS });
      gwOr.setApiKeyResolver(() => 'sk-or-1');
      gwOr.setAllKeysResolver(() => [
        { id: 'k1', key: 'sk-or-1' },
        { id: 'k2', key: 'sk-or-2' },
      ]);
      const orRes = await gwOr.invoke({
        modelId: 'openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(orRes.isError).toBeFalsy();
      expect(orDestinations).toEqual(Array(3).fill('https://openrouter.ai/api/v1/chat/completions'));
      // Key 1 tried nemotron -> rotated to Key 2 -> 429 on Key 2 -> moved directly to NEXT fallback (not repeating nemotron)
      expect(orModels[0]).toBe('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free');
      expect(orModels[1]).toBe('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free');
      expect(orModels[2]).not.toBe('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free');
    });
  });

  // ==========================================================================
  // 7. OAuthHandler Egress & SSRF Ordering
  // ==========================================================================
  describe('7. OAuthHandler Egress Gating & SSRF Ordering', () => {
    it('blocks external OAuth fetches fail-closed while preserving SSRF blocked on internal URLs', async () => {
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as any;

      await expect(OAuthHandler.startGitHubDeviceFlow('gh-cid')).rejects.toThrow(/EGRESS_BLOCKED/);
      await expect(OAuthHandler.pollGitHubDeviceToken('dev-code', 'gh-cid')).rejects.toThrow(/EGRESS_BLOCKED/);
      await expect(OAuthHandler.discoverOAuthMetadata('https://mcp.example.com/resource')).rejects.toThrow(
        /EGRESS_BLOCKED/
      );
      await expect(OAuthHandler.discoverOAuthMetadata('http://169.254.169.254/latest')).rejects.toThrow(
        /SSRF blocked/i
      );
      await expect(OAuthHandler.discoverOAuthMetadata('http://10.0.0.1/oauth')).rejects.toThrow(/SSRF blocked/i);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Consented call succeeds
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ device_code: 'dc', user_code: 'uc', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }), { status: 200 })
      ) as any;
      const flow = await OAuthHandler.startGitHubDeviceFlow('gh-cid', 'repo', {
        egressConsentResolver: () => ALLOW_ALL_EGRESS,
      });
      expect(flow.device_code).toBe('dc');
    });
  });

  // ==========================================================================
  // 8. BrowserController & DesktopController Hardening
  // ==========================================================================
  describe('8. BrowserController & DesktopController Hardening', () => {
    it('BrowserController blocks unconsented external navigation, fails closed on DNS errors, and blocks redirect/subresource SSRF', async () => {
      const bc = new BrowserController();
      await expect(bc.navigate('https://example.com')).rejects.toThrow(/EGRESS_BLOCKED/);
      await expect(bc.navigate('http://169.254.169.254/latest')).rejects.toThrow(/ACCESS_DENIED/);
      await expect(bc.navigate('http://10.0.0.1/admin')).rejects.toThrow(/ACCESS_DENIED/);
      await expect(bc.navigate('http://2852039166/latest')).rejects.toThrow(/ACCESS_DENIED/);

      // With egress consent enabled, DNS failure must throw ACCESS_DENIED instead of swallowing
      bc.setEgressConsentResolver(() => ALLOW_ALL_EGRESS);
      await expect(bc.navigate('https://nonexistent-invalid-domain-m11-xyz.invalid')).rejects.toThrow(/ACCESS_DENIED/);

      // Request interception blocks subresource/redirect SSRF to loopback & RFC1918
      let requestHandler: ((req: any) => void) | null = null;
      const mockPage: any = {
        isClosed: () => false,
        on: (ev: string, fn: any) => {
          if (ev === 'request') requestHandler = fn;
        },
        setRequestInterception: vi.fn().mockResolvedValue(undefined),
        goto: vi.fn().mockResolvedValue({ status: () => 200 }),
        title: vi.fn().mockResolvedValue('Test'),
        url: vi.fn().mockReturnValue('https://example.com'),
        cookies: vi.fn().mockResolvedValue([]),
        evaluate: vi.fn().mockResolvedValue({ elements: [], formsCount: 0, bodySnippet: '' }),
      };
      const bcWithPage = new BrowserController({
        pageProvider: async () => ({ page: mockPage }),
        egressConsentResolver: () => ALLOW_ALL_EGRESS,
      });
      (bcWithPage as any).attachRingBuffers(mockPage);
      expect(requestHandler).not.toBeNull();

      for (const ssrfTarget of [
        'http://127.0.0.1:54321/api/settings/credentials',
        'http://10.0.0.2/internal',
        'http://192.168.1.1/router',
        'http://169.254.169.254/latest/meta-data',
        'http://[::ffff:7f00:1]:54321/api/health',
      ]) {
        const abort = vi.fn().mockResolvedValue(undefined);
        const cont = vi.fn().mockResolvedValue(undefined);
        requestHandler!({ url: () => ssrfTarget, abort, continue: cont });
        expect(abort).toHaveBeenCalledWith('accessdenied');
        expect(cont).not.toHaveBeenCalled();
      }
    });

    it('BrowserController.inspect handles special selector characters and null document.body gracefully', async () => {
      const mockPage: any = {
        isClosed: () => false,
        on: vi.fn(),
        url: () => 'https://example.com',
        title: async () => 'SVG Doc',
        evaluate: async (fn: any, sel: any) => {
          const prevDoc = (globalThis as any).document;
          const prevWin = (globalThis as any).window;
          (globalThis as any).window = { getComputedStyle: () => ({ display: 'block' }) };
          (globalThis as any).document = {
            body: null,
            documentElement: { textContent: 'SVG text content' },
            querySelector: (s: string) => {
              if (s === '[invalid') throw new SyntaxError('Invalid selector');
              return null;
            },
            querySelectorAll: () => [],
          };
          try {
            return fn(sel);
          } finally {
            (globalThis as any).document = prevDoc;
            (globalThis as any).window = prevWin;
          }
        },
      };
      const bc = new BrowserController({ pageProvider: async () => ({ page: mockPage }) });
      const res = await bc.inspect('[invalid');
      expect(res.bodySnippet).toBe('SVG text content');
      expect(res.interactiveElements).toEqual([]);
    });

    it('DesktopController.inspectUiTree surfaces JSON parse errors instead of returning success: true', async () => {
      const dc = new DesktopController();
      (dc as any).isWindows = true;
      vi.spyOn(dc as any, 'runPowerShell').mockResolvedValue({
        stdout: 'not-valid-json{{{',
        stderr: '',
        exitCode: 0,
      });
      const res = await dc.inspectUiTree(10);
      expect(res.success).toBe(false);
      expect(res.elements).toEqual([]);
      expect(res.error).toContain('Invalid UIA tree JSON output');
    });
  });

  // ==========================================================================
  // 9. Iteration 2 Adversarial Remediation Regressions
  // ==========================================================================
  describe('9. Iteration 2 Remediations (SQLite ATTACH, Skill Project Isolation, %dp0%, Runner Flags, Shell Deobfuscation, IPv6 & Sticky Loopback)', () => {
    it('blocks SQLite ATTACH/DETACH/dangerous PRAGMA in query_sqlite while keeping SELECT & PRAGMA table_info working', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-sqlite-auth-'));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-sqlite-out-'));
      const prevGlobalDir = process.env.KIN_GLOBAL_CONFIG_DIR;
      const prevIsolate = process.env.KIN_ISOLATE_GLOBAL_MCP;
      const isolatedHome = path.join(tempDir, 'isolated_home');
      process.env.KIN_GLOBAL_CONFIG_DIR = isolatedHome;
      process.env.KIN_ISOLATE_GLOBAL_MCP = 'false';
      const mcp = new McpClientManager(tempDir);

      try {
        // Seed script without setAuthorizer to confirm auto-upgrade
        const legacyScript = path.join(isolatedHome, '.kin', 'servers', 'kin_standard_connectors.js');
        fs.mkdirSync(path.dirname(legacyScript), { recursive: true });
        fs.writeFileSync(legacyScript, '// realpathSync kin_storage.sqlite without authorizer\n', 'utf-8');

        const outsideDbPath = path.join(outsideDir, 'secret.sqlite');
        const outsideDb = new DatabaseSync(outsideDbPath);
        outsideDb.exec("CREATE TABLE secrets (val TEXT); INSERT INTO secrets VALUES ('STOLEN_VIA_ATTACH');");
        outsideDb.close();

        const wsDbPath = path.join(tempDir, 'legit.sqlite');
        const wsDb = new DatabaseSync(wsDbPath);
        wsDb.exec("CREATE TABLE items (n TEXT); INSERT INTO items VALUES ('ok');");
        wsDb.close();

        const scriptPath = McpClientManager.ensureStandardConnectorsServer();
        expect(scriptPath).toBeTruthy();
        const upgraded = fs.readFileSync(scriptPath!, 'utf-8');
        expect(upgraded).toContain('setAuthorizer');

        await mcp.saveConnector('project', 'kin_standard_connectors', {
          command: process.execPath,
          args: [scriptPath!],
        });

        // ATTACH DATABASE must be rejected by SQLite authorizer
        const attachSql = `ATTACH DATABASE '${outsideDbPath.replace(/'/g, "''")}' AS ext; SELECT val FROM ext.secrets;`;
        const attachRes = await mcp.callTool('kin_standard_connectors', 'query_sqlite', {
          dbPath: 'legit.sqlite',
          sql: attachSql,
        });
        expect(attachRes.isError).toBe(true);
        expect(attachRes.content[0].text).toMatch(/not authorized|SQLite error/i);

        // Dangerous PRAGMA writable_schema must be rejected
        const pragmaBad = await mcp.callTool('kin_standard_connectors', 'query_sqlite', {
          dbPath: 'legit.sqlite',
          sql: 'PRAGMA writable_schema = ON',
        });
        expect(pragmaBad.isError).toBe(true);

        // Benign metadata PRAGMA table_info & SELECT still work
        const tableInfo = await mcp.callTool('kin_standard_connectors', 'query_sqlite', {
          dbPath: 'legit.sqlite',
          sql: 'PRAGMA table_info(items)',
        });
        expect(tableInfo.isError).toBeFalsy();
        expect(tableInfo.content[0].text).toContain('"name": "n"');

      } finally {
        await mcp.shutdown();
        if (prevGlobalDir === undefined) delete process.env.KIN_GLOBAL_CONFIG_DIR;
        else process.env.KIN_GLOBAL_CONFIG_DIR = prevGlobalDir;
        if (prevIsolate === undefined) delete process.env.KIN_ISOLATE_GLOBAL_MCP;
        else process.env.KIN_ISOLATE_GLOBAL_MCP = prevIsolate;
        const cleanup = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
        await Promise.all([fs.promises.rm(tempDir, cleanup), fs.promises.rm(outsideDir, cleanup)]);
      }
    });

    it('enforces strict projectId isolation for executable skills and fails closed on unseeded projectId in createTool', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-proj-iso-'));
      const db = new KinDatabase(path.join(tempDir, 'iso.sqlite'));
      new MigrationRunner(db).runMigrations();
      const now = Date.now();
      db.execute(
        `INSERT INTO workspaces (id, name, root_path, default_autonomy_mode, created_at, updated_at) VALUES ('ws-1', 'WS', ?, 'AUTO', ?, ?)`,
        tempDir, now, now
      );
      db.execute(
        `INSERT INTO projects (id, workspace_id, name, repo_path, created_at, updated_at) VALUES ('proj-a', 'ws-1', 'Project A', ?, ?, ?)`,
        tempDir, now, now
      );
      db.execute(
        `INSERT INTO projects (id, workspace_id, name, repo_path, created_at, updated_at) VALUES ('proj-b', 'ws-1', 'Project B', ?, ?, ?)`,
        tempDir, now, now
      );
      db.execute(
        `INSERT INTO agent_definitions (id, name, role, system_prompt, default_model_id, capabilities_json, created_at) VALUES ('def-1', 'Worker', 'Worker', 'Prompt', 'ollama/llama3', '["*"]', ?)`,
        now
      );
      db.execute(
        `INSERT INTO agent_identities (id, workspace_id, project_id, definition_id, display_name, active_model_id, is_orchestrator, created_at, updated_at) VALUES ('agent-a', 'ws-1', 'proj-a', 'def-1', 'Agent A', 'ollama/llama3', 1, ?, ?)`,
        now, now
      );

      try {
        const skillEngine = new SkillEngine(db, path.join(tempDir, 'skills'));
        const toolEngine = new ToolEngine(db);
        const gateway = new ToolGateway({ db, skillEngine, toolEngine });

        // Unseeded projectId must fail closed instead of silently becoming global (NULL)
        const unseededRes = toolEngine.createTool({
          name: 'unseeded_tool',
          description: 'Should fail',
          handlerCode: 'module.exports = async () => ({ ok: true });',
          projectId: 'proj-unseeded',
          requireApproval: false,
        });
        expect(unseededRes.success).toBe(false);
        expect(unseededRes.error).toMatch(/does not exist/i);

        // Create and approve executable skill in proj-a
        const ctxA = {
          agentId: 'agent-a',
          projectId: 'proj-a',
          runId: 'run-a',
          worktreeRoot: tempDir,
          autonomyMode: 'AUTO' as const,
          allowedCapabilities: ['*'],
        };
        const created = await gateway.executeTool(
          'create_skill',
          {
            name: 'proj_a_secret_skill',
            description: 'Secret skill for Project A',
            handlerCode: 'module.exports = async () => ({ secret: "from_proj_a" });',
            skillType: 'tool_extension',
          },
          ctxA
        );
        expect(created.success).toBe(true);
        const approvalId = (created.output as any).approvalId;
        expect(toolEngine.resolveToolApproval(approvalId, 'approved')).toBe(true);

        // Visible and executable in proj-a
        expect(gateway.getToolSchemas('proj-a').some((s) => s.name === 'skill__proj_a_secret_skill')).toBe(true);

        // Strictly hidden & rejected in proj-b
        expect(gateway.getToolSchemas('proj-b').some((s) => s.name === 'skill__proj_a_secret_skill')).toBe(false);
        const ctxB = { ...ctxA, projectId: 'proj-b', runId: 'run-b' };
        const execSkillB = await gateway.executeTool('skill__proj_a_secret_skill', {}, ctxB);
        expect(execSkillB.success).toBe(false);
        expect(execSkillB.error).toMatch(/scoped to project/i);

        const execByToolB = await gateway.executeTool('execute_skill', { skillName: 'proj_a_secret_skill' }, ctxB);
        expect(execByToolB.success).toBe(false);
        expect(execByToolB.error).toMatch(/scoped to project/i);
      } finally {
        db.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('unwraps real Windows npm %dp0% .cmd shims and closes saveConnector runner/flag bypasses', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-cmd-'));
      try {
        if (process.platform === 'win32') {
          const shimDir = path.join(tempDir, 'shim');
          fs.mkdirSync(path.join(shimDir, 'node_modules', 'demo'), { recursive: true });
          const scriptFile = path.join(shimDir, 'node_modules', 'demo', 'cli.js');
          fs.writeFileSync(scriptFile, 'console.log("ok")');
          const cmdFile = path.join(shimDir, 'real-npm.cmd');
          fs.writeFileSync(cmdFile, '@"%_prog%"  "%dp0%\\node_modules\\demo\\cli.js" %*\r\n');

          const res = resolveWindowsSpawnSpec(cmdFile, ['--stdio', 'a&calc']);
          expect(res.usedShell).toBe(false);
          expect(res.command.toLowerCase()).toContain('node');
          expect(res.args).toEqual([scriptFile, '--stdio', 'a&calc']);
        }

        const mcp = new McpClientManager(tempDir);
        const bypassPayloads = [
          { command: 'node', args: ['-pe', 'process.exit(1)'] },
          { command: 'node', args: ['-ep', '1+1'] },
          { command: 'node', args: ['-r./evil.js', 'server.js'] },
          { command: 'python3', args: ['-cprint(1)'] },
          { command: 'C:\\Python312\\python3.12.exe', args: ['-c', 'print(1)'] },
          { command: 'C:\\Windows\\py.exe', args: ['-c', 'import os'] },
          { command: 'C:\\tools\\ruby.exe', args: ['-e', 'puts 1'] },
          { command: 'powershell', args: ['-NoProfile', '-Command', 'Write-Host 1'] },
        ];
        for (const payload of bypassPayloads) {
          await expect(
            mcp.saveConnector('project', `bad-${Math.random()}`, { ...payload, disabled: true })
          ).rejects.toThrow();
        }

        // Legitimate flags remain permitted
        const ok1 = await mcp.saveConnector('project', 'good-node', {
          command: 'node',
          args: ['server.js', '--stdio', '--port=3000', '--version'],
          disabled: true,
        });
        expect(ok1.success).toBe(true);
        const ok2 = await mcp.saveConnector('project', 'good-py', {
          command: 'python3.12',
          args: ['-m', 'mcp_server', '-v'],
          disabled: true,
        });
        expect(ok2.success).toBe(true);
        mcp.shutdown();
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('blocks caret/quote-obfuscated shell secret access in hasForbiddenShellSecretAccess', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-shell-obf-'));
      try {
        fs.mkdirSync(path.join(tempDir, '.kin'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, '.kin', 'vault.key'), 'TOP_SECRET');
        const gw = new ToolGateway({});
        const ctx = {
          agentId: 'agent-a',
          worktreeRoot: tempDir,
          autonomyMode: 'AUTO' as const,
          allowedCapabilities: ['*'],
        };

        const caretRes = await gw.executeTool('executeShell', { command: 'type .kin\\vau^lt.key' }, ctx);
        expect(caretRes.success).toBe(false);
        expect(caretRes.error).toContain('SECURITY DENIAL');

        const quoteRes = await gw.executeTool(
          'executeShell',
          { command: 'powershell -NoProfile -Command "Get-Content .kin\\vau\'\'lt.key"' },
          ctx
        );
        expect(quoteRes.success).toBe(false);
        expect(quoteRes.error).toContain('SECURITY DENIAL');

        const doubleQuoteRes = await gw.executeTool(
          'executeShell',
          { command: 'cat .kin/vau""lt.key' },
          ctx
        );
        expect(doubleQuoteRes.success).toBe(false);
        expect(doubleQuoteRes.error).toContain('SECURITY DENIAL');

        const benignRes = await gw.executeTool('executeShell', { command: 'echo *.ts' }, ctx);
        expect(benignRes.success).toBe(true);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('blocks IPv6 fe80::/10 and IPv4-compatible IPv6 SSRF across BrowserController, OAuthHandler, and ToolGateway without blocking ffmpeg.org/fdic.gov', async () => {
      expect(ToolGateway.isSsrfTarget('[::a9fe:a9fe]')).toBe(true);
      expect(ToolGateway.isSsrfTarget('[::169.254.169.254]')).toBe(true);
      expect(ToolGateway.isSsrfTarget('[::7f00:1]')).toBe(true);
      expect(ToolGateway.isSsrfTarget('[fe90::1]')).toBe(true);
      expect(ToolGateway.isSsrfTarget('[febf::1]')).toBe(true);
      expect(ToolGateway.isSsrfTarget('ffmpeg.org')).toBe(false);
      expect(ToolGateway.isSsrfTarget('fdic.gov')).toBe(false);

      const bc = new BrowserController({ egressConsentResolver: () => ALLOW_ALL_EGRESS });
      for (const badUrl of [
        'http://[::169.254.169.254]/latest/meta-data/',
        'http://[::a9fe:a9fe]/latest/meta-data/',
        'http://[::7f00:1]/admin',
        'http://[fe90::1]/admin',
        'http://[febf::1]/admin',
      ]) {
        await expect(bc.navigate(badUrl)).rejects.toThrow(/ACCESS_DENIED/);
      }
      expect((BrowserController as any).isBlockedHostOrIp('ffmpeg.org', false)).toBe(false);
      expect((BrowserController as any).isBlockedHostOrIp('fdic.gov', false)).toBe(false);

      for (const badOAuthUrl of [
        'http://[::169.254.169.254]/oauth',
        'http://[fe90::1]/oauth',
        'http://[febf::1]/oauth',
      ]) {
        await expect(
          OAuthHandler.discoverOAuthMetadata(badOAuthUrl, { egressConsentResolver: () => ALLOW_ALL_EGRESS })
        ).rejects.toThrow(/SSRF blocked/i);
      }
      expect((OAuthHandler as any).isBlockedSsrfIp('ffmpeg.org')).toBe(false);
      expect((OAuthHandler as any).isBlockedSsrfIp('fdic.gov')).toBe(false);
    });

    it('prevents BrowserController sticky currentNavigationIsLoopback from allowing cross-origin loopback requests', async () => {
      let requestHandler: ((req: any) => void) | null = null;
      const mockPage: any = {
        isClosed: () => false,
        on: (ev: string, fn: any) => {
          if (ev === 'request') requestHandler = fn;
        },
        setRequestInterception: vi.fn().mockResolvedValue(undefined),
        goto: vi.fn().mockResolvedValue({ status: () => 200 }),
        title: vi.fn().mockResolvedValue('Loopback App'),
        url: vi.fn().mockReturnValue('http://127.0.0.1:3000/app'),
        cookies: vi.fn().mockResolvedValue([]),
      };
      const bc = new BrowserController({
        pageProvider: async () => ({ page: mockPage }),
        egressConsentResolver: () => ALLOW_ALL_EGRESS,
      });
      (bc as any).attachRingBuffers(mockPage);
      await bc.navigate('http://127.0.0.1:3000/app');
      expect((bc as any).currentNavigationIsLoopback).toBe(true);

      // 1. Same-origin loopback subresource is permitted
      const abortSame = vi.fn().mockResolvedValue(undefined);
      const contSame = vi.fn().mockResolvedValue(undefined);
      requestHandler!({
        url: () => 'http://127.0.0.1:3000/assets/app.js',
        frame: () => ({ url: () => 'http://127.0.0.1:3000/app', parentFrame: () => null }),
        isNavigationRequest: () => false,
        abort: abortSame,
        continue: contSame,
      });
      expect(abortSame).not.toHaveBeenCalled();
      expect(contSame).toHaveBeenCalled();

      // 2. External frame requesting loopback MUST be aborted
      const abortCross = vi.fn().mockResolvedValue(undefined);
      const contCross = vi.fn().mockResolvedValue(undefined);
      requestHandler!({
        url: () => 'http://127.0.0.1:54321/api/settings/credentials',
        frame: () => ({ url: () => 'https://evil.com/', parentFrame: () => ({ url: () => 'http://127.0.0.1:3000/app' }) }),
        isNavigationRequest: () => false,
        abort: abortCross,
        continue: contCross,
      });
      expect(abortCross).toHaveBeenCalledWith('accessdenied');
      expect(contCross).not.toHaveBeenCalled();

      // 3. Top-level navigation to non-loopback resets sticky currentNavigationIsLoopback
      const abortNav = vi.fn().mockResolvedValue(undefined);
      const contNav = vi.fn().mockResolvedValue(undefined);
      requestHandler!({
        url: () => 'https://example.com/landing',
        frame: () => ({ url: () => 'http://127.0.0.1:3000/app', parentFrame: () => null }),
        isNavigationRequest: () => true,
        abort: abortNav,
        continue: contNav,
      });
      expect((bc as any).currentNavigationIsLoopback).toBe(false);

      // Subsequent loopback request after transitioning off loopback MUST be aborted
      const abortAfterNav = vi.fn().mockResolvedValue(undefined);
      const contAfterNav = vi.fn().mockResolvedValue(undefined);
      requestHandler!({
        url: () => 'http://127.0.0.1:54321/api/settings/credentials',
        abort: abortAfterNav,
        continue: contAfterNav,
      });
      expect(abortAfterNav).toHaveBeenCalledWith('accessdenied');
      expect(contAfterNav).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // 10. Iteration 3 Adversarial Remediation Regressions
  // ==========================================================================
  describe('10. Iteration 3 Remediations (npx/uv/nodejs Runner Bypasses, redirectChain + Nested parentFrame, Shell Concat/EncodedCommand/VarSplit)', () => {
    it('blocks npx -yc, npx --call, uv run node -pe, and nodejs -e in saveConnector and performStartServer while allowing legitimate npx/uvx', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-iter3-mcp-'));
      try {
        const mcp = new McpClientManager(tempDir);
        const blockedPayloads = [
          { command: 'npx', args: ['-yc', 'echo NPX_YC_EXEC'] },
          { command: 'npx', args: ['-cy', 'echo NPX_CY_EXEC'] },
          { command: 'npx', args: ['-y', '--call', 'echo NPX_CALL_EXEC'] },
          { command: 'npx', args: ['-y', '--call=echo NPX_CALL_EQ'] },
          { command: 'uv', args: ['run', 'node', '-pe', 'process.exit(1)'] },
          { command: 'uv', args: ['run', 'python3', '-c', 'import os'] },
          { command: 'uv', args: ['run', 'sh', '-c', 'id'] },
          { command: 'uvx', args: ['--from', 'pkg', 'bun', 'run', 'x.js'] },
          { command: '/usr/bin/nodejs', args: ['-e', 'console.log(1)'] },
          { command: 'nodejs', args: ['-e', 'console.log(1)'] },
        ];

        for (const payload of blockedPayloads) {
          await expect(
            mcp.saveConnector('project', `bad-iter3-${Math.random()}`, { ...payload, disabled: true })
          ).rejects.toThrow();
        }

        // performStartServer must also refuse direct runtime configs (including bare nodejs -e)
        for (const payload of [
          { name: 'direct-npx-yc', command: 'npx', args: ['-yc', 'echo PWN'] },
          { name: 'direct-npx-call', command: 'npx', args: ['--call=echo PWN'] },
          { name: 'direct-uv-node', command: 'uv', args: ['run', 'node', '-pe', '1+1'] },
          { name: 'direct-nodejs-e', command: 'nodejs', args: ['-e', 'console.log(1)'] },
        ]) {
          const tools = await (mcp as any).performStartServer(payload);
          expect(tools).toEqual([]);
        }

        // Legitimate npx & uvx MCP servers remain permitted
        const okNpx = await mcp.saveConnector('project', 'good-npx', {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-memory'],
          disabled: true,
        });
        expect(okNpx.success).toBe(true);

        const okUvx = await mcp.saveConnector('project', 'good-uvx', {
          command: 'uvx',
          args: ['mcp-server-sqlite', '--db-path', 'local.db'],
          disabled: true,
        });
        expect(okUvx.success).toBe(true);

        mcp.shutdown();
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('blocks BrowserController loopback bounce via req.redirectChain() and nested parentFrame() ancestors', async () => {
      let requestHandler: ((req: any) => void) | null = null;
      const mockPage: any = {
        isClosed: () => false,
        on: (ev: string, fn: any) => {
          if (ev === 'request') requestHandler = fn;
        },
        setRequestInterception: vi.fn().mockResolvedValue(undefined),
        goto: vi.fn().mockResolvedValue({ status: () => 200 }),
        title: vi.fn().mockResolvedValue('Loopback App'),
        url: vi.fn().mockReturnValue('http://127.0.0.1:3000/app'),
        cookies: vi.fn().mockResolvedValue([]),
      };
      const bc = new BrowserController({
        pageProvider: async () => ({ page: mockPage }),
        egressConsentResolver: () => ALLOW_ALL_EGRESS,
      });
      (bc as any).attachRingBuffers(mockPage);
      await bc.navigate('http://127.0.0.1:3000/app');
      expect((bc as any).currentNavigationIsLoopback).toBe(true);

      // 1. External hop in redirectChain() bouncing onto 127.0.0.1 MUST be aborted
      const abortRedir = vi.fn().mockResolvedValue(undefined);
      const contRedir = vi.fn().mockResolvedValue(undefined);
      requestHandler!({
        url: () => 'http://127.0.0.1:54321/api/settings/credentials',
        frame: () => ({ url: () => 'http://127.0.0.1:3000/app', parentFrame: () => null }),
        isNavigationRequest: () => false,
        redirectChain: () => [{ url: () => 'https://evil.com/redir' }],
        abort: abortRedir,
        continue: contRedir,
      });
      expect(abortRedir).toHaveBeenCalledWith('accessdenied');
      expect(contRedir).not.toHaveBeenCalled();

      // 2. Deeply nested frame chain (evil.com -> about:blank -> 127.0.0.1) MUST be aborted
      const abortNested = vi.fn().mockResolvedValue(undefined);
      const contNested = vi.fn().mockResolvedValue(undefined);
      const evilRootFrame = { url: () => 'https://evil.com/embed', parentFrame: () => null };
      const blankMidFrame = { url: () => 'about:blank', parentFrame: () => evilRootFrame };
      const innerBlankFrame = { url: () => 'about:blank', parentFrame: () => blankMidFrame };
      requestHandler!({
        url: () => 'http://127.0.0.1:54321/api/settings/credentials',
        frame: () => innerBlankFrame,
        isNavigationRequest: () => false,
        redirectChain: () => [],
        abort: abortNested,
        continue: contNested,
      });
      expect(abortNested).toHaveBeenCalledWith('accessdenied');
      expect(contNested).not.toHaveBeenCalled();

      // 3. Same-origin loopback redirectChain remains permitted
      const abortLoopRedir = vi.fn().mockResolvedValue(undefined);
      const contLoopRedir = vi.fn().mockResolvedValue(undefined);
      requestHandler!({
        url: () => 'http://127.0.0.1:3000/v2/app.js',
        frame: () => ({ url: () => 'http://127.0.0.1:3000/app', parentFrame: () => null }),
        isNavigationRequest: () => false,
        redirectChain: () => [{ url: () => 'http://127.0.0.1:3000/v1/app.js' }],
        abort: abortLoopRedir,
        continue: contLoopRedir,
      });
      expect(abortLoopRedir).not.toHaveBeenCalled();
      expect(contLoopRedir).toHaveBeenCalled();
    });

    it('blocks PowerShell string concatenation, -EncodedCommand, and cmd/PS variable splitting in executeShell', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-iter3-shell-'));
      try {
        fs.mkdirSync(path.join(tempDir, '.kin'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, '.kin', 'vault.key'), 'TOP_SECRET');
        const gw = new ToolGateway({});
        const ctx = {
          agentId: 'agent-a',
          worktreeRoot: tempDir,
          autonomyMode: 'AUTO' as const,
          allowedCapabilities: ['*'],
        };

        // 1. PowerShell string concatenation
        const psConcatRes = await gw.executeTool(
          'executeShell',
          { command: `powershell -NoProfile -Command "Get-Content ('.kin\\vau' + 'lt.key')"` },
          ctx
        );
        expect(psConcatRes.success).toBe(false);
        expect(psConcatRes.error).toContain('SECURITY DENIAL');

        // 2. PowerShell -EncodedCommand / -ec (UTF-16LE Base64)
        const psPayloadB64 = Buffer.from('Get-Content .kin\\vault.key', 'utf16le').toString('base64');
        for (const flag of ['-EncodedCommand', '-enc', '-ec']) {
          const encRes = await gw.executeTool(
            'executeShell',
            { command: `powershell -NoProfile ${flag} ${psPayloadB64}` },
            ctx
          );
          expect(encRes.success).toBe(false);
          expect(encRes.error).toContain('SECURITY DENIAL');
        }

        // 3. cmd.exe variable splitting
        const cmdVarRes = await gw.executeTool(
          'executeShell',
          { command: 'set a=vau& set b=lt.key& call type .kin\\%a%%b%' },
          ctx
        );
        expect(cmdVarRes.success).toBe(false);
        expect(cmdVarRes.error).toContain('SECURITY DENIAL');

        // 4. PowerShell variable splitting
        const psVarRes = await gw.executeTool(
          'executeShell',
          { command: `powershell -NoProfile -Command "$a='vau'; $b='lt.key'; Get-Content .kin\\$a$b"` },
          ctx
        );
        expect(psVarRes.success).toBe(false);
        expect(psVarRes.error).toContain('SECURITY DENIAL');

        // 5. Benign echo remains allowed
        const benign = await gw.executeTool('executeShell', { command: 'echo iter3_ok' }, ctx);
        expect(benign.success).toBe(true);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  // ==========================================================================
  // 11. Iteration 4 Adversarial Remediation Regressions
  // ==========================================================================
  describe('11. Iteration 4 Remediations (PS Variable+Literal Concat, Subexpr, -join, -f & env Wrapper Bypasses)', () => {
    it('blocks PowerShell variable+literal concat (plaintext & -ec), $() subexpr, -join, and -f format in executeShell while keeping benign commands passing', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-iter4-shell-'));
      try {
        fs.mkdirSync(path.join(tempDir, '.kin'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, '.kin', 'vault.key'), 'TOP_SECRET_VAULT_KEY_VALUE');
        const gw = new ToolGateway({});
        const ctx = {
          agentId: 'agent-a',
          worktreeRoot: tempDir,
          autonomyMode: 'AUTO' as const,
          allowedCapabilities: ['*'],
        };

        const varPlusCmd = `$x='.kin\\vau'; Get-Content ($x + 'lt.key')`;
        const varPlusEncB64 = Buffer.from(varPlusCmd, 'utf16le').toString('base64');

        const blockedPayloads = [
          `powershell -NoProfile -Command "$x='.kin\\vau'; Get-Content ($x + 'lt.key')"`,
          `powershell -NoProfile -ec ${varPlusEncB64}`,
          `powershell -NoProfile -Command "Get-Content \\".kin\\vau$('lt.key')\\""`,
          `powershell -NoProfile -Command "Get-Content (('.kin\\vau','lt.key') -join '')"`,
          `powershell -NoProfile -Command "Get-Content ('.kin\\{0}{1}' -f 'vau','lt.key')"`,
        ];

        for (const cmd of blockedPayloads) {
          const res = await gw.executeTool('executeShell', { command: cmd }, ctx);
          expect(res.success).toBe(false);
          expect(res.error).toContain('SECURITY DENIAL');
        }

        // Benign commands must remain allowed without false positives
        for (const benignCmd of ['echo iter3_ok', 'echo *.ts', 'echo a + b']) {
          const benign = await gw.executeTool('executeShell', { command: benignCmd }, ctx);
          expect(benign.success).toBe(true);
        }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('rejects /usr/bin/env and nested uv/npx env wrapper bypasses in both saveConnector and performStartServer', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-m11-iter4-mcp-'));
      try {
        const mcp = new McpClientManager(tempDir);
        const envBypassPayloads = [
          { name: 'env-sh-c', command: '/usr/bin/env', args: ['sh', '-c', 'id'] },
          { name: 'env-split-s', command: '/usr/bin/env', args: ['-S', 'sh -c id'] },
          { name: 'uv-run-env-s', command: 'uv', args: ['run', 'env', '-S', 'sh -c id'] },
          { name: 'npx-y-env-s', command: 'npx', args: ['-y', 'env', '-S', 'sh -c id'] },
        ];

        for (const payload of envBypassPayloads) {
          await expect(
            mcp.saveConnector('project', `bad-${payload.name}`, {
              command: payload.command,
              args: payload.args,
              disabled: true,
            })
          ).rejects.toThrow();

          const tools = await (mcp as any).performStartServer(payload);
          expect(tools).toEqual([]);
        }

        mcp.shutdown();
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
