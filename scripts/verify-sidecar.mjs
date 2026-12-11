import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { windowsAccountEnvironment } from './lib/windows-account-environment.mjs';

const basename = process.platform === 'win32' ? 'kin-core.exe' : 'kin-core';
const source = path.resolve(process.argv[2] || `src-tauri/binaries/${basename}`);
const tempRoot = await realpath(tmpdir());
const sandbox = await mkdtemp(path.join(tempRoot, 'kin-sidecar-'));
let child;
let exited;
let childError;
let output = '';
let connector;

const cwd = path.join(sandbox, 'isolated');
const data = path.join(cwd, 'data');
const executable = path.join(cwd, basename);
const emptyPath = path.join(sandbox, 'empty-path');

async function verifyStandardConnector() {
  const processUnderTest = spawn(executable, ['--kin-standard-mcp'], {
    cwd,
    windowsHide: true,
    env: { PATH: emptyPath, SystemRoot: process.env.SystemRoot },
  });
  const closed = once(processUnderTest, 'close');
  const stdout = [];
  const stderr = [];
  processUnderTest.stdout.on('data', chunk => stdout.push(chunk));
  processUnderTest.stderr.on('data', chunk => stderr.push(chunk));
  processUnderTest.stdin.on('error', () => {});
  const calls = [
    { name: 'calculate', arguments: { expression: '(6 * 7)' } },
    { name: 'query_sqlite', arguments: { sql: '/* packaged connector */ WITH answer(result) AS (VALUES (?)) SELECT result FROM answer;', params: [42] } },
    { name: 'get_system_info', arguments: {} },
    { name: 'get_time', arguments: { timezone: 'UTC' } },
  ];
  processUnderTest.stdin.end(calls.map((params, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params })).join('\n') + '\n');
  try {
    assert.deepEqual(await Promise.race([closed, delay(5000, undefined, { ref: false })]), [0, null], Buffer.concat(stderr).toString());
    const responses = Buffer.concat(stdout).toString().trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(responses.length, calls.length);
    const results = responses.map(({ id, result }, index) => {
      assert.equal(id, index);
      assert.ok(!result?.isError, JSON.stringify(result));
      return result.content[0].text;
    });
    assert.equal(results[0], '42');
    assert.deepEqual(JSON.parse(results[1]), [{ result: 42 }]);
    assert.equal(JSON.parse(results[2]).platform, process.platform);
    assert.match(results[3], /UTC/);
  } finally {
    if (processUnderTest.exitCode === null && processUnderTest.signalCode === null) processUnderTest.kill();
    await closed;
  }
}

function spawnSidecarProcess({ profile = data, dbPath } = {}) {
  return spawn(executable, [], {
    cwd,
    windowsHide: true,
    env: {
      PATH: emptyPath,
      ...(process.platform === 'win32' ? windowsAccountEnvironment() : {
        USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
      }),
      HOME: cwd,
      XDG_DATA_HOME: cwd,
      TEMP: sandbox,
      TMPDIR: sandbox,
      KIN_DATA_DIR: profile,
      ...(dbPath ? { KIN_DB_PATH: dbPath } : {}),
      KIN_PORT: '0',
      KIN_DEFAULT_REPO_PATH: cwd,
      KIN_HEADLESS: 'true',
      KIN_ISOLATE_OLLAMA: 'true',
      KIN_SLACK_CLIENT_ID: 'disposable-sidecar-slack-client',
    },
  });
}

function spawnSidecar() {
  output = '';
  childError = undefined;
  child = spawnSidecarProcess();
  child.on('error', (err) => { childError = err; });
  child.stdin.on('error', () => {});
  exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => { output = (output + chunk).slice(-16_384); });
  }
}

