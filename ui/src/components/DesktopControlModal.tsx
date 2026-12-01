import React, { useState, useEffect, useRef } from 'react';
import { useKinStore } from '../store/kinStore.js';
import {
  X,
  Monitor,
  Globe,
  Clock,
  Play,
  RotateCcw,
  Search,
  CheckCircle2,
  AlertCircle,
  Layers,
  Power,
  Plus,
} from 'lucide-react';

export const DesktopControlModal: React.FC = () => {
  const {
    isDesktopControlModalOpen,
    setDesktopControlModalOpen,
    discoveredApps,
    fetchDiscoveredApps,
    launchApp,
    activeWindows,
    fetchActiveWindows,
    focusWindow,
    closeWindow,
    browserStatus,
    fetchBrowserStatus,
    closeBrowser,
    navigateBrowser,
    captureDesktopScreenshot,
    schedules,
    fetchSchedules,
    createSchedule,
    cancelSchedule,
    addToast,
  } = useKinStore();

  const routines = schedules;
  const fetchRoutines = fetchSchedules;
  const createRoutine = createSchedule;
  const cancelRoutine = cancelSchedule;

  const [activeTab, setActiveTab] = useState<'apps' | 'windows' | 'browser' | 'routines'>('apps');
  const [appSearch, setAppSearch] = useState('');
  const [windowSearch, setWindowSearch] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [isNavigating, setIsNavigating] = useState(false);
  const [screenshotPreview, setScreenshotPreview] = useState<string | null>(null);
  const [screenshotMeta, setScreenshotMeta] = useState<{ isHeadless?: boolean; notice?: string; sessionId?: number } | null>(null);
  const [launchFeedback, setLaunchFeedback] = useState<{ name: string; success: boolean; msg?: string } | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleFeedbackClear = (ms: number) => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setLaunchFeedback(null);
    }, ms);
  };

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isDesktopControlModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDesktopControlModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDesktopControlModalOpen, setDesktopControlModalOpen]);

  // New Routine Form State
  const [routinePrompt, setRoutinePrompt] = useState('');
  const [routineType, setRoutineType] = useState<'cron' | 'one_shot'>('cron');
  const [cronExpr, setCronExpr] = useState('*/15 * * * *');
  const [oneShotSeconds, setOneShotSeconds] = useState(60);

  useEffect(() => {
    if (isDesktopControlModalOpen) {
      fetchDiscoveredApps();
      fetchActiveWindows();
      fetchBrowserStatus();
      fetchRoutines();
    }
  }, [isDesktopControlModalOpen, fetchDiscoveredApps, fetchActiveWindows, fetchBrowserStatus, fetchRoutines]);

  if (!isDesktopControlModalOpen) return null;

  const handleLaunch = async (appNameOrPath: string, displayName: string) => {
    const res = await launchApp(appNameOrPath);
    setLaunchFeedback({
      name: displayName,
      success: res.success,
      msg: res.success ? 'Launched successfully' : res.error || 'Failed to launch',
    });
    scheduleFeedbackClear(3000);
    await fetchActiveWindows();
  };

  const handleFocusWindow = async (win: any) => {
    const res: any = await focusWindow(win?.pid || win?.handle || win?.title);
    if (res && res.success) {
      if (res.focusLocked) {
        setLaunchFeedback({
          name: win?.title || win?.processName,
          success: true,
          msg: `Taskbar alert flashed. Windows background focus lock prevented direct foreground theft without user interaction.`,
        });
      } else {
        setLaunchFeedback({
          name: win?.title || win?.processName,
          success: true,
          msg: `Window activated and brought to foreground.`,
        });
      }
    } else {
      setLaunchFeedback({
        name: win?.title || win?.processName,
        success: false,
        msg: res?.error || 'Failed to focus window',
      });
    }
    scheduleFeedbackClear(5000);
  };

  const handleCloseWindow = async (win: any) => {
    const res = await closeWindow(win?.pid || win?.handle || win?.title);
    if (!res?.success) {
      addToast(res?.error || 'Failed to close window', 'error');
    } else {
      addToast(`Closed window "${win?.title || win?.processName || win?.pid}"`, 'info');
      await fetchActiveWindows();
    }
  };

  const handleCreateRoutineSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!routinePrompt.trim()) return;
    await createRoutine({
      prompt: routinePrompt.trim(),
      type: routineType,
      cronExpression: routineType === 'cron' ? cronExpr : undefined,
      durationSeconds: routineType === 'one_shot' ? Number(oneShotSeconds) : undefined,
    });
    setRoutinePrompt('');
  };

  const handleNavigateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetUrl.trim()) return;
    setIsNavigating(true);
    const success = await navigateBrowser(targetUrl.trim());
    setIsNavigating(false);
    if (success) {
      setLaunchFeedback({
        name: 'Browser',
        success: true,
        msg: `Navigated to ${targetUrl.trim()}`,
      });
      scheduleFeedbackClear(3000);
    }
  };

  const handleCaptureScreen = async () => {
    const result = await captureDesktopScreenshot();
    if (result) {
      if (typeof result === 'object' && result.dataUri) {
        setScreenshotPreview(result.dataUri);
        setScreenshotMeta({ isHeadless: result.isHeadless, notice: result.notice, sessionId: result.sessionId });
      } else if (typeof result === 'string') {
        setScreenshotPreview(result);
        setScreenshotMeta(null);
      }
    }
  };

  const filteredApps = (discoveredApps ?? []).filter(
    (a) =>
      (a?.name ?? '').toLowerCase().includes(appSearch.toLowerCase()) ||
      (a?.executablePath ?? '').toLowerCase().includes(appSearch.toLowerCase())
  );

  const filteredWindows = (activeWindows ?? []).filter(
    (w) =>
      (w?.title ?? '').toLowerCase().includes(windowSearch.toLowerCase()) ||
      (w?.processName ?? '').toLowerCase().includes(windowSearch.toLowerCase())
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Computer & Web Control Center"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 select-none"
    >
      <div className="bg-kin-surface border border-kin-border rounded-2xl w-full max-w-4xl max-h-[85vh] flex flex-col shadow-2xl text-xs overflow-hidden backdrop-blur-xl text-kin-text">
        {/* Header */}
        <div className="h-14 px-6 border-b border-kin-border flex items-center justify-between bg-kin-card">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-400">
              <Monitor className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-kin-text flex items-center space-x-2">
                <span>Computer & Web Control Center</span>
              </h2>
              <p className="text-[11px] text-kin-muted">
                Application discovery, window management, persistent browser, and proactive routines
              </p>
            </div>
          </div>

          <button
            onClick={() => setDesktopControlModalOpen(false)}
            className="p-1.5 rounded-lg hover:bg-kin-cardHover text-kin-muted hover:text-kin-text transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex items-center px-6 border-b border-kin-border bg-kin-surface/80 gap-2">
          <button
            onClick={() => setActiveTab('apps')}
            className={`py-3 px-3 border-b-2 font-medium flex items-center space-x-2 transition ${
              activeTab === 'apps'
                ? 'border-blue-500 text-blue-500 dark:text-blue-400 font-bold'
                : 'border-transparent text-kin-muted hover:text-kin-text'
            }`}
          >
            <Monitor className="w-3.5 h-3.5" />
            <span>Installed Apps ({(discoveredApps ?? []).length})</span>
          </button>

          <button
            onClick={() => setActiveTab('windows')}
            className={`py-3 px-3 border-b-2 font-medium flex items-center space-x-2 transition ${
              activeTab === 'windows'
                ? 'border-blue-500 text-blue-500 dark:text-blue-400 font-bold'
                : 'border-transparent text-kin-muted hover:text-kin-text'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>Active Windows ({(activeWindows ?? []).length})</span>
          </button>

          <button
            onClick={() => setActiveTab('browser')}
            className={`py-3 px-3 border-b-2 font-medium flex items-center space-x-2 transition ${
              activeTab === 'browser'
                ? 'border-blue-500 text-blue-500 dark:text-blue-400 font-bold'
                : 'border-transparent text-kin-muted hover:text-kin-text'
            }`}
          >
            <Globe className="w-3.5 h-3.5" />
            <span>Browser Session {browserStatus?.active && '🟢'}</span>
          </button>

          <button
            onClick={() => setActiveTab('routines')}
            className={`py-3 px-3 border-b-2 font-medium flex items-center space-x-2 transition ${
              activeTab === 'routines'
                ? 'border-blue-500 text-blue-500 dark:text-blue-400 font-bold'
                : 'border-transparent text-kin-muted hover:text-kin-text'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Proactive Routines ({(routines ?? []).length})</span>
          </button>
        </div>

        {/* Launch Feedback Banner */}
        {launchFeedback && (
          <div
            className={`px-6 py-2 flex items-center space-x-2 text-xs ${
              launchFeedback.success
                ? 'bg-emerald-950/60 border-b border-emerald-500/40 text-emerald-300'
                : 'bg-red-950/60 border-b border-red-500/40 text-red-300'
            }`}
          >
            {launchFeedback.success ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-400" />
            )}
            <span>
              <strong>{launchFeedback.name}:</strong> {launchFeedback.msg}
            </span>
          </div>
        )}

        {/* Live Screen Capture Preview */}
        {screenshotPreview && (
          <div className="p-3 mx-6 my-2 rounded-xl bg-kin-card border border-kin-border flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <span className="text-xs font-semibold text-kin-text flex items-center gap-1.5">
                  <Monitor className="w-3.5 h-3.5 text-kin-accent" />
                  Screen Capture Preview
                </span>
                {screenshotMeta?.isHeadless ? (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                    Headless Session ({screenshotMeta.sessionId !== undefined ? `Session ${screenshotMeta.sessionId}` : 'Virtual Display'})
                  </span>
                ) : (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    Live GDI+ Desktop Display
                  </span>
                )}
              </div>
              <button
                onClick={() => { setScreenshotPreview(null); setScreenshotMeta(null); }}
                className="text-[11px] text-kin-muted hover:text-kin-text px-2 py-0.5 rounded bg-kin-surface hover:bg-kin-cardHover border border-kin-border transition cursor-pointer"
              >
                Dismiss
              </button>
            </div>
            {screenshotMeta?.notice && (
              <p className="text-[11px] text-kin-muted font-mono italic px-1">{screenshotMeta.notice}</p>
            )}
            <img
              src={screenshotPreview}
              alt="Desktop Screenshot"
              className="max-h-56 object-contain rounded-lg border border-kin-border bg-black mx-auto"
            />
          </div>
        )}

        {/* TAB 1: INSTALLED APPS */}
        {activeTab === 'apps' && (
          <div className="flex-1 flex flex-col min-h-0 bg-kin-bg">
            <div className="p-4 border-b border-kin-border flex items-center justify-between gap-3 bg-kin-surface">
              <div className="relative flex-1 max-w-sm">
                <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-kin-muted" />
                <input
                  type="text"
                  value={appSearch}
                  onChange={(e) => setAppSearch(e.target.value)}
                  placeholder="Search discovered desktop applications..."
                  className="w-full bg-kin-card border border-kin-border rounded-lg pl-9 pr-3 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-kin-accent transition"
                />
              </div>

              <div className="flex items-center space-x-2 shrink-0">
                <button
                  onClick={handleCaptureScreen}
                  className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text font-medium transition cursor-pointer"
                  title="Capture live screenshot of primary display"
                >
                  <Monitor className="w-3.5 h-3.5 text-kin-accent" />
                  <span>Capture Screen</span>
                </button>

                <button
                  onClick={fetchDiscoveredApps}
                  className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text font-medium transition cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Re-scan System</span>
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {filteredApps.length === 0 ? (
                <div className="text-center py-12 text-kin-muted italic">No applications found.</div>
              ) : (
                filteredApps.map((app, idx) => (
                  <div
                    key={`${app?.name ?? 'app'}-${idx}`}
                    className="p-3 rounded-xl bg-kin-card border border-kin-border flex items-center justify-between hover:border-kin-accent/40 transition"
                  >
                    <div className="truncate mr-3">
                      <div className="font-bold text-kin-text text-[13px]">{app?.name || 'Unnamed App'}</div>
                      <div className="text-[10px] font-mono text-kin-muted truncate mt-0.5">
                        {app?.executablePath || ''}
                      </div>
                      <span className="text-[9px] px-1.5 py-0.2 rounded bg-kin-surface text-kin-muted border border-kin-border font-mono">
                        {app?.category || app?.source || 'application'}
                      </span>
                    </div>

                    <button
                      onClick={() => handleLaunch(app?.executablePath || app?.name || '', app?.name || 'App')}
                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold transition shrink-0"
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>Launch</span>
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* TAB 2: ACTIVE WINDOWS */}
        {activeTab === 'windows' && (
          <div className="flex-1 flex flex-col min-h-0 bg-kin-bg">
            <div className="p-4 border-b border-kin-border flex items-center justify-between gap-3 bg-kin-surface">
              <div className="relative flex-1 max-w-sm">
                <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-kin-muted" />
                <input
                  type="text"
                  value={windowSearch}
                  onChange={(e) => setWindowSearch(e.target.value)}
                  placeholder="Filter active GUI windows by title or process..."
                  className="w-full bg-kin-card border border-kin-border rounded-lg pl-9 pr-3 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-kin-accent transition"
                />
              </div>

              <button
                onClick={fetchActiveWindows}
                className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text font-medium transition cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Refresh Windows</span>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {filteredWindows.length === 0 ? (
                <div className="text-center py-12 text-kin-muted italic">No top-level windows detected.</div>
              ) : (
                filteredWindows.map((win, idx) => (
                  <div
                    key={win?.handle ?? idx}
                    className="p-3 rounded-xl bg-kin-card border border-kin-border flex items-center justify-between hover:border-kin-accent/40 transition"
                  >
                    <div className="truncate mr-3">
                      <div className="font-bold text-kin-text text-[13px] truncate">{win?.title || 'Untitled Window'}</div>
                      <div className="text-[10px] font-mono text-kin-muted mt-0.5">
                        Process: {win?.processName || 'unknown'} | PID: {win?.pid ?? '—'} | HWND: {win?.handle ?? '—'}
                      </div>
                    </div>

                    <div className="flex items-center space-x-2 shrink-0">
                      <button
                        onClick={() => handleFocusWindow(win)}
                        className="px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-kin-accent border border-kin-border font-medium transition cursor-pointer"
                        title="Bring window to foreground"
                      >
                        Focus
                      </button>
                      <button
                        onClick={() => handleCloseWindow(win)}
                        className="px-3 py-1.5 rounded-lg bg-red-950/40 hover:bg-red-900/60 text-red-300 border border-red-800/40 font-medium transition cursor-pointer"
                        title="Close GUI window"
                      >
                        Close
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* TAB 3: BROWSER SESSION */}
        {activeTab === 'browser' && (
          <div className="flex-1 p-6 space-y-4 bg-kin-bg overflow-y-auto">
            <div className="p-4 rounded-xl bg-kin-card border border-kin-border space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-2">
                  <span
                    className={`w-3 h-3 rounded-full ${
                      browserStatus?.active ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-kin-subtle'
                    }`}
                  />
                  <span className="font-bold text-kin-text text-sm">
                    {browserStatus?.active ? 'Persistent Browser Session Active' : 'No Active Browser Session'}
                  </span>
                </div>

                <div className="flex items-center space-x-2">
                  <button
                    onClick={fetchBrowserStatus}
                    className="p-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover text-kin-muted hover:text-kin-text border border-kin-border transition cursor-pointer"
                    title="Refresh telemetry"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>

                  {browserStatus?.active && (
                    <button
                      onClick={closeBrowser}
                      className="flex items-center space-x-1 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white font-semibold transition cursor-pointer"
                    >
                      <Power className="w-3.5 h-3.5" />
                      <span>Terminate Browser</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Quick Actions Bar */}
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-kin-border">
                <button
                  type="button"
                  onClick={() => navigateBrowser('https://openrouter.ai/models?max_price=0')}
                  className="px-2.5 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text text-xs flex items-center space-x-1 transition cursor-pointer"
                  title="Open OpenRouter Free Models Catalog"
                >
                  <Search className="w-3.5 h-3.5 text-amber-400" />
                  <span>Explore OpenRouter Free Models</span>
                </button>

                <button
                  type="button"
                  onClick={() => navigateBrowser('https://github.com/abhayzangir1/KIN')}
                  className="px-2.5 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text text-xs flex items-center space-x-1 transition cursor-pointer"
                  title="Open KIN GitHub Repository"
                >
                  <Monitor className="w-3.5 h-3.5 text-emerald-400" />
                  <span>KIN Repository</span>
                </button>

                {browserStatus?.active && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-blue-500/10 text-blue-500 dark:text-blue-400 border border-blue-500/20">
                    Remote Port 9222 Active
                  </span>
                )}
              </div>

              {/* Direct URL Navigation Bar */}
              <form onSubmit={handleNavigateSubmit} className="flex items-center space-x-2 pt-2 border-t border-kin-border">
                <input
                  type="text"
                  value={targetUrl}
                  onChange={(e) => setTargetUrl(e.target.value)}
                  placeholder="Navigate browser to URL (e.g., https://github.com)..."
                  className="flex-1 bg-kin-card border border-kin-border rounded-lg px-3 py-1.5 text-xs text-kin-text placeholder-kin-subtle focus:outline-none focus:border-kin-accent transition"
                />
                <button
                  type="submit"
                  disabled={isNavigating || !targetUrl.trim()}
                  className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-semibold text-xs flex items-center space-x-1 shrink-0 cursor-pointer"
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>{isNavigating ? 'Loading...' : 'Navigate'}</span>
                </button>
              </form>

              {browserStatus?.active ? (
                <div className="space-y-2 pt-2 border-t border-kin-border">
                  <div>
                    <label className="text-[10px] text-kin-muted uppercase font-semibold">Active URL</label>
                    <div className="font-mono text-emerald-400 text-xs truncate bg-kin-surface p-2 rounded-lg border border-kin-border">
                      {browserStatus.currentUrl || 'about:blank'}
                    </div>
                  </div>
                  {browserStatus.pageTitle && (
                    <div>
                      <label className="text-[10px] text-kin-muted uppercase font-semibold">Page Title</label>
                      <div className="text-kin-text text-xs bg-kin-surface p-2 rounded-lg border border-kin-border">
                        {browserStatus.pageTitle}
                      </div>
                    </div>
                  )}

                  {browserStatus.stepHistory && browserStatus.stepHistory.length > 0 && (
                    <div className="pt-2">
                      <label className="text-[10px] text-kin-muted uppercase font-semibold">
                        Step Trajectory Audit ({browserStatus.stepHistory.length} actions)
                      </label>
                      <div className="mt-1 space-y-1 max-h-48 overflow-y-auto">
                        {browserStatus.stepHistory.map((s, idx) => (
                          <div
                            key={idx}
                            className="p-2 rounded-lg bg-kin-surface border border-kin-border flex items-center justify-between font-mono text-[11px]"
                          >
                            <span className="text-blue-400">
                              #{idx + 1} {s.action}
                            </span>
                            <span className="text-kin-muted truncate max-w-xs">{s.selector || s.url || ''}</span>
                            <span className="text-[10px] text-emerald-400">
                              {s.durationMs !== undefined ? `${s.durationMs}ms` : ''}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="py-8 text-center text-kin-muted italic">
                  Persistent browser starts automatically on any web automation directive. Session cookies and
                  logins persist under <code className="text-kin-text">.kin/browser_profile</code>.
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 4: PROACTIVE ROUTINES */}
        {activeTab === 'routines' && (
          <div className="flex-1 flex flex-col min-h-0 bg-kin-bg">
            {/* Create Routine Bar */}
            <form onSubmit={handleCreateRoutineSubmit} className="p-4 border-b border-kin-border bg-kin-surface space-y-3">
              <span className="font-bold text-kin-text text-xs">Register Autonomous Proactive Routine</span>
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="text"
                  value={routinePrompt}
                  onChange={(e) => setRoutinePrompt(e.target.value)}
                  placeholder="Routine directive (e.g., 'Check unread PRs & notify team')..."
                  className="col-span-2 bg-kin-card border border-kin-border rounded-lg px-3 py-1.5 text-xs text-kin-text focus:outline-none focus:border-kin-accent transition"
                />

                <div className="flex items-center space-x-2">
                  <select
                    value={routineType}
                    onChange={(e) => setRoutineType(e.target.value as any)}
                    className="bg-kin-card border border-kin-border rounded-lg px-2 py-1.5 text-xs text-kin-text focus:outline-none transition"
                  >
                    <option value="cron">Cron (Recurring)</option>
                    <option value="one_shot">Timer (One-Shot)</option>
                  </select>

                  {routineType === 'cron' ? (
                    <input
                      type="text"
                      value={cronExpr}
                      onChange={(e) => setCronExpr(e.target.value)}
                      placeholder="*/15 * * * *"
                      className="w-28 bg-kin-card border border-kin-border rounded-lg px-2 py-1.5 text-xs font-mono text-emerald-400"
                    />
                  ) : (
                    <input
                      type="number"
                      value={oneShotSeconds}
                      onChange={(e) => setOneShotSeconds(Number(e.target.value))}
                      placeholder="Seconds"
                      className="w-20 bg-kin-card border border-kin-border rounded-lg px-2 py-1.5 text-xs font-mono text-emerald-400"
                    />
                  )}

                  <button
                    type="submit"
                    className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs flex items-center space-x-1 shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add</span>
                  </button>
                </div>
              </div>
            </form>

            {/* Routines List */}
            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {routines.length === 0 ? (
                <div className="text-center py-12 text-kin-muted italic">No proactive routines registered.</div>
              ) : (
                routines.map((routine) => (
                  <div
                    key={routine.id}
                    className="p-3 rounded-xl bg-kin-card border border-kin-border flex items-center justify-between hover:border-kin-accent/40 transition"
                  >
                    <div>
                      <div className="font-bold text-kin-text text-xs">{routine.prompt}</div>
                      <div className="text-[10px] font-mono text-kin-muted mt-0.5 space-x-2">
                        <span className="text-blue-400">[{routine.type}]</span>
                        {routine.cronExpression && <span>Cron: {routine.cronExpression}</span>}
                        {routine.durationSeconds && <span>Delay: {routine.durationSeconds}s</span>}
                        <span className="text-emerald-400">Status: {routine.status}</span>
                      </div>
                    </div>

                    <button
                      onClick={() => cancelRoutine(routine.id)}
                      className="px-2.5 py-1 rounded bg-red-950/40 hover:bg-red-900/60 text-red-300 border border-red-800/40 text-[11px] font-medium transition cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
