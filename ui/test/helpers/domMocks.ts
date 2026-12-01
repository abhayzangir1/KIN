import { vi } from 'vitest';

export interface MemoryStorage {
  length: number;
  clear: () => void;
  getItem: (key: string) => string | null;
  key: (index: number) => string | null;
  removeItem: (key: string) => void;
  setItem: (key: string, value: string) => void;
}

export function createMemoryStorage(): MemoryStorage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      const keys = Array.from(store.keys());
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

export class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  closed = false;
  onopen: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  listeners = new Map<string, Array<(ev: any) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: any) => void) {
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, fn: (ev: any) => void) {
    const arr = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      arr.filter((f) => f !== fn)
    );
  }

  emit(type: string, payload: unknown) {
    const ev = { data: typeof payload === 'string' ? payload : JSON.stringify(payload) };
    for (const fn of this.listeners.get(type) || []) {
      fn(ev);
    }
  }

  triggerOpen() {
    this.onopen?.({});
  }

  triggerError() {
    this.onerror?.({});
  }

  close() {
    this.closed = true;
  }
}

export interface BrowserEnvOptions {
  origin?: string;
  search?: string;
  pathname?: string;
  port?: string;
  isTauri?: boolean;
  kinPort?: string;
  platform?: string;
  fetchImpl?: (...args: any[]) => Promise<Response>;
}

const savedGlobals: Record<string, { had: boolean; value: unknown }> = {};

function setGlobal(name: string, value: unknown) {
  if (!(name in savedGlobals)) {
    savedGlobals[name] = {
      had: Object.prototype.hasOwnProperty.call(globalThis, name),
      value: (globalThis as any)[name],
    };
  }
  Object.defineProperty(globalThis, name, {
    value,
    writable: true,
    configurable: true,
  });
}

export function installBrowserEnv(options: BrowserEnvOptions = {}) {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const origin = options.origin ?? (options.isTauri ? 'http://tauri.localhost' : 'http://127.0.0.1:54321');
  const parsedOrigin = new URL(origin);
  const fetchMock = vi.fn(
    options.fetchImpl ||
      (async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
  );

  const styleMap = new Map<string, string>();
  const docClassList = new Set<string>();
  const bodyClassList = new Set<string>();
  const headChildren: Array<{ id?: string; rel?: string; href?: string }> = [];

  const mockDocument = {
    documentElement: {
      style: {
        setProperty: (k: string, v: string) => styleMap.set(k, v),
        getPropertyValue: (k: string) => styleMap.get(k) || '',
      },
      classList: {
        add: (...cls: string[]) => cls.forEach((c) => docClassList.add(c)),
        remove: (...cls: string[]) => cls.forEach((c) => docClassList.delete(c)),
        contains: (c: string) => docClassList.has(c),
      },
    },
    body: {
      style: {} as Record<string, string>,
      appendChild: vi.fn((node: any) => node),
      removeChild: vi.fn((node: any) => node),
      classList: {
        add: (...cls: string[]) => cls.forEach((c) => bodyClassList.add(c)),
        remove: (...cls: string[]) => cls.forEach((c) => bodyClassList.delete(c)),
        contains: (c: string) => bodyClassList.has(c),
      },
    },
    head: {
      appendChild: (node: any) => {
        headChildren.push(node);
        return node;
      },
    },
    getElementById: (id: string) => headChildren.find((n) => n.id === id) || null,
    createElement: (tag: string) => ({
      tagName: tag.toUpperCase(),
      href: '',
      download: '',
      click: vi.fn(),
    }),
  };

  const listeners = new Map<string, Array<(ev: any) => void>>();
  const mockWindow: any = {
    location: {
      origin,
      protocol: parsedOrigin.protocol,
      hostname: parsedOrigin.hostname,
      port: options.port ?? parsedOrigin.port ?? '',
      pathname: options.pathname ?? '/',
      search: options.search ?? '',
      hash: '',
    },
    history: {
      replaceState: vi.fn(),
    },
    localStorage,
    sessionStorage,
    fetch: fetchMock,
    innerWidth: 1440,
    addEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = listeners.get(type) || [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = listeners.get(type) || [];
      listeners.set(
        type,
        arr.filter((f) => f !== fn)
      );
    },
  };

  if (options.isTauri) {
    mockWindow.__TAURI_INTERNALS__ = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === 'get_ipc_token') return 'tauri-ipc-secret-token';
        if (cmd === 'pick_folder') return null;
        return null;
      }),
    };
  }
  if (options.kinPort) {
    mockWindow.__KIN_PORT__ = options.kinPort;
  }

  MockEventSource.instances = [];

  setGlobal('window', mockWindow);
  setGlobal('localStorage', localStorage);
  setGlobal('sessionStorage', sessionStorage);
  setGlobal('document', mockDocument);
  setGlobal('fetch', fetchMock);
  setGlobal('EventSource', MockEventSource);
  setGlobal('navigator', {
    platform: options.platform ?? 'Win32',
    clipboard: {
      writeText: vi.fn(async () => {}),
    },
  });

  return {
    window: mockWindow,
    localStorage,
    sessionStorage,
    document: mockDocument,
    styleMap,
    docClassList,
    bodyClassList,
    headChildren,
    fetchMock,
  };
}

export function resetBrowserEnv() {
  for (const [name, entry] of Object.entries(savedGlobals)) {
    if (entry.had) {
      Object.defineProperty(globalThis, name, {
        value: entry.value,
        writable: true,
        configurable: true,
      });
    } else {
      delete (globalThis as any)[name];
    }
    delete savedGlobals[name];
  }
  MockEventSource.instances = [];
}

const baselineStoreSnapshots = new WeakMap<object, Record<string, any>>();

export function setSsrStoreState<T extends Record<string, any>>(
  store: {
    getState: () => T;
    setState: (partial: Partial<T>) => void;
    getInitialState: () => T;
  },
  partial: Partial<T>
) {
  if (!baselineStoreSnapshots.has(store)) {
    baselineStoreSnapshots.set(store, { ...store.getInitialState() });
  }
  store.setState(partial);
  Object.assign(store.getInitialState(), partial);
}

export function resetSsrStoreState<T extends Record<string, any>>(
  store: {
    setState: (partial: Partial<T>, replace?: boolean) => void;
    getInitialState: () => T;
  }
) {
  const baseline = baselineStoreSnapshots.get(store);
  if (!baseline) return;
  store.setState(baseline as Partial<T>);
  Object.assign(store.getInitialState(), baseline);
}
