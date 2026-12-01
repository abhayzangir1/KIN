import React, { useEffect, useState, useRef, useCallback, Suspense } from 'react';
import { TitleBar } from './components/layout/TitleBar.js';
import { WorkbenchLayout } from './components/layout/WorkbenchLayout.js';
import { HeaderBar } from './components/HeaderBar.js';
import { AgentInspector } from './components/AgentInspector.js';
import { ToastContainer } from './components/ToastContainer.js';
import { ModelOnboardingBanner } from './components/ModelOnboardingBanner.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { useKinStore } from './store/kinStore.js';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts.js';
import { applyThemeToDom } from './utils/themeEngine.js';

// Lazy-loaded heavy modals to eliminate background hook overhead and optimize initial bundle
const NewProjectModal = React.lazy(() => import('./components/NewProjectModal.js').then(m => ({ default: m.NewProjectModal })));
const CreateChannelModal = React.lazy(() => import('./components/CreateChannelModal.js').then(m => ({ default: m.CreateChannelModal })));
const AddAgentModal = React.lazy(() => import('./components/AddAgentModal.js').then(m => ({ default: m.AddAgentModal })));
const CreateGoalModal = React.lazy(() => import('./components/CreateGoalModal.js').then(m => ({ default: m.CreateGoalModal })));
const CreateTaskModal = React.lazy(() => import('./components/CreateTaskModal.js').then(m => ({ default: m.CreateTaskModal })));
const ModelSelectorModal = React.lazy(() => import('./components/ModelSelectorModal.js').then(m => ({ default: m.ModelSelectorModal })));
const AddProviderModal = React.lazy(() => import('./components/AddProviderModal.js').then(m => ({ default: m.AddProviderModal })));
const ModelUnavailablePromptModal = React.lazy(() => import('./components/ModelUnavailablePromptModal.js').then(m => ({ default: m.ModelUnavailablePromptModal })));
const SettingsModal = React.lazy(() => import('./components/SettingsModal.js').then(m => ({ default: m.SettingsModal })));
const SwarmMap = React.lazy(() => import('./components/SwarmMap.js').then(m => ({ default: m.SwarmMap })));
const SkillsModal = React.lazy(() => import('./components/SkillsModal.js').then(m => ({ default: m.SkillsModal })));
const ConnectorsModal = React.lazy(() => import('./components/ConnectorsModal.js').then(m => ({ default: m.ConnectorsModal })));
const AutomationsModal = React.lazy(() => import('./components/AutomationsModal.js').then(m => ({ default: m.AutomationsModal })));
const DesktopControlModal = React.lazy(() => import('./components/DesktopControlModal.js').then(m => ({ default: m.DesktopControlModal })));
const DecisionsModal = React.lazy(() => import('./components/DecisionsModal.js').then(m => ({ default: m.DecisionsModal })));
const AgentSettingsModal = React.lazy(() => import('./components/AgentSettingsModal.js').then(m => ({ default: m.AgentSettingsModal })));
const WorkforceManagerModal = React.lazy(() => import('./components/workforce/WorkforceManagerModal.js').then(m => ({ default: m.WorkforceManagerModal })));
const FilePreviewModal = React.lazy(() => import('./components/files/FilePreviewModal.js').then(m => ({ default: m.FilePreviewModal })));
const TokenPairingModal = React.lazy(() => import('./components/TokenPairingModal.js').then(m => ({ default: m.TokenPairingModal })));
const OnboardingWizardModal = React.lazy(() => import('./components/OnboardingWizardModal.js').then(m => ({ default: m.OnboardingWizardModal })));
const CommandPalette = React.lazy(() => import('./components/CommandPalette.js').then(m => ({ default: m.CommandPalette })));

