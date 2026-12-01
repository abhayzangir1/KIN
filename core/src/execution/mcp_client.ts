// ============================================================================
// KIN MODEL CONTEXT PROTOCOL (MCP) CLIENT ADAPTER
// Standard JSON-RPC 2.0 transport over stdio for external MCP servers.
// Dynamically discovers tools and registers them into ToolGateway.
// ============================================================================

import { spawn, exec, ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { pathToFileURL } from 'node:url';
import { Client as McpSdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SecretBroker } from '../security/secret_broker.js';
import { WorkspaceTrustManager } from '../policy/workspace_trust.js';
import { assertEgressAllowed, type EgressConsentSettings } from '../security/egress_policy.js';

export interface WindowsSpawnResolution {
  command: string;
  args: string[];
  usedShell: boolean;
}

const CMD_META_RE = /[&|><%\^!\r\n\x00]/;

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

const INITIAL_SYSTEM_HOMEDIR = path.resolve(os.homedir());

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
  transport: 'stdio' | 'http';
  tools: McpToolDefinition[];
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
  private requestIdCounter = 1;
  private projectRoot: string;
  private egressConsentResolver?: () => EgressConsentSettings | undefined;

  constructor(
    projectRootOrOptions:
      | string
      | { projectRoot?: string; egressConsentResolver?: () => EgressConsentSettings | undefined } = process.cwd()
  ) {
    const root = typeof projectRootOrOptions === 'string'
      ? projectRootOrOptions
      : (projectRootOrOptions?.projectRoot || process.cwd());
    this.projectRoot = path.resolve(root);
    if (typeof projectRootOrOptions === 'object' && projectRootOrOptions?.egressConsentResolver) {
      this.egressConsentResolver = projectRootOrOptions.egressConsentResolver;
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
  public static sanitizeMcpEnv(configEnv?: Record<string, string>): Record<string, string> {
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
      const resolved = SecretBroker.getInstance().resolvePlaceholders(configEnv, 'mcp');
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

  /**
   * Atomically writes JSON content using a temporary file and rename.
   */
  public static atomicWriteJson(filePath: string, data: any): void {
    const serialized = JSON.stringify(data, null, 2);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tempPath, serialized, 'utf-8');
      fs.renameSync(tempPath, filePath);
    } catch {
      // Fallback if atomic rename is locked or fails on Windows
      fs.writeFileSync(filePath, serialized, 'utf-8');
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); }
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
    } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); }
    return { format: 'mcpServers', data: { mcpServers: {} } };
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
   * Resolves paths with ~, ${projectRoot}, ${workspaceFolder}, and ${userHome} placeholders.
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
   * Global connectors (~/.kin/mcp.json) persist across all projects.
   * Project-level configs (.kin/mcp.json) can add project-specific connectors or override globals.
   */
  public async loadConfiguredServers(customRoot?: string): Promise<McpToolDefinition[]> {
    McpClientManager.ensureStandardConnectorsServer();
    const root = customRoot ? path.resolve(customRoot) : this.projectRoot;
    const userHome = process.env.KIN_GLOBAL_CONFIG_DIR || process.env.USERPROFILE || process.env.HOME || os.homedir();
    // Candidate paths listed in priority order from lowest to highest:
    // Global user configs are loaded first; project-level configs override later.
    const isIsolatedInTest = process.env.KIN_ISOLATE_GLOBAL_MCP === 'true' &&
      !process.env.KIN_GLOBAL_CONFIG_DIR &&
      path.resolve(userHome) === INITIAL_SYSTEM_HOMEDIR;

    const rawCandidatePaths = [
      ...(isIsolatedInTest ? [] : [
        // 1. Global user-level MCP configuration (persists across all projects, like Claude Code & Cursor)
        path.join(userHome, '.kin', 'mcp_servers.json'),
        path.join(userHome, '.kin', 'mcp.json'),
      ]),
      // 2. Project-level MCP configuration
      path.join(root, 'mcp.json'),
      path.join(root, '.kin', 'mcp_servers.json'),
      path.join(root, '.kin', 'mcp.json'),
    ];

    // Deduplicate paths in case projectRoot is the user home directory
    const candidatePaths = Array.from(new Set(rawCandidatePaths.map(p => path.resolve(p))));
    const serverMap = new Map<string, McpServerConfig>();

    const deleteCaseInsensitive = (name: string) => {
      const lower = name.toLowerCase();
      for (const k of Array.from(serverMap.keys())) {
        if (k.toLowerCase() === lower) {
          serverMap.delete(k);
        }
      }
    };

    const setCaseInsensitive = (conf: McpServerConfig) => {
      deleteCaseInsensitive(conf.name);
      serverMap.set(conf.name, conf);
    };

    for (const configPath of candidatePaths) {
      if (!fs.existsSync(configPath)) continue;

      // Quarantine project-level MCP configs unless workspace is trusted via SHA-256 Workspace Trust
      const isProjectConfig =
        configPath === path.resolve(path.join(root, 'mcp.json')) ||
        configPath === path.resolve(path.join(root, '.kin', 'mcp_servers.json')) ||
        configPath === path.resolve(path.join(root, '.kin', 'mcp.json'));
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
              });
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
              });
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
        const s = entries[idx];
        try {
          const tools = await this.startServer(s, root);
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

  /**
   * Spawns an MCP server, handles supervision lifecycle, and queries tools/list.
   */
  /**
   * Spawns an MCP server, handles supervision lifecycle, and queries tools/list.
   */
  private async queryAllTools(serverName: string): Promise<McpToolDefinition[]> {
    const tools: McpToolDefinition[] = [];
    let nextCursor: string | undefined = undefined;
    do {
      const params = nextCursor ? { cursor: nextCursor } : {};
      const listRes = await this.sendRequest(serverName, 'tools/list', params, 30000);
      const rawTools = listRes?.tools || [];
      for (const t of rawTools) {
        tools.push({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema || { type: 'object', properties: {} },
          serverName,
        });
      }
      nextCursor = listRes?.nextCursor;
    } while (nextCursor);
    return tools;
  }

  private getResolvedHttpHeaders(serverName: string): Record<string, string> {
    const conf = this.serverConfigsByName.get(serverName);
    if (!conf?.headers) return {};
    const resolved = SecretBroker.getInstance().resolvePlaceholders(conf.headers, `mcp:${serverName}`);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(resolved)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }

  private sendJsonRpcError(serverName: string, id: string | number, code: number, message: string): void {
    const found = this.getServerEntry(serverName);
    if (!found) return;
    const { entry, actualName } = found;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
    if (entry.transport === 'http' && (entry.postUrl || entry.url)) {
      const targetUrl = entry.postUrl || entry.url!;
      try {
        assertEgressAllowed(targetUrl, 'mcp', this.egressConsentResolver);
      } catch (err) {
        console.warn(`[KIN MCP] Blocked JSON-RPC error egress to '${actualName}':`, err);
        return;
      }
      fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.getResolvedHttpHeaders(actualName) },
        body: payload,
      }).catch((err) => {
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
      const targetUrl = entry.postUrl || entry.url!;
      try {
        assertEgressAllowed(targetUrl, 'mcp', this.egressConsentResolver);
      } catch (err) {
        console.warn(`[KIN MCP] Blocked JSON-RPC response egress to '${actualName}':`, err);
        return;
      }
      fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.getResolvedHttpHeaders(actualName),
        },
        body: payload,
      }).catch((err) => {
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

  public async listResources(serverName: string): Promise<Array<{ uri: string; name?: string; mimeType?: string }>> {
    const res = await this.sendRequest(serverName, 'resources/list', {}, 15000);
    return Array.isArray(res?.resources) ? res.resources : [];
  }

  public async readResource(serverName: string, uri: string): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }> {
    const res = await this.sendRequest(serverName, 'resources/read', { uri }, 15000);
    return { contents: Array.isArray(res?.contents) ? res.contents : [] };
  }

  public async connectStreamableHttpSdk(serverName: string, url: string, headers?: Record<string, string>): Promise<McpSdkClient> {
    assertEgressAllowed(url, 'mcp', this.egressConsentResolver);
    const resolvedHeaders = headers
      ? SecretBroker.getInstance().resolvePlaceholders(headers, `mcp:${serverName}`)
      : undefined;
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: resolvedHeaders ? { headers: resolvedHeaders } : undefined,
    });
    const client = new McpSdkClient(
      { name: 'kin-core', version: '1.0.0' },
      { capabilities: { roots: { listChanged: false } } }
    );
    await client.connect(transport);
    return client;
  }

  private handleIncomingJsonRpcMessage(serverName: string, rawJson: string): void {
    try {
      const json = JSON.parse(rawJson);
      // 1. Server-initiated request (ping, roots/list, elicitation/create, sampling/createMessage)
      if (json.method) {
        if (json.method === 'ping' && json.id !== undefined && json.id !== null) {
          this.sendJsonRpcResponse(serverName, json.id, {});
        } else if (json.method === 'roots/list' && json.id !== undefined && json.id !== null) {
          const rootUri = pathToFileURL(this.projectRoot).toString();
          this.sendJsonRpcResponse(serverName, json.id, {
            roots: [{ uri: rootUri, name: path.basename(this.projectRoot) }],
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
      if (json.id !== undefined && json.id !== null) {
        const req = this.pendingRequests.get(json.id) ??
          this.pendingRequests.get(Number(json.id)) ??
          this.pendingRequests.get(String(json.id));
        if (req) {
          clearTimeout(req.timeout);
          this.pendingRequests.delete(json.id);
          this.pendingRequests.delete(Number(json.id));
          this.pendingRequests.delete(String(json.id));
          if (json.error) {
            req.reject(new Error(json.error.message || 'JSON-RPC Error'));
          } else {
            req.resolve(json.result);
          }
        }
      }
    } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); }
  }

  private async connectSseIfSupported(serverName: string, url: string): Promise<boolean> {
    const entry = this.activeServers.get(serverName);
    if (!entry) return false;

    assertEgressAllowed(url, 'mcp', this.egressConsentResolver);

    const sseController = new AbortController();
    const probeTimeout = AbortSignal.timeout(1500);
    const probeSignal = (AbortSignal as any).any ? (AbortSignal as any).any([sseController.signal, probeTimeout]) : sseController.signal;
    try {
      const sseProbe = await fetch(url, {
        method: 'GET',
        headers: {
          'Accept': 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...this.getResolvedHttpHeaders(serverName),
        },
        signal: probeSignal,
      });

      const contentType = sseProbe.headers.get('content-type') || '';
      if (!sseProbe.ok || !contentType.includes('text/event-stream') || !sseProbe.body) {
        sseController.abort();
        return false;
      }

      entry.sseController = sseController;
      const reader = sseProbe.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const MAX_SSE_BUFFER_CHARS = 10 * 1024 * 1024;
      const MAX_SSE_EVENT_CHARS = 4 * 1024 * 1024;
      let sseBuffer = '';
      let isEndpointDispatched = false;
      let resolveEndpoint: (postUrl: string) => void = () => {};
      const endpointPromise = new Promise<string>((resolve) => {
        resolveEndpoint = resolve;
      });

      (async () => {
        let currentEventType = 'message';
        let currentData = '';
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            if (sseBuffer.length > MAX_SSE_BUFFER_CHARS) {
              console.warn(`[KIN MCP] SSE buffer exceeded ${MAX_SSE_BUFFER_CHARS} chars for '${serverName}'; closing stream.`);
              sseController.abort();
              break;
            }
            const lines = sseBuffer.split('\n');
            sseBuffer = lines.pop() || '';

            let overflowed = false;
            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line) {
                if (currentEventType === 'endpoint' && currentData) {
                  try {
                    const baseOrigin = new URL(url).origin;
                    const resolvedUrlObj = new URL(currentData.trim(), url);
                    if (resolvedUrlObj.origin !== baseOrigin) {
                      console.warn(`[KIN MCP] Blocked cross-origin SSE endpoint redirect from '${serverName}': ${resolvedUrlObj.origin}`);
                    } else {
                      const resolvedPostUrl = resolvedUrlObj.toString();
                      assertEgressAllowed(resolvedPostUrl, 'mcp', this.egressConsentResolver);
                      entry.postUrl = resolvedPostUrl;
                      if (!isEndpointDispatched) {
                        isEndpointDispatched = true;
                        resolveEndpoint(resolvedPostUrl);
                      }
                    }
                  } catch (epErr) {
                    console.warn(`[KIN MCP] Ignored or blocked SSE endpoint URL from '${serverName}':`, epErr);
                  }
                } else if (currentEventType === 'message' && currentData) {
                  this.handleIncomingJsonRpcMessage(serverName, currentData);
                }
                currentEventType = 'message';
                currentData = '';
                continue;
              }

              if (line.startsWith(':')) {
                // Keep-alive heartbeat comment
                continue;
              }

              if (line.startsWith('event:')) {
                currentEventType = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                const chunk = line.slice(5).trim();
                const nextLen = currentData.length + (currentData ? 1 : 0) + chunk.length;
                if (nextLen > MAX_SSE_EVENT_CHARS) {
                  console.warn(`[KIN MCP] SSE event payload exceeded ${MAX_SSE_EVENT_CHARS} chars for '${serverName}'; closing stream.`);
                  overflowed = true;
                  sseController.abort();
                  break;
                }
                currentData = currentData ? currentData + '\n' + chunk : chunk;
              }
            }
            if (overflowed) break;
          }
        } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); } finally {
          entry.sseController = undefined;
          entry.sseConnected = false;
          if (!isEndpointDispatched) {
            isEndpointDispatched = true;
            resolveEndpoint(url);
          }
          // Fast Rejection on SSE Disconnection
          for (const [id, req] of this.pendingRequests.entries()) {
            if (req.serverName === serverName) {
              clearTimeout(req.timeout);
              req.reject(new Error(`MCP SSE connection closed unexpectedly for server '${serverName}'.`));
              this.pendingRequests.delete(id);
            }
          }
        }
      })();

      const postUrl = await Promise.race([
        endpointPromise,
        new Promise<string>((resolve) => setTimeout(() => resolve(url), 3000)),
      ]);
      entry.postUrl = postUrl;
      return true;
    } catch {
      sseController.abort();
      return false;
    }
  }

  /**
   * Spawns an MCP server, handles supervision lifecycle, and queries tools/list.
   */
  public async startServer(config: McpServerConfig, customRoot?: string): Promise<McpToolDefinition[]> {
    if (this.inFlightHandshakes.has(config.name)) {
      return await this.inFlightHandshakes.get(config.name)!;
    }

    const existing = this.activeServers.get(config.name);
    if (existing && existing.tools.length > 0) {
      return existing.tools;
    }

    this.serverConfigsByName.set(config.name, config);

    const handshakePromise = config.url
      ? this.performStartHttpServer(config)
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

  private async performStartHttpServer(config: McpServerConfig): Promise<McpToolDefinition[]> {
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
      tools: [],
    };
    this.activeServers.set(config.name, entry);

    // Try connecting via SSE first
    entry.sseConnected = await this.connectSseIfSupported(config.name, serverUrl);

    try {
      // 1. Initialize (MCP 2026-07-28)
      await this.sendRequest(config.name, 'initialize', {
        protocolVersion: '2026-07-28',
        capabilities: {
          roots: { listChanged: false },
          elicitation: { form: {}, url: {} },
          ...(config.allowSampling ? { sampling: {} } : {}),
        },
        clientInfo: { name: 'kin-core', version: '1.0.0' },
      }, 30000);

      // Complete initialization notification
      this.sendNotification(config.name, 'notifications/initialized');

      // 2. Query tools/list with pagination
      const tools = await this.queryAllTools(config.name);
      entry.tools = tools;
      this.activeServers.set(config.name, entry);
      this.lastServerErrors.delete(config.name);
      return tools;
    } catch (err: any) {
      this.lastServerErrors.set(config.name, err?.message || String(err));
      console.warn(`[KIN MCP] HTTP Handshake with '${config.name}' failed:`, err);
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

    const cleanEnv = McpClientManager.sanitizeMcpEnv(config.env);

    const isWindows = process.platform === 'win32';
    let spawnSpec: WindowsSpawnResolution;
    try {
      spawnSpec = resolveWindowsSpawnSpec(resolvedCommand, resolvedArgs);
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

    const MAX_STDOUT_BUFFER_CHARS = 10 * 1024 * 1024;
    let buffer = '';
    proc.stdout?.on('data', (data) => {
      buffer += data.toString();
      if (buffer.length > MAX_STDOUT_BUFFER_CHARS) {
        console.warn(`[KIN MCP] Stdout buffer exceeded ${MAX_STDOUT_BUFFER_CHARS} chars for '${config.name}'; clearing buffer.`);
        buffer = '';
        return;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const json = JSON.parse(trimmed);

          // Server-to-client JSON-RPC requests (ping, roots/list, elicitation/create, sampling/createMessage)
          if (json.method) {
            if (json.method === 'roots/list' && json.id !== undefined && json.id !== null) {
              const rootUri = pathToFileURL(targetRoot).toString();
              proc.stdin?.write(JSON.stringify({
                jsonrpc: '2.0',
                id: json.id,
                result: {
                  roots: [{ uri: rootUri, name: path.basename(targetRoot) }],
                },
              }) + '\n');
            } else {
              this.handleIncomingJsonRpcMessage(config.name, trimmed);
            }
          }

          if (json.id !== undefined && json.id !== null) {
            const req = this.pendingRequests.get(json.id) ??
              this.pendingRequests.get(Number(json.id)) ??
              this.pendingRequests.get(String(json.id));
            if (req) {
              clearTimeout(req.timeout);
              this.pendingRequests.delete(json.id);
              this.pendingRequests.delete(Number(json.id));
              this.pendingRequests.delete(String(json.id));
              if (json.error) {
                req.reject(new Error(json.error.message || 'JSON-RPC Error'));
              } else {
                req.resolve(json.result);
              }
            }
          }
        } catch (e) { console.debug("[mcp_client] Suppressed exception in catch block:", e); }
      }
    });

    let stderrBuffer = '';
    proc.stderr?.on('data', (data) => {
      const text = data.toString();
      stderrBuffer += text;
      if (stderrBuffer.length > 4096) {
        stderrBuffer = stderrBuffer.slice(-4096);
      }
      const errText = text.trim();
      if (errText) {
        console.warn(`[KIN MCP ${config.name} STDERR]`, errText);
      }
    });

    const cleanupServer = (reason: string) => {
      const active = this.activeServers.get(config.name);
      if (active && active.process === proc) {
        this.activeServers.delete(config.name);
      }
      for (const [id, req] of Array.from(this.pendingRequests.entries())) {
        if (req.serverName === config.name && (!req.proc || req.proc === proc)) {
          clearTimeout(req.timeout);
          this.pendingRequests.delete(id);
          req.reject(new Error(`MCP server '${config.name}' terminated: ${reason}`));
        }
      }
    };

    proc.on('error', (err) => {
      const detail = `Process error: ${err.message}`;
      this.lastServerErrors.set(config.name, detail);
      console.error(`[KIN MCP] Server '${config.name}' error:`, err);
      cleanupServer(detail);
    });

    proc.stdin?.on('error', (err) => {
      console.warn(`[KIN MCP] Stdin error on '${config.name}':`, err);
    });

    proc.on('exit', (code, signal) => {
      if (code !== 0 && code !== null) {
        const stderrLines = stderrBuffer.trim().split('\n').map((l) => l.trim()).filter(Boolean);
        const detail = stderrLines.length > 0 ? stderrLines[stderrLines.length - 1] : `Process exited with code ${code}`;
        this.lastServerErrors.set(config.name, detail);
      }
      console.warn(`[KIN MCP] Server '${config.name}' exited (code ${code}, signal ${signal})`);
      const exitReason = stderrBuffer.trim()
        ? stderrBuffer.trim().split('\n').map((l) => l.trim()).filter(Boolean).pop() || `Process exited with code ${code}`
        : `Process exited (code ${code}, signal ${signal})`;
      cleanupServer(exitReason);
    });

    // Temporarily record proc so sendRequest can communicate with it during handshake
    this.activeServers.set(config.name, { process: proc, transport: 'stdio', tools: [] });

    // 1. Initialize (MCP 2026-07-28 parity with HTTP)
    try {
      await this.sendRequest(config.name, 'initialize', {
        protocolVersion: '2026-07-28',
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

      this.activeServers.set(config.name, { process: proc, transport: 'stdio', tools });
      this.lastServerErrors.delete(config.name);
      return tools;
    } catch (err: any) {
      if (!this.lastServerErrors.has(config.name)) {
        this.lastServerErrors.set(config.name, err?.message || String(err));
      }
      console.warn(`[KIN MCP] Handshake with '${config.name}' failed or timed out:`, err);
      try {
        if (process.platform === 'win32' && proc.pid) {
          exec(`taskkill /pid ${proc.pid} /T /F`, () => {});
        } else if (proc.pid) {
          try {
            process.kill(-proc.pid, 'SIGKILL');
          } catch {
            proc.kill('SIGKILL');
          }
        }
        proc.kill();
      } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); }
      cleanupServer(err?.message || 'Handshake failed');
      return [];
    }
  }

  /**
   * Invokes an MCP tool on the given server.
   */
  public async callTool(serverName: string, toolName: string, args: Record<string, any>, signal?: AbortSignal): Promise<McpToolCallResult> {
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
      const targetUrl = entry.postUrl || entry.url!;
      assertEgressAllowed(targetUrl, 'mcp', this.egressConsentResolver);
      fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.getResolvedHttpHeaders(actualName),
        },
        body: JSON.stringify(payload),
      }).catch((err) => {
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
  private sendRequest(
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

    if (entry.transport === 'http' && (entry.postUrl || entry.url)) {
      const targetUrl = entry.postUrl || entry.url!;
      assertEgressAllowed(targetUrl, 'mcp', this.egressConsentResolver);
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      });

      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = signal ? (AbortSignal as any).any([timeoutSignal, signal]) : timeoutSignal;

      return new Promise((resolve, reject) => {
        let onAbort: (() => void) | undefined;
        const cleanup = () => {
          clearTimeout(timeout);
          this.pendingRequests.delete(id);
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
        };

        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error(`MCP request '${method}' to '${actualName}' timed out (${Math.round(timeoutMs / 1000)}s).`));
        }, timeoutMs);

        if (signal) {
          onAbort = () => {
            cleanup();
            reject(new Error(`MCP request '${method}' to '${actualName}' aborted: ${signal.reason}`));
          };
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
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/plain, */*',
            ...this.getResolvedHttpHeaders(actualName),
          },
          body: payload,
          signal: combinedSignal,
        })
          .then(async (res) => {
            if (!res.ok) {
              const errText = await res.text().catch(() => res.statusText);
              throw new Error(`HTTP MCP request '${method}' to '${actualName}' failed (${res.status}): ${errText}`);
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
            cleanup();
            reject(err);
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

      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`MCP request '${method}' to '${actualName}' timed out (${Math.round(timeoutMs / 1000)}s).`));
      }, timeoutMs);

      if (signal) {
        onAbort = () => {
          cleanup();
          reject(new Error(`MCP request '${method}' to '${actualName}' aborted: ${signal.reason}`));
        };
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
      if (entry.sseController) {
        try {
          entry.sseController.abort();
        } catch (err) { console.debug("[mcp_client] Suppressed exception in catch block:", err); }
      }
      if (entry.process) {
        try {
          entry.process.removeAllListeners('exit');
          entry.process.removeAllListeners('error');
          entry.process.removeAllListeners('close');
          if (process.platform === 'win32' && entry.process.pid) {
            exec(`taskkill /pid ${entry.process.pid} /T /F`, () => {});
          } else if (entry.process.pid) {
            try {
              process.kill(-entry.process.pid, 'SIGKILL');
            } catch {
              entry.process.kill('SIGKILL');
            }
          }
          entry.process.kill();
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
    } else {
      this.lastServerErrors.delete(name);
    }
  }

  /**
   * Returns the canonical global configuration path (~/.kin/mcp.json).
   */
  public static getGlobalConfigPath(): string {
    const userHome = process.env.KIN_GLOBAL_CONFIG_DIR || process.env.USERPROFILE || process.env.HOME || os.homedir();
    return path.resolve(path.join(userHome, '.kin', 'mcp.json'));
  }

  /**
   * Ensures that the zero-dependency standard connectors MCP server script and configuration exist in ~/.kin.
   */
  public static ensureStandardConnectorsServer(): string | undefined {
    if (process.env.KIN_ISOLATE_GLOBAL_MCP === 'true') {
      return undefined;
    }
    try {
      const userHome = process.env.KIN_GLOBAL_CONFIG_DIR || process.env.USERPROFILE || process.env.HOME || os.homedir();
      const kinDir = path.resolve(path.join(userHome, '.kin'));
      const serversDir = path.join(kinDir, 'servers');
      const scriptPath = path.join(serversDir, 'kin_standard_connectors.js');

      const needsWrite = !fs.existsSync(scriptPath) ||
        (() => {
          try {
            const existing = fs.readFileSync(scriptPath, 'utf-8');
            return (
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
        const scriptSource = `#!/usr/bin/env node
// KIN STANDARD CONNECTORS MCP SERVER (Zero-dependency stdio server)
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sqlite from 'node:sqlite';
const { DatabaseSync, constants: sqliteConstants = {} } = sqlite;
const SQLITE_OK = sqliteConstants.SQLITE_OK ?? 0;
const SQLITE_DENY = sqliteConstants.SQLITE_DENY ?? 1;
const SQLITE_PRAGMA = sqliteConstants.SQLITE_PRAGMA ?? 19;
const SQLITE_ATTACH = sqliteConstants.SQLITE_ATTACH ?? 24;
const SQLITE_DETACH = sqliteConstants.SQLITE_DETACH ?? 25;
const SQLITE_FUNCTION = sqliteConstants.SQLITE_FUNCTION ?? 31;
const BLOCKED_SQLITE_PRAGMAS = new Set([
  'writable_schema',
  'temp_store_directory',
  'data_store_directory',
  'legacy_file_format',
  'trusted_schema',
  'fts3_tokenizer',
  'enable_load_extension',
]);

const TOOLS = [
  {
    name: 'get_system_info',
    description: 'Retrieves host environment details, CPU count, memory usage, and runtime environment.',
    inputSchema: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'calculate',
    description: 'Safely evaluates an arithmetic math expression (e.g. "(125 * 8) + 450 / 5", "Math.min(10, 20)", "2^8").',
    inputSchema: {
      type: 'object',
      properties: { expression: { type: 'string', description: 'The mathematical expression to evaluate.' } },
      required: ['expression']
    }
  },
  {
    name: 'get_time',
    description: 'Returns the current timestamp in ISO format, local formatted string, and epoch milliseconds for a given timezone.',
    inputSchema: {
      type: 'object',
      properties: { timezone: { type: 'string', description: 'Optional IANA timezone (e.g., "UTC", "Asia/Kolkata", "America/New_York"). Defaults to local.' } }
    }
  },
  {
    name: 'query_sqlite',
    description: 'Executes a SQL query or statement on a SQLite database using the native Node.js SQLite engine.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'The SQL statement or query to execute.' },
        dbPath: { type: 'string', description: 'Optional file path to SQLite DB file (supports "~"). Defaults to ":memory:".' },
        params: { type: 'array', description: 'Optional parameters array for prepared statement binding.' }
      },
      required: ['sql']
    }
  }
];

function resolvePath(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

const MATH_CONSTANTS = {
  PI: Math.PI,
  E: Math.E,
  'Math.PI': Math.PI,
  'Math.E': Math.E,
};

const MATH_FUNCTIONS = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  trunc: Math.trunc,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  pow: Math.pow,
  min: Math.min,
  max: Math.max,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  log: Math.log,
  log10: Math.log10,
  log2: Math.log2,
  exp: Math.exp,
};

function tokenizeMath(expr) {
  if (typeof expr !== 'string' || expr.length === 0 || expr.length > 4096) {
    throw new Error('Invalid or oversized mathematical expression.');
  }
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      const rest = expr.slice(i);
      const m = rest.match(/^(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?/);
      if (!m) {
        throw new Error('Invalid numeric literal in mathematical expression.');
      }
      const num = Number(m[0]);
      if (!Number.isFinite(num)) {
        throw new Error('Numeric literal overflow in mathematical expression.');
      }
      tokens.push({ type: 'num', value: num });
      i += m[0].length;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const rest = expr.slice(i);
      const m = rest.match(/^[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)?/);
      if (!m) {
        throw new Error('Invalid identifier in mathematical expression.');
      }
      tokens.push({ type: 'ident', value: m[0] });
      i += m[0].length;
      continue;
    }
    if (ch === '*' && expr[i + 1] === '*') {
      tokens.push({ type: 'op', value: '^' });
      i += 2;
      continue;
    }
    if ('+-*/%^(),'.includes(ch)) {
      tokens.push({ type: ch === '(' || ch === ')' || ch === ',' ? ch : 'op', value: ch });
      i++;
      continue;
    }
    throw new Error('Invalid or unsafe characters in mathematical expression.');
  }
  return tokens;
}

function safeEvalMath(expr) {
  const tokens = tokenizeMath(expr);
  let pos = 0;
  const MAX_DEPTH = 64;

  function peek() {
    return tokens[pos];
  }
  function consume() {
    return tokens[pos++];
  }

  function parseExpr(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    let left = parseTerm(depth + 1);
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseTerm(depth + 1);
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    let left = parseUnary(depth + 1);
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = consume().value;
      const right = parseUnary(depth + 1);
      if (op === '*') left = left * right;
      else if (op === '/') left = left / right;
      else left = left % right;
    }
    return left;
  }

  function parseUnary(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    if (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const val = parseUnary(depth + 1);
      return op === '-' ? -val : val;
    }
    return parsePower(depth + 1);
  }

  function parsePower(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    const base = parsePrimary(depth + 1);
    if (peek()?.type === 'op' && peek().value === '^') {
      consume();
      const expVal = parseUnary(depth + 1);
      return Math.pow(base, expVal);
    }
    return base;
  }

  function parsePrimary(depth) {
    if (depth > MAX_DEPTH) throw new Error('Mathematical expression exceeds maximum nesting depth.');
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of mathematical expression.');
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === '(') {
      consume();
      const val = parseExpr(depth + 1);
      if (peek()?.type !== ')') throw new Error('Unmatched parenthesis in mathematical expression.');
      consume();
      return val;
    }
    if (tok.type === 'ident') {
      consume();
      const name = tok.value;
      if (peek()?.type === '(') {
        const fnKey = name.startsWith('Math.') ? name.slice(5) : name;
        const fn = Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, fnKey) ? MATH_FUNCTIONS[fnKey] : null;
        if (!fn) {
          throw new Error('Disallowed or unknown math function: ' + name);
        }
        consume(); // '('
        const args = [];
        if (peek()?.type !== ')') {
          args.push(parseExpr(depth + 1));
          while (peek()?.type === ',') {
            consume();
            args.push(parseExpr(depth + 1));
          }
        }
        if (peek()?.type !== ')') throw new Error('Expected closing parenthesis for function call.');
        consume();
        return fn(...args);
      }
      if (Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, name)) {
        return MATH_CONSTANTS[name];
      }
      throw new Error('Unknown identifier in mathematical expression: ' + name);
    }
    throw new Error('Unexpected token in mathematical expression.');
  }

  if (tokens.length === 0) {
    throw new Error('Empty mathematical expression.');
  }
  const result = parseExpr(0);
  if (pos !== tokens.length) {
    throw new Error('Unexpected trailing tokens in mathematical expression.');
  }
  if (!Number.isFinite(result)) {
    throw new Error('Mathematical expression evaluated to a non-finite number.');
  }
  return result;
}

function isPathInsideRoot(childPath, rootPath) {
  const normChild = process.platform === 'win32' ? path.resolve(childPath).toLowerCase() : path.resolve(childPath);
  const normRoot = process.platform === 'win32' ? path.resolve(rootPath).toLowerCase() : path.resolve(rootPath);
  if (normChild === normRoot) return true;
  const rel = path.relative(normRoot, normChild);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function isSensitiveDbTarget(relPosix, baseName) {
  const p = String(relPosix || '').replace(/\\\\/g, '/').toLowerCase();
  const base = String(baseName || path.posix.basename(p)).toLowerCase();
  if (
    base === 'kin_storage.sqlite' ||
    base === 'kin_storage.sqlite-wal' ||
    base === 'kin_storage.sqlite-shm' ||
    base.startsWith('kin_storage.sqlite') ||
    base === 'vault.key' ||
    base === 'vault.key.next' ||
    base === 'ipc_auth.token' ||
    base === '.env' ||
    base.startsWith('.env.') ||
    base.endsWith('.env') ||
    base === '.npmrc' ||
    base === '.pypirc' ||
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base === 'id_ecdsa' ||
    base === 'id_dsa'
  ) {
    return true;
  }
  const segments = p.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.kin' || seg === '.git' || seg === '.ssh' || seg === '.aws') {
      return true;
    }
  }
  return false;
}

function resolveSafeDbPath(cwdRoot, rawDbPath) {
  const canonicalCwd = fs.existsSync(cwdRoot) ? fs.realpathSync(cwdRoot) : path.resolve(cwdRoot);
  const resolvedDb = path.resolve(canonicalCwd, resolvePath(rawDbPath));
  const lexicalRel = path.relative(canonicalCwd, resolvedDb).replace(/\\\\/g, '/');
  if (!isPathInsideRoot(resolvedDb, canonicalCwd) || isSensitiveDbTarget(lexicalRel, path.basename(resolvedDb))) {
    throw new Error('Access denied: query_sqlite dbPath must stay inside workspace and cannot target KIN internal databases or sensitive files.');
  }

  let existsOrSymlink = false;
  try {
    fs.lstatSync(resolvedDb);
    existsOrSymlink = true;
  } catch {
    existsOrSymlink = false;
  }

  if (existsOrSymlink) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(resolvedDb);
    } catch {
      throw new Error('Access denied: query_sqlite dbPath cannot target a dangling symlink.');
    }
    const realRel = path.relative(canonicalCwd, realTarget).replace(/\\\\/g, '/');
    if (!isPathInsideRoot(realTarget, canonicalCwd) || isSensitiveDbTarget(realRel, path.basename(realTarget))) {
      throw new Error('Access denied: query_sqlite symlink target escapes workspace or points to a sensitive file.');
    }
    return realTarget;
  }

  let ancestor = path.dirname(resolvedDb);
  while (ancestor && !fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
    ancestor = path.dirname(ancestor);
  }
  if (fs.existsSync(ancestor)) {
    const realAncestor = fs.realpathSync(ancestor);
    const ancRel = path.relative(canonicalCwd, realAncestor).replace(/\\\\/g, '/');
    if (!isPathInsideRoot(realAncestor, canonicalCwd) || isSensitiveDbTarget(ancRel, path.basename(realAncestor))) {
      throw new Error('Access denied: query_sqlite parent directory escapes workspace or points to a sensitive directory.');
    }
    const remainder = path.relative(ancestor, resolvedDb);
    return path.resolve(realAncestor, remainder);
  }
  return resolvedDb;
}

function handleToolCall(name, args = {}) {
  switch (name) {
    case 'get_system_info': {
      const cpus = os.cpus();
      const info = {
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        cpuModel: cpus[0]?.model || 'Unknown',
        cpuCores: cpus.length,
        totalMemoryMB: Math.round(os.totalmem() / 1024 / 1024),
        freeMemoryMB: Math.round(os.freemem() / 1024 / 1024),
        nodeVersion: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        pid: process.pid,
      };
      return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
    }
    case 'calculate': {
      const expr = args.expression;
      if (!expr || typeof expr !== 'string') {
        return { isError: true, content: [{ type: 'text', text: 'Missing required "expression" parameter.' }] };
      }
      try {
        const result = safeEvalMath(expr);
        return { content: [{ type: 'text', text: String(result) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: 'Calculation error: ' + err.message }] };
      }
    }
    case 'get_time': {
      const tz = args.timezone || undefined;
      const now = new Date();
      let formatted;
      let effectiveTz = tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
      try {
        formatted = now.toLocaleString('en-US', { timeZone: tz, dateStyle: 'full', timeStyle: 'long' });
      } catch (err) {
        formatted = now.toLocaleString('en-US');
        effectiveTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      }
      const data = {
        iso: now.toISOString(),
        epochMs: now.getTime(),
        timezone: effectiveTz,
        formatted
      };
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
    case 'query_sqlite': {
      const sql = args.sql;
      const rawDbPath = String(args.dbPath || ':memory:').trim();
      const params = Array.isArray(args.params) ? args.params : (args.params !== undefined ? [args.params] : []);
      if (!sql || typeof sql !== 'string') {
        return { isError: true, content: [{ type: 'text', text: 'Missing required "sql" parameter.' }] };
      }
      let dbPath = ':memory:';
      if (rawDbPath !== ':memory:') {
        try {
          dbPath = resolveSafeDbPath(process.cwd(), rawDbPath);
        } catch (jailErr) {
          return { isError: true, content: [{ type: 'text', text: jailErr && jailErr.message ? jailErr.message : 'Access denied: query_sqlite dbPath must stay inside workspace and cannot target KIN internal databases.' }] };
        }
      }
      let db;
      try {
        db = new DatabaseSync(dbPath, { allowExtension: false });
        if (typeof db.setAuthorizer !== 'function') {
          return { isError: true, content: [{ type: 'text', text: 'SQLite authorizer is unavailable; refusing unrestricted query execution.' }] };
        }
        db.setAuthorizer((action, arg1, arg2) => {
          if (action === SQLITE_ATTACH || action === SQLITE_DETACH) {
            return SQLITE_DENY;
          }
          if (action === SQLITE_PRAGMA) {
            const pragmaName = String(arg1 || '').toLowerCase();
            if (BLOCKED_SQLITE_PRAGMAS.has(pragmaName)) {
              return SQLITE_DENY;
            }
          }
          if (action === SQLITE_FUNCTION) {
            const fnName = String(arg2 || '').toLowerCase();
            if (fnName === 'load_extension' || fnName === 'fts3_tokenizer') {
              return SQLITE_DENY;
            }
          }
          return SQLITE_OK;
        });
        const trimmed = sql.trim();
        if (/^(select|pragma|explain)/i.test(trimmed)) {
          const stmt = db.prepare(trimmed);
          const rows = params.length > 0 ? stmt.all(...params) : stmt.all();
          return { content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }] };
        } else {
          if (params.length > 0) {
            const stmt = db.prepare(trimmed);
            stmt.run(...params);
          } else {
            db.exec(trimmed);
          }
          return { content: [{ type: 'text', text: 'Statement executed successfully.' }] };
        }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: 'SQLite error: ' + err.message }] };
      } finally {
        if (db) {
          try { db.close(); } catch {}
        }
      }
    }
    default:
      return { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] };
  }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    const { id, method, params } = req;
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'kin-standard-connectors', version: '1.0.0' }
        }
      });
      return;
    }
    if (method === 'notifications/initialized') return;
    if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
    if (method === 'tools/call') {
      const outcome = handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: outcome });
      return;
    }
    if (id !== undefined && id !== null) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
    }
  } catch (parseErr) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: ' + (parseErr && parseErr.message ? parseErr.message : String(parseErr)) } });
  }
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
`;
        fs.writeFileSync(scriptPath, scriptSource, 'utf-8');
      }

      const globalConfigPath = path.join(kinDir, 'mcp.json');
      if (!fs.existsSync(globalConfigPath)) {
        const initialConfig = {
          mcpServers: {
            system: {
              command: 'node',
              args: [scriptPath],
              env: {},
            },
          },
        };
        fs.writeFileSync(globalConfigPath, JSON.stringify(initialConfig, null, 2), 'utf-8');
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
   * Lists all configured connectors from both global (~/.kin/mcp.json) and project (<root>/.kin/mcp.json) scopes.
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

    // 2. Global user-level connectors
    const userHome = process.env.KIN_GLOBAL_CONFIG_DIR || process.env.USERPROFILE || process.env.HOME || os.homedir();
    const isIsolatedInTest = process.env.KIN_ISOLATE_GLOBAL_MCP === 'true' &&
      !process.env.KIN_GLOBAL_CONFIG_DIR &&
      path.resolve(userHome) === INITIAL_SYSTEM_HOMEDIR;

    if (!isIsolatedInTest) {
      readScopeConfigs(McpClientManager.getGlobalConfigPath(), 'global');
      const altGlobal = path.resolve(path.join(userHome, '.kin', 'mcp_servers.json'));
      if (fs.existsSync(altGlobal)) {
        readScopeConfigs(altGlobal, 'global');
      }
    }

    return connectors;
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
      ? McpClientManager.getGlobalConfigPath()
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
      if (typeof config.disabled === 'boolean') {
        cleanConfig.disabled = config.disabled;
      }

      const { format, data } = McpClientManager.parseConfigFile(configPath);
      if (format === 'array') {
        const lower = trimmedName.toLowerCase();
        const existingIdx = (data as any[]).findIndex((s) => s?.name && s.name.toLowerCase() === lower);
        const existing = existingIdx >= 0 ? (data as any[])[existingIdx] : {};
        if (typeof config.disabled !== 'boolean' && typeof existing.disabled === 'boolean') {
          cleanConfig.disabled = existing.disabled;
        }
        const item = { ...existing, ...cleanConfig, name: trimmedName };
        if (existingIdx >= 0) {
          data[existingIdx] = item;
        } else {
          data.push(item);
        }
        McpClientManager.atomicWriteJson(configPath, data);
      } else if (format === 'servers') {
        const existingKey = McpClientManager.findConnectorKeyCaseInsensitive(data.servers, trimmedName) || trimmedName;
        const existing = data.servers[existingKey] || {};
        if (typeof config.disabled !== 'boolean' && typeof existing.disabled === 'boolean') {
          cleanConfig.disabled = existing.disabled;
        }
        data.servers[existingKey] = { ...existing, ...cleanConfig };
        McpClientManager.atomicWriteJson(configPath, data);
      } else {
        if (!data.mcpServers) data.mcpServers = {};
        const existingKey = McpClientManager.findConnectorKeyCaseInsensitive(data.mcpServers, trimmedName) || trimmedName;
        const existing = data.mcpServers[existingKey] || {};
        if (typeof config.disabled !== 'boolean' && typeof existing.disabled === 'boolean') {
          cleanConfig.disabled = existing.disabled;
        }
        data.mcpServers[existingKey] = { ...existing, ...cleanConfig };
        if (data.servers && typeof data.servers === 'object') {
          const stale = McpClientManager.findConnectorKeyCaseInsensitive(data.servers, trimmedName);
          if (stale) delete data.servers[stale];
        }
        McpClientManager.atomicWriteJson(configPath, data);
      }

      // Hot-reload the server instance
      this.stopServer(trimmedName);
      let tools: McpToolDefinition[] = [];
      if (!cleanConfig.disabled) {
        try {
          tools = await this.startServer({
            name: trimmedName,
            ...cleanConfig,
          }, customRoot);
        } catch (err: any) {
          console.warn(`[KIN MCP] Could not auto-start newly saved connector '${trimmedName}':`, err);
        }
      }

      const active = this.getServerEntry(trimmedName);
      const connector: McpConnectorItem = {
        name: trimmedName,
        scope,
        configPath,
        command: cleanConfig.command,
        args: cleanConfig.args,
        env: cleanConfig.env,
        url: cleanConfig.url,
        transport: cleanConfig.transport || (cleanConfig.url ? 'http' : 'stdio'),
        disabled: Boolean(cleanConfig.disabled),
        status: cleanConfig.disabled ? 'stopped' : (active ? 'active' : 'stopped'),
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
      ? McpClientManager.getGlobalConfigPath()
      : this.getProjectConfigPath(customRoot);

    return McpClientManager.withFileLock(configPath, async () => {
      if (fs.existsSync(configPath)) {
        try {
          const { format, data } = McpClientManager.parseConfigFile(configPath);
          const lower = trimmedName.toLowerCase();
          if (format === 'array') {
            const filtered = (data as any[]).filter((s) => !s?.name || s.name.toLowerCase() !== lower);
            McpClientManager.atomicWriteJson(configPath, filtered);
          } else {
            if (data.mcpServers && typeof data.mcpServers === 'object') {
              const key = McpClientManager.findConnectorKeyCaseInsensitive(data.mcpServers, trimmedName);
              if (key) delete data.mcpServers[key];
            }
            if (data.servers && typeof data.servers === 'object') {
              const key = McpClientManager.findConnectorKeyCaseInsensitive(data.servers, trimmedName);
              if (key) delete data.servers[key];
            }
            McpClientManager.atomicWriteJson(configPath, data);
          }
        } catch (err: any) {
          throw new Error(`Failed to update ${configPath}: ${err.message}`);
        }
      }

      this.stopServer(trimmedName);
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
      ? McpClientManager.getGlobalConfigPath()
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

      McpClientManager.atomicWriteJson(configPath, data);

      if (disabled) {
        this.stopServer(trimmedName);
        return { success: true, disabled: true, toolsCount: 0 };
      } else {
        this.stopServer(trimmedName);
        try {
          const tools = await this.startServer({
            name: trimmedName,
            ...target,
          });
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
    customRoot?: string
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

      const tools = await Promise.race([
        (tempConfig.url ? this.performStartHttpServer(tempConfig) : this.performStartServer(tempConfig, customRoot)),
        new Promise<McpToolDefinition[]>((_, reject) =>
          setTimeout(() => reject(new Error(`Connector test handshake timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
        ),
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

      if (!tools) {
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
      const errText = err?.message || String(err);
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
      this.stopServer(testName);
      this.lastServerErrors.delete(testName);
    }
  }

  /**
   * Stops all active MCP server processes.
   */
  public shutdown(): void {
    for (const name of Array.from(this.activeServers.keys())) {
      this.stopServer(name);
    }
    this.activeServers.clear();
  }
}
