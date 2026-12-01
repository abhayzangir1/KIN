import { getApiBaseUrl } from '../store/kinStore.js';

const SAFE_PREVIEW_DATA_URL_RE =
  /^data:(image\/(png|jpeg|jpg|gif|webp)|application\/pdf);base64,[a-z0-9+/=\s]+$/i;

export function resolveAndSanitizePreviewUrl(
  rawUrl?: string | null
): { url: string | null; isUnsafe: boolean } {
  if (typeof rawUrl !== 'string') return { url: null, isUnsafe: false };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { url: null, isUnsafe: false };

  const normalized = trimmed.replace(/[\u0000-\u001F\u007F\s]+/g, '');
  if (
    !normalized ||
    normalized.startsWith('//') ||
    normalized.startsWith('/\\') ||
    normalized.startsWith('\\')
  ) {
    return { url: null, isUnsafe: true };
  }

  if (normalized.startsWith('/api/')) {
    const apiBase = getApiBaseUrl();
    return { url: apiBase ? `${apiBase}${trimmed}` : trimmed, isUnsafe: false };
  }

  if (/^blob:/i.test(normalized)) {
    return { url: trimmed, isUnsafe: false };
  }

  if (/^data:/i.test(normalized)) {
    if (SAFE_PREVIEW_DATA_URL_RE.test(trimmed)) {
      return { url: trimmed, isUnsafe: false };
    }
    return { url: null, isUnsafe: true };
  }

  const colonIdx = normalized.indexOf(':');
  const slashIdx = normalized.search(/[/?#]/);
  if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
    const scheme = normalized.slice(0, colonIdx).toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      return { url: trimmed, isUnsafe: false };
    }
    return { url: null, isUnsafe: true };
  }

  return { url: null, isUnsafe: true };
}
