import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, afterEach } from 'vitest';
import { resetBrowserEnv, setSsrStoreState, resetSsrStoreState } from './helpers/domMocks.js';
import { useKinStore } from '../src/store/kinStore.js';
import { MarkdownPreview, sanitizeMarkdownUrl } from '../src/components/files/MarkdownPreview.js';
import { ArtifactSidePane } from '../src/components/ArtifactSidePane.js';
import { UnifiedDiffViewer, parseUnifiedDiff } from '../src/components/code/UnifiedDiffViewer.js';
import { PrerequisiteSelectorModal, wouldCreateCycle } from '../src/components/tasks/PrerequisiteSelectorModal.js';
import { TaskDagView } from '../src/components/tasks/TaskDagView.js';
import { SwarmMap } from '../src/components/SwarmMap.js';
import { AgentInspector } from '../src/components/AgentInspector.js';
import { CenterView } from '../src/components/CenterView.js';
import { CommandPalette } from '../src/components/CommandPalette.js';
import { SkillsModal } from '../src/components/SkillsModal.js';
import { DecisionsModal } from '../src/components/DecisionsModal.js';
import { AutomationsModal } from '../src/components/AutomationsModal.js';
import { ThinkingAccordion } from '../src/components/ThinkingAccordion.js';
import { AddProviderModal } from '../src/components/AddProviderModal.js';
import { DesktopControlModal } from '../src/components/DesktopControlModal.js';
import {
  AutomationsView,
  isFiniteTimestamp,
  formatScheduleTime,
} from '../src/components/AutomationsView.js';
import { ErrorBoundary } from '../src/components/ErrorBoundary.js';
import { Sidebar } from '../src/components/Sidebar.js';
import { translateCronToEnglish } from '../src/utils/automationCadence.js';

