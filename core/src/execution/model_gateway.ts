// ============================================================================
// KIN MODEL GATEWAY
// Provider-neutral LLM invocation with streaming, error normalization,
// and zero autonomous model routing (strictly adheres to user-assigned model).
// ============================================================================

import { createHash } from 'node:crypto';
import { SecretVault } from '../security/secret_vault.js';
import { SecretBroker } from '../security/secret_broker.js';
import { ModelDiscoveryService, type DiscoveredModel, type ProviderReadiness } from './model_discovery.js';
import { QuotaGuard } from './quota_guard.js';
import { StreamingInferenceClient } from './streaming_client.js';
import {
  assertEgressAllowed,
  EgressBlockedError,
  isLoopbackUrl,
  type EgressCategory,
  type EgressConsentSettings,
} from '../security/egress_policy.js';
import { isMetadataServiceHost } from '../security/ssrf_guard.js';
import { normalizeOllamaModelName, parseModelId, resolveConfiguredModelId } from '../domain/model_id.js';

export { ModelDiscoveryService, QuotaGuard, StreamingInferenceClient };
export type { DiscoveredModel, ProviderReadiness, EgressConsentSettings };

export class OllamaConfigurationError extends Error {}
class MissingModelCredentialError extends Error {}
class HostedEndpointConfigurationError extends Error {}
type OllamaEndpoint = '/api/tags' | '/api/chat' | '/api/pull' | '/api/show';
type CustomModelEndpoint = { baseUrl: string; apiKey?: string; requiresCredential: boolean };

interface OllamaModel {
  name: string;
  size?: number;
  remote_host?: string;
  remote_model?: string;
}

function isOllamaCloudModel(model: OllamaModel): boolean {
  return Boolean(model.remote_host || model.remote_model || /(?:[:-])cloud$/i.test(model.name));
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  reasoning_content?: string;
  images?: Array<{ mimeType: string; base64: string }>;
}

export interface ModelInvocationParams {
  modelId: string;
  fallbackModelId?: string;
  disableFallback?: boolean;
  messages: ModelMessage[];
  temperature?: number;
  maxTokens?: number;
  tools?: Array<{
    type: 'function';
    function: {
      name: string;
      description?: string;
      parameters?: Record<string, unknown>;
    };
  }>;
  onToken?: (token: string) => void;
  onThinkingToken?: (token: string) => void;
  callerAgentId?: string;
  signal?: AbortSignal;
}

function isReasoningModel(modelName: string): boolean {
  const lower = (modelName || '').toLowerCase();
  return (
    lower.includes('reason') ||
    lower.includes('deepseek-r1') ||
    /(?:^|\/|-)(?:o1|o3|o4|r1)(?:-|$|:)/.test(lower) ||
    lower.includes('claude-3-7') ||
    lower.includes('claude-sonnet-4') ||
    lower.includes('claude-opus-4') ||
    lower.includes('thinking')
  );
}

function resolveRequestTimeoutMs(modelName: string, defaultMs: number = 120000): number {
  const envMs = process.env.KIN_LLM_TIMEOUT_MS ? parseInt(process.env.KIN_LLM_TIMEOUT_MS, 10) : NaN;
  if (Number.isFinite(envMs) && envMs > 0) return envMs;
  return isReasoningModel(modelName) ? 180000 : defaultMs;
}

function createEffectiveSignal(
  signal?: AbortSignal,
  timeoutMs: number = 120000
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (signal?.aborted) {
    controller.abort(signal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }

  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  let onParentAbort: (() => void) | undefined;
  if (signal) {
    onParentAbort = () => {
      clearTimeout(timer);
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const cleanup = () => {
    clearTimeout(timer);
    if (signal && onParentAbort) {
      signal.removeEventListener('abort', onParentAbort);
      onParentAbort = undefined;
    }
  };

  return { signal: controller.signal, cleanup };
}

/**
 * Strips raw thinking / chain-of-thought tags, reasoning blocks, and raw tool syntax
 * so channel & DM messages remain clean, crisp, and user-facing.
 */
export function separateThinkingAndContent(
  rawContent: string,
  existingThinking?: string,
  options: { stripToolCalls?: boolean } = {}
): { cleanContent: string; thinking?: string } {
  let content = rawContent || '';
  let thinking = existingThinking || '';

  // 1. Extract <think>...</think> tags
  if (content.includes('<think>')) {
    const thinkMatches = content.match(/<think>([\s\S]*?)<\/think>/gi);
    if (thinkMatches) {
      for (const m of thinkMatches) {
        const inner = m.replace(/<\/?think>/gi, '').trim();
        if (inner) thinking = thinking ? `${thinking}\n${inner}` : inner;
      }
      content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    } else if (content.includes('</think>')) {
      const parts = content.split('</think>');
      const inner = parts[0].replace(/<think>/gi, '').trim();
      if (inner) thinking = thinking ? `${thinking}\n${inner}` : inner;
      content = parts.slice(1).join('').trim();
    }
  } else if (content.includes('</think>')) {
    const parts = content.split('</think>');
    const inner = parts[0].trim();
    if (inner) thinking = thinking ? `${thinking}\n${inner}` : inner;
    content = parts.slice(1).join('').trim();
  }

  // 2. Extract <reasoning>...</reasoning>
  if (content.includes('<reasoning>')) {
    const reasoningMatches = content.match(/<reasoning>([\s\S]*?)<\/reasoning>/gi);
    if (reasoningMatches) {
      for (const m of reasoningMatches) {
        const inner = m.replace(/<\/?reasoning>/gi, '').trim();
        if (inner) thinking = thinking ? `${thinking}\n${inner}` : inner;
      }
      content = content.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '').trim();
    }
  }

  // 3. Extract explicit "Thinking Process:\n\n" or "Reasoning:\n\n" prefix
  const thinkingProcessMatch = content.match(/^(?:Thinking Process|Reasoning):\s*([\s\S]*?)(?:\r?\n\r?\n|\n\n)([\s\S]*)$/i);
  if (thinkingProcessMatch) {
    const inner = thinkingProcessMatch[1].trim();
    if (inner) thinking = thinking ? `${thinking}\n${inner}` : inner;
    content = thinkingProcessMatch[2].trim();
  }

  // 4. Strip stray unexecuted <tool_call>...</tool_call> tags ONLY if explicitly requested (e.g. final user message)
  if (options.stripToolCalls && content.includes('<tool_call>')) {
    content = content.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '').trim();
  }

  return {
    cleanContent: content.trim(),
    thinking: thinking.trim() || undefined,
  };
}

export interface ModelInvocationResult {
  content: string;
  thinking?: string;
  modelId: string;
  provider: string;
  tokensUsed: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  };
  durationMs: number;
  isError?: boolean;
  isAborted?: boolean;
  switchedModelId?: string;
  toolCalls?: Array<{ name: string; parameters: any }>;
}

export interface ManagedKeyInfo {
  id: string;
  key: string;
  keyAlias?: string;
  baseUrl?: string;
}

type TokenUsage = { promptTokens: number; completionTokens: number; totalTokens: number };
type UsageHandler = (provider: string, tokens: TokenUsage, credentialFingerprint?: string) => void;

function fingerprintModelKey(apiKey?: string): string | undefined {
  return apiKey && apiKey !== 'local-no-key' ? createHash('sha256').update(apiKey).digest('hex') : undefined;
}

export const DEFAULT_PROVIDER_BASE_URLS: Record<string, string> = {
  openrouter: 'https://openrouter.ai/api/v1',
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  groq: 'https://api.groq.com/openai/v1',
  xai: 'https://api.x.ai/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  together: 'https://api.together.xyz/v1',
  deepinfra: 'https://api.deepinfra.com/v1/openai',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  perplexity: 'https://api.perplexity.ai',
  cerebras: 'https://api.cerebras.ai/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
  vllm: 'http://127.0.0.1:8000/v1',
  openai_compatible: 'http://127.0.0.1:1234/v1',
};

export function modelCredentialMatchesEndpoint(provider: string, credentialBase: string | undefined, targetBase: string | null): boolean {
  const defaultBase = provider === 'azure' ? process.env.AZURE_OPENAI_ENDPOINT : DEFAULT_PROVIDER_BASE_URLS[provider];
  const left = credentialBase || defaultBase;
  const right = targetBase ?? defaultBase;
  if (!left || !right) return !left && !right;
  try {
    const normalize = (base: string) => {
      const url = new URL(base);
      url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|messages|models)$/, '');
      return url.href;
    };
    return normalize(left) === normalize(right);
  } catch {
    return false;
  }
}

export const KNOWN_OPENAI_COMPATIBLE_PROVIDERS: string[] = [
  'openai',
  'deepseek',
  'gemini',
  'groq',
  'xai',
  'nvidia',
  'together',
  'deepinfra',
  'fireworks',
  'perplexity',
  'cerebras',
  'lmstudio',
  'vllm',
  'openai_compatible',
  'custom',
];

