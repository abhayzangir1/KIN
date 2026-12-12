import React, { useState } from 'react';
import {
  Key,
  Plus,
  Lock,
  X,
  AlertCircle,
  Eye,
  EyeOff,
  Trash2,
  Edit2,
  Shield,
} from 'lucide-react';
import { useKinStore, ManagedCredentialItem } from '../../store/kinStore.js';
import { useShallow } from 'zustand/react/shallow';
import { ProviderIcon } from '../ProviderIcon.js';
import { requestConfirmation } from '../ConfirmDialog.js';

export const CredentialVaultTab: React.FC = () => {
  const {
    credentials,
    credentialsLoading,
    addCredential,
    updateCredential,
    deleteCredential,
    verifyProviderKey,
    agents,
    addToast,
  } = useKinStore(useShallow(state => ({
    credentials: state.credentials,
    credentialsLoading: state.credentialsLoading,
    addCredential: state.addCredential,
    updateCredential: state.updateCredential,
    deleteCredential: state.deleteCredential,
    verifyProviderKey: state.verifyProviderKey,
    agents: state.agents,
    addToast: state.addToast,
  })));

  const [showCredForm, setShowCredForm] = useState(false);
  const [editingCredId, setEditingCredId] = useState<string | null>(null);
  const [credProvider, setCredProvider] = useState('openai');
  const [credKeyName, setCredKeyName] = useState('');
  const [credApiKey, setCredApiKey] = useState('');
  const [credBaseUrl, setCredBaseUrl] = useState('');
  const [credQuota, setCredQuota] = useState(5000000);
  const [showCredKey, setShowCredKey] = useState(false);
  const [credError, setCredError] = useState<string | null>(null);
  const [credSaving, setCredSaving] = useState(false);

  const [grantAllAgents, setGrantAllAgents] = useState(false);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [connectorGrants, setConnectorGrants] = useState('');

  const handleOpenAdd = () => {
    setEditingCredId(null);
    setCredProvider('openai');
    setCredKeyName('');
    setCredApiKey('');
    setCredBaseUrl('');
    setCredQuota(5000000);
    setGrantAllAgents(false);
    setSelectedAgentIds([]);
    setConnectorGrants('');
    setShowCredKey(false);
    setCredError(null);
    setShowCredForm(true);
  };

  const handleOpenEdit = (cred: ManagedCredentialItem) => {
    setEditingCredId(cred.id);
    setCredProvider(cred.provider);
    setCredKeyName(cred.keyName || cred.keyAlias || '');
    setCredApiKey('');
    setCredBaseUrl(cred.baseUrl || (cred as any).endpointUrl || '');
    setCredQuota(cred.monthlyQuotaTokens || cred.maxSpendTokens || 5000000);
    const grants = cred.scopedAgentIds ?? cred.scopedGrants ?? [];
    const isConnector = (grant: string) => grant === 'mcp' || grant.startsWith('mcp:');
    setGrantAllAgents(grants.includes('*'));
    setSelectedAgentIds(grants.filter(grant => grant !== '*' && !isConnector(grant)));
    setConnectorGrants(grants.filter(isConnector).join(', '));
    setShowCredKey(false);
    setCredError(null);
    setShowCredForm(true);
  };

  const toggleAgentGrant = (agentId: string) => {
    setSelectedAgentIds(previous => previous.includes(agentId)
      ? previous.filter(id => id !== agentId)
      : [...previous, agentId]);
  };

  const isZeroAuthAllowed = ['lmstudio', 'vllm', 'custom', 'openai_compatible', 'ollama'].includes(
    credProvider.toLowerCase()
  );

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!credKeyName.trim()) {
      setCredError('Key alias or label is required');
      return;
    }

    if (!editingCredId && !credApiKey.trim() && !isZeroAuthAllowed) {
      setCredError('API Key is required');
      return;
    }

    const connectors = connectorGrants.split(/[\s,]+/).filter(Boolean);
    if (!grantAllAgents && connectors.some(grant => !/^mcp(?::[a-zA-Z0-9_.-]+)?$/.test(grant))) {
      setCredError('Enter mcp for stdio connectors or mcp:<connector-name> for HTTP connectors.');
      return;
    }
    const finalScopedAgents = grantAllAgents ? ['*'] : [...new Set([...selectedAgentIds, ...connectors])];

    setCredSaving(true);
    setCredError(null);

    try {
      if (credApiKey.trim() && credProvider !== 'mcp') {
        const verifyRes = await verifyProviderKey(
          credProvider,
          credApiKey.trim(),
          credBaseUrl.trim() || undefined
        );
        if (!verifyRes.working) {
          setCredError(
            `Key verification failed: ${verifyRes.message || 'Invalid API key or unreachable provider'}`
          );
          setCredSaving(false);
          return;
        }
      }

      const effectiveKey = credApiKey.trim() || (isZeroAuthAllowed ? 'local-no-key' : '');

      if (editingCredId) {
        const res = await updateCredential(editingCredId, {
          provider: credProvider,
          keyName: credKeyName.trim(),
          apiKey: credApiKey.trim() || undefined,
          baseUrl: credBaseUrl.trim() || undefined,
          monthlyQuotaTokens: credQuota,
          scopedAgentIds: finalScopedAgents,
        });
        if (!res.success) {
          setCredError(res.error || 'Failed to update credential');
          return;
        }
        addToast('Provider credential updated successfully', 'success');
      } else {
        const res = await addCredential({
          provider: credProvider,
          keyName: credKeyName.trim(),
          apiKey: effectiveKey,
          baseUrl: credBaseUrl.trim() || undefined,
          monthlyQuotaTokens: credQuota,
          scopedAgentIds: finalScopedAgents,
        });
        if (!res.success) {
          setCredError(res.error || 'Failed to save credential');
          return;
        }
        addToast('Provider credential added to Vault', 'success');
      }

      setShowCredForm(false);
      setEditingCredId(null);
    } catch (err: any) {
      setCredError(err?.message || 'Error communicating with credential vault');
    } finally {
      setCredSaving(false);
    }
  };

  const handleDelete = async (id: string, name: string) => {
    const ok = await requestConfirmation({
      title: 'Delete Credential',
      message: `Are you sure you want to delete the credential "${name}"? Agents relying on this provider may fail unless failover is configured.`,
      confirmLabel: 'Delete Key',
      variant: 'danger',
    });
    if (!ok) return;

    const okDeleted = await deleteCredential(id);
    if (okDeleted) {
      addToast('Credential deleted from Vault', 'info');
    } else {
      addToast('Failed to delete credential', 'error');
    }
  };

  return (
    <div className="space-y-5 font-sans text-xs">
      {/* Header & Add Button */}
      <div className="flex items-start justify-between">
        <div>
          <h3 className="text-sm font-semibold text-kin-text flex items-center space-x-2">
            <Key className="w-4 h-4 text-amber-500" />
            <span>BYOK Universal Credential Vault</span>
          </h3>
          <p className="text-xs text-kin-muted mt-0.5">
            Store encrypted credentials and choose which agents or connectors may use them.
          </p>
        </div>
        {!showCredForm && (
          <button
            type="button"
            onClick={handleOpenAdd}
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-xs transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Provider Key</span>
          </button>
        )}
      </div>

      {/* Add / Edit Credential Form */}
      {showCredForm && (
        <form
          onSubmit={handleSave}
          className="p-4 rounded-xl bg-kin-card border border-emerald-500/50 space-y-4 shadow-lg animate-fadeIn"
        >
          <div className="flex items-center justify-between border-b border-kin-border pb-2.5">
            <div className="flex items-center space-x-2 text-xs font-bold text-kin-text">
              <Lock className="w-3.5 h-3.5 text-emerald-500" />
              <span>{editingCredId ? 'Edit Provider Credential' : 'Add New Provider Credential'}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setShowCredForm(false);
                setEditingCredId(null);
              }}
              className="text-kin-muted hover:text-kin-text transition p-1 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {credError && (
            <div className="flex items-center space-x-2 px-3 py-2 rounded bg-red-500/10 border border-red-500/40 text-red-600 dark:text-red-300 text-xs">
              <AlertCircle className="w-4 h-4 shrink-0 text-red-500" />
              <span>{credError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {/* Provider Selector */}
            <div>
              <label htmlFor="credential-provider" className="block text-[11px] font-medium text-kin-text mb-1">Provider</label>
              <select
                id="credential-provider"
                value={credProvider}
                onChange={(e) => setCredProvider(e.target.value)}
                disabled={Boolean(editingCredId)}
                className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text focus:outline-none focus:border-emerald-500 cursor-pointer disabled:opacity-60"
              >
                <option value="openai">OpenAI (GPT-4.5, GPT-4o, o3-mini)</option>
                <option value="anthropic">Anthropic (Claude 3.7 Sonnet, Claude 3.5)</option>
                <option value="openrouter">OpenRouter (Unified Catalog)</option>
                <option value="gemini">Google Gemini (Gemini 2.0 Flash, 1.5 Pro)</option>
                <option value="groq">Groq (Llama 3.3 70B, Ultra-fast LPU)</option>
                <option value="deepseek">DeepSeek (DeepSeek V3, DeepSeek R1)</option>
                <option value="xai">xAI (Grok)</option>
                <option value="nvidia">NVIDIA NIM (Nemotron, Llama 3.3, DeepSeek R1)</option>
                <option value="together">Together AI</option>
                <option value="deepinfra">DeepInfra</option>
                <option value="fireworks">Fireworks AI</option>
                <option value="perplexity">Perplexity AI</option>
                <option value="cerebras">Cerebras</option>
                <option value="azure">Azure OpenAI</option>
                <option value="lmstudio">LM Studio (Local)</option>
                <option value="vllm">vLLM (Local / Remote)</option>
                <option value="ollama">Ollama (Local)</option>
                <option value="openai_compatible">OpenAI Compatible (Local/Remote)</option>
                <option value="custom">Custom Provider</option>
                <option value="mcp">MCP Connector</option>
              </select>
            </div>

            {/* Key Alias */}
            <div>
              <label htmlFor="credential-alias" className="block text-[11px] font-medium text-kin-text mb-1">Key Label / Alias</label>
              <input
                id="credential-alias"
                type="text"
                value={credKeyName}
                onChange={(e) => setCredKeyName(e.target.value)}
                placeholder="e.g. Primary OpenAI Key"
                className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text focus:outline-none focus:border-emerald-500"
                required
              />
            </div>

            {/* Base URL */}
            {credProvider !== 'mcp' && <div>
              <label className="block text-[11px] font-medium text-kin-text mb-1">Base URL (Optional)</label>
              <input
                type="text"
                value={credBaseUrl}
                onChange={(e) => setCredBaseUrl(e.target.value)}
                placeholder="e.g. http://localhost:1234/v1"
                className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>}
          </div>

          {/* API Key */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="credential-secret" className="text-[11px] font-medium text-kin-text">
                API Key{' '}
                {editingCredId ? (
                  <span className="text-[10px] text-kin-muted">(Leave blank to keep existing key)</span>
                ) : isZeroAuthAllowed ? (
                  <span className="text-[10px] text-kin-muted">(Optional for local provider)</span>
                ) : null}
              </label>
              <button
                type="button"
                onClick={() => setShowCredKey(!showCredKey)}
                className="text-[11px] text-kin-muted hover:text-kin-text flex items-center space-x-1 cursor-pointer"
              >
                {showCredKey ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                <span>{showCredKey ? 'Hide' : 'Show'}</span>
              </button>
            </div>
            <input
              id="credential-secret"
              type={showCredKey ? 'text' : 'password'}
              value={credApiKey}
              onChange={(e) => setCredApiKey(e.target.value)}
              placeholder={editingCredId ? '••••••••••••••••••••' : isZeroAuthAllowed ? 'Optional for local endpoint' : 'sk-...'}
              className="w-full bg-kin-surface border border-kin-border rounded px-2.5 py-1.5 text-xs text-kin-text font-mono focus:outline-none focus:border-emerald-500"
              required={!editingCredId && !isZeroAuthAllowed}
            />
          </div>

          {/* Monthly Token Quota */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[11px] font-medium text-kin-text">Monthly Token Spend Quota</label>
              <span className="text-[11px] font-mono text-emerald-600 dark:text-emerald-400 font-medium">
                {credQuota >= 1000000000 ? 'Unlimited' : `${(credQuota / 1000000).toFixed(1)}M Tokens`}
              </span>
            </div>
            <div className="flex items-center space-x-2">
              <input
                type="number"
                value={credQuota}
                onChange={(e) => setCredQuota(Math.max(10000, Number(e.target.value)))}
                step={500000}
                min={0}
                className="flex-1 bg-kin-surface border border-kin-border rounded px-2.5 py-1 text-xs text-kin-text font-mono focus:outline-none focus:border-emerald-500"
              />
              <div className="flex items-center space-x-1">
                {[1000000, 5000000, 10000000, 50000000].map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => setCredQuota(q)}
                    className={`px-2 py-0.5 rounded text-[10px] font-mono transition cursor-pointer border ${
                      credQuota === q
                        ? 'bg-emerald-600 text-white font-bold border-emerald-600'
                        : 'bg-kin-surface text-kin-muted border-kin-border hover:text-kin-text'
                    }`}
                  >
                    {q / 1000000}M
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* SCOPED AGENT GRANTS SELECTOR (Feature 32 Security Requirement) */}
          <div className="p-3 bg-kin-surface border border-kin-border rounded-lg space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-1.5 text-xs font-bold text-kin-text">
                <Shield className="w-3.5 h-3.5 text-blue-500" />
                <span>Credential access</span>
              </div>
              <span className="text-[10px] font-mono text-kin-muted">
                Default: No grants
              </span>
            </div>

            <div className="space-y-2">
              <label className="flex items-center space-x-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={grantAllAgents}
                  onChange={(e) => setGrantAllAgents(e.target.checked)}
                  className="rounded text-blue-600 focus:ring-0 cursor-pointer"
                />
                <span className="font-semibold text-kin-text">
                  Grant to all agents and connectors (*)
                </span>
              </label>

              {!grantAllAgents && (
                <>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pl-6 pt-1">
                  {agents.map((agent) => {
                    const isChecked = selectedAgentIds.includes(agent.id);
                    return (
                      <label
                        key={agent.id}
                        className="flex items-center space-x-2 text-[11px] cursor-pointer text-kin-muted hover:text-kin-text"
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleAgentGrant(agent.id)}
                          className="rounded text-blue-600 focus:ring-0 cursor-pointer"
                        />
                        <span className="truncate">{agent.displayName || `@${agent.name}`}</span>
                      </label>
                    );
                  })}
                </div>
                <label className="block space-y-1 text-[11px] text-kin-muted">
                  <span>Connector grants</span>
                  <input
                    value={connectorGrants}
                    onChange={(e) => setConnectorGrants(e.target.value)}
                    placeholder="mcp:connector-name"
                    className="block w-full bg-kin-card border border-kin-border rounded px-2.5 py-1.5 font-mono text-kin-text"
                  />
                  <span>Separate entries with commas. Use mcp for stdio connectors.</span>
                </label>
                </>
              )}
            </div>
          </div>

          {/* Form Actions */}
          <div className="flex items-center justify-end space-x-2 pt-2 border-t border-kin-border">
            <button
              type="button"
              onClick={() => {
                setShowCredForm(false);
                setEditingCredId(null);
              }}
              className="px-3 py-1.5 rounded-lg bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text text-xs transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={credSaving}
              className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold transition cursor-pointer shadow-xs"
            >
              {credSaving ? 'Encrypting & Saving...' : editingCredId ? 'Update Key' : 'Save Key to Vault'}
            </button>
          </div>
        </form>
      )}

      {/* Vault Credentials List */}
      <div className="space-y-2">
        {credentialsLoading ? (
          <div className="p-8 text-center text-kin-muted font-mono text-xs">
            Loading encrypted vault credentials...
          </div>
        ) : credentials.length === 0 ? (
          <div className="p-8 text-center bg-kin-card border border-kin-border rounded-xl space-y-2">
            <Key className="w-8 h-8 mx-auto text-kin-subtle" />
            <p className="font-semibold text-kin-text">Vault is empty</p>
            <p className="text-[11px] text-kin-muted">
              Add your provider API keys (OpenAI, Anthropic, OpenRouter, Gemini, Groq, DeepSeek, etc.) to enable frontier LLM capabilities.
            </p>
          </div>
        ) : (
          credentials.map((cred) => {
            const grants = cred.scopedAgentIds ?? cred.scopedGrants ?? [];
            const grantDisplay = grants.includes('*') ? 'All agents and connectors (*)' : grants.join(', ') || 'None';

            return (
              <div
                key={cred.id}
                className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-xl bg-kin-card border border-kin-border hover:border-kin-accent/40 transition shadow-xs"
              >
                <div className="flex items-center space-x-3 min-w-0 flex-1">
                  <div className="p-2 rounded-lg bg-kin-surface border border-kin-border shrink-0">
                    <ProviderIcon provider={cred.provider} className="w-4 h-4 text-emerald-500" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center space-x-2">
                      <span className="font-bold text-kin-text truncate">
                        {cred.keyName || cred.keyAlias || cred.provider}
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-blue-500/15 text-blue-600 dark:text-blue-300 uppercase font-bold border border-blue-500/30">
                        {cred.provider}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[11px] text-kin-muted font-mono">
                      <span>Grants: <strong className="text-kin-text">{grantDisplay}</strong></span>
                      <span>•</span>
                      <span>
                        This month: {(cred.usedTokens ?? 0).toLocaleString()}
                        {cred.monthlyQuotaTokens ? ` / ${cred.monthlyQuotaTokens.toLocaleString()}` : ''} tokens
                      </span>
                      {cred.status === 'quota_exhausted' && <span className="text-amber-600 dark:text-amber-400">Quota exhausted</span>}
                      {cred.baseUrl && (
                        <>
                          <span>•</span>
                          <span className="truncate max-w-xs">{cred.baseUrl}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center space-x-1.5 shrink-0">
                  {cred.provider !== 'mcp-oauth' && (
                    <button
                      type="button"
                      onClick={() => handleOpenEdit(cred)}
                      className="p-1.5 rounded bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-muted hover:text-kin-text transition cursor-pointer"
                      title="Edit credential"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDelete(cred.id, cred.keyName || cred.provider)}
                    className="p-1.5 rounded bg-red-500/10 hover:bg-red-500/20 text-red-600 dark:text-red-400 transition cursor-pointer"
                    title="Delete credential"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
