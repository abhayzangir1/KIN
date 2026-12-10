import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAuthHandler } from '../src/api/oauth_handler.js';
import { DEFAULT_EGRESS_CONSENT } from '../src/security/egress_policy.js';
import { CoreServer } from '../src/server/core_server.js';
import { loadMcpOAuthCredential, mcpOAuthCredentialId, saveMcpOAuthCredential } from '../src/security/mcp_oauth_credential.js';
import { SecretBroker } from '../src/security/secret_broker.js';

const resourceUrl = 'https://resource.example.org/tenant/mcp';
const issuer = 'https://login.example.org/tenant';
const protectedMetadata = { resource: resourceUrl, authorization_servers: [issuer] };
const serverMetadata = {
  issuer,
  authorization_endpoint: 'https://login.example.org/tenant/authorize',
  token_endpoint: 'https://login.example.org/tenant/token',
  client_id_metadata_document_supported: true,
};
const enabledConsent = { ...DEFAULT_EGRESS_CONSENT, masterEgressEnabled: true };
const allow = { egressConsentResolver: () => enabledConsent };

type Fixture = { statusCode: number; json?: object; raw?: string };

function installTransport(fixtures: Fixture[]) {
  const urls: string[] = [];
  const selectedAddresses: string[] = [];
  const actualLookup = dns.lookup;
  vi.spyOn(dns, 'lookup').mockImplementation(((host, options, done) => {
    if (!host.endsWith('.example.org')) return actualLookup(host, options, done);
    expect(options).toEqual({ all: true });
    done(null, [{ address: '8.8.8.8', family: 4 }]);
  }) as typeof dns.lookup);
  vi.spyOn(https, 'get').mockImplementation(((url: URL, options: https.RequestOptions, reply) => {
    urls.push(url.href);
    expect(options).toMatchObject({ agent: false, autoSelectFamily: false, rejectUnauthorized: true });
    const request = new EventEmitter();
    queueMicrotask(() => {
      options.lookup!(url.hostname, {}, (error, address) => {
        if (error) {
          request.emit('error', error);
          return;
        }
        selectedAddresses.push(address as string);
        const fixture = fixtures.shift();
        if (!fixture) {
          request.emit('error', new Error('Unexpected outgoing metadata request'));
          return;
        }
        const body = Buffer.from(fixture.raw ?? JSON.stringify(fixture.json ?? {}));
        reply(Object.assign(Readable.from([body]), {
          statusCode: fixture.statusCode,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }));
      });
    });
    return request;
  }) as typeof https.get);
  return { urls, selectedAddresses };
}

afterEach(() => vi.restoreAllMocks());