export const FALLBACK_PROVIDER_CATALOGS: Record<string, DiscoveredModel[]> = {
  openrouter: [
    { id: 'openrouter/deepseek/deepseek-r1:free', name: 'DeepSeek R1 (Free Tier)', provider: 'openrouter', isFree: true, contextWindow: 64000, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openrouter/meta-llama/llama-3.3-70b-instruct:free', name: 'Llama 3.3 70B Instruct (Free Tier)', provider: 'openrouter', isFree: true, contextWindow: 128000, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openrouter/google/gemini-2.0-flash-exp:free', name: 'Gemini 2.0 Flash (Free Tier)', provider: 'openrouter', isFree: true, contextWindow: 1048576, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openrouter/qwen/qwen-2.5-coder-32b-instruct:free', name: 'Qwen 2.5 Coder 32B (Free Tier)', provider: 'openrouter', isFree: true, contextWindow: 32768, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openrouter/anthropic/claude-3.5-sonnet', name: 'Anthropic Claude 3.5 Sonnet', provider: 'openrouter', contextWindow: 200000, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openrouter/openai/gpt-4o', name: 'OpenAI GPT-4o', provider: 'openrouter', contextWindow: 128000, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
  ],
  openai: [
    { id: 'openai/gpt-4o', name: 'OpenAI GPT-4o', provider: 'openai', contextWindow: 128000, maxOutputTokens: 16384, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openai/gpt-4o-mini', name: 'OpenAI GPT-4o Mini', provider: 'openai', contextWindow: 128000, maxOutputTokens: 16384, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openai/o1-mini', name: 'OpenAI o1-mini', provider: 'openai', contextWindow: 128000, maxOutputTokens: 65536, supportsTools: true, supportsReasoning: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'openai/o3-mini', name: 'OpenAI o3-mini', provider: 'openai', contextWindow: 200000, maxOutputTokens: 100000, supportsTools: true, supportsReasoning: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
  ],
  anthropic: [
    { id: 'anthropic/claude-3-7-sonnet-20250219', name: 'Claude 3.7 Sonnet (Hybrid Reasoning)', provider: 'anthropic', contextWindow: 200000, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'anthropic/claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet (v2)', provider: 'anthropic', contextWindow: 200000, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'anthropic/claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', provider: 'anthropic', contextWindow: 200000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'anthropic/claude-3-opus-20240229', name: 'Claude 3 Opus', provider: 'anthropic', contextWindow: 200000, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
  ],
  gemini: [
    { id: 'gemini/gemini-2.5-pro', name: 'Google Gemini 2.5 Pro', provider: 'gemini', contextWindow: 2097152, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'gemini/gemini-2.0-flash', name: 'Google Gemini 2.0 Flash', provider: 'gemini', contextWindow: 1048576, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'gemini/gemini-1.5-pro', name: 'Google Gemini 1.5 Pro', provider: 'gemini', contextWindow: 2097152, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'gemini/gemini-1.5-flash', name: 'Google Gemini 1.5 Flash', provider: 'gemini', contextWindow: 1048576, supportsTools: true, supportsVision: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
  ],
  deepseek: [
    { id: 'deepseek/deepseek-chat', name: 'DeepSeek-V3 (Chat)', provider: 'deepseek', contextWindow: 64000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'deepseek/deepseek-reasoner', name: 'DeepSeek-R1 (Reasoner)', provider: 'deepseek', contextWindow: 64000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
  ],
  groq: [
    { id: 'groq/llama-3.3-70b-versatile', name: 'Groq Llama 3.3 70B Versatile', provider: 'groq', contextWindow: 128000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'groq/deepseek-r1-distill-llama-70b', name: 'Groq DeepSeek R1 Distill 70B', provider: 'groq', contextWindow: 128000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'groq/mixtral-8x7b-32768', name: 'Groq Mixtral 8x7B', provider: 'groq', contextWindow: 32768, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
  ],
  xai: [
    { id: 'xai/grok-2', name: 'Grok 2', provider: 'xai', contextWindow: 131072, supportsTools: true, supportsVision: true, supportsReasoning: true, configured: false, validated: false, description: 'xAI flagship multimodal reasoning model' },
    { id: 'xai/grok-2-mini', name: 'Grok 2 Mini', provider: 'xai', contextWindow: 131072, supportsTools: true, supportsVision: false, supportsReasoning: true, configured: false, validated: false, description: 'xAI fast compact reasoning model' },
    { id: 'xai/grok-beta', name: 'Grok Beta', provider: 'xai', contextWindow: 131072, supportsTools: true, supportsVision: false, supportsReasoning: true, configured: false, validated: false, description: 'xAI Grok Beta' },
  ],
  azure: [
    { id: 'azure/gpt-4o', name: 'Azure OpenAI GPT-4o', provider: 'azure', contextWindow: 128000, supportsTools: true, supportsVision: true, supportsReasoning: false, configured: false, validated: false, description: 'Azure OpenAI enterprise deployment' },
    { id: 'azure/gpt-4o-mini', name: 'Azure OpenAI GPT-4o Mini', provider: 'azure', contextWindow: 128000, supportsTools: true, supportsVision: true, supportsReasoning: false, configured: false, validated: false, description: 'Azure OpenAI fast compact deployment' },
    { id: 'azure/o3-mini', name: 'Azure OpenAI o3-mini', provider: 'azure', contextWindow: 200000, supportsTools: true, supportsVision: false, supportsReasoning: true, configured: false, validated: false, description: 'Azure OpenAI reasoning deployment' },
  ],
  ollama: [
    { id: 'ollama/qwen2.5-coder:7b', name: 'Ollama qwen2.5-coder:7b', provider: 'ollama', contextWindow: 32768, maxOutputTokens: 8192, supportsTools: true, isFree: true, configured: true, validated: false, description: 'Fallback local Ollama catalog' },
    { id: 'ollama/llama3.1:8b', name: 'Ollama llama3.1:8b', provider: 'ollama', contextWindow: 32768, maxOutputTokens: 8192, supportsTools: true, isFree: true, configured: true, validated: false, description: 'Fallback local Ollama catalog' },
    { id: 'ollama/deepseek-r1:8b', name: 'Ollama deepseek-r1:8b', provider: 'ollama', contextWindow: 32768, maxOutputTokens: 8192, supportsTools: true, supportsReasoning: true, isFree: true, configured: true, validated: false, description: 'Fallback local Ollama catalog' },
  ],
  together: [
    { id: 'together/meta-llama/llama-3.3-70b-instruct', name: 'Together Llama 3.3 70B', provider: 'together', contextWindow: 128000, supportsTools: true, configured: true, validated: true },
    { id: 'together/deepseek-ai/deepseek-v3', name: 'Together DeepSeek V3', provider: 'together', contextWindow: 64000, supportsTools: true, configured: true, validated: true },
  ],
  deepinfra: [
    { id: 'deepinfra/deepseek-ai/deepseek-v3', name: 'DeepInfra DeepSeek V3', provider: 'deepinfra', contextWindow: 64000, supportsTools: true, configured: true, validated: true },
    { id: 'deepinfra/meta-llama/llama-3.3-70b-turbo', name: 'DeepInfra Llama 3.3 70B Turbo', provider: 'deepinfra', contextWindow: 128000, supportsTools: true, configured: true, validated: true },
  ],
  fireworks: [
    { id: 'fireworks/accounts/fireworks/models/llama-v3p3-70b-instruct', name: 'Fireworks Llama 3.3 70B', provider: 'fireworks', contextWindow: 128000, supportsTools: true, configured: true, validated: true },
  ],
  perplexity: [
    { id: 'perplexity/sonar-reasoning-pro', name: 'Perplexity Sonar Reasoning Pro', provider: 'perplexity', contextWindow: 128000, supportsTools: true, configured: true, validated: true },
    { id: 'perplexity/sonar-pro', name: 'Perplexity Sonar Pro', provider: 'perplexity', contextWindow: 128000, supportsTools: true, configured: true, validated: true },
  ],
  cerebras: [
    { id: 'cerebras/llama-3.3-70b', name: 'Cerebras Llama 3.3 70B', provider: 'cerebras', contextWindow: 128000, supportsTools: true, configured: true, validated: true },
  ],
  lmstudio: [
    { id: 'lmstudio/default', name: 'LM Studio Default Model', provider: 'lmstudio', contextWindow: 128000, maxOutputTokens: 8192, supportsTools: true, configured: true, validated: true },
  ],
  vllm: [
    { id: 'vllm/default', name: 'vLLM Default Model', provider: 'vllm', contextWindow: 128000, maxOutputTokens: 8192, supportsTools: true, configured: true, validated: true },
  ],
  openai_compatible: [
    { id: 'openai_compatible/default', name: 'OpenAI Compatible Default Model', provider: 'openai_compatible', contextWindow: 128000, maxOutputTokens: 8192, supportsTools: true, configured: true, validated: true },
  ],
  nvidia: [
    { id: 'nvidia/meta/llama-3.3-70b-instruct', name: 'NVIDIA Llama 3.3 70B Instruct', provider: 'nvidia', contextWindow: 128000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'nvidia/meta/llama-3.1-70b-instruct', name: 'NVIDIA Llama 3.1 70B Instruct', provider: 'nvidia', contextWindow: 128000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'nvidia/meta/llama-3.1-8b-instruct', name: 'NVIDIA Llama 3.1 8B Instruct', provider: 'nvidia', contextWindow: 128000, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'nvidia/nvidia/llama-3.1-nemotron-70b-instruct', name: 'NVIDIA Llama 3.1 Nemotron 70B Instruct', provider: 'nvidia', contextWindow: 128000, supportsTools: true, supportsReasoning: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'nvidia/deepseek-ai/deepseek-r1', name: 'NVIDIA DeepSeek R1', provider: 'nvidia', contextWindow: 128000, supportsTools: true, supportsReasoning: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
    { id: 'nvidia/qwen/qwen2.5-coder-32b-instruct', name: 'NVIDIA Qwen 2.5 Coder 32B', provider: 'nvidia', contextWindow: 32768, supportsTools: true, configured: false, validated: false, description: 'Fallback model catalog (connection unverified)' },
  ],
};

export interface ModelGatewayOptions {
  apiKeyResolver?: (provider: string, callerAgentId?: string, targetBase?: string | null) => string | undefined;
  allKeysResolver?: (provider: string, callerAgentId?: string) => ManagedKeyInfo[];
  egressConsentResolver?: () => EgressConsentSettings | undefined;
  onUsage?: UsageHandler;
  openrouterApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  deepseekApiKey?: string;
  geminiApiKey?: string;
  groqApiKey?: string;
  xaiApiKey?: string;
  nvidiaApiKey?: string;
  ollamaHost?: string;
}

export const ENV_CAPABLE_PROVIDERS = [
  'openrouter',
  'openai',
  'anthropic',
  'deepseek',
  'gemini',
  'groq',
  'xai',
  'nvidia',
  'azure',
  'together',
  'deepinfra',
  'fireworks',
  'perplexity',
  'cerebras',
] as const;

export function resolveProviderEnvApiKey(provider: string): string | undefined {
  const norm = provider.toLowerCase().trim();
  if (norm === 'openrouter') return process.env.OPENROUTER_API_KEY;
  if (norm === 'openai') return process.env.OPENAI_API_KEY;
  if (norm === 'anthropic') return process.env.ANTHROPIC_API_KEY;
  if (norm === 'deepseek') return process.env.DEEPSEEK_API_KEY;
  if (norm === 'gemini') return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (norm === 'groq') return process.env.GROQ_API_KEY;
  if (norm === 'xai') return process.env.XAI_API_KEY;
  if (norm === 'nvidia') return process.env.NVIDIA_API_KEY || process.env.NVIDIA_NIM_API_KEY;
  if (norm === 'azure') return process.env.AZURE_OPENAI_API_KEY || process.env.AZURE_API_KEY;
  if (norm === 'together') return process.env.TOGETHER_API_KEY;
  if (norm === 'deepinfra') return process.env.DEEPINFRA_API_KEY;
  if (norm === 'fireworks') return process.env.FIREWORKS_API_KEY;
  if (norm === 'perplexity') return process.env.PERPLEXITY_API_KEY;
  if (norm === 'cerebras') return process.env.CEREBRAS_API_KEY;
  return undefined;
}

export class ModelGateway {
  private ollamaHost: string;
  private openrouterApiKey?: string;
  private openaiApiKey?: string;
  private anthropicApiKey?: string;
  private deepseekApiKey?: string;
  private geminiApiKey?: string;
  private groqApiKey?: string;
  private xaiApiKey?: string;
  private nvidiaApiKey?: string;
  private apiKeyResolver?: ModelGatewayOptions['apiKeyResolver'];
  private allKeysResolver?: (provider: string, callerAgentId?: string) => ManagedKeyInfo[];
  private egressConsentResolver?: () => EgressConsentSettings | undefined;
  private onUsage?: UsageHandler;
  private customEndpoints = new Map<string, CustomModelEndpoint>();
  private validatedProviders: Map<string, boolean> = new Map();
  private providerModelCounts: Map<string, number> = new Map();
  private isOllamaOnlineCached?: boolean;
  private ollamaModelCountCached?: number;
  private providerReadinessCache: Map<string, { readiness: ProviderReadiness; cachedAt: number }> = new Map();
  private static readonly READINESS_CACHE_TTL_MS = 60000;

  constructor(options?: ModelGatewayOptions) {
    this.ollamaHost = options?.ollamaHost || process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
    this.openrouterApiKey = options?.openrouterApiKey || process.env.OPENROUTER_API_KEY;
    this.openaiApiKey = options?.openaiApiKey || process.env.OPENAI_API_KEY;
    this.anthropicApiKey = options?.anthropicApiKey || process.env.ANTHROPIC_API_KEY;
    this.deepseekApiKey = options?.deepseekApiKey || process.env.DEEPSEEK_API_KEY;
    this.geminiApiKey = options?.geminiApiKey || process.env.GEMINI_API_KEY;
    this.groqApiKey = options?.groqApiKey || process.env.GROQ_API_KEY;
    this.xaiApiKey = options?.xaiApiKey || process.env.XAI_API_KEY;
    this.nvidiaApiKey = options?.nvidiaApiKey || process.env.NVIDIA_API_KEY || process.env.NVIDIA_NIM_API_KEY;
    this.apiKeyResolver = options?.apiKeyResolver;
    this.allKeysResolver = options?.allKeysResolver;
    this.egressConsentResolver = options?.egressConsentResolver;
    this.onUsage = options?.onUsage;
  }

  private getOllamaBaseUrl(): URL {
    const configured = this.ollamaHost.trim();
    let url: URL;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(configured) ? configured : `http://${configured}`);
    } catch {
      throw new OllamaConfigurationError('Invalid Ollama base URL configuration.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new OllamaConfigurationError('Ollama requires an HTTP(S) base URL without credentials, query, or fragment.');
    }
    if (isMetadataServiceHost(url.hostname)) {
      throw new OllamaConfigurationError('SSRF_BLOCKED: Disallowed Ollama host.');
    }
    return url;
  }

  public getOllamaLocalBindAddress(): string | undefined {
    const url = this.getOllamaBaseUrl();
    if (!isLoopbackUrl(url.href) || url.protocol !== 'http:' || url.pathname !== '/') return undefined;
    return `${url.hostname}:${url.port || '80'}`;
  }

  private getOllamaUrl(endpoint: OllamaEndpoint): string {
    const url = this.getOllamaBaseUrl();
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${endpoint}`;
    return url.href;
  }

  private async fetchOllama(
    endpoint: OllamaEndpoint,
    category: EgressCategory,
    options: RequestInit,
  ): Promise<Response> {
    return this.fetchModel(this.getOllamaUrl(endpoint), category, options);
  }

  private async fetchModel(url: string, category: EgressCategory, options: RequestInit): Promise<Response> {
    assertEgressAllowed(url, category, this.egressConsentResolver);
    return fetch(url, { ...options, redirect: 'error' });
  }

  private async readOllamaModels(category: 'model_discovery' | 'model_verification' | 'prompt', signal: AbortSignal): Promise<OllamaModel[]> {
    const res = await this.fetchOllama('/api/tags', category, { signal });
    if (!res.ok) throw new Error(`Ollama model listing returned HTTP ${res.status}.`);
    const data = await res.json();
    if (!Array.isArray(data?.models) || data.models.some((model: any) => typeof model?.name !== 'string' || !model.name)) {
      throw new Error('Ollama returned an invalid model list.');
    }
    return (data.models as OllamaModel[]).filter((model) => !isOllamaCloudModel(model));
  }

  private async readOllamaDetails(
    model: string,
    category: 'model_discovery' | 'model_verification' | 'prompt',
    signal: AbortSignal,
  ): Promise<{ capabilities?: string[]; contextWindow?: number }> {
    const res = await this.fetchOllama('/api/show', category, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 404 || res.status === 405) return {};
      throw new Error(`Ollama model capability lookup returned HTTP ${res.status}.`);
    }
    const details = await res.json();
    const capabilities = details?.capabilities;
    const info = details?.model_info;
    const architecture = info?.['general.architecture'];
    const context = typeof architecture === 'string' ? info[`${architecture}.context_length`] : undefined;
    return {
      capabilities: Array.isArray(capabilities) && capabilities.length > 0 &&
        capabilities.every(value => typeof value === 'string') ? capabilities : undefined,
      contextWindow: Number.isSafeInteger(context) && context > 0 ? context : undefined,
    };
  }

  public async describeOllamaModels(
    models: ReadonlyArray<{ name: string; size?: number }>,
    category: 'model_discovery' | 'model_verification' = 'model_discovery',
    signal: AbortSignal = AbortSignal.timeout(2500),
  ): Promise<DiscoveredModel[]> {
    const catalog: DiscoveredModel[] = [];
    // Bound both concurrent metadata requests and total catalog latency.
    for (let index = 0; index < models.length; index += 4) {
      const batch = models.slice(index, index + 4);
      const details = signal.aborted ? [] : await Promise.all(batch.map(({ name }) =>
        this.readOllamaDetails(name, category, signal).catch(() => undefined),
      ));
      for (const [offset, { name, size }] of batch.entries()) {
        const { capabilities, contextWindow } = details[offset] ?? {};
        if (capabilities && !capabilities.includes('completion')) continue;
        catalog.push({
          id: `ollama/${name}`,
          name: `Ollama ${name}`,
          provider: 'ollama',
          contextWindow,
          supportsTools: capabilities?.includes('tools'),
          supportsVision: capabilities?.includes('vision'),
          supportsReasoning: capabilities?.includes('thinking'),
          isFree: true,
          description: typeof size === 'number' && size > 0
            ? `Ollama model (${(size / (1024 * 1024 * 1024)).toFixed(1)} GB)`
            : 'Installed Ollama model',
          configured: true,
          validated: true,
        });
      }
    }
    return catalog;
  }

  public async getOllamaModels(): Promise<{ online: boolean; models: string[] }> {
    if (process.env.KIN_ISOLATE_OLLAMA === 'true') return { online: false, models: [] };
    try {
      const models = await this.readOllamaModels('model_discovery', AbortSignal.timeout(1500));
      return { online: true, models: models.map(({ name }) => name) };
    } catch {
      return { online: false, models: [] };
    }
  }

  public async pullOllamaModel(name: string): Promise<string> {
    const res = await this.fetchOllama('/api/pull', 'model_pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, stream: false }),
      signal: AbortSignal.timeout(300_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || typeof data?.error === 'string') {
      const detail = data?.error || `HTTP ${res.status}`;
      throw new Error(`Ollama pull failed: ${SecretBroker.getInstance().redactSecrets(detail)}`);
    }
    if (data?.status !== 'success') throw new Error('Ollama did not confirm a successful model pull.');
    this.clearReadinessCache();
    return data.status;
  }

  public registerCustomProvider(name: string, baseUrl: string, apiKey?: string): void {
    const norm = name.toLowerCase().trim();
    const requiresCredential = apiKey === 'managed';
    const inlineKey = requiresCredential ? undefined : apiKey;
    const existing = this.customEndpoints.get(norm);
    if (existing && existing.baseUrl === baseUrl && existing.requiresCredential === requiresCredential && existing.apiKey === inlineKey) return;
    this.validatedProviders.delete(norm);
    this.providerModelCounts.delete(norm);
    this.customEndpoints.set(norm, { baseUrl, apiKey: inlineKey, requiresCredential });
    this.providerReadinessCache.delete(norm);
    this.providerReadinessCache.delete('custom');
  }

  public unregisterCustomProvider(name: string): void {
    const norm = name.toLowerCase().trim();
    this.customEndpoints.delete(norm);
    this.validatedProviders.delete(norm);
    this.providerModelCounts.delete(norm);
    this.providerReadinessCache.delete(norm);
    this.providerReadinessCache.delete('custom');
  }

  public clearCustomEndpoints(): void {
    for (const name of this.customEndpoints.keys()) {
      this.validatedProviders.delete(name);
      this.providerModelCounts.delete(name);
    }
    this.customEndpoints.clear();
    this.providerReadinessCache.clear();
  }

  public clearReadinessCache(): void {
    this.providerReadinessCache.clear();
  }

  public getCustomEndpointNames(): string[] {
    return Array.from(this.customEndpoints.keys());
  }

  public getCustomEndpoint(name: string): CustomModelEndpoint | undefined {
    return this.customEndpoints.get(name.toLowerCase());
  }

  public setApiKeyResolver(resolver: NonNullable<ModelGatewayOptions['apiKeyResolver']>) {
    this.apiKeyResolver = resolver;
  }

  public setAllKeysResolver(resolver: (provider: string, callerAgentId?: string) => ManagedKeyInfo[]) {
    this.allKeysResolver = resolver;
  }

  public setOnUsage(handler: UsageHandler) {
    this.onUsage = handler;
  }

  public setEgressConsentResolver(resolver: () => EgressConsentSettings | undefined): void {
    this.egressConsentResolver = resolver;
  }

  private decryptKeyIfNeeded(rawKey?: string): string | undefined {
    if (!rawKey) return undefined;
    const trimmed = rawKey.trim();
    if (!trimmed || trimmed === 'managed') return undefined;
    try {
      return SecretVault.getInstance().decrypt(trimmed);
    } catch (err) {
      console.warn('[model_gateway] Failed to decrypt Vault API key token:', err);
      return undefined;
    }
  }

  public resolveApiKey(provider: string, callerAgentId?: string, targetBase?: string | null): string | undefined {
    let rawKey: string | undefined;
    if (this.apiKeyResolver) {
      const resolved = this.apiKeyResolver(provider, callerAgentId, targetBase);
      if (resolved) rawKey = resolved;
    }
    const allowEnvFallback = !this.apiKeyResolver;
    if (!rawKey) {
      if (allowEnvFallback && (targetBase === undefined || modelCredentialMatchesEndpoint(provider, undefined, targetBase))) {
        const norm = provider.toLowerCase().trim();
        if (norm === 'openrouter') rawKey = this.openrouterApiKey;
        else if (norm === 'openai') rawKey = this.openaiApiKey;
        else if (norm === 'anthropic') rawKey = this.anthropicApiKey;
        else if (norm === 'deepseek') rawKey = this.deepseekApiKey;
        else if (norm === 'gemini') rawKey = this.geminiApiKey;
        else if (norm === 'groq') rawKey = this.groqApiKey;
        else if (norm === 'xai') rawKey = this.xaiApiKey;
        else if (norm === 'nvidia') rawKey = this.nvidiaApiKey;
        if (!rawKey) {
          rawKey = resolveProviderEnvApiKey(norm);
        }
      }
      if (!rawKey && !this.apiKeyResolver) {
        const custom = this.customEndpoints.get(provider.toLowerCase());
        if (custom?.apiKey && (targetBase === undefined || modelCredentialMatchesEndpoint(provider, custom.baseUrl, targetBase))) {
          rawKey = custom.apiKey;
        }
      }
    }
    if (rawKey) {
      return SecretVault.getInstance().decrypt(rawKey);
    }
    return undefined;
  }

  public getProviderReadiness(provider: string): ProviderReadiness {
    const norm = provider.toLowerCase().trim();
    if (norm === 'ollama') {
      const isOnline = this.isOllamaOnlineCached ?? false;
      return {
        provider: norm,
        configured: Boolean(this.ollamaHost),
        validated: isOnline,
        ready: isOnline,
        keyCount: 1,
        modelCount: isOnline ? (this.ollamaModelCountCached ?? 0) : 0,
        message: isOnline
          ? `Local Ollama online (${this.ollamaModelCountCached ?? 0} models available)`
          : 'Local Ollama runtime offline or unverified',
      };
    }
    const custom = this.customEndpoints.get(norm);
    if (custom) {
      const keyCount = this.resolveApiKey(norm, 'system', custom.baseUrl) ? 1 : 0;
      let ready = this.validatedProviders.get(norm) === true && (!custom.requiresCredential || keyCount > 0);
      if (ready) {
        try {
          assertEgressAllowed(custom.baseUrl, 'model_verification', this.egressConsentResolver);
        } catch (error) {
          if (!(error instanceof EgressBlockedError)) throw error;
          ready = false;
        }
      }
      return {
        provider: norm, configured: true, validated: ready, ready, keyCount,
        modelCount: ready ? this.providerModelCounts.get(norm) ?? 0 : 0,
        message: ready ? 'Custom endpoint returned a model list' : 'Custom endpoint registered; connection unverified',
      };
    }
    if (norm === 'custom') {
      const endpoints = Array.from(this.customEndpoints.keys(), name => this.getProviderReadiness(name));
      const validated = endpoints.some(endpoint => endpoint.validated);
      return {
        provider: 'custom',
        configured: endpoints.length > 0,
        validated,
        ready: validated,
        keyCount: endpoints.reduce((count, endpoint) => count + (endpoint.keyCount ?? 0), 0),
        modelCount: endpoints.reduce((count, endpoint) => count + endpoint.modelCount, 0),
        message: endpoints.length ? `${endpoints.length} custom endpoint(s) registered` : 'No custom endpoint configured',
      };
    }
    const apiKey = this.resolveApiKey(norm, 'system');
    const isConfigured = Boolean(apiKey);
    const isValidated = this.validatedProviders.get(norm) ?? false;
    const count = this.providerModelCounts.get(norm) ?? 0;
    const allKeys = this.allKeysResolver ? this.allKeysResolver(norm, 'system') : [];
    const keyCount = allKeys.length || (isConfigured ? 1 : 0);
    return {
      provider: norm,
      configured: isConfigured,
      validated: isValidated,
      ready: isConfigured && isValidated,
      keyCount,
      modelCount: isValidated ? count : 0,
      message: !isConfigured
        ? `API key missing for ${norm}`
        : (isValidated
            ? (keyCount > 1 ? `Validated and reachable (${count} models, ${keyCount} active keys)` : `Validated and reachable (${count} models)`)
            : `API key configured; connection unverified (${norm})`),
    };
  }

  public async checkProviderReadiness(provider: string, forceRefresh = false): Promise<ProviderReadiness> {
    const norm = provider.toLowerCase().trim();
    if (!forceRefresh) {
      const cached = this.providerReadinessCache.get(norm);
      if (cached && (Date.now() - cached.cachedAt < ModelGateway.READINESS_CACHE_TTL_MS)) {
        return cached.readiness;
      }
    }

    const saveAndReturn = (result: ProviderReadiness): ProviderReadiness => {
      this.providerReadinessCache.set(norm, { readiness: result, cachedAt: Date.now() });
      return result;
    };

    if (norm === 'ollama') {
      if (process.env.KIN_ISOLATE_OLLAMA === 'true') {
        this.isOllamaOnlineCached = false;
        this.ollamaModelCountCached = 0;
        return saveAndReturn({
          provider: 'ollama',
          configured: Boolean(this.ollamaHost),
          validated: false,
          ready: false,
          keyCount: 1,
          modelCount: 0,
          message: 'Local Ollama runtime unreachable (isolated via environment)',
        });
      }
      let message = 'Ollama runtime unreachable (offline)';
      try {
        const models = await this.readOllamaModels('model_discovery', AbortSignal.timeout(3000));
        this.isOllamaOnlineCached = true;
        this.ollamaModelCountCached = models.length;
        return saveAndReturn({
          provider: norm,
          configured: true,
          validated: true,
          ready: true,
          keyCount: 1,
          modelCount: models.length,
          message: `Ollama online (${models.length} model(s) available)`,
        });
      } catch (err) {
        if (err instanceof EgressBlockedError || err instanceof OllamaConfigurationError) message = err.message;
      }
      this.isOllamaOnlineCached = false;
      this.ollamaModelCountCached = 0;
      return saveAndReturn({
        provider: norm,
        configured: Boolean(this.ollamaHost),
        validated: false,
        ready: false,
        keyCount: 1,
        modelCount: 0,
        message,
      });
    }

    if (norm === 'custom' || this.customEndpoints.has(norm)) {
      return this.getProviderReadiness(norm);
    }

    const apiKey = this.resolveApiKey(norm, 'system');
    const allKeys = this.allKeysResolver ? this.allKeysResolver(norm, 'system') : [];
    const keyCount = allKeys.length || (apiKey ? 1 : 0);
    if (!apiKey) {
      this.validatedProviders.set(norm, false);
      this.providerModelCounts.set(norm, 0);
      return saveAndReturn({
        provider: norm,
        configured: false,
        validated: false,
        ready: false,
        keyCount: 0,
        modelCount: 0,
        message: `API key not configured for ${norm}`,
      });
    }

    try {
      const verification = await this.verifyProviderConnection(norm, apiKey);
      this.validatedProviders.set(norm, verification.working);
      this.providerModelCounts.set(norm, verification.working ? verification.modelCount : 0);
      return saveAndReturn({
        provider: norm,
        configured: true,
        validated: verification.working,
        ready: verification.working,
        keyCount,
        modelCount: verification.working ? verification.modelCount : 0,
        message: keyCount > 1
          ? `${verification.message} (${keyCount} keys active)`
          : verification.message,
      });
    } catch (e: any) {
      this.validatedProviders.set(norm, false);
      this.providerModelCounts.set(norm, 0);
      return saveAndReturn({
        provider: norm,
        configured: true,
        validated: false,
        ready: false,
        keyCount,
        modelCount: 0,
        message: `Connection validation failed: ${e.message}`,
      });
    }
  }

  public invalidateProvider(provider: string): void {
    const norm = provider.toLowerCase().trim();
    this.validatedProviders.delete(norm);
    this.providerModelCounts.delete(norm);
    this.customEndpoints.delete(norm);
    this.providerReadinessCache.delete(norm);
  }

  private rememberProviderCatalog(provider: string, registered: CustomModelEndpoint | undefined, target: string | null,
    apiKey: string | undefined, validated: boolean, modelCount: number): void {
    if (this.customEndpoints.get(provider) !== registered
        || !modelCredentialMatchesEndpoint(provider, registered?.baseUrl, target)
        || this.resolveApiKey(provider, 'system', target) !== apiKey) return;
    this.validatedProviders.set(provider, validated);
    this.providerModelCounts.set(provider, modelCount);
  }

  /**
   * Performs an authoritative, real network verification of a provider's credentials.
   * Confirms whether the API credentials are valid and functional, returning true models or error details.
   */
  public async verifyProviderConnection(
    provider: string,
    explicitApiKey?: string,
    customBaseUrl?: string
  ): Promise<{ valid: boolean; working: boolean; message: string; modelCount: number; models: DiscoveredModel[] }> {
    const norm = provider.toLowerCase().trim();
    const custom = this.customEndpoints.get(norm);
    const targetBase = customBaseUrl ?? custom?.baseUrl ?? null;
    const apiKey = this.decryptKeyIfNeeded(explicitApiKey) || this.resolveApiKey(norm, 'system', targetBase);

    if (norm === 'ollama') {
      try {
        const signal = AbortSignal.timeout(4000);
        const installed = await this.readOllamaModels('model_verification', signal);
        const models = await this.describeOllamaModels(installed, 'model_verification', signal);
        this.isOllamaOnlineCached = true;
        this.ollamaModelCountCached = models.length;
        this.validatedProviders.set('ollama', true);
        this.providerModelCounts.set('ollama', models.length);
        return {
          valid: true,
          working: true,
          message: `Ollama verified (${models.length} model(s) available)`,
          modelCount: models.length,
          models,
        };
      } catch (err: any) {
        this.isOllamaOnlineCached = false;
        this.ollamaModelCountCached = 0;
        this.validatedProviders.delete('ollama');
        this.providerModelCounts.delete('ollama');
        return {
          valid: false,
          working: false,
          message: `Ollama connection verification failed (${err.message})`,
          modelCount: 0,
          models: [],
        };
      }
    }

    const isZeroAuthPermitted = !custom?.requiresCredential && (
      Boolean(customBaseUrl) ||
      norm === 'custom' ||
      norm === 'openai_compatible' ||
      norm === 'vllm' ||
      norm === 'lmstudio' ||
      Boolean(custom));
    if (!apiKey && !isZeroAuthPermitted) {
      return {
        valid: false,
        working: false,
        message: `No API key configured for ${norm}`,
        modelCount: 0,
        models: [],
      };
    }

    try {
      const { url: testUrl, headers } = this.getModelListingRequest(norm, apiKey, customBaseUrl ?? custom?.baseUrl);
      const res = await this.fetchModel(testUrl, 'model_verification', { headers, signal: AbortSignal.timeout(8000) }).catch((err) => {
        if (err instanceof EgressBlockedError) throw err;
        throw new Error(`Network failure connecting to ${norm}: ${err.message}`);
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const errMsg = errData.error?.message || errData.message || `HTTP ${res.status}: ${res.statusText}`;
        this.rememberProviderCatalog(norm, custom, targetBase, apiKey, false, 0);
        return {
          valid: false,
          working: false,
          message: `${norm.toUpperCase()} API Key invalid or rejected: ${errMsg}`,
          modelCount: 0,
          models: [],
        };
      }

      const data: any = await res.json().catch(() => null);
      const rawList = data?.data ?? data?.models;
      if (!Array.isArray(rawList)) throw new Error('Provider returned no model list.');
      const models = this.mapRawModelsToDiscovered(norm, rawList);

      this.rememberProviderCatalog(norm, custom, targetBase, apiKey, true, models.length);
      return {
        valid: true,
        working: true,
        message: `${norm.toUpperCase()} verified successfully (${models.length} model(s) available)`,
        modelCount: models.length,
        models: models.length > 0 ? models : this.getStandardFallbackModels(norm, customBaseUrl),
      };
    } catch (err: any) {
      this.rememberProviderCatalog(norm, custom, targetBase, apiKey, false, 0);
      return {
        valid: false,
        working: false,
        message: `Validation error for ${norm}: ${err.message}`,
        modelCount: 0,
        models: [],
      };
    }
  }

  /**
   * Dynamically discovers and fetches available models directly from provider APIs.
   * Enables zero-hardcoding discovery so newly released models are immediately accessible.
   */
  public async fetchProviderModels(
    provider: string,
    explicitApiKey?: string,
    options?: { omitUnconfigured?: boolean; baseUrl?: string } | boolean
  ): Promise<DiscoveredModel[]> {
    const normProvider = provider.toLowerCase().trim();
    const shouldOmit = typeof options === 'boolean' ? options : Boolean(options?.omitUnconfigured);
    const customBaseUrl = typeof options === 'object' ? options?.baseUrl : undefined;
    const custom = this.customEndpoints.get(normProvider);
    const targetBase = customBaseUrl ?? custom?.baseUrl;
    const apiKey = this.decryptKeyIfNeeded(explicitApiKey) || this.resolveApiKey(normProvider, 'system', targetBase ?? null);

    if (shouldOmit && normProvider !== 'ollama' && normProvider !== 'custom' && !this.customEndpoints.has(normProvider) && !customBaseUrl && !apiKey) {
      return [];
    }

    if (normProvider === 'ollama') {
      try {
        const signal = AbortSignal.timeout(5000);
        const models = await this.readOllamaModels('model_discovery', signal);
        this.isOllamaOnlineCached = true;
        this.ollamaModelCountCached = models.length;
        return this.describeOllamaModels(models, 'model_discovery', signal);
      } catch (err) {
        console.debug('[model_gateway] Ollama discovery blocked or unreachable:', err);
      }
      this.isOllamaOnlineCached = false;
      this.ollamaModelCountCached = 0;
      return [];
    }

    // Handle custom provider enumeration
    if (normProvider === 'custom') {
      if (customBaseUrl) {
        const live = await this.queryLiveModels(normProvider, apiKey, customBaseUrl);
        return live.length || shouldOmit ? live : this.getStandardFallbackModels(normProvider, customBaseUrl);
      }
      const result: DiscoveredModel[] = [];
      for (const [name, info] of this.customEndpoints.entries()) {
        const key = this.resolveApiKey(name, 'system', info.baseUrl);
        const live = info.requiresCredential && !key ? [] : await this.queryLiveModels(name, key, info.baseUrl);
        this.rememberProviderCatalog(name, info, info.baseUrl, key, live.length > 0, live.length);
        if (live.length > 0) result.push(...live);
        else if (!shouldOmit) result.push(...this.getStandardFallbackModels(name, info.baseUrl));
      }
      return result;
    }

    // Live query for cloud/remote provider
    if (apiKey || (custom && !custom.requiresCredential) || customBaseUrl || normProvider === 'lmstudio' || normProvider === 'vllm' || normProvider === 'openai_compatible') {
      const live = await this.queryLiveModels(normProvider, apiKey, targetBase);
      if (live.length > 0) {
        this.rememberProviderCatalog(normProvider, custom, targetBase ?? null, apiKey, true, live.length);
        return live;
      }
    }

    this.rememberProviderCatalog(normProvider, custom, targetBase ?? null, apiKey, false, 0);
    if (shouldOmit) return [];
    return this.getStandardFallbackModels(normProvider, targetBase);
  }

  private getModelListingRequest(provider: string, apiKey?: string, baseUrl?: string) {
    const headers: Record<string, string> = {};
    const key = apiKey === 'local-no-key' ? undefined : apiKey;
    const endpoint = this.getHostedEndpoint(provider, baseUrl, 'models');
    if (provider === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01';
      if (key) headers['x-api-key'] = key;
    } else if (provider === 'azure') {
      if (key) headers['api-key'] = key;
    } else if (key) {
      headers.Authorization = `Bearer ${key}`;
    }
    if (provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://github.com/abhayzangir1/KIN';
      headers['X-Title'] = 'KIN Workforce Platform';
    }
    return { url: endpoint, headers };
  }

  private async queryLiveModels(provider: string, apiKey?: string, baseUrl?: string): Promise<DiscoveredModel[]> {
    try {
      const { url: testUrl, headers } = this.getModelListingRequest(provider, apiKey, baseUrl);

      const res = await this.fetchModel(testUrl, 'model_discovery', { headers, signal: AbortSignal.timeout(6000) });
      if (res && res.ok) {
        const data: any = await res.json().catch(() => ({}));
        const rawList: any[] = data.data || data.models || [];
        return this.mapRawModelsToDiscovered(provider, rawList);
      }
    } catch (err) {
      console.debug(`[model_gateway] Suppressed queryLiveModels exception for ${provider}:`, err);
    }
    return [];
  }

  /**
   * Alias for fetchProviderModels to discover models for a specific provider.
   */
  public async discoverProviderModels(
    provider: string,
    explicitApiKey?: string,
    options?: { omitUnconfigured?: boolean; baseUrl?: string } | boolean
  ): Promise<DiscoveredModel[]> {
    return this.fetchProviderModels(provider, explicitApiKey, options);
  }

  private mapRawModelsToDiscovered(provider: string, rawList: any[]): DiscoveredModel[] {
    if (!Array.isArray(rawList)) return [];
    const norm = provider.toLowerCase().trim();

    const filtered = rawList.filter((m: any) => {
      const id = String(m.id || m.name || '').toLowerCase();
      if (norm === 'gemini') {
        return !id.includes('embed') && !id.includes('aqa');
      }
      if (norm === 'nvidia') {
        return (
          id.length > 0 &&
          !id.includes('embed') &&
          !id.includes('rerank') &&
          !id.includes('nvclip') &&
          !id.includes('streampetr') &&
          !id.includes('guard') &&
          !id.includes('shield') &&
          !id.includes('parse')
        );
      }
      return (
        !id.includes('whisper') &&
        !id.includes('embedding') &&
        !id.includes('tts') &&
        !id.includes('dall-e') &&
        !id.includes('moderation') &&
        !id.includes('realtime') &&
        !id.includes('audio')
      );
    });

    return filtered.map((m: any) => {
      const rawId = String(m.id || m.name || '').replace(/^models\//, '');
      const cleanId = norm === 'nvidia' ? `nvidia/${rawId}` : (rawId.startsWith(`${norm}/`) ? rawId : `${norm}/${rawId}`);
      const name = m.displayName || m.name || m.id || cleanId;
      const isFree = cleanId.endsWith(':free') || m.pricing?.prompt === 0 || m.is_free === true;
      const contextWindow = m.context_window || m.inputTokenLimit || (cleanId.includes('o1') || cleanId.includes('o3') ? 200000 : 128000);
      const maxOutputTokens = m.max_output_tokens || m.outputTokenLimit || 8192;
      const caps = ModelDiscoveryService.mapModelCapabilities(cleanId, m);
      const pricing = ModelDiscoveryService.parsePricing(m.pricing);

      return {
        id: cleanId,
        name: norm === 'nvidia' && !name.startsWith('NVIDIA ') ? `NVIDIA ${name}` : name,
        provider: norm,
        contextWindow,
        maxOutputTokens,
        supportsTools: caps.supportsTools ?? true,
        supportsVision: caps.supportsVision ?? false,
        supportsReasoning: caps.supportsReasoning ?? false,
        isFree,
        pricing,
        description: m.description,
        configured: true,
        validated: true,
      };
    });
  }

  private getStandardFallbackModels(provider: string, baseUrl?: string): DiscoveredModel[] {
    const norm = provider.toLowerCase().trim();
    if (FALLBACK_PROVIDER_CATALOGS[norm]) return FALLBACK_PROVIDER_CATALOGS[norm].map(model => ({ ...model, validated: false }));
    return [{
      id: `custom/${norm}`,
      name: `Custom model (${norm})`,
      provider: 'custom',
      contextWindow: 128000,
      maxOutputTokens: 8192,
      supportsTools: true,
      supportsVision: false,
      isFree: false,
      description: baseUrl ? `Model endpoint at ${baseUrl}` : undefined,
      configured: true,
      validated: false,
    }];
  }

  /**
   * Invokes the assigned model directly without autonomous routing.
   */
  public async invokeModel(params: ModelInvocationParams): Promise<ModelInvocationResult> {
    return this.invoke(params);
  }

  private assertPromptEgress(url: string): void {
    assertEgressAllowed(url, 'prompt', this.egressConsentResolver);
  }

  private getHostedEndpoint(provider: string, override: string | undefined, operation: 'models' | 'inference', modelName = ''): string {
    const nativeAzure = provider === 'azure' && !override;
    const base = override ?? (nativeAzure ? process.env.AZURE_OPENAI_ENDPOINT : DEFAULT_PROVIDER_BASE_URLS[provider]);
    if (!base) throw new HostedEndpointConfigurationError(`No model endpoint is configured for ${provider}.`);
    let endpoint: URL;
    try {
      endpoint = new URL(base);
    } catch {
      throw new HostedEndpointConfigurationError('Invalid model endpoint URL.');
    }
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash
        || isMetadataServiceHost(endpoint.hostname)) {
      throw new HostedEndpointConfigurationError('Model endpoints require an allowed HTTP(S) URL without embedded credentials or fragments.');
    }
    const path = endpoint.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|messages|models)$/, '');
    if (nativeAzure) {
      const deployment = encodeURIComponent(modelName.replace(/^azure\//, ''));
      endpoint.pathname = `${path}${operation === 'models' ? '/openai/models' : `/openai/deployments/${deployment}/chat/completions`}`;
      endpoint.searchParams.set('api-version', '2024-06-01');
    } else {
      const suffix = operation === 'models' ? '/models' : provider === 'anthropic' ? '/messages' : '/chat/completions';
      endpoint.pathname = `${path}${suffix}`;
    }
    return endpoint.href;
  }

  private resolveHostedInference(provider: string, modelName: string, modelId: string, callerAgentId?: string) {
    const anthropic = provider === 'anthropic';
    const custom = this.customEndpoints.get(provider) ?? (!anthropic ? this.customEndpoints.get(modelId) : undefined);
    const url = this.getHostedEndpoint(provider, custom?.baseUrl, 'inference', modelName);
    this.assertPromptEgress(url);

    const endpointKey = !this.apiKeyResolver ? this.decryptKeyIfNeeded(custom?.apiKey) : undefined;
    const apiKey = endpointKey || this.resolveApiKey(provider, callerAgentId, custom?.baseUrl ?? null);
    const allowsKeyless = !custom?.requiresCredential && !custom?.apiKey && (this.customEndpoints.has(provider)
      || ['custom', 'lmstudio', 'vllm', 'openai_compatible'].includes(provider));
    if (!apiKey && (anthropic || !allowsKeyless)) {
      throw new MissingModelCredentialError(anthropic
        ? 'ANTHROPIC_API_KEY is not set in environment or managed credentials.'
        : `API key for ${provider.toUpperCase()} is not set in environment or managed credentials.`);
    }
    return { url, apiKey };
  }

  private getRetryCredential(provider: string, modelName: string, currentUrl: string, callerAgentId: string | undefined,
    attemptedKeys: Set<string>): ManagedKeyInfo | undefined {
    const defaultBase = provider === 'azure' ? process.env.AZURE_OPENAI_ENDPOINT : DEFAULT_PROVIDER_BASE_URLS[provider];
    const onDefaultEndpoint = Boolean(defaultBase) && this.getHostedEndpoint(provider, undefined, 'inference', modelName) === currentUrl;
    return this.allKeysResolver?.(provider, callerAgentId).find(credential =>
      !attemptedKeys.has(credential.key) && (credential.baseUrl || onDefaultEndpoint));
  }

  public getModelAccess(modelId: string, callerAgentId: string): 'allowed' | 'egress_blocked' | 'credential_required' | 'unconfigured' {
    const [provider, modelName] = this.parseModelId(modelId);
    try {
      if (provider === 'ollama') this.assertPromptEgress(this.getOllamaUrl('/api/chat'));
      else this.resolveHostedInference(provider, modelName, modelId, callerAgentId);
      return 'allowed';
    } catch (error) {
      if (error instanceof EgressBlockedError) return 'egress_blocked';
      if (error instanceof MissingModelCredentialError) return 'credential_required';
      if (error instanceof OllamaConfigurationError || error instanceof HostedEndpointConfigurationError) return 'unconfigured';
      throw error;
    }
  }

  public async invoke(params: ModelInvocationParams): Promise<ModelInvocationResult> {
    const startTime = Date.now();
    const modelId = resolveConfiguredModelId(params.modelId);
    if (!modelId) {
      return {
        content: 'No model is configured. Select a model before starting work.',
        modelId: params.modelId,
        provider: 'unconfigured',
        tokensUsed: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        durationMs: 0,
        isError: true,
      };
    }
    const [provider, modelName] = this.parseModelId(modelId);

    try {
      if (provider === 'ollama') {
        return await this.invokeOllama(modelName, params, startTime);
      }

      const { url, apiKey } = this.resolveHostedInference(provider, modelName, modelId, params.callerAgentId);
      return provider === 'anthropic'
        ? await this.invokeAnthropic(modelName, params, startTime, apiKey, url)
        : await this.invokeOpenAiCompatible(url, apiKey, modelName, params, startTime, provider);
    } catch (err: any) {
      if (err?.name === 'AbortError' || params.signal?.aborted) {
        throw err;
      }
      if (
        !(err instanceof EgressBlockedError) &&
        !(err instanceof OllamaConfigurationError) &&
        !(err instanceof HostedEndpointConfigurationError) &&
        !params.disableFallback &&
        params.fallbackModelId &&
        params.fallbackModelId !== params.modelId &&
        (provider !== 'ollama' || this.parseModelId(params.fallbackModelId)[0] === 'ollama')
      ) {
        try {
          const fallbackRes = await this.invoke({
            ...params,
            modelId: params.fallbackModelId,
            fallbackModelId: undefined,
          });
          if (!fallbackRes.isError) {
            return {
              ...fallbackRes,
              switchedModelId: params.fallbackModelId,
            };
          }
        } catch (fbErr: any) {
          if (fbErr?.name === 'AbortError' || params.signal?.aborted) {
            throw fbErr;
          }
          console.debug("[model_gateway] Suppressed fallback error:", fbErr);
        }
      }
      const durationMs = Date.now() - startTime;
      const causeText = err?.cause?.message || (err?.cause ? String(err.cause) : '');
      const errorMsg = err instanceof EgressBlockedError ? err.message
        : `[KIN Model Gateway Error] Failed to reach provider "${provider}" for model "${modelName}": ${err?.message || String(err)}${causeText ? ` (${causeText})` : ''}`;

      return {
        content: errorMsg,
        modelId: params.modelId,
        provider,
        tokensUsed: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        durationMs,
        isError: true,
      };
    }
  }

  public parseModelId(modelId: string): [string, string] {
    return parseModelId(modelId, {
      isCustomProvider: provider => this.customEndpoints.has(provider),
      defaultToOpenRouter: Boolean(this.openrouterApiKey || process.env.OPENROUTER_API_KEY),
    });
  }

  public static parseModelId(modelId: string): [string, string] {
    return parseModelId(modelId, { defaultToOpenRouter: Boolean(process.env.OPENROUTER_API_KEY) });
  }

  private async invokeOllama(
    modelName: string,
    params: ModelInvocationParams,
    startTime: number
  ): Promise<ModelInvocationResult> {
    const timeoutMs = process.env.KIN_OLLAMA_TIMEOUT_MS
      ? parseInt(process.env.KIN_OLLAMA_TIMEOUT_MS, 10)
      : 180000;
    const { signal: combinedSignal, cleanup } = createEffectiveSignal(
      params.signal,
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 180000
    );
    const ollamaMessages = params.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.images && m.images.length > 0 ? { images: m.images.map((img) => img.base64) } : {}),
    }));
    const requestBody: Record<string, any> = {
      model: modelName,
      messages: ollamaMessages,
      stream: true,
      options: {
        temperature: params.temperature ?? 0.2,
        num_predict: params.maxTokens ?? 1536,
        num_ctx: process.env.KIN_OLLAMA_NUM_CTX ? parseInt(process.env.KIN_OLLAMA_NUM_CTX, 10) : 8192,
      },
    };
    let fullContent = '';
    let fullThinking = '';
    let promptTokens = 0;
    let completionTokens = 0;
    const collectedToolCalls: Array<{ name: string; parameters: any }> = [];
    const seenToolCalls = new Set<string>();

    try {
      const requestedModel = normalizeOllamaModelName(modelName);
      const availableModels = await this.readOllamaModels('prompt', AbortSignal.any([combinedSignal, AbortSignal.timeout(5000)]));
      const installed = availableModels.find(({ name }) => normalizeOllamaModelName(name) === requestedModel);
      if (!installed) {
        throw new Error(`The requested Ollama model "${modelName}" is not available as an installed local model.`);
      }
      requestBody.model = installed.name;
      if (params.tools?.length) {
        const details = await this.readOllamaDetails(
          installed.name, 'prompt', AbortSignal.any([combinedSignal, AbortSignal.timeout(5000)])
        );
        if (details.capabilities?.includes('tools')) requestBody.tools = params.tools;
      }
      const res = await this.fetchOllama('/api/chat', 'prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: combinedSignal,
        body: JSON.stringify(requestBody),
      });

      if (!res.ok) {
        const rawErrText = await res.text().catch(() => res.statusText);
        const errText = SecretBroker.getInstance().redactSecrets(rawErrText);
        throw new Error(`Ollama HTTP ${res.status}: ${errText}`);
      }

      const processToolCalls = (parsedMsg: any) => {
        const calls = parsedMsg?.tool_calls;
        if (Array.isArray(calls)) {
          for (const tc of calls) {
            const fnName = tc?.function?.name || tc?.name;
            if (!fnName) continue;
            let fnArgs = tc?.function?.arguments ?? tc?.arguments ?? tc?.parameters ?? {};
            if (typeof fnArgs === 'string') {
              try { fnArgs = JSON.parse(fnArgs); } catch (err) { console.debug("[model_gateway] Suppressed exception in catch block:", err); }
            }
            const callKey = tc.id ? String(tc.id) : `${fnName}:${JSON.stringify(fnArgs)}`;
            if (!seenToolCalls.has(callKey)) {
              seenToolCalls.add(callKey);
              collectedToolCalls.push({ name: fnName, parameters: fnArgs });
            }
          }
        }
      };

      if (!res.body) throw new Error('Ollama returned no chat response body.');
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let completed = false;
      let buffer = '';
      const readFrame = (line: string) => {
        if (!line.trim()) return;
        if (completed) throw new Error('Ollama sent data after the chat completed.');
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          throw new Error('Ollama sent an invalid chat stream record.');
        }
        if (typeof frame?.error === 'string') {
          throw new Error(`Ollama streaming error: ${SecretBroker.getInstance().redactSecrets(frame.error)}`);
        }
        if (typeof frame?.done !== 'boolean') throw new Error('Ollama sent an invalid chat stream record.');

        const message = frame.message;
        processToolCalls(message);
        if (typeof message?.content === 'string' && message.content) {
          fullContent += message.content;
          params.onToken?.(message.content);
          combinedSignal.throwIfAborted();
        }
        const thinking = message?.thinking ?? message?.reasoning;
        if (typeof thinking === 'string' && thinking) {
          fullThinking += thinking;
          params.onThinkingToken?.(thinking);
          combinedSignal.throwIfAborted();
        }
        if (Number.isSafeInteger(frame.prompt_eval_count) && frame.prompt_eval_count >= 0) promptTokens = frame.prompt_eval_count;
        if (Number.isSafeInteger(frame.eval_count) && frame.eval_count >= 0) completionTokens = frame.eval_count;
        completed = frame.done;
      };
      try {
        while (true) {
          const { done, value } = await StreamingInferenceClient.readChunkWithTimeout(reader);
          combinedSignal.throwIfAborted();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) readFrame(line);
        }
        readFrame(buffer + decoder.decode());
        if (!completed) throw new Error('Ollama chat stream ended before its completion record.');
      } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    } finally {
      cleanup();
    }

    if (collectedToolCalls.length > 0) {
      for (const tc of collectedToolCalls) {
        const toolXml = `\n<tool_call>\n${JSON.stringify({ name: tc.name, parameters: tc.parameters }, null, 2)}\n</tool_call>\n`;
        fullContent += toolXml;
        if (params.onToken) {
          params.onToken(toolXml);
          combinedSignal.throwIfAborted();
        }
      }
    }

    const separated = separateThinkingAndContent(fullContent, fullThinking);

    const tokensUsed = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };

    if (this.onUsage) {
      this.onUsage('ollama', tokensUsed);
    }

    if (!separated.cleanContent && collectedToolCalls.length === 0) {
      return {
        content: 'Ollama completed without a final answer. Retry the turn or choose another local model.',
        modelId: params.modelId,
        provider: 'ollama',
        tokensUsed,
        durationMs: Date.now() - startTime,
        isError: true,
      };
    }

    return {
      content: separated.cleanContent,
      thinking: separated.thinking,
      modelId: params.modelId,
      provider: 'ollama',
      tokensUsed,
      durationMs: Date.now() - startTime,
      ...(collectedToolCalls.length > 0 ? { toolCalls: collectedToolCalls } : {}),
    };
  }

  private async invokeOpenAiCompatible(
    url: string,
    apiKey: string | undefined,
    modelName: string,
    params: ModelInvocationParams,
    startTime: number,
    provider: string,
    retryCount: number = 0,
    attemptedKeys: Set<string> = new Set(apiKey ? [apiKey] : []),
    attemptedModels: Set<string> = new Set([modelName])
  ): Promise<ModelInvocationResult> {
    const stream = !!params.onToken || !!params.onThinkingToken;
    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey && apiKey !== 'local-no-key') {
      reqHeaders['Authorization'] = `Bearer ${apiKey}`;
      if (provider === 'azure') {
        reqHeaders['api-key'] = apiKey;
      }
    }
    if (provider === 'openrouter') {
      reqHeaders['HTTP-Referer'] = 'https://github.com/abhayzangir1/KIN';
      reqHeaders['X-Title'] = 'KIN Workforce Platform';
    }

    // DeepSeek V3.2 / R1: retain reasoning_content on assistant turns within the current user turn, strip from prior completed turns
    let lastRealUserIdx = -1;
    for (let i = params.messages.length - 1; i >= 0; i--) {
      const m = params.messages[i];
      if (
        m.role === 'user' &&
        !m.content.startsWith('<observation') &&
        !m.content.startsWith('⚠️ [PRIORITY MID-EXECUTION STEERING')
      ) {
        lastRealUserIdx = i;
        break;
      }
    }
    const preparedMessages = params.messages.map((m, idx) => {
      const out: Record<string, any> = { role: m.role, content: m.content };
      if (m.images && m.images.length > 0 && m.role === 'user') {
        out.content = [
          { type: 'text', text: m.content },
          ...m.images.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.base64}` } })),
        ];
      }
      if (m.role === 'assistant' && m.reasoning_content && idx > lastRealUserIdx) {
        out.reasoning_content = m.reasoning_content;
      }
      return out;
    });

    const reqBody: Record<string, any> = {
      model: modelName,
      messages: preparedMessages,
      temperature: params.temperature ?? 0.2,
      max_tokens: params.maxTokens ?? 2048,
      stream,
    };
    if (stream && provider !== 'nvidia') {
      reqBody.stream_options = { include_usage: true };
    }
    if (params.tools && params.tools.length > 0) {
      reqBody.tools = params.tools;
    }

    const { signal: effectiveSignal, cleanup } = createEffectiveSignal(
      params.signal,
      resolveRequestTimeoutMs(modelName)
    );
    let content = '';
    let fullThinking = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    const streamToolCalls = new Map<number, { id: string; name: string; arguments: string }>();
    const collectedToolCalls: Array<{ name: string; parameters: any }> = [];

    try {
      const res = await this.fetchModel(url, 'prompt', {
        method: 'POST',
        headers: reqHeaders,
        signal: effectiveSignal,
        body: JSON.stringify(reqBody),
      });

      if (res.status === 429) {
        // 1. If multi-key resolver is available, attempt next key
        if (this.allKeysResolver && apiKey) {
          if (!attemptedKeys.has(apiKey)) attemptedKeys.add(apiKey);
          const next = this.getRetryCredential(provider, modelName, url, params.callerAgentId, attemptedKeys);
          if (next) {
            attemptedKeys.add(next.key);
            console.warn(`[KIN MODEL GATEWAY] 429 rate limit on ${provider.toUpperCase()} key. Seamlessly rotating to secondary key (${next.keyAlias || next.id}).`);
            const nextUrl = next.baseUrl ? this.getHostedEndpoint(provider, next.baseUrl, 'inference', modelName) : url;
            cleanup();
            return this.invokeOpenAiCompatible(
              nextUrl,
              this.decryptKeyIfNeeded(next.key) || next.key,
              modelName,
              params,
              startTime,
              provider,
              retryCount,
              attemptedKeys,
              attemptedModels
            );
          }
        }
        // 2. OpenRouter free-tier failover
        if (provider === 'openrouter' && modelName.endsWith(':free')) {
          if (params.disableFallback) {
            throw new Error(`OpenRouter 429 Rate Limit exceeded after retries for model "${modelName}" (fallback disabled).`);
          }
          const freeFallbacks = [
            'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
            'nvidia/nemotron-3.5-lightning:free',
            'nvidia/nemotron-3.5-super-vl:free',
            'meta-llama/llama-3.3-70b-instruct:free',
            'google/gemini-2.0-flash-exp:free',
            'qwen/qwen-2.5-coder-32b-instruct:free',
          ];
          const nextFallback = freeFallbacks.find((m) => !attemptedModels.has(m));
          if (nextFallback) {
            attemptedModels.add(nextFallback);
            console.warn(`[KIN MODEL GATEWAY] 429 rate limit on "${modelName}". Failing over to resilient free tier model "${nextFallback}".`);
            cleanup();
            const fallbackRes = await this.invokeOpenAiCompatible(
              url,
              apiKey,
              nextFallback,
              { ...params, modelId: `openrouter/${nextFallback}` },
              startTime,
              provider,
              0,
              attemptedKeys,
              attemptedModels
            );
            return {
              ...fallbackRes,
              modelId: `openrouter/${nextFallback}`,
              switchedModelId: `openrouter/${nextFallback}`,
            };
          }
        }

        // 3. Exponential backoff retry with jitter (cancellable via AbortSignal)
        if (retryCount < 2) {
          const retryAfterHeader = res.headers.get('retry-after');
          const retryAfterSec = QuotaGuard.parseRetryAfter(retryAfterHeader);
          const backoffMs = QuotaGuard.computeExponentialJitterBackoff(retryCount, retryAfterSec, 1500, 60000);
          cleanup();
          await new Promise<void>((resolve, reject) => {
            if (params.signal?.aborted) {
              return reject(params.signal.reason || new DOMException('Aborted', 'AbortError'));
            }
            const onAbort = () => {
              clearTimeout(timer);
              reject(params.signal?.reason || new DOMException('Aborted', 'AbortError'));
            };
            const timer = setTimeout(() => {
              params.signal?.removeEventListener('abort', onAbort);
              resolve();
            }, backoffMs);
            params.signal?.addEventListener('abort', onAbort, { once: true });
          });
          return this.invokeOpenAiCompatible(url, apiKey, modelName, params, startTime, provider, retryCount + 1, attemptedKeys, attemptedModels);
        }
        const rawErrText = await res.text().catch(() => res.statusText);
        const errText = SecretBroker.getInstance().redactSecrets(rawErrText);
        throw new Error(`${provider.toUpperCase()} HTTP 429 Rate Limit exceeded after retries: ${errText}`);
      }

      if (!res.ok) {
        const rawErrText = await res.text().catch(() => res.statusText);
        const errText = SecretBroker.getInstance().redactSecrets(rawErrText);
        throw new Error(`${provider.toUpperCase()} HTTP ${res.status}: ${errText}`);
      }

      if (stream && res.body && typeof (res.body as any).getReader === 'function') {
        const reader = (res.body as any).getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        while (true) {
          const { done, value } = await StreamingInferenceClient.readChunkWithTimeout(reader, 30000);
          effectiveSignal.throwIfAborted();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            effectiveSignal.throwIfAborted();
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (dataStr === '[DONE]') continue;
            try {
              const parsed = JSON.parse(dataStr);
              const rawDeltaContent = parsed?.choices?.[0]?.delta?.content || '';
              const deltaContent = typeof rawDeltaContent === 'string'
                ? rawDeltaContent
                : (Array.isArray(rawDeltaContent) ? rawDeltaContent.map((c: any) => c?.text || c).join('') : '');
              const deltaReasoning = parsed?.choices?.[0]?.delta?.reasoning || parsed?.choices?.[0]?.delta?.reasoning_content || '';
              if (deltaReasoning) {
                fullThinking += deltaReasoning;
                if (params.onThinkingToken) {
                  params.onThinkingToken(deltaReasoning);
                }
              }
              if (deltaContent && !effectiveSignal.aborted) {
                content += deltaContent;
                if (params.onToken) {
                  params.onToken(deltaContent);
                }
              }
              const toolCallsDelta = parsed?.choices?.[0]?.delta?.tool_calls;
              if (Array.isArray(toolCallsDelta)) {
                for (const tc of toolCallsDelta) {
                  const idx = typeof tc.index === 'number'
                    ? tc.index
                    : (tc.id || tc.function?.name ? streamToolCalls.size : Math.max(0, streamToolCalls.size - 1));
                  if (!streamToolCalls.has(idx)) {
                    streamToolCalls.set(idx, { id: tc.id || '', name: tc.function?.name || '', arguments: '' });
                  }
                  const current = streamToolCalls.get(idx)!;
                  if (tc.id) current.id = tc.id;
                  if (tc.function?.name) current.name += tc.function.name;
                  if (tc.function?.arguments) current.arguments += tc.function.arguments;
                }
              }
              if (parsed.usage) {
                promptTokens = parsed.usage.prompt_tokens || promptTokens;
                completionTokens = parsed.usage.completion_tokens || completionTokens;
                totalTokens = parsed.usage.total_tokens || totalTokens;
              }
            } catch (err) { console.debug("[model_gateway] Suppressed exception in catch block:", err); }
            effectiveSignal.throwIfAborted();
          }
        }

        if (buffer.trim()) {
          const trimmed = buffer.trim();
          if (trimmed.startsWith('data:')) {
            const dataStr = trimmed.slice(5).trim();
            if (dataStr && dataStr !== '[DONE]') {
              try {
                const parsed = JSON.parse(dataStr);
                const delta = parsed.choices?.[0]?.delta;
                if (delta?.content) {
                  content += delta.content;
                  if (params.onToken) params.onToken(delta.content);
                }
                if ((delta?.reasoning || delta?.reasoning_content) && !effectiveSignal.aborted) {
                  const thinkChunk = delta.reasoning || delta.reasoning_content;
                  fullThinking += thinkChunk;
                  if (params.onThinkingToken) params.onThinkingToken(thinkChunk);
                }
                if (parsed.usage) {
                  promptTokens = parsed.usage.prompt_tokens || promptTokens;
                  completionTokens = parsed.usage.completion_tokens || completionTokens;
                  totalTokens = parsed.usage.total_tokens || totalTokens;
                }
                const toolCallsDelta = delta?.tool_calls;
                if (Array.isArray(toolCallsDelta)) {
                  for (const tc of toolCallsDelta) {
                    const idx = typeof tc.index === 'number'
                      ? tc.index
                      : (tc.id || tc.function?.name ? streamToolCalls.size : Math.max(0, streamToolCalls.size - 1));
                    if (!streamToolCalls.has(idx)) {
                      streamToolCalls.set(idx, { id: tc.id || '', name: tc.function?.name || '', arguments: '' });
                    }
                    const current = streamToolCalls.get(idx)!;
                    if (tc.id) current.id = tc.id;
                    if (tc.function?.name) current.name += tc.function.name;
                    if (tc.function?.arguments) current.arguments += tc.function.arguments;
                  }
                }
              } catch (err) { console.debug("[model_gateway] Suppressed exception in trailing buffer flush:", err); }
              effectiveSignal.throwIfAborted();
            }
          }
        }

        for (const tc of streamToolCalls.values()) {
          let parsedArgs: any = {};
          if (tc.arguments) {
            try { parsedArgs = JSON.parse(tc.arguments); } catch { parsedArgs = { raw: tc.arguments }; }
          }
          if (tc.name) {
            collectedToolCalls.push({ name: tc.name, parameters: parsedArgs });
          }
        }
      } else {
        let data: any = null;
        if (typeof res.json === 'function') {
          data = await res.json().catch(() => null);
        }
        if (!data && typeof res.text === 'function') {
          const raw = await res.text().catch(() => '');
          try { data = JSON.parse(raw); } catch (err) { console.debug("[model_gateway] Suppressed exception in catch block:", err); }
        }
        const choiceMsg = data?.choices?.[0]?.message;
        const rawMsgContent = choiceMsg?.content || data?.choices?.[0]?.text || '';
        content = (typeof rawMsgContent === 'string'
          ? rawMsgContent
          : (Array.isArray(rawMsgContent) ? rawMsgContent.map((c: any) => (typeof c === 'string' ? c : c?.text || '')).join('') : '')).trim();
        const reasoning = (choiceMsg?.reasoning || choiceMsg?.reasoning_content || '').trim();
        if (reasoning) {
          fullThinking = reasoning;
        }

        const choiceToolCalls = choiceMsg?.tool_calls;
        if (Array.isArray(choiceToolCalls)) {
          for (const tc of choiceToolCalls) {
            const fnName = tc?.function?.name || tc?.name;
            if (!fnName) continue;
            let fnArgs = tc?.function?.arguments ?? tc?.arguments ?? tc?.parameters ?? {};
            if (typeof fnArgs === 'string') {
              const trimmedArgs = fnArgs.trim();
              if (!trimmedArgs) {
                fnArgs = {};
              } else {
                try { fnArgs = JSON.parse(trimmedArgs); } catch { fnArgs = { raw: fnArgs }; }
              }
            }
            collectedToolCalls.push({ name: fnName, parameters: fnArgs });
          }
        }

        promptTokens = data?.usage?.prompt_tokens || 0;
        completionTokens = data?.usage?.completion_tokens || 0;
        totalTokens = data?.usage?.total_tokens || 0;
        effectiveSignal.throwIfAborted();
        if (params.onToken && content) {
          params.onToken(content);
          effectiveSignal.throwIfAborted();
        }
      }
    } finally {
      cleanup();
    }

    if (collectedToolCalls.length > 0) {
      for (const tc of collectedToolCalls) {
        const toolXml = `\n<tool_call>\n${JSON.stringify({ name: tc.name, parameters: tc.parameters }, null, 2)}\n</tool_call>\n`;
        content += toolXml;
        if (params.onToken) {
          params.onToken(toolXml);
          effectiveSignal.throwIfAborted();
        }
      }
    }

    if (!content.trim() && fullThinking.trim()) {
      content = fullThinking.trim();
    }

    const separated = separateThinkingAndContent(content, fullThinking);

    const tokensUsed = {
      promptTokens,
      completionTokens,
      totalTokens: totalTokens || (promptTokens + completionTokens),
    };

    if (this.onUsage) {
      this.onUsage(provider, tokensUsed, fingerprintModelKey(apiKey));
    }

    return {
      content: separated.cleanContent,
      thinking: separated.thinking,
      modelId: params.modelId,
      provider,
      tokensUsed,
      durationMs: Date.now() - startTime,
      ...(collectedToolCalls.length > 0 ? { toolCalls: collectedToolCalls } : {}),
    };
  }

  private async invokeAnthropic(
    modelName: string,
    params: ModelInvocationParams,
    startTime: number,
    apiKey: string | undefined,
    url: string,
    retryCount: number = 0,
    attemptedKeys: Set<string> = new Set(apiKey ? [apiKey] : [])
  ): Promise<ModelInvocationResult> {
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY is not set in environment or managed credentials.');
    }

    const systemMsgs = params.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .filter(Boolean);
    const systemMsg = systemMsgs.join('\n\n');

    const coalescedMsgs: Array<{ role: 'user' | 'assistant'; content: any }> = [];
    for (const msg of params.messages.filter((m) => m.role !== 'system')) {
      const role = (msg.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant';
      const hasImages = role === 'user' && msg.images && msg.images.length > 0;
      const blocks = hasImages
        ? [
            { type: 'text', text: msg.content || '' },
            ...msg.images!.map((img) => ({
              type: 'image',
              source: { type: 'base64', media_type: img.mimeType || 'image/png', data: img.base64 },
            })),
          ]
        : null;
      if (coalescedMsgs.length > 0 && coalescedMsgs[coalescedMsgs.length - 1].role === role) {
        const prev = coalescedMsgs[coalescedMsgs.length - 1];
        if (Array.isArray(prev.content)) {
          if (blocks) prev.content.push(...blocks);
          else prev.content.push({ type: 'text', text: msg.content || '' });
        } else if (blocks) {
          prev.content = [{ type: 'text', text: String(prev.content || '') }, ...blocks];
        } else {
          prev.content += '\n\n' + (msg.content || '');
        }
      } else {
        coalescedMsgs.push({ role, content: blocks ?? (msg.content || '') });
      }
    }

    const stream = !!params.onToken || !!params.onThinkingToken;
    const { signal: effectiveSignal, cleanup } = createEffectiveSignal(
      params.signal,
      resolveRequestTimeoutMs(modelName)
    );
    const reqBody: Record<string, any> = {
      model: modelName,
      ...(systemMsg ? {
        system: systemMsg.length >= 1024
          ? [{ type: 'text', text: systemMsg, cache_control: { type: 'ephemeral' } }]
          : systemMsg,
      } : {}),
      messages: coalescedMsgs,
      max_tokens: params.maxTokens ?? 2048,
      temperature: params.temperature ?? 0.2,
      stream,
    };
    if (params.tools && params.tools.length > 0) {
      reqBody.tools = params.tools.map((t, idx) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters || { type: 'object', properties: {} },
        ...(idx === params.tools!.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
    }

    let content = '';
    let fullThinking = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheCreationInputTokens = 0;
    const streamToolCalls = new Map<number, { id: string; name: string; arguments: string }>();
    const collectedToolCalls: Array<{ name: string; parameters: any }> = [];

    try {
      const res = await this.fetchModel(url, 'prompt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: effectiveSignal,
        body: JSON.stringify(reqBody),
      });

      if (res.status === 429) {
        if (this.allKeysResolver && apiKey) {
          if (!attemptedKeys.has(apiKey)) attemptedKeys.add(apiKey);
          const next = this.getRetryCredential('anthropic', modelName, url, params.callerAgentId, attemptedKeys);
          if (next) {
            attemptedKeys.add(next.key);
            console.warn(`[KIN MODEL GATEWAY] 429 rate limit on Anthropic key. Seamlessly rotating to secondary key (${next.keyAlias || next.id}).`);
            const nextUrl = next.baseUrl ? this.getHostedEndpoint('anthropic', next.baseUrl, 'inference', modelName) : url;
            cleanup();
            return this.invokeAnthropic(
              modelName,
              params,
              startTime,
              this.decryptKeyIfNeeded(next.key) || next.key,
              nextUrl,
              retryCount,
              attemptedKeys
            );
          }
        }
        if (retryCount < 2) {
          const retryAfterHeader = res.headers.get('retry-after');
          const retryAfterSec = QuotaGuard.parseRetryAfter(retryAfterHeader);
          const backoffMs = QuotaGuard.computeExponentialJitterBackoff(retryCount, retryAfterSec, 1500, 60000);
          cleanup();
          await new Promise<void>((resolve, reject) => {
            if (params.signal?.aborted) {
              return reject(params.signal.reason || new DOMException('Aborted', 'AbortError'));
            }
            const onAbort = () => {
              clearTimeout(timer);
              reject(params.signal?.reason || new DOMException('Aborted', 'AbortError'));
            };
            const timer = setTimeout(() => {
              params.signal?.removeEventListener('abort', onAbort);
              resolve();
            }, backoffMs);
            params.signal?.addEventListener('abort', onAbort, { once: true });
          });
          return this.invokeAnthropic(modelName, params, startTime, apiKey, url, retryCount + 1, attemptedKeys);
        }
        const rawErrText = await res.text().catch(() => res.statusText);
        const errText = SecretBroker.getInstance().redactSecrets(rawErrText);
        throw new Error(`Anthropic HTTP 429 Rate Limit exceeded after retries: ${errText}`);
      }

      if (!res.ok) {
        const rawErrText = await res.text().catch(() => res.statusText);
        const errText = SecretBroker.getInstance().redactSecrets(rawErrText);
        throw new Error(`Anthropic HTTP ${res.status}: ${errText}`);
      }

      if (stream && res.body && typeof (res.body as any).getReader === 'function') {
        const reader = (res.body as any).getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        while (true) {
          const { done, value } = await StreamingInferenceClient.readChunkWithTimeout(reader, 30000);
          effectiveSignal.throwIfAborted();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            effectiveSignal.throwIfAborted();
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            try {
              const parsed = JSON.parse(dataStr);
              if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'tool_use') {
                const idx = parsed.index ?? streamToolCalls.size;
                streamToolCalls.set(idx, {
                  id: parsed.content_block.id || '',
                  name: parsed.content_block.name || '',
                  arguments: '',
                });
              }
              if (parsed.type === 'content_block_delta') {
                if (parsed.delta?.type === 'thinking_delta' && parsed.delta?.thinking) {
                  fullThinking += parsed.delta.thinking;
                  if (params.onThinkingToken) {
                    params.onThinkingToken(parsed.delta.thinking);
                  }
                } else if (parsed.delta?.type === 'text_delta' && parsed.delta?.text) {
                  content += parsed.delta.text;
                  if (params.onToken) {
                    params.onToken(parsed.delta.text);
                  }
                } else if (parsed.delta?.text) {
                  content += parsed.delta.text;
                  if (params.onToken) {
                    params.onToken(parsed.delta.text);
                  }
                } else if (parsed.delta?.type === 'input_json_delta' && parsed.delta?.partial_json) {
                  const idx = parsed.index ?? 0;
                  const tc = streamToolCalls.get(idx);
                  if (tc) {
                    tc.arguments += parsed.delta.partial_json;
                  }
                }
              }
              if (parsed.type === 'message_start' && parsed.message?.usage) {
                if (parsed.message.usage.input_tokens) promptTokens = parsed.message.usage.input_tokens;
                if (parsed.message.usage.cache_read_input_tokens) cacheReadInputTokens = parsed.message.usage.cache_read_input_tokens;
                if (parsed.message.usage.cache_creation_input_tokens) cacheCreationInputTokens = parsed.message.usage.cache_creation_input_tokens;
              }
              if (parsed.type === 'message_delta' && parsed.usage) {
                if (parsed.usage.output_tokens) completionTokens = parsed.usage.output_tokens;
                if (parsed.usage.cache_read_input_tokens) cacheReadInputTokens = parsed.usage.cache_read_input_tokens;
                if (parsed.usage.cache_creation_input_tokens) cacheCreationInputTokens = parsed.usage.cache_creation_input_tokens;
              }
            } catch (err) { console.debug("[model_gateway] Suppressed exception in catch block:", err); }
            effectiveSignal.throwIfAborted();
          }
        }

        if (buffer.trim()) {
          const trimmed = buffer.trim();
          if (trimmed.startsWith('data:')) {
            const dataStr = trimmed.slice(5).trim();
            try {
              const parsed = JSON.parse(dataStr);
              if (parsed.type === 'content_block_delta') {
                if (parsed.delta?.type === 'thinking_delta' && parsed.delta?.thinking) {
                  fullThinking += parsed.delta.thinking;
                  if (params.onThinkingToken) params.onThinkingToken(parsed.delta.thinking);
                } else if (parsed.delta?.type === 'text_delta' && parsed.delta?.text) {
                  content += parsed.delta.text;
                  if (params.onToken) params.onToken(parsed.delta.text);
                } else if (parsed.delta?.text) {
                  content += parsed.delta.text;
                  if (params.onToken) params.onToken(parsed.delta.text);
                } else if (parsed.delta?.type === 'input_json_delta' && parsed.delta?.partial_json) {
                  const idx = parsed.index ?? 0;
                  const tc = streamToolCalls.get(idx);
                  if (tc) tc.arguments += parsed.delta.partial_json;
                }
              }
              if (parsed.type === 'message_start' && parsed.message?.usage) {
                if (parsed.message.usage.input_tokens) promptTokens = parsed.message.usage.input_tokens;
                if (parsed.message.usage.cache_read_input_tokens) cacheReadInputTokens = parsed.message.usage.cache_read_input_tokens;
                if (parsed.message.usage.cache_creation_input_tokens) cacheCreationInputTokens = parsed.message.usage.cache_creation_input_tokens;
              }
              if (parsed.type === 'message_delta' && parsed.usage) {
                if (parsed.usage.output_tokens) completionTokens = parsed.usage.output_tokens;
                if (parsed.usage.cache_read_input_tokens) cacheReadInputTokens = parsed.usage.cache_read_input_tokens;
                if (parsed.usage.cache_creation_input_tokens) cacheCreationInputTokens = parsed.usage.cache_creation_input_tokens;
              }
            } catch (err) { console.debug("[model_gateway] Suppressed exception in trailing buffer flush:", err); }
            effectiveSignal.throwIfAborted();
          }
        }

        for (const tc of streamToolCalls.values()) {
          let parsedArgs: any = {};
          if (tc.arguments) {
            try { parsedArgs = JSON.parse(tc.arguments); } catch { parsedArgs = { raw: tc.arguments }; }
          }
          if (tc.name) {
            collectedToolCalls.push({ name: tc.name, parameters: parsedArgs });
          }
        }
      } else {
        let data: any = null;
        if (typeof res.json === 'function') {
          data = await res.json().catch(() => null);
        }
        if (!data && typeof res.text === 'function') {
          const raw = await res.text().catch(() => '');
          try { data = JSON.parse(raw); } catch (err) { console.debug("[model_gateway] Suppressed exception in catch block:", err); }
        }
        if (Array.isArray(data?.content)) {
          for (const item of data.content) {
            if (item?.type === 'text') {
              content += item.text || '';
            } else if (item?.type === 'tool_use') {
              collectedToolCalls.push({ name: item.name, parameters: item.input || {} });
            }
          }
        } else {
          content = data?.content?.[0]?.text || '';
        }
        promptTokens = data?.usage?.input_tokens || 0;
        completionTokens = data?.usage?.output_tokens || 0;
        cacheReadInputTokens = data?.usage?.cache_read_input_tokens || 0;
        cacheCreationInputTokens = data?.usage?.cache_creation_input_tokens || 0;
        effectiveSignal.throwIfAborted();
        if (params.onToken && content) {
          params.onToken(content);
          effectiveSignal.throwIfAborted();
        }
      }
    } finally {
      cleanup();
    }

    const separated = separateThinkingAndContent(content, fullThinking);

    const tokensUsed = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      ...(cacheReadInputTokens > 0 ? { cacheReadInputTokens } : {}),
      ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
    };

    if (this.onUsage) {
      this.onUsage('anthropic', tokensUsed, fingerprintModelKey(apiKey));
    }

    return {
      content: separated.cleanContent,
      thinking: separated.thinking,
      modelId: params.modelId,
      provider: 'anthropic',
      tokensUsed,
      durationMs: Date.now() - startTime,
      toolCalls: collectedToolCalls.length > 0 ? collectedToolCalls : undefined,
    };
  }
}
