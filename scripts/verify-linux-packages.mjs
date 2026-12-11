import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

assert.equal(process.platform, 'linux', 'Native package verification requires Linux.');
assert.ok(process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS, 'Run in X11 with a session bus.');
assert.ok(process.argv[2], 'Usage: node scripts/verify-linux-packages.mjs PACKAGE_DIRECTORY');
const directory = path.resolve(process.argv[2]);
const filenames = await readdir(directory);
const exec = promisify(execFile);
const temp = await realpath(tmpdir());
const scratch = await mkdtemp(path.join(temp, 'kin-native-linux-'));

function asset(extension) {
  const candidates = filenames.filter(name => name.endsWith(extension));
  assert.equal(candidates.length, 1, `Expected one ${extension} to verify.`);
  return path.join(directory, candidates[0]);
}

async function freePort() {
  const server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitUntil(check, timeout) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await check()) return true;
    await delay(200);
  }
  return false;
}

async function verifyDesktop(label, executable, extraEnv = {}) {
  const fixture = path.join(scratch, label);
  const profile = path.join(fixture, 'profile');
  const workspace = path.join(fixture, 'workspace');
  await mkdir(profile, { recursive: true });
  await mkdir(workspace);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH, LANG: process.env.LANG,
    DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    XDG_CONFIG_HOME: path.join(fixture, 'config'),
    XDG_CACHE_HOME: path.join(fixture, 'cache'),
    XDG_DATA_HOME: path.join(fixture, 'data'),
    TMPDIR: fixture, GDK_BACKEND: 'x11', LIBGL_ALWAYS_SOFTWARE: '1',
    KIN_DATA_DIR: profile, KIN_DEFAULT_REPO_PATH: workspace, KIN_PORT: String(port),
    KIN_HEADLESS: 'true', KIN_ISOLATE_OLLAMA: 'true', KIN_ISOLATE_GLOBAL_MCP: 'true',
    ...extraEnv,
  };
  const child = spawn(executable, [], { env, cwd: workspace, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let spawnError;
  let output = '';
  child.on('error', error => { spawnError = error; });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', data => { output = (output + data).slice(-8000); });
  }
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const get = (route, headers) => fetch(origin + route, { headers, signal: AbortSignal.timeout(2000) });
  async function status(route, headers) {
    const response = await get(route, headers);
    await response.body?.cancel();
    return response.status;
  }
  const healthStatus = () => status('/api/health').catch(() => undefined);
  function terminate(signal) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  try {
    assert.ok(await waitUntil(async () => {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited during startup.`);
      return await healthStatus() === 200;
    }, 60_000), `${label} did not start its bundled daemon.`);

    const windows = await exec('xdotool', ['search', '--onlyvisible', '--name', '^KIN'], { timeout: 3000 });
    assert.match(windows.stdout, /^\d+/m, 'The package must show a native KIN window.');
    const ui = await get('/');
    assert.equal(ui.status, 200);
    assert.equal(ui.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await ui.text(), /id="root"/, 'The bundled daemon must serve the UI.');
    assert.equal(await status('/api/state'), 401);
    const tokenFile = path.join(profile, 'ipc_auth.token');
    assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
    const headers = { 'x-ipc-token': (await readFile(tokenFile, 'utf8')).trim() };
    assert.equal(await status('/api/state', headers), 200);
    assert.equal(await status('/api/state', { ...headers, Origin: 'https://example.invalid' }), 403);
    const egress = await get('/api/settings/egress', headers);
    assert.equal(egress.status, 200);
    assert.equal((await egress.json()).consent.masterEgressEnabled, false);

    terminate('SIGTERM');
    assert.ok(await Promise.race([closed, delay(6000, null, { ref: false })]), `${label} shell did not stop.`);
    assert.ok(await waitUntil(async () => await healthStatus() === undefined, 8000), `${label} daemon survived its shell.`);
    console.log(`${label} verified: native X11 window, bundled daemon and UI, IPC authentication, default-deny egress, and cleanup.`);
  } catch (error) {
    for (const file of ['kin-desktop.log', 'kin-core.log']) {
      const log = await readFile(path.join(profile, file), 'utf8').catch(() => '');
      if (log) console.error(log.slice(-8000));
    }
    if (output) console.error(output);
    throw error;
  } finally {
    terminate('SIGKILL');
    await closed;
  }
}

try {
  const extracted = path.join(scratch, 'deb');
  await exec('dpkg-deb', ['--extract', asset('.deb'), extracted], { timeout: 60_000 });
  await verifyDesktop('Debian', path.join(extracted, 'usr', 'bin', 'kin-desktop'));
  await verifyDesktop('AppImage', asset('.AppImage'), { APPIMAGE_EXTRACT_AND_RUN: '1' });
} finally {
  const actual = await realpath(scratch);
  assert.equal(path.dirname(actual), temp);
  assert.match(path.basename(actual), /^kin-native-linux-/);
  await rm(actual, { recursive: true, force: true });
}
