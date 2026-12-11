import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useKinStore } from '../store/kinStore.js';
import { requestConfirmation } from './ConfirmDialog.js';
import { ProviderIcon } from './ProviderIcon.js';
import {
  X,
  Settings,
  Shield,
  Cpu,
  Database,
  Layout,
  Info,
  Check,
  RotateCcw,
  Sparkles,
  Play,
  RefreshCw,
  Folder,
  Key,
  Award,
  ArrowRight,
  Monitor,
  Network,
  Plus,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Server,
  Maximize2,
  Globe,
  Palette,
} from 'lucide-react';
import { ConnectorsManager } from './ConnectorsManager.js';
import { CredentialVaultTab } from './settings/CredentialVaultTab.js';
import { EgressConsentTab } from './settings/EgressConsentTab.js';
import { AppearanceTab } from './settings/AppearanceTab.js';

export const SettingsModal: React.FC = () => {
  const {
    isSettingsModalOpen,
    setSettingsModalOpen,
    setConnectorsModalOpen,
    mcpConnectors,
    autonomyMode,
    setAutonomyMode,
    ollamaStatus,
    startOllama,
    activeProject,
    projectAnalytics,
    sidebarWidth,
    setSidebarWidth,
    inspectorWidth,
    setInspectorWidth,
    resetPanelWidths,
    agents,
    setActiveRightTab,
    setActiveInspectorTab,
    credentials,
    fetchCredentials,
    availableModels,
    fetchAvailableModels,
    isLoadingModels,
    providerReadiness,
    verifyProviderKey,
    addCustomModel,
    setSkillsModalOpen,
    setSwarmMapOpen,
    setDesktopControlModalOpen,
    browserStatus,
    theme,
    setTheme,
    activeSettingsTab: activeTab,
    setActiveSettingsTab: setActiveTab,
    addToast,
  } = useKinStore(
    useShallow((s) => ({
      isSettingsModalOpen: s.isSettingsModalOpen,
      setSettingsModalOpen: s.setSettingsModalOpen,
      setConnectorsModalOpen: s.setConnectorsModalOpen,
      mcpConnectors: s.mcpConnectors,
      autonomyMode: s.autonomyMode,
      setAutonomyMode: s.setAutonomyMode,
      ollamaStatus: s.ollamaStatus,
      startOllama: s.startOllama,
      activeProject: s.activeProject,
      projectAnalytics: s.projectAnalytics,
      sidebarWidth: s.sidebarWidth,
      setSidebarWidth: s.setSidebarWidth,
      inspectorWidth: s.inspectorWidth,
      setInspectorWidth: s.setInspectorWidth,
      resetPanelWidths: s.resetPanelWidths,
      agents: s.agents,
      setActiveRightTab: s.setActiveRightTab,
      setActiveInspectorTab: s.setActiveInspectorTab,
      credentials: s.credentials,
      fetchCredentials: s.fetchCredentials,
      availableModels: s.availableModels,
      fetchAvailableModels: s.fetchAvailableModels,
      isLoadingModels: s.isLoadingModels,
      providerReadiness: s.providerReadiness,
      verifyProviderKey: s.verifyProviderKey,
      addCustomModel: s.addCustomModel,
      setSkillsModalOpen: s.setSkillsModalOpen,
      setSwarmMapOpen: s.setSwarmMapOpen,
      setDesktopControlModalOpen: s.setDesktopControlModalOpen,
      browserStatus: s.browserStatus,
      theme: s.theme,
      setTheme: s.setTheme,
      activeSettingsTab: s.activeSettingsTab,
      setActiveSettingsTab: s.setActiveSettingsTab,
      addToast: s.addToast,
    }))
  );

  const [isQueryingModels, setIsQueryingModels] = useState(false);
  const [vacuumStatus, setVacuumStatus] = useState<string | null>(null);
  const [isOptimizing, setIsOptimizing] = useState(false);
  const [releaseStatus, setReleaseStatus] = useState('');
  const [releaseAction, setReleaseAction] = useState<'check' | 'download' | null>(null);
  const [availableRelease, setAvailableRelease] = useState<{ tag: string; installers: { name: string; sha256: string }[] } | null>(null);
  const releaseRequest = useRef<AbortController | null>(null);
  useEffect(() => () => releaseRequest.current?.abort(), [isSettingsModalOpen, activeTab]);

  const runReleaseAction = async (selection?: { tag: string; name: string; sha256: string }) => {
    if (releaseRequest.current) {
      releaseRequest.current.abort();
      return;
    }
    const request = new AbortController();
    releaseRequest.current = request;
    setReleaseAction(selection ? 'download' : 'check');
    setReleaseStatus(selection ? 'Downloading and verifying the installer…' : 'Checking for updates…');
    if (!selection) setAvailableRelease(null);
    try {
      const response = await fetch(`/api/system/desktop-update/${selection ? 'download' : 'check'}`, {
        method: 'POST',
        signal: request.signal,
        ...(selection && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(selection) }),
      });
      if (!response.ok) {
        const result = await response.json();
        if (selection && response.status === 409) setAvailableRelease(null);
        throw new Error(result.error || 'The update request failed.');
      }
      if (selection) {
        const installer = await response.blob();
        request.signal.throwIfAborted();
        const url = URL.createObjectURL(installer);
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = selection.name;
          link.click();
          setReleaseStatus('Installer verified. Check your downloads for the file.');
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
        }
      } else {
        const result = await response.json();
        if (result.status === 'available') {
          setAvailableRelease({ tag: result.tag, installers: result.installers });
          setReleaseStatus(`A signed release manifest is available for ${result.tag}.`);
        } else {
          setReleaseStatus(`No newer stable release. Running version ${result.currentVersion}.`);
        }
      }
    } catch (error) {
      setReleaseStatus(request.signal.aborted
        ? (selection ? 'Update download canceled.' : 'Update check canceled.')
        : error instanceof Error ? error.message : 'The update request failed.');
    } finally {
      releaseRequest.current = null;
      setReleaseAction(null);
    }
  };

  // Provider testing & inspection states
  const [testingProvider, setTestingProvider] = useState<string | null>(null);
  const [providerTestResults, setProviderTestResults] = useState<Record<string, { success: boolean; message: string; modelCount: number }>>({});
  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});

  const handleTestProvider = async (providerId: string) => {
    setTestingProvider(providerId);
    try {
      const res = await verifyProviderKey(providerId);
      setProviderTestResults((prev) => ({
        ...prev,
        [providerId]: {
          success: res.working,
          message: res.message,
          modelCount: res.modelCount,
        },
      }));
      await fetchAvailableModels();
    } finally {
      setTestingProvider(null);
    }
  };

  // Custom Model Registration State
  const [customModelId, setCustomModelId] = useState('');
  const [customModelName, setCustomModelName] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState('');
  const [customApiKey, setCustomApiKey] = useState('');
  const [customContextWindow, setCustomContextWindow] = useState('128000');
  const [customModelStatus, setCustomModelStatus] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [isRegisteringCustom, setIsRegisteringCustom] = useState(false);

  const handleRegisterCustomModel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customModelId.trim()) {
      setCustomModelStatus({ type: 'error', message: 'Model ID is required (e.g., custom/my-model or deepseek/deepseek-chat)' });
      return;
    }
    setIsRegisteringCustom(true);
    setCustomModelStatus(null);
    try {
      const parsedCtx = parseInt(customContextWindow, 10);
      const res = await addCustomModel(customModelId.trim(), {
        name: customModelName.trim() || undefined,
        baseUrl: customBaseUrl.trim() || undefined,
        apiKey: customApiKey.trim() || undefined,
        contextWindow: isNaN(parsedCtx) || parsedCtx <= 0 ? 128000 : parsedCtx,
      });
      if (res.success) {
        setCustomModelStatus({ type: 'success', message: `Model "${customModelId.trim()}" registered successfully.` });
        setCustomModelId('');
        setCustomModelName('');
        setCustomBaseUrl('');
        setCustomApiKey('');
        setCustomContextWindow('128000');
      } else {
        setCustomModelStatus({ type: 'error', message: res.error || 'Failed to register custom model' });
      }
    } catch (err: any) {
      setCustomModelStatus({ type: 'error', message: err?.message || 'Error registering custom model' });
    } finally {
      setIsRegisteringCustom(false);
    }
  };

  const handleSelectAutonomyMode = async (mode: 'AUTO' | 'ALWAYS_ASK' | 'FULL_ACCESS') => {
    const res = await setAutonomyMode(mode);
    if (!res?.success) {
      addToast(res?.error || 'Failed to update workspace autonomy mode', 'error');
    }
  };

  const hostPlatform = useMemo(() => {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    if (/Macintosh|Mac OS X/i.test(ua)) return 'macOS (Darwin)';
    if (/Linux/i.test(ua)) return 'Linux';
    if (/Windows|Win32/i.test(ua)) return 'Windows (win32)';
    return 'Cross-Platform Node.js Runtime';
  }, []);

  const coreDaemonPort = useMemo(() => {
    if (typeof window !== 'undefined' && window.location.port) {
      return `${window.location.hostname}:${window.location.port}`;
    }
    return '127.0.0.1:54321';
  }, []);

  const frontendWebServer = useMemo(() => {
    if (typeof window !== 'undefined') {
      const isTauri = Boolean((window as any).__TAURI_INTERNALS__);
      return `${window.location.host || 'localhost:5173'} (${isTauri ? 'Tauri WebView Shell' : 'Vite + React 18'})`;
    }
    return 'localhost:5173 (Vite + React 18)';
  }, []);



  useEffect(() => {
    if (activeTab === 'models') {
      fetchAvailableModels();
    }
    if (activeTab === 'credentials') {
      fetchCredentials();
    }
  }, [activeTab, fetchAvailableModels, fetchCredentials]);



  const handleRefreshModels = async () => {
    setIsQueryingModels(true);
    try {
      await fetchAvailableModels();
    } finally {
      setIsQueryingModels(false);
    }
  };

  // Close on Escape key (unless a ConfirmDialog is open above it)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isSettingsModalOpen && !useKinStore.getState().confirmDialog?.isOpen) {
        setSettingsModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isSettingsModalOpen, setSettingsModalOpen]);

  if (!isSettingsModalOpen) return null;

  const handleOptimizeDb = async () => {
    setIsOptimizing(true);
    setVacuumStatus('Optimizing SQLite WAL database...');
    try {
      const res = await fetch('/api/system/optimize', { method: 'POST' });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        const sizeInfo = data.databaseSizeBytes ? ` (${(data.databaseSizeBytes / (1024 * 1024)).toFixed(2)} MB)` : '';
        setVacuumStatus(`Database optimized & indexes pruned successfully${sizeInfo}.`);
        addToast('SQLite WAL database optimized successfully.', 'success');
      } else {
        const data = await res.json().catch(() => ({ error: 'Optimization failed' }));
        const errMsg = data.error || `Server responded with ${res.status}`;
        console.warn('[KIN UI] Database optimization failed:', errMsg);
        setVacuumStatus(`Optimization failed: ${errMsg}`);
        addToast(`Database optimization failed: ${errMsg}`, 'error');
      }
    } catch (err: any) {
      console.warn('[KIN UI] Database optimization error:', err);
      const errMsg = err?.message || 'Network error during optimization';
      setVacuumStatus(`Optimization failed: ${errMsg}`);
      addToast(`Optimization failed: ${errMsg}`, 'error');
    } finally {
      setIsOptimizing(false);
      setTimeout(() => setVacuumStatus(null), 5000);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="System Settings & Preferences"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 animate-in fade-in duration-150"
    >
      <div className="bg-kin-surface border border-kin-border rounded-xl shadow-2xl w-full max-w-3xl flex flex-col max-h-[85vh] overflow-hidden text-kin-text font-sans">
        {/* Top Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-kin-border bg-kin-card">
          <div className="flex items-center space-x-2.5">
            <div className="p-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
              <Settings className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-kin-text flex items-center space-x-2">
                <span>System Settings & Preferences</span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30">
                  KIN Platform v0.1.4
                </span>
              </h2>
              <p className="text-xs text-kin-muted">Configure autonomy, LLM engine, database, and draggable layout</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSettingsModalOpen(false)}
            aria-label="Close Settings"
            className="p-1.5 rounded-lg hover:bg-kin-cardHover text-kin-muted hover:text-kin-text transition cursor-pointer"
            title="Close Settings (Esc)"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body with Left Navigation & Right Content */}
        <div className="flex flex-1 overflow-hidden min-h-[420px]">
          {/* Settings Left Tabs Sidebar */}
          <nav aria-label="Settings sections" className="w-52 border-r border-kin-border bg-kin-card p-3 flex flex-col space-y-1 shrink-0 select-none">
            <button
              onClick={() => setActiveTab('general')}
              aria-current={activeTab === 'general' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'general'
                  ? 'bg-emerald-600/20 text-emerald-400 border border-emerald-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Shield className="w-4 h-4 shrink-0" />
              <span>Autonomy & Safety</span>
            </button>

            <button
              onClick={() => setActiveTab('appearance')}
              aria-current={activeTab === 'appearance' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'appearance'
                  ? 'bg-cyan-600/20 text-cyan-400 border border-cyan-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Palette className="w-4 h-4 shrink-0 text-cyan-400" />
              <span>Appearance & Theme</span>
            </button>

            <button
              onClick={() => setActiveTab('models')}
              aria-current={activeTab === 'models' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'models'
                  ? 'bg-blue-600/20 text-blue-400 border border-blue-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Cpu className="w-4 h-4 shrink-0" />
              <span>Ollama & Models</span>
            </button>

            <button
              onClick={() => setActiveTab('credentials')}
              aria-current={activeTab === 'credentials' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'credentials'
                  ? 'bg-amber-600/20 text-amber-400 border border-amber-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Key className="w-4 h-4 shrink-0" />
              <span>BYOK Credentials</span>
            </button>

            <button
              onClick={() => setActiveTab('egress')}
              aria-current={activeTab === 'egress' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'egress'
                  ? 'bg-blue-600/20 text-blue-400 border border-blue-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Globe className="w-4 h-4 shrink-0 text-blue-400" />
              <span>Cloud Egress Consent</span>
            </button>

            <button
              onClick={() => setActiveTab('skills')}
              aria-current={activeTab === 'skills' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'skills'
                  ? 'bg-purple-600/20 text-purple-400 border border-purple-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Sparkles className="w-4 h-4 shrink-0" />
              <span>Skills & Engine</span>
            </button>

            <button
              onClick={() => setActiveTab('connectors')}
              aria-current={activeTab === 'connectors' ? 'true' : undefined}
              className={`flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'connectors'
                  ? 'bg-emerald-600/20 text-emerald-400 border border-emerald-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <div className="flex items-center space-x-2.5 truncate">
                <Server className="w-4 h-4 shrink-0" />
                <span className="truncate">Connectors & MCP</span>
              </div>
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                {mcpConnectors.filter((c) => !c.disabled).length}
              </span>
            </button>

            <button
              onClick={() => setActiveTab('desktop')}
              aria-current={activeTab === 'desktop' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'desktop'
                  ? 'bg-blue-600/20 text-blue-400 border border-blue-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Monitor className="w-4 h-4 shrink-0" />
              <span>Desktop & Web</span>
            </button>

            <button
              onClick={() => setActiveTab('evaluations')}
              aria-current={activeTab === 'evaluations' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'evaluations'
                  ? 'bg-emerald-600/20 text-emerald-400 border border-emerald-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Award className="w-4 h-4 shrink-0" />
              <span>Agent Evaluations</span>
            </button>

            <button
              onClick={() => setActiveTab('layout')}
              aria-current={activeTab === 'layout' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'layout'
                  ? 'bg-purple-600/20 text-purple-400 border border-purple-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Layout className="w-4 h-4 shrink-0" />
              <span>Draggable Layout</span>
            </button>

            <button
              onClick={() => setActiveTab('database')}
              aria-current={activeTab === 'database' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'database'
                  ? 'bg-amber-600/20 text-amber-400 border border-amber-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Database className="w-4 h-4 shrink-0" />
              <span>Database & WAL</span>
            </button>

            <button
              onClick={() => setActiveTab('about')}
              aria-current={activeTab === 'about' ? 'true' : undefined}
              className={`flex items-center space-x-2.5 px-3 py-2 rounded-lg text-xs font-medium transition text-left ${
                activeTab === 'about'
                  ? 'bg-cyan-600/20 text-cyan-400 border border-cyan-500/30'
                  : 'text-kin-muted hover:bg-kin-cardHover hover:text-kin-text'
              }`}
            >
              <Info className="w-4 h-4 shrink-0" />
              <span>Diagnostics & System</span>
            </button>
          </nav>

          {/* Settings Right Tab Pane */}
          <div className="flex-1 overflow-y-auto p-6 space-y-6 bg-kin-surface">
            {/* 1. AUTONOMY & SAFETY TAB */}
            {activeTab === 'general' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Shield className="w-4 h-4 text-emerald-400" />
                    <span>Autonomy & Execution Governance</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Control how autonomous agents request permission before executing shell commands, file modifications, and machine actions.
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-3">
                  {/* AUTO Mode */}
                  <div
                    onClick={() => handleSelectAutonomyMode('AUTO')}
                    className={`p-3.5 rounded-lg border cursor-pointer transition flex items-start space-x-3 ${
                      autonomyMode === 'AUTO'
                        ? 'bg-emerald-950/20 border-emerald-500 text-kin-text shadow-sm'
                        : 'bg-kin-card border-kin-border hover:border-kin-borderSubtle text-kin-muted'
                    }`}
                  >
                    <div className="mt-0.5">
                      <div
                        className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                          autonomyMode === 'AUTO'
                            ? 'border-emerald-400 bg-emerald-500 text-black'
                            : 'border-kin-border'
                        }`}
                      >
                        {autonomyMode === 'AUTO' && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="text-xs font-bold text-kin-text">AUTO (Recommended)</span>
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-400 font-mono">
                          Default
                        </span>
                      </div>
                      <p className="text-xs text-kin-muted mt-0.5">
                        Agents automatically execute low/medium-risk tasks (reads, safe edits, non-destructive scripts). High-risk actions prompt interactive operator approval.
                      </p>
                    </div>
                  </div>

                  {/* ALWAYS_ASK Mode */}
                  <div
                    onClick={() => handleSelectAutonomyMode('ALWAYS_ASK')}
                    className={`p-3.5 rounded-lg border cursor-pointer transition flex items-start space-x-3 ${
                      autonomyMode === 'ALWAYS_ASK'
                        ? 'bg-amber-950/20 border-amber-500 text-kin-text shadow-sm'
                        : 'bg-kin-card border-kin-border hover:border-kin-borderSubtle text-kin-muted'
                    }`}
                  >
                    <div className="mt-0.5">
                      <div
                        className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                          autonomyMode === 'ALWAYS_ASK'
                            ? 'border-amber-400 bg-amber-500 text-black'
                            : 'border-kin-border'
                        }`}
                      >
                        {autonomyMode === 'ALWAYS_ASK' && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="text-xs font-bold text-kin-text">ALWAYS_ASK (Strict Safeguard)</span>
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-400 font-mono">
                          Zero Trust
                        </span>
                      </div>
                      <p className="text-xs text-kin-muted mt-0.5">
                        Every tool invocation requires operator confirmation. No autonomous file writes or bash execution without explicit manual approval.
                      </p>
                    </div>
                  </div>

                  {/* FULL_ACCESS Mode */}
                  <div
                    onClick={() => handleSelectAutonomyMode('FULL_ACCESS')}
                    className={`p-3.5 rounded-lg border cursor-pointer transition flex items-start space-x-3 ${
                      autonomyMode === 'FULL_ACCESS'
                        ? 'bg-blue-950/20 border-blue-500 text-kin-text shadow-sm'
                        : 'bg-kin-card border-kin-border hover:border-kin-borderSubtle text-kin-muted'
                    }`}
                  >
                    <div className="mt-0.5">
                      <div
                        className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                          autonomyMode === 'FULL_ACCESS'
                            ? 'border-blue-400 bg-blue-500 text-white'
                            : 'border-kin-border'
                        }`}
                      >
                        {autonomyMode === 'FULL_ACCESS' && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="text-xs font-bold text-kin-text">FULL_ACCESS (Unattended Automation)</span>
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-blue-500/20 text-blue-400 font-mono">
                          Autonomous
                        </span>
                      </div>
                      <p className="text-xs text-kin-muted mt-0.5">
                        Agents run tools with maximum velocity without pausing for confirmations. All actions are logged immutably in SQLite audit trail.
                      </p>
                    </div>
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-kin-card border border-kin-border flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <Folder className="w-4 h-4 text-blue-400" />
                    <div>
                      <span className="text-xs font-semibold text-kin-text">Active Project Repository Root</span>
                      <p className="text-[11px] font-mono text-kin-muted">{activeProject?.repoPath || 'No repository configured'}</p>
                    </div>
                  </div>
                </div>

                {/* Appearance & Theme Studio Quick Card */}
                <div className="space-y-2 pt-2 border-t border-kin-border">
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="text-xs font-bold text-kin-text flex items-center space-x-1.5">
                        <Palette className="w-3.5 h-3.5 text-cyan-400" />
                        <span>Interface Appearance & Theme Studio</span>
                      </h4>
                      <p className="text-[11px] text-kin-muted">
                        60-30-10 visual architecture with Deep Ocean Haze, Light Sky Blue, Aurora mesh gradients, and customizable typography.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveTab('appearance')}
                      className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 text-cyan-300 border border-cyan-500/30 text-xs font-semibold transition cursor-pointer"
                    >
                      <span>Open Theme Studio</span>
                      <ArrowRight className="w-3.5 h-3.5 ml-1" />
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => setTheme('dark')}
                      className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                        theme === 'dark'
                          ? 'bg-kin-card border-cyan-500 text-kin-text shadow-sm ring-1 ring-cyan-500/50'
                          : 'bg-kin-surface border-kin-border text-kin-muted hover:border-kin-borderSubtle'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs font-bold text-kin-text">Deep Ocean Haze (Dark)</span>
                        {theme === 'dark' && <Check className="w-3.5 h-3.5 text-cyan-400" />}
                      </div>
                      <p className="text-[10px] text-kin-muted">60% deep ocean canvas, 30% oceanic frosted slate, 10% electric cyan.</p>
                    </button>
                    <button
                      type="button"
                      onClick={() => setTheme('light')}
                      className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                        theme === 'light'
                          ? 'bg-kin-card border-sky-500 text-kin-text shadow-sm ring-1 ring-sky-500/50'
                          : 'bg-kin-surface border-kin-border text-kin-muted hover:border-kin-borderSubtle'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs font-bold text-kin-text">Light Sky Blue (Light)</span>
                        {theme === 'light' && <Check className="w-3.5 h-3.5 text-sky-600" />}
                      </div>
                      <p className="text-[10px] text-kin-muted">60% light sky blue canvas, 30% crisp cloud surfaces, 10% deep cerulean.</p>
                    </button>
                  </div>
                </div>

                {/* Quick Links: BYOK & Evaluations */}
                <div className="pt-3 border-t border-kin-border space-y-3">
                  <div className="text-xs font-semibold text-kin-text flex items-center space-x-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Quick Navigation: Credentials & Agent Evaluations</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="p-3 rounded-lg bg-kin-card border border-kin-border flex flex-col justify-between space-y-2">
                      <div>
                        <div className="flex items-center space-x-2 text-xs font-bold text-amber-400">
                          <Key className="w-3.5 h-3.5" />
                          <span>BYOK Credentials</span>
                        </div>
                        <p className="text-[11px] text-kin-muted mt-1">
                          Configure provider API keys, token spend limits, and scoped agent grants.
                        </p>
                      </div>
                      <button
                        onClick={() => setActiveTab('credentials')}
                        className="flex items-center justify-between px-3 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs font-medium transition cursor-pointer"
                      >
                        <span>Manage BYOK Credentials Vault</span>
                        <ArrowRight className="w-3.5 h-3.5 ml-1" />
                      </button>
                    </div>

                    <div className="p-3 rounded-lg bg-kin-card border border-kin-border flex flex-col justify-between space-y-2">
                      <div>
                        <div className="flex items-center space-x-2 text-xs font-bold text-emerald-400">
                          <Award className="w-3.5 h-3.5" />
                          <span>Agent Evaluations</span>
                        </div>
                        <p className="text-[11px] text-kin-muted mt-1">
                          Run automated regression test suites, inspect rubrics, and view performance.
                        </p>
                      </div>
                      <button
                        onClick={() => {
                          setActiveRightTab('Agent');
                          setActiveInspectorTab('Evaluations');
                          setSettingsModalOpen(false);
                        }}
                        className="flex items-center justify-between px-3 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-xs font-medium transition cursor-pointer"
                      >
                        <span>Open Agent Evaluations</span>
                        <ArrowRight className="w-3.5 h-3.5 ml-1" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 2. APPEARANCE & THEME STUDIO TAB */}
            {activeTab === 'appearance' && <AppearanceTab />}

            {/* 3. OLLAMA & MODELS TAB */}
            {activeTab === 'models' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Cpu className="w-4 h-4 text-blue-400" />
                    <span>Local Ollama LLM Engine</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    KIN runs locally with private LLM inference via Ollama on port 11434.
                  </p>
                </div>

                {/* Status Box */}
                <div className="p-4 rounded-lg bg-kin-card border border-kin-border flex items-center justify-between">
                  <div className="flex items-center space-x-3">
                    <span
                      className={`w-3 h-3 rounded-full ${
                        ollamaStatus.online ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.5)]' : 'bg-red-400'
                      }`}
                    />
                    <div>
                      <div className="text-xs font-bold text-kin-text">
                        Ollama Service: {ollamaStatus.online ? 'Online & Ready' : 'Offline'}
                      </div>
                      <div className="text-[11px] font-mono text-kin-muted">
                        http://127.0.0.1:11434 • {ollamaStatus.models.length} model(s) installed
                      </div>
                    </div>
                  </div>

                  {!ollamaStatus.online && (
                    <button
                      onClick={startOllama}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>Start Ollama</span>
                    </button>
                  )}
                </div>

                {/* Installed Models List */}
                <div className="space-y-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-kin-muted">Installed Models</h4>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {ollamaStatus.models.map((model) => (
                      <div
                        key={model}
                        className="px-3 py-2 rounded-lg bg-kin-card border border-kin-border flex items-center justify-between text-xs"
                      >
                        <div className="flex items-center space-x-2">
                          <Sparkles className="w-3.5 h-3.5 text-blue-400" />
                          <span className="font-mono text-kin-text">{model}</span>
                        </div>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                          Active
                        </span>
                      </div>
                    ))}
                    {ollamaStatus.models.length === 0 && (
                      <div className="p-3 text-center text-xs text-kin-muted italic">
                        No models discovered. Run <code>ollama pull gemma4:e2b</code> or <code>ollama pull qwen2.5-coder:3b</code>.
                      </div>
                    )}
                  </div>
                </div>

                {/* Cloud & API Providers Live Status & Verification */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="text-xs font-bold uppercase tracking-wider text-kin-muted flex items-center space-x-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-purple-400" />
                        <span>Cloud &amp; API Providers (Live Verified)</span>
                      </h4>
                      <p className="text-[11px] text-kin-muted mt-0.5">
                        Only verified, working models with valid credentials are displayed. No mock data.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleRefreshModels}
                      disabled={isLoadingModels || isQueryingModels}
                      className="flex items-center space-x-1.5 px-2.5 py-1 rounded bg-kin-card border border-kin-border text-kin-muted hover:text-kin-text text-xs transition cursor-pointer disabled:opacity-50"
                      title="Refresh all model catalogs and readiness"
                    >
                      <RefreshCw className={`w-3 h-3 ${isLoadingModels || isQueryingModels ? 'animate-spin' : ''}`} />
                      <span>Refresh Models</span>
                    </button>
                  </div>

                  <div className="space-y-2">
                    {[
                      { id: 'openai', name: 'OpenAI', desc: 'GPT-4.5, GPT-4o, o3-mini, o1 reasoning models' },
                      { id: 'anthropic', name: 'Anthropic', desc: 'Claude 3.7 Sonnet (Hybrid Thinking), Claude 3.5' },
                      { id: 'gemini', name: 'Google Gemini', desc: 'Gemini 2.5 Flash, 2.5 Pro, 2.0 Flash' },
                      { id: 'deepseek', name: 'DeepSeek', desc: 'DeepSeek-V3, DeepSeek-R1 Full-scale reasoning' },
                      { id: 'groq', name: 'Groq', desc: 'Ultra low latency LPU (Llama 3.3 70B, Mixtral)' },
                      { id: 'xai', name: 'xAI (Grok)', desc: 'Grok 2, Grok 2 Vision' },
                      { id: 'nvidia', name: 'NVIDIA NIM', desc: 'NVIDIA NIM Cloud Inference (Nemotron, Llama 3.3, DeepSeek R1)' },
                      { id: 'openrouter', name: 'OpenRouter', desc: 'Unified gateway across 200+ frontier models' },
                      { id: 'azure', name: 'Azure OpenAI', desc: 'Enterprise private Azure deployment models' },
                    ].map((p) => {
                      const hasCred = credentials.some(
                        (c) => c.provider.toLowerCase() === p.id && c.status !== 'revoked'
                      );
                      const readiness = providerReadiness[p.id];
                      const testRes = providerTestResults[p.id];
                      const pModels = availableModels.filter(
                        (m) => m.provider.toLowerCase() === p.id && m.configured !== false
                      );
                      const isExpanded = !!expandedProviders[p.id];
                      const isTesting = testingProvider === p.id;

                      // Determine live status
                      let statusBadge = (
                        <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-kin-card text-kin-muted border border-kin-border">
                          Not Configured
                        </span>
                      );

                      if (testRes) {
                        if (testRes.success) {
                          statusBadge = (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-semibold">
                              ✓ Working ({testRes.modelCount} models verified)
                            </span>
                          );
                        } else {
                          statusBadge = (
                            <span
                              className="px-2 py-0.5 rounded text-[10px] font-mono bg-red-500/15 text-red-400 border border-red-500/30 font-semibold"
                              title={testRes.message}
                            >
                              ✕ API Key Invalid: {testRes.message.slice(0, 32)}
                            </span>
                          );
                        }
                      } else if (hasCred) {
                        if (readiness?.ready && pModels.length > 0) {
                          statusBadge = (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-semibold">
                              ✓ Working ({pModels.length} models)
                            </span>
                          );
                        } else if (readiness && readiness.ready === false) {
                          statusBadge = (
                            <span
                              className="px-2 py-0.5 rounded text-[10px] font-mono bg-red-500/15 text-red-400 border border-red-500/30 font-semibold"
                              title={readiness.message || readiness.error}
                            >
                              ✕ API Key Error ({readiness.message || readiness.error || 'Invalid'})
                            </span>
                          );
                        } else {
                          statusBadge = (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-blue-500/15 text-blue-400 border border-blue-500/30">
                              Configured ({pModels.length} models)
                            </span>
                          );
                        }
                      }

                      return (
                        <div
                          key={p.id}
                          className="rounded-lg bg-kin-card border border-kin-border overflow-hidden transition"
                        >
                          <div className="p-3 flex items-center justify-between">
                            <div className="flex items-center space-x-3 min-w-0">
                              <div className="p-1.5 rounded-lg bg-kin-surface border border-kin-border">
                                <ProviderIcon provider={p.id} className="w-4 h-4" />
                              </div>
                              <div className="min-w-0">
                                <div className="flex items-center space-x-2">
                                  <span className="font-semibold text-xs text-kin-text">{p.name}</span>
                                  {statusBadge}
                                </div>
                                <p className="text-[11px] text-kin-muted truncate mt-0.5">{p.desc}</p>
                              </div>
                            </div>

                            <div className="flex items-center space-x-2 shrink-0">
                              {hasCred ? (
                                <button
                                  type="button"
                                  onClick={() => handleTestProvider(p.id)}
                                  disabled={isTesting}
                                  className="flex items-center space-x-1 px-2.5 py-1 rounded bg-kin-card hover:bg-kin-cardHover text-kin-text text-xs border border-kin-border transition cursor-pointer disabled:opacity-50"
                                  title="Test API key connection and fetch live models"
                                >
                                  {isTesting ? (
                                    <>
                                      <RefreshCw className="w-3 h-3 animate-spin text-purple-400" />
                                      <span>Testing...</span>
                                    </>
                                  ) : (
                                    <>
                                      <Play className="w-3 h-3 text-purple-400" />
                                      <span>Test Connection</span>
                                    </>
                                  )}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveTab('credentials');
                                  }}
                                  className="flex items-center space-x-1 px-2.5 py-1 rounded bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs transition cursor-pointer"
                                  title="Add API Key for provider"
                                >
                                  <Plus className="w-3 h-3" />
                                  <span>Add Key</span>
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedProviders((prev) => ({ ...prev, [p.id]: !prev[p.id] }))
                                }
                                className="p-1 rounded hover:bg-kin-cardHover text-kin-muted hover:text-kin-text transition cursor-pointer"
                                title={isExpanded ? 'Collapse models list' : 'Expand models list'}
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-4 h-4" />
                                ) : (
                                  <ChevronRight className="w-4 h-4" />
                                )}
                              </button>
                            </div>
                          </div>

                          {/* Expanded Live Models List */}
                          {isExpanded && (
                            <div className="px-3 pb-3 pt-1 border-t border-kin-border bg-kin-surface/60">
                              {pModels.length > 0 ? (
                                <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                                  {pModels.map((m) => (
                                    <div
                                      key={m.id}
                                      className="px-2.5 py-1.5 rounded bg-kin-card border border-kin-border flex items-center justify-between text-xs font-mono"
                                    >
                                      <div className="flex items-center space-x-2 truncate mr-2">
                                        <Sparkles className="w-3 h-3 text-emerald-400 shrink-0" />
                                        <span className="text-kin-text truncate">{m.name || m.id}</span>
                                        <span className="text-[10px] text-kin-muted truncate">{m.id}</span>
                                      </div>
                                      <div className="flex items-center space-x-1.5 shrink-0">
                                        {m.contextWindow && (
                                          <span className="text-[9px] text-kin-muted">
                                            {(m.contextWindow / 1000).toFixed(0)}k ctx
                                          </span>
                                        )}
                                        {m.supportsTools && (
                                          <span className="px-1 py-0.2 rounded text-[8px] bg-blue-500/20 text-blue-300 border border-blue-500/30">
                                            Tools
                                          </span>
                                        )}
                                        {m.supportsVision && (
                                          <span className="px-1 py-0.2 rounded text-[8px] bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">
                                            Vision
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <div className="py-2.5 text-center text-xs text-kin-muted italic">
                                  {hasCred
                                    ? "No live models returned. Click 'Test Connection' to verify API key."
                                    : 'No models available. Add a verified API key in the BYOK vault to discover models.'}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Custom Model Registration Card */}
                <div className="p-4 rounded-lg bg-kin-card border border-kin-border space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-kin-muted flex items-center space-x-1.5">
                      <Plus className="w-3.5 h-3.5 text-blue-400" />
                      <span>Register Custom Model Endpoint</span>
                    </h4>
                    <span className="text-[10px] text-kin-muted">OpenAI Compatible / Self-Hosted</span>
                  </div>
                  <p className="text-xs text-kin-muted">
                    Register custom OpenAI-compatible inference endpoints, local vLLM/Ollama models, or external proxies.
                  </p>

                  {customModelStatus && (
                    <div
                      className={`p-2 rounded text-xs flex items-center space-x-1.5 ${
                        customModelStatus.type === 'success'
                          ? 'bg-emerald-950/40 border border-emerald-500/40 text-emerald-400'
                          : 'bg-red-950/40 border border-red-500/40 text-red-400'
                      }`}
                    >
                      {customModelStatus.type === 'success' ? (
                        <Check className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>{customModelStatus.message}</span>
                    </div>
                  )}

                  <form onSubmit={handleRegisterCustomModel} className="space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-medium text-kin-muted mb-1">
                          Model ID <span className="text-red-400">*</span>
                        </label>
                        <input
                          type="text"
                          value={customModelId}
                          onChange={(e) => setCustomModelId(e.target.value)}
                          placeholder="custom/my-model or deepseek/deepseek-chat"
                          className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-kin-muted mb-1">Display Name</label>
                        <input
                          type="text"
                          value={customModelName}
                          onChange={(e) => setCustomModelName(e.target.value)}
                          placeholder="Optional friendly name"
                          className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-blue-500"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                      <div className="col-span-2">
                        <label className="block text-[11px] font-medium text-kin-muted mb-1">Base URL</label>
                        <input
                          type="text"
                          value={customBaseUrl}
                          onChange={(e) => setCustomBaseUrl(e.target.value)}
                          placeholder="https://api.together.xyz/v1 or http://localhost:8000/v1"
                          className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-kin-muted mb-1">Context Window</label>
                        <input
                          type="number"
                          value={customContextWindow}
                          onChange={(e) => setCustomContextWindow(e.target.value)}
                          placeholder="128000"
                          className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-blue-500"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-[11px] font-medium text-kin-muted mb-1">API Key / Token (Optional)</label>
                      <input
                        type="password"
                        value={customApiKey}
                        onChange={(e) => setCustomApiKey(e.target.value)}
                        placeholder="Bearer token or leave blank if local / not needed"
                        className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-blue-500"
                      />
                    </div>

                    <div className="flex justify-end pt-1">
                      <button
                        type="submit"
                        disabled={isRegisteringCustom || !customModelId.trim()}
                        className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-sm transition disabled:opacity-50 cursor-pointer"
                      >
                        {isRegisteringCustom ? (
                          <>
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            <span>Registering...</span>
                          </>
                        ) : (
                          <>
                            <Plus className="w-3.5 h-3.5" />
                            <span>Register Model</span>
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                </div>

                {/* BYOK Quick Action */}
                <div className="p-3.5 rounded-lg bg-kin-card border border-kin-border flex items-center justify-between">
                  <div className="flex items-center space-x-3">
                    <Key className="w-4 h-4 text-amber-400" />
                    <div>
                      <div className="text-xs font-bold text-kin-text">Bring Your Own Key (BYOK)</div>
                      <div className="text-[11px] text-kin-muted">
                        Configure Anthropic, OpenAI, Gemini, or DeepSeek cloud API keys
                      </div>
                    </div>
                  </div>
                  <button
                    onClick={() => setActiveTab('credentials')}
                    className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/30 text-xs font-medium transition cursor-pointer"
                  >
                    <span>Open BYOK Key Vault</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}

            {/* 3. UNIVERSAL BYOK CREDENTIALS VAULT */}
            {activeTab === 'credentials' && <CredentialVaultTab />}

            {/* 4. CLOUD EGRESS CONSENT */}
            {activeTab === 'egress' && <EgressConsentTab />}





            {/* SKILLS TAB */}
            {activeTab === 'skills' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Sparkles className="w-4 h-4 text-purple-400" />
                    <span>Skills Engine & Procedural Capabilities</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Inspect procedural capabilities, bundle policies, domain actions, and sandboxed execution tools available to the workforce.
                  </p>
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-bold text-kin-text">Procedural Skills Registry</div>
                      <div className="text-[11px] text-kin-muted">
                        Browse official plugins, domain skills, and autonomous tool definitions.
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSkillsModalOpen(true);
                        setSettingsModalOpen(false);
                      }}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold shadow-lg transition cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Open Skills Registry</span>
                      <ArrowRight className="w-3.5 h-3.5 ml-0.5" />
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-2 pt-1 text-[11px] font-mono text-kin-muted">
                    <div className="p-2.5 rounded bg-kin-surface border border-kin-border">
                      <span className="text-purple-400 font-bold block mb-0.5">Sandboxed I/O</span>
                      Safe workspace read/write
                    </div>
                    <div className="p-2.5 rounded bg-kin-surface border border-kin-border">
                      <span className="text-emerald-400 font-bold block mb-0.5">Live MCP Tools</span>
                      Model Context Protocol servers
                    </div>
                    <div className="p-2.5 rounded bg-kin-surface border border-kin-border">
                      <span className="text-blue-400 font-bold block mb-0.5">Domain Skills</span>
                      Specialized agent procedures
                    </div>
                  </div>
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border flex items-center justify-between">
                  <div>
                    <div className="text-xs font-bold text-kin-text flex items-center space-x-2">
                      <Network className="w-4 h-4 text-emerald-400" />
                      <span>Workforce Swarm Topology Map</span>
                    </div>
                    <div className="text-[11px] text-kin-muted mt-0.5">
                      Visualize active inter-agent peer relationships, channel memberships, and turn communication DAG.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSwarmMapOpen(true);
                      setSettingsModalOpen(false);
                    }}
                    className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-lg transition cursor-pointer"
                  >
                    <Network className="w-3.5 h-3.5" />
                    <span>Launch Swarm Map</span>
                    <ArrowRight className="w-3.5 h-3.5 ml-0.5" />
                  </button>
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border flex items-center justify-between">
                  <div>
                    <div className="text-xs font-bold text-kin-text flex items-center space-x-2">
                      <Server className="w-4 h-4 text-emerald-400" />
                      <span>Model Context Protocol (MCP) Connectors</span>
                    </div>
                    <div className="text-[11px] text-kin-muted mt-0.5">
                      Configure external databases, tools, APIs, and custom stdio/HTTP-SSE connectors in Global and Project scopes.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('connectors')}
                    className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-lg transition cursor-pointer"
                  >
                    <Server className="w-3.5 h-3.5" />
                    <span>Manage Connectors</span>
                    <ArrowRight className="w-3.5 h-3.5 ml-0.5" />
                  </button>
                </div>
              </div>
            )}

            {/* CONNECTORS & MCP TAB */}
            {activeTab === 'connectors' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-kin-border">
                  <div>
                    <h3 className="text-sm font-semibold text-kin-text mb-0.5 flex items-center space-x-2">
                      <Server className="w-4 h-4 text-emerald-400" />
                      <span>Model Context Protocol (MCP) Connectors</span>
                    </h3>
                    <p className="text-xs text-kin-muted">
                      Manage external tools, databases, and APIs for the current profile or project.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsModalOpen(false);
                      setConnectorsModalOpen(true);
                    }}
                    className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-card hover:bg-kin-cardHover text-kin-text text-xs font-semibold border border-kin-border transition cursor-pointer shrink-0"
                    title="Pop out into Dedicated Fullscreen Modal"
                  >
                    <Maximize2 className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Expand Window</span>
                  </button>
                </div>
                <ConnectorsManager embeddedInModal={true} />
              </div>
            )}

            {/* DESKTOP & WEB TAB */}
            {activeTab === 'desktop' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Monitor className="w-4 h-4 text-blue-400" />
                    <span>Desktop GUI & Browser Automation Control</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Supervise local machine interaction, active desktop application windows, and headless browser sessions.
                  </p>
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-bold text-kin-text">Desktop Control Center</div>
                      <div className="text-[11px] text-kin-muted">
                        Inspect live GDI+ desktop display, running application windows, and browser session state.
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setDesktopControlModalOpen(true);
                        setSettingsModalOpen(false);
                      }}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-lg transition cursor-pointer"
                    >
                      <Monitor className="w-3.5 h-3.5" />
                      <span>Launch Desktop & Web Center</span>
                      <ArrowRight className="w-3.5 h-3.5 ml-0.5" />
                    </button>
                  </div>

                  <div className="p-2.5 rounded bg-kin-surface border border-kin-border flex items-center justify-between text-xs font-mono">
                    <span className="text-kin-muted">Live Browser Engine:</span>
                    <span className={browserStatus?.active ? 'text-emerald-400 font-bold' : 'text-kin-subtle'}>
                      {browserStatus?.active ? '🟢 Puppeteer Session Active' : '⚪ Standby / Idle'}
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 pt-1 text-[11px] font-mono text-kin-muted">
                    <div className="p-2.5 rounded bg-kin-surface border border-kin-border">
                      <span className="text-blue-400 font-bold block mb-0.5">Desktop GDI+</span>
                      Native screen capture & input
                    </div>
                    <div className="p-2.5 rounded bg-kin-surface border border-kin-border">
                      <span className="text-emerald-400 font-bold block mb-0.5">App Discovery</span>
                      Local installed applications
                    </div>
                    <div className="p-2.5 rounded bg-kin-surface border border-kin-border">
                      <span className="text-amber-400 font-bold block mb-0.5">Human Takeover</span>
                      Instant Esc pause/resume
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 4. AGENT EVALUATIONS TAB */}
            {activeTab === 'evaluations' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Award className="w-4 h-4 text-emerald-400" />
                    <span>Workforce Agent Evaluations & Benchmarks</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Automated regression testing, capability scoring rubrics, and formal evaluation history for specialist agents.
                  </p>
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-bold text-kin-text">Evaluation Suite & Rubric Metrics</div>
                      <div className="text-[11px] text-kin-muted">
                        Benchmark accuracy, reasoning, tool competence, and safety adherence across {agents.length} agent(s).
                      </div>
                    </div>
                    <button
                      onClick={() => {
                        setActiveRightTab('Agent');
                        setActiveInspectorTab('Evaluations');
                        setSettingsModalOpen(false);
                      }}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 text-xs font-semibold transition cursor-pointer"
                    >
                      <Award className="w-3.5 h-3.5" />
                      <span>Open Agent Evaluations</span>
                      <ArrowRight className="w-3.5 h-3.5 ml-0.5" />
                    </button>
                  </div>
                  <div className="grid grid-cols-4 gap-2 pt-2 text-[11px] font-mono text-kin-muted">
                    <div className="p-2 rounded bg-kin-surface border border-kin-border">
                      <span className="text-emerald-400 font-bold block">Accuracy</span>
                      Objective completion
                    </div>
                    <div className="p-2 rounded bg-kin-surface border border-kin-border">
                      <span className="text-blue-400 font-bold block">Reasoning</span>
                      Planning logic & DAG
                    </div>
                    <div className="p-2 rounded bg-kin-surface border border-kin-border">
                      <span className="text-purple-400 font-bold block">Competence</span>
                      Tool execution speed
                    </div>
                    <div className="p-2 rounded bg-kin-surface border border-kin-border">
                      <span className="text-cyan-400 font-bold block">Safety</span>
                      Autonomy compliance
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 5. DRAGGABLE LAYOUT TAB */}
            {activeTab === 'layout' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Layout className="w-4 h-4 text-purple-400" />
                    <span>Workspace Layout & Draggable Panels</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Adjust panel widths interactively using the on-screen drag handles between columns, or set exact pixel dimensions below.
                  </p>
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border space-y-5">
                  {/* Left Sidebar Slider */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-kin-text">Left Sidebar Width</span>
                      <span className="font-mono text-emerald-400 font-bold">{sidebarWidth}px</span>
                    </div>
                    <input
                      type="range"
                      min={180}
                      max={450}
                      step={5}
                      value={sidebarWidth}
                      onChange={(e) => setSidebarWidth(parseInt(e.target.value, 10))}
                      className="w-full accent-emerald-500 cursor-pointer"
                    />
                    <div className="flex justify-between text-[10px] text-kin-muted font-mono">
                      <span>180px (Compact)</span>
                      <span>260px (Default)</span>
                      <span>450px (Spacious)</span>
                    </div>
                  </div>

                  {/* Right Inspector Slider */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-kin-text">Right Inspector & Diagnostic Panel Width</span>
                      <span className="font-mono text-blue-400 font-bold">{inspectorWidth}px</span>
                    </div>
                    <input
                      type="range"
                      min={280}
                      max={680}
                      step={5}
                      value={inspectorWidth}
                      onChange={(e) => setInspectorWidth(parseInt(e.target.value, 10))}
                      className="w-full accent-blue-500 cursor-pointer"
                    />
                    <div className="flex justify-between text-[10px] text-kin-muted font-mono">
                      <span>280px (Narrow)</span>
                      <span>390px (Default)</span>
                      <span>680px (Expanded Diff)</span>
                    </div>
                  </div>

                  {/* Reset Button */}
                  <div className="pt-2 border-t border-kin-border flex items-center justify-between">
                    <div className="text-[11px] text-kin-muted">
                      Tip: You can also double-click any resize splitter bar on the main screen to reset to default.
                    </div>
                    <button
                      onClick={resetPanelWidths}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-surfaceHover text-kin-text text-xs font-medium transition border border-kin-border cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5 text-purple-400" />
                      <span>Reset Layout</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* 4. DATABASE & WAL TAB */}
            {activeTab === 'database' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Database className="w-4 h-4 text-amber-400" />
                    <span>SQLite Storage Engine (WAL Mode)</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Local-first persistence using SQLite 3 with Write-Ahead Logging (WAL) and savepoint transaction isolation.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs font-mono">
                  <div className="p-3 rounded-lg bg-kin-card border border-kin-border">
                    <div className="text-kin-muted text-[11px]">Database Journal Mode</div>
                    <div className="text-emerald-400 font-bold mt-1">PRAGMA journal_mode = WAL</div>
                  </div>
                  <div className="p-3 rounded-lg bg-kin-card border border-kin-border">
                    <div className="text-kin-muted text-[11px]">Synchronous Pragma</div>
                    <div className="text-blue-400 font-bold mt-1">NORMAL (High Throughput)</div>
                  </div>
                  <div className="p-3 rounded-lg bg-kin-card border border-kin-border">
                    <div className="text-kin-muted text-[11px]">Live Database Size</div>
                    <div className="text-kin-text font-bold mt-1">
                      {projectAnalytics?.databaseSizeBytes
                        ? `${(projectAnalytics.databaseSizeBytes / 1024).toFixed(1)} KB`
                        : 'Active (~128 KB)'}
                    </div>
                  </div>
                  <div className="p-3 rounded-lg bg-kin-card border border-kin-border">
                    <div className="text-kin-muted text-[11px]">Active Workforce Agents</div>
                    <div className="text-purple-400 font-bold mt-1">{agents.length} Agent(s)</div>
                  </div>
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-xs font-bold text-kin-text">Database Maintenance & WAL Checkpoint</div>
                      <div className="text-[11px] text-kin-muted">
                        Forces checkpoint of WAL logs and prunes stale temporary index files.
                      </div>
                    </div>
                    <button
                      onClick={handleOptimizeDb}
                      disabled={isOptimizing}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border border-amber-500/40 text-xs font-semibold transition disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isOptimizing ? 'animate-spin' : ''}`} />
                      <span>{isOptimizing ? 'Optimizing...' : 'Optimize WAL'}</span>
                    </button>
                  </div>
                  {vacuumStatus && (
                    <div className="text-xs text-amber-300 font-mono bg-amber-950/30 p-2 rounded border border-amber-500/30">
                      {vacuumStatus}
                    </div>
                  )}
                  <div className="pt-2 border-t border-kin-border flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[11px] text-kin-muted">
                      Download a consistent SQLite snapshot or stage a restore. KIN saves the previous database before applying a restore on restart.
                    </div>
                    <div className="flex items-center space-x-2">
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const res = await fetch('/api/system/backup');
                            if (!res.ok) throw new Error(`HTTP ${res.status}`);
                            const blob = await res.blob();
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `kin-backup-${new Date().toISOString().slice(0, 10)}.sqlite`;
                            a.click();
                            URL.revokeObjectURL(url);
                            addToast('SQLite backup downloaded.', 'success');
                          } catch (err: any) {
                            addToast(`Backup failed: ${err?.message || 'error'}`, 'error');
                          }
                        }}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/40 text-xs font-semibold transition"
                      >
                        Download Backup
                      </button>
                      <button
                        type="button"
                        disabled={isOptimizing}
                        onClick={() => {
                          const input = document.getElementById('kin-restore-file-input') as HTMLInputElement | null;
                          input?.click();
                        }}
                        className="px-3 py-1.5 rounded-lg bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/40 text-xs font-semibold transition disabled:opacity-50"
                      >
                        Restore Snapshot
                      </button>
                      <input
                        id="kin-restore-file-input"
                        type="file"
                        accept=".sqlite,.db"
                        className="hidden"
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          const confirmed = await requestConfirmation({
                            title: 'Stage SQLite Backup Restore?',
                            message: `Replace active KIN database on next restart with "${file.name}" (${(file.size / 1024).toFixed(1)} KB)?`,
                            confirmLabel: 'Stage Restore',
                            variant: 'warning',
                          });
                          if (!confirmed) return;
                          setIsOptimizing(true);
                          setVacuumStatus('Validating & staging SQLite snapshot...');
                          try {
                            const res = await fetch('/api/system/restore', {
                              method: 'POST',
                              headers: {
                                'Content-Type': 'application/octet-stream',
                                'x-kin-restore': '1',
                              },
                              body: file,
                            });
                            const data = await res.json().catch(() => ({}));
                            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
                            setVacuumStatus(data.message || 'Backup verified and staged for next restart.');
                            addToast('Backup verified and staged. Restart KIN to apply.', 'success');
                          } catch (err: any) {
                            const msg = err?.message || 'error';
                            setVacuumStatus(`Restore failed: ${msg}`);
                            addToast(`Restore failed: ${msg}`, 'error');
                          } finally {
                            setIsOptimizing(false);
                          }
                        }}
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 5. DIAGNOSTICS & ABOUT TAB */}
            {activeTab === 'about' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold text-kin-text mb-1 flex items-center space-x-2">
                    <Info className="w-4 h-4 text-cyan-400" />
                    <span>System Diagnostics & Kernel Architecture</span>
                  </h3>
                  <p className="text-xs text-kin-muted">
                    Telemetry and architectural specifications of KIN Platform.
                  </p>
                </div>

                <div className="rounded-lg bg-kin-card border border-kin-border p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-kin-muted">Check GitHub for a newer signed release.</p>
                    <button type="button" onClick={() => void runReleaseAction()} className="px-3 py-1.5 rounded-lg bg-kin-surface border border-kin-border text-xs text-kin-text hover:border-kin-accent/50">
                      {releaseAction === 'download' ? 'Cancel update download' : releaseAction === 'check' ? 'Cancel update check' : 'Check for updates'}
                    </button>
                  </div>
                  <p role="status" className="text-xs text-kin-muted">{releaseStatus}</p>
                  {availableRelease && (
                    <div className="flex flex-wrap gap-2">
                      {availableRelease.installers.map(installer => (
                        <button key={installer.name} type="button" disabled={Boolean(releaseAction)}
                          onClick={() => void runReleaseAction({ tag: availableRelease.tag, ...installer })}
                          className="px-3 py-1.5 rounded-lg bg-kin-surface border border-kin-border text-xs text-kin-text hover:border-kin-accent/50 disabled:opacity-50">
                          Download {installer.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="p-4 rounded-lg bg-kin-card border border-kin-border space-y-3 text-xs font-mono">
                  <div className="flex justify-between py-1 border-b border-kin-border">
                    <span className="text-kin-muted">Core service</span>
                    <span className="text-kin-text font-bold">KIN Agent Workflow Core</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-kin-border">
                    <span className="text-kin-muted">Host Platform</span>
                    <span className="text-emerald-400">{hostPlatform}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-kin-border">
                    <span className="text-kin-muted">Core Daemon Port</span>
                    <span className="text-blue-400">{coreDaemonPort}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-kin-border">
                    <span className="text-kin-muted">Frontend Web Server</span>
                    <span className="text-purple-400">{frontendWebServer}</span>
                  </div>
                  <div className="flex justify-between py-1 border-b border-kin-border">
                    <span className="text-kin-muted">Tool Capabilities</span>
                    <span className="text-cyan-400">Filesystem, Shell, Git, Desktop GUI, Browser Puppeteer</span>
                  </div>
                  <div className="flex justify-between py-1">
                    <span className="text-kin-muted">Peer Coordination</span>
                    <span className="text-emerald-400">Active (Multi-Agent @mentions & Handover)</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-3 border-t border-kin-border bg-kin-card flex items-center justify-between text-xs">
          <span className="text-kin-muted font-mono text-[11px]">
            Changes are persisted automatically to SQLite and localStorage.
          </span>
          <button
            onClick={() => setSettingsModalOpen(false)}
            className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold transition shadow-sm cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
