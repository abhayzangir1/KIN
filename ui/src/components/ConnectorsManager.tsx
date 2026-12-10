import React, { useState, useEffect } from 'react';
import {
  useKinStore,
  isDesktopApp,
  McpConnectorItem,
  McpTestResult,
} from '../store/kinStore.js';
import {
  Server,
  Plus,
  Trash2,
  Edit2,
  RefreshCw,
  Terminal,
  Globe,
  Database,
  Folder,
  Copy,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Check,
  CheckCircle2,
  AlertCircle,
  Zap,
  Code,
  Sparkles,
  X,
  MessageSquare,
  FileText,
  Mail,
  Sliders,
  Shield,
  Loader2,
} from 'lucide-react';

interface PresetItem {
  id: string;
  name: string;
  scope: 'global' | 'project';
  title: string;
  desc: string;
  category: 'api' | 'data' | 'system' | 'custom';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  icon: React.ReactNode;
}

const CONNECTOR_PRESETS: PresetItem[] = [
  {
    id: 'kin-standard',
    name: 'system',
    scope: 'global',
    title: 'Standard MCP (Zero-Dep)',
    desc: 'Zero-dependency native MCP server with system diagnostics, safe math evaluator, timezone clocks, and SQLite querying',
    category: 'system',
    command: 'node',
    args: ['${mcpConfigDir}/servers/kin_standard_connectors.js'],
    env: {},
    icon: <Sparkles className="w-4 h-4 text-emerald-400" />,
  },
  {
    id: 'github',
    name: 'github',
    scope: 'global',
    title: 'GitHub',
    desc: 'Manage repositories, pull requests, issues, commits, and code search',
    category: 'api',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
    icon: <Code className="w-4 h-4 text-purple-400" />,
  },
  {
    id: 'slack',
    name: 'slack',
    scope: 'global',
    title: 'Slack',
    desc: 'Configure the connector with a Slack bot token and team ID. OAuth sign-in saves a user credential.',
    category: 'api',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-slack'],
    env: { SLACK_BOT_TOKEN: '', SLACK_TEAM_ID: '' },
    icon: <MessageSquare className="w-4 h-4 text-emerald-400" />,
  },
  {
    id: 'discord',
    name: 'discord',
    scope: 'global',
    title: 'Discord',
    desc: 'Discord channels, guild messaging, bot webhooks, and thread discussions',
    category: 'api',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-discord'],
    env: { DISCORD_BOT_TOKEN: '', DISCORD_CHANNEL_ID: '' },
    icon: <MessageSquare className="w-4 h-4 text-indigo-400" />,
  },
  {
    id: 'telegram',
    name: 'telegram',
    scope: 'global',
    title: 'Telegram',
    desc: 'Telegram Bot API, channel broadcasts, direct messages, and chat alerts',
    category: 'api',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-telegram'],
    env: { TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' },
    icon: <MessageSquare className="w-4 h-4 text-sky-400" />,
  },
  {
    id: 'notion',
    name: 'notion',
    scope: 'global',
    title: 'Notion',
    desc: 'Query pages, databases, document blocks, and collaborative workspaces',
    category: 'api',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-notion'],
    env: { NOTION_API_KEY: '' },
    icon: <FileText className="w-4 h-4 text-blue-400" />,
  },
  {
    id: 'filesystem',
    name: 'filesystem',
    scope: 'project',
    title: 'Local Filesystem',
    desc: 'Scoped workspace file access, directory listings, and file modification',
    category: 'system',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    env: {},
    icon: <Folder className="w-4 h-4 text-amber-400" />,
  },
  {
    id: 'sqlite',
    name: 'sqlite',
    scope: 'project',
    title: 'SQLite Database',
    desc: 'Execute SQL queries, introspect schema, and query application databases',
    category: 'data',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sqlite', '--db-path', './data.db'],
    env: {},
    icon: <Database className="w-4 h-4 text-cyan-400" />,
  },
  {
    id: 'postgres',
    name: 'postgres',
    scope: 'project',
    title: 'PostgreSQL',
    desc: 'Query relational tables, views, and schemas on PostgreSQL servers',
    category: 'data',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://user:password@localhost:5432/dbname'],
    env: {},
    icon: <Database className="w-4 h-4 text-blue-400" />,
  },
  {
    id: 'gmail',
    name: 'google-workspace',
    scope: 'global',
    title: 'Google Workspace',
    desc: 'Gmail, Google Calendar, and Drive document search and drafting',
    category: 'api',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-google-workspace'],
    env: {},
    icon: <Mail className="w-4 h-4 text-red-400" />,
  },
  {
    id: 'custom-stdio',
    name: 'custom-tool',
    scope: 'project',
    title: 'Custom stdio Process',
    desc: 'Spawn any custom CLI tool, Python script, Node.js binary, or Docker container',
    category: 'custom',
    command: 'node',
    args: ['scripts/mcp-server.js'],
    env: {},
    icon: <Terminal className="w-4 h-4 text-emerald-400" />,
  },
  {
    id: 'custom-sse',
    name: 'custom-remote',
    scope: 'project',
    title: 'Custom Remote (HTTP-SSE)',
    desc: 'Connect to remote cloud or local MCP server listening via HTTP Server-Sent Events',
    category: 'custom',
    url: 'http://127.0.0.1:8000/sse',
    icon: <Globe className="w-4 h-4 text-cyan-400" />,
  },
];

interface ConnectorsManagerProps {
  initialScopeFilter?: 'all' | 'global' | 'project';
  embeddedInModal?: boolean;
}

export function formatArgsForInput(args: string[]): string {
  if (!args || args.length === 0) return '';
  return args.map((arg) => {
    if (/^$|[\s"']/.test(arg)) {
      const escaped = arg
        .replace(/(\\*)"/g, '$1$1\\"')
        .replace(/(\\+)$/, '$1$1');
      return `"${escaped}"`;
    }
    return arg;
  }).join(' ');
}

export function parseArgsFromInput(input: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  let quoteChar = '';
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === '\\') {
      let bsCount = 0;
      while (i + bsCount < input.length && input[i + bsCount] === '\\') {
        bsCount++;
      }
      const nextChar = input[i + bsCount];
      const isBeforeTargetQuote =
        (inQuotes && nextChar === quoteChar) ||
        (!inQuotes && (nextChar === '"' || nextChar === "'"));

      if (isBeforeTargetQuote) {
        current += '\\'.repeat(Math.floor(bsCount / 2));
        if (bsCount % 2 === 1) {
          current += nextChar;
          i += bsCount;
        } else {
          i += bsCount - 1;
        }
      } else {
        current += '\\'.repeat(bsCount);
        i += bsCount - 1;
      }
      hasToken = true;
      continue;
    }
    if (inQuotes) {
      if (char === quoteChar) {
        inQuotes = false;
      } else {
        current += char;
        hasToken = true;
      }
    } else {
      if (char === '"' || char === "'") {
        inQuotes = true;
        quoteChar = char;
        hasToken = true;
      } else if (/\s/.test(char)) {
        if (hasToken) {
          result.push(current);
          current = '';
          hasToken = false;
        }
      } else {
        current += char;
        hasToken = true;
      }
    }
  }
  if (hasToken) {
    result.push(current);
  }
  return result;
}

export const ConnectorsManager: React.FC<ConnectorsManagerProps> = ({
  initialScopeFilter = 'all',
  embeddedInModal = false,
}) => {
  const {
    mcpConnectors,
    globalMcpConfigPath,
    projectMcpConfigPath,
    isLoadingConnectors,
    isConnected,
    fetchMcpConnectors,
    saveMcpConnector,
    toggleMcpConnector,
    deleteMcpConnector,
    testMcpConnector,
    reloadMcpServers,
    addToast,
  } = useKinStore();

  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'project'>(initialScopeFilter);
  const [presetCategory, setPresetCategory] = useState<'all' | 'api' | 'data' | 'system' | 'custom'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedToolId, setExpandedToolId] = useState<string | null>(null);
  const [testingConnectorId, setTestingConnectorId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpTestResult>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{ scope: 'global' | 'project'; name: string } | null>(null);
  const [generalFeedback, setGeneralFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Discovered Host Credentials State
  const [discoveredCreds, setDiscoveredCreds] = useState<{ id: string; identifier: string; alreadyImported?: boolean }[]>([]);
  const [isScanningCreds, setIsScanningCreds] = useState(false);
  const [isImportingCred, setIsImportingCred] = useState(false);

  // Claude Desktop / Claude Code JSON Import/Export State
  const [isJsonModalOpen, setIsJsonModalOpen] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [jsonScope, setJsonScope] = useState<'global' | 'project'>('project');
  const [jsonError, setJsonError] = useState<string | null>(null);

  // Add / Edit Modal Drawer State
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editingConnector, setEditingConnector] = useState<McpConnectorItem | null>(null);

  // Official MCP Registry Search & ui:// MCP Apps Sandboxed Preview
  const [registryQuery, setRegistryQuery] = useState('');
  const [registryResults, setRegistryResults] = useState<any[]>([]);
  const [isSearchingRegistry, setIsSearchingRegistry] = useState(false);
  const [mcpAppPreview, setMcpAppPreview] = useState<{ server: string; uri: string; html: string } | null>(null);
  const [pendingElicitations, setPendingElicitations] = useState<any[]>([]);
  const [deviceFlowPrompt, setDeviceFlowPrompt] = useState<{ user_code: string; verification_uri: string; sessionId: string } | null>(null);
  const [deviceFlowBusy, setDeviceFlowBusy] = useState(false);
  const [browserAuthorization, setBrowserAuthorization] = useState<{ provider: 'github' | 'google' | 'slack'; url: string } | null>(null);
  const [mcpAuthorization, setMcpAuthorization] = useState<{
    cardId: string; clientId: string; requestedScope: string; busy?: boolean; url?: string; error?: string;
  } | null>(null);

  useEffect(() => {
    if (!isConnected) return;
    const fetchElicitations = () => {
      fetch('/api/mcp/elicitations')
        .then((r) => {
          if (!r.ok) {
            console.warn(`[KIN UI] Failed to poll MCP elicitations (HTTP ${r.status})`);
            return null;
          }
          return r.json();
        })
        .then((d) => {
          if (Array.isArray(d?.elicitations)) setPendingElicitations(d.elicitations);
        })
        .catch((err) => {
          console.warn('[KIN UI] MCP elicitations poll error:', err);
        });
    };
    fetchElicitations();
    const timer = setInterval(fetchElicitations, 5000);
    return () => clearInterval(timer);
  }, [isConnected]);

  const handleRespondElicitation = async (id: string, action: 'accept' | 'decline' | 'cancel') => {
    try {
      const res = await fetch(`/api/mcp/elicitation/${encodeURIComponent(id)}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!res.ok) {
        addToast(`Failed to respond to MCP elicitation (HTTP ${res.status})`, 'error');
        return;
      }
      setPendingElicitations((prev) => prev.filter((e) => e.id !== id));
    } catch {
      addToast('Failed to respond to MCP elicitation', 'error');
    }
  };

  const handleStartGitHubDeviceFlow = async () => {
    setDeviceFlowBusy(true);
    try {
      const res = await fetch('/api/oauth/github/device', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (res.ok && data?.user_code && data?.verification_uri && data?.sessionId) {
        setDeviceFlowPrompt({
          user_code: data.user_code,
          verification_uri: data.verification_uri,
          sessionId: data.sessionId,
        });
      } else {
        addToast(data?.error || 'GitHub Device Flow unavailable (missing KIN_GITHUB_CLIENT_ID)', 'error');
      }
    } catch {
      addToast('Failed to start GitHub Device Flow', 'error');
    } finally {
      setDeviceFlowBusy(false);
    }
  };

  const checkGitHubDeviceFlow = async (action: 'poll' | 'cancel') => {
    if (!deviceFlowPrompt) return;
    setDeviceFlowBusy(true);
    try {
      const res = await fetch(`/api/oauth/github/device/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: deviceFlowPrompt.sessionId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.status === 'authorized') {
        addToast('GitHub sign-in complete.', 'success');
        setDeviceFlowPrompt(null);
      } else if (res.ok && action === 'cancel') {
        setDeviceFlowPrompt(null);
      } else if (res.status === 429 || (res.ok && data?.status === 'pending')) {
        addToast(`GitHub authorization is pending. Check again in ${data.retryAfter} seconds.`, 'info');
      } else {
        if ([400, 404, 410, 500].includes(res.status)) setDeviceFlowPrompt(null);
        addToast(data?.error || 'Could not check GitHub sign-in.', 'error');
      }
    } catch {
      addToast('Could not contact KIN to check GitHub sign-in.', 'error');
    } finally {
      setDeviceFlowBusy(false);
    }
  };

  const handleSearchRegistry = async () => {
    setIsSearchingRegistry(true);
    try {
      const res = await fetch(`/api/mcp/registry?q=${encodeURIComponent(registryQuery)}`);
      if (res.ok) {
        const data = await res.json();
        const servers = Array.isArray(data?.servers) ? data.servers : [];
        setRegistryResults(servers);
        if (servers.length === 0) {
          addToast(
            data?.source === 'offline_fallback'
              ? 'Official MCP Registry unreachable (offline fallback)'
              : 'No matching servers found in Official MCP Registry',
            'info'
          );
        }
      } else {
        addToast(`Registry search failed (HTTP ${res.status})`, 'error');
      }
    } catch {
      setRegistryResults([]);
      addToast('Failed to query Official MCP Registry', 'error');
    } finally {
      setIsSearchingRegistry(false);
    }
  };

  const handlePreviewMcpApp = async (server: string, uri: string) => {
    try {
      const res = await fetch(`/api/mcp/apps/read?server=${encodeURIComponent(server)}&uri=${encodeURIComponent(uri)}`);
      if (res.ok) {
        const data = await res.json();
        const html = data?.contents?.[0]?.text || '<p>No HTML content returned</p>';
        setMcpAppPreview({ server, uri, html });
      } else {
        const err = await res.json().catch(() => ({}));
        addToast(err?.error || `MCP App '${uri}' unavailable on '${server}'`, 'error');
      }
    } catch {
      addToast('Failed to load ui:// MCP App resource', 'error');
    }
  };
  const [formScope, setFormScope] = useState<'global' | 'project'>('project');
  const [formType, setFormType] = useState<'stdio' | 'http'>('stdio');
  const [formName, setFormName] = useState('');
  const [formCommand, setFormCommand] = useState('');
  const [formArgs, setFormArgs] = useState('');
  const [formUrl, setFormUrl] = useState('');
  const [formHttpHeaders, setFormHttpHeaders] = useState('');
  const [formEnvPairs, setFormEnvPairs] = useState<Array<{ key: string; value: string; masked: boolean }>>([]);
  const [formTesting, setFormTesting] = useState(false);
  const [formTestResult, setFormTestResult] = useState<McpTestResult | null>(null);
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    fetchMcpConnectors();
  }, [fetchMcpConnectors]);

  const scanLocalLogins = async () => {
    setIsScanningCreds(true);
    try {
      const response = await fetch('/api/settings/credentials/scan-host');
      if (!response.ok) throw new Error('Local credential scan failed');
      const data = await response.json();
      const discovered = (data.discovered as typeof discoveredCreds).filter(credential => !credential.alreadyImported);
      setDiscoveredCreds(discovered);
      if (discovered.length === 0) addToast('No new local logins found.', 'info');
    } catch {
      setDiscoveredCreds([]);
      addToast('Could not scan for local logins.', 'error');
    } finally {
      setIsScanningCreds(false);
    }
  };

  const copyToClipboard = (text: string, label: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      addToast('Clipboard API unavailable', 'warning');
      return;
    }
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedPath(label);
        setTimeout(() => setCopiedPath(null), 2000);
      })
      .catch((err) => {
        console.warn('[ConnectorsManager] Failed to copy to clipboard:', err);
        addToast('Failed to copy to clipboard', 'warning');
      });
  };

  const handleQuickEnable = async (preset: PresetItem) => {
    try {
      addToast(`Enabling ${preset.title}...`, 'info');
      const res = await saveMcpConnector({
        scope: preset.scope,
        name: preset.name,
        config: {
          command: preset.command || 'npx',
          args: preset.args || [],
          url: preset.url,
          env: preset.env || {},
          disabled: false,
        },
      });
      if (res.success) {
        addToast(`✓ Enabled ${preset.title} connector!`, 'success');
        fetchMcpConnectors();
      } else {
        addToast(res.error || `Failed to enable ${preset.title}`, 'error');
      }
    } catch (err: any) {
      addToast(err?.message || `Failed to enable ${preset.title}`, 'error');
    }
  };

  const handleOAuthSignIn = async (provider: 'github' | 'google' | 'slack') => {
    try {
      const desktop = isDesktopApp();
      const res = await fetch(`/api/oauth/authorize/${provider}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openInSystemBrowser: desktop }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Failed to initiate ${provider} authentication`);
      }
      if (data.authUrl) {
        if (typeof data.authUrl !== 'string' || !/^https:\/\//i.test(data.authUrl)) {
          addToast('Blocked unsafe OAuth authorization URL', 'error');
          return;
        }
        if (desktop) {
          addToast(`Opening your system browser for ${provider.toUpperCase()} sign-in.`, 'info');
        } else {
          setBrowserAuthorization({ provider, url: data.authUrl });
        }
      }
    } catch (err: any) {
      addToast(err?.message || `Failed to sign in with ${provider}`, 'error');
    }
  };

  const authorizeMcpConnector = async (event: React.FormEvent, connector: McpConnectorItem) => {
    event.preventDefault();
    const draft = mcpAuthorization;
    if (!draft || draft.busy) return;
    const desktop = isDesktopApp();
    const started = { ...draft, busy: true, error: undefined, url: undefined };
    setMcpAuthorization(started);
    try {
      const response = await fetch('/api/mcp/connectors/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: connector.scope, name: connector.name, projectId: useKinStore.getState().activeProjectId || undefined,
          clientId: draft.clientId.trim(), requestedScope: draft.requestedScope.trim(), openInSystemBrowser: desktop,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not start connector sign-in.');
      const target = new URL(result.authUrl);
      if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Invalid authorization URL.');
      setMcpAuthorization(current => current === started ? { ...started, busy: false, url: target.href } : current);
    } catch (error) {
      setMcpAuthorization(current => current === started
        ? { ...started, busy: false, error: error instanceof Error ? error.message : 'Could not start connector sign-in.' }
        : current);
    }
  };

  const handleImportDiscoveredCred = async () => {
    try {
      setIsImportingCred(true);
      for (const credential of discoveredCreds) {
        const res = await fetch('/api/settings/credentials/import-discovered', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: credential.id }),
        });
        if (res.ok) {
          addToast(`Saved ${credential.identifier} to the vault.`, 'success');
          setDiscoveredCreds((prev) => prev.filter((candidate) => candidate.id !== credential.id));
        } else {
          const data = await res.json().catch(() => ({}));
          addToast(data.error || `Failed to import ${credential.identifier}.`, 'error');
        }
      }
      await fetchMcpConnectors();
    } catch (err: any) {
      addToast(err?.message || 'Failed to import credential', 'error');
    } finally {
      setIsImportingCred(false);
    }
  };

  const handleImportClaudeJson = async () => {
    try {
      setJsonError(null);
      const parsed = JSON.parse(jsonText);
      const servers = parsed.mcpServers || parsed.servers || (Array.isArray(parsed) ? null : parsed);
      if (!servers || typeof servers !== 'object') {
        throw new Error('Invalid format: Expected {"mcpServers": { ... }}');
      }
      const entries = Object.entries(servers);
      if (entries.length === 0) {
        throw new Error('No servers found in JSON');
      }
      let importedCount = 0;
      const errors: string[] = [];
      for (const [name, cfg] of entries) {
        const s = cfg as any;
        const res = await saveMcpConnector({
          scope: jsonScope,
          name,
          config: {
            command: s.command,
            args: Array.isArray(s.args) ? s.args : [],
            url: s.url,
            env: typeof s.env === 'object' ? s.env : {},
            disabled: Boolean(s.disabled),
          },
        });
        if (res?.success) {
          importedCount++;
        } else {
          errors.push(res?.error || `Failed to save "${name}"`);
        }
      }
      if (errors.length > 0 && importedCount === 0) {
        addToast(`Failed to import connectors: ${errors.join(', ')}`, 'error');
      } else if (errors.length > 0) {
        addToast(`Imported ${importedCount} connector(s) with ${errors.length} error(s): ${errors.join(', ')}`, 'warning');
      } else {
        addToast(`✓ Imported ${importedCount} connector(s) from Claude JSON!`, 'success');
      }
      setIsJsonModalOpen(false);
      setJsonText('');
      fetchMcpConnectors();
    } catch (err: any) {
      setJsonError(err?.message || 'Failed to parse JSON');
    }
  };

  const handleOpenAdd = (preset?: PresetItem) => {
    setFormHttpHeaders('');
    setEditingConnector(null);
    setFormError(null);
    setFormTestResult(null);

    if (preset) {
      setFormScope(preset.scope);
      setFormName(preset.name);
      if (preset.url) {
        setFormType('http');
        setFormUrl(preset.url);
        setFormCommand('');
        setFormArgs('');
        setFormEnvPairs([]);
      } else {
        setFormType('stdio');
        setFormCommand(preset.command || 'npx');
        setFormArgs(formatArgsForInput(preset.args || []));
        setFormUrl('');
        const envs = Object.entries(preset.env || {}).map(([key, val]) => ({
          key,
          value: val,
          masked: true,
        }));
        setFormEnvPairs(envs.length > 0 ? envs : []);
      }
    } else {
      setFormScope(scopeFilter === 'global' ? 'global' : 'project');
      setFormType('stdio');
      setFormName('');
      setFormCommand('');
      setFormArgs('');
      setFormUrl('');
      setFormEnvPairs([]);
    }
    setIsEditorOpen(true);
  };

  const handleOpenEdit = (conn: McpConnectorItem) => {
    setFormHttpHeaders('');
    setEditingConnector(conn);
    setFormError(null);
    setFormTestResult(null);
    setFormScope(conn.scope);
    setFormName(conn.name);

    const envs = Object.entries(conn.env || {}).map(([key, val]) => ({
      key,
      value: val,
      masked: true,
    }));
    setFormEnvPairs(envs);

    if (conn.url) {
      setFormType('http');
      setFormUrl(conn.url);
      setFormCommand('');
      setFormArgs('');
    } else {
      setFormType('stdio');
      setFormCommand(conn.command || '');
      setFormArgs(formatArgsForInput(conn.args || []));
      setFormUrl('');
    }
    setIsEditorOpen(true);
  };

  const handleAddEnvPair = () => {
    setFormEnvPairs((prev) => [...prev, { key: '', value: '', masked: true }]);
  };

  const handleRemoveEnvPair = (index: number) => {
    setFormEnvPairs((prev) => prev.filter((_, i) => i !== index));
  };

  const handleUpdateEnvKey = (index: number, key: string) => {
    setFormEnvPairs((prev) => {
      const next = [...prev];
      next[index].key = key;
      return next;
    });
  };

  const handleUpdateEnvValue = (index: number, value: string) => {
    setFormEnvPairs((prev) => {
      const next = [...prev];
      next[index].value = value;
      return next;
    });
  };

  const handleToggleMask = (index: number) => {
    setFormEnvPairs((prev) => {
      const next = [...prev];
      next[index].masked = !next[index].masked;
      return next;
    });
  };

  const buildConfigFromForm = () => {
    const env: Record<string, string> = {};
    formEnvPairs.forEach((p) => {
      const trimmedKey = p.key.trim();
      if (trimmedKey) {
        env[trimmedKey] = p.value;
      }
    });

    if (formType === 'http') {
      const rawHeaders = formHttpHeaders.trim();
      let headers: Record<string, string> | undefined;
      if (rawHeaders) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawHeaders);
        } catch {
          throw new Error('Enter HTTP headers as a JSON object.');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            Object.values(parsed).some(value => typeof value !== 'string')) {
          throw new Error('HTTP headers must be a JSON object with string values.');
        }
        headers = parsed as Record<string, string>;
      }
      return {
        url: formUrl.trim(),
        transport: 'http' as const,
        headers,
        disabled: editingConnector ? editingConnector.disabled : false,
      };
    } else {
      const parsedArgs = parseArgsFromInput(formArgs);
      return {
        command: formCommand.trim(),
        args: parsedArgs,
        transport: 'stdio' as const,
        env: Object.keys(env).length > 0 ? env : undefined,
        disabled: editingConnector ? editingConnector.disabled : false,
      };
    }
  };

  const handleTestInEditor = async () => {
    setFormTesting(true);
    setFormTestResult(null);
    setFormError(null);
    try {
      const config = buildConfigFromForm();
      const useSavedHeaders = editingConnector?.hasHttpHeaders &&
        config.transport === 'http' && config.url === editingConnector.url && config.headers === undefined;
      const res = await testMcpConnector(useSavedHeaders && editingConnector
        ? { connector: { scope: editingConnector.scope, name: editingConnector.name }, timeoutMs: 15000 }
        : { config: { ...config, name: formName.trim() }, timeoutMs: 15000 });
      setFormTestResult(res);
      if (!res.success) {
        setFormError(res.error || 'Connection failed');
      }
    } catch (err: any) {
      setFormError(err.message || 'Test connection error');
    } finally {
      setFormTesting(false);
    }
  };

  const handleSaveConnector = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = formName.trim();
    if (!cleanName) {
      setFormError('Connector identifier name is required');
      return;
    }
    if (formType === 'stdio' && !formCommand.trim()) {
      setFormError('Executable command is required (e.g. npx, node, python)');
      return;
    }
    if (formType === 'http' && !formUrl.trim()) {
      setFormError('Remote HTTP/SSE endpoint URL is required');
      return;
    }

    setFormSaving(true);
    setFormError(null);
    try {
      const config = buildConfigFromForm();
      const res = await saveMcpConnector({
        scope: formScope,
        name: cleanName,
        config,
      });

      if (res.success) {
        setIsEditorOpen(false);
        setGeneralFeedback({
          type: 'success',
          message: `Connector '${cleanName}' saved successfully (${res.toolsCount ?? 0} tools discovered).`,
        });
        setTimeout(() => setGeneralFeedback(null), 4000);
      } else {
        setFormError(res.error || 'Failed to save connector');
      }
    } catch (err: any) {
      setFormError(err.message || 'Error saving connector');
    } finally {
      setFormSaving(false);
    }
  };

  const handleCardTest = async (conn: McpConnectorItem) => {
    const cardId = `${conn.scope}:${conn.name}`;
    setTestingConnectorId(cardId);
    try {
      const res = await testMcpConnector({
        connector: { scope: conn.scope, name: conn.name },
        timeoutMs: 12000,
      });
      setTestResults((prev) => ({ ...prev, [cardId]: res }));
    } finally {
      setTestingConnectorId(null);
    }
  };

  const handleToggle = async (conn: McpConnectorItem) => {
    const nextDisabled = !conn.disabled;
    const res = await toggleMcpConnector({
      scope: conn.scope,
      name: conn.name,
      disabled: nextDisabled,
    });
    if (!res.success) {
      setGeneralFeedback({
        type: 'error',
        message: res.error || `Failed to toggle connector '${conn.name}'`,
      });
      setTimeout(() => setGeneralFeedback(null), 4000);
    }
  };

  const handleDelete = async () => {
    if (!deleteConfirm) return;
    const { scope, name } = deleteConfirm;
    setDeleteConfirm(null);
    const res = await deleteMcpConnector({ scope, name });
    if (res.success) {
      setGeneralFeedback({
        type: 'success',
        message: `Connector '${name}' removed from ${scope} scope.`,
      });
      setTimeout(() => setGeneralFeedback(null), 4000);
    } else {
      setGeneralFeedback({
        type: 'error',
        message: res.error || `Failed to delete connector '${name}'`,
      });
      setTimeout(() => setGeneralFeedback(null), 4000);
    }
  };

  const filteredConnectors = mcpConnectors.filter((c) => {
    if (scopeFilter !== 'all' && c.scope !== scopeFilter) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchesName = c.name.toLowerCase().includes(q);
      const matchesCmd = (c.command || '').toLowerCase().includes(q);
      const matchesUrl = (c.url || '').toLowerCase().includes(q);
      const matchesTools = (c.tools || []).some((t: any) => {
        const toolName = typeof t === 'string' ? t : (t?.name || '');
        return toolName.toLowerCase().includes(q);
      });
      if (!matchesName && !matchesCmd && !matchesUrl && !matchesTools) return false;
    }
    return true;
  });

  const globalCount = mcpConnectors.filter((c) => c.scope === 'global').length;
  const projectCount = mcpConnectors.filter((c) => c.scope === 'project').length;

  return (
    <div className={`flex flex-col space-y-6 ${embeddedInModal ? '' : 'h-full overflow-y-auto p-6'}`}>
      {/* Top Banner & Quick Actions */}
      <div className="p-4 rounded-xl bg-kin-card border border-kin-border space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-sm font-bold text-kin-text flex items-center space-x-2">
              <Server className="w-4 h-4 text-emerald-400" />
              <span>Model Context Protocol (MCP) Connectors</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                JSON-RPC 2.0
              </span>
            </h3>
            <p className="text-xs text-kin-muted mt-1 max-w-2xl leading-relaxed">
              Connect external databases, cloud services, and developer tools to your autonomous workforce.
              Project connectors use <code className="font-mono text-purple-400">.kin/mcp.json</code>. Global connectors belong to the current KIN profile.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={async () => {
                await reloadMcpServers();
                setGeneralFeedback({ type: 'success', message: 'All MCP servers hot-reloaded.' });
                setTimeout(() => setGeneralFeedback(null), 3000);
              }}
              disabled={isLoadingConnectors}
              className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-kin-muted hover:text-kin-text text-xs font-semibold border border-kin-border transition cursor-pointer disabled:opacity-50"
              title="Hot-reload and re-discover tools for all running MCP servers"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingConnectors ? 'animate-spin' : ''}`} />
              <span>Reload All</span>
            </button>
            <button
              type="button"
              onClick={handleSearchRegistry}
              disabled={isSearchingRegistry}
              className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-cyan-400 text-xs font-semibold border border-cyan-500/30 transition cursor-pointer disabled:opacity-50"
              title="Search Official MCP Registry"
            >
              <Globe className="w-3.5 h-3.5" />
              <span>{isSearchingRegistry ? 'Searching...' : 'Registry'}</span>
            </button>
            {mcpConnectors.some((c) => c.status === 'active') && (
              <button
                type="button"
                onClick={() => {
                  const active = mcpConnectors.find((c) => c.status === 'active');
                  if (active) handlePreviewMcpApp(active.name, 'ui://app/index.html');
                }}
                className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-purple-400 text-xs font-semibold border border-purple-500/30 transition cursor-pointer"
                title="Preview ui:// MCP App in sandboxed iframe"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>MCP App</span>
              </button>
            )}
            <button type="button" onClick={() => void scanLocalLogins()} disabled={isScanningCreds || isImportingCred}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-kin-text text-xs font-semibold border border-kin-border transition cursor-pointer disabled:opacity-50">
              <Zap className="w-3.5 h-3.5" />
              {isScanningCreds ? 'Scanning…' : 'Scan Local Logins'}
            </button>
            <button
              type="button"
              onClick={handleStartGitHubDeviceFlow}
              className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-kin-text text-xs font-semibold border border-kin-border transition cursor-pointer"
              title="Sign in with GitHub Device Flow"
              disabled={deviceFlowBusy || deviceFlowPrompt !== null}
            >
              <Shield className="w-3.5 h-3.5 text-emerald-400" />
              <span>GitHub SSO</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const mcpServers: Record<string, any> = {};
                for (const c of mcpConnectors) {
                  if (c.url) {
                    mcpServers[c.name] = { url: c.url };
                  } else {
                    mcpServers[c.name] = {
                      command: c.command || 'npx',
                      args: c.args || [],
                      env: c.env || {},
                    };
                  }
                }
                setJsonText(JSON.stringify({ mcpServers }, null, 2));
                setIsJsonModalOpen(true);
              }}
              className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-cyan-400 hover:text-cyan-300 text-xs font-semibold border border-cyan-500/30 transition cursor-pointer"
              title="Import or Export Claude Desktop / Claude Code compatible MCP JSON"
            >
              <Code className="w-3.5 h-3.5" />
              <span>Import / Export JSON</span>
            </button>
            <button
              type="button"
              onClick={() => handleOpenAdd()}
              aria-label="Add connector"
              className="flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Connector</span>
            </button>
          </div>
        </div>

        {/* Persistence Paths Bar */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pt-2 border-t border-kin-border text-[11px] font-mono">
          <div className="flex items-center justify-between p-2 rounded-lg bg-kin-surface border border-kin-border text-kin-muted">
            <div className="flex items-center space-x-2 truncate mr-2">
              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-purple-500/15 text-purple-400 border border-purple-500/30">
                PROJECT
              </span>
              <span className="truncate text-kin-text" title={projectMcpConfigPath || '<project>/.kin/mcp.json'}>
                {projectMcpConfigPath || '<project>/.kin/mcp.json'}
              </span>
            </div>
            {projectMcpConfigPath && (
              <button
                type="button"
                onClick={() => copyToClipboard(projectMcpConfigPath, 'project')}
                className="text-kin-muted hover:text-kin-text p-1 rounded hover:bg-kin-cardHover transition"
                title="Copy Project Config Path"
              >
                {copiedPath === 'project' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              </button>
            )}
          </div>

          <div className="flex items-center justify-between p-2 rounded-lg bg-kin-surface border border-kin-border text-kin-muted">
            <div className="flex items-center space-x-2 truncate mr-2">
              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30">
                GLOBAL
              </span>
              <span className="truncate text-kin-text" title={globalMcpConfigPath || 'Profile mcp.json'}>
                {globalMcpConfigPath || 'Profile mcp.json'}
              </span>
            </div>
            {globalMcpConfigPath && (
              <button
                type="button"
                onClick={() => copyToClipboard(globalMcpConfigPath, 'global')}
                className="text-kin-muted hover:text-kin-text p-1 rounded hover:bg-kin-cardHover transition"
                title="Copy Global Config Path"
              >
                {copiedPath === 'global' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* GitHub Device Flow Prompt */}
      {deviceFlowPrompt && (
        <div className="p-4 rounded-xl bg-emerald-950/30 border border-emerald-500/40 flex flex-wrap items-center justify-between gap-4">
          <div className="text-xs text-kin-text">
            Enter code <code className="px-2 py-0.5 rounded bg-kin-card border border-kin-border font-mono text-emerald-400 font-bold">{deviceFlowPrompt.user_code}</code> at{' '}
            {/^https?:\/\//i.test(deviceFlowPrompt.verification_uri) ? (
              <a
                href={deviceFlowPrompt.verification_uri}
                target="_blank"
                rel="noopener noreferrer"
                className="text-cyan-400 underline hover:text-cyan-300"
              >
                {deviceFlowPrompt.verification_uri}
              </a>
            ) : (
              <span className="text-cyan-400">{deviceFlowPrompt.verification_uri}</span>
            )}
          </div>
          <div className="flex items-center space-x-2">
            <button
              type="button"
              onClick={() => void checkGitHubDeviceFlow('poll')}
              disabled={deviceFlowBusy}
              className="px-3 py-1 rounded bg-emerald-600 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              Verify Login
            </button>
            <button type="button" aria-label="Cancel GitHub sign-in" onClick={() => void checkGitHubDeviceFlow('cancel')} disabled={deviceFlowBusy} className="text-kin-muted hover:text-kin-text cursor-pointer disabled:opacity-50">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {generalFeedback && (
        <div
          className={`p-3 rounded-lg text-xs flex items-center justify-between border ${
            generalFeedback.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-red-500/10 border-red-500/30 text-red-300'
          }`}
        >
          <div className="flex items-center space-x-2">
            {generalFeedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-400" />
            )}
            <span>{generalFeedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setGeneralFeedback(null)}
            className="text-kin-muted hover:text-kin-text"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 1-Click Host Credential Auto-Discovery Banner */}
      {discoveredCreds.length > 0 && (
        <div className="p-3.5 rounded-xl bg-kin-card border border-emerald-500/40 shadow-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 animate-in fade-in">
          <div className="flex items-start space-x-3">
            <div className="p-2 rounded-lg bg-emerald-500/20 text-emerald-400 shrink-0 mt-0.5">
              <Zap className="w-4 h-4 animate-pulse" />
            </div>
            <div>
              <div className="text-xs font-bold text-kin-text flex items-center space-x-2">
                <span>⚡ Detected Local Developer Logins</span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                  {discoveredCreds.length} available
                </span>
              </div>
              <p className="text-[11px] text-kin-muted mt-0.5">
                Import these local logins into the encrypted vault.
              </p>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {discoveredCreds.map((c) => (
                  <span key={c.id} className="px-2 py-0.5 rounded bg-kin-surface border border-kin-border font-mono text-[10px] text-emerald-400 flex items-center space-x-1">
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span>{c.identifier}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>
          <div className="flex items-center space-x-2 shrink-0 self-end sm:self-center">
            <button
              type="button"
              disabled={isImportingCred || isScanningCreds}
              onClick={() => void handleImportDiscoveredCred()}
              className="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition shadow-lg cursor-pointer flex items-center space-x-1.5 disabled:opacity-50"
            >
              <Zap className="w-3.5 h-3.5 fill-current" />
              <span>{isImportingCred ? 'Importing…' : 'Import All into Vault'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Preset Templates Carousel */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center space-x-2">
            <span className="text-xs font-bold text-kin-text uppercase tracking-wider flex items-center space-x-1.5">
              <Sparkles className="w-3.5 h-3.5 text-amber-400" />
              <span>Popular Connector Presets</span>
            </span>
            <span className="text-[11px] text-kin-muted">Zero-auth local tools & 1-click cloud sign-in</span>
          </div>

          {/* Category Filter Pills */}
          <div className="flex items-center space-x-1 bg-kin-surface p-0.5 rounded-lg border border-kin-border">
            {[
              { id: 'all', label: 'All' },
              { id: 'api', label: 'Cloud APIs' },
              { id: 'data', label: 'Data & SQL' },
              { id: 'system', label: 'System & Files' },
              { id: 'custom', label: 'Custom' },
            ].map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setPresetCategory(cat.id as any)}
                className={`px-2 py-0.5 rounded text-[11px] font-medium transition cursor-pointer ${
                  presetCategory === cat.id
                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 shadow-xs'
                    : 'text-kin-muted hover:text-kin-text'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {CONNECTOR_PRESETS.filter((p) => presetCategory === 'all' || p.category === presetCategory).map((preset) => (
            <div
              key={preset.id}
              className="p-3 rounded-xl bg-kin-card border border-kin-border hover:border-kin-borderSubtle transition flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <div className="flex items-center space-x-2">
                    <div className="p-1.5 rounded-lg bg-kin-surface border border-kin-border">
                      {preset.icon}
                    </div>
                    <span className="font-bold text-kin-text text-xs">{preset.title}</span>
                  </div>
                  <span
                    className={`px-1.5 py-0.2 rounded text-[9px] font-mono font-bold uppercase ${
                      preset.scope === 'global'
                        ? 'bg-cyan-500/10 text-cyan-400 border border-cyan-500/20'
                        : 'bg-purple-500/10 text-purple-400 border border-purple-500/20'
                    }`}
                  >
                    {preset.scope}
                  </span>
                </div>
                <p className="text-[11px] text-kin-muted line-clamp-2 leading-relaxed">
                  {preset.desc}
                </p>
              </div>

              <div className="pt-2 mt-2 border-t border-kin-border flex items-center justify-between gap-1">
                {/* 1-Click Zero-Input Enable for Local Tools */}
                {(preset.id === 'filesystem' || preset.id === 'sqlite' || preset.id === 'kin-standard') ? (
                  <button
                    type="button"
                    onClick={() => handleQuickEnable(preset)}
                    className="flex-1 py-1 px-2 rounded-md bg-emerald-600/25 hover:bg-emerald-600 text-emerald-400 hover:text-white border border-emerald-500/40 text-[11px] font-semibold transition cursor-pointer flex items-center justify-center space-x-1"
                    title="Enable with zero manual input using auto-resolved workspace paths"
                  >
                    <Zap className="w-3 h-3 text-emerald-400" />
                    <span>1-Click Enable</span>
                  </button>
                ) : browserAuthorization && (preset.id === browserAuthorization.provider ||
                    (preset.id === 'google-workspace' && browserAuthorization.provider === 'google')) ? (
                  <a href={browserAuthorization.url} target="_blank" rel="noopener noreferrer"
                    className="flex-1 py-1 px-2 rounded-md bg-blue-600/25 hover:bg-blue-600 text-blue-400 hover:text-white border border-blue-500/40 text-[11px] font-semibold transition text-center">
                    Continue in Browser
                  </a>
                ) : (preset.id === 'github' || preset.id === 'google-workspace' || preset.id === 'slack') ? (
                  <button
                    type="button"
                    onClick={() => void handleOAuthSignIn(preset.id === 'google-workspace' ? 'google' : preset.id as 'github' | 'slack')}
                    aria-label={`Sign in with ${preset.title}`}
                    className="flex-1 py-1 px-2 rounded-md bg-blue-600/25 hover:bg-blue-600 text-blue-400 hover:text-white border border-blue-500/40 text-[11px] font-semibold transition cursor-pointer flex items-center justify-center space-x-1"
                    title="Sign in with OAuth via browser without typing API keys"
                  >
                    <Zap className="w-3 h-3 text-blue-400" />
                    <span>Sign In</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => handleOpenAdd(preset)}
                  className="py-1 px-2 rounded-md bg-kin-surface hover:bg-kin-cardHover text-kin-muted hover:text-kin-text border border-kin-border text-[10px] font-medium transition cursor-pointer whitespace-nowrap"
                  title="Configure custom arguments, environment variables, or scope"
                >
                  Configure →
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Scope Filtering & Search Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-kin-border">
        <div className="flex items-center space-x-1.5 bg-kin-surface p-1 rounded-lg border border-kin-border w-fit">
          <button
            type="button"
            onClick={() => setScopeFilter('all')}
            className={`px-3 py-1 rounded-md text-xs font-medium transition cursor-pointer ${
              scopeFilter === 'all'
                ? 'bg-emerald-600/20 text-emerald-400 border border-emerald-500/30'
                : 'text-kin-muted hover:text-kin-text'
            }`}
          >
            All ({mcpConnectors.length})
          </button>
          <button
            type="button"
            onClick={() => setScopeFilter('project')}
            className={`px-3 py-1 rounded-md text-xs font-medium transition cursor-pointer flex items-center space-x-1.5 ${
              scopeFilter === 'project'
                ? 'bg-purple-600/20 text-purple-400 border border-purple-500/30'
                : 'text-kin-muted hover:text-kin-text'
            }`}
          >
            <span>Project Scope</span>
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-purple-500/20 font-mono">
              {projectCount}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setScopeFilter('global')}
            className={`px-3 py-1 rounded-md text-xs font-medium transition cursor-pointer flex items-center space-x-1.5 ${
              scopeFilter === 'global'
                ? 'bg-cyan-600/20 text-cyan-400 border border-cyan-500/30'
                : 'text-kin-muted hover:text-kin-text'
            }`}
          >
            <span>Global Scope</span>
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-cyan-500/20 font-mono">
              {globalCount}
            </span>
          </button>
        </div>

        <div className="relative w-full sm:w-64">
          <input
            type="text"
            placeholder="Search configured connectors..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full bg-kin-surface border border-kin-border rounded-lg px-3 py-1.5 text-xs text-kin-text placeholder-kin-muted focus:outline-none focus:border-emerald-500"
          />
        </div>
      </div>

      {/* Connectors List */}
      <div className="space-y-3">
        {filteredConnectors.length === 0 ? (
          <div className="p-8 rounded-xl bg-kin-card border border-dashed border-kin-border text-center space-y-3">
            <Server className="w-8 h-8 text-kin-muted mx-auto opacity-60" />
            <div>
              <div className="text-xs font-bold text-kin-text">No Connectors Configured in this Scope</div>
              <p className="text-[11px] text-kin-muted mt-1 max-w-md mx-auto">
                Add your first MCP connector using a pre-configured template above or register a custom command or HTTP-SSE server.
              </p>
            </div>
            <button
              type="button"
              onClick={() => handleOpenAdd()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Configure Connector</span>
            </button>
          </div>
        ) : (
          filteredConnectors.map((conn) => {
            const cardId = `${conn.scope}:${conn.name}`;
            const isTesting = testingConnectorId === cardId;
            const lastTest = testResults[cardId];
            const isExpanded = expandedToolId === cardId;
            const hasEnv = conn.env && Object.keys(conn.env).length > 0;

            return (
              <div
                key={cardId}
                className={`p-4 rounded-xl border transition ${
                  conn.disabled
                    ? 'bg-kin-card/60 border-kin-border opacity-75'
                    : 'bg-kin-card border-kin-border hover:border-kin-borderSubtle'
                }`}
              >
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  {/* Title & Status */}
                  <div className="flex items-start space-x-3 min-w-0">
                    <div className="p-2 rounded-lg bg-kin-surface border border-kin-border shrink-0 mt-0.5">
                      {conn.url ? (
                        <Globe className="w-4 h-4 text-cyan-400" />
                      ) : (
                        <Terminal className="w-4 h-4 text-emerald-400" />
                      )}
                    </div>

                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center space-x-2">
                        <span className="font-bold text-kin-text text-xs font-mono">{conn.name}</span>

                        {/* Scope Badge */}
                        <span
                          className={`px-2 py-0.5 rounded text-[9px] font-mono font-bold uppercase ${
                            conn.scope === 'global'
                              ? 'bg-cyan-500/15 text-cyan-400 border border-cyan-500/30'
                              : 'bg-purple-500/15 text-purple-400 border border-purple-500/30'
                          }`}
                        >
                          {conn.scope}
                        </span>

                        {conn.overridden && (
                          <span
                            className="px-2 py-0.5 rounded text-[9px] font-mono font-semibold uppercase tracking-wider bg-amber-500/15 text-amber-400 border border-amber-500/30"
                            title="A project-scoped connector with the same identifier overrides this global connector"
                          >
                            Overridden by project
                          </span>
                        )}

                        {/* Status Badge */}
                        {(() => {
                          const isRunning = !conn.disabled && (conn.status === 'running' || conn.status === 'active');
                          const isDisabled = conn.disabled || conn.status === 'disabled';
                          const isFailed = conn.status === 'failed' || conn.status === 'error';
                          const statusLabel = isDisabled ? 'disabled' : (isRunning ? 'running' : (isFailed ? 'failed' : 'stopped'));
                          return (
                            <span
                              className={`flex items-center space-x-1 px-2 py-0.5 rounded text-[9px] font-mono font-bold uppercase border ${
                                isRunning
                                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                                  : isDisabled
                                  ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                                  : isFailed
                                  ? 'bg-red-500/10 text-red-400 border-red-500/30'
                                  : 'bg-kin-card text-kin-muted border-kin-border'
                              }`}
                            >
                              <span
                                className={`w-1.5 h-1.5 rounded-full ${
                                  isRunning
                                    ? 'bg-emerald-400 animate-pulse'
                                    : isDisabled
                                    ? 'bg-amber-400'
                                    : isFailed
                                    ? 'bg-red-400'
                                    : 'bg-kin-muted'
                                }`}
                              />
                              <span>{statusLabel}</span>
                            </span>
                          );
                        })()}
                      </div>

                      {/* Command or URL String */}
                      <div className="font-mono text-[11px] text-kin-muted truncate max-w-xl">
                        {conn.url ? (
                          <span className="text-cyan-400">{conn.url}</span>
                        ) : (
                          <span>
                            <strong className="text-kin-text">{conn.command}</strong>{' '}
                            {(conn.args || []).join(' ')}
                          </span>
                        )}
                      </div>

                      {/* Metadata row */}
                      <div className="flex items-center space-x-3 text-[10px] text-kin-muted font-mono pt-0.5">
                        <span className="flex items-center space-x-1">
                          <Sliders className="w-3 h-3 text-kin-muted" />
                          <span>{conn.toolsCount} exposed tools</span>
                        </span>
                        {hasEnv && (
                          <span className="flex items-center space-x-1 text-amber-400/90">
                            <Shield className="w-3 h-3" />
                            <span>{Object.keys(conn.env || {}).length} env variables</span>
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Actions & Toggles */}
                  <div className="flex items-center space-x-2 shrink-0 self-end md:self-center">
                    {/* Test Connection Button */}
                    {!conn.disabled && !conn.overridden && conn.url?.startsWith('https://') && (
                      <button
                        type="button"
                        onClick={() => setMcpAuthorization({ cardId, clientId: '', requestedScope: '' })}
                        className="px-2 py-1 rounded-lg border border-kin-border text-xs text-kin-text hover:bg-kin-cardHover"
                        aria-label={`Authorize ${conn.name} (${conn.scope})`}
                      >
                        Sign in
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleCardTest(conn)}
                      aria-label={`Test ${conn.name} (${conn.scope})`}
                      disabled={isTesting}
                      className="flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-kin-muted hover:text-kin-text text-xs font-semibold border border-kin-border transition cursor-pointer disabled:opacity-50"
                      title="Probe server connectivity and test tool discovery"
                    >
                      {isTesting ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin text-emerald-400" />
                          <span>Testing...</span>
                        </>
                      ) : (
                        <>
                          <Zap className="w-3 h-3 text-amber-400" />
                          <span>Test</span>
                        </>
                      )}
                    </button>

                    {/* Enable / Disable Hot Toggle */}
                    <button
                      type="button"
                      onClick={() => handleToggle(conn)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-mono font-bold transition cursor-pointer border ${
                        conn.disabled
                          ? 'bg-amber-500/10 text-amber-400 border-amber-500/30 hover:bg-amber-500/20'
                          : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/20'
                      }`}
                      title={conn.disabled ? 'Click to enable connector' : 'Click to disable connector'}
                    >
                      {conn.disabled ? 'Enable' : 'Active'}
                    </button>

                    {/* Edit Button */}
                    <button
                      type="button"
                      onClick={() => handleOpenEdit(conn)}
                      className="p-1.5 rounded-lg text-kin-muted hover:text-kin-text hover:bg-kin-cardHover transition cursor-pointer"
                      title="Edit Connector Configuration"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>

                    {/* Delete Button */}
                    <button
                      type="button"
                      onClick={() => setDeleteConfirm({ scope: conn.scope, name: conn.name })}
                      className="p-1.5 rounded-lg text-kin-muted hover:text-red-400 hover:bg-red-500/10 transition cursor-pointer"
                      title="Delete Connector"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Test Result Callout if available */}
                {lastTest && (
                  <div
                    className={`mt-3 p-2.5 rounded-lg text-[11px] font-mono flex items-center justify-between border ${
                      lastTest.success
                        ? 'bg-emerald-950/40 border-emerald-500/30 text-emerald-300'
                        : 'bg-red-950/40 border-red-500/30 text-red-300'
                    }`}
                  >
                    <div className="flex items-center space-x-2">
                      {lastTest.success ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                      )}
                      <span>
                        {lastTest.success
                          ? `Connection verified in ${lastTest.durationMs}ms. Discovered ${lastTest.toolsCount} live tool(s)${lastTest.tools && lastTest.tools.length > 0 ? `: [${lastTest.tools.join(', ')}]` : '.'}`
                          : `Handshake failed: ${lastTest.error || lastTest.message || 'Probe failed'}`}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTestResults((prev) => {
                        const copy = { ...prev };
                        delete copy[cardId];
                        return copy;
                      })}
                      className="text-kin-muted hover:text-kin-text p-0.5"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                )}

                {/* Expandable Tools Drawer */}
                {mcpAuthorization?.cardId === cardId && (
                  <form onSubmit={event => void authorizeMcpConnector(event, conn)} className="mt-3 space-y-2 border-t border-kin-border pt-3">
                    <label className="block text-xs text-kin-text">
                      OAuth client ID
                      <input
                        required maxLength={2048} value={mcpAuthorization.clientId} disabled={mcpAuthorization.busy}
                        onChange={event => setMcpAuthorization({ ...mcpAuthorization, clientId: event.target.value })}
                        className="mt-1 block w-full rounded border border-kin-border bg-kin-surface p-2"
                      />
                    </label>
                    <label className="block text-xs text-kin-text">
                      Requested scopes (optional)
                      <input
                        maxLength={2048} value={mcpAuthorization.requestedScope} disabled={mcpAuthorization.busy}
                        onChange={event => setMcpAuthorization({ ...mcpAuthorization, requestedScope: event.target.value })}
                        className="mt-1 block w-full rounded border border-kin-border bg-kin-surface p-2"
                      />
                    </label>
                    {mcpAuthorization.error && <p role="alert" className="text-xs text-red-400">{mcpAuthorization.error}</p>}
                    <div className="flex items-center gap-3 text-xs">
                      <button type="submit" disabled={mcpAuthorization.busy} className="rounded bg-kin-accent px-3 py-1.5 text-kin-bg">
                        {mcpAuthorization.busy ? 'Preparing…' : 'Prepare sign-in'}
                      </button>
                      {mcpAuthorization.url && (
                        <a href={mcpAuthorization.url} target="_blank" rel="noopener noreferrer" className="text-kin-accent underline">Open authorization page</a>
                      )}
                      <button type="button" onClick={() => setMcpAuthorization(null)} className="text-kin-muted">Close</button>
                    </div>
                  </form>
                )}
                {conn.tools && conn.tools.length > 0 && (
                  <div className="mt-3 pt-2.5 border-t border-kin-border">
                    <button
                      type="button"
                      onClick={() => setExpandedToolId(isExpanded ? null : cardId)}
                      className="flex items-center justify-between w-full text-left text-xs text-kin-muted hover:text-kin-text transition cursor-pointer"
                    >
                      <span className="font-mono text-[11px] text-cyan-400 flex items-center space-x-1.5">
                        <Terminal className="w-3 h-3 text-cyan-400" />
                        <span>Inspect Discovered Tools ({conn.tools.length})</span>
                      </span>
                      {isExpanded ? (
                        <ChevronUp className="w-3.5 h-3.5 text-kin-muted" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 text-kin-muted" />
                      )}
                    </button>

                    {isExpanded && (
                      <div className="mt-2 space-y-1.5 max-h-56 overflow-y-auto pr-1">
                        {conn.tools.map((rawTool: any, toolIdx: number) => {
                          const toolName = typeof rawTool === 'string' ? rawTool : (rawTool?.name || '');
                          const toolDesc = typeof rawTool === 'object' ? rawTool?.description : undefined;
                          const toolSchema = typeof rawTool === 'object' ? rawTool?.inputSchema : undefined;
                          return (
                            <div
                              key={`${toolName}-${toolIdx}`}
                              className="p-2 rounded-lg bg-kin-surface border border-kin-border space-y-1"
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-mono font-bold text-xs text-emerald-400">
                                  mcp__{conn.name}__{toolName}
                                </span>
                                <span className="text-[9px] font-mono text-kin-muted uppercase">
                                  MCP Tool
                                </span>
                              </div>
                              {toolDesc && (
                                <p className="text-[11px] text-kin-text leading-snug">{toolDesc}</p>
                              )}
                              {toolSchema && (
                                <details className="text-[10px] text-kin-muted font-mono">
                                  <summary className="cursor-pointer hover:text-cyan-400 transition">
                                    View Input Schema
                                  </summary>
                                  <pre className="p-2 mt-1 rounded bg-kin-surface border border-kin-border text-kin-text overflow-x-auto text-[10px] leading-tight">
                                    {JSON.stringify(toolSchema, null, 2)}
                                  </pre>
                                </details>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Delete Confirmation Modal */}
      {deleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="bg-kin-surface border border-red-500/40 rounded-xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center space-x-2 text-red-400 font-bold text-sm">
              <AlertCircle className="w-5 h-5 shrink-0" />
              <span>Confirm Connector Deletion</span>
            </div>

            <p className="text-xs text-kin-text leading-relaxed">
              Are you sure you want to remove connector <strong className="text-kin-text font-mono">{deleteConfirm.name}</strong> from{' '}
              <strong className="text-purple-400 uppercase font-mono">{deleteConfirm.scope}</strong> scope?
              The running subprocess will be stopped and its tools unregistered immediately.
            </p>

            <div className="flex justify-end space-x-2 pt-2 border-t border-kin-border">
              <button
                type="button"
                onClick={() => setDeleteConfirm(null)}
                className="px-3 py-1.5 rounded-lg bg-kin-card hover:bg-kin-cardHover text-kin-text text-xs font-semibold transition cursor-pointer border border-kin-border"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDelete}
                className="px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition shadow cursor-pointer"
              >
                Delete Connector
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add / Edit Drawer Modal */}
      {isEditorOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div role="dialog" aria-modal="true" aria-labelledby="connector-editor-title" className="bg-kin-surface border border-kin-border rounded-xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden text-kin-text font-sans">
            {/* Modal Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-kin-border bg-kin-card">
              <div className="flex items-center space-x-2.5">
                <div className="p-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
                  <Server className="w-4 h-4" />
                </div>
                <div>
                  <h3 id="connector-editor-title" className="text-sm font-bold text-kin-text">
                    {editingConnector ? `Edit Connector: ${editingConnector.name}` : 'Add New MCP Connector'}
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Configure executable subprocess or remote HTTP-SSE endpoint
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setIsEditorOpen(false)}
                className="p-1.5 rounded-lg hover:bg-kin-cardHover text-kin-muted hover:text-kin-text transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Form */}
            <form onSubmit={handleSaveConnector} className="flex-1 overflow-y-auto p-6 space-y-4">
              {formError && (
                <div className="p-3 rounded-lg bg-red-950/60 border border-red-500/40 text-red-300 text-xs flex items-center space-x-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              {formTestResult && (
                <div
                  className={`p-3 rounded-lg text-xs flex items-center justify-between border ${
                    formTestResult.success
                      ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                      : 'bg-red-950/60 border-red-500/40 text-red-300'
                  }`}
                >
                  <div className="flex items-center space-x-2">
                    {formTestResult.success ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                    )}
                    <span>
                      {formTestResult.success
                        ? `Probe verified in ${formTestResult.durationMs}ms! ${formTestResult.toolsCount} tool(s) discovered${formTestResult.tools && formTestResult.tools.length > 0 ? `: [${formTestResult.tools.join(', ')}]` : '.'}`
                        : `Test failed: ${formTestResult.error || formTestResult.message || 'Probe failed'}`}
                    </span>
                  </div>
                </div>
              )}

              {/* Scope & Transport Type Selection */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-kin-muted uppercase tracking-wider mb-1.5">
                    Storage Scope *
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={!!editingConnector}
                      onClick={() => setFormScope('project')}
                      className={`p-2.5 rounded-lg text-left border transition cursor-pointer disabled:opacity-60 ${
                        formScope === 'project'
                          ? 'bg-purple-600/20 border-purple-500 text-purple-400'
                          : 'bg-kin-card border-kin-border text-kin-muted hover:text-kin-text'
                      }`}
                    >
                      <div className="font-bold text-xs">Project Scope</div>
                      <div className="text-[10px] font-mono text-kin-muted mt-0.5">.kin/mcp.json</div>
                    </button>

                    <button
                      type="button"
                      disabled={!!editingConnector}
                      onClick={() => setFormScope('global')}
                      className={`p-2.5 rounded-lg text-left border transition cursor-pointer disabled:opacity-60 ${
                        formScope === 'global'
                          ? 'bg-cyan-600/20 border-cyan-500 text-cyan-400'
                          : 'bg-kin-card border-kin-border text-kin-muted hover:text-kin-text'
                      }`}
                    >
                      <div className="font-bold text-xs">Global Scope</div>
                      <div className="text-[10px] font-mono text-kin-muted mt-0.5">Profile mcp.json</div>
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-kin-muted uppercase tracking-wider mb-1.5">
                    Transport Type *
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setFormType('stdio')}
                      aria-label="Local stdio transport"
                      aria-pressed={formType === 'stdio'}
                      className={`p-2.5 rounded-lg text-left border transition cursor-pointer ${
                        formType === 'stdio'
                          ? 'bg-emerald-600/20 border-emerald-500 text-emerald-400'
                          : 'bg-kin-card border-kin-border text-kin-muted hover:text-kin-text'
                      }`}
                    >
                      <div className="font-bold text-xs">Local stdio</div>
                      <div className="text-[10px] text-kin-muted mt-0.5">Subprocess execution</div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setFormType('http')}
                      aria-label="HTTP-SSE transport"
                      aria-pressed={formType === 'http'}
                      className={`p-2.5 rounded-lg text-left border transition cursor-pointer ${
                        formType === 'http'
                          ? 'bg-blue-600/20 border-blue-500 text-blue-400'
                          : 'bg-kin-card border-kin-border text-kin-muted hover:text-kin-text'
                      }`}
                    >
                      <div className="font-bold text-xs">HTTP-SSE</div>
                      <div className="text-[10px] text-kin-muted mt-0.5">Remote network URL</div>
                    </button>
                  </div>
                </div>
              </div>

              {/* Server Name Identifier */}
              <div>
                <label className="block text-[11px] font-bold text-kin-muted uppercase tracking-wider mb-1">
                  Server Identifier Name *
                </label>
                <input
                  type="text"
                  disabled={!!editingConnector}
                  value={formName}
                  onChange={(e) => setFormName(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))}
                  placeholder="e.g. github, sqlite-prod, slack-bot"
                  className="w-full bg-kin-card border border-kin-border rounded-lg px-3 py-2 text-xs font-mono text-kin-text placeholder-kin-muted focus:outline-none focus:border-emerald-500 disabled:opacity-60"
                />
                <span className="text-[10px] text-kin-muted mt-0.5 block">
                  Exposed tool prefix will be <code className="text-cyan-400 font-mono">mcp__{formName || '<name>'}__&lt;tool&gt;</code>
                </span>
              </div>

              {/* Stdio Specific Fields */}
              {formType === 'stdio' ? (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-1">
                      <label className="block text-[11px] font-bold text-kin-muted uppercase tracking-wider mb-1">
                        Command Executable *
                      </label>
                      <input
                        type="text"
                        value={formCommand}
                        onChange={(e) => setFormCommand(e.target.value)}
                        placeholder="npx, node, python, uvx"
                        className="w-full bg-kin-card border border-kin-border rounded-lg px-3 py-2 text-xs font-mono text-kin-text placeholder-kin-muted focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-[11px] font-bold text-kin-muted uppercase tracking-wider mb-1">
                        Arguments (space-separated)
                      </label>
                      <input
                        type="text"
                        value={formArgs}
                        onChange={(e) => setFormArgs(e.target.value)}
                        placeholder="-y @modelcontextprotocol/server-sqlite --db-path ./data.db"
                        className="w-full bg-kin-card border border-kin-border rounded-lg px-3 py-2 text-xs font-mono text-kin-text placeholder-kin-muted focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                  </div>
                </>
              ) : (
                /* HTTP Endpoint URL */
                <div>
                  <label className="block text-[11px] font-bold text-kin-muted uppercase tracking-wider mb-1">
                    HTTP/SSE Endpoint URL *
                  </label>
                  <input
                    type="url"
                    value={formUrl}
                    onChange={(e) => setFormUrl(e.target.value)}
                    placeholder="http://127.0.0.1:8000/sse or https://mcp.domain.com/sse"
                    className="w-full bg-kin-card border border-kin-border rounded-lg px-3 py-2 text-xs font-mono text-kin-text placeholder-kin-muted focus:outline-none focus:border-emerald-500"
                  />
                </div>
              )}

              {formType === 'http' && (
                <div className="space-y-1.5">
                  <label htmlFor="connector-http-headers" className="block text-[11px] font-bold text-kin-muted uppercase tracking-wider">
                    HTTP headers (JSON)
                  </label>
                  <textarea
                    id="connector-http-headers"
                    value={formHttpHeaders}
                    onChange={(e) => setFormHttpHeaders(e.target.value)}
                    placeholder={'{"Authorization":"Bearer {{vault:credential-id}}"}'}
                    aria-describedby="connector-http-headers-help"
                    spellCheck={false}
                    className="w-full min-h-16 bg-kin-card border border-kin-border rounded-lg px-3 py-2 text-xs font-mono text-kin-text"
                  />
                  <p id="connector-http-headers-help" className="text-[11px] text-kin-muted">
                    {editingConnector?.hasHttpHeaders && formUrl.trim() === editingConnector.url
                      ? 'Leave blank to keep saved headers. Enter {} to clear them.'
                      : 'Use vault references for secret values.'}
                  </p>
                </div>
              )}

              {formType === 'stdio' && <div className="space-y-2 pt-2 border-t border-kin-border">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-bold text-kin-muted uppercase tracking-wider flex items-center space-x-1.5">
                    <Shield className="w-3.5 h-3.5 text-amber-400" />
                    <span>Environment Variables & Secrets</span>
                  </label>
                  <button
                    type="button"
                    onClick={handleAddEnvPair}
                    className="flex items-center space-x-1 text-xs text-emerald-400 hover:text-emerald-300 cursor-pointer font-medium"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Add Variable</span>
                  </button>
                </div>

                {formEnvPairs.length === 0 ? (
                  <div className="p-3 rounded-lg bg-kin-card border border-dashed border-kin-border text-center text-[11px] text-kin-muted">
                    No environment variables defined. Click "+ Add Variable" to add API tokens or database secrets.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {formEnvPairs.map((pair, idx) => (
                      <div key={idx} className="flex items-center space-x-2">
                        <input
                          type="text"
                          value={pair.key}
                          onChange={(e) => handleUpdateEnvKey(idx, e.target.value)}
                          placeholder="VARIABLE_NAME"
                          className="w-1/3 bg-kin-card border border-kin-border rounded-lg px-2.5 py-1.5 text-xs font-mono text-kin-text placeholder-kin-muted focus:outline-none focus:border-emerald-500"
                        />
                        <div className="relative flex-1">
                          <input
                            type={pair.masked ? 'password' : 'text'}
                            value={pair.value}
                            onChange={(e) => handleUpdateEnvValue(idx, e.target.value)}
                            placeholder="value or secret token"
                            className="w-full bg-kin-card border border-kin-border rounded-lg pl-2.5 pr-8 py-1.5 text-xs font-mono text-kin-text placeholder-kin-muted focus:outline-none focus:border-emerald-500"
                          />
                          <button
                            type="button"
                            onClick={() => handleToggleMask(idx)}
                            className="absolute right-2 top-2 text-kin-muted hover:text-kin-text"
                            title={pair.masked ? 'Reveal value' : 'Mask value'}
                          >
                            {pair.masked ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveEnvPair(idx)}
                          className="p-1.5 text-kin-muted hover:text-red-400 transition"
                          title="Remove variable"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>}

              {/* Drawer Modal Action Footer */}
              <div className="flex items-center justify-between pt-4 border-t border-kin-border">
                <button
                  type="button"
                  onClick={handleTestInEditor}
                  disabled={formTesting || formSaving}
                  className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-amber-400 text-xs font-semibold border border-amber-500/30 transition cursor-pointer disabled:opacity-50"
                  title="Test connector handshake in isolated process before saving"
                >
                  {formTesting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Testing Handshake...</span>
                    </>
                  ) : (
                    <>
                      <Zap className="w-3.5 h-3.5" />
                      <span>Test Handshake</span>
                    </>
                  )}
                </button>

                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={() => setIsEditorOpen(false)}
                    className="px-3.5 py-1.5 rounded-lg bg-kin-card hover:bg-kin-cardHover text-kin-text text-xs font-semibold transition cursor-pointer border border-kin-border"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={formSaving || formTesting}
                    className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition shadow cursor-pointer disabled:opacity-50 flex items-center space-x-1.5"
                  >
                    {formSaving ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <span>Save Connector</span>
                    )}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Claude Desktop / Claude Code JSON Import/Export Modal */}
      {pendingElicitations.length > 0 && (
        <div className="p-4 rounded-xl bg-amber-950/20 border border-amber-500/40 space-y-2">
          <div className="text-xs font-bold text-amber-300">Pending MCP Elicitations</div>
          {pendingElicitations.map((elicit) => (
            <div key={elicit.id} className="p-2.5 rounded-lg bg-kin-surface border border-kin-border flex items-center justify-between gap-2">
              <div className="text-xs text-kin-text">
                <strong className="text-cyan-400">{elicit.serverName}</strong>: {elicit.params?.message || 'Input requested'}
              </div>
              <div className="flex items-center space-x-1.5">
                <button type="button" onClick={() => handleRespondElicitation(elicit.id, 'accept')} className="px-2 py-1 rounded bg-emerald-600 text-white text-[11px] font-semibold cursor-pointer">Accept</button>
                <button type="button" onClick={() => handleRespondElicitation(elicit.id, 'decline')} className="px-2 py-1 rounded bg-kin-card border border-kin-border text-kin-muted text-[11px] font-semibold cursor-pointer">Decline</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Official MCP Registry Search Results */}
      {registryResults.length > 0 && (
        <div className="p-4 rounded-xl bg-kin-card border border-cyan-500/30 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-bold text-cyan-400">Official MCP Registry</div>
            <div className="flex items-center space-x-2">
              <input
                type="text"
                value={registryQuery}
                onChange={(e) => setRegistryQuery(e.target.value)}
                placeholder="Filter registry..."
                className="bg-kin-surface border border-kin-border rounded px-2 py-1 text-xs text-kin-text"
              />
              <button
                type="button"
                onClick={handleSearchRegistry}
                className="px-2.5 py-1 rounded bg-cyan-600 hover:bg-cyan-500 text-xs text-white font-semibold cursor-pointer"
              >
                Search
              </button>
              <button
                type="button"
                onClick={() => setRegistryResults([])}
                className="text-kin-muted hover:text-kin-text cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-48 overflow-y-auto">
            {registryResults.slice(0, 8).map((srv: any, idx: number) => (
              <div key={srv?.name || idx} className="p-2.5 rounded-lg bg-kin-surface border border-kin-border flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-kin-text truncate">{srv?.name || 'MCP Server'}</div>
                  <div className="text-[11px] text-kin-muted truncate">{srv?.description || ''}</div>
                </div>
                {(srv?.url || srv?.packages?.[0]?.identifier) && (
                  <button
                    type="button"
                    onClick={async () => {
                      const pkg = srv?.packages?.[0];
                      const config = srv?.url
                        ? { url: srv.url }
                        : { command: 'npx', args: ['-y', String(pkg.identifier)] };
                      const res = await saveMcpConnector({
                        name: String(srv.name || `reg-${idx}`).replace(/[^a-zA-Z0-9_-]/g, '-'),
                        scope: 'project',
                        config,
                      });
                      if (res?.success) {
                        addToast(`Installed MCP connector '${srv.name}'`, 'success');
                      } else {
                        addToast(res?.error || `Failed to install '${srv.name}'`, 'error');
                      }
                    }}
                    className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-[11px] text-white font-semibold shrink-0 cursor-pointer"
                  >
                    Install
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Sandboxed ui:// MCP App Preview Modal */}
      {mcpAppPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-3xl rounded-2xl bg-kin-surface border border-kin-border overflow-hidden shadow-2xl">
            <div className="flex items-center justify-between px-4 py-3 border-b border-kin-border">
              <div className="text-xs font-bold text-kin-text">
                MCP App: <span className="text-cyan-400 font-mono">{mcpAppPreview.server}</span> ({mcpAppPreview.uri})
              </div>
              <button
                type="button"
                onClick={() => setMcpAppPreview(null)}
                className="text-kin-muted hover:text-kin-text cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <iframe
              title={`MCP App ${mcpAppPreview.uri}`}
              sandbox="allow-scripts"
              srcDoc={mcpAppPreview.html}
              style={{ backgroundColor: '#ffffff' }}
              className="w-full h-[460px] bg-kin-surface border-0"
            />
          </div>
        </div>
      )}

      {isJsonModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-in fade-in">
          <div className="bg-kin-surface border border-kin-border rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col text-kin-text">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-kin-border bg-kin-card">
              <div className="flex items-center space-x-2 text-kin-text font-bold text-sm">
                <Code className="w-4 h-4 text-cyan-400" />
                <span>Claude Desktop & Code JSON Import / Export</span>
              </div>
              <button
                type="button"
                onClick={() => setIsJsonModalOpen(false)}
                className="text-kin-muted hover:text-kin-text transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <p className="text-xs text-kin-muted">
                  Paste your standard <code className="text-cyan-400 font-mono">claude_desktop_config.json</code> or copy your KIN servers to use in Claude Code / Desktop.
                </p>
                <div className="flex items-center space-x-2 shrink-0">
                  <label className="text-xs text-kin-muted">Target Scope:</label>
                  <select
                    value={jsonScope}
                    onChange={(e) => setJsonScope(e.target.value as any)}
                    className="bg-kin-card border border-kin-border text-xs text-kin-text rounded px-2 py-1 font-mono"
                  >
                    <option value="project">Project Scope (.kin/mcp.json)</option>
                    <option value="global">Global Scope (current profile)</option>
                  </select>
                </div>
              </div>

              {jsonError && (
                <div className="p-2.5 rounded bg-red-950/40 border border-red-500/40 text-red-300 text-xs flex items-center space-x-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{jsonError}</span>
                </div>
              )}

              <textarea
                rows={12}
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
                placeholder={'{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]\n    }\n  }\n}'}
                className="w-full bg-kin-card border border-kin-border rounded-xl p-3 font-mono text-xs text-cyan-400 focus:outline-none focus:border-cyan-500 resize-none leading-relaxed"
              />

              <div className="flex items-center justify-between pt-2 border-t border-kin-border">
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                      navigator.clipboard
                        .writeText(jsonText)
                        .then(() => addToast('Copied Claude MCP JSON to clipboard!', 'success'))
                        .catch(() => addToast('Failed to copy to clipboard', 'warning'));
                    } else {
                      addToast('Clipboard API unavailable', 'warning');
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-kin-card hover:bg-kin-cardHover text-xs text-kin-text font-medium transition cursor-pointer flex items-center space-x-1.5 border border-kin-border"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy JSON to Clipboard</span>
                </button>

                <div className="flex items-center space-x-2">
                  <button
                    type="button"
                    onClick={() => setIsJsonModalOpen(false)}
                    className="px-3.5 py-1.5 rounded-lg bg-kin-card hover:bg-kin-cardHover text-xs text-kin-muted hover:text-kin-text font-medium transition cursor-pointer border border-kin-border"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={handleImportClaudeJson}
                    className="px-4 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs text-white font-bold transition shadow-md cursor-pointer flex items-center space-x-1.5"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Import All Servers</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