async function assertOwnershipConflict(options, message) {
  const contender = spawnSidecarProcess(options);
  const closed = new Promise(resolve => contender.once('close', (code, signal) => resolve({ code, signal })));
  let diagnostics = '';
  for (const stream of [contender.stdout, contender.stderr]) {
    stream.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-16_384); });
  }
  try {
    const status = await Promise.race([once(contender, 'exit'), delay(5000, undefined, { ref: false })]);
    assert.deepEqual(status, [1, null], diagnostics);
    await closed;
    assert.match(diagnostics, message);
    assert.doesNotMatch(diagnostics, /Workforce engine running on/);
  } finally {
    if (contender.exitCode === null && contender.signalCode === null) contender.kill();
    await closed;
  }
}

async function startSidecar() {
  spawnSidecar();
  let address;
  const deadline = Date.now() + 30_000;
  while (!address && Date.now() < deadline && child.exitCode === null && !childError) {
    address = output.match(/Workforce engine running on (http:\/\/127\.0\.0\.1:[1-9]\d*)/)?.[1];
    if (!address) await delay(200);
  }
  if (childError) throw childError;
  assert.ok(address, 'sidecar readiness');
  return address;
}

async function stopSidecar() {
  child.stdin.end();
  const shutdown = await Promise.race([exited, delay(5000, undefined, { ref: false })]);
  assert.deepEqual(shutdown, { code: 0, signal: null }, 'graceful sidecar shutdown on stdin EOF');
}

