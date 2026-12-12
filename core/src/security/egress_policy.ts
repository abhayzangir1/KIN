// ============================================================================
// KIN SECURITY: AGENT CREDENTIAL SCOPING & CLOUD EGRESS CONSENT POLICY
// Enforces PRD § 12 least-privilege credential access and explicit egress opt-in.
// Strict default-deny: no agent accesses cloud credentials unless explicitly granted.
// ============================================================================

import { isLoopbackHost } from './ssrf_guard.js';

export interface ProviderCredential {
  id: string;
  provider: string;
  scopedAgentIds: string[];
}

export interface EgressConsentSettings {
  masterEgressEnabled: boolean;
  allowPrompts: boolean;
  allowSharedMemory: boolean;
  allowPrivateNotes: boolean;
  allowDirectMessages: boolean;
  allowWebSearchContext?: boolean;
}

export type EgressConsentPolicy = EgressConsentSettings;

export type EgressCategory =
  | 'prompt'
  | 'privateNote'
  | 'dm'
  | 'sharedMemory'
  | 'webSearchContext'
  | 'webFetch'
  | 'web_fetch'
  | 'webSearch'
  | 'web_search'
  | 'externalMessage'
  | 'webhook'
  | 'browser'
  | 'release_update'
  | 'mcp'
  | 'mcpRemote'
  | 'oauth'
  | 'modelDiscovery'
  | 'model_discovery'
  | 'model_pull'
  | 'model_verification';

export const DEFAULT_EGRESS_CONSENT: EgressConsentSettings = {
  masterEgressEnabled: false,
  allowPrompts: false,
  allowSharedMemory: false,
  allowPrivateNotes: false,
  allowDirectMessages: false,
  allowWebSearchContext: false,
};

export class EgressBlockedError extends Error {
  public readonly code = 'EGRESS_BLOCKED';
  public readonly category: EgressCategory;
  public readonly targetUrl: string;

  constructor(targetUrl: string, category: EgressCategory, message?: string) {
    super(
      message ||
        `CLOUD EGRESS BLOCKED (EGRESS_BLOCKED): Outbound ${category} request to '${targetUrl}' denied because masterEgressEnabled is false.`
    );
    this.name = 'EgressBlockedError';
    this.category = category;
    this.targetUrl = targetUrl;
  }
}

/**
 * Returns true if targetUrl targets a local loopback interface (localhost, *.localhost,
 * 127.0.0.0/8, ::1, [::1], ::ffff:127.x.x.x) or matches the exact origin of a configured
 * loopback Ollama host. Explicitly returns false for 0.0.0.0, ::, RFC1918, and 169.254.*.
 */
export function isLoopbackOrLocalOllamaUrl(targetUrl: string, localOllamaHost?: string): boolean {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(targetUrl.trim());
  } catch {
    return false;
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    return false;
  }

  if (isLoopbackHost(parsed.hostname)) {
    return true;
  }

  if (localOllamaHost && typeof localOllamaHost === 'string' && localOllamaHost.trim().length > 0) {
    try {
      const rawOllama = localOllamaHost.trim();
      const ollamaWithScheme = /^[a-z]+:\/\//i.test(rawOllama) ? rawOllama : `http://${rawOllama}`;
      const ollamaParsed = new URL(ollamaWithScheme);
      if (parsed.origin === ollamaParsed.origin && isLoopbackHost(ollamaParsed.hostname)) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  return isLoopbackOrLocalOllamaUrl(rawUrl);
}

/**
 * Authoritative fail-closed outbound network egress guard.
 * Allows local loopback/Ollama endpoints under local-first invariant while blocking
 * all external network URLs unless masterEgressEnabled is explicitly true (and
 * category-level consent permits the egress).
 */
export function assertEgressAllowed(
  targetUrl: string,
  category: EgressCategory,
  policyOrResolver?: EgressConsentSettings | (() => EgressConsentSettings | undefined),
  options?: { localOllamaHost?: string }
): void {
  let parsed: URL;
  try {
    parsed = new URL(String(targetUrl || '').trim());
  } catch {
    throw new EgressBlockedError(
      String(targetUrl || ''),
      category,
      `CLOUD EGRESS BLOCKED (EGRESS_BLOCKED): Invalid target URL '${targetUrl}' for ${category}.`
    );
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto === 'about:' || proto === 'data:' || proto === 'blob:' || proto === 'file:') {
    return;
  }

  // A pull can initiate registry traffic even when KIN reaches Ollama over loopback.
  if (category !== 'model_pull' && isLoopbackOrLocalOllamaUrl(parsed.toString(), options?.localOllamaHost)) {
    return;
  }

  const resolved = typeof policyOrResolver === 'function' ? policyOrResolver() : policyOrResolver;
  const consent = resolved ?? DEFAULT_EGRESS_CONSENT;

  if (!consent.masterEgressEnabled) {
    throw new EgressBlockedError(
      parsed.toString(),
      category,
      `CLOUD EGRESS BLOCKED (EGRESS_BLOCKED): Outbound ${category} request to '${parsed.hostname}' denied because masterEgressEnabled is false.`
    );
  }

  if (
    category === 'prompt' ||
    category === 'privateNote' ||
    category === 'dm' ||
    category === 'sharedMemory' ||
    category === 'webSearchContext'
  ) {
    if (!canEgressData(category, consent)) {
      throw new EgressBlockedError(
        parsed.toString(),
        category,
        `CLOUD EGRESS BLOCKED (EGRESS_BLOCKED): Outbound ${category} transmission to '${parsed.hostname}' denied by egress consent policy.`
      );
    }
  } else if ((category === 'webSearch' || category === 'web_search') && consent.allowWebSearchContext === false) {
    throw new EgressBlockedError(
      parsed.toString(),
      category,
      `CLOUD EGRESS BLOCKED (EGRESS_BLOCKED): Outbound ${category} request to '${parsed.hostname}' denied because allowWebSearchContext is false.`
    );
  }
}

/**
 * Checks whether an agent is explicitly authorized to access a provider credential.
 * Enforces strict default-deny when scopedAgentIds is empty.
 * Wildcard ('*') permits universal access.
 */
export function isAgentAuthorizedForCredential(
  cred: ProviderCredential,
  requestingAgentId: string
): boolean {
  if (!cred.scopedAgentIds || cred.scopedAgentIds.length === 0) {
    // Strict default-deny: no agents permitted if scopedAgentIds is empty
    return false;
  }
  if (cred.scopedAgentIds.includes('*')) {
    // Universal access granted to all agents
    return true;
  }
  return cred.scopedAgentIds.includes(requestingAgentId);
}

/**
 * Evaluates whether a data category is permitted to egress to cloud LLMs based on operator consent.
 * If masterEgressEnabled is false, all egress is unconditionally blocked.
 */
export function canEgressData(
  type: 'prompt' | 'privateNote' | 'dm' | 'sharedMemory' | 'webSearchContext',
  consent: EgressConsentSettings
): boolean {
  if (!consent.masterEgressEnabled) {
    return false;
  }
  if (type === 'prompt') return Boolean(consent.allowPrompts);
  if (type === 'privateNote') return Boolean(consent.allowPrivateNotes);
  if (type === 'dm') return Boolean(consent.allowDirectMessages);
  if (type === 'sharedMemory') return Boolean(consent.allowSharedMemory);
  if (type === 'webSearchContext') return Boolean(consent.allowWebSearchContext);
  return false;
}
