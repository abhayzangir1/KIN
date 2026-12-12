import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as http from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { CoreServer } from '../src/server/core_server.js';
import { SecretVault } from '../src/security/secret_vault.js';
import { credentialMonthStart } from '../src/domain/credential_quota.js';

describe('POST /api/system/ollama/pull', () => {
  let server: CoreServer;
  let port: number;
  let ollama: http.Server;
  let requests: string[];
  let receivedBody: unknown;
  let pullResponse: (res: http.ServerResponse) => void;
  let chatResponse: (res: http.ServerResponse) => void;
  let tags: Array<{ name: string }>;
  let modelDetails: Map<string, object>;

  beforeAll(async () => {
    ollama = http.createServer((req, res) => {
      requests.push(req.url ?? '');
      if (req.method === 'POST' && req.url === '/api/pull') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          receivedBody = JSON.parse(Buffer.concat(chunks).toString());
          pullResponse(res);
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/chat') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          receivedBody = JSON.parse(Buffer.concat(chunks).toString());
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          chatResponse(res);
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/show') {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const { model } = JSON.parse(Buffer.concat(chunks).toString());
          const details = modelDetails.get(model);
          res.writeHead(details ? 200 : 404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(details ?? { error: 'No details for this model' }));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: tags }));
        return;
      }
      res.writeHead(404).end();
    });
    await once(ollama.listen(0, '127.0.0.1'), 'listening');
    vi.stubEnv('OLLAMA_HOST', `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`);
    vi.stubEnv('KIN_ISOLATE_OLLAMA', 'false');
    requests = [];
    tags = [{ name: 'qwen2.5-coder:7b' }];
    modelDetails = new Map([['qwen2.5-coder:7b', { capabilities: ['completion'] }]]);
    server = new CoreServer({ port: 0, dbPath: ':memory:' });
    port = await server.start();
  });

  afterAll(async () => {
    await server?.stop();
    if (ollama?.listening) await once(ollama.close(), 'close');
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    server.egressConsent.masterEgressEnabled = false;
    requests = [];
    receivedBody = null;
    tags = [{ name: 'qwen2.5-coder:7b' }];
    modelDetails = new Map([['qwen2.5-coder:7b', { capabilities: ['completion'] }]]);
    pullResponse = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'success' }));
    };
    chatResponse = (res) => res.end(`${JSON.stringify({ message: { content: 'Local fixture reply' }, done: true })}\n`);
  });

  function pull(model?: string): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/api/system/ollama/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    });
  }

  it('rejects missing and invalid model names before attempting a pull', async () => {
    for (const model of [undefined, '', '   ', 'model name with spaces', 'a'.repeat(129), 'model?query=1']) {
      const res = await pull(model);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: expect.any(String) });
    }
    expect(requests).toEqual([]);
  });

  it('blocks a registry-triggering pull even when the Ollama daemon is local', async () => {
    const res = await pull('qwen2.5-coder:7b');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, code: 'EGRESS_BLOCKED' });
    expect(requests).toEqual([]);
  });

  function invokeLocal(modelId = 'ollama/qwen2.5-coder:7b'): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/api/system/model/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId,
        messages: [{ role: 'user', content: 'local request' }],
      }),
    });
  }

  it('runs an installed local model with cloud consent still disabled', async () => {
    const res = await invokeLocal();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ content: 'Local fixture reply', provider: 'ollama' });
    expect(requests).toEqual(['/api/tags', '/api/chat']);
  });

  it('reports the same installed tag in the project API and at inference time', async () => {
    const boss = server.agentRepo.getIdentity('agent-boss')!;
    const installed = 'qwen2.5-coder:7b';
    const alias = `ollama:registry.ollama.ai/library/${installed}`;
    const similar = `ollama/${installed}-instruct`;
    const fetchBoss = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/projects/proj-kin/agents`);
      expect(res.status).toBe(200);
      const data = await res.json();
      return data.agents.find((agent: { id: string }) => agent.id === boss.id);
    };
    try {
      server.agentRepo.updateAgentModelConfig(boss.id, alias);
      expect(await fetchBoss()).toMatchObject({ modelAvailable: true, modelStatus: 'ready' });
      expect(await (await invokeLocal(alias)).json()).toMatchObject({ provider: 'ollama', content: 'Local fixture reply' });
      expect(receivedBody).toMatchObject({ model: installed });

      server.agentRepo.updateAgentModelConfig(boss.id, similar);
      expect(await fetchBoss()).toMatchObject({ modelAvailable: false, modelStatus: 'unconfigured' });
      requests = [];
      expect(await (await invokeLocal(similar)).json()).toMatchObject({ isError: true });
      expect(requests).toEqual(['/api/tags']);
    } finally {
      server.agentRepo.updateAgentModelConfig(boss.id, boss.activeModelId, boss.fallbackModelId);
    }
  });

  it('runs the agent definition model when the saved model is inherited', async () => {
    const boss = server.agentRepo.getIdentity('agent-boss')!;
    const definition = server.agentRepo.getDefinition(boss.definitionId)!;
    const db = server.getDatabase();
    const modelId = 'ollama/qwen2.5-coder:7b';
    const base = `http://127.0.0.1:${port}`;
    const setDefault = (id: string) => db.execute('UPDATE agent_definitions SET default_model_id = ? WHERE id = ?', id, definition.id);
    const read = async (route: string) => {
      const response = await fetch(`${base}${route}`);
      expect(response.status).toBe(200);
      return response.json();
    };
    const findBoss = (agents: Array<{ id: string }>) => agents.find(agent => agent.id === boss.id);
    try {
      server.agentRepo.updateAgentModelConfig(boss.id, 'inherit');
      setDefault(modelId);
      const state = await read('/api/state');
      const channel = state.channels.find((channel: { name: string }) => channel.name === 'general');
      expect(channel).toBeDefined();
      const channelRoute = `/api/channels/${channel.id}`;
      const projectRoute = `/api/projects/${boss.projectId}/agents`;
      for (const agents of [state.agents, (await read(projectRoute)).agents, (await read(`${channelRoute}/members`)).members]) {
        expect(findBoss(agents)).toMatchObject({ activeModelId: 'inherit', effectiveModelId: modelId, modelAvailable: true, modelStatus: 'ready' });
      }

      const post = (content: string) => fetch(`${base}${channelRoute}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      const posted = await post('@Boss Reply to this inheritance check.');
      expect(posted.status).toBe(201);
      const { message } = await posted.json();
      await expect.poll(() => db.queryOne('SELECT state, model_id FROM agent_runs WHERE trigger_message_id = ?', message.id),
        { timeout: 5000 }).toEqual({ state: 'completed', model_id: modelId });
      expect(receivedBody).toMatchObject({ model: 'qwen2.5-coder:7b' });
      expect(server.agentRepo.getIdentity(boss.id)?.activeModelId).toBe('inherit');

      const sideQuery = await post('/btw What is the fixture reply?');
      expect(sideQuery.status).toBe(201);
      expect(await sideQuery.json()).toMatchObject({ sideQuery: true });
      await expect.poll(() => server.channelService.getMessages(channel.id, 10).find(entry =>
        entry.senderId === boss.id && entry.content.includes('[Side Query / BTW]'),
      )?.content, { timeout: 4000 }).toContain('Local fixture reply');
      expect(receivedBody).toMatchObject({ model: 'qwen2.5-coder:7b' });

      setDefault('inherit');
      expect(findBoss((await read(projectRoute)).agents)).toMatchObject({ effectiveModelId: null, modelAvailable: false, modelStatus: 'unconfigured' });
      requests = [];
      expect(await server.modelGateway.invoke({ modelId: 'inherit', messages: [] })).toMatchObject({ isError: true, provider: 'unconfigured' });
      const unconfigured = await post('@Boss This needs a configured model.');
      expect(unconfigured.status).toBe(201);
      const { message: unconfiguredMessage } = await unconfigured.json();
      await expect.poll(() => db.queryOne('SELECT state, model_id FROM agent_runs WHERE trigger_message_id = ?', unconfiguredMessage.id),
        { timeout: 5000 }).toEqual({ state: 'failed', model_id: '' });
      expect(requests.some(route => route === '/api/chat')).toBe(false);
    } finally {
      setDefault(definition.defaultModelId);
      server.agentRepo.updateAgentModelConfig(boss.id, boss.activeModelId, boss.fallbackModelId);
    }
  });

  it('reports prompt policy and agent credential access without sending a readiness probe', async () => {
    const boss = server.agentRepo.getIdentity('agent-boss')!;
    const db = server.getDatabase();
    const modelId = 'openai/fixture';
    const credentialId = 'fixture-hosted-readiness';
    const otherCredentialId = 'fixture-other-endpoint';
    const key = 'fixture-readiness-key';
    const requestsToProvider: Array<{ authorization?: string; model?: string }> = [];
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requestsToProvider.push({ authorization: req.headers.authorization, model: body.model });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Scoped fixture reply' } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }));
    });
    await once(upstream.listen(0, '127.0.0.1'), 'listening');
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const project = `http://127.0.0.1:${port}/api/projects/${boss.projectId}/agents`;
    const readAgents = async (availableOnly = false) => {
      const response = await fetch(project + (availableOnly ? '?availableOnly=1' : ''));
      expect(response.status).toBe(200);
      return (await response.json()).agents;
    };
    const readBoss = async () => (await readAgents()).find((agent: { id: string }) => agent.id === boss.id);
    const invoke = () => server.modelGateway.invoke({
      modelId, callerAgentId: boss.id, disableFallback: true, messages: [{ role: 'user', content: 'Fixture prompt' }],
    });
    const previousConsent = { ...server.egressConsent };
    try {
      server.agentRepo.updateAgentModelConfig(boss.id, modelId);
      db.execute(`INSERT INTO managed_credentials
        (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
        VALUES (?, 'openai', 'fixture-readiness', ?, 'fixture', ?, ?, 10, 0, 1, 1, 1)`,
        credentialId, SecretVault.getInstance().encrypt(key), createHash('sha256').update(key).digest('hex'), JSON.stringify([boss.id]));

      expect(await readBoss()).toMatchObject({ effectiveModelId: modelId, modelStatus: 'egress_blocked', modelAvailable: false });
      expect(await invoke()).toMatchObject({ isError: true, content: expect.stringContaining('EGRESS_BLOCKED') });
      server.egressConsent.masterEgressEnabled = true;
      server.egressConsent.allowPrompts = false;
      expect(await readBoss()).toMatchObject({ modelStatus: 'egress_blocked', modelAvailable: false });
      expect(await invoke()).toMatchObject({ isError: true, content: expect.stringContaining('EGRESS_BLOCKED') });

      server.egressConsent.allowPrompts = true;
      expect(await readBoss()).toMatchObject({ modelStatus: 'unverified', modelAvailable: true });
      db.execute('UPDATE managed_credentials SET scoped_grants_json = ? WHERE id = ?', '["other-agent"]', credentialId);
      expect(await readBoss()).toMatchObject({ modelStatus: 'credential_required', modelAvailable: false });
      expect((await readAgents(true)).some((agent: { id: string }) => agent.id === boss.id)).toBe(false);
      expect(await invoke()).toMatchObject({ isError: true, content: expect.stringContaining('API key') });

      db.execute('UPDATE managed_credentials SET base_url = ? WHERE id = ?', baseUrl, credentialId);
      server.syncModelGatewayProviders();
      server.egressConsent.masterEgressEnabled = false;
      db.execute(`INSERT INTO managed_credentials
        (id, provider, key_alias, secret_hash, masked_key, key_fingerprint, base_url, scoped_grants_json, max_spend_tokens, current_spend_tokens, is_active, created_at, updated_at)
        VALUES (?, 'openai', 'other-fixture', ?, 'fixture', 'other-fixture', ?, ?, 100, 0, 1, 2, ?)`,
        otherCredentialId, SecretVault.getInstance().encrypt('other-endpoint-fixture-key'), `${baseUrl}/other`, JSON.stringify([boss.id]), Date.now() + 1000);
      expect(await readBoss()).toMatchObject({ modelStatus: 'credential_required', modelAvailable: false });
      expect(await invoke()).toMatchObject({ isError: true });
      expect(requestsToProvider).toEqual([]);

      db.execute('UPDATE managed_credentials SET scoped_grants_json = ? WHERE id = ?', JSON.stringify([boss.id]), credentialId);
      expect(await readBoss()).toMatchObject({ modelStatus: 'unverified', modelAvailable: true });
      expect(requestsToProvider).toEqual([]);
      expect(await invoke()).toMatchObject({ provider: 'openai', content: 'Scoped fixture reply' });
      expect(requestsToProvider).toEqual([{ authorization: `Bearer ${key}`, model: 'fixture' }]);

      expect(db.queryOne('SELECT current_spend_tokens FROM managed_credentials WHERE id = ?', credentialId)).toEqual({ current_spend_tokens: 10 });
      expect(db.queryOne('SELECT current_spend_tokens FROM managed_credentials WHERE id = ?', otherCredentialId)).toEqual({ current_spend_tokens: 0 });
      expect(await readBoss()).toMatchObject({ modelStatus: 'credential_required', modelAvailable: false });
      expect(await invoke()).toMatchObject({ isError: true });
      expect(requestsToProvider).toHaveLength(1);

      const monthStart = credentialMonthStart();
      db.execute('UPDATE managed_credentials SET usage_month_start = ? WHERE id = ?', credentialMonthStart(monthStart - 1), credentialId);
      const getCredential = async () => {
        const response = await fetch(`http://127.0.0.1:${port}/api/settings/credentials`);
        expect(response.status).toBe(200);
        return (await response.json()).credentials.find((item: { id: string }) => item.id === credentialId);
      };
      expect(await getCredential()).toMatchObject({ usedTokens: 0, status: 'active', quotaResetDay: 1 });
      expect(await readBoss()).toMatchObject({ modelStatus: 'unverified', modelAvailable: true });
      expect(await invoke()).toMatchObject({ content: 'Scoped fixture reply' });
      expect(requestsToProvider).toHaveLength(2);
      expect(db.queryOne('SELECT current_spend_tokens, usage_month_start FROM managed_credentials WHERE id = ?', credentialId))
        .toMatchObject({ current_spend_tokens: 10, usage_month_start: monthStart });
      expect(await getCredential()).toMatchObject({ usedTokens: 10, status: 'quota_exhausted' });
    } finally {
      Object.assign(server.egressConsent, previousConsent);
      db.execute('DELETE FROM managed_credentials WHERE id IN (?, ?)', credentialId, otherCredentialId);
      server.syncModelGatewayProviders();
      server.agentRepo.updateAgentModelConfig(boss.id, boss.activeModelId, boss.fallbackModelId);
      await once(upstream.close(), 'close');
    }
  });

  it('runs an installed text-only model without sending native schemas', async () => {
    const result = await server.modelGateway.invoke({
      modelId: 'ollama/qwen2.5-coder:7b',
      messages: [{ role: 'user', content: 'local request' }],
      tools: [{ type: 'function', function: { name: 'fixture', parameters: { type: 'object' } } }],
    });
    expect(result.isError).not.toBe(true);
    expect(result.content).toBe('Local fixture reply');
    expect(receivedBody).not.toHaveProperty('tools');
    expect(requests).toEqual(['/api/tags', '/api/show', '/api/chat']);
  });

  it('uses reported Ollama metadata in the picker catalog and preserves unknown capabilities', async () => {
    tags = [
      { name: 'plain-vision:latest' }, { name: 'rich:latest' }, { name: 'vector:latest' }, { name: 'legacy:latest' },
    ];
    modelDetails = new Map([
      ['plain-vision:latest', { capabilities: ['completion'] }],
      ['rich:latest', { capabilities: ['completion', 'tools', 'vision', 'thinking'],
        model_info: { 'general.architecture': 'gemma4', 'gemma4.context_length': 131072 } }],
      ['vector:latest', { capabilities: ['embedding'] }],
    ]);
    const db = server.getDatabase();
    db.execute(`INSERT OR IGNORE INTO providers (id, name, provider_type, created_at) VALUES ('ollama', 'Ollama', 'ollama', 1)`);
    db.execute(`INSERT INTO models (id, provider_id, name, context_window, max_output_tokens, supports_tools, supports_vision, created_at)
      VALUES ('ollama/plain-vision:latest', 'ollama', 'stale metadata', 32768, 8192, 1, 1, 1),
             ('ollama/removed-local:latest', 'ollama', 'removed model', 32768, 8192, 1, 1, 1)`);
    const response = await fetch(`http://127.0.0.1:${port}/api/models?omitUnconfigured=1`);
    expect(response.status).toBe(200);
    const { models, rawOllamaModels } = await response.json();
    expect(rawOllamaModels).toEqual(tags.map(({ name }) => name));
    const local = models.filter((model: { provider: string }) => model.provider === 'ollama');
    expect(local.map((model: { id: string }) => model.id))
      .toEqual(['ollama/plain-vision:latest', 'ollama/rich:latest', 'ollama/legacy:latest']);
    expect(local[0]).toMatchObject({ supportsTools: false, supportsVision: false, supportsReasoning: false, isInstalled: true });
    expect(local[1]).toMatchObject({ supportsTools: true, supportsVision: true, supportsReasoning: true, contextWindow: 131072 });
    expect(local[2]).not.toHaveProperty('supportsTools');
    expect(local[2]).not.toHaveProperty('contextWindow');
    expect(local[2]).not.toHaveProperty('maxOutputTokens');
    expect(requests).toEqual(['/api/tags', '/api/show', '/api/show', '/api/show', '/api/show']);
  });

  it.each([
    ['ends early', '', 'before its completion record'],
    ['reports a generation error', '{"error":"runner stopped"}\n', 'Ollama streaming error: runner stopped'],
    ['sends an invalid record', '{"message":{}}\n', 'invalid chat stream record'],
    ['sends malformed JSON', 'not-json-audit-fixture\n', 'invalid chat stream record'],
  ])('reports failure when an HTTP 200 Ollama stream %s', async (_case, ending, diagnostic) => {
    chatResponse = (res) => {
      res.write(`${JSON.stringify({
        message: { content: 'Unfinished response', tool_calls: [{ function: { name: 'fixture', arguments: {} } }] },
        done: false,
      })}\n`);
      res.end(ending);
    };
    const res = await invokeLocal();
    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining(diagnostic) });
    expect(result.content).not.toContain('Unfinished response');
    expect(result.content).not.toContain('not-json-audit-fixture');
    expect(result.toolCalls).toBeUndefined();
    expect(requests).toEqual(['/api/tags', '/api/chat']);
  });

  it.each([
    ['', true],
    ['Hello, Nova!', false],
  ])('keeps Ollama reasoning separate from the final answer %j', async (answer, failed) => {
    chatResponse = (res) => {
      res.write(JSON.stringify({ message: { thinking: 'Internal fixture reasoning' }, done: false }) + '\n');
      res.end(JSON.stringify({ message: { content: answer }, done: true, eval_count: 18 }) + '\n');
    };
    const response = await invokeLocal();
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.isError === true).toBe(failed);
    expect(result.content).toBe(failed
      ? 'Ollama completed without a final answer. Retry the turn or choose another local model.'
      : answer);
    expect(result.content).not.toContain('Internal fixture reasoning');
    expect(result.tokensUsed.completionTokens).toBe(18);
    expect(requests).toEqual(['/api/tags', '/api/chat']);
  });

  it('pulls the requested model and refreshes the installed list when consent is enabled', async () => {
    server.egressConsent.masterEgressEnabled = true;
    const res = await pull('ollama/qwen2.5-coder:7b');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      model: 'qwen2.5-coder:7b',
      status: 'success',
      models: ['qwen2.5-coder:7b'],
    });
    expect(receivedBody).toEqual({ name: 'qwen2.5-coder:7b', stream: false });
    expect(requests).toEqual(['/api/pull', '/api/tags']);
  });

  it('returns the upstream failure instead of reporting a successful download', async () => {
    server.egressConsent.masterEgressEnabled = true;
    pullResponse = (res) => res.writeHead(500).end(JSON.stringify({ error: 'manifest not found' }));
    const res = await pull('nonexistent:latest');
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, error: expect.stringContaining('manifest not found') });
    expect(requests).toEqual(['/api/pull']);
  });

  it('rejects a nominal success response that does not confirm the pull', async () => {
    server.egressConsent.masterEgressEnabled = true;
    pullResponse = (res) => res.writeHead(200).end('{}');
    const res = await pull('qwen2.5-coder:7b');
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false });
    expect(requests).toEqual(['/api/pull']);
  });

  it('rejects redirects before sending a pull to another handler', async () => {
    server.egressConsent.masterEgressEnabled = true;
    pullResponse = (res) => res.writeHead(307, { Location: '/unrelated' }).end();
    const res = await pull('qwen2.5-coder:7b');
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false });
    expect(requests).toEqual(['/api/pull']);
  });
});