describe('Workbench, Parsers, Security Sanitizers & Core Components', () => {
  afterEach(() => {
    resetSsrStoreState(useKinStore);
    resetBrowserEnv();
  });

  it('MarkdownPreview handles pipe (|) non-table lines without hanging and sanitizes XSS URLs', () => {
    // Previously caused an infinite loop on lines containing `|` without a table separator
    const nonTableMd = 'Check `a | b` or x || y\n\n| orphan pipe line\nNext paragraph';
    const html = renderToStaticMarkup(React.createElement(MarkdownPreview, { content: nonTableMd }));
    expect(html).toContain('Next paragraph');

    // Valid table still renders as <table>
    const tableMd = '| ColA | ColB |\n| --- | --- |\n| 1 | 2 |';
    const tableHtml = renderToStaticMarkup(React.createElement(MarkdownPreview, { content: tableMd }));
    expect(tableHtml).toContain('<table');
    expect(tableHtml).toContain('ColA');

    // Non-separator pipe+hyphen prose must NOT falsely render as <table>
    const falseTableMd = 'Option A | Option B\nfoo-bar | baz:qux';
    const falseTableHtml = renderToStaticMarkup(React.createElement(MarkdownPreview, { content: falseTableMd }));
    expect(falseTableHtml).not.toContain('<table');
    expect(falseTableHtml).toContain('foo-bar | baz:qux');

    // URL sanitizer checks (including /\ and \\ protocol-relative bypasses)
    expect(sanitizeMarkdownUrl('https://kin.dev/docs')).toBe('https://kin.dev/docs');
    expect(sanitizeMarkdownUrl('mailto:team@kin.dev')).toBe('mailto:team@kin.dev');
    expect(sanitizeMarkdownUrl('/docs/readme.md')).toBe('/docs/readme.md');
    expect(sanitizeMarkdownUrl('//evil.com/payload')).toBeNull();
    expect(sanitizeMarkdownUrl('/\\evil.com/payload')).toBeNull();
    expect(sanitizeMarkdownUrl('\\\\evil.com\\share')).toBeNull();
    expect(sanitizeMarkdownUrl('\\/evil.com/payload')).toBeNull();
    expect(sanitizeMarkdownUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownUrl('  java\nscript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeMarkdownUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeMarkdownUrl('data:image/svg+xml;base64,PHN2Zz4=', { allowDataImage: true })).toBeNull();
    expect(sanitizeMarkdownUrl('https://example.invalid/image.png', { allowDataImage: true })).toBeNull();
    expect(sanitizeMarkdownUrl('/docs/image.png', { allowDataImage: true })).toBeNull();
    expect(sanitizeMarkdownUrl('data:image/png;base64,iVBORw0KGgo=', { allowDataImage: true })).toBe(
      'data:image/png;base64,iVBORw0KGgo='
    );

    const xssMd = '[click](javascript:alert(1)) and ![bad](data:text/html,xss) and ![ok](data:image/png;base64,iVBORw0KGgo=)';
    const xssHtml = renderToStaticMarkup(React.createElement(MarkdownPreview, { content: xssMd }));
    expect(xssHtml).not.toContain('javascript:');
    expect(xssHtml).not.toContain('data:text/html');
    expect(xssHtml).toContain('image requires embedded raster data');
    expect(xssHtml).toContain('data:image/png;base64,iVBORw0KGgo=');
  });

  it('ArtifactSidePane passes (message, activeChannelId) in correct order and renders pane controls', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/components/ArtifactSidePane.tsx'), 'utf8');
    expect(src).toContain('await sendMessage(message, activeChannelId);');

    setSsrStoreState(useKinStore, {
      activeProjectId: 'p1',
      activeChannelId: 'ch-1',
    });

    const html = renderToStaticMarkup(
      React.createElement(ArtifactSidePane, { isOpen: true, onClose: () => {} })
    );
    expect(html).toContain('Artifacts &amp; Review');
    expect(html).toContain('Request Revision');
    expect(html).toContain('Proceed');
  });

  it('parseUnifiedDiff normalizes CRLF and accurately classifies ---- and +++x hunk lines', () => {
    const rawDiff = [
      'diff --git a/doc.md b/doc.md',
      '--- a/doc.md',
      '+++ b/doc.md',
      '@@ -1,3 +1,3 @@ section',
      ' context',
      '----',
      '+++x',
    ].join('\r\n');

    const parsed = parseUnifiedDiff(rawDiff);
    expect(parsed.totalDeletions).toBe(1);
    expect(parsed.totalAdditions).toBe(1);
    expect(parsed.hunks[0].lines[1]).toMatchObject({ type: 'delete', text: '---' });
    expect(parsed.hunks[0].lines[2]).toMatchObject({ type: 'add', text: '++x' });

    const diffHtml = renderToStaticMarkup(
      React.createElement(UnifiedDiffViewer, { diff: rawDiff, filePath: 'doc.md' })
    );
    expect(diffHtml).toContain('doc.md');
    expect(diffHtml).toContain('+1');
    expect(diffHtml).toContain('-1');

    // Trailing newline must not produce a phantom 4th context line
    const trailingNlDiff = '--- a/f.ts\n+++ b/f.ts\n@@ -1,2 +1,2 @@\n-a\n+b\n c\n';
    const parsedTrailing = parseUnifiedDiff(trailingNlDiff);
    expect(parsedTrailing.hunks.length).toBe(1);
    expect(parsedTrailing.hunks[0].lines).toEqual([
      { type: 'delete', text: 'a', oldLineNumber: 1 },
      { type: 'add', text: 'b', newLineNumber: 1 },
      { type: 'context', text: 'c', oldLineNumber: 2, newLineNumber: 2 },
    ]);

    // Deleted '--- ' followed by added '+++ heading' inside active hunk must NOT exit hunk
    const mdRuleDiff = '--- a/doc.md\n+++ b/doc.md\n@@ -1,2 +1,2 @@\n--- \n+++ heading';
    const parsedMdRule = parseUnifiedDiff(mdRuleDiff);
    expect(parsedMdRule.totalDeletions).toBe(1);
    expect(parsedMdRule.totalAdditions).toBe(1);
    expect(parsedMdRule.hunks[0].lines).toEqual([
      { type: 'delete', text: '-- ', oldLineNumber: 1 },
      { type: 'add', text: '++ heading', newLineNumber: 1 },
    ]);

    // Multi-file diff with /dev/null and a/ b/ still splits cleanly
    const multiFileDiff = [
      '--- /dev/null',
      '+++ b/new.ts',
      '@@ -0,0 +1,1 @@',
      '+export const a = 1;',
      '--- a/old.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-export const b = 2;',
    ].join('\n');
    const parsedMulti = parseUnifiedDiff(multiFileDiff);
    expect(parsedMulti.hunks.length).toBe(2);
    expect(parsedMulti.totalAdditions).toBe(1);
    expect(parsedMulti.totalDeletions).toBe(1);
  });

  it('wouldCreateCycle detects self, 2-node, 3-node cycles and allows diamond DAG edges', () => {
    const tasks = [
      { id: 'A', dependsOnTaskIds: [] as string[] },
      { id: 'B', dependsOnTaskIds: ['A'] },
      { id: 'C', dependsOnTaskIds: ['B'] },
      { id: 'D', dependsOnTaskIds: ['A'] },
    ];

    expect(wouldCreateCycle('A', 'A', tasks)).toBe(true);
    expect(wouldCreateCycle('A', 'B', tasks)).toBe(true);
    expect(wouldCreateCycle('A', 'C', tasks)).toBe(true);
    // Diamond: C -> D (D -> A) introduces no cycle
    expect(wouldCreateCycle('C', 'D', tasks)).toBe(false);

    const modalHtml = renderToStaticMarkup(
      React.createElement(PrerequisiteSelectorModal, {
        isOpen: true,
        onClose: () => {},
        task: { id: 'A', projectId: 'p1', title: 'Root Task', status: 'backlog', priority: 'medium', createdAt: 1 },
        allTasks: [
          { id: 'A', projectId: 'p1', title: 'Root Task', status: 'backlog', priority: 'medium', createdAt: 1 },
          { id: 'B', projectId: 'p1', title: 'Dependent Task', status: 'ready', priority: 'high', dependsOnTaskIds: ['A'], createdAt: 2 },
        ],
        onSave: () => {},
      })
    );
    expect(modalHtml).toContain('Cycle Detected');
  });

  it('SwarmMap renders hierarchy vs matrix without duplicating Tier 1 orchestrator and avoids #070b14', () => {
    setSsrStoreState(useKinStore, {
      isSwarmMapOpen: true,
      activeProjectId: 'p1',
      agents: [
        { id: 'boss', name: 'boss', displayName: '@Boss', role: 'Orchestrator', activeModelId: 'openai/gpt-4o', status: 'idle', isOrchestrator: true },
        { id: 'eng', name: 'eng', displayName: '@Engineer', role: 'Engineer', activeModelId: 'openai/gpt-4o', status: 'idle', isOrchestrator: false },
      ],
      channels: [{ id: 'ch-1', projectId: 'p1', name: 'general', isDefault: true, memberIds: ['boss', 'eng'] }],
      activeChannelId: 'ch-1',
    });

    const html = renderToStaticMarkup(React.createElement(SwarmMap));
    expect(html).toContain('Autonomous Workforce Swarm Map');
    expect(html).not.toContain('#070b14');
    expect(html).toContain('var(--kin-border)');
  });

  it('AgentInspector renders safely with empty agents and reports hosted inference as unverified', () => {
    setSsrStoreState(useKinStore, {
      agents: [],
      selectedAgentId: '',
      activeRightTab: 'Agent',
      activeInspectorTab: 'Benchmarks',
      ollamaStatus: { online: false, models: [] },
      credentials: [{ id: 'c1', provider: 'openai', keyName: 'OpenAI', status: 'active' }],
      availableModels: [],
    });
    const emptyHtml = renderToStaticMarkup(React.createElement(AgentInspector));
    expect(emptyHtml).toContain('Run Configuration Checks');
    expect(emptyHtml).toContain('workspace binding');

    setSsrStoreState(useKinStore, {
      agents: [
        { id: 'cloud-1', name: 'cloud', displayName: '@CloudDev', role: 'Dev', activeModelId: 'openai/gpt-4o', effectiveModelId: 'openai/gpt-4o', modelStatus: 'unverified', status: 'idle' },
      ],
      selectedAgentId: 'cloud-1',
      activeRightTab: 'Agent',
      activeInspectorTab: 'Teamwork',
    });
    const teamHtml = renderToStaticMarkup(React.createElement(AgentInspector));
    expect(teamHtml).toContain('Inference unverified');
    expect(teamHtml).not.toContain('Model installed');

    setSsrStoreState(useKinStore, {
      activeInspectorTab: 'Benchmarks',
      agentEvaluations: {
        'cloud-1': [{ id: 'eval-cloud', agentId: 'cloud-1', score: 1, passed: false, feedbackNotes: 'A saved check failed.' }],
      },
    });
    const evaluationHtml = renderToStaticMarkup(React.createElement(AgentInspector));
    expect(evaluationHtml).toContain('FAILED (1%)');
    expect(evaluationHtml).toContain('A saved check failed.');
  });

  it('CenterView, CommandPalette, TaskDagView, Sidebar, ThinkingAccordion, AddProviderModal, Skills/Decisions/Automations & ErrorBoundary render cleanly', () => {
    setSsrStoreState(useKinStore, {
      projects: [{ id: 'p1', workspaceId: 'w1', name: 'KIN', repoPath: 'C:/fixtures/kin-workspace', createdAt: 1 }],
      activeProjectId: 'p1',
      channels: [
        { id: 'ch-1', projectId: 'p1', name: 'general', isDefault: true, memberIds: [] },
        { id: 'dm-boss-eng', projectId: 'p1', name: 'dm-boss-eng', channelType: 'direct_message', isPrivate: true, memberIds: ['boss', 'eng'] },
      ],
      activeChannelId: 'ch-1',
      activeMainView: 'chat',
      sidebarWidth: 0,
      isSkillsModalOpen: true,
      isDecisionsModalOpen: true,
      isAutomationsModalOpen: true,
      isAddProviderModalOpen: true,
      tasks: [{ id: 't1', projectId: 'p1', title: 'Ship M2.2', status: 'ready', priority: 'high', createdAt: 1 }],
    });

    expect(renderToStaticMarkup(React.createElement(Sidebar))).toBe('');
    setSsrStoreState(useKinStore, { sidebarWidth: 260 });
    expect(renderToStaticMarkup(React.createElement(Sidebar))).toContain('general');

    const centerHtml = renderToStaticMarkup(React.createElement(CenterView));
    expect(centerHtml).toContain('general');

    const paletteHtml = renderToStaticMarkup(
      React.createElement(CommandPalette, { onClose: () => {} })
    );
    expect(paletteHtml).toContain('Switch Channel: #general');
    expect(paletteHtml).not.toContain('dm-boss-eng');

    expect(renderToStaticMarkup(React.createElement(TaskDagView))).toContain('Ship M2.2');
    expect(renderToStaticMarkup(React.createElement(SkillsModal))).toContain('Active Skills');
    expect(renderToStaticMarkup(React.createElement(DecisionsModal))).toContain('Architecture Decision Records');
    expect(renderToStaticMarkup(React.createElement(AutomationsModal))).toContain('Automations');
    expect(renderToStaticMarkup(React.createElement(AddProviderModal))).toContain('Add Provider');

    const thinkHtml = renderToStaticMarkup(
      React.createElement(ThinkingAccordion, { thinking: 'Step 1', isStreaming: false })
    );
    expect(thinkHtml).toContain('text-kin-text');
    expect(thinkHtml).not.toContain('text-white');

    // Cron translator strict numeric validation
    expect(translateCronToEnglish('30 14 * * *')).toBe('Daily at 2:30 PM');
    expect(translateCronToEnglish('1,15 9-17 * * *')).toBe('Cron: 1,15 9-17 * * *');

    // ErrorBoundary state transition + fallback rendering
    const err = new Error('Boom render failure');
    const derived = ErrorBoundary.getDerivedStateFromError(err);
    expect(derived).toEqual({ hasError: true, error: err });
    const eb = new ErrorBoundary({ name: 'TestPane', children: null });
    eb.state = { hasError: true, error: err, errorInfo: null, isDetailsOpen: false };
    const ebHtml = renderToStaticMarkup(eb.render() as React.ReactElement);
    expect(ebHtml).toContain('Runtime Error Caught');
    expect(ebHtml).toContain('TestPane');
    expect(ebHtml).toContain('Boom render failure');
  });

  it('DesktopControlModal handles nullish discoveredApps, activeWindows, and missing item fields without crashing', () => {
    setSsrStoreState(useKinStore, {
      isDesktopControlModalOpen: true,
      discoveredApps: [
        { name: 'Notepad', executablePath: 'C:\\Windows\\notepad.exe' } as any,
        { name: null, executablePath: undefined } as any,
      ],
      activeWindows: null as any,
      schedules: undefined as any,
    });

    const htmlWithPartialItems = renderToStaticMarkup(React.createElement(DesktopControlModal));
    expect(htmlWithPartialItems).toContain('Computer &amp; Web Control Center');
    expect(htmlWithPartialItems).toContain('Installed Apps (2)');
    expect(htmlWithPartialItems).toContain('Active Windows (0)');
    expect(htmlWithPartialItems).toContain('Proactive Routines (0)');
    expect(htmlWithPartialItems).toContain('Notepad');

    setSsrStoreState(useKinStore, {
      isDesktopControlModalOpen: true,
      discoveredApps: null as any,
      activeWindows: [{ title: undefined, processName: null } as any],
    });
    const htmlWithNullApps = renderToStaticMarkup(React.createElement(DesktopControlModal));
    expect(htmlWithNullApps).toContain('Installed Apps (0)');
    expect(htmlWithNullApps).toContain('Active Windows (1)');
  });

  it('AutomationsView and timestamp helpers guard malformed/nullish dates without rendering NaNs or Invalid Date', () => {
    expect(isFiniteTimestamp(null)).toBe(false);
    expect(isFiniteTimestamp(undefined)).toBe(false);
    expect(isFiniteTimestamp('')).toBe(false);
    expect(isFiniteTimestamp(Number.NaN)).toBe(false);
    expect(isFiniteTimestamp(true)).toBe(false);
    expect(isFiniteTimestamp('not-a-date')).toBe(false);
    expect(isFiniteTimestamp(1700000000000)).toBe(true);
    expect(isFiniteTimestamp('2026-11-29T12:00:00Z')).toBe(true);

    expect(formatScheduleTime(null)).toBe('—');
    expect(formatScheduleTime(undefined)).toBe('—');
    expect(formatScheduleTime('not-a-date')).toBe('—');
    expect(formatScheduleTime(Number.NaN)).toBe('—');
    const formattedValid = formatScheduleTime('2026-11-29T12:00:00Z');
    expect(formattedValid).not.toBe('—');
    expect(formattedValid).not.toContain('Invalid Date');

    const futureMs = Date.now() + 60_000;
    setSsrStoreState(useKinStore, {
      schedules: [
        {
          id: 'sched-malformed',
          projectId: 'p1',
          channelId: 'ch-1',
          targetAgentId: 'a1',
          type: 'one_shot',
          status: 'active',
          prompt: 'Malformed schedule check',
          nextRunAt: 'invalid-date-string' as any,
          lastRunAt: undefined as any,
          createdAt: Date.now(),
        } as any,
        {
          id: 'sched-valid',
          projectId: 'p1',
          channelId: 'ch-1',
          targetAgentId: 'a1',
          type: 'cron',
          status: 'active',
          cronExpression: '*/15 * * * *',
          prompt: 'Valid schedule check',
          nextRunAt: futureMs,
          lastRunAt: Date.now() - 60_000,
          createdAt: Date.now() - 120_000,
        } as any,
      ],
    });

    const html = renderToStaticMarkup(React.createElement(AutomationsView));
    expect(html).toContain('Malformed schedule check');
    expect(html).toContain('Valid schedule check');
    expect(html).toContain('Next: —');
    expect(html).toContain('Fires in ');
    expect(html).not.toContain('NaNs');
    expect(html).not.toContain('Invalid Date');
  });
});