export const App: React.FC = () => {
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);

  const toggleCommandPalette = useCallback(() => {
    setIsCommandPaletteOpen((prev) => !prev);
  }, []);

  const closeCommandPalette = useCallback(() => {
    setIsCommandPaletteOpen(false);
  }, []);

  useKeyboardShortcuts({
    isCommandPaletteOpen,
    onToggleCommandPalette: toggleCommandPalette,
    onCloseCommandPalette: closeCommandPalette,
  });

  const fetchState = useKinStore((s) => s.fetchState);
  const initSSE = useKinStore((s) => s.initSSE);
  const closeSSE = useKinStore((s) => s.closeSSE);
  const isInspectorOpen = useKinStore((s) => s.isInspectorOpen);
  const setInspectorOpen = useKinStore((s) => s.setInspectorOpen);
  const themeSettings = useKinStore((s) => s.themeSettings);
  const isConnected = useKinStore((s) => s.isConnected);
  const isFetchingState = useKinStore((s) => s.isFetchingState);
  const isLoadingModels = useKinStore((s) => s.isLoadingModels);
  const availableModels = useKinStore((s) => s.availableModels);
  const ollamaStatus = useKinStore((s) => s.ollamaStatus);
  const projectAnalytics = useKinStore((s) => s.projectAnalytics);
  const tasks = useKinStore((s) => s.tasks);
  const mcpConnectors = useKinStore((s) => s.mcpConnectors);
  const openSettingsModal = useKinStore((s) => s.openSettingsModal);
  const isSettingsModalOpen = useKinStore((s) => s.isSettingsModalOpen);
  const isSwarmMapOpen = useKinStore((s) => s.isSwarmMapOpen);
  const isSkillsModalOpen = useKinStore((s) => s.isSkillsModalOpen);
  const isConnectorsModalOpen = useKinStore((s) => s.isConnectorsModalOpen);
  const isAutomationsModalOpen = useKinStore((s) => s.isAutomationsModalOpen);
  const isDesktopControlModalOpen = useKinStore((s) => s.isDesktopControlModalOpen);
  const isDecisionsModalOpen = useKinStore((s) => s.isDecisionsModalOpen);
  const isAgentSettingsModalOpen = useKinStore((s) => s.isAgentSettingsModalOpen);
  const isWorkforceModalOpen = useKinStore((s) => s.isWorkforceModalOpen);
  const isNewProjectModalOpen = useKinStore((s) => s.isNewProjectModalOpen);
  const isCreateChannelModalOpen = useKinStore((s) => s.isCreateChannelModalOpen);
  const isAddAgentModalOpen = useKinStore((s) => s.isAddAgentModalOpen);
  const isNewGoalModalOpen = useKinStore((s) => s.isNewGoalModalOpen);
  const isNewTaskModalOpen = useKinStore((s) => s.isNewTaskModalOpen);
  const isModelSelectorOpen = useKinStore((s) => s.isModelSelectorOpen);
  const isAddProviderModalOpen = useKinStore((s) => s.isAddProviderModalOpen);
  const modelUnavailableNotice = useKinStore((s) => s.modelUnavailableNotice);
  const previewFile = useKinStore((s) => s.previewFile);
  const projects = useKinStore((s) => s.projects);
  const activeProjectId = useKinStore((s) => s.activeProjectId);
  const addToast = useKinStore((s) => s.addToast);

  const [windowWidth, setWindowWidth] = useState(
    typeof window !== 'undefined' ? window.innerWidth : 1280
  );

  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const isCompact = windowWidth < 1100;

  useEffect(() => {
    applyThemeToDom(themeSettings);
  }, [themeSettings]);

  // Auto-open Onboarding Wizard on first run only after initial state & models load
  useEffect(() => {
    if (!isConnected || isFetchingState || isLoadingModels) return;
    const state = useKinStore.getState();
    const hasModels = (availableModels?.length ?? 0) > 0 || Boolean(ollamaStatus?.online);
    let dismissed = false;
    try { dismissed = window.localStorage.getItem('kin_onboarding_dismissed') === '1'; } catch {}
    if (!hasModels && !dismissed && !state.isOnboardingWizardOpen) {
      state.setOnboardingWizardOpen(true);
    }
  }, [isConnected, isFetchingState, isLoadingModels, availableModels.length, ollamaStatus?.online]);

  // Synchronized startup execution: ensure fetchState and initSSE execute once when the daemon confirms readiness
  const isStartedRef = useRef(false);

  const startApp = useCallback(() => {
    if (isStartedRef.current) return;
    isStartedRef.current = true;
    (window as any).kinStore = useKinStore;
    fetchState();
    initSSE();
  }, [fetchState, initSSE]);

  // Listen to native Tauri supervisor daemon events (daemon-ready, daemon-error) or startup in browser
  useEffect(() => {
    let unlistenReady: (() => void) | undefined;
    let unlistenError: (() => void) | undefined;
    let fallbackTimer: any = null;

    const setupStartup = async () => {
      try {
        const tauriEvent =
          (window as any).__TAURI__?.event ||
          (window as any).__TAURI_INTERNALS__?.event;

        if (tauriEvent?.listen) {
          unlistenReady = await tauriEvent.listen('daemon-ready', () => {
            console.log('[KIN APP] Received daemon-ready event from Tauri supervisor');
            startApp();
          });
          unlistenError = await tauriEvent.listen('daemon-error', (event: any) => {
            console.error('[KIN APP] Received daemon-error event from Tauri supervisor:', event?.payload);
            addToast(`Daemon Startup Alert: ${event?.payload || 'Failed to initialize core daemon'}`, 'error');
          });
          // Fallback guard: in case daemon-ready already fired before listener registered
          fallbackTimer = setTimeout(() => {
            if (!isStartedRef.current) {
              console.log('[KIN APP] Fallback startup timer triggered');
              startApp();
            }
          }, 2500);
        } else {
          // Browser environment without Tauri
          startApp();
        }
      } catch (err) {
        console.debug('[KIN APP] Tauri event listener setup skipped, starting app:', err);
        startApp();
      }
    };

    setupStartup();

    return () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (unlistenReady) unlistenReady();
      if (unlistenError) unlistenError();
      closeSSE();
      isStartedRef.current = false;
    };
  }, [startApp, closeSSE, addToast]);

  return (
    <ErrorBoundary name="KIN Root Workspace">
      <div className="flex flex-col h-screen w-screen overflow-hidden font-sans antialiased select-none bg-kin-bg text-kin-text kin-aurora-bg">
        {/* Desktop Frameless TitleBar */}
        <TitleBar />

        {/* Top Application Header Bar */}
        <HeaderBar />

        {/* Backend Offline / Connecting Banner */}
        {!isConnected && (
          <div className="bg-amber-500/10 border-b border-amber-500/30 text-amber-800 dark:text-amber-200 px-4 py-1.5 text-xs flex items-center justify-between z-30 transition-all shrink-0">
            <div className="flex items-center space-x-2">
              <span className="w-2 h-2 rounded-full bg-amber-500 dark:bg-amber-400 animate-ping" />
              <span className="font-semibold text-amber-800 dark:text-amber-300">KIN Core Daemon Disconnected</span>
              <span className="text-amber-700/80 dark:text-amber-400/70 text-[11px] hidden sm:inline">— Attempting automatic reconnection...</span>
            </div>
            <button
              onClick={() => {
                fetchState();
                initSSE();
              }}
              className="px-2.5 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-900 dark:text-amber-100 border border-amber-500/40 text-[11px] font-medium transition cursor-pointer flex items-center space-x-1"
              title="Manually retry connection to KIN Core Daemon"
            >
              <span>Reconnect Now</span>
            </button>
          </div>
        )}

        {/* First-Boot AI Model Onboarding Banner */}
        <ModelOnboardingBanner />

        {/* Main 4-Pane Workbench Layout */}
        <WorkbenchLayout isCompact={isCompact} />

        {/* Compact Screen Slide-Over Inspector Drawer (< 1100px) */}
        {isInspectorOpen && isCompact && (
          <div className="fixed inset-0 z-40 flex justify-end animate-fadeIn">
            <div
              className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity"
              onClick={() => setInspectorOpen(false)}
            />
            <div className="relative z-50 h-full max-w-[85vw] shadow-2xl flex flex-col animate-slideLeft">
              <ErrorBoundary name="Agent Inspector & Diagnostics Drawer">
                <AgentInspector />
              </ErrorBoundary>
            </div>
          </div>
        )}

        {/* Modals & Overlays */}
        <ErrorBoundary name="Modal System">
          {isNewProjectModalOpen && (
            <Suspense fallback={null}>
              <NewProjectModal />
            </Suspense>
          )}
          {isCreateChannelModalOpen && (
            <Suspense fallback={null}>
              <CreateChannelModal />
            </Suspense>
          )}
          {isAddAgentModalOpen && (
            <Suspense fallback={null}>
              <AddAgentModal />
            </Suspense>
          )}
          {isSwarmMapOpen && (
            <Suspense fallback={null}>
              <SwarmMap />
            </Suspense>
          )}
          {isSkillsModalOpen && (
            <Suspense fallback={null}>
              <SkillsModal />
            </Suspense>
          )}
          {isDesktopControlModalOpen && (
            <Suspense fallback={null}>
              <DesktopControlModal />
            </Suspense>
          )}
          {isDecisionsModalOpen && (
            <Suspense fallback={null}>
              <DecisionsModal />
            </Suspense>
          )}
          {isSettingsModalOpen && (
            <Suspense fallback={null}>
              <SettingsModal />
            </Suspense>
          )}
          {isConnectorsModalOpen && (
            <Suspense fallback={null}>
              <ConnectorsModal />
            </Suspense>
          )}
          {isAutomationsModalOpen && (
            <Suspense fallback={null}>
              <AutomationsModal />
            </Suspense>
          )}
          {isNewGoalModalOpen && (
            <Suspense fallback={null}>
              <CreateGoalModal />
            </Suspense>
          )}
          {isNewTaskModalOpen && (
            <Suspense fallback={null}>
              <CreateTaskModal />
            </Suspense>
          )}
          {isModelSelectorOpen && (
            <Suspense fallback={null}>
              <ModelSelectorModal />
            </Suspense>
          )}
          {isAddProviderModalOpen && (
            <Suspense fallback={null}>
              <AddProviderModal />
            </Suspense>
          )}
          {modelUnavailableNotice && (
            <Suspense fallback={null}>
              <ModelUnavailablePromptModal />
            </Suspense>
          )}
          {isAgentSettingsModalOpen && (
            <Suspense fallback={null}>
              <AgentSettingsModal />
            </Suspense>
          )}
          {isWorkforceModalOpen && (
            <Suspense fallback={null}>
              <WorkforceManagerModal />
            </Suspense>
          )}
          {previewFile && (
            <Suspense fallback={null}>
              <FilePreviewModal />
            </Suspense>
          )}
          <Suspense fallback={null}>
            <TokenPairingModal />
            <OnboardingWizardModal />
            <CommandPalette isOpen={isCommandPaletteOpen} onClose={closeCommandPalette} />
          </Suspense>
          <ToastContainer />
        </ErrorBoundary>

        {/* Compact Bottom Application Status Bar (Subtle & Positioned in Bottom-Right Corner) */}
        <footer className="h-5 bg-kin-surface/80 border-t border-kin-border/60 px-3 flex items-center justify-between text-[9px] font-mono text-kin-muted/60 shrink-0 select-none z-20">
          <div className="flex items-center space-x-2 text-kin-muted/40 text-[9px]">
            <span>KIN Workforce Platform</span>
            <span>·</span>
            <span className="truncate max-w-[180px]">{projects.find((p) => p.id === activeProjectId)?.name || 'Default'}</span>
          </div>

          <div className="flex items-center space-x-2.5 text-[9px] text-kin-muted/70">
            <div
              className={`flex items-center space-x-1 ${isConnected ? 'text-emerald-500/80' : 'text-amber-500/80'}`}
              title={isConnected ? 'SQLite 3 WAL Engine Active' : 'Connecting to Core Daemon...'}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${isConnected ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'}`} />
              <span>DB: {isConnected ? 'WAL' : 'Connecting'}</span>
            </div>
            <span className="text-kin-border/50">|</span>
            {projectAnalytics ? (
              <span title={`Tasks: ${projectAnalytics.completedTasks}/${projectAnalytics.totalTasks} completed (${projectAnalytics.taskCompletionRate}%)`}>
                Tasks: {projectAnalytics.completedTasks}/{projectAnalytics.totalTasks}
              </span>
            ) : (
              <span title={`Tasks: ${tasks.filter((t) => t.status === 'completed').length}/${tasks.length} completed`}>
                Tasks: {tasks.filter((t) => t.status === 'completed').length}/{tasks.length}
              </span>
            )}
            <span className="text-kin-border/50">|</span>
            <button
              onClick={() => openSettingsModal('connectors')}
              className="hover:text-kin-text transition cursor-pointer"
              title="Model Context Protocol (MCP) Connectors Hub"
            >
              MCP: {mcpConnectors.filter((c) => !c.disabled).length}
            </button>
          </div>
        </footer>
      </div>
    </ErrorBoundary>
  );
};

export default App;
