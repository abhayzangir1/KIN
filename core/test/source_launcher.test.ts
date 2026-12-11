import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { windowsAccountEnvironment } from '../../scripts/lib/windows-account-environment.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

it('rejects a runtime without the SQLite authorizer before opening its profile', async () => {
  const temp = await realpath(tmpdir());
  const fixture = await mkdtemp(path.join(temp, 'kin-runtime-capabilities-'));
  try {
    const profile = path.join(fixture, 'profile');
    await mkdir(profile);
    const shim = path.join(fixture, 'without-authorizer.cjs');
    await writeFile(shim, "require('node:sqlite').DatabaseSync.prototype.setAuthorizer = undefined;\n");
    await expect(promisify(execFile)(process.execPath, [
      '--require', shim, path.join(repoRoot, 'core', 'dist', 'start_daemon.js'),
    ], {
      cwd: fixture, windowsHide: true, timeout: 10_000,
      env: { ...process.env, KIN_DATA_DIR: profile, KIN_PORT: '0' },
    })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('KIN requires Node SQLite with FTS5, an authorizer, and statement column metadata.'),
    });
    expect(await readdir(profile)).toEqual([]);
  } finally {
    const safe = await realpath(fixture);
    expect(path.dirname(safe)).toBe(temp);
    expect(path.basename(safe)).toMatch(/^kin-runtime-capabilities-/);
    await rm(safe, { recursive: true, force: true, maxRetries: 4 });
  }
});

