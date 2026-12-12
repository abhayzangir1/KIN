import React, { useState, useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useKinStore } from '../../store/kinStore.js';
import { Sidebar } from '../Sidebar.js';
import { CenterView } from '../CenterView.js';
import { AgentInspector } from '../AgentInspector.js';
import { ArtifactSidePane } from '../ArtifactSidePane.js';
import { ErrorBoundary } from '../ErrorBoundary.js';

interface WorkbenchLayoutProps {
  isCompact?: boolean;
}

export const WorkbenchLayout: React.FC<WorkbenchLayoutProps> = ({ isCompact = false }) => {
  const {
    sidebarWidth,
    inspectorWidth,
    setSidebarWidth,
    setInspectorWidth,
    isInspectorOpen,
    activeProjectId,
  } = useKinStore(
    useShallow((s) => ({
      sidebarWidth: s.sidebarWidth,
      inspectorWidth: s.inspectorWidth,
      setSidebarWidth: s.setSidebarWidth,
      setInspectorWidth: s.setInspectorWidth,
      isInspectorOpen: s.isInspectorOpen,
      activeProjectId: s.activeProjectId,
    }))
  );

  const [isDraggingLeft, setIsDraggingLeft] = useState(false);
  const [isDraggingRight, setIsDraggingRight] = useState(false);
  const [isArtifactPaneOpen, setIsArtifactPaneOpen] = useState(false);

  // Restore and persist widths in localStorage
  useEffect(() => {
    if (typeof localStorage === 'undefined') return;
    try {
      const savedSidebar = localStorage.getItem(`kin_sidebar_width_${activeProjectId || 'default'}`);
      if (savedSidebar !== null) {
        const val = parseInt(savedSidebar, 10);
        if (!isNaN(val) && (val === 0 || (val >= 180 && val <= 480))) {
          setSidebarWidth(val);
        }
      }
      const savedInspector = localStorage.getItem(`kin_inspector_width_${activeProjectId || 'default'}`);
      if (savedInspector !== null) {
        const val = parseInt(savedInspector, 10);
        if (!isNaN(val) && val >= 280 && val <= 720) {
          setInspectorWidth(val);
        }
      }
    } catch {
      // Ignored
    }
  }, [activeProjectId, setSidebarWidth, setInspectorWidth]);

  // Window mousemove / mouseup drag listeners
  const latestLeftWidth = useRef(sidebarWidth);
  const latestRightWidth = useRef(inspectorWidth);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isDraggingLeft) {
        const newWidth = Math.max(180, Math.min(480, e.clientX));
        latestLeftWidth.current = newWidth;
        setSidebarWidth(newWidth);
      }
      if (isDraggingRight) {
        const newWidth = Math.max(280, Math.min(720, window.innerWidth - e.clientX));
        latestRightWidth.current = newWidth;
        setInspectorWidth(newWidth);
      }
    };

    const handleMouseUp = () => {
      if (typeof localStorage !== 'undefined') {
        if (isDraggingLeft) {
          try {
            localStorage.setItem(`kin_sidebar_width_${activeProjectId || 'default'}`, String(latestLeftWidth.current));
          } catch {}
        }
        if (isDraggingRight) {
          try {
            localStorage.setItem(`kin_inspector_width_${activeProjectId || 'default'}`, String(latestRightWidth.current));
          } catch {}
        }
      }
      setIsDraggingLeft(false);
      setIsDraggingRight(false);
    };

    if (isDraggingLeft || isDraggingRight) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDraggingLeft, isDraggingRight, activeProjectId, setSidebarWidth, setInspectorWidth]);

  return (
    <div className="flex flex-1 overflow-hidden min-h-0 relative select-none">
      {/* Pane 1 & 2: Navigation, Channels & Specialist Coworkers */}
      {sidebarWidth > 0 && (
        <>
          <ErrorBoundary name="Sidebar Channels & Coworkers">
            <Sidebar />
          </ErrorBoundary>

          {/* Left Resizable Divider Handle */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize navigation sidebar"
            onMouseDown={(e) => {
              e.preventDefault();
              setIsDraggingLeft(true);
            }}
            onDoubleClick={() => {
              setSidebarWidth(260);
              if (typeof localStorage !== 'undefined') {
                try {
                  localStorage.setItem(`kin_sidebar_width_${activeProjectId || 'default'}`, '260');
                } catch {}
              }
            }}
            className={`relative w-1 hover:w-1.5 cursor-col-resize z-20 shrink-0 transition-all duration-150 select-none group flex items-center justify-center ${
              isDraggingLeft
                ? 'bg-emerald-400 w-1.5 shadow-[0_0_8px_#34d399]'
                : 'bg-kin-border hover:bg-emerald-500/80'
            }`}
            title="Drag to resize sidebar (Double-click to reset)"
          >
            <div className="absolute inset-y-0 -left-1.5 -right-1.5 w-4 cursor-col-resize" />
          </div>
        </>
      )}

      {/* Pane 3: Central Execution Canvas & Timeline */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0 relative">
        {!isArtifactPaneOpen && (
          <div className="flex shrink-0 justify-end border-b border-kin-border bg-kin-surface px-4 py-1.5">
            <button
              type="button"
              onClick={() => setIsArtifactPaneOpen(true)}
              className="px-3 py-1 rounded-full border border-kin-border text-xs font-semibold text-cyan-400 hover:bg-kin-cardHover cursor-pointer"
              title="Open Artifacts & Review Pane"
            >
              Artifacts
            </button>
          </div>
        )}
        <ErrorBoundary name="Central Execution Workspace">
          <CenterView />
        </ErrorBoundary>
      </div>

      {/* Pane 4: Right Inspector & Telemetry */}
      {isInspectorOpen && !isCompact && (
        <>
          {/* Right Resizable Divider Handle */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize inspector panel"
            onMouseDown={(e) => {
              e.preventDefault();
              setIsDraggingRight(true);
            }}
            onDoubleClick={() => {
              setInspectorWidth(390);
              if (typeof localStorage !== 'undefined') {
                try {
                  localStorage.setItem(`kin_inspector_width_${activeProjectId || 'default'}`, '390');
                } catch {}
              }
            }}
            className={`relative w-1 hover:w-1.5 cursor-col-resize z-20 shrink-0 transition-all duration-150 select-none group flex items-center justify-center ${
              isDraggingRight
                ? 'bg-blue-400 w-1.5 shadow-[0_0_8px_#60a5fa]'
                : 'bg-kin-border hover:bg-blue-500/80'
            }`}
            title="Drag to resize inspector (Double-click to reset)"
          >
            <div className="absolute inset-y-0 -left-1.5 -right-1.5 w-4 cursor-col-resize" />
          </div>

          <ErrorBoundary name="Agent Inspector & Diagnostics">
            <AgentInspector />
          </ErrorBoundary>
        </>
      )}

      {/* Pane 5: Artifact Review Side Pane */}
      <ErrorBoundary name="Artifact Side Pane">
        <ArtifactSidePane isOpen={isArtifactPaneOpen} onClose={() => setIsArtifactPaneOpen(false)} />
      </ErrorBoundary>
    </div>
  );
};
