import { fork, spawn } from 'node:child_process';
import { createServer as createListener } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const development = args.includes('--dev') || args.includes('-d');
if (args.some(arg => !['--dev', '-d', '--no-open'].includes(arg))) {
  console.error('Usage: start [--dev] [--no-open]');
  process.exit(2);
}

const configuredUiPort = process.env.KIN_DEV_UI_PORT;
if (development && configuredUiPort !== undefined &&
    (!/^\d{1,5}$/.test(configuredUiPort) || Number(configuredUiPort) < 1 || Number(configuredUiPort) > 65535)) {
  console.error('KIN_DEV_UI_PORT must be an integer from 1 to 65535.');
  process.exit(2);
}

async function acquireCandidatePort() {
  const listener = createListener(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function listenForDevelopment(server, signal) {
  let port = server.config.server.port;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    let bindError;
    const captureBindError = error => { bindError = error; };
    server.httpServer.once('error', captureBindError);
    try {
      await server.listen(port);
      return;
    } catch (error) {
      if (attempt >= 5 || !['EADDRINUSE', 'EACCES'].includes(bindError?.code)) throw error;
    } finally {
      server.httpServer.off('error', captureBindError);
    }
    port = await acquireCandidatePort();
  }
}

const daemon = fork(path.join(root, 'core/dist/start_daemon.js'), [], {
  cwd: root,
  execArgv: [],
  stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
});
daemon.stdin.on('error', () => {});
const exited = new Promise(resolve => daemon.once('close', code => resolve(code)));
const ready = new Promise((resolve, reject) => {
  daemon.once('error', reject);
  daemon.once('exit', code => reject(new Error(`KIN daemon exited during startup (${code ?? 'signal'}).`)));
  daemon.on('message', message => {
    if (message?.type === 'kin-ready' && Number.isInteger(message.port) && message.port > 0 && message.port <= 65535) {
      resolve(message);
    }
  });
});

let stopping = false;
let vite;
let viteListening;
let viteShutdown;
const startupAbort = new AbortController();
let startupStage = 'daemon readiness';
function stopVite() {
  if (vite && !viteShutdown) {
    viteShutdown = Promise.resolve(viteListening).catch(() => {}).then(() => vite.close()).catch(error => {
      console.error(`KIN development server shutdown failed: ${error.message}`);
      process.exitCode = 1;
    });
  }
  return viteShutdown;
}

function stop() {
  if (stopping) return;
  stopping = true;
  startupAbort.abort();
  stopVite();
  daemon.stdin.end();
  const timeout = setTimeout(() => daemon.kill(), 10_000);
  timeout.unref();
  void exited.then(() => clearTimeout(timeout));
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
if (!process.stdin.isTTY) {
  process.stdin.once('end', stop);
  process.stdin.resume();
}

const startupTimeout = setTimeout(() => {
  console.error(`KIN startup timed out during ${startupStage}. Check the daemon and development server output.`);
  process.exitCode = 1;
  stop();
}, 45_000);
startupTimeout.unref();

try {
  const { port, dataDirectory } = await ready;
  if (!stopping) {
    let address = `http://127.0.0.1:${port}/`;
    if (development) {
      process.env.KIN_PORT = String(port);
      startupStage = 'loading Vite';
      const { createServer } = await import('vite');
      startupStage = 'configuring Vite';
      const uiPort = configuredUiPort === undefined ? undefined : Number(configuredUiPort);
      vite = await createServer({ root: path.join(root, 'ui'), server: { port: uiPort, strictPort: true } });
      if (!stopping) {
        startupStage = 'binding the development listener';
        viteListening = listenForDevelopment(vite, startupAbort.signal);
        await viteListening;
        const listener = vite.httpServer?.address();
        if (!listener || typeof listener === 'string' || listener.address !== '127.0.0.1') {
          throw new Error('KIN development server did not bind to IPv4 loopback.');
        }
        address = `http://127.0.0.1:${listener.port}/`;
        for (const [route, type] of [['/', 'text/html'], ['/api/health', 'application/json']]) {
          startupStage = `checking development route ${route}`;
          const probe = await fetch(new URL(route, address), {
            headers: { Connection: 'close' }, signal: startupAbort.signal,
          });
          await probe.arrayBuffer();
          if (probe.status !== 200 || !probe.headers.get('content-type')?.startsWith(type)) {
            throw new Error(`KIN development readiness check failed for ${route} (HTTP ${probe.status}).`);
          }
        }
      }
      if (stopping) stopVite();
    }
    if (!stopping) {
      clearTimeout(startupTimeout);
      console.log(`KIN workbench: ${address}`);
      console.log(`Pair the browser with the IPC token in ${path.join(dataDirectory, 'ipc_auth.token')}`);
      if (!args.includes('--no-open')) {
        const [opener, ...openArgs] = process.platform === 'win32'
          ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', address]
          : [process.platform === 'darwin' ? 'open' : 'xdg-open', address];
        const browser = spawn(opener, openArgs, { stdio: 'ignore', windowsHide: true });
        browser.on('error', () => console.warn(`Open ${address} in your browser.`));
        browser.unref();
      }
    }
  }
  const code = await exited;
  if (!stopping) process.exitCode = code || 1;
} catch (error) {
  if (!stopping) {
    console.error(error.message);
    process.exitCode = 1;
    stop();
  }
  await exited;
} finally {
  clearTimeout(startupTimeout);
  process.stdin.pause();
  await stopVite();
}
