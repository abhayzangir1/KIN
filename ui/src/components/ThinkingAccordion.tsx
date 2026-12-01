import React, { useState, useEffect } from 'react';
import { Brain, ChevronDown, ChevronRight, Sparkles, Copy, Check } from 'lucide-react';

interface ThinkingAccordionProps {
  thinking: string;
  isStreaming?: boolean;
  initialExpanded?: boolean;
}

export const ThinkingAccordion: React.FC<ThinkingAccordionProps> = ({
  thinking,
  isStreaming = false,
  initialExpanded = false,
}) => {
  const [isExpanded, setIsExpanded] = useState(initialExpanded || isStreaming);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [copied, setCopied] = useState(false);

  // Live timer while streaming reasoning
  useEffect(() => {
    if (!isStreaming) return;
    const start = Date.now();
    const timer = setInterval(() => {
      setElapsedSeconds(Math.max(1, Math.round((Date.now() - start) / 1000)));
    }, 500);
    return () => clearInterval(timer);
  }, [isStreaming]);

  // When streaming finishes, keep the final duration visible
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    navigator.clipboard
      .writeText(thinking)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {});
  };

  if (!thinking && !isStreaming) return null;

  return (
    <div className="my-2 rounded-xl border border-indigo-500/30 bg-kin-surface/85 backdrop-blur-md overflow-hidden shadow-xs text-xs transition-all">
      {/* Accordion Toggle Header */}
      <button
        type="button"
        onClick={() => setIsExpanded(!isExpanded)}
        className="w-full px-3.5 py-2 flex items-center justify-between bg-kin-card/80 hover:bg-kin-cardHover text-indigo-600 dark:text-indigo-400 font-mono text-[11px] transition cursor-pointer select-none"
      >
        <div className="flex items-center space-x-2">
          <div className="relative">
            <Brain className={`w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400 ${isStreaming ? 'animate-pulse' : ''}`} />
            {isStreaming && (
              <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-cyan-400 rounded-full animate-ping" />
            )}
          </div>
          <span className="font-semibold text-kin-text">
            {isStreaming ? 'Reasoning Engine Active' : 'Internal Chain-of-Thought'}
          </span>
          <span className="px-1.5 py-0.2 rounded bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px] border border-indigo-500/30">
            {isStreaming ? `${elapsedSeconds}s thinking...` : 'Complete'}
          </span>
        </div>

        <div className="flex items-center space-x-2">
          {isExpanded && thinking && (
            <button
              type="button"
              onClick={handleCopy}
              className="px-1.5 py-0.5 rounded hover:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 text-[10px] flex items-center space-x-1"
              title="Copy reasoning trace"
            >
              {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
          )}
          {isExpanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-indigo-400" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-indigo-400" />
          )}
        </div>
      </button>

      {/* Expanded Reasoning Body */}
      {isExpanded && (
        <div className="p-3 bg-kin-bg/80 border-t border-kin-border max-h-64 overflow-y-auto space-y-1.5 font-mono text-[11px] text-kin-muted leading-relaxed whitespace-pre-wrap select-text">
          {thinking || (
            <span className="italic text-kin-subtle flex items-center space-x-1.5">
              <Sparkles className="w-3 h-3 text-cyan-400 animate-spin" />
              <span>Synthesizing multi-agent plan and verifying constraints...</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
};
