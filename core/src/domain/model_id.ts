const providers = new Set([
  'ollama', 'openai', 'anthropic', 'gemini', 'groq', 'deepseek', 'xai', 'azure', 'nvidia', 'custom',
  'openrouter', 'together', 'deepinfra', 'vllm', 'fireworks', 'perplexity', 'cerebras', 'lmstudio',
  'openai_compatible',
]);

export type AgentModelStatus = 'ready' | 'unverified' | 'offline' | 'unconfigured' | 'egress_blocked' | 'credential_required';

export const AGENT_MODEL_STATUS_LABEL: Record<AgentModelStatus, string> = {
  ready: 'Model installed',
  unverified: 'Inference unverified',
  offline: 'Model offline',
  unconfigured: 'Model unavailable',
  egress_blocked: 'Blocked by egress settings',
  credential_required: 'Agent credential required',
};

export function resolveConfiguredModelId(activeModelId?: string, defaultModelId?: string): string | undefined {
  const selected = activeModelId?.trim();
  if (selected && selected !== 'inherit') return selected;
  const inherited = defaultModelId?.trim();
  return inherited && inherited !== 'inherit' ? inherited : undefined;
}

export function parseModelId(
  modelId: string,
  options: { isCustomProvider?: (provider: string) => boolean; defaultToOpenRouter?: boolean } = {},
): [provider: string, model: string] {
  const id = modelId.trim();
  const colon = id.indexOf(':');
  const slash = id.indexOf('/');
  const acceptsProvider = (name: string) => providers.has(name) || options.isCustomProvider?.(name);
  if (colon !== -1 && (slash === -1 || colon < slash)) {
    const prefix = id.slice(0, colon).toLowerCase();
    if (acceptsProvider(prefix)) return [prefix, id.slice(colon + 1)];
  }
  if (slash === -1 || id.slice(0, slash).toLowerCase() === 'registry.ollama.ai') return ['ollama', id];
  const prefix = id.slice(0, slash).toLowerCase();
  if (prefix === 'nvidia' && id.endsWith(':free')) return ['openrouter', id];
  if (!acceptsProvider(prefix) && options.defaultToOpenRouter) return ['openrouter', id];
  return [prefix, id.slice(slash + 1)];
}

export function normalizeOllamaModelName(name: string): string {
  const normalized = name.trim().toLowerCase().replace(/^(?:registry\.ollama\.ai\/)?(?:library\/)?/, '');
  return normalized.lastIndexOf(':') > normalized.lastIndexOf('/') ? normalized : `${normalized}:latest`;
}

export function hasInstalledOllamaModel(model: string, installed: readonly string[]): boolean {
  const expected = normalizeOllamaModelName(model);
  return Array.isArray(installed) && installed.some(name => normalizeOllamaModelName(name) === expected);
}
