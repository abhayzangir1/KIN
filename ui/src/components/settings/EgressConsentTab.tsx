import React, { useState, useEffect } from 'react';
import {
  ShieldCheck,
  Globe,
  Lock,
  Server,
  FileText,
  MessageSquare,
  Search,
} from 'lucide-react';
import { useKinStore } from '../../store/kinStore.js';
import { requestConfirmation } from '../ConfirmDialog.js';

interface EgressConsentState {
  masterEgressEnabled: boolean;
  allowPrompts: boolean;
  allowSharedMemory: boolean;
  allowPrivateNotes: boolean;
  allowDirectMessages: boolean;
  allowWebSearchContext: boolean;
}

const DEFAULT_EGRESS_STATE: EgressConsentState = {
  masterEgressEnabled: false,
  allowPrompts: false,
  allowSharedMemory: false,
  allowPrivateNotes: false,
  allowDirectMessages: false,
  allowWebSearchContext: false,
};

function savedEndpointOrigin(baseUrl?: string): string | undefined {
  if (!baseUrl) return;
  try {
    const { protocol, origin } = new URL(baseUrl);
    return protocol === 'https:' || protocol === 'http:' ? origin : undefined;
  } catch {
    return undefined;
  }
}

export const EgressConsentTab: React.FC = () => {
  const credentials = useKinStore(state => state.credentials);
  const addToast = useKinStore(state => state.addToast);
  const [savedConsent, setSavedConsent] = useState<EgressConsentState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const consent = savedConsent ?? DEFAULT_EGRESS_STATE;
  const controlsDisabled = !savedConsent || saving;

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/settings/egress', { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error('Could not load cloud egress policy');
        const data = await res.json();
        if (!data.success || !data.consent) throw new Error('Missing cloud egress policy');
        if (controller.signal.aborted) return;
        setSavedConsent({ ...DEFAULT_EGRESS_STATE, ...data.consent });
      })
      .catch(() => { if (!controller.signal.aborted) setLoadFailed(true); });
    return () => controller.abort();
  }, [loadAttempt]);

  const saveConsent = async (updated: Partial<EgressConsentState>) => {
    if (controlsDisabled) return;
    setSaving(true);
    try {
      const res = await fetch('/api/settings/egress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updated),
      });
      const data = await res.json();
      if (data.consent) {
        setSavedConsent({ ...DEFAULT_EGRESS_STATE, ...data.consent });
      }
      if (!res.ok || !data.success || !data.consent) {
        setSaveError(data.error || 'Failed to save cloud egress policy');
        return;
      }
      setSaveError(null);
      addToast('Cloud egress policy saved', 'success');
    } catch (err) {
      console.error('[KIN UI] Failed to save egress consent:', err);
      setSaveError('Failed to save cloud egress policy');
    } finally {
      setSaving(false);
    }
  };

  const handleRevokeAll = async () => {
    const ok = await requestConfirmation({
      title: 'Revoke All Cloud Egress',
      message:
        'Turn off cloud egress and clear all data-sharing permissions for this KIN profile.',
      confirmLabel: 'Revoke All Egress',
      variant: 'danger',
    });
    if (!ok) return;

    await saveConsent(DEFAULT_EGRESS_STATE);
  };

  const savedCredentials = credentials.filter(credential => credential.status !== 'revoked');

  return (
    <div className="space-y-6 font-sans text-xs">
      {/* Header */}
      <div>
        <h3 className="text-sm font-semibold text-kin-text flex items-center space-x-2">
          <Globe className="w-4 h-4 text-blue-500" />
          <span>Cloud Egress Consent & Data Classification Policy</span>
        </h3>
        <p className="text-xs text-kin-muted mt-0.5">
          Cloud egress is disabled by default. Changes on this page apply to this KIN profile.
        </p>
        {!savedConsent && (loadFailed ? (
          <p role="alert" className="text-kin-muted">
            Cloud egress policy could not be loaded.{' '}
            <button type="button" className="underline" onClick={() => {
              setLoadFailed(false);
              setLoadAttempt(attempt => attempt + 1);
            }}>Retry</button>
          </p>
        ) : <p role="status" className="text-kin-muted">Loading cloud egress policy…</p>)}
        {saveError && <p role="alert" className="text-red-600 dark:text-red-400">{saveError}</p>}
      </div>

      {/* Master Egress Kill-Switch Banner */}
      <div
        className={`p-4 rounded-xl border transition-all ${
          consent.masterEgressEnabled
            ? 'bg-blue-500/10 border-blue-500/40'
            : 'bg-emerald-500/10 border-emerald-500/40'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center space-x-3">
            <div
              className={`p-2.5 rounded-lg shrink-0 ${
                consent.masterEgressEnabled
                  ? 'bg-blue-600 text-white'
                  : 'bg-emerald-600 text-white'
              }`}
            >
              {consent.masterEgressEnabled ? (
                <Globe className="w-5 h-5 animate-pulse" />
              ) : (
                <ShieldCheck className="w-5 h-5" />
              )}
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <span className="font-bold text-sm text-kin-text">
                  Master Cloud Egress Status:
                </span>
                <span
                  className={`px-2 py-0.5 rounded text-xs font-mono font-bold uppercase ${
                    consent.masterEgressEnabled
                      ? 'bg-blue-500/20 text-blue-700 dark:text-blue-300'
                      : 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  {!savedConsent ? 'Status unavailable' : consent.masterEgressEnabled ? 'Cloud Enabled' : 'Cloud Egress Disabled'}
                </span>
              </div>
              <p className="text-xs text-kin-muted mt-0.5">
                {consent.masterEgressEnabled
                  ? 'Project content may be transmitted to authorized frontier LLM endpoints according to the classification rules below.'
                  : 'External model requests require cloud egress consent.'}
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => saveConsent({ masterEgressEnabled: !consent.masterEgressEnabled })}
              className={`px-4 py-2 rounded-lg font-bold text-xs shadow-xs transition cursor-pointer ${
                consent.masterEgressEnabled
                  ? 'bg-red-600 hover:bg-red-500 text-white'
                  : 'bg-blue-600 hover:bg-blue-500 text-white'
              }`}
            >
              {consent.masterEgressEnabled ? 'Disable Cloud Egress' : 'Authorize Cloud Egress'}
            </button>
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={handleRevokeAll}
              className="px-3 py-2 rounded-lg bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text font-medium transition cursor-pointer"
              title="Immediately revoke all consents"
            >
              Revoke All
            </button>
          </div>
        </div>
      </div>

      {/* Destination Disclosure (PRD § 8) */}
      <div className="p-4 bg-kin-card border border-kin-border rounded-xl space-y-3 shadow-xs">
        <div className="flex items-center space-x-2 text-xs font-bold text-kin-text">
          <Server className="w-4 h-4 text-purple-500" />
          <span>Saved credential destinations</span>
        </div>
        <p className="text-kin-muted text-xs">
          This list shows origins saved with credentials. Provider defaults, connectors, web search, and update checks have their own destinations.
        </p>

        {savedCredentials.length === 0 ? (
          <div className="p-3 rounded-lg bg-kin-surface border border-kin-border text-kin-muted font-mono text-[11px] text-center">
            No active credentials saved in this profile.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {savedCredentials.map((dest) => (
              <div
                key={dest.id}
                className="p-2.5 rounded-lg bg-kin-surface border border-kin-border flex items-center justify-between font-mono text-[11px]"
              >
                <div className="min-w-0 pr-2">
                  <span className="font-bold text-kin-text uppercase">
                    {dest.provider}
                  </span>
                  <div className="text-kin-muted text-[10px] truncate">
                    {savedEndpointOrigin(dest.baseUrl) ?? 'No endpoint saved'}
                  </div>
                </div>
                <span className="px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-600 dark:text-purple-300 border border-purple-500/30 text-[9px] uppercase font-bold shrink-0">
                  Target
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Data Classification Consent Matrix */}
      <div className="p-4 bg-kin-card border border-kin-border rounded-xl space-y-4 shadow-xs">
        <div className="flex items-center justify-between border-b border-kin-border pb-2">
          <div className="flex items-center space-x-2 text-xs font-bold text-kin-text">
            <Lock className="w-4 h-4 text-emerald-500" />
            <span>Data Classification Policy (Granular Opt-In)</span>
          </div>
          <span className="text-[10px] font-mono text-kin-muted">
            Profile-wide
          </span>
        </div>

        <div className="space-y-3">
          {/* User Prompts */}
          <div className="flex items-start justify-between gap-3 p-2 rounded-lg hover:bg-kin-surface transition">
            <div className="flex items-start space-x-2.5">
              <FileText className="w-4 h-4 text-blue-500 mt-0.5 shrink-0" />
              <div>
                <span className="font-semibold text-kin-text">
                  User Prompts & Task Directives
                </span>
                <p className="text-[11px] text-kin-muted">
                  Transmit operator prompts and explicit instructions to selected models.
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="User prompts"
              disabled={controlsDisabled || !consent.masterEgressEnabled}
              checked={consent.allowPrompts}
              onChange={(e) => saveConsent({ allowPrompts: e.target.checked })}
              className="rounded text-blue-600 focus:ring-0 cursor-pointer disabled:opacity-40 mt-1"
            />
          </div>

          {/* Shared Memory */}
          <div className="flex items-start justify-between gap-3 p-2 rounded-lg hover:bg-kin-surface transition">
            <div className="flex items-start space-x-2.5">
              <Server className="w-4 h-4 text-cyan-500 mt-0.5 shrink-0" />
              <div>
                <span className="font-semibold text-kin-text">
                  Project Shared Memory & Architecture Records
                </span>
                <p className="text-[11px] text-kin-muted">
                  Include public project goals, ADRs, and shared repository context in turn context windows.
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="Project shared memory"
              disabled={controlsDisabled || !consent.masterEgressEnabled}
              checked={consent.allowSharedMemory}
              onChange={(e) => saveConsent({ allowSharedMemory: e.target.checked })}
              className="rounded text-blue-600 focus:ring-0 cursor-pointer disabled:opacity-40 mt-1"
            />
          </div>

          {/* Agent Private Notes */}
          <div className="flex items-start justify-between gap-3 p-2 rounded-lg hover:bg-kin-surface transition">
            <div className="flex items-start space-x-2.5">
              <Lock className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
              <div>
                <div className="flex items-center space-x-1.5">
                  <span className="font-semibold text-kin-text">
                    Agent Private Scratchpads & Internal Notes
                  </span>
                  <span className="px-1.5 py-0.2 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-mono text-[9px] uppercase font-bold border border-amber-500/30">
                    Protected
                  </span>
                </div>
                <p className="text-[11px] text-kin-muted">
                  PRD § 8: Private thoughts, scratchpads, and reflections remain strictly local unless explicitly enabled here.
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="Agent private notes"
              disabled={controlsDisabled || !consent.masterEgressEnabled}
              checked={consent.allowPrivateNotes}
              onChange={(e) => saveConsent({ allowPrivateNotes: e.target.checked })}
              className="rounded text-blue-600 focus:ring-0 cursor-pointer disabled:opacity-40 mt-1"
            />
          </div>

          {/* Direct Messages */}
          <div className="flex items-start justify-between gap-3 p-2 rounded-lg hover:bg-kin-surface transition">
            <div className="flex items-start space-x-2.5">
              <MessageSquare className="w-4 h-4 text-indigo-500 mt-0.5 shrink-0" />
              <div>
                <div className="flex items-center space-x-1.5">
                  <span className="font-semibold text-kin-text">
                    Confidential Agent-to-Agent Direct Messages
                  </span>
                  <span className="px-1.5 py-0.2 rounded bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-mono text-[9px] uppercase font-bold border border-indigo-500/30">
                    Protected
                  </span>
                </div>
                <p className="text-[11px] text-kin-muted">
                  Allow peer-to-peer coworker private threads to be forwarded through external frontier models.
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="Agent direct messages"
              disabled={controlsDisabled || !consent.masterEgressEnabled}
              checked={consent.allowDirectMessages}
              onChange={(e) => saveConsent({ allowDirectMessages: e.target.checked })}
              className="rounded text-blue-600 focus:ring-0 cursor-pointer disabled:opacity-40 mt-1"
            />
          </div>

          {/* Web Search Context */}
          <div className="flex items-start justify-between gap-3 p-2 rounded-lg hover:bg-kin-surface transition">
            <div className="flex items-start space-x-2.5">
              <Search className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
              <div>
                <span className="font-semibold text-kin-text">
                  Web Search Context Attachment
                </span>
                <p className="text-[11px] text-kin-muted">
                  PRD § 8: Web search queries only contain search keywords by default. Attaching project context requires this separate consent.
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="Web search context"
              disabled={controlsDisabled || !consent.masterEgressEnabled}
              checked={consent.allowWebSearchContext}
              onChange={(e) => saveConsent({ allowWebSearchContext: e.target.checked })}
              className="rounded text-blue-600 focus:ring-0 cursor-pointer disabled:opacity-40 mt-1"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
