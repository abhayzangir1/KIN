import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, afterEach } from 'vitest';
import { installBrowserEnv, resetBrowserEnv, setSsrStoreState, resetSsrStoreState } from './helpers/domMocks.js';
import { useKinStore } from '../src/store/kinStore.js';
import { AVAILABLE_FONTS, THEME_PRESETS } from '../src/utils/themeEngine.js';
import { EgressConsentTab } from '../src/components/settings/EgressConsentTab.js';
import { CredentialVaultTab } from '../src/components/settings/CredentialVaultTab.js';
import { AppearanceTab } from '../src/components/settings/AppearanceTab.js';
import { DesktopControlModal } from '../src/components/DesktopControlModal.js';
import { ToastContainer } from '../src/components/ToastContainer.js';

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe('Settings Tabs, DesktopControl, ToastContainer & Theme Token Hygiene', () => {
  afterEach(() => {
    resetSsrStoreState(useKinStore);
    resetBrowserEnv();
  });

  it('EgressConsentTab waits for the daemon policy, ignores cached grants, and discloses cloud targets', () => {
    const env = installBrowserEnv();
    setSsrStoreState(useKinStore, {
      activeProjectId: 'proj-sec',
      activeProject: { id: 'proj-sec', workspaceId: 'w1', name: 'KIN Core', repoPath: 'C:/fixtures/kin-workspace', createdAt: 1 },
      credentials: [
        { id: 'c1', provider: 'openai', keyName: 'OpenAI Prod', status: 'active' },
        { id: 'c2', provider: 'ollama', keyName: 'Local Ollama', status: 'active', baseUrl: 'http://127.0.0.1:11434' },
        { id: 'c3', provider: 'openai_compatible', keyName: 'Custom API', status: 'active', baseUrl: 'https://fixture-user:fixture-value@example.invalid/v1?fixture=example' },
        { id: 'c4', provider: 'anthropic', keyName: 'Revoked credential', status: 'revoked', baseUrl: 'https://revoked.example.invalid' },
      ],
    });

    const htmlDefault = renderToStaticMarkup(React.createElement(EgressConsentTab));
    expect(htmlDefault).toContain('Loading cloud egress policy');
    expect(htmlDefault).toMatch(/<button[^>]*disabled=""[^>]*>Authorize Cloud Egress/);
    expect(htmlDefault).toContain('openai');
    expect(htmlDefault).toContain('No endpoint saved');
    expect(htmlDefault).toContain('http://127.0.0.1:11434');
    expect(htmlDefault).toContain('https://example.invalid');
    expect(htmlDefault).not.toMatch(/api\.openai\.com|fixture-user|fixture-value|fixture=example|revoked\.example/);
    expect(htmlDefault).not.toMatch(/#0c1220|#070b14|#060911/i);

    env.localStorage.setItem(
      'kin_egress_consent_proj-sec',
      JSON.stringify({ masterEgressEnabled: true, allowPrompts: true, allowSharedMemory: true })
    );
    const htmlWithCachedGrant = renderToStaticMarkup(React.createElement(EgressConsentTab));
    expect(htmlWithCachedGrant).toBe(htmlDefault);
  });

  it('CredentialVaultTab renders empty & populated states and exempts local keyless providers from required API key', () => {
    setSsrStoreState(useKinStore, { credentials: [], credentialsLoading: false, agents: [] });
    const emptyHtml = renderToStaticMarkup(React.createElement(CredentialVaultTab));
    expect(emptyHtml).toContain('Vault is empty');

    setSsrStoreState(useKinStore, {
      credentials: [
        {
          id: 'cred-1',
          provider: 'ollama',
          keyName: 'Local Ollama',
          baseUrl: 'http://127.0.0.1:11434',
          monthlyQuotaTokens: 5000000,
          usedTokens: 5000000,
          scopedAgentIds: ['*'],
          status: 'quota_exhausted',
        },
        {
          id: 'cred-2',
          provider: 'mcp',
          keyName: 'Ungranted connector key',
          scopedAgentIds: [],
          status: 'active',
        },
      ],
    });
    const listHtml = renderToStaticMarkup(React.createElement(CredentialVaultTab));
    expect(listHtml).toContain('Local Ollama');
    expect(listHtml).toContain('All agents and connectors (*)');
    expect(listHtml).toContain('This month:');
    expect(listHtml).toContain('Quota exhausted');
    expect(listHtml).toContain('Ungranted connector key');
    expect(listHtml).toMatch(/Grants: <strong[^>]*>None<\/strong>/);
    expect(listHtml).not.toMatch(/#0c1220|#060911|#080d1a|#070b14/i);

    // Verify source exemption for zero-auth local providers
    const cvSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/settings/CredentialVaultTab.tsx'), 'utf8');
    expect(cvSrc).toContain('required={!editingCredId && !isZeroAuthAllowed}');
  });

  it('AppearanceTab renders all 4 presets and never double-highlights System Default when JetBrains Mono or Outfit is selected', () => {
    const jetbrains = AVAILABLE_FONTS.find((f) => f.id === 'jetbrains')!;
    setSsrStoreState(useKinStore, {
      themeSettings: {
        ...THEME_PRESETS['sky-blue'],
        fontFamily: jetbrains.family,
      },
    });

    const html = renderToStaticMarkup(React.createElement(AppearanceTab));
    expect(html).toContain('Deep Ocean Haze');
    expect(html).toContain('Light Sky Blue');
    expect(html).toContain('Aurora Borealis');
    expect(html).toContain('Obsidian OLED');

    // Only one font card should have the active ring class (`ring-kin-accent/40`) inside the Typography section
    const typoStart = html.indexOf('Typography &amp; Free Font Families');
    const contrastStart = html.indexOf('Contrast &amp; Ergonomic Profiles');
    const typoHtml = html.slice(typoStart, contrastStart);
    const activeMatches = typoHtml.match(/ring-kin-accent\/40/g) || [];
    expect(activeMatches.length).toBe(1);
  });

  it('DesktopControlModal gates Port 9222 badge on browserStatus.active and ToastContainer uses semantic kin-* classes', () => {
    setSsrStoreState(useKinStore, {
      isDesktopControlModalOpen: true,
      discoveredApps: [{ name: 'VS Code', executablePath: 'C:\\code.exe', source: 'StartMenu' }],
      activeWindows: [{ handle: '101', title: 'KIN', processName: 'kin', pid: 42 }],
      browserStatus: { active: false },
      schedules: [],
      toasts: [
        { id: 't1', type: 'success', title: 'OK', message: 'Saved' },
        { id: 't2', type: 'error', title: 'Err', message: 'Failed' },
        { id: 't3', type: 'warning', title: 'Warn', message: 'Caution' },
        { id: 't4', type: 'info', title: 'Info', message: 'Ready' },
      ],
    });

    const dcHtml = renderToStaticMarkup(React.createElement(DesktopControlModal));
    expect(dcHtml).toContain('Installed Apps (1)');
    expect(dcHtml).toContain('Active Windows (1)');
    expect(dcHtml).toContain('Browser Session');
    expect(dcHtml).toContain('Proactive Routines (0)');
    expect(dcHtml).not.toContain('Remote Port 9222 Active');

    const toastHtml = renderToStaticMarkup(React.createElement(ToastContainer));
    expect(toastHtml).toContain('Saved');
    expect(toastHtml).toContain('Failed');
    expect(toastHtml).toContain('Caution');
    expect(toastHtml).toContain('Ready');
    expect(toastHtml).toContain('bg-kin-surface/95');
    expect(toastHtml).not.toMatch(/#062419|#2a0e14|#291b07|#0c192d/i);
  });

  it('Automated theme-token hygiene: zero hardcoded dark background hexes or slate/gray/zinc utility classes in ui/src/components/**', () => {
    const componentsDir = path.resolve(__dirname, '../src/components');
    const files = walkFiles(componentsDir);
    expect(files.length).toBeGreaterThan(20);

    const forbiddenHexRe = /(#0c1220|#070b14|#060911|#0d1424|#161b22|#0d1117|#062419|#2a0e14|#291b07|#0c192d)/i;
    const forbiddenTailwindNeutralsRe = /\b(slate|gray|zinc)-\d+/;

    const violations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (forbiddenHexRe.test(content)) {
        violations.push(`${path.relative(componentsDir, file)}: matched forbidden dark hex`);
      }
      if (forbiddenTailwindNeutralsRe.test(content)) {
        violations.push(`${path.relative(componentsDir, file)}: matched slate/gray/zinc class`);
      }
    }

    expect(violations).toEqual([]);
  });
});
