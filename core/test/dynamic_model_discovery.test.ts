import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ModelGateway } from '../src/execution/model_gateway.js';
import { CoreServer } from '../src/server/core_server.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

describe('KIN Dynamic Model Discovery & User Custom Model Registration', { timeout: 30000 }, () => {
  let tempDir: string;
  let tempDbPath: string;
  let modelGateway: ModelGateway;
  let server: CoreServer;
  let port: number;
  let originalEnv: NodeJS.ProcessEnv;
  const PROVIDER_ENV_KEYS = [
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'DEEPSEEK_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GROQ_API_KEY',
    'XAI_API_KEY',
    'MISTRAL_API_KEY',
    'OLLAMA_API_KEY',
  ];

  beforeAll(async () => {
    originalEnv = { ...process.env };
    for (const key of PROVIDER_ENV_KEYS) {
      delete process.env[key];
    }
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-models-server-test-'));
    tempDbPath = path.join(tempDir, 'kin_models_test.sqlite');

    server = new CoreServer({ port: 0, dbPath: tempDbPath });
    port = await server.start();
    modelGateway = new ModelGateway();
  });

  afterAll(async () => {
    await server.stop();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    for (const [key, val] of Object.entries(originalEnv)) {
      if (val !== undefined) {
        process.env[key] = val;
      }
    }
  });

  it('fetchProviderModels returns structured models for all supported providers', async () => {
    const openaiModels = await modelGateway.fetchProviderModels('openai');
    expect(openaiModels.length).toBeGreaterThan(0);
    expect(openaiModels.some((m) => m.id.includes('gpt-4'))).toBe(true);

    const anthropicModels = await modelGateway.fetchProviderModels('anthropic');
    expect(anthropicModels.length).toBeGreaterThan(0);
    expect(anthropicModels.some((m) => m.id.includes('claude-3-7'))).toBe(true);

    const geminiModels = await modelGateway.fetchProviderModels('gemini');
    expect(geminiModels.length).toBeGreaterThan(0);
    expect(geminiModels.some((m) => m.id.includes('gemini-2.5'))).toBe(true);

    const deepseekModels = await modelGateway.fetchProviderModels('deepseek');
    expect(deepseekModels.length).toBeGreaterThan(0);
    expect(deepseekModels.some((m) => m.id.includes('deepseek-chat'))).toBe(true);

    const openrouterModels = await modelGateway.fetchProviderModels('openrouter');
    expect(openrouterModels.length).toBeGreaterThan(0);
    expect(openrouterModels.some((m) => m.isFree)).toBe(true);
  }, 30000);

  it('GET /api/models returns dynamic models list with providers', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/models`);
    expect(res.status).toBe(200);
    const data: any = await res.json();
    expect(Array.isArray(data.models)).toBe(true);
    expect(data.models.length).toBeGreaterThan(0);
  });

  it('GET /api/models?omitUnconfigured=true returns empty list when no models or credentials are configured', async () => {
    const emptyDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-models-omit-test-'));
    const emptyDbPath = path.join(emptyDbDir, 'empty.sqlite');
    const emptyServer = new CoreServer({ port: 0, dbPath: emptyDbPath });
    const emptyPort = await emptyServer.start();
    try {
      const resTrue = await fetch(`http://127.0.0.1:${emptyPort}/api/models?omitUnconfigured=true`);
      expect(resTrue.status).toBe(200);
      const dataTrue: any = await resTrue.json();
      expect(dataTrue.models).toEqual([]);

      const resOne = await fetch(`http://127.0.0.1:${emptyPort}/api/models?omitUnconfigured=1`);
      expect(resOne.status).toBe(200);
      const dataOne: any = await resOne.json();
      expect(dataOne.models).toEqual([]);

      // Without omitUnconfigured, fallback catalog is returned
      const resFallback = await fetch(`http://127.0.0.1:${emptyPort}/api/models`);
      expect(resFallback.status).toBe(200);
      const dataFallback: any = await resFallback.json();
      expect(dataFallback.models.length).toBeGreaterThan(0);
    } finally {
      await emptyServer.stop();
      try {
        fs.rmSync(emptyDbDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('POST /api/models/custom registers arbitrary user-defined model ID', async () => {
    const customModelId = 'openai/gpt-4.5-preview';
    const res = await fetch(`http://127.0.0.1:${port}/api/models/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: customModelId,
        name: 'OpenAI GPT-4.5 Preview',
        contextWindow: 128000,
      }),
    });
    expect(res.status).toBe(201);
    const data: any = await res.json();
    expect(data.success).toBe(true);
    expect(data.model.id).toBe(customModelId);
    expect(data.model.provider).toBe('openai');

    // Verify it is now present in GET /api/models
    const listRes = await fetch(`http://127.0.0.1:${port}/api/models`);
    const listData: any = await listRes.json();
    const found = listData.models.find((m: any) => m.id === customModelId);
    expect(found).toBeDefined();
    expect(found.name).toBe('OpenAI GPT-4.5 Preview');
  });

  it('POST /api/models/discover discovers and persists models for a provider', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/models/discover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'anthropic',
      }),
    });
    expect(res.status).toBe(200);
    const data: any = await res.json();
    expect(data.success).toBe(true);
    expect(data.count).toBeGreaterThan(0);

    // Verify discovered models are returned in GET /api/models
    const listRes = await fetch(`http://127.0.0.1:${port}/api/models`);
    const listData: any = await listRes.json();
    const claudeFound = listData.models.some((m: any) => m.id.includes('claude-3-7'));
    expect(claudeFound).toBe(true);
  });

  it('fetchProviderModels returns empty list when shouldOmit is true and credentials are unconfigured', async () => {
    const unconfiguredGw = new ModelGateway({
      ollamaHost: 'http://127.0.0.1:99999',
    });

    const openaiOmitted = await unconfiguredGw.fetchProviderModels('openai', undefined, { omitUnconfigured: true });
    expect(openaiOmitted).toEqual([]);

    const anthropicOmitted = await unconfiguredGw.fetchProviderModels('anthropic', undefined, { omitUnconfigured: true });
    expect(anthropicOmitted).toEqual([]);

    const openrouterOmitted = await unconfiguredGw.fetchProviderModels('openrouter', undefined, { omitUnconfigured: true });
    expect(openrouterOmitted).toEqual([]);

    const geminiOmitted = await unconfiguredGw.fetchProviderModels('gemini', undefined, { omitUnconfigured: true });
    expect(geminiOmitted).toEqual([]);

    const deepseekOmitted = await unconfiguredGw.fetchProviderModels('deepseek', undefined, { omitUnconfigured: true });
    expect(deepseekOmitted).toEqual([]);

    const groqOmitted = await unconfiguredGw.fetchProviderModels('groq', undefined, { omitUnconfigured: true });
    expect(groqOmitted).toEqual([]);
  });

  it('evaluates custom provider readiness and includes custom in GET /api/models/readiness', async () => {
    const gw = new ModelGateway();

    // Initially 0 custom endpoints
    const readinessEmpty = await gw.checkProviderReadiness('custom');
    expect(readinessEmpty.provider).toBe('custom');
    expect(readinessEmpty.configured).toBe(false);
    expect(readinessEmpty.validated).toBe(false);

    let status = 200;
    const upstream = createServer((req, res) => {
      res.writeHead(req.url === '/v1/models' ? status : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'listed-model' }] }));
    });
    await once(upstream.listen(0, '127.0.0.1'), 'listening');
    try {
      gw.registerCustomProvider('my-endpoint', `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, 'fixture-key');
      expect(await gw.checkProviderReadiness('custom')).toMatchObject({ configured: true, validated: false, modelCount: 0 });
      expect(await gw.checkProviderReadiness('my-endpoint')).toMatchObject({ configured: true, validated: false });

      expect(await gw.fetchProviderModels('custom')).toMatchObject([{ id: 'my-endpoint/listed-model', validated: true }]);
      expect(await gw.checkProviderReadiness('custom')).toMatchObject({ configured: true, validated: true, modelCount: 1 });
      expect(gw.getProviderReadiness('my-endpoint')).toMatchObject({ validated: true, modelCount: 1 });
      expect(await gw.fetchProviderModels('my-endpoint')).toMatchObject([{ id: 'my-endpoint/listed-model', validated: true }]);

      status = 503;
      expect(await gw.fetchProviderModels('custom', undefined, { omitUnconfigured: true })).toEqual([]);
      expect(await gw.checkProviderReadiness('my-endpoint')).toMatchObject({ configured: true, validated: false, modelCount: 0 });
    } finally {
      await once(upstream.close(), 'close');
    }

    // Verify GET /api/models/readiness contains custom
    const res = await fetch(`http://127.0.0.1:${port}/api/models/readiness`);
    expect(res.status).toBe(200);
    const data: any = await res.json();
    expect(data.providerReadiness?.custom).toBeDefined();
    expect(data.providerReadiness?.custom.provider).toBe('custom');
  });

  it('keeps a registered model selectable and validates it only when the live list includes its exact ID', async () => {
    const customId = 'catalog-test/manual-model';
    let models: string[] | undefined;
    const requests: string[] = [];
    const upstream = createServer((req, res) => {
      requests.push(req.url ?? '');
      res.writeHead(models ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: models?.map(id => ({ id })) }));
    });
    await once(upstream.listen(0, '127.0.0.1'), 'listening');
    try {
      const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      const baseUrl = `${origin}/v1`;
      const res = await fetch(`http://127.0.0.1:${port}/api/models/custom`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: customId, baseUrl }),
      });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ model: { id: customId, configured: true, validated: false } });
      expect(requests).toEqual([]);

      const temporaryVerification = async () => {
        const response = await fetch(`http://127.0.0.1:${port}/api/models/verify-key`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: 'catalog-test', baseUrl: `${origin}/temporary/v1`, apiKey: 'temporary-fixture-key' }),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await temporaryVerification()).toMatchObject({ working: false });
      expect(server.getDatabase().queryOne('SELECT id FROM models WHERE id = ?', customId)).toMatchObject({ id: customId });
      models = ['temporary-model'];
      expect(await temporaryVerification()).toMatchObject({ working: true, models: [{ id: 'catalog-test/temporary-model' }] });
      expect(server.getDatabase().queryOne('SELECT id FROM models WHERE id = ?', 'catalog-test/temporary-model')).toBeUndefined();
      expect(server.modelGateway.getCustomEndpoint('catalog-test')?.baseUrl).toBe(baseUrl);
      expect(requests).toEqual(['/temporary/v1/models', '/temporary/v1/models']);
      models = undefined;

      const getRegistered = async () => {
        const list = await fetch(`http://127.0.0.1:${port}/api/models?omitUnconfigured=1`);
        expect(list.status).toBe(200);
        return (await list.json()).models.find((item: { id: string }) => item.id === customId);
      };
      expect(await getRegistered()).toMatchObject({ configured: true, validated: false });
      expect(requests).toContain('/v1/models');
      models = ['manual-model-variant'];
      expect(await getRegistered()).toMatchObject({ configured: true, validated: false });
      models.push('manual-model');
      expect(await getRegistered()).toMatchObject({ configured: true, validated: true });
      models = undefined;
      expect(await getRegistered()).toMatchObject({ configured: true, validated: false });
    } finally {
      await once(upstream.close(), 'close');
    }
  });
});
