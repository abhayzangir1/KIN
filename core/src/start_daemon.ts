// ============================================================================
// KIN CORE DAEMON ENTRYPOINT
// Launches the local CoreServer on port 54321 with SQLite persistence.
// ============================================================================

import { CoreServer } from './server/core_server.js';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { getDataDirectory } from './storage/data_directory.js';
import { acquireDaemonOwnership } from './storage/daemon_ownership.js';

// Check the actual SQLite build before opening any operator profile.
{
  const runtimeProbe = new DatabaseSync(':memory:');
  try {
    runtimeProbe.exec('CREATE VIRTUAL TABLE runtime_fts_check USING fts5(content)');
    if (!('setAuthorizer' in runtimeProbe) || typeof runtimeProbe.setAuthorizer !== 'function' ||
        typeof runtimeProbe.prepare('SELECT 1').columns !== 'function') {
      throw new Error('SQLite does not provide authorization and statement column metadata.');
    }
  } catch (cause) {
    throw new Error(`KIN requires Node SQLite with FTS5, an authorizer, and statement column metadata. Found Node ${process.version}.`, { cause });
  } finally {
    runtimeProbe.close();
  }
}

const desktopToken = process.env.KIN_INTERNAL_DESKTOP_TOKEN;
const desktopInstance = process.env.KIN_INTERNAL_DESKTOP_INSTANCE;
if ((desktopToken !== undefined || desktopInstance !== undefined) &&
    (!/^[a-f0-9]{64}$/.test(desktopToken ?? '') || !/^[a-f0-9]{64}$/.test(desktopInstance ?? ''))) {
  throw new Error('The desktop supervisor supplied invalid launch credentials.');
}

const moduleUrl = import.meta.url;
const moduleDir = moduleUrl
  ? path.dirname(fileURLToPath(moduleUrl))
  : (typeof __dirname !== 'undefined' ? __dirname : process.cwd());

// Automatically load .env if available
const dataDirEnv = path.resolve(getDataDirectory(), '.env');
const envCandidates = process.env.KIN_DATA_DIR?.trim()
  ? [dataDirEnv]
  : [
      path.resolve(process.cwd(), '.env'),
      path.resolve(process.cwd(), '..', '.env'),
      path.resolve(moduleDir, '../../.env'),
      path.resolve(moduleDir, '../.env'),
      dataDirEnv,
    ];
for (const envPath of envCandidates) {
  if (fs.existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
      console.log(`[KIN CORE] Environment variables loaded from: ${envPath}`);
      break;
    } catch (err) { console.debug("[start_daemon] Suppressed exception in catch block:", err); }
  }
}
delete process.env.KIN_INTERNAL_DESKTOP_TOKEN;
delete process.env.KIN_INTERNAL_DESKTOP_INSTANCE;

function resolveDbPath(dataDir: string): string {
  if (process.env.KIN_DB_PATH) {
    if (process.env.KIN_DB_PATH === ':memory:') {
      return ':memory:';
    }
    return path.resolve(process.env.KIN_DB_PATH);
  }
  return path.resolve(dataDir, 'kin_storage.sqlite');
}

const rawPort = process.env.KIN_PORT?.trim() || '54321';
const port = Number(rawPort);
if (!/^\d{1,5}$/.test(rawPort) || port > 65535) {
  throw new Error('KIN_PORT must be an integer from 0 through 65535.');
}

const desktopIpc = desktopToken && desktopInstance ? { token: desktopToken, instance: desktopInstance } : undefined;
const dataDir = getDataDirectory();
const dbPath = acquireDaemonOwnership(dataDir, resolveDbPath(dataDir));
const server = new CoreServer({ port, dbPath, requireIpcAuth: true, desktopIpc, environmentLoaded: true });

function getDaemonErrorLogPath(): string {
  try {
    const dir = getDataDirectory();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return path.resolve(dir, 'daemon_error.log');
  } catch {
    return path.resolve(process.cwd(), 'daemon_error.log');
  }
}

