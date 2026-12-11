import { getApiBaseUrl, isLocalKinApiUrl } from '../store/kinStore.js';

const SAFE_PREVIEW_DATA_URL_RE =
  /^data:(image\/(png|jpeg|jpg|gif|webp)|application\/pdf);base64,[a-z0-9+/=\s]+$/i;
const localPreviewHosts = new Set(['localhost', '127.0.0.1', '[::1]', 'tauri.localhost']);
const projectFilePath = /^\/api\/projects\/[^/]+\/(?:artifacts(?:\/file)?|uploads\/[^/]+\/download)$/;

export function resolveAndSanitizePreviewUrl(
  rawUrl?: string | null
): { url: string | null; isUnsafe: boolean } {
  if (typeof rawUrl !== 'string') return { url: null, isUnsafe: false };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { url: null, isUnsafe: false };

  if (/^blob:/i.test(trimmed) && !/[\u0000-\u0020\u007F]/.test(trimmed)) {
    return { url: trimmed, isUnsafe: false };
  }
  if (SAFE_PREVIEW_DATA_URL_RE.test(trimmed)) {
    return { url: trimmed, isUnsafe: false };
  }
  if (/[\u0000-\u001F\u007F\\]/.test(trimmed)) return { url: null, isUnsafe: true };

  const relativeApi = trimmed.startsWith('/api/');
  const apiBase = getApiBaseUrl();
  const origin = typeof window === 'undefined' ? 'http://127.0.0.1' : window.location.origin;
  try {
    const parsed = relativeApi ? new URL(trimmed, apiBase || origin) : new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && localPreviewHosts.has(parsed.hostname) &&
        !parsed.username && !parsed.password && projectFilePath.test(parsed.pathname)) {
      if (relativeApi && !apiBase) {
        return { url: `${parsed.pathname}${parsed.search}${parsed.hash}`, isUnsafe: false };
      }
      if (isLocalKinApiUrl(parsed.href, apiBase)) return { url: parsed.href, isUnsafe: false };
    }
  } catch { /* Malformed inputs have no preview target. */ }

  return { url: null, isUnsafe: true };
}
