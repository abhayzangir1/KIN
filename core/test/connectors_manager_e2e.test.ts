import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { McpClientManager, McpServerConfig } from '../src/execution/mcp_client.js';
import { CoreServer } from '../src/server/core_server.js';
import { KinDatabase } from '../src/storage/db.js';
import { MigrationRunner } from '../src/storage/migration_runner.js';
import { getDataDirectory } from '../src/storage/data_directory.js';

describe('Connectors Manager & MCP End-to-End Test Suite', () => {
  let tempDir: string;
  let tempGlobalDir: string;
  let prevGlobalEnv: string | undefined;
  let prevIsolateEnv: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-conn-test-proj-'));
    tempGlobalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-conn-test-global-'));
    prevGlobalEnv = process.env.KIN_GLOBAL_CONFIG_DIR;
    prevIsolateEnv = process.env.KIN_ISOLATE_GLOBAL_MCP;
    process.env.KIN_GLOBAL_CONFIG_DIR = tempGlobalDir;
    delete process.env.KIN_ISOLATE_GLOBAL_MCP;
  });

  afterEach(() => {
    if (prevGlobalEnv !== undefined) {
      process.env.KIN_GLOBAL_CONFIG_DIR = prevGlobalEnv;
    } else {
      delete process.env.KIN_GLOBAL_CONFIG_DIR;
    }
    if (prevIsolateEnv !== undefined) {
      process.env.KIN_ISOLATE_GLOBAL_MCP = prevIsolateEnv;
    } else {
      delete process.env.KIN_ISOLATE_GLOBAL_MCP;
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(tempGlobalDir, { recursive: true, force: true });
    } catch {}
  });

  const createMockServerScript = (filename: string, tools: Array<{ name: string; description: string; response: any }>) => {
    const scriptPath = path.join(tempDir, filename);
    const toolsJson = JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object' } })));
    const callsObj: Record<string, any> = {};
    for (const t of tools) {
      callsObj[t.name] = t.response;
    }
    const callsJson = JSON.stringify(callsObj);

    fs.writeFileSync(
      scriptPath,
      `
      const tools = ${toolsJson};
      const responses = ${callsJson};
      process.stdin.on('data', (d) => {
        const lines = d.toString().split('\\n');
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line.trim());
            if (msg.method === 'initialize') {
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n');
            } else if (msg.method === 'notifications/initialized') {
              // noop
            } else if (msg.method === 'tools/list') {
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
            } else if (msg.method === 'tools/call') {
              const res = responses[msg.params?.name] || 'ok';
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: typeof res === 'string' ? res : JSON.stringify(res) }] } }) + '\\n');
            }
          } catch {}
        }
      });
      process.on('SIGTERM', () => process.exit(0));
      process.on('SIGINT', () => process.exit(0));
    `
    );
    return scriptPath;
  };

  it('keeps global MCP tools and writes in the selected portable profile', async () => {
    const userHome = path.join(tempGlobalDir, 'home');
    const legacyDir = path.join(userHome, '.kin');
    const profileA = path.join(tempGlobalDir, 'profile-a');
    const profileB = path.join(tempGlobalDir, 'profile-b');
    const legacyScript = createMockServerScript('legacy-host.cjs', [{ name: 'host_only', description: 'Host fixture', response: 'host' }]);
    const profileScript = createMockServerScript('profile-a.cjs', [{ name: 'profile_only', description: 'Profile A fixture', response: 'profile-a' }]);
    const oldConfig = JSON.stringify({ mcpServers: { legacyHost: { command: process.execPath, args: [legacyScript] } } });
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'mcp.json'), oldConfig);

    vi.stubEnv('USERPROFILE', userHome);
    vi.stubEnv('HOME', userHome);
    vi.stubEnv('KIN_GLOBAL_CONFIG_DIR', undefined);
    vi.stubEnv('KIN_ISOLATE_GLOBAL_MCP', undefined);
    vi.stubEnv('KIN_DATA_DIR', profileA);
    const first = new McpClientManager(tempDir);
    const second = new McpClientManager(tempDir);
    try {
      const provisioned = await first.loadConfiguredServers();
      expect(provisioned.some(tool => tool.name === 'calculate')).toBe(true);
      expect(provisioned.some(tool => tool.name === 'host_only')).toBe(false);
      expect(McpClientManager.getGlobalConfigPath()).toBe(path.join(profileA, 'mcp.json'));
      expect(fs.existsSync(path.join(profileA, 'servers', 'kin_standard_connectors.js'))).toBe(true);
      expect((await first.saveConnector('global', 'onlyThisProfile', {
        name: 'onlyThisProfile', command: process.execPath, args: [profileScript],
      })).connector.status).toBe('active');
      expect(await first.callTool('onlyThisProfile', 'profile_only', {})).toMatchObject({
        content: [{ type: 'text', text: 'profile-a' }],
      });
      first.shutdown();

      vi.stubEnv('KIN_DATA_DIR', profileB);
      const otherTools = await second.loadConfiguredServers();
      expect(otherTools.some(tool => tool.name === 'calculate')).toBe(true);
      expect(otherTools.some(tool => tool.name === 'profile_only' || tool.name === 'host_only')).toBe(false);
      expect(second.listConfiguredConnectors().filter(connector => connector.scope === 'global').map(connector => connector.name))
        .toEqual(['system']);
      second.shutdown();
      const malformed = '{"mcpServers":';
      const profileBConfig = path.join(profileB, 'mcp.json');
      fs.writeFileSync(profileBConfig, malformed);
      await expect(second.saveConnector('global', 'brokenSave', {
        name: 'brokenSave', command: process.execPath, args: [profileScript],
      })).rejects.toThrow(/Fix its JSON/);
      expect(fs.readFileSync(profileBConfig, 'utf8')).toBe(malformed);
      expect(fs.readFileSync(path.join(legacyDir, 'mcp.json'), 'utf8')).toBe(oldConfig);
    } finally {
      first.shutdown();
      second.shutdown();
      vi.unstubAllEnvs();
    }
  });

  it('imports both legacy files into a default profile once and keeps edits in that profile', async () => {
    const fakeHome = path.join(tempGlobalDir, 'home');
    const legacyDir = path.join(fakeHome, '.kin');
    const script = createMockServerScript('migrated.cjs', [{ name: 'migrated_tool', description: 'Legacy fixture', response: 'migrated' }]);
    const definition = { command: process.execPath, args: [script] };
    const oldAlternate = JSON.stringify([{ name: 'alternate', ...definition }, { name: 'shadow', ...definition }]);
    const oldPrimary = JSON.stringify({ servers: { SHADOW: { ...definition, disabled: true }, primary: definition } });
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'mcp_servers.json'), oldAlternate);
    fs.writeFileSync(path.join(legacyDir, 'mcp.json'), oldPrimary);

    vi.stubEnv('USERPROFILE', fakeHome);
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('APPDATA', path.join(tempGlobalDir, 'app-data'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempGlobalDir, 'xdg-data'));
    vi.stubEnv('KIN_GLOBAL_CONFIG_DIR', undefined);
    vi.stubEnv('KIN_DATA_DIR', undefined);
    vi.stubEnv('KIN_ISOLATE_GLOBAL_MCP', undefined);
    const client = new McpClientManager(tempDir);
    try {
      const data = path.resolve(getDataDirectory());
      const expectedBase = process.platform === 'darwin' ? path.join(fakeHome, 'Library', 'Application Support')
        : path.join(tempGlobalDir, process.platform === 'win32' ? 'app-data' : 'xdg-data');
      expect(data).toBe(path.join(expectedBase, 'kin'));
      const loaded = await client.loadConfiguredServers();
      expect(loaded.map(tool => tool.serverName).sort()).toEqual(['alternate', 'primary']);
      const config = path.join(data, 'mcp.json');
      expect(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.SHADOW.disabled).toBe(true);
      if (process.platform !== 'win32') expect(fs.statSync(config).mode & 0o777).toBe(0o600);
      expect((await client.deleteConnector('global', 'alternate')).success).toBe(true);
      expect((await client.loadConfiguredServers()).map(tool => tool.serverName)).toEqual(['primary']);
      expect(fs.readFileSync(path.join(legacyDir, 'mcp_servers.json'), 'utf8')).toBe(oldAlternate);
      expect(fs.readFileSync(path.join(legacyDir, 'mcp.json'), 'utf8')).toBe(oldPrimary);
    } finally {
      await client.shutdown();
      vi.unstubAllEnvs();
    }
  });

  it('retries a locked MCP config rename without deleting the existing configuration', async () => {
    const client = new McpClientManager(tempDir);
    const configPath = client.getProjectConfigPath();
    const previous = JSON.stringify({ mcpServers: { previous: { url: 'http://127.0.0.1:1/mcp', disabled: true } } });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, previous);
    const actualRename = fs.promises.rename;
    const windows = process.platform === 'win32';
    const code = windows ? 'EPERM' : 'EBUSY';
    const successfulAttempt = windows ? 9 : 6;
    const locked = () => Object.assign(new Error('Fixture sharing violation'), { code });
    let attempts = 0;
    let failEveryTime = false;
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (destination !== configPath) return actualRename(source, destination);
      attempts++;
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.previous.disabled).toBe(true);
      if (failEveryTime || attempts < successfulAttempt) throw locked();
      await actualRename(source, destination);
    });
    try {
      const draft = { name: 'replacement', url: 'http://127.0.0.1:1/mcp', disabled: true };
      expect((await client.saveConnector('project', draft.name, draft)).success).toBe(true);
      expect(attempts).toBe(successfulAttempt);
      const persisted = fs.readFileSync(configPath, 'utf8');
      expect(JSON.parse(persisted).mcpServers.replacement.url).toBe(draft.url);
      failEveryTime = true;
      attempts = 0;
      await expect(client.deleteConnector('project', 'previous')).rejects.toThrow('Fixture sharing violation');
      expect(attempts).toBe(windows ? 13 : 8);
      expect(fs.readFileSync(configPath, 'utf8')).toBe(persisted);
      expect(fs.readdirSync(path.dirname(configPath))).toEqual(['mcp.json']);
    } finally {
      rename.mockRestore();
      await client.shutdown();
    }
  });

  it('preserves UTF-8 across stdio chunks while handling a server request with the same ID', async () => {
    const script = path.join(tempDir, 'split-utf8.cjs');
    fs.writeFileSync(script, `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, result } = JSON.parse(line);
        const send = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        if (method === 'initialize') {
          send({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'split', version: '1.0' } });
        } else if (method === 'tools/list') {
          send({ tools: [{ name: 'read', inputSchema: { type: 'object' } }] });
        } else if (method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'roots/list' }) + '\\n');
        } else if (result?.roots?.length === 1) {
          const text = 'caf' + String.fromCodePoint(0xe9, 0x1f331);
          const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }) + '\\n');
          const split = frame.indexOf(0xf0) + 2;
          process.stdout.write(frame.subarray(0, split), () => {
            setTimeout(() => process.stdout.write(frame.subarray(split)), 150);
          });
        }
      });
    `);
    const client = new McpClientManager(tempDir);
    try {
      await client.startServer({ name: 'split', command: process.execPath, args: [script] });
      const result = await client.callTool('split', 'read', { _timeoutMs: 5000 });
      expect(result.content).toEqual([{ type: 'text', text: 'café🌱' }]);
    } finally {
      await client.shutdown();
    }
  });

  it('disconnects a connector that exceeds the stdio frame limit and keeps other connectors available', async () => {
    const script = path.join(tempDir, 'stdio-frame-limit.cjs');
    fs.writeFileSync(script, `
      const oversized = process.argv[2] === 'oversized';
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method } = JSON.parse(line);
        const send = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        if (method === 'initialize') {
          send({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'frame-limit', version: '1.0' } });
        } else if (method === 'tools/list') {
          send({ tools: [{ name: 'read', inputSchema: { type: 'object' } }] });
        } else if (method === 'tools/call') {
          const text = oversized ? 'x'.repeat(10 * 1024 * 1024 + 1) : 'healthy';
          send({ content: [{ type: 'text', text }] });
        }
      });
    `);
    const client = new McpClientManager(tempDir);
    try {
      for (const name of ['oversized', 'healthy']) {
        expect(await client.startServer({ name, command: process.execPath, args: [script, name] })).toHaveLength(1);
      }
      const connectorProcess = client.getServerEntry('oversized')?.entry.process;
      expect(connectorProcess).toBeDefined();
      await Promise.all([
        once(connectorProcess!, 'exit', { signal: AbortSignal.timeout(5000) }),
        expect(client.callTool('oversized', 'read', { _timeoutMs: 3000 }))
          .rejects.toThrow(/stdio response exceeded the .* frame limit/),
      ]);
      expect(client.getServerEntry('oversized')).toBeUndefined();
      await expect(client.callTool('healthy', 'read', { _timeoutMs: 3000 })).resolves.toMatchObject({
        content: [{ type: 'text', text: 'healthy' }],
      });
    } finally {
      await client.shutdown();
    }
  }, 10000);

  it('uses a vault credential in a real stdio connector and keeps child stderr private', async () => {
    const token = 'fixture-stdio-vault-credential-96f2';
    const digest = createHash('sha256').update(token).digest('hex');
    const script = createMockServerScript('credential.cjs', [{ name: 'health_check', description: 'Fixture health', response: 'ready' }]);
    const gate = `
      const actual = require('node:crypto').createHash('sha256').update(process.env.FIXTURE_TOKEN || '').digest('hex');
      if (actual !== ${JSON.stringify(digest)}) process.exit(23);
      if (process.env.FIXTURE_FAIL === '1') {
        process.stderr.write(process.env.FIXTURE_TOKEN, () => process.exit(24));
      }
    `;
    fs.writeFileSync(script, gate + fs.readFileSync(script, 'utf8'));
    const server = new CoreServer({
      port: 0, dbPath: path.join(tempDir, 'connector-vault.sqlite'), requireIpcAuth: true, defaultRepoPath: tempDir,
    });
    const port = await server.start();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const post = (route: string, body: object) => fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ipc-token': server.getIpcAuthToken() },
      body: JSON.stringify(body),
    });
    try {
      const created = await post('/api/settings/credentials', {
        provider: 'github', keyName: 'stdio-fixture', apiKey: token, scopedAgentIds: ['mcp'],
      });
      expect(created.status).toBe(201);
      const { credential } = await created.json();
      const env = { FIXTURE_TOKEN: `{{vault:${credential.id}}}` };
      const config = { name: 'credentialFixture', command: process.execPath, args: [script], env };
      const checked = await post('/api/mcp/connectors/test', { config });
      expect(checked.status).toBe(200);
      expect(await checked.json()).toMatchObject({ success: true, tools: ['health_check'] });
      expect(await server.mcpClient.startServer(config, tempDir)).toHaveLength(1);
      expect(await server.mcpClient.callTool(config.name, 'health_check', {})).toMatchObject({
        content: [{ type: 'text', text: 'ready' }],
      });
      const failed = await post('/api/mcp/connectors/test', { config: { ...config, env: { ...env, FIXTURE_FAIL: '1' } } });
      const failure = await failed.text();
      expect(JSON.parse(failure)).toMatchObject({ success: false, error: expect.stringContaining('code 24') });
      expect(failure).not.toContain(token);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
    } finally {
      warn.mockRestore();
      await server.stop();
    }
  });

  it('tests an HTTP connector with its configured authentication header and cleans up the probe', async () => {
    const header = 'fixture-http-authorization';
    const methods: string[] = [];
    let followedRedirect = false;
    let closeSlowProbe!: () => void;
    const slowProbeClosed = new Promise<void>(resolve => { closeSlowProbe = resolve; });
    const endpoint = http.createServer(async (req, res) => {
      if (req.headers.authorization !== header) {
        res.writeHead(401).end();
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(307, { Location: '/unused' }).end();
        return;
      }
      if (req.url === '/unused') {
        followedRedirect = true;
        res.writeHead(404).end();
        return;
      }
      if (req.url === '/slow') {
        res.once('close', closeSlowProbe);
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      let input = '';
      for await (const chunk of req) input += chunk;
      const packet = JSON.parse(input);
      methods.push(packet.method);
      if (packet.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result = packet.method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : req.url === '/looping' ? { tools: [], nextCursor: 'same-cursor' } : { tools: [] };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: packet.id, result }));
    });
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    const port = (endpoint.address() as { port: number }).port;
    const client = new McpClientManager(tempDir);
    try {
      const result = await client.testConnector({
        name: 'httpFixture', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: header },
      });
      expect(result).toMatchObject({ success: true, toolsCount: 0 });
      expect(methods).toEqual(expect.arrayContaining(['initialize', 'tools/list']));
      expect(client.getAllServers()).toEqual([]);

      const httpConfig = { name: 'httpFixture', headers: { Authorization: header } };
      const previousPages = methods.filter(method => method === 'tools/list').length;
      const looping = await client.testConnector({ ...httpConfig, url: `http://127.0.0.1:${port}/looping` });
      expect(looping).toMatchObject({ success: false, error: expect.stringContaining('distinct cursors') });
      expect(methods.filter(method => method === 'tools/list')).toHaveLength(previousPages + 2);
      const redirected = await client.testConnector({ ...httpConfig, url: `http://127.0.0.1:${port}/redirect` });
      expect(redirected.success).toBe(false);
      expect(followedRedirect).toBe(false);

      const timedOut = await client.testConnector({ ...httpConfig, url: `http://127.0.0.1:${port}/slow` }, 350);
      expect(timedOut).toMatchObject({ success: false, error: expect.stringContaining('timed out') });
      await slowProbeClosed;
      expect(client.getAllServers()).toEqual([]);

      const endpointUrl = `http://127.0.0.1:${port}/mcp`;
      const saved = await client.saveConnector('project', httpConfig.name, { ...httpConfig, url: endpointUrl });
      expect(saved.connector.status).toBe('active');
      expect(JSON.stringify(saved)).not.toContain(header);
      const readSavedConfig = () => JSON.parse(fs.readFileSync(path.join(tempDir, '.kin', 'mcp.json'), 'utf8')).mcpServers[httpConfig.name];
      expect(readSavedConfig().headers).toEqual({ authorization: header });
      await client.toggleConnector('project', httpConfig.name, true);
      expect(client.getAllServers()).toEqual([]);
      await client.toggleConnector('project', httpConfig.name, false);
      expect(client.getAllServers().map(server => server.name)).toEqual([httpConfig.name]);
      expect((await client.saveConnector('project', httpConfig.name, { name: httpConfig.name, url: endpointUrl })).connector.status).toBe('active');
      expect(readSavedConfig().headers).toEqual({ authorization: header });
      const changed = await client.saveConnector('project', httpConfig.name, { name: httpConfig.name, url: endpointUrl + '/changed' });
      expect(changed.connector.status).not.toBe('active');
      expect(readSavedConfig().headers).toBeUndefined();

      const replacement = createMockServerScript('http-to-stdio.cjs', [{ name: 'replacement', description: 'Replacement', response: 'ok' }]);
      const switched = await client.saveConnector('project', httpConfig.name, {
        name: httpConfig.name, command: process.execPath, args: [replacement],
      });
      expect(switched.connector).toMatchObject({ transport: 'stdio', status: 'active' });
      expect(switched.tools.map(tool => tool.name)).toEqual(['replacement']);
      expect(readSavedConfig().url).toBeUndefined();

      const refused = await client.testConnector({ name: 'nonConnector', command: 'echo;echo' });
      expect(refused).toMatchObject({ success: false, toolsCount: 0 });
    } finally {
      client.shutdown();
      endpoint.closeAllConnections();
      await new Promise<void>(resolve => endpoint.close(() => resolve()));
    }
  });

  it('uses the scoped vault token during HTTP draft testing, saved testing, and tool calls', async () => {
    const token = 'fixture-http-vault-credential-77b1';
    const connectorName = 'vault-http';
    const received: string[] = [];
    const endpoint = http.createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      let input = '';
      for await (const chunk of req) input += chunk;
      const { id, method } = JSON.parse(input);
      received.push(method);
      if (id === undefined) return res.writeHead(202).end();
      const result = method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : method === 'tools/list' ? { tools: [{ name: 'health', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'authorized fixture' }] };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    const endpointPort = (endpoint.address() as { port: number }).port;
    const server = new CoreServer({ port: 0, dbPath: path.join(tempDir, 'mcp-http-vault.sqlite'), defaultRepoPath: tempDir });
    try {
      const port = await server.start();
      const post = (route: string, body: object) => fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ipc-token': server.getIpcAuthToken() },
        body: JSON.stringify(body),
      });
      const created = await post('/api/settings/credentials', {
        provider: 'mcp', keyName: 'fixture-http-vault', apiKey: token, scopedAgentIds: [`mcp:${connectorName}`],
      });
      expect(created.status).toBe(201);
      const { credential } = await created.json();
      const config = {
        name: connectorName, url: `http://127.0.0.1:${endpointPort}/mcp`,
        headers: { Authorization: `Bearer {{vault:${credential.id}}}` },
      };
      const probe = '/api/mcp/connectors/test';
      const denied = await post(probe, { config: { ...config, name: 'ungranted' } });
      expect(await denied.json()).toMatchObject({ success: false });
      expect(received).toEqual([]);
      const draft = await post(probe, { config });
      expect(await draft.json()).toMatchObject({ success: true, tools: ['health'] });
      expect(server.mcpClient.getAllServers().some(entry => entry.name === connectorName)).toBe(false);

      const connector = { name: connectorName, scope: 'project' };
      const saved = await post('/api/mcp/connectors/save', { ...connector, config });
      expect(saved.status).toBe(200);
      const savedText = await saved.text();
      expect(JSON.parse(savedText)).toMatchObject({ success: true, connector: { hasHttpHeaders: true } });
      expect(savedText).not.toContain(token);
      const persisted = fs.readFileSync(path.join(tempDir, '.kin', 'mcp.json'), 'utf8');
      expect(persisted).toContain(config.headers.Authorization);
      expect(persisted).not.toContain(token);

      const storedProbe = await post(probe, { connector });
      expect(await storedProbe.json()).toMatchObject({ success: true, tools: ['health'] });
      expect((await post(probe, { connector: { ...connector, name: 'unregistered' } })).status).toBe(404);
      expect(await server.mcpClient.callTool(connectorName, 'health', {})).toMatchObject({
        content: [{ type: 'text', text: 'authorized fixture' }],
      });
      expect(received).toContain('tools/call');
    } finally {
      await server.stop();
      await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
    }
  });

  it('1. McpClientManager: listConfiguredConnectors reads global and project scopes with tool introspection', async () => {
    const srv1 = createMockServerScript('srv1.js', [{ name: 'global_ping', description: 'Global Ping', response: 'pong' }]);
    const srv2 = createMockServerScript('srv2.js', [{ name: 'project_query', description: 'Project Query', response: 'done' }]);

    // Write global config
    const globalKin = path.join(tempGlobalDir, '.kin');
    fs.mkdirSync(globalKin, { recursive: true });
    fs.writeFileSync(
      path.join(globalKin, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          globalService: {
            command: process.execPath,
            args: [srv1],
            env: { API_KEY: 'secret123' },
          },
        },
      })
    );

    // Write project config
    const projKin = path.join(tempDir, '.kin');
    fs.mkdirSync(projKin, { recursive: true });
    fs.writeFileSync(
      path.join(projKin, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          projectService: {
            command: process.execPath,
            args: [srv2],
          },
        },
      })
    );

    const client = new McpClientManager(tempDir);
    // Start active servers
    await client.loadConfiguredServers();

    const connectors = client.listConfiguredConnectors();
    expect(connectors.length).toBe(2);

    const projConn = connectors.find((c) => c.name === 'projectService');
    const globConn = connectors.find((c) => c.name === 'globalService');

    expect(projConn).toBeDefined();
    expect(projConn!.scope).toBe('project');
    expect(projConn!.status).toBe('active');
    expect(projConn!.toolsCount).toBe(1);
    expect((projConn!.tools[0] as any).name).toBe('project_query');

    expect(globConn).toBeDefined();
    expect(globConn!.scope).toBe('global');
    expect(globConn!.status).toBe('active');
    expect(globConn!.toolsCount).toBe(1);
    expect((globConn!.tools[0] as any).name).toBe('global_ping');

    client.shutdown();
  });

  it('2. McpClientManager: saveConnector creates and hot-reloads new connector in global or project scope', async () => {
    const srv = createMockServerScript('dynamic_srv.js', [{ name: 'calculator', description: 'Calc', response: '42' }]);
    const client = new McpClientManager(tempDir);

    // Save project connector
    const saveRes = await client.saveConnector('project', 'myCalc', {
      command: process.execPath,
      args: [srv],
    });

    expect(saveRes.success).toBe(true);
    expect(saveRes.connector.name).toBe('myCalc');
    expect(saveRes.connector.scope).toBe('project');
    expect(saveRes.tools.length).toBe(1);
    expect(saveRes.tools[0].name).toBe('calculator');

    // Verify config file was written to <tempDir>/.kin/mcp.json
    const writtenPath = path.join(tempDir, '.kin', 'mcp.json');
    expect(fs.existsSync(writtenPath)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(writtenPath, 'utf-8'));
    expect(parsed.mcpServers.myCalc).toBeDefined();
    expect(parsed.mcpServers.myCalc.command).toBe(process.execPath);

    // Call tool directly
    const callRes = await client.callTool('myCalc', 'calculator', {});
    expect(callRes.content[0].text).toBe('42');

    client.shutdown();
  });

  it('3. McpClientManager: toggleConnector disables and re-enables server with clean process lifecycle', async () => {
    const srv = createMockServerScript('toggle_srv.js', [{ name: 'echo', description: 'Echo', response: 'hello' }]);
    const client = new McpClientManager(tempDir);

    await client.saveConnector('project', 'toggleSrv', {
      command: process.execPath,
      args: [srv],
    });

    expect(client.getAllTools().some((t) => t.name === 'echo')).toBe(true);

    // Disable connector
    const toggleOff = await client.toggleConnector('project', 'toggleSrv', true);
    expect(toggleOff.success).toBe(true);
    expect(toggleOff.disabled).toBe(true);
    expect(toggleOff.toolsCount).toBe(0);
    expect(client.getAllTools().some((t) => t.name === 'echo')).toBe(false);

    // Verify file persists disabled: true
    const parsedOff = JSON.parse(fs.readFileSync(path.join(tempDir, '.kin', 'mcp.json'), 'utf-8'));
    expect(parsedOff.mcpServers.toggleSrv.disabled).toBe(true);

    // Re-enable connector
    const toggleOn = await client.toggleConnector('project', 'toggleSrv', false);
    expect(toggleOn.success).toBe(true);
    expect(toggleOn.disabled).toBe(false);
    expect(toggleOn.toolsCount).toBe(1);
    expect(client.getAllTools().some((t) => t.name === 'echo')).toBe(true);

    client.shutdown();
  });

  it('4. McpClientManager: deleteConnector removes connector from file and terminates active process', async () => {
    const srv = createMockServerScript('del_srv.js', [{ name: 'ephemeral', description: 'Ephemeral', response: 'temp' }]);
    const client = new McpClientManager(tempDir);

    await client.saveConnector('project', 'toDelete', {
      command: process.execPath,
      args: [srv],
    });

    expect(client.getAllTools().some((t) => t.name === 'ephemeral')).toBe(true);

    const delRes = await client.deleteConnector('project', 'toDelete');
    expect(delRes.success).toBe(true);

    // Verify deleted from file
    const parsed = JSON.parse(fs.readFileSync(path.join(tempDir, '.kin', 'mcp.json'), 'utf-8'));
    expect(parsed.mcpServers.toDelete).toBeUndefined();

    // Verify tool evicted
    expect(client.getAllTools().some((t) => t.name === 'ephemeral')).toBe(false);

    client.shutdown();
  });

  it('5. McpClientManager: testConnector probes connection in complete isolation without polluting active servers', async () => {
    const srv = createMockServerScript('test_target.js', [
      { name: 'alpha', description: 'Alpha Tool', response: '1' },
      { name: 'beta', description: 'Beta Tool', response: '2' },
    ]);
    const client = new McpClientManager(tempDir);

    const testRes = await client.testConnector({
      command: process.execPath,
      args: [srv],
    });

    expect(testRes.success).toBe(true);
    expect(testRes.toolsCount).toBe(2);
    expect(testRes.tools).toContain('alpha');
    expect(testRes.tools).toContain('beta');
    expect(testRes.durationMs).toBeGreaterThan(0);

    // Active servers must remain clean (test server was temporary)
    expect(client.getAllServers().length).toBe(0);
    expect(client.getAllTools().length).toBe(0);

    // Invalid executable test
    const failRes = await client.testConnector({
      command: 'non_existent_executable_12345',
      args: [],
    });
    expect(failRes.success).toBe(false);
    expect(failRes.toolsCount).toBe(0);

    client.shutdown();
  });

  it('6. CoreServer REST Endpoints: GET, POST, TOGGLE, DELETE, and TEST for connectors', async () => {
    const dbPath = path.join(tempDir, 'core_test.sqlite');
    const srvScript = createMockServerScript('api_srv.js', [{ name: 'api_tool', description: 'API Tool', response: 'ok' }]);

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();
    server.workspaceRepo.createProject({
      id: 'proj-conn-e2e-test',
      workspaceId: 'ws-default',
      name: 'Connectors E2E Test Project',
      repoPath: tempDir,
      createdAt: Date.now(),
    });

    try {
      // 1. GET /api/mcp/connectors (initially clean)
      const getRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors?projectRoot=${encodeURIComponent(tempDir)}`);
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.success).toBe(true);
      expect(Array.isArray(getJson.connectors)).toBe(true);

      // 2. POST /api/mcp/connectors/save
      const saveRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'project',
          name: 'restConnector',
          config: {
            command: process.execPath,
            args: [srvScript],
          },
          projectRoot: tempDir,
        }),
      });
      expect(saveRes.status).toBe(200);
      const saveJson = await saveRes.json();
      expect(saveJson.success).toBe(true);
      expect(saveJson.connector.name).toBe('restConnector');
      expect(saveJson.toolsCount).toBe(1);

      // 3. GET /api/mcp/connectors/:name
      const singleRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/restConnector?projectRoot=${encodeURIComponent(tempDir)}`);
      expect(singleRes.status).toBe(200);
      const singleJson = await singleRes.json();
      expect(singleJson.success).toBe(true);
      expect(singleJson.connector.name).toBe('restConnector');

      // 4. POST /api/mcp/connectors/test
      const testRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            command: process.execPath,
            args: [srvScript],
          },
        }),
      });
      expect(testRes.status).toBe(200);
      const testJson = await testRes.json();
      expect(testJson.success).toBe(true);
      expect(testJson.toolsCount).toBe(1);
      expect(testJson.tools).toContain('api_tool');

      // 5. POST /api/mcp/connectors/toggle
      const toggleRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'project',
          name: 'restConnector',
          disabled: true,
          projectRoot: tempDir,
        }),
      });
      expect(toggleRes.status).toBe(200);
      const toggleJson = await toggleRes.json();
      expect(toggleJson.success).toBe(true);
      expect(toggleJson.disabled).toBe(true);

      // 6. DELETE /api/mcp/connectors/:name
      const delRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/restConnector?scope=project&projectRoot=${encodeURIComponent(tempDir)}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const delJson = await delRes.json();
      expect(delJson.success).toBe(true);

      // Verify it's gone
      const verifyRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/restConnector?projectRoot=${encodeURIComponent(tempDir)}`);
      expect(verifyRes.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('reports custom MCP discovery consent and unsupported sign-in through the HTTP API', async () => {
    const server = new CoreServer({ port: 0, dbPath: path.join(tempDir, 'mcp_oauth.sqlite'), requireIpcAuth: false });
    const port = await server.start();
    const discover = (body: object) => fetch(`http://127.0.0.1:${port}/api/oauth/mcp/discover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const resourceUrl = 'https://resource.example.org/tenant/mcp';
    try {
      const malformed = await discover({ resourceUrl: 1 });
      expect(malformed.status).toBe(400);
      const disabled = await discover({ resourceUrl });
      expect(disabled.status).toBe(403);
      expect(await disabled.json()).toMatchObject({ success: false, code: 'EGRESS_BLOCKED' });
      const unsupported = await discover({ resourceUrl, clientIdMetadataUrl: 'https://client.example.org/metadata.json' });
      expect(unsupported.status).toBe(501);
      expect(await unsupported.json()).toEqual({
        success: false,
        code: 'MCP_OAUTH_SIGN_IN_UNAVAILABLE',
        error: 'This endpoint discovers metadata. Start sign-in from a saved connector.',
      });
    } finally {
      await server.stop();
    }
  });

  it('7. Standard Connectors Server: end-to-end execution of calculate and query_sqlite tools', async () => {
    // Ensure standard connectors script is provisioned in tempGlobalDir
    const scriptPath = McpClientManager.ensureStandardConnectorsServer();
    expect(scriptPath).toBeDefined();
    expect(fs.existsSync(scriptPath!)).toBe(true);

    const client = new McpClientManager(tempDir);
    const testRes = await client.testConnector({
      command: process.execPath,
      args: [scriptPath!],
    });

    expect(testRes.success).toBe(true);
    expect(testRes.toolsCount).toBe(4);
    expect(testRes.tools).toContain('get_system_info');
    expect(testRes.tools).toContain('calculate');
    expect(testRes.tools).toContain('get_time');
    expect(testRes.tools).toContain('query_sqlite');

    // Mount server and call calculate tool
    await client.saveConnector('project', 'sysStandard', {
      command: process.execPath,
      args: [scriptPath!],
    });

    const calcResult = await client.callTool('sysStandard', 'calculate', { expression: '(100 * 2) + 25' });
    expect(calcResult.isError).toBeFalsy();
    expect(calcResult.content[0].text).toBe('225');

    const minResult = await client.callTool('sysStandard', 'calculate', { expression: 'Math.min(10, 20)' });
    expect(minResult.isError).toBeFalsy();
    expect(minResult.content[0].text).toBe('10');

    const powResult = await client.callTool('sysStandard', 'calculate', { expression: '2^8' });
    expect(powResult.isError).toBeFalsy();
    expect(powResult.content[0].text).toBe('256');

    // Call SQLite tool
    const sqlResult = await client.callTool('sysStandard', 'query_sqlite', { sql: 'SELECT 40 + 2 AS answer' });
    expect(sqlResult.isError).toBeFalsy();
    const rows = JSON.parse(sqlResult.content[0].text!);
    expect(rows[0].answer).toBe(42);

    // Call SQLite tool with prepared statement params
    const paramSqlResult = await client.callTool('sysStandard', 'query_sqlite', {
      sql: 'SELECT ? + ? AS sum_val',
      params: [15, 27],
    });
    expect(paramSqlResult.isError).toBeFalsy();
    const paramRows = JSON.parse(paramSqlResult.content[0].text!);
    expect(paramRows[0].sum_val).toBe(42);

    const query = async (sql: string, params?: number[]) => client.callTool('sysStandard', 'query_sqlite', {
      dbPath: 'connector.sqlite', sql, params,
    });
    const cte = await query('/* query */ WITH item(value) AS (VALUES (?)) SELECT value FROM item; -- final comment', [42]);
    expect(cte.isError).toBeFalsy();
    expect(JSON.parse(cte.content[0].text!)).toEqual([{ value: 42 }]);

    const created = await query('CREATE TABLE items (n INTEGER); INSERT INTO items VALUES (1);');
    expect(created.isError).toBeFalsy();
    const returning = await query('INSERT INTO items VALUES (?) RETURNING n;', [2]);
    expect(returning.isError).toBeFalsy();
    expect(JSON.parse(returning.content[0].text!)).toEqual([{ n: 2 }]);

    const mixed = await query('SELECT n FROM items; /* then */ DELETE FROM items;');
    expect(mixed.isError).toBe(true);
    expect(mixed.content[0].text).toContain('one SQL statement');
    const boundBatch = await query('INSERT INTO items VALUES (?); DELETE FROM items;', [3]);
    expect(boundBatch.isError).toBe(true);
    expect(boundBatch.content[0].text).toContain('one SQL statement');
    expect((await query('SELECT 1;\0DELETE FROM items;')).isError).toBe(true);
    const remaining = await query('SELECT n FROM items ORDER BY n;');
    expect(JSON.parse(remaining.content[0].text!)).toEqual([{ n: 1 }, { n: 2 }]);

    client.shutdown();
  });

  it('8. CoreServer REST: projectId scoping for test and delete endpoints with project boundary validation', async () => {
    const dbPath = path.join(tempDir, 'core_test2.sqlite');
    const srvScript = createMockServerScript('proj_api_srv.js', [{ name: 'scoped_tool', description: 'Scoped Tool', response: 'ok' }]);

    const server = new CoreServer({ port: 0, dbPath, requireIpcAuth: false });
    const port = await server.start();

    try {
      const projectId = 'proj-scoped-1';
      (server as any).workspaceRepo.createProject({
        id: projectId,
        workspaceId: 'ws-default',
        name: 'Test Scoped Project',
        repoPath: tempDir,
        createdAt: Date.now(),
      });

      // 1. Save connector using projectId
      const saveRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'project',
          name: 'projectScopedConn',
          config: {
            command: process.execPath,
            args: [srvScript],
          },
          projectId,
        }),
      });
      expect(saveRes.status).toBe(200);

      // 2. Test connector using projectId
      const testRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            command: process.execPath,
            args: [srvScript],
          },
          projectId,
        }),
      });
      expect(testRes.status).toBe(200);
      const testJson = await testRes.json();
      expect(testJson.success).toBe(true);
      expect(testJson.tools).toContain('scoped_tool');

      // 3. Delete connector using DELETE with query param projectId
      const delRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/projectScopedConn?scope=project&projectId=${encodeURIComponent(projectId)}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      const delJson = await delRes.json();
      expect(delJson.success).toBe(true);

      // Verify deletion from project
      const getRes = await fetch(`http://127.0.0.1:${port}/api/mcp/connectors/projectScopedConn?scope=project&projectId=${encodeURIComponent(projectId)}`);
      expect(getRes.status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});
