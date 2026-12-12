import React, { useEffect, useState } from 'react';
import { useKinStore } from '../store/kinStore.js';
import { ConnectorsManager } from './ConnectorsManager.js';
import { McpAppPreviewDialog } from './McpAppPreviewDialog.js';
import { X, Server } from 'lucide-react';

export const ConnectorsModal: React.FC = () => {
  const isConnectorsModalOpen = useKinStore(state => state.isConnectorsModalOpen);
  const setConnectorsModalOpen = useKinStore(state => state.setConnectorsModalOpen);
  const mcpConnectors = useKinStore(state => state.mcpConnectors);
  const [isMcpAppOpen, setIsMcpAppOpen] = useState(false);
  const availableConnectors = mcpConnectors.filter(connector => !connector.disabled && !connector.overridden);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isConnectorsModalOpen && !isMcpAppOpen) {
        setConnectorsModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isConnectorsModalOpen, isMcpAppOpen, setConnectorsModalOpen]);

  useEffect(() => {
    if (!isConnectorsModalOpen) setIsMcpAppOpen(false);
  }, [isConnectorsModalOpen]);

  if (!isConnectorsModalOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
      <div role="dialog" aria-modal="true" aria-labelledby="kin-connectors-title" className="bg-kin-surface border border-kin-border rounded-xl shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden text-kin-text font-sans backdrop-blur-xl">
        {/* Modal Top Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-kin-border bg-kin-card shrink-0">
          <div className="flex items-center space-x-2.5">
            <div className="p-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
              <Server className="w-5 h-5" />
            </div>
            <div>
              <h2 id="kin-connectors-title" className="text-base font-bold text-kin-text flex items-center space-x-2">
                <span>Model Context Protocol (MCP) Connectors</span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                  Global & Project Scope
                </span>
              </h2>
              <p className="text-xs text-kin-muted">
                Manage external tools, database connections, and API servers for your autonomous workforce
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button type="button" aria-label="Open MCP Apps" onClick={() => setIsMcpAppOpen(true)}
              disabled={!availableConnectors.length}
              className="px-3 py-1.5 rounded-lg border border-kin-border text-xs font-semibold text-kin-text hover:bg-kin-cardHover disabled:opacity-50">
              MCP Apps
            </button>
            <button
              type="button"
              onClick={() => setConnectorsModalOpen(false)}
              className="p-1.5 rounded-lg hover:bg-kin-cardHover text-kin-muted hover:text-kin-text transition cursor-pointer"
              title="Close (Esc)"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-6 bg-kin-surface">
          <ConnectorsManager embeddedInModal showMcpAppsAction={false} />
        </div>
      </div>
      {isMcpAppOpen && <McpAppPreviewDialog connectors={availableConnectors} onClose={() => setIsMcpAppOpen(false)} />}
    </div>
  );
};