describe('MCP OAuth discovery transport and metadata', () => {
  it('authorizes a saved connector, consumes its callback once, and shares refresh across tool calls', async () => {
    const discovery = [
      { statusCode: 200, json: protectedMetadata },
      { statusCode: 200, json: { ...serverMetadata, code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true } },
    ];
    installTransport([...discovery, ...discovery, ...discovery]);
    const firstToken = 'fixture-initial-access';
    const nextToken = 'fixture-rotated-access';
    const refreshToken = 'fixture-refresh-credential';
    const exchanges: URLSearchParams[] = [];
    vi.spyOn(https, 'request').mockImplementation(((url: URL, options: https.RequestOptions, reply) => {
      expect(url.href).toBe(serverMetadata.token_endpoint);
      expect(options.method).toBe('POST');
      const request = new EventEmitter();
      return Object.assign(request, {
        end(body: string) {
          const form = new URLSearchParams(body);
          exchanges.push(form);
          const isRefresh = form.get('grant_type') === 'refresh_token';
          queueMicrotask(() => options.lookup!(url.hostname, {}, error => {
            if (error) { request.emit('error', error); return; }
            const payload = Buffer.from(JSON.stringify({
              token_type: 'Bearer', expires_in: 600, access_token: isRefresh ? nextToken : firstToken,
              ...(isRefresh ? {} : { refresh_token: refreshToken }),
            }));
            reply(Object.assign(Readable.from([payload]), { statusCode: 200, headers: { 'content-type': 'application/json' } }));
          }));
        },
      });
    }) as typeof https.request);
    const actualFetch = globalThis.fetch;
    const accessHeaders: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) !== resourceUrl) return actualFetch(input, init);
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      if (authorization !== `Bearer ${firstToken}` && authorization !== `Bearer ${nextToken}`) return new Response(null, { status: 401 });
      accessHeaders.push(authorization);
      const packet = JSON.parse(String(init?.body));
      if (packet.id === undefined) return new Response(null, { status: 202 });
      const result = packet.method === 'initialize'
        ? { protocolVersion: '2025-11-25', capabilities: {} }
        : packet.method === 'tools/list' ? { tools: [{ name: 'verify', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'OAuth verified' }] };
      return Response.json({ jsonrpc: '2.0', id: packet.id, result });
    });
    const profile = mkdtempSync(path.join(tmpdir(), 'kin-mcp-oauth-'));
    const repo = path.join(profile, 'repository');
    mkdirSync(repo);
    const priorDataDir = process.env.KIN_DATA_DIR;
    process.env.KIN_DATA_DIR = profile;
    const server = new CoreServer({ port: 0, dbPath: path.join(profile, 'profile.sqlite'), defaultRepoPath: repo, requireIpcAuth: true });
    try {
      const port = await server.start();
      const baseUrl = `http://127.0.0.1:${port}`;
      const post = (route: string, body: object) => fetch(baseUrl + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-ipc-token': server.getIpcAuthToken() },
        body: JSON.stringify(body),
      });
      const selection = { name: 'oauth-fixture', scope: 'global' as const };
      const authorize = '/api/mcp/connectors/oauth/authorize';
      expect((await post('/api/mcp/connectors/save', { ...selection, config: { url: resourceUrl } })).status).toBe(200);
      const blocked = await post(authorize, { ...selection, clientId: 'fixture-client' });
      expect(blocked.status, await blocked.text()).toBe(403);
      const setEgress = (enabled: boolean) => post('/api/settings/egress', { masterEgressEnabled: enabled });
      expect((await setEgress(true)).status).toBe(200);
      const revokedAuth = new URL((await (await post(authorize, { ...selection, clientId: 'fixture-client' })).json()).authUrl);
      const revokedCallback = new URL(revokedAuth.searchParams.get('redirect_uri')!);
      revokedCallback.searchParams.set('state', revokedAuth.searchParams.get('state')!);
      revokedCallback.searchParams.set('code', 'revoked-consent-fixture-code');
      revokedCallback.searchParams.set('iss', issuer);
      expect((await setEgress(false)).status).toBe(200);
      expect((await fetch(revokedCallback)).status).toBe(400);
      expect(exchanges).toHaveLength(0);
      expect((await setEgress(true)).status).toBe(200);
      const wrongIssuerAuth = new URL((await (await post(authorize, { ...selection, clientId: 'fixture-client' })).json()).authUrl);
      const wrongIssuerCallback = new URL(wrongIssuerAuth.searchParams.get('redirect_uri')!);
      wrongIssuerCallback.searchParams.set('state', wrongIssuerAuth.searchParams.get('state')!);
      wrongIssuerCallback.searchParams.set('code', 'unexchanged-fixture-code');
      wrongIssuerCallback.searchParams.set('iss', 'https://other.example.org');
      expect((await fetch(wrongIssuerCallback)).status).toBe(400);
      expect(exchanges).toHaveLength(0);
      const authorization = await post(authorize, { ...selection, clientId: 'fixture-client', requestedScope: 'read' });
      const authorizationBody = await authorization.text();
      expect(authorization.status, authorizationBody).toBe(200);
      expect(authorization.headers.get('cache-control')).toBe('no-store');
      const auth = new URL(JSON.parse(authorizationBody).authUrl);
      expect(auth.searchParams.get('resource')).toBe(resourceUrl);
      expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
      expect(auth.searchParams.has('code_verifier')).toBe(false);
      const callback = new URL(auth.searchParams.get('redirect_uri')!);
      callback.searchParams.set('state', auth.searchParams.get('state')!);
      callback.searchParams.set('code', 'fixture-code');
      callback.searchParams.set('iss', issuer);
      expect((await fetch(callback)).status).toBe(200);
      expect((await fetch(callback)).status).toBe(400);
      expect(exchanges).toHaveLength(1);
      expect(exchanges[0].get('resource')).toBe(resourceUrl);
      expect(createHash('sha256').update(exchanges[0].get('code_verifier')!).digest('base64url'))
        .toBe(auth.searchParams.get('code_challenge'));

      await vi.waitFor(() => expect(server.mcpClient.getAllServers().find(item => item.name === selection.name)?.tools)
        .toEqual(['verify']));
      const binding = server.mcpClient.getConnectorOAuthBinding(selection.scope, selection.name)!;
      const credentialId = mcpOAuthCredentialId(binding);
      const genericResolution = SecretBroker.getInstance().resolvePlaceholders(`{{vault:${credentialId}}}`, 'operator', server.db);
      expect(genericResolution).not.toContain(firstToken);
      expect(genericResolution).not.toContain(refreshToken);
      const credentialEdit = await fetch(`${baseUrl}/api/settings/credentials/${credentialId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-ipc-token': server.getIpcAuthToken() },
        body: JSON.stringify({ provider: 'mcp', scopedAgentIds: ['*'] }),
      });
      expect(credentialEdit.status).toBe(400);
      const onDisk = readFileSync(binding.configPath, 'utf8');
      expect(onDisk).not.toContain(firstToken);
      expect(onDisk).not.toContain(refreshToken);
      expect(loadMcpOAuthCredential(server.db, { ...binding, name: 'another-connector' })).toBeUndefined();
      const credential = loadMcpOAuthCredential(server.db, binding)!;
      expect(credential.accessToken).toBe(firstToken);
      saveMcpOAuthCredential(server.db, binding, { ...credential, expiresAt: Date.now() - 1 });
      const outputs = await Promise.all([
        server.mcpClient.callTool(selection.name, 'verify', {}),
        server.mcpClient.callTool(selection.name, 'verify', {}),
      ]);
      expect(outputs.map(output => output.content[0].text)).toEqual(['OAuth verified', 'OAuth verified']);
      expect(exchanges).toHaveLength(2);
      expect(exchanges[1].get('grant_type')).toBe('refresh_token');
      expect(exchanges[1].get('refresh_token')).toBe(refreshToken);
      expect(exchanges[1].get('resource')).toBe(resourceUrl);
      expect(accessHeaders.slice(-2)).toEqual([`Bearer ${nextToken}`, `Bearer ${nextToken}`]);
      expect(loadMcpOAuthCredential(server.db, binding)).toMatchObject({ accessToken: nextToken, refreshToken });
      expect((await post('/api/mcp/connectors/delete', selection)).status).toBe(200);
      expect(loadMcpOAuthCredential(server.db, binding)).toBeUndefined();
    } finally {
      await server.stop();
      if (priorDataDir === undefined) delete process.env.KIN_DATA_DIR;
      else process.env.KIN_DATA_DIR = priorDataDir;
      rmSync(profile, { force: true, recursive: true, maxRetries: 4 });
    }
  });

  it('discovers endpoint and issuer paths and permits an OpenID fallback after missing metadata', async () => {
    const { urls, selectedAddresses } = installTransport([
      { statusCode: 200, json: protectedMetadata },
      { statusCode: 404 },
      { statusCode: 404 },
      { statusCode: 200, json: serverMetadata },
    ]);
    const resourceMetadataUrl = 'https://resource.example.org/.well-known/oauth-protected-resource/tenant/mcp';
    expect(await OAuthHandler.discoverOAuthMetadata(resourceUrl, allow)).toEqual({
      resourceMetadataUrl,
      authorizationServer: issuer,
      authorizationEndpoint: serverMetadata.authorization_endpoint,
      tokenEndpoint: serverMetadata.token_endpoint,
      registrationEndpoint: undefined,
      clientIdMetadataDocumentSupported: true,
    });
    expect(urls).toEqual([
      resourceMetadataUrl,
      'https://login.example.org/.well-known/oauth-authorization-server/tenant',
      'https://login.example.org/.well-known/openid-configuration/tenant',
      'https://login.example.org/tenant/.well-known/openid-configuration',
    ]);
    expect(selectedAddresses).toEqual(Array(4).fill('8.8.8.8'));
  });

  it('stops after a mismatched resource and rejects a mismatched issuer', async () => {
    const { urls } = installTransport([
      { statusCode: 200, json: { ...protectedMetadata, resource: 'https://resource.example.org/other' } },
      { statusCode: 200, json: protectedMetadata },
      { statusCode: 200, json: { ...serverMetadata, issuer: 'https://login.example.org/other' } },
    ]);
    await expect(OAuthHandler.discoverOAuthMetadata(resourceUrl, allow)).rejects.toThrow('exact requested resource');
    expect(urls).toHaveLength(1);
    await expect(OAuthHandler.discoverOAuthMetadata(resourceUrl, allow)).rejects.toThrow('exact advertised issuer');
    expect(urls).toHaveLength(3);
  });

  it('rejects a redirect response and caps the response body', async () => {
    const { urls } = installTransport([
      { statusCode: 302 },
      { statusCode: 200, raw: ' '.repeat(64 * 1024 + 1) },
    ]);
    await expect(OAuthHandler.discoverOAuthMetadata(resourceUrl, allow)).rejects.toThrow('HTTP 200');
    await expect(OAuthHandler.discoverOAuthMetadata(resourceUrl, allow)).rejects.toThrow('64 KiB');
    expect(urls).toHaveLength(2);
  });

  it('rechecks consent before a connection after DNS resolution', async () => {
    const { selectedAddresses } = installTransport([]);
    const egressConsentResolver = vi.fn()
      .mockReturnValueOnce(enabledConsent)
      .mockReturnValueOnce(enabledConsent)
      .mockReturnValue(DEFAULT_EGRESS_CONSENT);
    await expect(OAuthHandler.discoverOAuthMetadata(resourceUrl, { egressConsentResolver }))
      .rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(selectedAddresses).toEqual([]);
  });
});