process.on('uncaughtException', async (err) => {
  const msg = `[${new Date().toISOString()}] [KIN CORE UNCAUGHT EXCEPTION] ${err?.stack || err}\n`;
  console.error(msg);
  try {
    fs.appendFileSync(getDaemonErrorLogPath(), msg);
  } catch (logErr) {
    console.error('[start_daemon] Failed to append uncaught exception to daemon_error.log:', logErr);
  }
  try {
    await server.stop();
  } catch (stopErr) {
    console.error('[start_daemon] Failed to stop server cleanly during uncaughtException:', stopErr);
  }
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const msg = `[${new Date().toISOString()}] [KIN CORE UNHANDLED REJECTION] ${(reason as any)?.stack || reason}\n`;
  console.error(msg);
  try {
    fs.appendFileSync(getDaemonErrorLogPath(), msg);
  } catch (logErr) {
    console.error('[start_daemon] Failed to append unhandled rejection to daemon_error.log:', logErr);
  }
});

const startup = server.start().then((actualPort) => {
  console.log(`[KIN CORE] Workforce engine running on http://127.0.0.1:${actualPort}`);
  if (process.connected) {
    process.send?.({ type: 'kin-ready', port: actualPort, dataDirectory: dataDir }, () => {});
  }
  if (fs.existsSync(path.join(dataDir, 'ipc_auth.token'))) {
    console.log(`[KIN CORE] Browser UI (authenticated): http://127.0.0.1:${actualPort} (authenticated via ipc_auth.token)`);
  }
  console.log(`[KIN CORE] Database: ${dbPath}`);
}).catch((err) => {
  console.error('[KIN CORE FATAL] Failed to start Core Server:', err);
  process.exit(1);
});

let shutdown: Promise<void> | undefined;
function shutdownGracefully(reason: string): Promise<void> {
  return shutdown ??= (async () => {
    console.log(`[KIN CORE] Shutting down gracefully (${reason}).`);
    try {
      await startup;
      await server.stop();
    } catch (err) {
      process.exitCode = 1;
      console.error('[KIN CORE] Error during shutdown:', err);
    } finally {
      process.stdin.pause();
      if (process.connected) process.disconnect?.();
    }
  })();
}

process.on('SIGINT', () => { void shutdownGracefully('SIGINT'); });
process.on('SIGTERM', () => { void shutdownGracefully('SIGTERM'); });

// ============================================================================
// PARENT PROCESS WATCHDOG
// Supervises the parent process (host application, Tauri shell, or terminal).
// On Unix/macOS, if the parent terminates abnormally (e.g. SIGKILL), the child
// is reparented to init/launchd (PID 1).
// Cross-platform signal 0 probe verifies parent process liveness.
// If the parent process dies, shuts down CoreServer cleanly and exits.
// ============================================================================
function setupParentProcessWatchdog(): void {
  if (process.env.KIN_WATCH_PARENT === 'false' || process.env.KIN_NO_PARENT_WATCHDOG === '1') {
    return;
  }

  const initialPpid = process.ppid;
  if (!initialPpid || initialPpid <= 1) {
    return;
  }

  const triggerGracefulShutdown = async (reason: string) => {
    await shutdownGracefully(`parent PID ${initialPpid}: ${reason}`);
  };

  // Immediate detection: If stdin is a pipe connected to the host parent,
  // stream closure immediately signals parent process termination with 0ms latency.
  if (!process.stdin.isTTY && typeof process.stdin.on === 'function') {
    try {
      process.stdin.resume();
      process.stdin.on('end', () => {
        void triggerGracefulShutdown('stdin stream closed');
      });
      process.stdin.on('close', () => {
        void triggerGracefulShutdown('stdin handle closed');
      });
    } catch {}
  }

  const intervalMs = parseInt(process.env.KIN_WATCHDOG_INTERVAL_MS || '2500', 10);

  const watchdog = setInterval(async () => {
    if (shutdown) {
      clearInterval(watchdog);
      return;
    }

    let parentTerminated = false;

    // Check 1: Unix reparenting detection (reparented to PID 1 or changed PPID)
    if (process.platform !== 'win32') {
      if (process.ppid !== initialPpid || process.ppid === 1) {
        parentTerminated = true;
      }
    }

    // Check 2: Cross-platform process liveness probe using kill(pid, 0)
    if (!parentTerminated) {
      try {
        process.kill(initialPpid, 0);
      } catch (err: any) {
        if (err?.code === 'ESRCH') {
          parentTerminated = true;
        }
      }
    }

    if (parentTerminated) {
      clearInterval(watchdog);
      await triggerGracefulShutdown('process probe ESRCH');
    }
  }, intervalMs);

  watchdog.unref();
}

setupParentProcessWatchdog();