try {
  await mkdir(data, { recursive: true });
  await mkdir(emptyPath);
  const looseUi = path.join(cwd, 'dist');
  await mkdir(looseUi);
  await writeFile(path.join(looseUi, 'index.html'), '<html><body>Loose UI fixture</body></html>');
  await copyFile(source, executable);
  if (process.platform !== 'win32') await chmod(executable, 0o700);
  await verifyStandardConnector();
  let address = await startSidecar();
  const request = (route, options) => fetch(`${address}${route}`, { ...options, signal: AbortSignal.timeout(3000) });
  const health = await request('/api/health');
  assert.equal(health.status, 200, 'health probe');
  const originalDatabase = path.join(data, 'kin_storage.sqlite');
  const alternateDatabase = path.join(data, 'alternate.sqlite');
  const alternateProfile = path.join(sandbox, 'other-profile');
  await assertOwnershipConflict({ dbPath: alternateDatabase }, /Another KIN daemon is using this profile/);
  await assertOwnershipConflict({ profile: alternateProfile, dbPath: originalDatabase }, /Another KIN daemon is using this database/);
  await assert.rejects(stat(alternateDatabase), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(alternateProfile, 'vault.key')), { code: 'ENOENT' });
  assert.equal((await request('/api/health')).status, 200, 'the original daemon still owns the profile');
  const root = await request('/');
  assert.equal(root.status, 200, 'embedded UI');
  assert.equal(root.headers.get('x-content-type-options'), 'nosniff');
  const html = await root.text();
  assert.match(html, /id="root"/);
  assert.ok(!html.includes('Loose UI fixture'), 'packaged UI is independent of the working directory');
  const stylesheetPath = html.match(/<link\b[^>]*rel="stylesheet"[^>]*href="\.\/(assets\/[^"/]+\.css)"/)?.[1];
  assert.ok(stylesheetPath, 'packaged UI stylesheet');
  const stylesheet = await request(`/${stylesheetPath}`);
  assert.equal(stylesheet.status, 200);
  const css = await stylesheet.text();
  const notices = await request('/assets/font-licenses.txt');
  assert.equal(notices.status, 200, 'font notices');
  const licenses = await notices.text();
  const fontAssets = new Set([...css.matchAll(/url\(\.\/([\w-]+\.woff2)\)/g)].map(match => match[1]));
  for (const font of ['inter', 'plus-jakarta-sans', 'outfit', 'geist', 'jetbrains-mono']) {
    assert.ok(licenses.includes(`@fontsource-variable/${font}\n`), `license notice for ${font}`);
    assert.ok([...fontAssets].some(asset => asset.startsWith(`${font}-latin-wght-normal-`)), `packaged font face for ${font}`);
  }
  for (const asset of fontAssets) {
    const response = await request(`/assets/${asset}`);
    assert.equal(response.status, 200, asset);
    assert.equal(response.headers.get('content-type'), 'font/woff2');
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString('ascii'), 'wOF2');
  }
  assert.equal((await request('/', { headers: { Origin: 'https://fixture.invalid' } })).status, 403);
  assert.equal((await request('/api/state')).status, 401);
  const token = (await readFile(path.join(data, 'ipc_auth.token'), 'utf8')).trim();
  const key = path.join(data, 'vault.key');
  if (process.platform === 'win32') {
    assert.ok((await readFile(key, 'utf8')).startsWith('kin-dpapi:v1:'), 'Windows vault protection');
  } else {
    assert.equal((await stat(key)).mode & 0o777, 0o600, 'vault key permissions');
    assert.equal((await stat(path.join(data, 'ipc_auth.token'))).mode & 0o777, 0o600, 'IPC token permissions');
  }
  assert.ok((await stat(path.join(data, 'kin_storage.sqlite'))).size > 0, 'persistent SQLite profile');
  assert.equal((await request('/api/state', { headers: { 'x-ipc-token': token } })).status, 200);
  const issued = await request('/api/events/ticket', { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: address } });
  assert.equal(issued.status, 201);
  const { ticket } = await issued.json();
  const streamPath = `/api/events?ticket=${encodeURIComponent(ticket)}`;
  const stream = await request(streamPath);
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') || '', /^text\/event-stream/);
  await stream.body.cancel();
  assert.equal((await request(streamPath)).status, 401);
  const auth = { 'x-ipc-token': token };
  assert.equal((await request('/api/system/desktop-update/check', { method: 'POST' })).status, 401);
  const updateCheck = await request('/api/system/desktop-update/check', { method: 'POST', headers: auth });
  assert.equal(updateCheck.status, 403);
  assert.equal((await updateCheck.json()).code, 'EGRESS_BLOCKED');
  const installerSelection = { tag: 'v999.0.0', name: 'KIN_999.0.0_amd64.deb', sha256: '0'.repeat(64) };
  const installerRequest = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(installerSelection) };
  assert.equal((await request('/api/system/desktop-update/download', installerRequest)).status, 401);
  const blockedInstaller = await request('/api/system/desktop-update/download', {
    ...installerRequest, headers: { ...installerRequest.headers, ...auth },
  });
  assert.equal(blockedInstaller.status, 403);
  assert.equal((await blockedInstaller.json()).code, 'EGRESS_BLOCKED');
  const providerProbe = await request('/api/models/verify-key', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'openai_compatible', baseUrl: 'https://model-provider.example.invalid/v1', apiKey: 'fixture-only',
    }),
  });
  assert.equal(providerProbe.status, 200);
  const blockedProvider = await providerProbe.json();
  assert.equal(blockedProvider.working, false);
  assert.equal(blockedProvider.modelCount, 0);
  assert.match(blockedProvider.message, /EGRESS_BLOCKED/);
  const createdChannel = await request('/api/channels', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'audit-workspace-notes', projectId: 'proj-kin' }),
  });
  assert.equal(createdChannel.status, 201);
  const channelRoute = `/api/channels/${(await createdChannel.json()).channel.id}`;
  const originalMessage = 'Keep the operating system notes exactly as written.';
  const stored = await request('/api/channels/chan-general/messages', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: originalMessage, senderType: 'human' }),
  });
  assert.equal(stored.status, 201);
  const messageId = (await stored.json()).message.id;
  const slackAuthorize = '/api/oauth/authorize/slack';
  const blockedOauth = await request(slackAuthorize, { method: 'POST', headers: auth });
  assert.equal(blockedOauth.status, 403);
  assert.equal((await blockedOauth.json()).code, 'EGRESS_BLOCKED');
  const resourceUrl = 'https://connector.example.org/mcp';
  const discover = (body) => request('/api/oauth/mcp/discover', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ resourceUrl, ...body }),
  });
  const blockedDiscovery = await discover();
  assert.equal(blockedDiscovery.status, 403);
  assert.equal((await blockedDiscovery.json()).code, 'EGRESS_BLOCKED');
  const unavailableSignIn = await discover({ clientIdMetadataUrl: 'https://client.example.org/client.json' });
  assert.equal(unavailableSignIn.status, 501);
  assert.equal((await unavailableSignIn.json()).code, 'MCP_OAUTH_SIGN_IN_UNAVAILABLE');
  const setEgress = (enabled) => request('/api/settings/egress', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ masterEgressEnabled: enabled }),
  });
  assert.equal((await setEgress(true)).status, 200);
  try {
    const oauth = await request(slackAuthorize, { method: 'POST', headers: auth });
    assert.equal(oauth.status, 200);
    assert.equal(oauth.headers.get('cache-control'), 'no-store');
    const authorization = new URL((await oauth.json()).authUrl);
    assert.equal(authorization.origin, 'https://slack.com');
    assert.equal(authorization.searchParams.get('redirect_uri'), `http://localhost:${new URL(address).port}/api/oauth/callback`);
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authorization.searchParams.get('scope'), '');
    assert.ok(authorization.searchParams.has('user_scope'));
  } finally {
    assert.equal((await setEgress(false)).status, 200);
  }
  const reloaded = await request('/api/mcp/reload', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(reloaded.status, 200);
  const standardTools = (await reloaded.json()).servers.find(server => server.name === 'system')?.tools;
  assert.deepEqual(standardTools?.sort(), ['calculate', 'get_system_info', 'get_time', 'query_sqlite'], 'built-in connector launches without Node on PATH');
  const connectors = await request('/api/mcp/connectors', { headers: auth });
  assert.equal(connectors.status, 200);
  const profileMcp = path.join(data, 'mcp.json');
  assert.equal(path.normalize((await connectors.json()).globalPath), path.normalize(profileMcp));
  const savedConnector = await request('/api/mcp/connectors/save', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', name: 'portableFixture', config: { url: 'http://127.0.0.1:1/mcp', disabled: true } }),
  });
  assert.equal(savedConnector.status, 200);
  assert.ok(JSON.parse(await readFile(profileMcp, 'utf8')).mcpServers.portableFixture.disabled);
  await assert.rejects(stat(path.join(cwd, '.kin', 'mcp.json')), { code: 'ENOENT' });
  const credential = await request('/api/settings/credentials', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'openrouter', keyName: 'sidecar-fixture', apiKey: 'disposable-ci-fixture-credential' }),
  });
  assert.equal(credential.status, 201);
  const { credential: { id: credentialId } } = await credential.json();

  const connectorToken = 'disposable-mcp-fixture-authorization';
  const methods = [];
  const sessions = new Set();
  let nextSessionId = 0;
  const protocol = '2025-11-25';
  connector = createServer(async (req, res) => {
    if (req.headers.authorization !== connectorToken) {
      res.writeHead(401).end();
      return;
    }
    const sessionId = req.headers['mcp-session-id'];
    const sessionIsValid = sessions.has(sessionId) && req.headers['mcp-protocol-version'] === protocol;
    if (req.method === 'DELETE') {
      if (!sessionIsValid) return res.writeHead(400).end();
      sessions.delete(sessionId);
      methods.push('DELETE');
      return res.writeHead(204).end();
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { id, method } = JSON.parse(raw);
      methods.push(method);
      if (!req.headers.accept?.includes('application/json') || !req.headers.accept.includes('text/event-stream')) {
        return res.writeHead(406).end();
      }
      if (method === 'initialize') {
        if (sessionId) return res.writeHead(400).end();
        const id = `isolated-sidecar-session-${++nextSessionId}`;
        sessions.add(id);
        res.setHeader('mcp-session-id', id);
      } else if (!sessionIsValid) {
        return res.writeHead(400).end();
      }
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result = method === 'initialize'
        ? { protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { tools: [{ name: 'sidecar_fixture', inputSchema: { type: 'object' } }] };
      const message = JSON.stringify({ jsonrpc: '2.0', id, result });
      if (method === 'tools/list') {
        return res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${message}\n\n`);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(message);
    } catch {
      res.writeHead(400).end();
    }
  });
  connector.listen(0, '127.0.0.1');
  await once(connector, 'listening');
  const probe = await request('/api/mcp/connectors/test', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: {
      url: `http://127.0.0.1:${connector.address().port}/mcp`,
      headers: { Authorization: connectorToken },
    } }),
  });
  assert.equal(probe.status, 200);
  const probeBody = await probe.text();
  assert.ok(!probeBody.includes(connectorToken));
  const result = JSON.parse(probeBody);
  assert.equal(result.success, true, probeBody);
  assert.deepEqual(result.tools, ['sidecar_fixture']);
  // Keep the upstream socket available through shutdown to exercise the Windows exit path.
  await stopSidecar();
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list', 'DELETE']);
  assert.equal(sessions.size, 0, 'authenticated MCP probe releases its session');

  const standardScript = path.join(data, 'servers', 'kin_standard_connectors.js');
  const currentStandardSource = await readFile(standardScript, 'utf8');
  const previousStandardSource = (await readFile(new URL('./fixtures/kin-standard-before-row-metadata.js.txt', import.meta.url), 'utf8'))
    .replace(/\r\n/g, '\n');
  const olderStandardSource = previousStandardSource
    .replace("    base.endsWith('.pending_restore') ||\n", '')
    .replace("    base.startsWith('vault.key.') ||", "    base === 'vault.key.next' ||");
  assert.equal(createHash('sha256').update(previousStandardSource).digest('hex'), 'b46429b611aa4249b3981b3f29cc2e522809a722a256815085707e3c27ae165c');
  assert.equal(createHash('sha256').update(olderStandardSource).digest('hex'), '75075e53d944b894bcd4d2cd17b98e0b7146f729047d9dc6b36e68b3c56fb9d3');
  assert.notEqual(previousStandardSource, currentStandardSource);
  await writeFile(standardScript, previousStandardSource);

  const keyBackup = path.join(sandbox, 'saved-vault-key');
  await rename(key, keyBackup);
  spawnSidecar();
  const rejected = await Promise.race([exited, delay(10000, undefined, { ref: false })]);
  assert.deepEqual(rejected, { code: 1, signal: null }, 'startup refuses to replace a missing vault key');
  assert.match(output, /Vault key is missing from a profile that already uses it/);
  await assert.rejects(stat(key), { code: 'ENOENT' });

  await rename(keyBackup, key);
  address = await startSidecar();
  const [channel, history, tasks, goals] = await Promise.all([
    request(channelRoute, { headers: auth }),
    request('/api/channels/chan-general/messages', { headers: auth }),
    request('/api/tasks?projectId=proj-kin', { headers: auth }),
    request('/api/goals?projectId=proj-kin', { headers: auth }),
  ]);
  assert.equal(history.status, 200);
  assert.equal(tasks.status, 200);
  assert.equal(goals.status, 200);
  assert.deepEqual({
    channelStatus: channel.status,
    message: (await history.json()).messages.find(message => message.id === messageId)?.content,
    tasks: (await tasks.json()).tasks.length,
    goals: (await goals.json()).goals.length,
  }, { channelStatus: 200, message: originalMessage, tasks: 0, goals: 0 },
  'restart must preserve operator data and a real project must start without demo goals or tasks');
  assert.equal(await readFile(standardScript, 'utf8'), currentStandardSource, 'previous built-in connector upgraded during profile startup');
  const upgraded = await request('/api/mcp/servers', { headers: auth });
  assert.equal(upgraded.status, 200);
  assert.equal((await upgraded.json()).servers.find(server => server.name === 'system')?.toolsCount, 4);
  const restored = await request('/api/settings/credentials', { headers: auth });
  assert.equal(restored.status, 200);
  const body = await restored.text();
  assert.ok(JSON.parse(body).credentials.some(entry => entry.id === credentialId));
  assert.ok(!body.includes('disposable-ci-fixture-credential'));
  const backup = await request('/api/system/backup', { headers: auth });
  assert.equal(backup.status, 200);
  const backupBytes = await backup.arrayBuffer();
  const planned = await request('/api/projects/proj-kin/goals', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Document the operating system', description: originalMessage }),
  });
  assert.equal(planned.status, 201);
  const { goal: operatorGoal, initialTask: operatorTask } = await planned.json();
  assert.equal(child.kill('SIGKILL'), true, 'force a sidecar exit');
  assert.ok(await Promise.race([exited, delay(5000, undefined, { ref: false })]), 'forced sidecar exit');
  await writeFile(standardScript, olderStandardSource);
  address = await startSidecar();
  assert.equal(await readFile(standardScript, 'utf8'), currentStandardSource, 'earlier built-in connector upgraded after a forced exit');
  assert.equal((await request('/api/settings/credentials', { headers: auth })).status, 200, 'a new daemon opens the same profile after a forced exit');
  const savedGoal = await request(`/api/goals/${operatorGoal.id}`, { headers: auth });
  assert.equal(savedGoal.status, 200);
  assert.deepEqual((await savedGoal.json()).goal, operatorGoal);
  const savedTasks = await request('/api/tasks?projectId=proj-kin', { headers: auth });
  assert.equal(savedTasks.status, 200);
  const savedTask = (await savedTasks.json()).tasks.find(task => task.id === operatorTask.id);
  assert.equal(savedTask?.title, operatorTask.title);
  assert.equal(savedTask?.description, operatorTask.description);
  assert.equal(savedTask?.status, 'ready');

  async function stageSnapshot(bytes) {
    const response = await request('/api/system/restore', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/octet-stream', 'x-kin-restore': '1' },
      body: bytes,
    });
    assert.equal(response.status, 200, await response.text());
  }
  await stageSnapshot(backupBytes);
  assert.equal((await request(`/api/goals/${operatorGoal.id}`, { headers: auth })).status, 200);
  await stopSidecar();
  address = await startSidecar();
  assert.equal((await request(`/api/goals/${operatorGoal.id}`, { headers: auth })).status, 404);
  const recoveryDirs = (await readdir(data)).filter(name => name.startsWith('kin_storage.sqlite.pre-restore-'));
  assert.equal(recoveryDirs.length, 1);
  await stageSnapshot(await readFile(path.join(data, recoveryDirs[0], 'kin_storage.sqlite')));
  await stopSidecar();
  address = await startSidecar();
  const recoveredGoal = await request(`/api/goals/${operatorGoal.id}`, { headers: auth });
  assert.equal(recoveredGoal.status, 200);
  assert.deepEqual((await recoveredGoal.json()).goal, operatorGoal);
  await stopSidecar();
  console.log('Isolated sidecar verified: profile and database ownership, workspace data preservation across restart, embedded UI, origin checks, default-deny provider and OAuth verification, authenticated events and MCP, standard connector execution without Node on PATH, vault recovery, database restore and rollback, and shutdown.');
} catch (err) {
  if (output) console.error(output);
  throw err;
} finally {
  if (child) {
    child.stdin.end();
    await Promise.race([exited, delay(3500, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  if (connector?.listening) {
    connector.closeAllConnections();
    await new Promise(resolve => connector.close(resolve));
  }
  const cleanupPath = await realpath(sandbox);
  assert.equal(path.dirname(cleanupPath), tempRoot);
  assert.match(path.basename(cleanupPath), /^kin-sidecar-/);
  await rm(cleanupPath, { recursive: true, force: true, maxRetries: 4 });
}
