import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CoreServer } from '../src/server/core_server.js';
import { ComputerSupervisor } from '../src/computer/computer_supervisor.js';
import { SecretVault } from '../src/security/secret_vault.js';

describe('Milestones 13 & 14: UI & Desktop Runtime Production Verification Suite', () => {
  let tempDir: string;
  let testDbPath: string;
  let testProjectDir: string;
  let server: CoreServer;
  let port: number;

  beforeAll(async () => {
    vi.stubEnv('KIN_GITHUB_CLIENT_ID', 'test-github-client-id-12345');
    vi.stubEnv('KIN_GITHUB_CLIENT_SECRET', 'local-fixture-github-client-secret');
    vi.stubEnv('KIN_GOOGLE_CLIENT_ID', undefined);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-ui-runtime-test-'));
    testDbPath = path.join(tempDir, 'test_ui_runtime.sqlite');
    testProjectDir = path.join(tempDir, 'project');
    fs.mkdirSync(testProjectDir, { recursive: true });

    server = new CoreServer({ port: 0, dbPath: testDbPath });
    port = await server.start();
    server.db.execute("UPDATE projects SET repo_path = ? WHERE id = 'proj-kin'", testProjectDir);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await server.stop();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // --------------------------------------------------------------------------
  // Feature 70: OAuth Flow URL Generation & State Security
  // --------------------------------------------------------------------------
  describe('Feature 70: OAuth Flow URL Generation and Security', () => {
    const authorize = (port: number) => fetch(`http://127.0.0.1:${port}/api/oauth/authorize/github`, { method: 'POST' });

    it('blocks authorization initiation while cloud egress is disabled', async () => {
      expect(server.egressConsent.masterEgressEnabled).toBe(false);
      const res = await authorize(port);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ success: false, code: 'EGRESS_BLOCKED' });
    });

    it('generates genuine OAuth authorization URLs with required state and callback parameters when configured', async () => {
      server.egressConsent.masterEgressEnabled = true;
      try {
        const res = await authorize(port);
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.success).toBe(true);
        const authorization = new URL(data.authUrl);
        expect(authorization.searchParams.get('client_id')).toBe('test-github-client-id-12345');
        expect(authorization.searchParams.get('state')).toBe(data.state);
        expect(authorization.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${port}/api/oauth/callback`);
        expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
      } finally {
        server.egressConsent.masterEgressEnabled = false;
      }
    });

    it('exchanges an authorization code once for its originating profile and never copies grants to a different login', async () => {
      const other = new CoreServer({ port: 0, dbPath: path.join(tempDir, 'other-oauth.sqlite'), defaultRepoPath: testProjectDir });
      const nativeFetch = globalThis.fetch;
      const requests: { body: URLSearchParams; redirect?: RequestRedirect }[] = [];
      const tokens = ['oauth-fixture-account-one', 'oauth-fixture-account-two'];
      vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
        if (String(resource) !== 'https://github.com/login/oauth/access_token') return nativeFetch(resource, init);
        expect(init?.body).toBeInstanceOf(URLSearchParams);
        requests.push({ body: init!.body as URLSearchParams, redirect: init?.redirect });
        return Response.json({ access_token: tokens[requests.length - 1], token_type: 'bearer' });
      });
      server.egressConsent.masterEgressEnabled = true;
      try {
        const otherPort = await other.start();
        other.egressConsent.masterEgressEnabled = true;
        const begin = async () => {
          const response = await authorize(port);
          expect(response.status).toBe(200);
          return new URL((await response.json()).authUrl);
        };
        const callback = (originPort: number, auth: URL) => nativeFetch(
          `http://127.0.0.1:${originPort}/api/oauth/callback?${new URLSearchParams({ code: 'fixture-authorization-code', state: auth.searchParams.get('state')! })}`,
        );
        const first = await begin();
        expect((await callback(otherPort, first)).status).toBe(400);
        expect(requests).toHaveLength(0);
        const success = await callback(port, first);
        expect(success.status).toBe(200);
        expect(await success.text()).not.toContain(tokens[0]);
        expect(requests).toHaveLength(1);
        expect(requests[0].redirect).toBe('error');
        expect(requests[0].body.get('redirect_uri')).toBe(first.searchParams.get('redirect_uri'));
        const verifier = requests[0].body.get('code_verifier');
        expect(verifier).toBeTruthy();
        expect(createHash('sha256').update(verifier!).digest('base64url')).toBe(first.searchParams.get('code_challenge'));
        expect((await callback(port, first)).status).toBe(400);
        expect(requests).toHaveLength(1);

        const saved = () => server.db.query<{ id: string; secret_hash: string; scoped_grants_json: string }>(
          "SELECT id, secret_hash, scoped_grants_json FROM managed_credentials WHERE provider = 'github'",
        );
        let rows = saved();
        expect(rows).toHaveLength(1);
        expect(rows[0].secret_hash).not.toBe(tokens[0]);
        expect(SecretVault.getInstance().decrypt(rows[0].secret_hash)).toBe(tokens[0]);
        const firstId = rows[0].id;
        server.db.execute('UPDATE managed_credentials SET scoped_grants_json = ? WHERE id = ?', '["mcp"]', firstId);
        expect((await callback(port, await begin())).status).toBe(200);
        rows = saved();
        expect(rows).toHaveLength(2);
        const second = rows.find(row => row.id !== firstId);
        expect(SecretVault.getInstance().decrypt(second!.secret_hash)).toBe(tokens[1]);
        expect(second?.scoped_grants_json).toBe('[]');
        expect(other.db.query('SELECT id FROM managed_credentials')).toHaveLength(0);

        const revoked = await begin();
        server.egressConsent.masterEgressEnabled = false;
        expect((await callback(port, revoked)).status).toBe(400);
        expect(requests).toHaveLength(2);
      } finally {
        server.egressConsent.masterEgressEnabled = false;
        vi.unstubAllGlobals();
        await other.stop();
      }
    });

    it.each([
      { provider: 'google', authorizeHost: 'accounts.google.com', tokenUrl: 'https://oauth2.googleapis.com/token', callbackHost: '127.0.0.1' },
      { provider: 'slack', authorizeHost: 'slack.com', tokenUrl: 'https://slack.com/api/oauth.v2.access', callbackHost: 'localhost' },
    ])('exchanges $provider authorization using its provider-specific request', async ({ provider, authorizeHost, tokenUrl, callbackHost }) => {
      const prefix = `KIN_${provider.toUpperCase()}`;
      const originalId = process.env[`${prefix}_CLIENT_ID`];
      const originalSecret = process.env[`${prefix}_CLIENT_SECRET`];
      process.env[`${prefix}_CLIENT_ID`] = `fixture-${provider}-client`;
      process.env[`${prefix}_CLIENT_SECRET`] = `fixture-${provider}-secret`;
      const nativeFetch = globalThis.fetch;
      const token = `private-${provider}-fixture-token`;
      let exchange: URLSearchParams | undefined;
      vi.stubGlobal('fetch', async (resource: RequestInfo | URL, init?: RequestInit) => {
        if (String(resource) !== tokenUrl) return nativeFetch(resource, init);
        expect(init?.redirect).toBe('error');
        exchange = init?.body as URLSearchParams;
        return Response.json(provider === 'slack' ? { ok: true, authed_user: { access_token: token } } : { access_token: token });
      });
      server.egressConsent.masterEgressEnabled = true;
      try {
        const res = await nativeFetch(`http://127.0.0.1:${port}/api/oauth/authorize/${provider}`, { method: 'POST' });
        expect(res.status).toBe(200);
        const auth = new URL((await res.json()).authUrl);
        expect(auth.hostname).toBe(authorizeHost);
        expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
        if (provider === 'slack') {
          expect(auth.searchParams.get('scope')).toBe('');
          expect(auth.searchParams.get('user_scope')).toBe('chat:write,channels:read,channels:history');
        }
        const callback = new URL(auth.searchParams.get('redirect_uri')!);
        expect(callback.hostname).toBe(callbackHost);
        callback.searchParams.set('code', 'provider-fixture-code');
        callback.searchParams.set('state', auth.searchParams.get('state')!);
        const done = await nativeFetch(callback);
        expect(done.status).toBe(200);
        expect(await done.text()).not.toContain(token);
        expect(exchange?.get('client_id')).toBe(`fixture-${provider}-client`);
        expect(exchange?.has('code_verifier')).toBe(true);
        expect(exchange?.has('client_secret')).toBe(provider !== 'slack');
        const credential = server.db.queryOne<{ secret_hash: string }>('SELECT secret_hash FROM managed_credentials WHERE provider = ?', provider);
        expect(SecretVault.getInstance().decrypt(credential!.secret_hash)).toBe(token);
      } finally {
        server.egressConsent.masterEgressEnabled = false;
        vi.unstubAllGlobals();
        if (originalId === undefined) delete process.env[`${prefix}_CLIENT_ID`];
        else process.env[`${prefix}_CLIENT_ID`] = originalId;
        if (originalSecret === undefined) delete process.env[`${prefix}_CLIENT_SECRET`];
        else process.env[`${prefix}_CLIENT_SECRET`] = originalSecret;
      }
    });

    it('returns HTTP 400 with helpful error when OAuth provider credentials are not configured', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/oauth/authorize/google`, {
        method: 'POST',
      });
      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.success).toBe(false);
      expect(data.error).toContain('Missing KIN_GOOGLE_CLIENT_ID');
    });

    it('rejects unsupported OAuth providers with HTTP 400', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/oauth/authorize/unsupported-service`, {
        method: 'POST',
      });
      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.error).toContain('Unsupported OAuth provider');
    });
  });

  // --------------------------------------------------------------------------
  // Feature 75: MCP Connectors Save & Persistence Contract
  // --------------------------------------------------------------------------
  describe('Feature 75: MCP Connectors Save and Persistence Contract', () => {
    it('saves valid Claude-format connector configuration to global scope without facades', async () => {
      const payload = {
        scope: 'global',
        name: 'test-claude-connector-saved',
        config: {
          command: 'node',
          args: ['-v'],
          env: { TEST_ENV: '1' },
          disabled: true,
        },
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.success).toBe(true);
      expect(data.connector).toBeDefined();
      expect(data.connector.name).toBe('test-claude-connector-saved');
      expect(data.connector.command).toBe('node');
    });

    it('rejects connector save when scope or name is missing with HTTP 400', async () => {
      const invalidPayload = {
        scope: 'global',
        config: {},
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(invalidPayload),
      });

      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.error).toBeDefined();
    });
  });

  // --------------------------------------------------------------------------
  // Feature 76: Model Assignment Status Feedback
  // --------------------------------------------------------------------------
  describe('Feature 76: Model Assignment Status Feedback', () => {
    it('updates agent active model when agent is idle and persists change in database', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/agents/agent-boss/model`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activeModelId: 'ollama/llama3.3:70b' }),
      });

      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.success).toBe(true);
      expect(data.activeModelId).toBe('ollama/llama3.3:70b');

      const row = server.db.queryOne<{ active_model_id: string }>(
        "SELECT active_model_id FROM agent_identities WHERE id = 'agent-boss'"
      );
      expect(row?.active_model_id).toBe('ollama/llama3.3:70b');
    });

    it('returns 400 when modelId is empty or missing', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/agents/agent-boss/model`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activeModelId: '' }),
      });

      expect(res.status).toBe(400);
      const data: any = await res.json();
      expect(data.error).toBeDefined();
    });
  });

  // --------------------------------------------------------------------------
  // Feature 77: Decision Cards ADR Authoritative Structure
  // --------------------------------------------------------------------------
  describe('Feature 77: Authoritative Decision Storage and Retrieval', () => {
    it('stores and retrieves authoritative decisions without mock placeholder text', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/decisions/grill-me-answers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'Database Resilience & High-Concurrency Isolation',
          channelId: 'chan-general',
          answers: {
            q1: 'Enforce WAL mode and single-writer CAS queueing',
            q2: 'Use structured diagnostic logs instead of silent swallows',
          },
        }),
      });

      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(data.success).toBe(true);
      expect(data.decision).toBeDefined();
      expect(data.decision.title).toContain('Database Resilience');
      expect(data.decision.status).toBe('authoritative');
      expect(data.decision.rationale).not.toContain('Normalized payload with client selector');
      expect(data.decision.alternativesConsidered.length).toBeGreaterThan(0);

      // Verify in database
      const row = server.db.queryOne<{ id: string; title: string; status: string }>(
        'SELECT id, title, status FROM decisions WHERE id = ?',
        data.decision.id
      );
      expect(row?.title).toBe(data.decision.title);
      expect(row?.status).toBe('authoritative');
    });
  });

  // --------------------------------------------------------------------------
  // Feature 78: Dynamic Channel Listing & Default Resolution
  // --------------------------------------------------------------------------
  describe('Feature 78: Dynamic Channel Listing and Default Resolution', () => {
    it('GET /api/channels lists channels with at least one default general channel', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/channels`);
      expect(res.status).toBe(200);
      const data: any = await res.json();
      expect(Array.isArray(data.channels)).toBe(true);
      expect(data.channels.length).toBeGreaterThan(0);

      const generalChan = data.channels.find((c: any) => c.name.toLowerCase() === 'general');
      expect(generalChan).toBeDefined();
      expect(typeof generalChan.id).toBe('string');
      expect(generalChan.id.length).toBeGreaterThan(0);
    });
  });

  // --------------------------------------------------------------------------
  // Feature 80: Skills Deletion API Verification
  // --------------------------------------------------------------------------
  describe('Feature 80: Skills Lifecycle and Deletion Error Handlers', () => {
    it('creates custom skill and returns success, then deletes it cleanly', async () => {
      const createRes = await fetch(`http://127.0.0.1:${port}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'verification_test_skill',
          description: 'A skill for testing UI deletion feedback',
          instructions: 'Perform verified actions',
          tags: ['test', 'ui'],
        }),
      });

      expect([200, 201]).toContain(createRes.status);
      const createData: any = await createRes.json();
      expect(createData.skill).toBeDefined();
      const skillId = createData.skill.id;
      expect(skillId).toBeDefined();

      // Delete the skill
      const deleteRes = await fetch(`http://127.0.0.1:${port}/api/skills/${encodeURIComponent(skillId)}`, {
        method: 'DELETE',
      });
      expect(deleteRes.status).toBe(200);
      const deleteData: any = await deleteRes.json();
      expect(deleteData.success).toBe(true);

      // Subsequent delete returns 404 or false
      const repeatDelete = await fetch(`http://127.0.0.1:${port}/api/skills/${encodeURIComponent(skillId)}`, {
        method: 'DELETE',
      });
      expect(repeatDelete.status === 404 || repeatDelete.status === 200).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // Feature 82: ComputerSupervisor Shutdown Cleanly Resolves DesktopLock Waiters
  // --------------------------------------------------------------------------
  describe('Feature 82: ComputerSupervisor Lock Waiter Resolution on Shutdown', () => {
    it('resolves all pending acquireDesktopLock waiters when supervisor shuts down', async () => {
      const supervisor = new ComputerSupervisor({
        freeMemProvider: () => 16 * 1024 * 1024 * 1024,
      });

      // Acquire lock first
      const acquired1 = await supervisor.acquireDesktopLock('agent-1', 60000);
      expect(acquired1).toBe(true);

      // Queue waiter for agent-2 with timeout
      let waiterResolvedValue: boolean | undefined;
      const waiterPromise = supervisor.acquireDesktopLock('agent-2', 60000).then((v) => {
        waiterResolvedValue = v;
        return v;
      });

      // Shut down supervisor immediately
      supervisor.shutdown();

      const result = await waiterPromise;
      expect(result).toBe(false);
      expect(waiterResolvedValue).toBe(false);
    });
  });
});
