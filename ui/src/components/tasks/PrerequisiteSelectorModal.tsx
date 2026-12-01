import React, { useState, useEffect } from 'react';
import { X, GitCommit, Check, AlertTriangle } from 'lucide-react';
import { TaskItem } from '../../store/kinStore.js';

/**
 * Checks whether adding candidateDepId as a prerequisite to taskId would introduce a circular dependency cycle.
 * Traverses candidateDepId's existing dependency chain via BFS. If taskId is reachable from candidateDepId,
 * adding taskId -> candidateDepId would close the loop.
 *
 * @param taskId The task to which a prerequisite is being added
 * @param candidateDepId The candidate prerequisite task
 * @param allTasks Array of all tasks in the project/system
 * @returns true if adding candidateDepId would create a cycle, false otherwise
 */
export function wouldCreateCycle(
  taskId: string,
  candidateDepId: string,
  allTasks: Array<{ id: string; dependsOnTaskIds?: string[] }>
): boolean {
  if (!taskId || !candidateDepId) return false;
  // Direct self-dependency
  if (taskId === candidateDepId) return true;

  const taskMap = new Map<string, string[]>();
  for (const t of allTasks) {
    taskMap.set(t.id, t.dependsOnTaskIds || []);
  }

  // BFS starting from candidateDepId
  const queue: string[] = [candidateDepId];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === taskId) {
      return true; // Cycle detected
    }
    if (visited.has(current)) continue;
    visited.add(current);

    const deps = taskMap.get(current) || [];
    for (const dep of deps) {
      if (!visited.has(dep)) {
        queue.push(dep);
      }
    }
  }

  return false;
}

export interface PrerequisiteSelectorModalProps {
  isOpen: boolean;
  onClose: () => void;
  task: TaskItem;
  allTasks: TaskItem[];
  onSave: (taskId: string, newPrerequisiteIds: string[]) => Promise<void> | void;
}

export const PrerequisiteSelectorModal: React.FC<PrerequisiteSelectorModalProps> = ({
  isOpen,
  onClose,
  task,
  allTasks,
  onSave,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>(task.dependsOnTaskIds || []);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setSelectedIds(task.dependsOnTaskIds || []);
    }
  }, [task.id, task.dependsOnTaskIds, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const candidateTasks = allTasks.filter((t) => t.id !== task.id);

  const toggleDep = (candidateId: string) => {
    if (selectedIds.includes(candidateId)) {
      setSelectedIds(selectedIds.filter((id) => id !== candidateId));
    } else {
      if (!wouldCreateCycle(task.id, candidateId, allTasks)) {
        setSelectedIds([...selectedIds, candidateId]);
      }
    }
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      await onSave(task.id, selectedIds);
      onClose();
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="prereq-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fadeIn"
    >
      <div className="bg-kin-surface border border-kin-border rounded-xl w-full max-w-lg shadow-2xl overflow-hidden font-sans text-xs">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-4 py-3 bg-kin-card border-b border-kin-border">
          <div className="flex items-center space-x-2">
            <GitCommit className="w-4 h-4 text-blue-500" />
            <h2 id="prereq-modal-title" className="font-bold text-sm text-kin-text truncate">
              Manage Prerequisites: {task.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-kin-muted hover:text-kin-text transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Content */}
        <div className="p-4 space-y-3">
          <p className="text-kin-muted text-xs">
            Select prerequisite tasks that must complete before this task can become <strong>Ready</strong>. Cycles are automatically detected and blocked.
          </p>

          <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
            {candidateTasks.length === 0 ? (
              <div className="p-4 text-center text-kin-muted italic font-mono text-xs">
                No other tasks in this project.
              </div>
            ) : (
              candidateTasks.map((candidate) => {
                const isSelected = selectedIds.includes(candidate.id);
                const causesCycle = !isSelected && wouldCreateCycle(task.id, candidate.id, allTasks);

                return (
                  <div
                    key={candidate.id}
                    onClick={() => !causesCycle && toggleDep(candidate.id)}
                    className={`flex items-center justify-between p-2.5 rounded-lg border transition-all ${
                      causesCycle
                        ? 'opacity-40 bg-kin-card border-kin-border cursor-not-allowed'
                        : isSelected
                        ? 'bg-blue-500/10 border-blue-500/50 cursor-pointer'
                        : 'bg-kin-card border-kin-border hover:border-kin-accent/50 cursor-pointer'
                    }`}
                  >
                    <div className="flex items-center space-x-2.5 min-w-0 pr-2">
                      <div
                        className={`w-4 h-4 rounded flex items-center justify-center border shrink-0 ${
                          isSelected
                            ? 'bg-blue-600 border-blue-600 text-white'
                            : 'border-kin-border'
                        }`}
                      >
                        {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                      </div>
                      <div className="min-w-0">
                        <div className="font-semibold text-kin-text truncate">
                          {candidate.title}
                        </div>
                        <div className="text-[10px] text-kin-muted font-mono">
                          Status: <span className="uppercase">{candidate.status}</span>
                        </div>
                      </div>
                    </div>

                    {causesCycle ? (
                      <span className="flex items-center space-x-1 text-[10px] text-amber-600 dark:text-amber-400 font-mono shrink-0">
                        <AlertTriangle className="w-3 h-3" />
                        <span>Cycle Detected</span>
                      </span>
                    ) : isSelected ? (
                      <span className="text-[10px] text-blue-600 dark:text-blue-400 font-bold shrink-0">
                        Prerequisite
                      </span>
                    ) : (
                      <span className="text-[10px] text-kin-muted shrink-0">Click to add</span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="flex items-center justify-between px-4 py-3 bg-kin-card border-t border-kin-border">
          <div className="text-[11px] text-kin-muted font-mono">
            Selected prerequisites: <strong>{selectedIds.length}</strong>
          </div>
          <div className="flex items-center space-x-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded bg-kin-surface hover:bg-kin-cardHover border border-kin-border text-kin-text transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isSaving}
              onClick={handleSave}
              className="px-4 py-1.5 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold transition cursor-pointer shadow-xs"
            >
              {isSaving ? 'Saving...' : 'Save Prerequisites'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