it.each(['production', 'development', 'development with a reserved port'])('starts the source %s workbench on its own daemon and shuts it down on EOF', async (mode) => {
  const temp = await realpath(tmpdir());
  const profile = await mkdtemp(path.join(temp, 'kin-source-launch-'));
  const args = ['--no-open'];
  const development = mode !== 'production';
  if (development) args.push('--dev');
  const windows = process.platform === 'win32';
  if (windows) {
    await writeFile(path.join(profile, 'node.cmd'), '@"%KIN_TEST_NODE_EXE%" %*\r\n');
  }
  const launcher = path.join(repoRoot, windows ? 'start.bat' : 'start.sh');
  const launchArgs = windows ? ['/d', '/s', '/c', `""${launcher}" ${args.join(' ')}"`] : [launcher, ...args];
  let collisionRequests = 0;
  const occupiedPort = createServer((_req, res) => {
    collisionRequests++;
    res.writeHead(418).end();
  });
  await new Promise<void>((resolve, reject) => {
    occupiedPort.once('error', reject);
    occupiedPort.listen(0, '127.0.0.1', resolve);
  });
  const collisionPort = (occupiedPort.address() as AddressInfo).port;
  const collisionOrigin = `http://127.0.0.1:${collisionPort}`;
  const reservedPortFixture = path.join(profile, 'reserve-port.cjs');
  if (mode === 'development with a reserved port') {
    await writeFile(reservedPortFixture, `
const { Server } = require('node:net');
const listen = Server.prototype.listen;
Server.prototype.listen = function(port, ...options) {
  if (port !== ${collisionPort}) return listen.call(this, port, ...options);
  process.nextTick(() => {
    console.error('Fixture simulated EACCES');
    const error = Object.assign(new Error('Fixture reserved port'), { code: 'EACCES' });
    this.emit('error', error);
  });
  return this;
};
`);
  }
  const env = {
    PATH: windows ? [profile, process.env.PATH].filter(Boolean).join(path.delimiter) : process.env.PATH,
    // DPAPI uses the real account profile. KIN state is isolated by the explicit data directory.
    ...(windows ? windowsAccountEnvironment() : {
      USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile, TEMP: profile, TMP: profile, HOME: profile,
    }),
    KIN_TEST_NODE_EXE: process.execPath,
    KIN_DATA_DIR: profile, KIN_DEFAULT_REPO_PATH: profile, KIN_PORT: '0', KIN_HEADLESS: 'true',
    KIN_ISOLATE_OLLAMA: 'true', KIN_ISOLATE_GLOBAL_MCP: 'true',
    KIN_DEV_UI_PORT: String(collisionPort),
    ...(mode === 'development with a reserved port' ? { NODE_OPTIONS: `--require "${reservedPortFixture.split(path.sep).join('/')}"` } : {}),
  };
  const child = spawn(windows ? (process.env.ComSpec || 'cmd.exe') : 'bash', launchArgs, {
    cwd: profile,
    windowsHide: true,
    windowsVerbatimArguments: windows,
    env,
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  try {
    let workbench: string | undefined;
    for (let attempt = 0; !workbench && attempt < 120 && child.exitCode === null; attempt++) {
      workbench = output.match(/KIN workbench: (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      if (!workbench) await delay(150);
    }
    const daemon = output.match(/Workforce engine running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    expect(workbench, output).toBeDefined();
    expect(daemon, output).toBeDefined();
    if (mode === 'development with a reserved port') expect(output).toContain('Fixture simulated EACCES');
    const token = (await readFile(path.join(profile, 'ipc_auth.token'), 'utf8')).trim();
    expect(output).not.toContain(token);
    const status = async (route: string, headers?: Record<string, string>) => {
      const response = await fetch(new URL(route, workbench!), { headers, signal: AbortSignal.timeout(3000) });
      await response.arrayBuffer();
      return response.status;
    };
    expect(await status('/')).toBe(200);
    expect(await status('/api/state')).toBe(401);
    expect(await status('/api/state', { 'x-ipc-token': token })).toBe(200);
    if (development) {
      const workbenchUrl = new URL(workbench!);
      const { origin } = workbenchUrl;
      expect(Number(workbenchUrl.port)).not.toBe(collisionPort);
      const authenticated = await fetch(new URL('/api/state', workbench!), {
        headers: { Origin: origin, 'x-ipc-token': token },
        signal: AbortSignal.timeout(3000),
      });
      expect(authenticated.status).toBe(200);
      expect(authenticated.headers.get('access-control-allow-origin')).toBe(origin);
      await authenticated.arrayBuffer();
      expect(await status('/api/state', { Origin: collisionOrigin, 'x-ipc-token': token })).toBe(403);
      expect(await status('/api/state', { Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'x-ipc-token': token })).toBe(403);
      expect(collisionRequests).toBe(0);
    } else {
      // Both daemons request an available port, so the profile lock decides ownership.
      const daemonScript = path.join(repoRoot, 'core', 'dist', 'start_daemon.js');
      await expect(promisify(execFile)(process.execPath, [daemonScript], {
        cwd: profile, env, timeout: 10000, windowsHide: true,
      })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Another KIN daemon is using this profile') });
      expect(await status('/api/health')).toBe(200);
    }
    child.stdin.end();
    expect(await Promise.race([closed, delay(7000, undefined, { ref: false })]), output).toEqual({ code: 0, signal: null });
    await expect(fetch(`${daemon}/api/health`, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    if (development) {
      await expect(fetch(workbench!, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    }
  } finally {
    child.stdin.on('error', () => {});
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      if (!await Promise.race([closed, delay(3500, undefined, { ref: false })])) child.kill();
    }
    await closed;
    if (occupiedPort.listening) await new Promise<void>(resolve => occupiedPort.close(() => resolve()));
    const safe = await realpath(profile);
    expect(path.dirname(safe)).toBe(temp);
    expect(path.basename(safe)).toMatch(/^kin-source-launch-/);
    await rm(safe, { recursive: true, force: true, maxRetries: 4 });
  }
}, 35_000);

if (process.platform === 'win32') {
  it('creates working-directory-specific Windows shortcuts for a source checkout', async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(path.join(temp, 'kin-source-shortcuts-'));
    try {
      const source = path.join(fixture, "KIN source ! O'Brien");
      const scripts = path.join(source, 'scripts');
      const desktop = path.join(fixture, 'test desktop');
      const programs = path.join(fixture, 'test programs');
      await mkdir(scripts, { recursive: true });
      await mkdir(desktop);
      await mkdir(programs);
      const target = path.join(source, 'start.bat');
      await copyFile(path.join(repoRoot, 'start.bat'), target);
      const helper = path.join(scripts, 'create-source-shortcuts.ps1');
      await copyFile(path.join(repoRoot, 'scripts', 'create-source-shortcuts.ps1'), helper);
      const check = path.join(fixture, 'check-shortcuts.ps1');
      await writeFile(check, `
$ErrorActionPreference = 'Stop'
& $env:KIN_TEST_SHORTCUT_HELPER -DesktopDirectory $env:KIN_TEST_DESKTOP -ProgramsDirectory $env:KIN_TEST_PROGRAMS | Out-Null
$shell = New-Object -ComObject WScript.Shell
foreach ($directory in @($env:KIN_TEST_DESKTOP, $env:KIN_TEST_PROGRAMS)) {
  $link = $shell.CreateShortcut((Join-Path $directory 'KIN (Workspace Launcher).lnk'))
  if ($link.TargetPath -cne $env:KIN_TEST_TARGET -or $link.WorkingDirectory -cne $env:KIN_TEST_SOURCE) {
    throw "Shortcut has incorrect target or working directory: $directory"
  }
}
`);
      await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', check], {
        cwd: fixture,
        windowsHide: true,
        timeout: 10_000,
        env: {
          ...process.env,
          KIN_TEST_SHORTCUT_HELPER: helper,
          KIN_TEST_DESKTOP: desktop,
          KIN_TEST_PROGRAMS: programs,
          KIN_TEST_TARGET: target,
          KIN_TEST_SOURCE: source,
        },
      });
    } finally {
      const safe = await realpath(fixture);
      expect(path.dirname(safe)).toBe(temp);
      expect(path.basename(safe)).toMatch(/^kin-source-shortcuts-/);
      await rm(safe, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 15_000);
}
