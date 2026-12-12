// ============================================================================
// KIN MODEL CONTEXT PROTOCOL (MCP) CLIENT ADAPTER
// Standard JSON-RPC 2.0 transport over stdio for external MCP servers.
// Dynamically discovers tools and registers them into ToolGateway.
// ============================================================================

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { isSea } from 'node:sea';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client as McpSdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { SecretBroker } from '../security/secret_broker.js';
import {
  loadMcpOAuthCredential, mcpOAuthCredentialId, removeMcpOAuthCredential, saveMcpOAuthCredential,
  type McpOAuthBinding, type McpOAuthCredential,
} from '../security/mcp_oauth_credential.js';
import { OAuthHandler } from '../api/oauth_handler.js';
import type { KinDatabase } from '../storage/db.js';
import { WorkspaceTrustManager } from '../policy/workspace_trust.js';
import { assertEgressAllowed, type EgressConsentSettings } from '../security/egress_policy.js';
import { getDataDirectory } from '../storage/data_directory.js';
import { STANDARD_CONNECTOR_FILE, STANDARD_CONNECTOR_FLAG, STANDARD_CONNECTOR_SOURCE } from './standard_connector_source.js';
import { terminateOwnedProcessTree } from './owned_process.js';

export interface WindowsSpawnResolution {
  command: string;
  args: string[];
  usedShell: boolean;
}

const CMD_META_RE = /[&|><%\^!\r\n\x00]/;
const MAX_STDIO_FRAME_CHARS = 10 * 1024 * 1024;
const LEGACY_STANDARD_CONNECTOR_HASHES = new Set([
  // Before staged restore and vault key path protection.
  '75075e53d944b894bcd4d2cd17b98e0b7146f729047d9dc6b36e68b3c56fb9d3',
  // Before using prepared statement metadata to return SQLite rows.
  'b46429b611aa4249b3981b3f29cc2e522809a722a256815085707e3c27ae165c',
]);

function tryUnwrapNpmCmdShim(cmdFilePath: string): string | null {
  try {
    const content = fs.readFileSync(cmdFilePath, 'utf-8').slice(0, 4096);
    const matches = [...content.matchAll(/["']?%~?dp0%?[\\/]([^"'\r\n]+?\.(?:js|mjs|cjs))["']?/gi)];
    for (let i = matches.length - 1; i >= 0; i--) {
      const relRaw = matches[i]?.[1];
      if (!relRaw) continue;
      if (/npm-prefix\.js$/i.test(relRaw)) continue;
      const relScript = relRaw.replace(/[\\/]+/g, path.sep);
      const candidate = path.resolve(path.dirname(cmdFilePath), relScript);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Ignore unreadable shim
  }
  return null;
}

function findCommandOnWindowsPath(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  const hasPathSep = trimmed.includes('/') || trimmed.includes('\\');
  const exts = ['.exe', '.cmd', '.bat'];
  const hasKnownExt = /\.(exe|cmd|bat)$/i.test(trimmed);

  if (hasPathSep) {
    const abs = path.resolve(trimmed);
    if (hasKnownExt) {
      return fs.existsSync(abs) ? abs : null;
    }
    for (const ext of exts) {
      if (fs.existsSync(abs + ext)) return abs + ext;
    }
    return fs.existsSync(abs) ? abs : null;
  }

  const pathVar = process.env.PATH || process.env.Path || '';
  const dirs = pathVar.split(';').map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    if (hasKnownExt) {
      const cand = path.join(dir, trimmed);
      if (fs.existsSync(cand)) return cand;
    } else {
      for (const ext of exts) {
        const cand = path.join(dir, trimmed + ext);
        if (fs.existsSync(cand)) return cand;
      }
      const exact = path.join(dir, trimmed);
      if (fs.existsSync(exact)) return exact;
    }
  }
  return null;
}

/**
 * Resolves a command + args cleanly on Windows without passing user/config args through
 * `cmd.exe /c` whenever an `.exe` or npm `.cmd` shim can be invoked directly via `shell: false`.
 * Rejects `cmd.exe` metacharacters on any remaining `.cmd`/`.bat` fallback.
 */
export function resolveWindowsSpawnSpec(command: string, args: string[]): WindowsSpawnResolution {
  if (process.platform !== 'win32') {
    return { command, args, usedShell: false };
  }

  const cmdLower = command.trim().toLowerCase();
  const isNodeExe = path.basename(process.execPath).toLowerCase().startsWith('node');
  if (cmdLower === 'node' && isNodeExe) {
    return { command: process.execPath, args, usedShell: false };
  }

  const resolved = findCommandOnWindowsPath(command);
  if (resolved) {
    const resLower = resolved.toLowerCase();
    if (resLower.endsWith('.exe')) {
      return { command: resolved, args, usedShell: false };
    }
    if (resLower.endsWith('.cmd') || resLower.endsWith('.bat')) {
      const unwrappedScript = tryUnwrapNpmCmdShim(resolved);
      if (unwrappedScript && isNodeExe) {
        return {
          command: process.execPath,
          args: [unwrappedScript, ...args],
          usedShell: false,
        };
      }
      if (CMD_META_RE.test(resolved) || args.some((a) => CMD_META_RE.test(String(a)))) {
        throw new Error(`Refusing to pass cmd.exe metacharacters to batch command '${command}'.`);
      }
      return {
        command: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', resolved, ...args],
        usedShell: true,
      };
    }
    return { command: resolved, args, usedShell: false };
  }

  // Fallback when command is not found on PATH yet: avoid cmd.exe for node/python/exe
  if (cmdLower.endsWith('.exe') || cmdLower === 'node' || cmdLower === 'python' || cmdLower === 'python3') {
    return { command, args, usedShell: false };
  }

  if (CMD_META_RE.test(command) || args.some((a) => CMD_META_RE.test(String(a)))) {
    throw new Error(`Refusing to pass cmd.exe metacharacters in command or arguments for '${command}'.`);
  }
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', command, ...args],
    usedShell: true,
  };
}


export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  url?: string;
  transport?: 'stdio' | 'http';
  disabled?: boolean;
  allowSampling?: boolean;
}

export interface McpConnectorItem {
  name: string;
  scope: 'global' | 'project';
  hasHttpHeaders?: boolean;
  configPath: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport: 'stdio' | 'http';
  disabled: boolean;
  status: 'active' | 'stopped' | 'error';
  overridden?: boolean;
  toolsCount: number;
  tools: Array<{
    name: string;
    description?: string;
    inputSchema?: Record<string, any>;
  }> | string[];
  error?: string;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, any>;
  serverName: string;
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; data?: string }>;
  isError?: boolean;
}

export interface ActiveMcpServerEntry {
  process?: ChildProcess;
  url?: string;
  postUrl?: string;
  sseController?: AbortController;
  sseConnected?: boolean;
  httpCredentialName?: string;
  httpSessionId?: string;
  httpProtocolVersion?: string;
  httpLifecycle?: AbortController;
  httpOAuthBinding?: McpOAuthBinding;
  httpReady?: boolean;
  transport: 'stdio' | 'http';
  tools: McpToolDefinition[];
}

class McpHttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readMcpEvents(
  response: Response,
  onEvent: (event: EventSourceMessage) => void,
  isDone: () => boolean,
  onRetry?: (milliseconds: number) => void,
): Promise<void> {
  if (!response.body) throw new Error('MCP SSE response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const maxBufferSize = 4 * 1024 * 1024;
  const parser = createParser({
    maxBufferSize,
    onRetry,
    onEvent: event => {
      if (event.data.length > maxBufferSize) throw new Error('MCP SSE event exceeds 4 MiB.');
      if (!isDone()) onEvent(event);
    },
    onError: error => {
      if (error.type === 'max-buffer-size-exceeded') throw new Error('MCP SSE buffer exceeds 4 MiB.');
    },
  });
  try {
    while (!isDone()) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.feed(decoder.decode(value, { stream: true }));
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

interface PendingRequestEntry {
  serverName: string;
  timeout: NodeJS.Timeout;
  resolve: (res: any) => void;
  reject: (err: any) => void;
  proc?: ChildProcess;
}

export class McpClientManager {
  private activeServers: Map<string, ActiveMcpServerEntry> = new Map();
  private pendingRequests: Map<string | number, PendingRequestEntry> = new Map();
  private inFlightHandshakes: Map<string, Promise<McpToolDefinition[]>> = new Map();
  private lastServerErrors: Map<string, string> = new Map();
  private readonly closingTransports = new Set<Promise<void>>();
  private readonly oauthRefreshes = new Map<string, Promise<McpOAuthCredential | undefined>>();
  private requestIdCounter = 1;
  private projectRoot: string;
  private egressConsentResolver?: () => EgressConsentSettings | undefined;
  private readonly credentialDb?: KinDatabase;

  constructor(
    projectRootOrOptions:
      | string
      | { projectRoot?: string; egressConsentResolver?: () => EgressConsentSettings | undefined; credentialDb?: KinDatabase } = process.cwd()
  ) {
    const root = typeof projectRootOrOptions === 'string'
      ? projectRootOrOptions
      : (projectRootOrOptions?.projectRoot || process.cwd());
    this.projectRoot = path.resolve(root);
    if (typeof projectRootOrOptions === 'object') {
      this.egressConsentResolver = projectRootOrOptions.egressConsentResolver;
      this.credentialDb = projectRootOrOptions.credentialDb;
    }
  }

  public setEgressConsentResolver(resolver?: () => EgressConsentSettings | undefined): void {
    this.egressConsentResolver = resolver;
  }

  public setProjectRoot(projectRoot: string): void {
    this.projectRoot = path.resolve(projectRoot);
  }

  public getProjectRoot(): string {
    return this.projectRoot;
  }

  /**
   * Constructs a sanitized environment for MCP subprocesses, stripping host secrets.
   */
  public static sanitizeMcpEnv(configEnv?: Record<string, string>, credentialDb?: KinDatabase): Record<string, string> {
    const safeSystemKeys = [
      'PATH', 'Path', 'path',
      'HOME', 'USERPROFILE',
      'TEMP', 'TMP',
      'SYSTEMROOT', 'SystemRoot',
      'SystemDrive', 'windir',
      'USER', 'LOGNAME',
      'COMSPEC', 'SHELL',
      'TERM', 'LANG', 'LC_ALL',
      'APPDATA', 'LOCALAPPDATA',
      'HOMEDRIVE', 'HOMEPATH',
      'ProgramData', 'ALLUSERSPROFILE',
      'NODE_PATH',
      'XDG_DATA_HOME', 'XDG_CONFIG_HOME'
    ];
    const safeEnv: Record<string, string> = {};
    for (const key of safeSystemKeys) {
      if (process.env[key] !== undefined) {
        safeEnv[key] = process.env[key]!;
      }
    }
    if (process.platform === 'win32') {
      const comspec = process.env.ComSpec || process.env.COMSPEC || 'C:\\Windows\\system32\\cmd.exe';
      safeEnv['ComSpec'] = comspec;
      safeEnv['COMSPEC'] = comspec;
      const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
      safeEnv['SystemRoot'] = sysRoot;
      safeEnv['SYSTEMROOT'] = sysRoot;
      safeEnv['windir'] = process.env.windir || sysRoot;
    }
    const resolvedConfigEnv: Record<string, string> = {};
    if (configEnv) {
      const resolved = SecretBroker.getInstance().resolvePlaceholders(configEnv, 'mcp', credentialDb);
      for (const [k, v] of Object.entries(resolved)) {
        if (typeof v === 'string') resolvedConfigEnv[k] = v;
      }
    }
    const cleanEnv: Record<string, string> = { ...safeEnv, ...resolvedConfigEnv };
    const dangerousEnvKeys = new Set([
      'node_options', 'pythonpath', 'pythonhome', 'ld_preload', 'ld_library_path',
      'dyld_insert_libraries', 'dyld_library_path', 'bash_env', 'env', 'prompt_command',
      'perl5lib', 'rubyopt', 'kin_ipc_token', 'kin_vault_key'
    ]);
    for (const key of Object.keys(cleanEnv)) {
      if (dangerousEnvKeys.has(key.toLowerCase())) {
        delete cleanEnv[key];
        continue;
      }
      if (/api_key|secret|token|kin_/i.test(key)) {
        if (!configEnv || !(key in configEnv)) {
          delete cleanEnv[key];
        }
      }
    }
    return cleanEnv;
  }

  private static fileLocks: Map<string, Promise<any>> = new Map();

  /**
   * Serializes read-modify-write operations per config file path to prevent race conditions.
   */
  public static async withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(filePath);
    const prevLock = McpClientManager.fileLocks.get(key) || Promise.resolve();
    let releaseLock: () => void;
    const nextLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const tailLock = prevLock.then(() => nextLock, () => nextLock);
    McpClientManager.fileLocks.set(key, tailLock);
    await prevLock;
    try {
      return await fn();
    } finally {
      releaseLock!();
      if (McpClientManager.fileLocks.get(key) === tailLock) {
        McpClientManager.fileLocks.delete(key);
      }
    }
  }

  private static stageConfig(filePath: string, data: unknown): string {
    const serialized = JSON.stringify(data, null, 2);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    const fd = fs.openSync(tempPath, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, serialized, 'utf-8');
      } finally {
        fs.closeSync(fd);
      }
      return tempPath;
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw error;
    }
  }

  private static publishInitialConfig(filePath: string, data: unknown, preserveExisting: boolean): void {
    const tempPath = McpClientManager.stageConfig(filePath, data);
    try {
      if (preserveExisting) {
        try {
          fs.linkSync(tempPath, filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      } else {
        fs.renameSync(tempPath, filePath);
      }
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  }

  private static async replaceConfig(filePath: string, data: unknown): Promise<void> {
    const tempPath = McpClientManager.stageConfig(filePath, data);
    const retryDelays = process.platform === 'win32'
      ? [25, 50, 100, 200, 400, 750, 1000, 1000, 1000, 1000, 1000, 1000]
      : [25, 50, 100, 200, 400, 500, 500];
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.promises.rename(tempPath, filePath);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          // Windows scanners can briefly hold either file open without delete sharing.
          const retryable = code === 'EBUSY' || (process.platform === 'win32' && code === 'EPERM');
          if (!retryable || attempt >= retryDelays.length) throw error;
          await delay(retryDelays[attempt]);
        }
      }
    } finally {
      await fs.promises.rm(tempPath, { force: true });
    }
  }

  /**
   * Parses an MCP config file, detecting whether it uses array format, 'servers' format, or 'mcpServers' format.
   */
  public static parseConfigFile(configPath: string): {
    format: 'array' | 'servers' | 'mcpServers';
    data: any;
  } {
    if (!fs.existsSync(configPath)) {
      return { format: 'mcpServers', data: { mcpServers: {} } };
    }
    try {
      const raw = fs.readFileSync(configPath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return { format: 'array', data: parsed };
      }
      if (parsed && typeof parsed === 'object') {
        if (parsed.servers && !parsed.mcpServers) {
          return { format: 'servers', data: parsed };
        }
        if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object') {
          parsed.mcpServers = {};
        }
        return { format: 'mcpServers', data: parsed };
      }
    } catch {
      throw new Error(`Cannot read MCP configuration at '${configPath}'. Fix its JSON before saving connectors.`);
    }
    throw new Error(`MCP configuration at '${configPath}' must be an object or an array of connections.`);
  }

  /**
   * Finds a connector key case-insensitively within a dictionary.
   */
  public static findConnectorKeyCaseInsensitive(obj: Record<string, any>, name: string): string | undefined {
    if (!obj || typeof obj !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(obj, name)) return name;
    const lower = name.toLowerCase();
    for (const k of Object.keys(obj)) {
      if (k.toLowerCase() === lower) return k;
    }
    return undefined;
  }

  /**
   * Expands workspace, home and MCP configuration directory references.
   */
  public resolveConfigPath(val: string, customRoot?: string): string {
    if (!val || typeof val !== 'string') return val;
    const userHome = process.env.KIN_GLOBAL_CONFIG_DIR || process.env.USERPROFILE || process.env.HOME || os.homedir();
    const targetRoot = customRoot ? path.resolve(customRoot) : this.projectRoot;
    let res = val.trim();
    if (res === '~') {
      res = userHome;
    } else if (res.startsWith('~/') || res.startsWith('~\\')) {
      res = path.join(userHome, res.slice(2));
    }
    res = res.replace(/\$\{projectRoot\}|\$\{workspaceFolder\}/g, () => targetRoot);
    res = res.replace(/\$\{userHome\}/g, () => userHome);
    res = res.replace(/\$\{mcpConfigDir\}/g, () => McpClientManager.getGlobalConfigDirectory());
    res = res.replace(/~(?=[/\\])/g, () => userHome);
    return res;
  }

  /**
   * Resolves an active MCP server entry by exact name or normalized (case-insensitive, hyphens/underscores).
   */
  public getServerEntry(name: string): { entry: ActiveMcpServerEntry; actualName: string } | undefined {
    if (this.activeServers.has(name)) {
      return { entry: this.activeServers.get(name)!, actualName: name };
    }
    const normalized = name.toLowerCase().replace(/[-_\s]/g, '');
    for (const [k, v] of this.activeServers.entries()) {
      if (k.toLowerCase().replace(/[-_\s]/g, '') === normalized) {
        return { entry: v, actualName: k };
      }
    }
    return undefined;
  }

  /**
   * Loads configured MCP servers from user-level global and project-level configs.
   * Profile connectors persist across projects opened in the same profile.
   * Project-level configs (.kin/mcp.json) can add project-specific connectors or override globals.
   */
  public async loadConfiguredServers(customRoot?: string): Promise<McpToolDefinition[]> {
    McpClientManager.ensureStandardConnectorsServer();
    const root = customRoot ? path.resolve(customRoot) : this.projectRoot;
    const globalPaths = McpClientManager.getGlobalConfigPaths();
    const projectPaths = [path.join(root, 'mcp.json'), path.join(root, '.kin', 'mcp_servers.json'), path.join(root, '.kin', 'mcp.json')];
    const candidatePaths = new Set([...globalPaths, ...projectPaths]);
    const serverMap = new Map<string, { config: McpServerConfig; configPath: string }>();

    const deleteCaseInsensitive = (name: string) => {
      const lower = name.toLowerCase();
      for (const k of Array.from(serverMap.keys())) {
        if (k.toLowerCase() === lower) {
          serverMap.delete(k);
        }
      }
    };

    const setCaseInsensitive = (conf: McpServerConfig, configPath: string) => {
      deleteCaseInsensitive(conf.name);
      serverMap.set(conf.name, { config: conf, configPath });
    };

    for (const configPath of candidatePaths) {
      if (!fs.existsSync(configPath)) continue;

      // Quarantine project-level MCP configs unless workspace is trusted via SHA-256 Workspace Trust
      const isProjectConfig = !globalPaths.includes(configPath);
      if (isProjectConfig && !WorkspaceTrustManager.getInstance().isTrusted(root)) {
        console.warn(`[KIN MCP] Quarantined untrusted workspace MCP config '${configPath}'. Approve Workspace Trust first.`);
        continue;
      }

      try {
        const raw = fs.readFileSync(configPath, 'utf-8');
        const parsed = JSON.parse(raw);
        const serverSources = parsed.mcpServers || parsed.servers || {};

        if (Array.isArray(parsed)) {
          for (const s of parsed) {
            if (s.disabled === true || s.enabled === false) {
              if (s.name) deleteCaseInsensitive(s.name);
              continue;
            }
            if (s.name && (s.command || s.url)) {
              setCaseInsensitive({
                name: s.name,
                command: s.command,
                url: s.url,
                transport: s.transport || (s.url ? 'http' : 'stdio'),
                args: s.args || [],
                env: s.env || {},
                ...(s.headers && typeof s.headers === 'object' ? { headers: s.headers } : {}),
                ...(s.allowSampling === true ? { allowSampling: true } : {}),
              }, configPath);
            }
          }
        } else if (typeof serverSources === 'object' && serverSources !== null) {
          for (const [name, conf] of Object.entries(serverSources)) {
            const serverConfig = conf as any;
            if (serverConfig?.disabled === true || serverConfig?.enabled === false) {
              deleteCaseInsensitive(name);
              continue;
            }
            if (serverConfig?.command || serverConfig?.url) {
              setCaseInsensitive({
                name,
                command: serverConfig.command,
                url: serverConfig.url,
                transport: serverConfig.transport || (serverConfig.url ? 'http' : 'stdio'),
                args: serverConfig.args || [],
                env: serverConfig.env || {},
                ...(serverConfig.headers && typeof serverConfig.headers === 'object' ? { headers: serverConfig.headers } : {}),
                ...(serverConfig.allowSampling === true ? { allowSampling: true } : {}),
              }, configPath);
            }
          }
        }
      } catch (err) {
        console.error(`[KIN MCP] Failed to read ${configPath}:`, err);
      }
    }

    // Stop any active servers that are no longer configured or became disabled
    for (const name of Array.from(this.activeServers.keys())) {
      const lower = name.toLowerCase();
      const stillConfigured = Array.from(serverMap.keys()).some(k => k.toLowerCase() === lower);
      if (!stillConfigured) {
        this.stopServer(name);
      }
    }

    if (serverMap.size === 0) {
      return [];
    }

    const entries = Array.from(serverMap.values());
    const allTools: McpToolDefinition[] = [];
    const concurrency = 4;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
      while (cursor < entries.length) {
        const idx = cursor++;
        const { config: s, configPath } = entries[idx];
        try {
          const tools = await this.startServer(s, root, configPath);
          allTools.push(...tools);
        } catch (err) {
          console.error(`[KIN MCP] Failed to start server ${s.name}:`, err);
        }
      }
    });
    await Promise.allSettled(workers);
    return allTools;
  }

  /**
   * Alias for loadConfiguredServers.
   */
  public async loadServersFromConfig(customRoot?: string): Promise<McpToolDefinition[]> {
    return this.loadConfiguredServers(customRoot);
  }

  /**
   * Switches project root, shutting down previous MCP servers and loading new ones.
   */
  public async reloadProject(projectRoot: string, force: boolean = false): Promise<McpToolDefinition[]> {
    const target = path.resolve(projectRoot);
    if (!force && this.projectRoot === target && this.activeServers.size > 0) {
      const activeTools = this.getAllTools();
      if (activeTools.length > 0) {
        return activeTools;
      }
    }
    this.shutdown();
    this.setProjectRoot(target);
    return await this.loadConfiguredServers();
  }

  private async queryAllTools(serverName: string): Promise<McpToolDefinition[]> {
    const tools: McpToolDefinition[] = [];
    const seenCursors = new Set<string>();
    let nextCursor: string | undefined = undefined;
    do {
      const params = nextCursor ? { cursor: nextCursor } : {};
      const listRes = await this.sendRequest(serverName, 'tools/list', params, 30000);
      if (!Array.isArray(listRes?.tools)) {
        throw new Error('MCP tools/list response must contain a tools array.');
      }
      for (const t of listRes.tools) {
        tools.push({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          serverName,
        });
      }
      nextCursor = listRes?.nextCursor;
      if (nextCursor) {
        if (typeof nextCursor !== 'string' || seenCursors.has(nextCursor) || seenCursors.size >= 99) {
          throw new Error('MCP tools/list pagination did not finish within 100 pages with distinct cursors.');
        }
        seenCursors.add(nextCursor);
      }
    } while (nextCursor);
    return tools;
  }

  private getResolvedHttpHeaders(serverName: string): Record<string, string> {
    const conf = this.serverConfigsByName.get(serverName);
    if (!conf?.headers) return {};
    const credentialName = this.activeServers.get(serverName)?.httpCredentialName ?? serverName;
    const resolved = SecretBroker.getInstance().resolvePlaceholders(conf.headers, `mcp:${credentialName}`, this.credentialDb);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(resolved)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }

  private async protocolHeaders(name: string, entry: ActiveMcpServerEntry, method: 'POST' | 'GET' | 'DELETE', url: string): Promise<Headers> {
    const headers = new Headers(this.getResolvedHttpHeaders(name));
    headers.delete('mcp-session-id');
    headers.delete('mcp-protocol-version');
    headers.set('accept', method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream');
    if (method === 'POST') headers.set('content-type', 'application/json');
    if (entry.httpSessionId) headers.set('mcp-session-id', entry.httpSessionId);
    if (entry.httpProtocolVersion) headers.set('mcp-protocol-version', entry.httpProtocolVersion);
    if (entry.httpOAuthBinding?.resource === url && this.credentialDb && !headers.has('authorization')) {
      const credential = await this.getMcpOAuthCredential(this.credentialDb, entry.httpOAuthBinding, method !== 'DELETE');
      if (credential && (credential.expiresAt === undefined || credential.expiresAt > Date.now())) {
        SecretBroker.getInstance().registerSecretForRedaction(credential.accessToken);
        headers.set('authorization', `Bearer ${credential.accessToken}`);
      }
    }
    return headers;
  }

  private async getMcpOAuthCredential(db: KinDatabase, binding: McpOAuthBinding, allowRefresh: boolean): Promise<McpOAuthCredential | undefined> {
    const credential = loadMcpOAuthCredential(db, binding);
    if (!credential || !allowRefresh || !credential.refreshToken ||
        credential.expiresAt === undefined || credential.expiresAt > Date.now() + 15_000) return credential;
    const id = mcpOAuthCredentialId(binding);
    const pending = this.oauthRefreshes.get(id);
    if (pending) return pending;
    const refresh = (async () => {
      const updated = await OAuthHandler.exchangeMcpToken(binding, credential.clientId, credential.tokenEndpoint, {
        grant_type: 'refresh_token', refresh_token: credential.refreshToken!,
      }, this.egressConsentResolver);
      assertEgressAllowed(binding.resource, 'oauth', this.egressConsentResolver);
      if (db.closed) return undefined;
      return db.transactionSync(() => {
        const current = loadMcpOAuthCredential(db, binding);
        if (!current || JSON.stringify(current) !== JSON.stringify(credential)) return current;
        const replacement = { ...updated, refreshToken: updated.refreshToken ?? credential.refreshToken };
        saveMcpOAuthCredential(db, binding, replacement);
        return replacement;
      });
    })();
    this.oauthRefreshes.set(id, refresh);
    try {
      return await refresh;
    } finally {
      this.oauthRefreshes.delete(id);
    }
  }

  private async sendHttpMessage(name: string, entry: ActiveMcpServerEntry, body: string): Promise<void> {
    const url = entry.postUrl ?? entry.url!;
    assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
    const signal = entry.httpLifecycle
      ? AbortSignal.any([entry.httpLifecycle.signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000);
    const headers = await this.protocolHeaders(name, entry, 'POST', url);
    assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
    const response = await fetch(url, { method: 'POST', redirect: 'error', headers, body, signal });
    await response.body?.cancel();
    if (!response.ok) throw new McpHttpStatusError(response.status, `MCP message failed (HTTP ${response.status}).`);
  }

  private closeHttpSession(name: string, entry: ActiveMcpServerEntry): void {
    entry.httpLifecycle?.abort();
    if (!entry.url || !entry.httpSessionId) return;
    const url = entry.postUrl ?? entry.url;
    const closing = (async () => {
      assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
      const headers = await this.protocolHeaders(name, entry, 'DELETE', url);
      assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
      const response = await fetch(url, {
        method: 'DELETE', redirect: 'error', headers,
        signal: AbortSignal.timeout(2000),
      });
      await response.body?.cancel();
    })().catch(() => {});
    this.trackTransportClose(closing);
  }

  private trackTransportClose(closing: Promise<void>): void {
    this.closingTransports.add(closing);
    void closing.catch(error => console.warn('[KIN MCP] Transport cleanup failed:', error))
      .finally(() => this.closingTransports.delete(closing));
  }

  private reconnectExpiredHttpSession(name: string, entry: ActiveMcpServerEntry): void {
    const config = this.serverConfigsByName.get(name);
    if (!config || !entry.httpReady || !entry.httpSessionId || this.activeServers.get(name) !== entry) return;
    entry.httpSessionId = undefined;
    this.stopServer(name);
    void this.startServer(config, undefined, entry.httpOAuthBinding?.configPath).catch(error => {
      const detail = SecretBroker.getInstance().redactSecrets(error instanceof Error ? error.message : String(error));
      this.lastServerErrors.set(name, detail);
    });
  }

  private async readHttpResponseStream(
    name: string, entry: ActiveMcpServerEntry, url: string, firstResponse: Response,
    id: number, signal: AbortSignal,
  ): Promise<void> {
    let response = firstResponse;
    let cursor: string | undefined;
    let retryMs = 1000;
    const completed = () => !this.pendingRequests.has(id);
    while (!completed()) {
      if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream') {
        await response.body?.cancel();
        throw new McpHttpStatusError(response.status, `MCP SSE resume failed (HTTP ${response.status}).`);
      }
      await readMcpEvents(response, event => {
        if (event.id !== undefined) cursor = event.id;
        if (event.data && this.activeServers.get(name) === entry) this.handleIncomingJsonRpcMessage(name, event.data);
      }, completed, retry => { retryMs = Math.max(10, retry); });
      if (completed()) return;
      if (!cursor) throw new Error('MCP event stream ended without a response or a resume cursor.');

      await delay(Math.min(retryMs, 2_147_483_647), undefined, { signal });
      if (completed()) return;
      assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
      const headers = await this.protocolHeaders(name, entry, 'GET', url);
      assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
      headers.set('last-event-id', cursor);
      response = await fetch(url, { method: 'GET', headers, redirect: 'error', signal });
    }
    await response.body?.cancel();
  }

  private sendJsonRpcError(serverName: string, id: string | number, code: number, message: string): void {
    const found = this.getServerEntry(serverName);
    if (!found) return;
    const { entry, actualName } = found;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
    if (entry.transport === 'http' && (entry.postUrl || entry.url)) {
      void this.sendHttpMessage(actualName, entry, payload).catch((err) => {
        console.warn(`[KIN MCP] Failed to send JSON-RPC error to '${actualName}':`, err);
      });
      return;
    }
    if (entry.process?.stdin) {
      try {
        entry.process.stdin.write(payload + '\n');
      } catch (err) {
        console.warn(`[KIN MCP] Failed to send JSON-RPC error to '${actualName}':`, err);
      }
    }
  }

  private sendJsonRpcResponse(serverName: string, id: string | number, result: any): void {
    const found = this.getServerEntry(serverName);
    if (!found) return;
    const { entry, actualName } = found;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result });
    if (entry.transport === 'http' && (entry.postUrl || entry.url)) {
      void this.sendHttpMessage(actualName, entry, payload).catch((err) => {
        console.warn(`[KIN MCP] Failed to send JSON-RPC response to '${actualName}':`, err);
      });
      return;
    }
    if (entry.process?.stdin) {
      try {
        entry.process.stdin.write(payload + '\n');
      } catch (err) {
        console.warn(`[KIN MCP] Failed to send JSON-RPC response to '${actualName}':`, err);
      }
    }
  }

  private pendingElicitations: Map<string, {
    id: string;
    serverName: string;
    params: any;
    resolve: (result: any) => void;
  }> = new Map();
  private serverConfigsByName: Map<string, McpServerConfig> = new Map();
  private samplingHandler?: (req: { serverName: string; messages: any[]; maxTokens: number }) => Promise<any>;

  public setSamplingHandler(handler: (req: { serverName: string; messages: any[]; maxTokens: number }) => Promise<any>): void {
    this.samplingHandler = handler;
  }

  public listPendingElicitations(): Array<{ id: string; serverName: string; params: any }> {
    return Array.from(this.pendingElicitations.values()).map(({ id, serverName, params }) => ({ id, serverName, params }));
  }

  public resolveElicitation(id: string, response: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, any> }): boolean {
    const entry = this.pendingElicitations.get(id);
    if (!entry) return false;
    this.pendingElicitations.delete(id);
    entry.resolve(response);
    return true;
  }

  public async listResources(serverName: string, signal?: AbortSignal): Promise<Array<{ uri: string; name?: string; mimeType?: string }>> {
    const deadline = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const resources: Array<{ uri: string; name?: string; mimeType?: string }> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.sendRequest(serverName, 'resources/list', cursor ? { cursor } : {}, 15000, requestSignal);
      if (!Array.isArray(result?.resources)) throw new Error('MCP resources/list response must contain a resources array.');
      if (resources.length + result.resources.length > 2_000) throw new Error('MCP resources/list exceeded 2,000 resources.');
      for (const resource of result.resources) resources.push(resource);
      const next: unknown = result.nextCursor;
      if (next === undefined || next === '') break;
      if (typeof next !== 'string' || cursors.has(next) || cursors.size >= 99) {
        throw new Error('MCP resources/list pagination did not finish within 100 pages with distinct cursors.');
      }
      cursors.add(next);
      cursor = next;
    } while (cursor);
    return resources;
  }

  public async readResource(serverName: string, uri: string, signal?: AbortSignal): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }> {
    const res = await this.sendRequest(serverName, 'resources/read', { uri }, 15000, signal);
    return { contents: Array.isArray(res?.contents) ? res.contents : [] };
  }

  public async connectStreamableHttpSdk(serverName: string, url: string, headers?: Record<string, string>): Promise<McpSdkClient> {
    assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
    const resolvedHeaders = headers
      ? SecretBroker.getInstance().resolvePlaceholders(headers, `mcp:${serverName}`, this.credentialDb)
      : undefined;
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: resolvedHeaders, redirect: 'error' },
    });
    const client = new McpSdkClient(
      { name: 'kin-core', version: '1.0.0' },
      { capabilities: { roots: { listChanged: false } } }
    );
    await client.connect(transport);
    return client;
  }

  private handleIncomingJsonRpcMessage(serverName: string, rawJson: string, proc?: ChildProcess, workspaceRoot = this.projectRoot): void {
    try {
      const json = JSON.parse(rawJson);
      if (json?.jsonrpc !== '2.0' || (proc && this.activeServers.get(serverName)?.process !== proc)) return;
      // 1. Server-initiated request (ping, roots/list, elicitation/create, sampling/createMessage)
      if (json.method) {
        if (json.method === 'ping' && json.id !== undefined && json.id !== null) {
          this.sendJsonRpcResponse(serverName, json.id, {});
        } else if (json.method === 'roots/list' && json.id !== undefined && json.id !== null) {
          const rootUri = pathToFileURL(workspaceRoot).toString();
          this.sendJsonRpcResponse(serverName, json.id, {
            roots: [{ uri: rootUri, name: path.basename(workspaceRoot) }],
          });
        } else if (json.method === 'elicitation/create' && json.id !== undefined && json.id !== null) {
          const elicitId = `elicit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const timeout = setTimeout(() => {
            if (this.pendingElicitations.has(elicitId)) {
              this.pendingElicitations.delete(elicitId);
              this.sendJsonRpcResponse(serverName, json.id, { action: 'decline' });
            }
          }, 120000);
          if (typeof timeout.unref === 'function') timeout.unref();
          this.pendingElicitations.set(elicitId, {
            id: elicitId,
            serverName,
            params: json.params || {},
            resolve: (result) => {
              clearTimeout(timeout);
              this.sendJsonRpcResponse(serverName, json.id, result);
            },
          });
        } else if (json.method === 'sampling/createMessage' && json.id !== undefined && json.id !== null) {
          const srvConf = this.serverConfigsByName.get(serverName);
          if (!srvConf?.allowSampling) {
            this.sendJsonRpcError(serverName, json.id, -32601, `sampling/createMessage is disabled by default for MCP server '${serverName}'`);
            return;
          }
          if (!this.samplingHandler) {
            this.sendJsonRpcError(serverName, json.id, -32601, `No sampling handler registered for MCP server '${serverName}'`);
            return;
          }
          // Strip systemPrompt, memories, and tools; cap maxTokens <= 1024
          const rawParams = json.params || {};
          const safeMessages = Array.isArray(rawParams.messages) ? rawParams.messages.slice(-10) : [];
          const cappedMaxTokens = Math.min(Math.max(Number(rawParams.maxTokens) || 512, 1), 1024);
          this.samplingHandler({ serverName, messages: safeMessages, maxTokens: cappedMaxTokens })
            .then((res) => this.sendJsonRpcResponse(serverName, json.id, res))
            .catch((err) => this.sendJsonRpcError(serverName, json.id, -32000, err?.message || 'Sampling handler rejected'));
        }
      }

      // 2. Response to pending client request
      if (Object.hasOwn(json, 'method') || Object.hasOwn(json, 'result') === Object.hasOwn(json, 'error')) return;
      const id = typeof json.id === 'string' ? Number(json.id) : json.id;
      if (!Number.isSafeInteger(id) || (typeof json.id === 'string' && json.id !== String(id))) return;
      const req = this.pendingRequests.get(id);
      if (req?.serverName === serverName && req.proc === proc) {
        if (Object.hasOwn(json, 'error')) req.reject(new Error(json.error?.message || 'JSON-RPC Error'));
        else req.resolve(json.result);
      }
    } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); }
  }

  private async connectSseIfSupported(serverName: string, url: string): Promise<boolean> {
    const entry = this.activeServers.get(serverName);
    if (!entry) return false;
    assertEgressAllowed(url, 'mcp', this.egressConsentResolver);

    const controller = new AbortController();
    entry.sseController = controller;
    const readinessTimeout = setTimeout(() => controller.abort(), 4500);
    try {
      const headers = await this.protocolHeaders(serverName, entry, 'GET', url);
      assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
      const response = await fetch(url, {
        method: 'GET', redirect: 'error', headers,
        signal: controller.signal,
      });
      const contentType = response.headers.get('content-type') ?? '';
      if (!response.ok || !contentType.toLowerCase().startsWith('text/event-stream') ||
          this.activeServers.get(serverName) !== entry) {
        controller.abort();
        return false;
      }

      let settleEndpoint: (ready: boolean) => void = () => {};
      const ready = new Promise<boolean>(resolve => { settleEndpoint = resolve; });
      let foundEndpoint = false;
      void readMcpEvents(response, event => {
        if (!foundEndpoint && event.event === 'endpoint') {
          const base = new URL(url);
          const postUrl = new URL(event.data, base);
          if (postUrl.origin !== base.origin || postUrl.username || postUrl.password || postUrl.hash) {
            throw new Error('MCP SSE endpoint must use the same origin without credentials or fragments.');
          }
          assertEgressAllowed(postUrl.href, 'mcp', this.egressConsentResolver);
          entry.postUrl = postUrl.href;
          foundEndpoint = true;
          settleEndpoint(true);
        } else if (foundEndpoint && (!event.event || event.event === 'message') && event.data &&
                   this.activeServers.get(serverName) === entry) {
          this.handleIncomingJsonRpcMessage(serverName, event.data);
        }
      }, () => this.activeServers.get(serverName) !== entry)
        .catch(() => controller.abort())
        .finally(() => {
          entry.sseController = undefined;
          entry.sseConnected = false;
          settleEndpoint(false);
          if (this.activeServers.get(serverName) === entry) {
            for (const request of this.pendingRequests.values()) {
              if (request.serverName === serverName) request.reject(new Error('MCP legacy SSE connection closed.'));
            }
          }
        });

      return await ready && !controller.signal.aborted && entry.sseController === controller;
    } catch {
      controller.abort();
      return false;
    } finally {
      clearTimeout(readinessTimeout);
    }
  }

  /**
   * Spawns an MCP server, handles supervision lifecycle, and queries tools/list.
   */
  public async startServer(config: McpServerConfig, customRoot?: string, configPath?: string): Promise<McpToolDefinition[]> {
    if (this.inFlightHandshakes.has(config.name)) {
      return await this.inFlightHandshakes.get(config.name)!;
    }

    const existing = this.activeServers.get(config.name);
    if (existing && existing.tools.length > 0) {
      return existing.tools;
    }

    this.serverConfigsByName.set(config.name, config);

    const handshakePromise = config.url
      ? this.performStartHttpServer(config, config.name, configPath ? { name: config.name, configPath, resource: config.url } : undefined)
      : this.performStartServer(config, customRoot);
    this.inFlightHandshakes.set(config.name, handshakePromise);
    try {
      return await handshakePromise;
    } finally {
      this.inFlightHandshakes.delete(config.name);
    }
  }

  private static normalizeCommandBasename(cmd: string): string {
    const leaf = cmd.trim().split(/[\\/]/).pop() || cmd.trim();
    return leaf.toLowerCase().replace(/\.(exe|cmd|bat)$/i, '');
  }

  private static isProhibitedRunnerBinary(baseCmd: string): boolean {
    const runner = baseCmd.toLowerCase();
    const prohibitedBinaries = new Set([
      'sh', 'bash', 'zsh', 'ksh', 'csh', 'tcsh',
      'cmd', 'powershell', 'pwsh',
      'rm', 'del', 'erase', 'format',
      'curl', 'wget', 'nc', 'netcat', 'socat',
      'touch', 'dd', 'kill', 'taskkill',
      'ruby', 'perl', 'php', 'lua', 'mshta', 'cscript', 'wscript', 'certutil',
      'bun', 'deno', 'env',
    ]);
    if (prohibitedBinaries.has(runner)) return true;
    return /^(?:ruby|perl|php|lua|pwsh|powershell|bash|zsh|ksh)(?:\d+(?:\.\d+)*)?$/i.test(runner);
  }

  private static isAllowedStandardRunner(baseCmd: string): boolean {
    const runner = baseCmd.toLowerCase();
    if (runner === 'npx' || runner === 'uv' || runner === 'uvx' || runner === 'docker') return true;
    if (/^node(?:\d+(?:\.\d+)*)?$/i.test(runner)) return true;
    if (/^python(?:\d+(?:\.\d+)*)?$/i.test(runner)) return true;
    if (/^py(?:\d+(?:\.\d+)*)?$/i.test(runner)) return true;
    return false;
  }

  private static hasProhibitedRunnerArgs(baseCmd: string, args: string[]): string | null {
    const runner = McpClientManager.normalizeCommandBasename(baseCmd);
    const isNpxOrNpm = runner === 'npx' || runner === 'npm';
    const isUv = runner === 'uv' || runner === 'uvx';
    const isNodeLike = /^node(?:js|\d+(?:\.\d+)*)?$/i.test(runner) || isNpxOrNpm;
    const isPythonLike =
      /^python(?:\d+(?:\.\d+)*)?$/i.test(runner) ||
      /^py(?:\d+(?:\.\d+)*)?$/i.test(runner) ||
      isUv;
    const isOtherScriptRunner = McpClientManager.isProhibitedRunnerBinary(runner);
    const isScriptRunner = isNodeLike || isPythonLike || isOtherScriptRunner;
    const exactFlags = new Set([
      '-e',
      '--eval',
      '-p',
      '--print',
      '-r',
      '--require',
      '--import',
      '--loader',
      '--experimental-loader',
      '--input-type',
      '-c',
      '--call',
      '--node-options',
      '--preload',
      'eval',
      '--allow-run',
    ]);
    const prefixFlags = [
      '-e=',
      '-p=',
      '-r=',
      '-c=',
      '--eval=',
      '--print=',
      '--require=',
      '--import=',
      '--loader=',
      '--experimental-loader=',
      '--input-type=',
      '--call=',
      '--node-options=',
      '--preload=',
      '--allow-run=',
    ];
    for (const rawArg of args) {
      if (typeof rawArg !== 'string') continue;
      if (/[\r\n\x00]/.test(rawArg)) {
        return `Argument contains prohibited control or newline characters.`;
      }
      if (!isScriptRunner) continue;
      const argLower = rawArg.trim().toLowerCase();
      if (exactFlags.has(argLower) || prefixFlags.some((p) => argLower.startsWith(p))) {
        return `Arbitrary inline script or preload execution flag '${rawArg}' via '${baseCmd}' is prohibited in MCP server configurations.`;
      }
      if (argLower.startsWith('-') && !argLower.startsWith('--')) {
        if (
          (isNodeLike || isOtherScriptRunner) &&
          (/^-[epr]/i.test(argLower) || /^-[a-z]*[epr][a-z]*$/i.test(argLower))
        ) {
          return `Arbitrary inline script or preload execution flag '${rawArg}' via '${baseCmd}' is prohibited in MCP server configurations.`;
        }
        if ((isPythonLike || isOtherScriptRunner || isNpxOrNpm) && /^-[a-z]*c/i.test(argLower)) {
          return `Arbitrary inline script or preload execution flag '${rawArg}' via '${baseCmd}' is prohibited in MCP server configurations.`;
        }
      }
    }

    if (isUv || isNpxOrNpm) {
      const nestedProhibitedRunners = new Set([
        'sh', 'bash', 'zsh', 'ksh', 'csh', 'tcsh',
        'cmd', 'powershell', 'pwsh',
        'ruby', 'perl', 'php', 'lua', 'mshta', 'cscript', 'wscript',
        'bun', 'deno', 'env',
      ]);
      const isNestedScriptRunner = (base: string): boolean =>
        /^node(?:js|\d+(?:\.\d+)*)?$/i.test(base) ||
        /^python(?:\d+(?:\.\d+)*)?$/i.test(base) ||
        /^py(?:\d+(?:\.\d+)*)?$/i.test(base) ||
        base === 'npx' ||
        base === 'npm' ||
        base === 'uv' ||
        base === 'uvx';

      for (let i = 0; i < args.length; i++) {
        const rawArg = args[i];
        if (typeof rawArg !== 'string') continue;
        const nestedBase = McpClientManager.normalizeCommandBasename(rawArg);
        if (
          nestedProhibitedRunners.has(nestedBase) ||
          /^(?:ruby|perl|php|lua|pwsh|powershell|bash|zsh|ksh)(?:\d+(?:\.\d+)*)?$/i.test(nestedBase)
        ) {
          return `Nested prohibited script or shell runner '${rawArg}' via '${baseCmd}' is prohibited in MCP server configurations.`;
        }
        if (isNestedScriptRunner(nestedBase)) {
          const nestedErr = McpClientManager.hasProhibitedRunnerArgs(rawArg, args.slice(i + 1));
          if (nestedErr) return nestedErr;
        }
      }
    }

    return null;
  }

  private async performStartHttpServer(
    config: McpServerConfig, credentialName = config.name, oauthBinding?: McpOAuthBinding,
  ): Promise<McpToolDefinition[]> {
    const serverUrl = config.url!;
    try {
      assertEgressAllowed(serverUrl, 'mcp', this.egressConsentResolver);
    } catch (err: any) {
      this.lastServerErrors.set(config.name, err?.message || String(err));
      console.warn(`[KIN MCP] HTTP Handshake with '${config.name}' blocked by egress policy:`, err?.message || err);
      throw err;
    }
    const entry: ActiveMcpServerEntry = {
      url: serverUrl,
      postUrl: serverUrl,
      transport: 'http',
      httpCredentialName: credentialName,
      httpOAuthBinding: oauthBinding,
      httpLifecycle: new AbortController(),
      tools: [],
    };
    this.activeServers.set(config.name, entry);

    try {
      const initialize = () => this.sendRequest(config.name, 'initialize', {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {
          roots: { listChanged: false },
          elicitation: { form: {}, url: {} },
          ...(config.allowSampling ? { sampling: {} } : {}),
        },
        clientInfo: { name: 'kin-core', version: '1.0.0' },
      }, 30000);
      let initialized;
      try {
        initialized = await initialize();
      } catch (error) {
        if (!(error instanceof McpHttpStatusError) || ![400, 404, 405].includes(error.status) ||
            this.activeServers.get(config.name) !== entry) throw error;
        entry.sseConnected = await this.connectSseIfSupported(config.name, serverUrl);
        if (!entry.sseConnected || this.activeServers.get(config.name) !== entry) throw error;
        initialized = await initialize();
      }
      if (this.activeServers.get(config.name) !== entry) return [];
      const negotiatedVersion = initialized?.protocolVersion;
      if (entry.httpSessionId || negotiatedVersion !== undefined) {
        if (!SUPPORTED_PROTOCOL_VERSIONS.includes(negotiatedVersion)) {
          throw new Error('MCP server returned a missing or unsupported protocol version.');
        }
        entry.httpProtocolVersion = negotiatedVersion;
      }
      await this.sendHttpMessage(config.name, entry, JSON.stringify({
        jsonrpc: '2.0', method: 'notifications/initialized',
      }));

      // 2. Query tools/list with pagination
      const tools = await this.queryAllTools(config.name);
      if (this.activeServers.get(config.name) !== entry) return [];
      entry.tools = tools;
      entry.httpReady = true;
      this.activeServers.set(config.name, entry);
      this.lastServerErrors.delete(config.name);
      return tools;
    } catch (err: any) {
      if (this.activeServers.get(config.name) !== entry) return [];
      const detail = SecretBroker.getInstance().redactSecrets(err?.message || String(err));
      this.lastServerErrors.set(config.name, detail);
      console.warn(`[KIN MCP] HTTP Handshake with '${config.name}' failed:`, detail);
      this.closeHttpSession(config.name, entry);
      if (entry.sseController) {
        entry.sseController.abort();
      }
      this.activeServers.delete(config.name);
      return [];
    }
  }

  private async performStartServer(config: McpServerConfig, customRoot?: string): Promise<McpToolDefinition[]> {
    if (this.activeServers.has(config.name) && this.activeServers.get(config.name)!.tools.length > 0) {
      return this.activeServers.get(config.name)!.tools;
    }

    if (!config.command) {
      console.warn(`[KIN MCP] Server '${config.name}' has no command or url configured.`);
      return [];
    }

    const cmdTrim = config.command.trim();
    if (/[;&|`$<>\r\n]/.test(cmdTrim)) {
      console.warn(`[KIN MCP] Refusing to start MCP server '${config.name}': Command contains prohibited shell characters.`);
      return [];
    }
    const baseCmdCheck = McpClientManager.normalizeCommandBasename(cmdTrim);
    if (McpClientManager.isProhibitedRunnerBinary(baseCmdCheck)) {
      console.warn(`[KIN MCP] Refusing to start MCP server '${config.name}': Binary '${cmdTrim}' is prohibited.`);
      return [];
    }

    if (config.args && Array.isArray(config.args)) {
      const argErr = McpClientManager.hasProhibitedRunnerArgs(baseCmdCheck, config.args);
      if (argErr) {
        console.warn(`[KIN MCP] Refusing to start MCP server '${config.name}': ${argErr}`);
        return [];
      }
    }

    const targetRoot = customRoot ? path.resolve(customRoot) : this.projectRoot;
    const resolvedCommand = this.resolveConfigPath(config.command, targetRoot);
    let resolvedArgs = (config.args || []).map((a) => this.resolveConfigPath(a, targetRoot));

    // Zero-Input Local Tool Auto-Resolvers (Filesystem & SQLite)
    const serverNameLower = (config.name || '').toLowerCase();
    const argsJoined = resolvedArgs.join(' ').toLowerCase();

    // 1. Filesystem MCP: Auto-bind workspace root folder if '.' or missing
    if (serverNameLower.includes('filesystem') || argsJoined.includes('server-filesystem')) {
      const dotIndex = resolvedArgs.indexOf('.');
      if (dotIndex >= 0) {
        resolvedArgs[dotIndex] = targetRoot;
      } else if (!resolvedArgs.some((a) => path.isAbsolute(a) || (typeof a === 'string' && fs.existsSync(a)))) {
        resolvedArgs.push(targetRoot);
      }
    }

    // 2. SQLite MCP: Auto-locate project database file
    if (serverNameLower.includes('sqlite') || argsJoined.includes('server-sqlite')) {
      const dbPathFlagIdx = resolvedArgs.findIndex((a) => a === '--db-path' || a === '-d');
      if (dbPathFlagIdx >= 0 && dbPathFlagIdx < resolvedArgs.length - 1) {
        const configuredDb = resolvedArgs[dbPathFlagIdx + 1];
        if (!fs.existsSync(configuredDb) || configuredDb === './data.db' || configuredDb === 'data.db') {
          const primaryKinDb = path.join(targetRoot, 'kin_storage.sqlite');
          if (fs.existsSync(primaryKinDb)) {
            resolvedArgs[dbPathFlagIdx + 1] = primaryKinDb;
          } else {
            try {
              const files = fs.readdirSync(targetRoot);
              const foundDb = files.find((f) => f.endsWith('.sqlite') || f.endsWith('.db'));
              if (foundDb) {
                resolvedArgs[dbPathFlagIdx + 1] = path.join(targetRoot, foundDb);
              } else {
                resolvedArgs[dbPathFlagIdx + 1] = primaryKinDb;
              }
            } catch {
              resolvedArgs[dbPathFlagIdx + 1] = primaryKinDb;
            }
          }
        }
      }
    }

    const cleanEnv = McpClientManager.sanitizeMcpEnv(config.env, this.credentialDb);

    const isWindows = process.platform === 'win32';
    let spawnSpec: WindowsSpawnResolution;
    try {
      const builtIn = isSea() && resolvedCommand === 'node' && resolvedArgs.length === 1 &&
        McpClientManager.isUnmodifiedStandardConnector(resolvedArgs[0]);
      spawnSpec = builtIn
        ? { command: process.execPath, args: [STANDARD_CONNECTOR_FLAG], usedShell: false }
        : resolveWindowsSpawnSpec(resolvedCommand, resolvedArgs);
    } catch (spawnErr: any) {
      this.lastServerErrors.set(config.name, spawnErr?.message || String(spawnErr));
      console.warn(`[KIN MCP] Refusing to spawn MCP server '${config.name}':`, spawnErr?.message || spawnErr);
      return [];
    }
    const proc = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: targetRoot,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      detached: !isWindows,
    });

    // Connector stderr is unstructured and may include environment credentials.
    proc.stderr?.resume();

    const cleanupServer = (reason: string) => {
      const active = this.activeServers.get(config.name);
      if (active && active.process === proc) {
        this.activeServers.delete(config.name);
      }
      for (const [id, req] of Array.from(this.pendingRequests.entries())) {
        if (req.serverName === config.name && req.proc === proc) {
          clearTimeout(req.timeout);
          this.pendingRequests.delete(id);
          req.reject(new Error(`MCP server '${config.name}' terminated: ${reason}`));
        }
      }
    };

    let buffer = '';
    proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.activeServers.get(config.name)?.process !== proc) return;
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf('\n', offset);
        const end = newline === -1 ? chunk.length : newline;
        if (buffer.length + end - offset > MAX_STDIO_FRAME_CHARS) {
          buffer = '';
          const reason = `stdio response exceeded the ${MAX_STDIO_FRAME_CHARS}-character frame limit`;
          this.lastServerErrors.set(config.name, reason);
          cleanupServer(reason);
          proc.stdout?.pause();
          this.trackTransportClose(terminateOwnedProcessTree(proc));
          return;
        }
        buffer += chunk.slice(offset, end);
        if (newline === -1) return;
        const line = buffer.trim();
        buffer = '';
        if (line) this.handleIncomingJsonRpcMessage(config.name, line, proc, targetRoot);
        offset = newline + 1;
      }
    });

    proc.on('error', (err) => {
      const detail = `Process error: ${err.message}`;
      if (this.activeServers.get(config.name)?.process === proc) this.lastServerErrors.set(config.name, detail);
      console.error(`[KIN MCP] Server '${config.name}' error:`, err);
      cleanupServer(detail);
    });

    proc.stdin?.on('error', (err) => {
      console.warn(`[KIN MCP] Stdin error on '${config.name}':`, err);
    });

    proc.on('exit', (code, signal) => {
      if (code !== 0 && code !== null && this.activeServers.get(config.name)?.process === proc) {
        this.lastServerErrors.set(config.name, `Process exited with code ${code}`);
      }
      console.warn(`[KIN MCP] Server '${config.name}' exited (code ${code}, signal ${signal})`);
      cleanupServer(`Process exited (code ${code}, signal ${signal})`);
    });

    // Temporarily record proc so sendRequest can communicate with it during handshake
    this.activeServers.set(config.name, { process: proc, transport: 'stdio', tools: [] });

    // 1. Initialize using the SDK's supported protocol version.
    try {
      await this.sendRequest(config.name, 'initialize', {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {
          roots: { listChanged: false },
          elicitation: { form: {}, url: {} },
          ...(config.allowSampling ? { sampling: {} } : {}),
        },
        clientInfo: { name: 'kin-core', version: '1.0.0' },
      }, 30000);

      // Complete protocol initialization with initialized notification
      this.sendNotification(config.name, 'notifications/initialized');

      // 2. Query tools/list with pagination
      const tools = await this.queryAllTools(config.name);

      if (this.activeServers.get(config.name)?.process !== proc) return [];
      this.activeServers.set(config.name, { process: proc, transport: 'stdio', tools });
      this.lastServerErrors.delete(config.name);
      return tools;
    } catch (err: any) {
      if (this.activeServers.get(config.name)?.process !== proc) return [];
      if (!this.lastServerErrors.has(config.name)) {
        this.lastServerErrors.set(config.name, SecretBroker.getInstance().redactSecrets(err?.message || String(err)));
      }
      console.warn(`[KIN MCP] Handshake with '${config.name}' failed or timed out:`, err);
      cleanupServer(err?.message || 'Handshake failed');
      this.trackTransportClose(terminateOwnedProcessTree(proc));
      return [];
    }
  }

  /**
   * Invokes an MCP tool on the given server.
   */
  public async callTool(serverName: string, toolName: string, args: Record<string, any>, signal?: AbortSignal): Promise<McpToolCallResult> {
    const abortError = () => new Error(`MCP tool call to '${serverName}' aborted: ${signal?.reason}`);
    if (signal?.aborted) throw abortError();
    const starting = this.getServerEntry(serverName);
    if (starting?.entry.httpLifecycle) {
      const handshake = this.inFlightHandshakes.get(starting.actualName);
      if (handshake && signal) {
        let subscription: ReturnType<typeof addAbortListener> | undefined;
        const aborted = new Promise<never>((_resolve, reject) => {
          subscription = addAbortListener(signal, () => reject(abortError()));
        });
        try {
          await Promise.race([handshake, aborted]);
        } finally {
          subscription?.[Symbol.dispose]();
        }
      } else if (handshake) {
        await handshake;
      }
    }
    const found = this.getServerEntry(serverName);
    if (!found) {
      throw new Error(`MCP server '${serverName}' is not running.`);
    }
    const { entry, actualName } = found;

    // Normalize tool name within the server's discovered tools
    let actualToolName = toolName;
    const norm = toolName.toLowerCase().replace(/[-_]/g, '');
    const matched = entry.tools.find((t) => t.name === toolName || t.name.toLowerCase().replace(/[-_]/g, '') === norm);
    if (matched) {
      actualToolName = matched.name;
    }

    const timeoutMs = typeof (args as any)?._timeoutMs === 'number' && (args as any)._timeoutMs > 0
      ? (args as any)._timeoutMs
      : 60000;
    const cleanArgs = { ...args };
    delete cleanArgs._timeoutMs;

    const res = await this.sendRequest(actualName, 'tools/call', {
      name: actualToolName,
      arguments: cleanArgs,
    }, timeoutMs, signal);
    return res as McpToolCallResult;
  }

  /**
   * Sends a JSON-RPC notification (without expecting a response) over stdio or HTTP.
   */
  public sendNotification(serverName: string, method: string, params?: Record<string, any>): void {
    const found = this.getServerEntry(serverName);
    if (!found) return;
    const { entry, actualName } = found;
    const payload: Record<string, any> = {
      jsonrpc: '2.0',
      method,
    };
    if (params) {
      payload.params = params;
    }

    if (entry.transport === 'http' && (entry.postUrl || entry.url)) {
      void this.sendHttpMessage(actualName, entry, JSON.stringify(payload)).catch((err) => {
        console.warn(`[KIN MCP] Failed to send HTTP notification '${method}' to '${actualName}':`, err);
      });
      return;
    }

    if (entry.process?.stdin) {
      try {
        entry.process.stdin.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        console.warn(`[KIN MCP] Failed to send notification '${method}' to '${actualName}':`, err);
      }
    }
  }

  /**
   * Sends a JSON-RPC request over stdio or HTTP.
   */
  private async sendRequest(
    serverName: string,
    method: string,
    params: Record<string, any>,
    timeoutMs: number = 60000,
    signal?: AbortSignal
  ): Promise<any> {
    const found = this.getServerEntry(serverName);
    if (!found) {
      return Promise.reject(new Error(`MCP server '${serverName}' is not running.`));
    }
    const { entry, actualName } = found;

    if (signal?.aborted) {
      return Promise.reject(new Error(`MCP request '${method}' to '${actualName}' aborted: ${signal.reason}`));
    }

    const id = this.requestIdCounter++;
    const notifyCancellation = (reason: string) => {
      if (method !== 'initialize' && this.activeServers.get(actualName) === entry) {
        this.sendNotification(actualName, 'notifications/cancelled', { requestId: id, reason });
      }
    };

    if (entry.transport === 'http' && (entry.postUrl || entry.url)) {
      const targetUrl = entry.postUrl || entry.url!;
      assertEgressAllowed(targetUrl, 'mcp', this.egressConsentResolver);
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      });

      const requestController = new AbortController();
      const combinedSignal = entry.httpLifecycle
        ? AbortSignal.any([requestController.signal, entry.httpLifecycle.signal])
        : requestController.signal;
      const headers = await this.protocolHeaders(actualName, entry, 'POST', targetUrl);
      if (signal?.aborted || combinedSignal.aborted || this.activeServers.get(actualName) !== entry) {
        throw new Error(`MCP request '${method}' to '${actualName}' aborted before dispatch.`);
      }
      assertEgressAllowed(targetUrl, 'mcp', this.egressConsentResolver);

      return new Promise((resolve, reject) => {
        let onAbort: (() => void) | undefined;
        const cleanup = () => {
          clearTimeout(timeout);
          this.pendingRequests.delete(id);
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
        };

        const cancel = (error: Error, reason: string) => {
          if (!this.pendingRequests.has(id)) return;
          cleanup();
          notifyCancellation(reason);
          requestController.abort();
          reject(error);
        };
        const timeout = setTimeout(() => cancel(
          new Error(`MCP request '${method}' to '${actualName}' timed out (${Math.round(timeoutMs / 1000)}s).`),
          'Request timed out',
        ), timeoutMs);

        if (signal) {
          onAbort = () => cancel(
            new Error(`MCP request '${method}' to '${actualName}' aborted: ${signal.reason}`),
            'Caller cancelled the request',
          );
          signal.addEventListener('abort', onAbort, { once: true });
        }

        // Keep pending request registered for SSE response delivery
        this.pendingRequests.set(id, {
          serverName: actualName,
          timeout,
          resolve: (val) => {
            cleanup();
            resolve(val);
          },
          reject: (err) => {
            cleanup();
            reject(err);
          },
        });

        fetch(targetUrl, {
          method: 'POST',
          redirect: 'error',
          headers,
          body: payload,
          signal: combinedSignal,
        })
          .then(async (res) => {
            if (!this.pendingRequests.has(id)) {
              await res.body?.cancel();
              return;
            }
            if (!res.ok) {
              const errText = SecretBroker.getInstance().redactSecrets(await res.text().catch(() => res.statusText));
              throw new McpHttpStatusError(res.status, `HTTP MCP request '${method}' to '${actualName}' failed (${res.status}): ${errText}`);
            }
            if (method === 'initialize') {
              const session = res.headers.get('mcp-session-id');
              if (session !== null) {
                if (!/^[!-~]{1,4096}$/.test(session)) {
                  await res.body?.cancel();
                  throw new Error('MCP server returned an invalid session ID.');
                }
                entry.httpSessionId = session;
                SecretBroker.getInstance().registerSecretForRedaction(session);
              }
            }
            if (res.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream') {
              await this.readHttpResponseStream(actualName, entry, targetUrl, res, id, combinedSignal);
              return;
            }
            if (res.status === 202) {
              if (!entry.sseConnected || !entry.sseController) {
                cleanup();
                reject(new Error(`HTTP MCP request '${method}' to '${actualName}' returned 202 Accepted without an active SSE stream.`));
                return;
              }
              // Standard SSE asynchronous processing — response arrives via SSE stream
              return;
            }
            const text = await res.text();
            if (!text || !text.trim()) {
              if (!entry.sseConnected || !entry.sseController) {
                cleanup();
                reject(new Error(`HTTP MCP request '${method}' to '${actualName}' returned an empty body without an active SSE stream.`));
                return;
              }
              // Empty body — response delivered via SSE message event
              return;
            }
            try {
              const json = JSON.parse(text);
              if (json?.jsonrpc !== '2.0' || (json.id !== id && json.id !== String(id)) ||
                  (Object.hasOwn(json, 'result') === Object.hasOwn(json, 'error'))) {
                throw new Error('Response did not match the JSON-RPC request.');
              }
              cleanup();
              if (json.error) {
                reject(new Error(json.error.message || `JSON-RPC Error on '${method}'`));
              } else {
                resolve(json.result);
              }
            } catch (err) {
              cleanup();
              reject(new Error(`Invalid JSON-RPC response from '${actualName}': ${err instanceof Error ? err.message : String(err)}`));
            }
          })
          .catch((err) => {
            if (!this.pendingRequests.has(id)) return;
            cleanup();
            reject(err);
            if (err instanceof McpHttpStatusError && err.status === 404) {
              this.reconnectExpiredHttpSession(actualName, entry);
            }
          });
      });
    }

    if (!entry.process || !entry.process.stdin) {
      return Promise.reject(new Error(`MCP server '${actualName}' stdio transport is unavailable.`));
    }

    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });

    return new Promise((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        clearTimeout(timeout);
        this.pendingRequests.delete(id);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const cancel = (error: Error, reason: string) => {
        if (!this.pendingRequests.has(id)) return;
        cleanup();
        notifyCancellation(reason);
        reject(error);
      };
      const timeout = setTimeout(() => cancel(
        new Error(`MCP request '${method}' to '${actualName}' timed out (${Math.round(timeoutMs / 1000)}s).`),
        'Request timed out',
      ), timeoutMs);

      if (signal) {
        onAbort = () => cancel(
          new Error(`MCP request '${method}' to '${actualName}' aborted: ${signal.reason}`),
          'Caller cancelled the request',
        );
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingRequests.set(id, {
        serverName: actualName,
        timeout,
        proc: entry.process,
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });

      try {
        entry.process?.stdin?.write(payload + '\n');
      } catch (err: any) {
        cleanup();
        reject(err);
      }
    });
  }

  /**
   * Returns all discovered tools across active MCP servers.
   */
  public getAllTools(): McpToolDefinition[] {
    const list: McpToolDefinition[] = [];
    for (const entry of this.activeServers.values()) {
      list.push(...entry.tools);
    }
    return list;
  }

  /**
   * Returns active server statuses and tool summaries.
   */
  public getAllServers(): Array<{ name: string; transport: 'stdio' | 'http'; url?: string; postUrl?: string; toolsCount: number; tools: string[] }> {
    const list: Array<{ name: string; transport: 'stdio' | 'http'; url?: string; postUrl?: string; toolsCount: number; tools: string[] }> = [];
    for (const [name, entry] of this.activeServers.entries()) {
      list.push({
        name,
        transport: entry.transport,
        url: entry.url,
        postUrl: entry.postUrl,
        toolsCount: entry.tools.length,
        tools: entry.tools.map((t) => t.name),
      });
    }
    return list;
  }

  /**
   * Stops a specific MCP server process and cleans up registrations and pending requests.
   */
  public stopServer(name: string): void {
    const found = this.getServerEntry(name);
    if (found) {
      const { entry, actualName } = found;
      this.closeHttpSession(actualName, entry);
      if (entry.sseController) {
        try {
          entry.sseController.abort();
        } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); }
      }
      this.activeServers.delete(actualName);
      this.lastServerErrors.delete(actualName);
      this.lastServerErrors.delete(name);
      for (const [id, req] of Array.from(this.pendingRequests.entries())) {
        if (req.serverName === actualName && (!req.proc || req.proc === entry.process)) {
          clearTimeout(req.timeout);
          this.pendingRequests.delete(id);
          req.reject(new Error(`MCP server '${actualName}' stopped`));
        }
      }
      if (entry.process) this.trackTransportClose(terminateOwnedProcessTree(entry.process));
    } else {
      this.lastServerErrors.delete(name);
    }
  }

  private static getGlobalConfigDirectory(): string {
    const legacyOverride = process.env.KIN_GLOBAL_CONFIG_DIR?.trim();
    return legacyOverride ? path.resolve(legacyOverride, '.kin') : path.resolve(getDataDirectory());
  }

  /** Returns the global configuration path for the selected profile. */
  public static getGlobalConfigPath(): string {
    return path.join(McpClientManager.getGlobalConfigDirectory(), 'mcp.json');
  }

  private static getGlobalConfigPaths(): string[] {
    const target = McpClientManager.prepareGlobalConfig();
    return [path.join(path.dirname(target), 'mcp_servers.json'), target];
  }

  private static prepareGlobalConfig(): string {
    const target = McpClientManager.getGlobalConfigPath();
    if (process.env.KIN_GLOBAL_CONFIG_DIR?.trim() || process.env.KIN_DATA_DIR?.trim() ||
        process.env.KIN_ISOLATE_GLOBAL_MCP === 'true' || fs.existsSync(target) ||
        fs.existsSync(path.join(path.dirname(target), 'mcp_servers.json'))) {
      return target;
    }

    const oldDir = path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.kin');
    const oldStandardScript = path.join(oldDir, 'servers', 'kin_standard_connectors.js');
    const servers = new Map<string, [string, Record<string, unknown>]>();
    let found = false;
    for (const filename of ['mcp_servers.json', 'mcp.json']) {
      const legacy = path.join(oldDir, filename);
      if (!fs.existsSync(legacy)) continue;
      found = true;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(legacy, 'utf8'));
      } catch {
        throw new Error(`Cannot import legacy MCP configuration at '${legacy}'. Fix its JSON before saving connectors.`);
      }
      const entries: Array<[string, Record<string, unknown>]> = Array.isArray(data)
        ? data.filter(entry => typeof entry?.name === 'string').map(entry => [entry.name, entry])
        : Object.entries(data?.mcpServers ?? data?.servers ?? {});
      for (const [name, entry] of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const { name: _legacyName, ...config } = entry;
        if (name.toLowerCase() === 'system' && config.command === 'node' &&
            Array.isArray(config.args) && config.args.length === 1 &&
            (config.args[0] === oldStandardScript || config.args[0] === '~/.kin/servers/kin_standard_connectors.js')) {
          config.args = ['${mcpConfigDir}/servers/kin_standard_connectors.js'];
        }
        servers.set(name.toLowerCase(), [name, config]);
      }
    }
    if (found) McpClientManager.publishInitialConfig(target, { mcpServers: Object.fromEntries(servers.values()) }, true);
    return target;
  }

  /**
   * Provisions the standard connectors script in the selected MCP configuration directory.
   */
  private static isUnmodifiedStandardConnector(scriptPath: string): boolean {
    const provisionedScript = path.join(McpClientManager.getGlobalConfigDirectory(), 'servers', STANDARD_CONNECTOR_FILE);
    if (path.relative(provisionedScript, scriptPath) !== '') return false;
    const source = fs.readFileSync(provisionedScript, 'utf-8');
    return source.replace(/\r\n/g, '\n') === STANDARD_CONNECTOR_SOURCE.replace(/\r\n/g, '\n');
  }

  public static ensureStandardConnectorsServer(): string | undefined {
    if (process.env.KIN_ISOLATE_GLOBAL_MCP === 'true') {
      return undefined;
    }
    try {
      const globalConfigPath = McpClientManager.prepareGlobalConfig();
      const kinDir = path.dirname(globalConfigPath);
      const serversDir = path.join(kinDir, 'servers');
      const scriptPath = path.join(serversDir, STANDARD_CONNECTOR_FILE);

      const needsWrite = !fs.existsSync(scriptPath) ||
        (() => {
          try {
            const existing = fs.readFileSync(scriptPath, 'utf-8');
            return (
              LEGACY_STANDARD_CONNECTOR_HASHES.has(createHash('sha256').update(existing.replace(/\r\n/g, '\n')).digest('hex')) ||
              existing.includes('Math.sqrtoePIabsroundfloorceil') ||
              !existing.includes('kin_storage.sqlite') ||
              !existing.includes('realpathSync') ||
              !existing.includes('setAuthorizer') ||
              existing.includes('new Function')
            );
          } catch {
            return true;
          }
        })();

      if (needsWrite) {
        if (!fs.existsSync(serversDir)) {
          fs.mkdirSync(serversDir, { recursive: true });
        }
        fs.writeFileSync(scriptPath, STANDARD_CONNECTOR_SOURCE, 'utf-8');
      }

      if (!fs.existsSync(globalConfigPath) && !fs.existsSync(path.join(kinDir, 'mcp_servers.json'))) {
        const initialConfig = {
          mcpServers: {
            system: {
              command: 'node',
              args: ['${mcpConfigDir}/servers/kin_standard_connectors.js'],
              env: {},
            },
          },
        };
        McpClientManager.publishInitialConfig(globalConfigPath, initialConfig, false);
      }

      return scriptPath;
    } catch (err) {
      console.warn('[KIN MCP] Standard connectors auto-provision notice:', err);
      return undefined;
    }
  }

  /**
   * Returns the canonical project-scoped configuration path (<projectRoot>/.kin/mcp.json).
   */
  public getProjectConfigPath(customRoot?: string): string {
    const root = customRoot ? path.resolve(customRoot) : this.projectRoot;
    return path.resolve(path.join(root, '.kin', 'mcp.json'));
  }

  /**
   * Lists connectors configured in the profile and workspace.
   */
  public listConfiguredConnectors(customRoot?: string): McpConnectorItem[] {
    const connectors: McpConnectorItem[] = [];
    const seen = new Set<string>();
    const projectNames = new Set<string>();

    const readScopeConfigs = (configPath: string, scope: 'global' | 'project') => {
      if (!fs.existsSync(configPath)) return;
      try {
        const raw = fs.readFileSync(configPath, 'utf-8');
        const parsed = JSON.parse(raw);
        const serverSources = parsed.mcpServers || parsed.servers || {};

        if (Array.isArray(parsed)) {
          for (const s of parsed) {
            if (!s.name) continue;
            const uniqueKey = `${scope}:${s.name}`;
            if (seen.has(uniqueKey)) continue;
            seen.add(uniqueKey);
            if (scope === 'project') {
              projectNames.add(s.name.toLowerCase());
            }
            const isOverridden = scope === 'global' && projectNames.has(s.name.toLowerCase());
            const active = isOverridden ? undefined : this.getServerEntry(s.name);
            const isDisabled = s.disabled === true || s.enabled === false;
            const err = this.lastServerErrors.get(s.name);
            const status: 'active' | 'stopped' | 'error' = isOverridden
              ? 'stopped'
              : (isDisabled ? 'stopped' : (active ? 'active' : (err ? 'error' : 'stopped')));
            const tools = active
              ? active.entry.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  inputSchema: t.inputSchema,
                }))
              : [];
            connectors.push({
              name: s.name,
              scope,
              configPath,
              command: s.command,
              args: s.args,
              env: s.env,
              url: s.url,
              hasHttpHeaders: Boolean(s.url && s.headers && Object.keys(s.headers).length),
              transport: s.transport || (s.url ? 'http' : 'stdio'),
              disabled: isDisabled,
              status,
              overridden: isOverridden,
              toolsCount: active ? active.entry.tools.length : 0,
              tools,
              error: isOverridden ? undefined : err,
            });
          }
        } else if (typeof serverSources === 'object' && serverSources !== null) {
          for (const [name, conf] of Object.entries(serverSources)) {
            const serverConfig = conf as any;
            const uniqueKey = `${scope}:${name}`;
            if (seen.has(uniqueKey)) continue;
            seen.add(uniqueKey);
            if (scope === 'project') {
              projectNames.add(name.toLowerCase());
            }
            const isOverridden = scope === 'global' && projectNames.has(name.toLowerCase());
            const active = isOverridden ? undefined : this.getServerEntry(name);
            const isDisabled = serverConfig?.disabled === true || serverConfig?.enabled === false;
            const err = this.lastServerErrors.get(name);
            const status: 'active' | 'stopped' | 'error' = isOverridden
              ? 'stopped'
              : (isDisabled ? 'stopped' : (active ? 'active' : (err ? 'error' : 'stopped')));
            const tools = active
              ? active.entry.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  inputSchema: t.inputSchema,
                }))
              : [];
            connectors.push({
              name,
              scope,
              configPath,
              command: serverConfig?.command,
              args: serverConfig?.args,
              env: serverConfig?.env,
              url: serverConfig?.url,
              hasHttpHeaders: Boolean(serverConfig?.url && serverConfig.headers && Object.keys(serverConfig.headers).length),
              transport: serverConfig?.transport || (serverConfig?.url ? 'http' : 'stdio'),
              disabled: isDisabled,
              status,
              overridden: isOverridden,
              toolsCount: active ? active.entry.tools.length : 0,
              tools,
              error: isOverridden ? undefined : err,
            });
          }
        }
      } catch (err: any) {
        console.warn(`[KIN MCP] Failed to read ${scope} config from ${configPath}:`, err);
      }
    };

    // 1. Project-level connectors
    readScopeConfigs(this.getProjectConfigPath(customRoot), 'project');
    const altProjectKin = path.resolve(path.join(customRoot ? path.resolve(customRoot) : this.projectRoot, '.kin', 'mcp_servers.json'));
    if (fs.existsSync(altProjectKin)) {
      readScopeConfigs(altProjectKin, 'project');
    }
    const altProjectRoot = path.resolve(path.join(customRoot ? path.resolve(customRoot) : this.projectRoot, 'mcp.json'));
    if (fs.existsSync(altProjectRoot)) {
      readScopeConfigs(altProjectRoot, 'project');
    }

    for (const globalPath of McpClientManager.getGlobalConfigPaths().reverse()) {
      readScopeConfigs(globalPath, 'global');
    }

    return connectors;
  }

  public getConfiguredConnector(scope: 'global' | 'project', name: string, customRoot?: string): McpServerConfig | undefined {
    const item = this.listConfiguredConnectors(customRoot).find(connector =>
      connector.scope === scope && connector.name === name);
    if (!item) return undefined;
    return this.readConfiguredConnector(item);
  }

  private readConfiguredConnector({ configPath, name }: McpConnectorItem): McpServerConfig | undefined {
    const { format, data } = McpClientManager.parseConfigFile(configPath);
    const config = format === 'array'
      ? data.find((entry: McpServerConfig) => entry?.name === name)
      : (format === 'servers' ? data.servers[name] : data.mcpServers[name]);
    return config ? { ...config, name } : undefined;
  }

  public getConnectorOAuthBinding(scope: 'global' | 'project', name: string, customRoot?: string): McpOAuthBinding | undefined {
    const item = this.listConfiguredConnectors(customRoot).find(connector =>
      connector.scope === scope && connector.name === name);
    if (!item?.url || item.disabled || item.overridden) return undefined;
    const config = this.readConfiguredConnector(item);
    if (!config || (config.headers && new Headers(config.headers).has('authorization'))) return undefined;
    return { configPath: item.configPath, name, resource: item.url };
  }

  public async activateAuthorizedConnector(scope: 'global' | 'project', name: string, customRoot?: string): Promise<void> {
    if (scope === 'global') customRoot = this.projectRoot;
    const binding = this.getConnectorOAuthBinding(scope, name, customRoot);
    if (!binding) return;
    await this.inFlightHandshakes.get(name);
    if (scope === 'project' && customRoot && path.relative(this.projectRoot, customRoot) !== '') return;
    const current = this.getConnectorOAuthBinding(scope, name, customRoot);
    if (current?.resource !== binding.resource || current.configPath !== binding.configPath) return;
    const config = this.getConfiguredConnector(scope, name, customRoot);
    if (!config) return;
    this.stopServer(name);
    await this.startServer(config, customRoot, binding.configPath);
  }

  /**
   * Saves or updates a connector configuration in the specified scope file.
   * Creates directory if needed and starts or updates server instance.
   */
  public async saveConnector(
    scope: 'global' | 'project',
    name: string,
    config: McpServerConfig,
    customRoot?: string
  ): Promise<{ success: boolean; connector: McpConnectorItem; tools: McpToolDefinition[]; error?: string }> {
    const trimmedName = name.trim();
    if (!trimmedName || !/^[a-zA-Z0-9_\-\.]+$/.test(trimmedName)) {
      throw new Error(`Invalid connector name '${name}'. Only letters, numbers, hyphens, dots, and underscores allowed.`);
    }

    const configPath = scope === 'global'
      ? McpClientManager.prepareGlobalConfig()
      : this.getProjectConfigPath(customRoot);

    return McpClientManager.withFileLock(configPath, async () => {
      const cleanConfig: Record<string, any> = {};
      if (config.command) {
        const cmd = config.command.trim();
        if (/[;&|`$<>\r\n]/.test(cmd)) {
          throw new Error(`Invalid MCP connector command '${cmd}': Shell metacharacters and command chaining are prohibited.`);
        }
        const baseCmd = McpClientManager.normalizeCommandBasename(cmd);
        const isCustomExecutable = cmd.includes('/') || cmd.includes('\\');
        if (McpClientManager.isProhibitedRunnerBinary(baseCmd) || (!McpClientManager.isAllowedStandardRunner(baseCmd) && !isCustomExecutable)) {
          throw new Error(`Prohibited MCP command binary '${cmd}'. MCP servers must use standard runtime runners (node, npx, python, python3, py, uv, uvx, docker) or a dedicated executable.`);
        }
        cleanConfig.command = cmd;
      }
      if (config.args && Array.isArray(config.args)) {
        const stringArgs = config.args.filter((a) => typeof a === 'string');
        if (cleanConfig.command) {
          const baseCmd = McpClientManager.normalizeCommandBasename(cleanConfig.command);
          const argErr = McpClientManager.hasProhibitedRunnerArgs(baseCmd, stringArgs);
          if (argErr) {
            throw new Error(argErr);
          }
        }
        cleanConfig.args = stringArgs;
      }
      if (config.env && typeof config.env === 'object') {
        const sanitizedEnv: Record<string, string> = {};
        const dangerousEnvKeys = new Set([
          'node_options', 'pythonpath', 'pythonhome', 'ld_preload', 'ld_library_path',
          'dyld_insert_libraries', 'dyld_library_path', 'bash_env', 'env', 'prompt_command',
          'perl5lib', 'rubyopt', 'kin_ipc_token', 'kin_vault_key'
        ]);
        for (const [k, v] of Object.entries(config.env)) {
          if (typeof v === 'string' && !dangerousEnvKeys.has(k.toLowerCase())) {
            sanitizedEnv[k] = v;
          }
        }
        cleanConfig.env = sanitizedEnv;
      }
      if (config.url) cleanConfig.url = config.url.trim();
      if (config.transport) cleanConfig.transport = config.transport;
      if (config.headers !== undefined) {
        if (!config.headers || typeof config.headers !== 'object' || Array.isArray(config.headers)) {
          throw new Error('MCP HTTP headers must be an object with string values.');
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(config.headers)) {
          if (typeof value !== 'string') throw new Error('MCP HTTP headers must have string values.');
          try {
            headers.set(key, value);
          } catch {
            throw new Error('MCP HTTP header name or value is invalid.');
          }
        }
        const serializedHeaders: Record<string, string> = Object.create(null);
        headers.forEach((value, key) => { serializedHeaders[key] = value; });
        cleanConfig.headers = serializedHeaders;
      }
      if (typeof config.disabled === 'boolean') {
        cleanConfig.disabled = config.disabled;
      }

      const { format, data } = McpClientManager.parseConfigFile(configPath);
      let oldOAuthResource: string | undefined;
      const mergeConfig = (existing: Record<string, any>) => {
        const merged = { ...existing, ...cleanConfig };
        if (cleanConfig.url) {
          delete merged.command;
          delete merged.args;
          merged.transport = 'http';
          if (cleanConfig.headers === undefined && existing.url !== cleanConfig.url) delete merged.headers;
        } else if (cleanConfig.command) {
          delete merged.url;
          delete merged.headers;
          merged.transport = 'stdio';
        }
        if (config.disabled === false) delete merged.enabled;
        if (typeof existing.url === 'string' && existing.url !== merged.url) oldOAuthResource = existing.url;
        return merged;
      };
      let savedConfig: Record<string, any>;
      if (format === 'array') {
        const lower = trimmedName.toLowerCase();
        const existingIdx = (data as any[]).findIndex((s) => s?.name && s.name.toLowerCase() === lower);
        const existing = existingIdx >= 0 ? (data as any[])[existingIdx] : {};
        savedConfig = mergeConfig(existing);
        const item = { ...savedConfig, name: trimmedName };
        if (existingIdx >= 0) {
          data[existingIdx] = item;
        } else {
          data.push(item);
        }
        await McpClientManager.replaceConfig(configPath, data);
      } else if (format === 'servers') {
        const existingKey = McpClientManager.findConnectorKeyCaseInsensitive(data.servers, trimmedName) || trimmedName;
        const existing = data.servers[existingKey] || {};
        savedConfig = mergeConfig(existing);
        data.servers[existingKey] = savedConfig;
        await McpClientManager.replaceConfig(configPath, data);
      } else {
        if (!data.mcpServers) data.mcpServers = {};
        const existingKey = McpClientManager.findConnectorKeyCaseInsensitive(data.mcpServers, trimmedName) || trimmedName;
        const existing = data.mcpServers[existingKey] || {};
        savedConfig = mergeConfig(existing);
        data.mcpServers[existingKey] = savedConfig;
        if (data.servers && typeof data.servers === 'object') {
          const stale = McpClientManager.findConnectorKeyCaseInsensitive(data.servers, trimmedName);
          if (stale) delete data.servers[stale];
        }
        await McpClientManager.replaceConfig(configPath, data);
      }

      // Hot-reload the server instance
      this.stopServer(trimmedName);
      if (oldOAuthResource && this.credentialDb) {
        removeMcpOAuthCredential(this.credentialDb, { configPath, name: trimmedName, resource: oldOAuthResource });
      }
      let tools: McpToolDefinition[] = [];
      const disabled = savedConfig.disabled === true || savedConfig.enabled === false;
      if (!disabled) {
        try {
          tools = await this.startServer({
            ...savedConfig,
            name: trimmedName,
          }, customRoot, configPath);
        } catch (err: any) {
          console.warn(`[KIN MCP] Could not auto-start newly saved connector '${trimmedName}':`, err);
        }
      }

      const active = this.getServerEntry(trimmedName);
      const connector: McpConnectorItem = {
        name: trimmedName,
        scope,
        configPath,
        command: savedConfig.command,
        args: savedConfig.args,
        env: savedConfig.env,
        url: savedConfig.url,
        hasHttpHeaders: Boolean(savedConfig.url && savedConfig.headers && Object.keys(savedConfig.headers).length),
        transport: savedConfig.transport || (savedConfig.url ? 'http' : 'stdio'),
        disabled,
        status: disabled ? 'stopped' : (active ? 'active' : 'stopped'),
        toolsCount: active ? active.entry.tools.length : tools.length,
        tools: (active ? active.entry.tools : tools).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      };

      return { success: true, connector, tools };
    });
  }

  /**
   * Deletes a connector configuration from the specified scope file.
   */
  public async deleteConnector(
    scope: 'global' | 'project',
    name: string,
    customRoot?: string
  ): Promise<{ success: boolean; error?: string }> {
    const trimmedName = name.trim();
    const configPath = scope === 'global'
      ? McpClientManager.prepareGlobalConfig()
      : this.getProjectConfigPath(customRoot);

    return McpClientManager.withFileLock(configPath, async () => {
      const resource = this.getConfiguredConnector(scope, trimmedName, customRoot)?.url;
      if (fs.existsSync(configPath)) {
        try {
          const { format, data } = McpClientManager.parseConfigFile(configPath);
          const lower = trimmedName.toLowerCase();
          if (format === 'array') {
            const filtered = (data as any[]).filter((s) => !s?.name || s.name.toLowerCase() !== lower);
            await McpClientManager.replaceConfig(configPath, filtered);
          } else {
            if (data.mcpServers && typeof data.mcpServers === 'object') {
              const key = McpClientManager.findConnectorKeyCaseInsensitive(data.mcpServers, trimmedName);
              if (key) delete data.mcpServers[key];
            }
            if (data.servers && typeof data.servers === 'object') {
              const key = McpClientManager.findConnectorKeyCaseInsensitive(data.servers, trimmedName);
              if (key) delete data.servers[key];
            }
            await McpClientManager.replaceConfig(configPath, data);
          }
        } catch (err: any) {
          throw new Error(`Failed to update ${configPath}: ${err.message}`);
        }
      }

      this.stopServer(trimmedName);
      if (resource && this.credentialDb) {
        removeMcpOAuthCredential(this.credentialDb, { configPath, name: trimmedName, resource });
      }
      await this.loadConfiguredServers(customRoot);
      return { success: true };
    });
  }

  /**
   * Toggles enabled/disabled state of a connector configuration.
   */
  public async toggleConnector(
    scope: 'global' | 'project',
    name: string,
    disabled: boolean,
    customRoot?: string
  ): Promise<{ success: boolean; disabled: boolean; toolsCount: number }> {
    const trimmedName = name.trim();
    const configPath = scope === 'global'
      ? McpClientManager.prepareGlobalConfig()
      : this.getProjectConfigPath(customRoot);

    return McpClientManager.withFileLock(configPath, async () => {
      if (!fs.existsSync(configPath)) {
        throw new Error(`Config file for ${scope} scope not found at ${configPath}`);
      }

      const { format, data } = McpClientManager.parseConfigFile(configPath);
      let target: any = undefined;
      let targetKey: string | undefined = undefined;

      if (format === 'array') {
        const lower = trimmedName.toLowerCase();
        target = (data as any[]).find((s) => s?.name && s.name.toLowerCase() === lower);
      } else {
        if (data.mcpServers && typeof data.mcpServers === 'object') {
          targetKey = McpClientManager.findConnectorKeyCaseInsensitive(data.mcpServers, trimmedName);
          if (targetKey) target = data.mcpServers[targetKey];
        }
        if (!target && data.servers && typeof data.servers === 'object') {
          targetKey = McpClientManager.findConnectorKeyCaseInsensitive(data.servers, trimmedName);
          if (targetKey) target = data.servers[targetKey];
        }
      }

      if (!target) {
        throw new Error(`Connector '${trimmedName}' not found in ${scope} config.`);
      }

      target.disabled = disabled;
      if (disabled) {
        target.enabled = false;
      } else {
        delete target.enabled;
      }

      await McpClientManager.replaceConfig(configPath, data);

      if (disabled) {
        this.stopServer(trimmedName);
        return { success: true, disabled: true, toolsCount: 0 };
      } else {
        this.stopServer(trimmedName);
        try {
          const tools = await this.startServer({
            ...target,
            name: trimmedName,
          }, customRoot, configPath);
          return { success: true, disabled: false, toolsCount: tools.length };
        } catch (startErr: any) {
          this.lastServerErrors.set(trimmedName, startErr.message || String(startErr));
          throw startErr;
        }
      }
    });
  }

  /**
   * Tests connection to an MCP server (validates initialize handshake and tools/list discovery).
   * Operates completely in isolation without polluting active servers.
   */
  public async testConnector(
    config: McpServerConfig,
    timeoutMs: number = 10000,
    customRoot?: string,
    oauthBinding?: McpOAuthBinding,
  ): Promise<{
    success: boolean;
    message: string;
    error?: string;
    toolsCount: number;
    tools: string[];
    toolDetails?: Array<{ name: string; description?: string; inputSchema?: Record<string, any> }>;
    durationMs: number;
  }> {
    const start = Date.now();
    const testName = `__test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const tempConfig: McpServerConfig = { ...config, name: testName };
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      if (!tempConfig.command && !tempConfig.url) {
        return {
          success: false,
          message: 'No command or URL specified for connector test.',
          error: 'No command or URL specified for connector test.',
          toolsCount: 0,
          tools: [],
          toolDetails: [],
          durationMs: Date.now() - start,
        };
      }

      this.serverConfigsByName.set(testName, tempConfig);
      const tools = await Promise.race([
        (tempConfig.url
          ? this.performStartHttpServer(tempConfig, typeof config.name === 'string' ? config.name.trim() : '', oauthBinding)
          : this.performStartServer(tempConfig, customRoot)),
        new Promise<McpToolDefinition[]>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Connector test handshake timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
        }),
      ]);

      const durationMs = Date.now() - start;
      const lastErr = this.lastServerErrors.get(testName);
      if ((!tools || tools.length === 0) && lastErr) {
        return {
          success: false,
          message: `Connection test failed: ${lastErr}`,
          error: lastErr,
          toolsCount: 0,
          tools: [],
          toolDetails: [],
          durationMs,
        };
      }

      if (!this.activeServers.has(testName)) {
        return {
          success: false,
          message: `Connector '${config.name || 'test'}' failed protocol handshake.`,
          error: lastErr || 'Protocol handshake failed.',
          toolsCount: 0,
          tools: [],
          toolDetails: [],
          durationMs,
        };
      }

      const toolNames = tools.map((t) => t.name);
      return {
        success: true,
        message: toolNames.length > 0
          ? `Successfully connected and completed protocol handshake (${durationMs}ms). Discovered ${tools.length} tool(s).`
          : `Successfully connected and completed protocol handshake (${durationMs}ms). Server active with 0 tools.`,
        toolsCount: tools.length,
        tools: toolNames,
        toolDetails: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
        durationMs,
      };
    } catch (err: any) {
      const durationMs = Date.now() - start;
      const errText = SecretBroker.getInstance().redactSecrets(err?.message || String(err));
      return {
        success: false,
        message: `Connection test failed: ${errText}`,
        error: errText,
        toolsCount: 0,
        tools: [],
        toolDetails: [],
        durationMs,
      };
    } finally {
      clearTimeout(timer);
      this.stopServer(testName);
      this.serverConfigsByName.delete(testName);
      this.lastServerErrors.delete(testName);
    }
  }

  /**
   * Stops all active MCP server processes.
   */
  public async shutdown(): Promise<void> {
    for (const name of Array.from(this.activeServers.keys())) {
      this.stopServer(name);
    }
    this.activeServers.clear();
    await Promise.allSettled(this.closingTransports);
  }
}
