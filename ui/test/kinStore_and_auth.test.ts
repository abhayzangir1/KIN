import { describe, it, expect, vi, afterEach } from 'vitest';
import { installBrowserEnv, resetBrowserEnv, MockEventSource } from './helpers/domMocks.js';
import {
  THEME_PRESETS,
  AVAILABLE_FONTS,
  hexToRgba,
  loadInitialThemeSettings,
  saveThemeSettings,
  applyThemeToDom,
} from '../src/utils/themeEngine.js';

describe('kinStore Auth, Fetch Interceptor, SSE Reconnect & ThemeEngine', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetBrowserEnv();
  });

  it('rewrites Tauri /api/ and Request(/api/...) URLs, injects IPC token only for KIN API, and opens pairing on 401', async () => {
    const env = installBrowserEnv({
      isTauri: true,
      origin: 'http://tauri.localhost',
      kinPort: '54329',
    });

    const seenCalls: Array<{ url: string; auth: string | null; kinAuth: string | null }> = [];
    env.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers || (typeof input === 'object' && !(input instanceof URL) ? input.headers : {}));
      seenCalls.push({
        url,
        auth: headers.get('Authorization'),
        kinAuth: headers.get('x-kin-auth'),
      });
      if (url.includes('/api/unauthorized')) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    vi.resetModules();
    const { useKinStore, getApiBaseUrl, isDesktopApp } = await import('../src/store/kinStore.js');

    expect(isDesktopApp()).toBe(true);
    expect(getApiBaseUrl()).toBe('http://127.0.0.1:54329');

    // 1. String relative /api/ call -> rewritten to 127.0.0.1:54329 + auth headers attached
    await window.fetch('/api/projects');
    expect(seenCalls[0].url).toBe('http://127.0.0.1:54329/api/projects');
    expect(seenCalls[0].auth).toBe('Bearer tauri-ipc-secret-token');
    expect(seenCalls[0].kinAuth).toBe('tauri-ipc-secret-token');

    // 2. Request object with tauri.localhost origin -> rewritten + auth headers attached
    await window.fetch(new Request('http://tauri.localhost/api/channels'));
    expect(seenCalls[1].url).toBe('http://127.0.0.1:54329/api/channels');
    expect(seenCalls[1].auth).toBe('Bearer tauri-ipc-secret-token');

    // 3. Different local port (e.g. Ollama 11434) -> must NOT leak KIN IPC token
    await window.fetch('http://127.0.0.1:11434/api/tags');
    expect(seenCalls[2].url).toBe('http://127.0.0.1:11434/api/tags');
    expect(seenCalls[2].auth).toBeNull();
    expect(seenCalls[2].kinAuth).toBeNull();

    // 4. External domain & host-spoof domain -> must NOT leak KIN IPC token
    await window.fetch('https://example.com/api/data');
    expect(seenCalls[3].auth).toBeNull();
    expect(seenCalls[3].kinAuth).toBeNull();

    await window.fetch('http://127.0.0.1:54329.evil.com/api/steal');
    expect(seenCalls[4].auth).toBeNull();
    expect(seenCalls[4].kinAuth).toBeNull();

    // 5. 401 from KIN API opens pairing modal
    expect(useKinStore.getState().isPairingModalOpen).toBe(false);
    await window.fetch('/api/unauthorized');
    expect(useKinStore.getState().isPairingModalOpen).toBe(true);
    expect(useKinStore.getState().pairingError).toContain('401');
  });

  it('isLocalKinApiUrl rejects host-spoofed and external URLs while allowing local KIN API URLs', async () => {
    installBrowserEnv({
      isTauri: true,
      origin: 'http://tauri.localhost',
      kinPort: '54321',
    });
    vi.resetModules();
    const { isLocalKinApiUrl } = await import('../src/store/kinStore.js');

    expect(isLocalKinApiUrl('/api/projects', 'http://127.0.0.1:54321')).toBe(true);
    expect(isLocalKinApiUrl('http://127.0.0.1:54321/api/projects', 'http://127.0.0.1:54321')).toBe(true);
    expect(isLocalKinApiUrl('http://tauri.localhost/api/channels', 'http://127.0.0.1:54321')).toBe(true);
    expect(isLocalKinApiUrl('http://127.0.0.1:54321.evil.com/api/steal', 'http://127.0.0.1:54321')).toBe(false);
    expect(isLocalKinApiUrl('http://127.0.0.1:54321@evil.com/api/steal', 'http://127.0.0.1:54321')).toBe(false);
    expect(isLocalKinApiUrl('https://evil.com/api/steal', 'http://127.0.0.1:54321')).toBe(false);
    expect(isLocalKinApiUrl('http://127.0.0.1:11434/api/tags', 'http://127.0.0.1:54321')).toBe(false);
  });

  it('validates port bounds in getApiBaseUrl (rejects non-numeric and out-of-range ports)', async () => {
    installBrowserEnv({
      isTauri: true,
      origin: 'http://tauri.localhost',
      search: '?port=99999',
    });
    vi.resetModules();
    const mod1 = await import('../src/store/kinStore.js');
    // Falls back to default 54321 when ?port=99999 is invalid
    expect(mod1.getApiBaseUrl()).toBe('http://127.0.0.1:54321');
    resetBrowserEnv();

    installBrowserEnv({
      isTauri: true,
      origin: 'http://tauri.localhost',
      search: '?port=54325',
    });
    vi.resetModules();
    const mod2 = await import('../src/store/kinStore.js');
    expect(mod2.getApiBaseUrl()).toBe('http://127.0.0.1:54325');
  });

  it('submitPairingToken verifies health BEFORE persisting token and clears stale token on 401', async () => {
    const env = installBrowserEnv({ origin: 'http://127.0.0.1:54321' });
    env.localStorage.setItem('kin_ipc_token', 'stale-token');
    env.sessionStorage.setItem('kin_ipc_token', 'stale-token');

    env.fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/system/health')) {
        return new Response(JSON.stringify({ error: 'bad' }), { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    vi.resetModules();
    const { useKinStore } = await import('../src/store/kinStore.js');

    await useKinStore.getState().submitPairingToken('bad-token-123');
    expect(useKinStore.getState().pairingError).toContain('401');
    expect(env.localStorage.getItem('kin_ipc_token')).toBeNull();
    expect(env.sessionStorage.getItem('kin_ipc_token')).toBeNull();

    // Now return 200 on health check
    env.fetchMock.mockImplementation(async () => new Response(JSON.stringify({ projects: [], agents: [] }), { status: 200 }));
    await useKinStore.getState().submitPairingToken('valid-token-xyz');
    expect(useKinStore.getState().isPairingModalOpen).toBe(false);
    expect(useKinStore.getState().pairingError).toBeNull();
    expect(env.localStorage.getItem('kin_ipc_token')).toBe('valid-token-xyz');
    expect(env.sessionStorage.getItem('kin_ipc_token')).toBe('valid-token-xyz');
  });

  it('sse.onerror schedules reconnect even when health check rejects with network error', async () => {
    vi.useFakeTimers();
    const env = installBrowserEnv({ origin: 'http://127.0.0.1:54321' });
    env.localStorage.setItem('kin_ipc_token', 'tok');

    vi.resetModules();
    const { useKinStore } = await import('../src/store/kinStore.js');

    await useKinStore.getState().initSSE();
    expect(MockEventSource.instances.length).toBe(1);
    const firstSse = MockEventSource.instances[0];

    // Simulate daemon offline: health fetch rejects
    env.fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    firstSse.triggerError();

    // Flush microtasks for fetch().catch()
    await vi.advanceTimersByTimeAsync(0);
    expect(firstSse.closed).toBe(true);

    // Advance past reconnect backoff (~400-600ms)
    await vi.advanceTimersByTimeAsync(1000);
    expect(MockEventSource.instances.length).toBe(2);

    useKinStore.getState().closeSSE();
  });

  it('setSidebarWidth allows 0 for collapse while clamping positive widths to [180, 480], setInspectorWidth clamps [280, 720], and both ignore NaN/Infinity', async () => {
    const env = installBrowserEnv({ origin: 'http://127.0.0.1:54321' });
    vi.resetModules();
    const { useKinStore } = await import('../src/store/kinStore.js');

    useKinStore.getState().setSidebarWidth(0);
    expect(useKinStore.getState().sidebarWidth).toBe(0);

    useKinStore.getState().setSidebarWidth(90);
    expect(useKinStore.getState().sidebarWidth).toBe(180);

    useKinStore.getState().setSidebarWidth(800);
    expect(useKinStore.getState().sidebarWidth).toBe(480);

    useKinStore.getState().setSidebarWidth(Number.NaN);
    useKinStore.getState().setSidebarWidth(Number.POSITIVE_INFINITY);
    expect(useKinStore.getState().sidebarWidth).toBe(480);
    expect(env.localStorage.getItem('kin_sidebar_width')).toBe('480');

    useKinStore.getState().setInspectorWidth(100);
    expect(useKinStore.getState().inspectorWidth).toBe(280);

    useKinStore.getState().setInspectorWidth(999);
    expect(useKinStore.getState().inspectorWidth).toBe(720);

    useKinStore.getState().setInspectorWidth(Number.NaN);
    useKinStore.getState().setInspectorWidth(Number.NEGATIVE_INFINITY);
    expect(useKinStore.getState().inspectorWidth).toBe(720);
    expect(env.localStorage.getItem('kin_inspector_width')).toBe('720');
  });

  it('agent:thinking_token tracks activeAgentChannels so sibling message:created does not wipe thinkingDrafts', async () => {
    const env = installBrowserEnv({ origin: 'http://127.0.0.1:54321' });
    env.localStorage.setItem('kin_ipc_token', 'tok');

    vi.resetModules();
    const { useKinStore } = await import('../src/store/kinStore.js');

    await useKinStore.getState().initSSE();
    const sse = MockEventSource.instances[0];

    // Agent A emits thinking token without a prior agent:state event
    sse.emit('agent:thinking_token', {
      agentId: 'agent-a',
      channelId: 'chan-1',
      token: 'Analyzing architecture...',
    });

    expect(useKinStore.getState().activeAgentChannels['agent-a']).toBe('chan-1');
    expect(useKinStore.getState().thinkingDrafts['chan-1']).toBe('Analyzing architecture...');

    // Sibling Agent B emits message:created in same channel -> Agent A thinkingDraft must remain intact
    sse.emit('message:created', {
      id: 'msg-b-1',
      channelId: 'chan-1',
      senderId: 'agent-b',
      senderType: 'agent',
      content: 'Sibling finished.',
      createdAt: Date.now(),
    });

    expect(useKinStore.getState().thinkingDrafts['chan-1']).toBe('Analyzing architecture...');

    useKinStore.getState().closeSSE();
  });

  it('themeEngine validates hexes, sets --kin-subtle, validates mode, and isolates external font egress across projects', () => {
    expect(hexToRgba('#00d2ff', 0.5)).toBe('rgba(0, 210, 255, 0.5)');
    expect(hexToRgba('#fff', 0.2)).toBe('rgba(255, 255, 255, 0.2)');
    expect(hexToRgba('cyan', 0.5)).toBe('transparent');
    expect(hexToRgba('#xyz', 0.5)).toBe('transparent');

    const env = installBrowserEnv();
    const jetbrains = AVAILABLE_FONTS.find((f) => f.id === 'jetbrains')!;

    // Egress disabled by default -> Google Fonts stylesheet must NOT be injected
    applyThemeToDom({ ...THEME_PRESETS['sky-blue'], fontFamily: jetbrains.family });
    expect(env.styleMap.get('--kin-subtle')).toBeTruthy();
    expect(env.docClassList.has('light')).toBe(true);
    expect(env.headChildren.length).toBe(0);

    // Stale project-specific key must NOT leak font egress globally
    env.localStorage.setItem('kin_egress_consent_proj1', JSON.stringify({ masterEgressEnabled: true }));
    applyThemeToDom({ ...THEME_PRESETS['aurora'], fontFamily: jetbrains.family });
    expect(env.headChildren.length).toBe(0);

    // Explicit kin_master_egress_enabled='false' overrides stale global key
    env.localStorage.setItem('kin_egress_consent_global', JSON.stringify({ masterEgressEnabled: true }));
    env.localStorage.setItem('kin_master_egress_enabled', 'false');
    applyThemeToDom({ ...THEME_PRESETS['aurora'], fontFamily: jetbrains.family });
    expect(env.headChildren.length).toBe(0);

    // Enable master egress -> Google Fonts stylesheet IS allowed
    env.localStorage.setItem('kin_master_egress_enabled', 'true');
    applyThemeToDom({ ...THEME_PRESETS['aurora'], fontFamily: jetbrains.family });
    expect(env.docClassList.has('dark')).toBe(true);
    expect(env.headChildren.some((n) => n.id === 'kin-font-jetbrains')).toBe(true);

    // Corrupt mode in localStorage falls back safely
    env.localStorage.setItem('kin_theme_settings', JSON.stringify({ mode: 'corrupted' }));
    expect(loadInitialThemeSettings().preset).toBe('ocean-haze');

    saveThemeSettings(THEME_PRESETS['obsidian']);
    expect(loadInitialThemeSettings().preset).toBe('obsidian');
  });

  it('computeTaskSignature and isAgentAvailable evaluate deterministically', async () => {
    installBrowserEnv();
    vi.resetModules();
    const { computeTaskSignature, isAgentAvailable } = await import('../src/store/kinStore.js');

    const sig = await computeTaskSignature('secret-key', 'task-42');
    expect(sig).toMatch(/^[0-9a-f]{64}$/);

    const cloudAgent: any = { id: 'a1', name: 'coder', displayName: '@Coder', role: 'Dev', activeModelId: 'openai/gpt-4o' };
    const localAgent: any = { id: 'a2', name: 'local', displayName: '@Local', role: 'Dev', activeModelId: 'ollama/llama3' };

    expect(
      isAgentAvailable(
        cloudAgent,
        { online: false, models: [] },
        [{ id: 'c1', provider: 'openai', keyName: 'k', status: 'active' }],
        []
      )
    ).toBe(true);

    expect(
      isAgentAvailable(localAgent, { online: false, models: [] }, [], [])
    ).toBe(false);

    expect(
      isAgentAvailable(localAgent, { online: true, models: ['llama3:latest'] }, [], [])
    ).toBe(true);
  });

  it('FilePreviewModal resolveAndSanitizePreviewUrl prefixes /api/ with Tauri getApiBaseUrl()', async () => {
    installBrowserEnv({ isTauri: true, origin: 'http://tauri.localhost', kinPort: '54331' });
    vi.resetModules();
    const tauriPreviewMod = await import('../src/components/files/FilePreviewModal.js');

    expect(tauriPreviewMod.resolveAndSanitizePreviewUrl('/api/projects/p1/artifacts?path=a.png&raw=true')).toEqual({
      url: 'http://127.0.0.1:54331/api/projects/p1/artifacts?path=a.png&raw=true',
      isUnsafe: false,
    });
  });
});
