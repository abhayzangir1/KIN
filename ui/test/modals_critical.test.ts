import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { installBrowserEnv, resetBrowserEnv, setSsrStoreState, resetSsrStoreState } from './helpers/domMocks.js';
import { useKinStore } from '../src/store/kinStore.js';
import { NewProjectModal, isValidAbsolutePath } from '../src/components/NewProjectModal.js';
import { AddAgentModal } from '../src/components/AddAgentModal.js';
import {
  FilePreviewModal,
  resolveAndSanitizePreviewUrl,
  downloadPreviewFileTarget,
} from '../src/components/files/FilePreviewModal.js';
import { downloadMessageAttachment } from '../src/components/messages/MessageItem.js';
import {
  ConnectorsManager,
  formatArgsForInput,
  parseArgsFromInput,
} from '../src/components/ConnectorsManager.js';
import { ConnectorsModal } from '../src/components/ConnectorsModal.js';

describe('Critical Modals (NewProject, AddAgent, FilePreview, Connectors)', () => {
  afterEach(() => {
    resetSsrStoreState(useKinStore);
    resetBrowserEnv();
  });

  it('NewProjectModal validates absolute paths, avoids fake C:\\/ path fabrication, and renders disconnected notice', () => {
    expect(isValidAbsolutePath('C:\\Projects\\kin-app')).toBe(true);
    expect(isValidAbsolutePath('D:/code/repo')).toBe(true);
    expect(isValidAbsolutePath('\\\\server\\share\\proj')).toBe(true);
    expect(isValidAbsolutePath('/home/user/kin-app')).toBe(true);

    expect(isValidAbsolutePath('')).toBe(false);
    expect(isValidAbsolutePath('   ')).toBe(false);
    expect(isValidAbsolutePath('my-project')).toBe(false);
    expect(isValidAbsolutePath('relative/path')).toBe(false);

    // Source verification: no fake C:\<dirHandle.name> or bare-name drive prefix fabrication
    const src = fs.readFileSync(path.resolve(__dirname, '../src/components/NewProjectModal.tsx'), 'utf8');
    expect(src).not.toContain('defaultBase');
    expect(src).not.toContain('defaultDrive');

    setSsrStoreState(useKinStore, { isNewProjectModalOpen: false });
    expect(renderToStaticMarkup(React.createElement(NewProjectModal))).toBe('');

    setSsrStoreState(useKinStore, { isNewProjectModalOpen: true, isConnected: false });
    const html = renderToStaticMarkup(React.createElement(NewProjectModal));
    expect(html).toContain('Create New Workspace / Project');
    expect(html).toContain('KIN Core Daemon is offline or reconnecting');
  });

  it('AddAgentModal renders false -> true -> false -> true consecutively without React Hooks order crash', () => {
    setSsrStoreState(useKinStore, {
      agents: [
        {
          id: 'ag-1',
          name: 'boss',
          displayName: '@Boss',
          role: 'Orchestrator',
          activeModelId: 'openai/gpt-4o',
          status: 'idle',
          isOrchestrator: true,
        },
      ],
      channels: [
        { id: 'ch-1', projectId: 'p1', name: 'general', isDefault: true, memberIds: ['ag-1'] },
      ],
      activeChannelId: 'dm-ag-1',
      channelMembers: [],
      availableModels: [
        { id: 'openai/gpt-4o', name: 'GPT-4o', provider: 'openai', configured: true, validated: true },
        { id: 'ollama/llama3', name: 'Llama 3', provider: 'ollama', isFree: true, configured: true, validated: true },
      ],
    });

    // Cycle closed -> open -> closed -> open to verify hooks always execute in identical order
    setSsrStoreState(useKinStore, { isAddAgentModalOpen: false });
    expect(renderToStaticMarkup(React.createElement(AddAgentModal))).toBe('');

    setSsrStoreState(useKinStore, { isAddAgentModalOpen: true });
    const openHtml1 = renderToStaticMarkup(React.createElement(AddAgentModal));
    expect(openHtml1).toContain('GPT-4o');

    setSsrStoreState(useKinStore, { isAddAgentModalOpen: false });
    expect(renderToStaticMarkup(React.createElement(AddAgentModal))).toBe('');

    setSsrStoreState(useKinStore, { isAddAgentModalOpen: true });
    const openHtml2 = renderToStaticMarkup(React.createElement(AddAgentModal));
    expect(openHtml2).toContain('GPT-4o');
  });

  it('FilePreviewModal sanitizes URLs, avoids blob ?download=true mutation, and renders all preview modes', () => {
    expect(resolveAndSanitizePreviewUrl('/api/projects/p1/artifacts?path=a.png&raw=true')).toEqual({
      url: '/api/projects/p1/artifacts?path=a.png&raw=true',
      isUnsafe: false,
    });
    expect(resolveAndSanitizePreviewUrl('blob:http://127.0.0.1/abc-123').isUnsafe).toBe(false);
    expect(resolveAndSanitizePreviewUrl('data:image/png;base64,iVBORw0KGgo=').isUnsafe).toBe(false);
    expect(resolveAndSanitizePreviewUrl('https://example.com/doc.pdf').isUnsafe).toBe(false);

    expect(resolveAndSanitizePreviewUrl('javascript:alert(1)')).toEqual({ url: null, isUnsafe: true });
    expect(resolveAndSanitizePreviewUrl('vbscript:msgbox(1)')).toEqual({ url: null, isUnsafe: true });
    expect(resolveAndSanitizePreviewUrl('data:text/html,<script>alert(1)</script>')).toEqual({ url: null, isUnsafe: true });
    expect(resolveAndSanitizePreviewUrl('data:image/svg+xml;base64,PHN2Zz4=')).toEqual({ url: null, isUnsafe: true });
    expect(resolveAndSanitizePreviewUrl('//evil.com/payload.png')).toEqual({ url: null, isUnsafe: true });
    expect(resolveAndSanitizePreviewUrl('/\\evil.com/payload.png')).toEqual({ url: null, isUnsafe: true });
    expect(resolveAndSanitizePreviewUrl('\\\\evil.com\\share\\payload.png')).toEqual({ url: null, isUnsafe: true });

    // Source verification: never append ?download=true to blob:/data:, never fall back to setBlobPreviewUrl(rawUrl)
    const fpSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/files/FilePreviewModal.tsx'), 'utf8');
    expect(fpSrc).not.toContain('setBlobPreviewUrl(rawUrl)');
    expect(fpSrc).toContain('isLocalKinApiUrl(');

    setSsrStoreState(useKinStore, { activeProjectId: 'p1' });

    // .name-only TSV file renders table cleanly without TypeError crash
    setSsrStoreState(useKinStore, {
      previewFile: {
        name: 'data.tsv',
        mimeType: 'text/tab-separated-values',
        content: 'col1\tcol2\nval1\tval2',
      } as any,
    });
    const tsvHtml = renderToStaticMarkup(React.createElement(FilePreviewModal));
    expect(tsvHtml).toContain('col1');
    expect(tsvHtml).toContain('val2');
    expect(tsvHtml).toContain('2 columns');

    // Unsafe URL blocked view
    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'evil.png', url: 'javascript:alert(1)' },
    });
    expect(renderToStaticMarkup(React.createElement(FilePreviewModal))).toContain('Blocked Unsafe Preview URL');

    // Image preview with base64
    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'logo.png', mimeType: 'image/png', contentBase64: 'iVBORw0KGgo=' },
    });
    expect(renderToStaticMarkup(React.createElement(FilePreviewModal))).toContain('data:image/png;base64,iVBORw0KGgo=');

    // Markdown preview
    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'README.md', content: '# Title\n\nHello | World' },
    });
    const mdHtml = renderToStaticMarkup(React.createElement(FilePreviewModal));
    expect(mdHtml).toContain('Title');
    expect(mdHtml).toContain('Hello | World');

    // CSV table preview
    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'metrics.csv', content: 'name,score\nalpha,98\nbeta,95' },
    });
    const csvHtml = renderToStaticMarkup(React.createElement(FilePreviewModal));
    expect(csvHtml).toContain('alpha');
    expect(csvHtml).toContain('98');

    // HTML sandbox preview (must have sandbox="allow-scripts" and NOT allow-same-origin)
    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'report.html', content: '<h1>Report</h1>' },
    });
    const htmlSandbox = renderToStaticMarkup(React.createElement(FilePreviewModal));
    expect(htmlSandbox).toContain('sandbox="allow-scripts"');
    expect(htmlSandbox).not.toContain('allow-same-origin');

    // PDF, Office, Archive, Code
    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'spec.pdf', mimeType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' },
    });
    expect(renderToStaticMarkup(React.createElement(FilePreviewModal))).toContain('<iframe');

    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'deck.docx', size: 2048 },
    });
    expect(renderToStaticMarkup(React.createElement(FilePreviewModal))).toContain('Download deck.docx');

    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'bundle.zip', size: 4096 },
    });
    expect(renderToStaticMarkup(React.createElement(FilePreviewModal))).toContain('Download bundle.zip');

    setSsrStoreState(useKinStore, {
      previewFile: { filename: 'index.ts', content: 'export const x = 42;' },
    });
    const codeHtml = renderToStaticMarkup(React.createElement(FilePreviewModal));
    expect(codeHtml).toContain('typescript');
    expect(codeHtml.replace(/<[^>]+>/g, '')).toContain('export const x = 42;');
  });

  it('FilePreviewModal & MessageItem never leak IPC auth tokens to external URLs and block unsafe attachment URLs before fetch()', async () => {
    const env = installBrowserEnv({
      isTauri: true,
      origin: 'http://tauri.localhost',
      kinPort: '54321',
    });
    env.localStorage.setItem('kin_ipc_token', 'SECRET_IPC_TOKEN');

    const capturedFetches: Array<{ url: string; auth: string | null; kinAuth: string | null }> = [];
    env.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers || (typeof input === 'object' && !(input instanceof URL) ? input.headers : {}));
      capturedFetches.push({
        url,
        auth: headers.get('Authorization'),
        kinAuth: headers.get('x-kin-auth'),
      });
      return new Response(new Blob(['ok']), { status: 200 });
    });

    const createObjSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-dl');
    const revokeObjSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      // 1. FilePreviewModal download to external URL must NOT leak IPC tokens or append ?download=true
      await downloadPreviewFileTarget({
        filename: 'report.pdf',
        resolvedRawUrl: 'https://evil.com/report.pdf',
      });
      expect(capturedFetches[0]).toEqual({
        url: 'https://evil.com/report.pdf',
        auth: null,
        kinAuth: null,
      });

      // 2. Spoofed host containing port must NOT leak IPC tokens
      await downloadPreviewFileTarget({
        filename: 'spoof.pdf',
        resolvedRawUrl: 'http://127.0.0.1:54321.evil.com/api/report.pdf',
      });
      expect(capturedFetches[1]).toEqual({
        url: 'http://127.0.0.1:54321.evil.com/api/report.pdf',
        auth: null,
        kinAuth: null,
      });

      // 3. Local KIN API download DOES attach IPC tokens and ?download=true
      await downloadPreviewFileTarget({
        filename: 'local.pdf',
        resolvedRawUrl: '/api/projects/p1/artifacts?path=local.pdf',
      });
      expect(capturedFetches[2].url).toBe('http://127.0.0.1:54321/api/projects/p1/artifacts?path=local.pdf&download=true');
      expect(capturedFetches[2].auth).toBe('Bearer tauri-ipc-secret-token');
      expect(capturedFetches[2].kinAuth).toBe('tauri-ipc-secret-token');

      // 4. MessageItem attachment download to external URL & spoofed host must NOT leak IPC tokens
      await downloadMessageAttachment(
        { id: 'a1', filename: 'ext.pdf', url: 'https://evil.com/leak.pdf' },
        'p1'
      );
      expect(capturedFetches[3]).toEqual({
        url: 'https://evil.com/leak.pdf',
        auth: null,
        kinAuth: null,
      });

      await downloadMessageAttachment(
        { id: 'a2', filename: 'spoof.pdf', url: 'http://127.0.0.1:54321.evil.com/api/leak.pdf' },
        'p1'
      );
      expect(capturedFetches[4]).toEqual({
        url: 'http://127.0.0.1:54321.evil.com/api/leak.pdf',
        auth: null,
        kinAuth: null,
      });

      // 5. MessageItem local attachment download DOES attach IPC tokens
      await downloadMessageAttachment(
        { id: 'a3', filename: 'local-att.pdf', path: 'docs/local-att.pdf' },
        'p1'
      );
      expect(capturedFetches[5].url).toBe(
        'http://127.0.0.1:54321/api/projects/p1/artifacts?path=docs%2Flocal-att.pdf&raw=true&download=true'
      );
      expect(capturedFetches[5].auth).toBe('Bearer tauri-ipc-secret-token');
      expect(capturedFetches[5].kinAuth).toBe('tauri-ipc-secret-token');

      // 6. MessageItem attachment download blocks unsafe URLs before calling fetch() and toasts cleanly
      const fetchCountBeforeUnsafe = capturedFetches.length;
      const toasts: Array<{ msg: string; type?: string }> = [];
      for (const badUrl of [
        'javascript:alert(1)',
        'vbscript:msgbox(1)',
        'data:text/html,<script>alert(1)</script>',
        'data:image/svg+xml;base64,PHN2Zz4=',
        '//evil.com/x.pdf',
        '/\\evil.com/x.pdf',
      ]) {
        const ok = await downloadMessageAttachment(
          { id: 'bad', filename: 'bad.html', url: badUrl },
          'p1',
          { addToast: (msg, type) => toasts.push({ msg, type }) }
        );
        expect(ok).toBe(false);
      }
      expect(capturedFetches.length).toBe(fetchCountBeforeUnsafe);
      expect(toasts.length).toBe(6);
      expect(toasts.every((t) => t.type === 'error' && t.msg.includes('Blocked unsafe'))).toBe(true);
    } finally {
      createObjSpy.mockRestore();
      revokeObjSpy.mockRestore();
    }
  });

  it('ConnectorsManager & ConnectorsModal round-trip CLI args including Windows UNC paths, avoid dead Tauri probes, and render presets/connectors', () => {
    const args = ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\My Folder\\Docs'];
    const formatted = formatArgsForInput(args);
    expect(parseArgsFromInput(formatted)).toEqual(args);

    const uncArgs = ['\\\\server\\share\\mcp.exe'];
    expect(parseArgsFromInput(formatArgsForInput(uncArgs))).toEqual(uncArgs);
    expect(parseArgsFromInput('"C:\\My Folder\\mcp.exe" --flag')).toEqual(['C:\\My Folder\\mcp.exe', '--flag']);
    expect(parseArgsFromInput('"\\\\server\\My Share\\mcp.exe" --flag')).toEqual(['\\\\server\\My Share\\mcp.exe', '--flag']);
    expect(parseArgsFromInput('"C:\\dir\\\\" --flag')).toEqual(['C:\\dir\\', '--flag']);
    expect(parseArgsFromInput('"C:\\dir\\\\\\"quoted" --next')).toEqual(['C:\\dir\\"quoted', '--next']);
    const trailingSlashArgs = ['-y', 'C:\\My Folder\\', 'say "hi"'];
    expect(parseArgsFromInput(formatArgsForInput(trailingSlashArgs))).toEqual(trailingSlashArgs);

    // Empty string args, single-quoted args, and mixed quotes/backslashes must round-trip losslessly
    expect(formatArgsForInput([''])).toBe('""');
    expect(parseArgsFromInput(formatArgsForInput(['']))).toEqual(['']);
    expect(parseArgsFromInput(formatArgsForInput(['--flag', '', '--end']))).toEqual(['--flag', '', '--end']);
    expect(parseArgsFromInput(formatArgsForInput(["a'b"]))).toEqual(["a'b"]);
    expect(parseArgsFromInput(formatArgsForInput(['""']))).toEqual(['""']);
    expect(parseArgsFromInput(formatArgsForInput(["''"]))).toEqual(["''"]);
    const mixedQuotesAndSlashes = ["C:\\'test", "a'b\"c", 'C:\\dir\\\\', 'C:\\dir\\"q', ''];
    expect(parseArgsFromInput(formatArgsForInput(mixedQuotesAndSlashes))).toEqual(mixedQuotesAndSlashes);
    expect(parseArgsFromInput('""')).toEqual(['']);
    expect(parseArgsFromInput('--flag "" --next')).toEqual(['--flag', '', '--next']);
    expect(parseArgsFromInput("'' --x")).toEqual(['', '--x']);

    // DesktopControlModal window focus/close handlers use optional chaining on win properties
    const dcmSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/DesktopControlModal.tsx'), 'utf8');
    expect(dcmSrc).toContain('win?.pid || win?.handle || win?.title');
    expect(dcmSrc).toContain('win?.title || win?.processName');

    const cmSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/ConnectorsManager.tsx'), 'utf8');
    expect(cmSrc).not.toContain('tauri?.opener');
    expect(cmSrc).not.toContain('tauri?.shell');
    expect(cmSrc).toContain('/^https?:\\/\\//i');

    setSsrStoreState(useKinStore, {
      isConnected: true,
      isConnectorsModalOpen: true,
      mcpConnectors: [
        {
          id: 'c-stdio',
          name: 'filesystem',
          scope: 'project',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
          disabled: false,
          status: 'connected',
          toolsCount: 4,
        },
        {
          id: 'c-http',
          name: 'remote-docs',
          scope: 'global',
          transport: 'http',
          url: 'http://127.0.0.1:8000/mcp',
          disabled: false,
          status: 'connected',
          toolsCount: 2,
        },
      ],
    });

    const mgrHtml = renderToStaticMarkup(React.createElement(ConnectorsManager));
    expect(mgrHtml).toContain('filesystem');
    expect(mgrHtml).toContain('remote-docs');
    expect(mgrHtml).toContain('Standard MCP (Zero-Dep)');

    const modalHtml = renderToStaticMarkup(React.createElement(ConnectorsModal));
    expect(modalHtml).toContain('filesystem');
  });
});
