import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { buildStaticHtmlPreview } from './files/staticHtmlPreview.js';

interface AppResource {
  uri: string;
  name: string;
}

async function readAppApi(path: string, signal: AbortSignal) {
  const response = await fetch(path, { signal, redirect: 'error' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Connector request failed.');
  return result;
}

export function McpAppPreviewDialog({ connectors, onClose }: { connectors: { name: string; scope: string }[]; onClose: () => void }) {
  const [server, setServer] = useState('');
  const [resources, setResources] = useState<AppResource[]>([]);
  const [uri, setUri] = useState('');
  const [html, setHtml] = useState('');
  const [status, setStatus] = useState('Select a connector to list its app resources.');
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement;
    closeButton.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    if (!server) return;
    const request = new AbortController();
    void (async () => {
      try {
        const result = await readAppApi(`/api/mcp/apps?server=${encodeURIComponent(server)}`, request.signal);
        if (request.signal.aborted) return;
        if (!Array.isArray(result?.resources)) throw new Error('The connector returned an invalid app resource list.');
        const items: AppResource[] = result.resources;
        setResources(items);
        setUri(items[0]?.uri ?? '');
        setStatus(items.length ? 'Loading app preview…' : 'This connector reported no HTML app resources.');
      } catch (error) {
        if (!request.signal.aborted) setStatus(error instanceof Error ? error.message : 'Could not find app resources.');
      }
    })();
    return () => request.abort();
  }, [server]);

  useEffect(() => {
    if (!uri) return;
    const request = new AbortController();
    void (async () => {
      try {
        const result = await readAppApi(`/api/mcp/apps/read?server=${encodeURIComponent(server)}&uri=${encodeURIComponent(uri)}`, request.signal);
        if (request.signal.aborted) return;
        const resource = Array.isArray(result?.contents) && result.contents.find((item: { uri?: string; text?: string; mimeType?: string } | null) =>
          item?.uri === uri && typeof item.text === 'string' &&
          (item.mimeType === undefined || (typeof item.mimeType === 'string' && item.mimeType.split(';', 1)[0].trim().toLowerCase() === 'text/html')));
        if (!resource?.text) throw new Error('The connector returned no HTML for this app resource.');
        setHtml(buildStaticHtmlPreview(resource.text));
        setStatus('Read-only preview');
      } catch (error) {
        if (!request.signal.aborted) setStatus(error instanceof Error ? error.message : 'Could not load app preview.');
      }
    })();
    return () => request.abort();
  }, [server, uri]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog" aria-modal="true" aria-label="MCP Apps"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        } else if (event.key === 'Tab') {
          const last = Array.from(event.currentTarget.querySelectorAll('select')).at(-1);
          if ((event.shiftKey && event.target === closeButton.current) || (!event.shiftKey && event.target === last)) {
            event.preventDefault();
            (event.shiftKey ? last : closeButton.current)?.focus();
          }
        }
      }}>
      <div className="w-full max-w-3xl rounded-2xl bg-kin-surface border border-kin-border overflow-hidden shadow-2xl">
        <div className="flex items-center justify-between gap-4 px-4 py-3 border-b border-kin-border">
          <div className="text-sm font-semibold text-kin-text">MCP Apps</div>
          <button ref={closeButton} type="button" aria-label="Close MCP App preview" onClick={onClose}
            className="text-kin-muted hover:text-kin-text cursor-pointer"><X className="w-4 h-4" /></button>
        </div>
        <div className="px-4 py-3 space-y-2">
          <label className="flex items-center gap-2 text-sm text-kin-text">
            Connector
            <select aria-label="MCP App connector" value={server} onChange={event => {
              const name = event.target.value;
              setServer(name);
              setUri('');
              setHtml('');
              setResources([]);
              setStatus(name ? 'Finding app resources…' : 'Select a connector to list its app resources.');
            }} className="bg-kin-card border border-kin-border rounded px-2 py-1">
              <option value="">Choose connector</option>
              {connectors.map(connector => <option key={connector.name} value={connector.name}>{connector.name} ({connector.scope})</option>)}
            </select>
          </label>
          {resources.length > 0 && (
            <label className="flex items-center gap-2 text-sm text-kin-text">
              App resource
              <select aria-label="App resource" value={uri} onChange={event => {
                setHtml('');
                setStatus('Loading app preview…');
                setUri(event.target.value);
              }} className="bg-kin-card border border-kin-border rounded px-2 py-1">
                {resources.map(resource => <option key={resource.uri} value={resource.uri}>{resource.name}</option>)}
              </select>
            </label>
          )}
          <p role="status" className="text-xs text-kin-muted">{status}</p>
        </div>
        {html && <iframe title={`MCP App ${uri}`} sandbox="" tabIndex={-1} srcDoc={html} className="w-full h-[460px] bg-white border-0" />}
      </div>
    </div>
  );
}
