import React from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useKinStore, isAgentAvailable } from '../store/kinStore.js';
import { Folder, Hash, Plus, MessageSquare, UserPlus, Settings, Target, CheckCircle2, PlayCircle, AlertCircle, Clock, Scale, Trash2, Users, ShieldAlert, Edit2, ChevronDown, ChevronRight, GitCommit } from 'lucide-react';

export const Sidebar: React.FC = () => {
  const {
    activeProject,
    channels,
    activeChannelId,
    setActiveChannel,
    deleteChannel,
    agents,
    ollamaStatus,
    credentials,
    availableModels,
    selectedAgentId,
    setSelectedAgentId,
    setCreateChannelModalOpen,
    setAddAgentModalOpen,
    openAgentSettings,
    openSettingsModal,
    setWorkforceModalOpen,
    goals,
    tasks,
    deleteGoal,
    deleteTask,
    updateTaskStatus,
    setNewGoalModalOpen,
    decisions,
    setDecisionsModalOpen,
    schedules,
    sidebarWidth,
    setSettingsModalOpen,
    autonomyMode,
    activeMainView,
    setActiveMainView,
    addToast,
  } = useKinStore(
    useShallow((s) => ({
      activeProject: s.activeProject,
      channels: s.channels,
      activeChannelId: s.activeChannelId,
      setActiveChannel: s.setActiveChannel,
      deleteChannel: s.deleteChannel,
      agents: s.agents,
      ollamaStatus: s.ollamaStatus,
      credentials: s.credentials,
      availableModels: s.availableModels,
      selectedAgentId: s.selectedAgentId,
      setSelectedAgentId: s.setSelectedAgentId,
      setCreateChannelModalOpen: s.setCreateChannelModalOpen,
      setAddAgentModalOpen: s.setAddAgentModalOpen,
      openAgentSettings: s.openAgentSettings,
      openSettingsModal: s.openSettingsModal,
      setWorkforceModalOpen: s.setWorkforceModalOpen,
      goals: s.goals,
      tasks: s.tasks,
      deleteGoal: s.deleteGoal,
      deleteTask: s.deleteTask,
      updateTaskStatus: s.updateTaskStatus,
      setNewGoalModalOpen: s.setNewGoalModalOpen,
      decisions: s.decisions,
      setDecisionsModalOpen: s.setDecisionsModalOpen,
      schedules: s.schedules,
      sidebarWidth: s.sidebarWidth,
      setSettingsModalOpen: s.setSettingsModalOpen,
      autonomyMode: s.autonomyMode,
      activeMainView: s.activeMainView,
      setActiveMainView: s.setActiveMainView,
      addToast: s.addToast,
    }))
  );

  const [confirmDeleteChannelId, setConfirmDeleteChannelId] = React.useState<string | null>(null);
  const [confirmDeleteGoalId, setConfirmDeleteGoalId] = React.useState<string | null>(null);
  const [isGoalsOpen, setIsGoalsOpen] = React.useState(true);
  const [isCoworkerDmsOpen, setIsCoworkerDmsOpen] = React.useState(false);

  const handleSelectDm = (agentId: string) => {
    setSelectedAgentId(agentId);
    setActiveChannel(`dm-${agentId}`);
    setActiveMainView('chat');
  };

  const uniqueGoals = React.useMemo(() => {
    const seen = new Set<string>();
    const list = [...goals].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return list.filter((g) => {
      const key = g.title.toLowerCase().trim();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [goals]);

  const availableAgents = React.useMemo(() => {
    return agents.filter((ag) =>
      isAgentAvailable(ag, ollamaStatus, credentials, availableModels)
    );
  }, [agents, ollamaStatus, credentials, availableModels]);

  const standardChannels = React.useMemo(() => {
    return channels.filter((c) => c.channelType !== 'direct_message' && !c.isPrivate && !c.id.startsWith('dm-'));
  }, [channels]);

  const coworkerDms = React.useMemo(() => {
    return channels.filter((c) => {
      if (c.channelType === 'direct_message' || c.isPrivate) {
        if (c.id.startsWith('dm-') && c.id.replace(/^dm-/, '').split('-agent-').length > 1) return true;
        if (c.memberIds && c.memberIds.length >= 2) return true;
        if (c.id.startsWith('dm-') && c.id.replace(/^dm-/, '').includes('-') && !agents.some((a) => `dm-${a.id}` === c.id)) return true;
      }
      return false;
    });
  }, [channels, agents]);

  if (sidebarWidth <= 0) return null;

  return (
    <aside
      style={{ width: `${sidebarWidth}px` }}
      className="shrink-0 bg-kin-surface border-r border-kin-border flex flex-col h-full text-xs select-none"
    >
      {/* Active Project Header */}
      <div className="p-3 border-b border-kin-border flex items-center justify-between text-kin-text font-semibold">
        <div className="flex items-center space-x-2 truncate">
          <Folder className="w-4 h-4 text-emerald-400 shrink-0" />
          <span className="truncate">{activeProject?.name || 'KIN'}</span>
        </div>
        <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-kin-card text-kin-muted border border-kin-border">
          {availableAgents.length} {availableAgents.length === 1 ? 'agent' : 'agents'}
        </span>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-4">
        {/* CHANNELS SECTION */}
        <div className="space-y-1">
          <div className="flex items-center justify-between px-2 text-[10px] uppercase font-bold tracking-wider text-kin-muted">
            <div className="flex items-center space-x-1">
              <Hash className="w-3 h-3 text-kin-muted" />
              <span>Channels</span>
            </div>
            <button
              onClick={() => setCreateChannelModalOpen(true)}
              className="p-0.5 rounded hover:bg-kin-card text-kin-muted hover:text-emerald-500 transition cursor-pointer"
              title="Create New Channel"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="space-y-0.5">
            {standardChannels.map((chan) => {
              const isActive = chan.id === activeChannelId;
              return (
                <div
                  key={chan.id}
                  className={`w-full flex items-center justify-between px-3 py-1.5 rounded-lg transition group relative ${
                    isActive
                      ? 'bg-emerald-500/15 text-emerald-500 font-semibold border border-emerald-500/30 shadow-xs pl-4 before:absolute before:left-1.5 before:top-2 before:bottom-2 before:w-1 before:rounded-full before:bg-emerald-500'
                      : 'text-kin-muted hover:bg-kin-card hover:text-kin-text'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setActiveChannel(chan.id);
                      setActiveMainView('chat');
                    }}
                    className="flex items-center space-x-2 truncate flex-1 min-w-0 text-left cursor-pointer mr-1"
                    title={`Open channel #${chan.name}`}
                  >
                    <span className="text-emerald-500 font-mono font-bold">#</span>
                    <span className="truncate">{chan.name}</span>
                  </button>
                  <div className="flex items-center space-x-1.5 shrink-0">
                    {chan.unreadCount > 0 && !isActive && (
                      <span className="px-1.5 py-0.2 rounded-full bg-emerald-500 text-white font-bold text-[9px] shadow-xs">
                        {chan.unreadCount}
                      </span>
                    )}
                    {chan.memberIds && (
                      <span className="text-[9px] text-kin-muted">
                        {chan.memberIds.length}
                      </span>
                    )}
                    {!chan.isGeneral && chan.name.toLowerCase() !== 'general' && chan.id !== 'chan-general' && (
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (confirmDeleteChannelId === chan.id) {
                            const res = await deleteChannel(chan.id);
                            if (!res?.success) {
                              addToast(res?.error || 'Failed to delete channel', 'error');
                            }
                            setConfirmDeleteChannelId(null);
                          } else {
                            setConfirmDeleteChannelId(chan.id);
                            setTimeout(() => {
                              setConfirmDeleteChannelId((cur) => (cur === chan.id ? null : cur));
                            }, 3500);
                          }
                        }}
                        className={`p-0.5 rounded transition cursor-pointer ${
                          confirmDeleteChannelId === chan.id
                            ? 'bg-red-500 text-white opacity-100 px-1 text-[9px] font-bold shadow-xs'
                            : 'opacity-0 group-hover:opacity-100 hover:bg-red-500/20 text-kin-muted hover:text-red-500'
                        }`}
                        title={confirmDeleteChannelId === chan.id ? `Click again to confirm deleting #${chan.name}` : `Delete channel #${chan.name}`}
                      >
                        {confirmDeleteChannelId === chan.id ? 'Delete?' : <Trash2 className="w-3 h-3" />}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* DIRECT MESSAGES SECTION */}
        <div className="space-y-1">
          <div className="flex items-center justify-between px-2 text-[10px] uppercase font-bold tracking-wider text-kin-muted">
            <div className="flex items-center space-x-1">
              <MessageSquare className="w-3 h-3 text-kin-muted" />
              <span>Direct Messages</span>
            </div>
            <button
              onClick={() => setAddAgentModalOpen(true)}
              className="p-0.5 rounded hover:bg-kin-card text-kin-muted hover:text-blue-500 transition cursor-pointer"
              title="Hire New Specialist for Project"
            >
              <UserPlus className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="space-y-0.5">
            {availableAgents.length > 0 ? (
              availableAgents.map((agent) => {
                const isDmActive = activeChannelId === `dm-${agent.id}`;
                const isSelected = selectedAgentId === agent.id;
                const isThinking = agent.status === 'thinking' || agent.status === 'working';

                return (
                  <div
                    key={agent.id}
                    className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg transition relative group ${
                      isDmActive
                        ? 'bg-blue-500/15 border border-blue-500/40 text-blue-500 font-semibold shadow-xs pl-3.5 before:absolute before:left-1.5 before:top-2 before:bottom-2 before:w-1 before:rounded-full before:bg-blue-500'
                        : isSelected
                        ? 'bg-kin-card text-kin-text font-medium'
                        : 'text-kin-muted hover:bg-kin-card hover:text-kin-text'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectDm(agent.id)}
                      className="flex items-center space-x-2 truncate flex-1 min-w-0 text-left cursor-pointer mr-1"
                      title={`Open 1-on-1 Direct Message with ${agent.displayName}`}
                    >
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          isThinking ? 'bg-amber-400 animate-pulse' : 'bg-emerald-500'
                        }`}
                      />
                      <span className="truncate text-xs font-medium">{agent.displayName}</span>
                    </button>

                    <div className="flex items-center space-x-1 shrink-0">
                      {/* Hover pencil button to open AgentSettingsModal */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openAgentSettings(agent.id);
                        }}
                        className="opacity-0 group-hover:opacity-100 p-1 rounded hover:bg-kin-card text-kin-muted hover:text-cyan-400 transition cursor-pointer"
                        title={`Configure instructions & settings for ${agent.displayName}`}
                      >
                        <Edit2 className="w-3 h-3" />
                      </button>

                      {agent.isOrchestrator ? (
                        <span className="text-[9px] uppercase px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 font-mono font-bold shrink-0">
                          Boss
                        </span>
                      ) : (
                        <span className="text-[9px] uppercase px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30 font-mono font-semibold shrink-0">
                          Specialist
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="p-2.5 rounded-lg bg-kin-card border border-kin-border text-center space-y-1.5">
                <div className="text-[11px] text-kin-muted font-medium">No Available Agents</div>
                <div className="text-[10px] text-kin-subtle">
                  {ollamaStatus.online
                    ? 'No installed models match configured agents'
                    : 'Ollama offline & no BYOK keys configured'}
                </div>
                <button
                  type="button"
                  onClick={() => setSettingsModalOpen(true)}
                  className="w-full py-1 rounded bg-kin-surface hover:bg-kin-surfaceHover border border-kin-border text-emerald-400 text-[10px] font-semibold transition cursor-pointer"
                >
                  Configure in Settings →
                </button>
              </div>
            )}
          </div>
        </div>

        {/* COWORKER DIRECT MESSAGES SECTION */}
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => setIsCoworkerDmsOpen((prev) => !prev)}
            className="w-full flex items-center justify-between px-2 text-[10px] uppercase font-bold tracking-wider text-kin-muted hover:text-kin-text cursor-pointer select-none transition"
          >
            <div className="flex items-center space-x-1">
              {isCoworkerDmsOpen ? <ChevronDown className="w-3 h-3 text-kin-muted" /> : <ChevronRight className="w-3 h-3 text-kin-muted" />}
              <Users className="w-3 h-3 text-kin-muted" />
              <span>Coworker Direct Messages</span>
            </div>
            <span className="text-[9px] font-mono text-kin-muted">
              {coworkerDms.length}
            </span>
          </button>

          {isCoworkerDmsOpen && (
            <div className="space-y-0.5">
              {coworkerDms.length > 0 ? (
                coworkerDms.map((dm) => {
                  const isActive = activeChannelId === dm.id;
                  const memberNames = (dm.memberIds || [])
                    .map((mId) => agents.find((a) => a.id === mId)?.displayName || mId)
                    .join(' ↔ ');
                  const displayLabel = memberNames || dm.name || dm.id;

                  return (
                    <button
                      key={dm.id}
                      onClick={() => {
                        setActiveChannel(dm.id);
                        setActiveMainView('chat');
                      }}
                      className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg transition cursor-pointer group ${
                        isActive
                          ? 'bg-indigo-500/15 border border-indigo-500/40 text-indigo-400 font-semibold shadow-xs'
                          : 'text-kin-muted hover:bg-kin-card hover:text-kin-text'
                      }`}
                      title={`Inspect Coworker DM: ${displayLabel}`}
                    >
                      <div className="flex items-center space-x-2 truncate">
                        <span className="w-2 h-2 rounded-full bg-indigo-500 shrink-0" />
                        <span className="truncate">{displayLabel}</span>
                      </div>

                      <div className="flex items-center space-x-1.5 shrink-0">
                        {dm.unreadCount > 0 && !isActive && (
                          <span className="px-1.5 py-0.2 rounded-full bg-indigo-500 text-white font-bold text-[9px]">
                            {dm.unreadCount}
                          </span>
                        )}
                        <span className="text-[9px] font-mono uppercase px-1 rounded bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                          Audit
                        </span>
                      </div>
                    </button>
                  );
                })
              ) : (
                <div className="px-2.5 py-1.5 text-[10px] text-kin-muted italic">
                  No active coworker direct messages
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* DOCKED WORKFORCE UTILITIES */}
      <div className="border-t border-kin-border p-2 space-y-1 bg-kin-surface/40 shrink-0 max-h-72 overflow-y-auto">
        {/* Direct Action: Tasks & Goals */}
        <div className="space-y-1">
          <div className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-kin-card text-kin-muted hover:text-kin-text transition select-none group">
            <button
              type="button"
              onClick={() => setIsGoalsOpen((prev) => !prev)}
              className="flex items-center space-x-2 truncate flex-1 text-left cursor-pointer"
              title={isGoalsOpen ? 'Collapse Tasks & Roadmap' : 'Expand Tasks & Roadmap'}
            >
              {isGoalsOpen ? <ChevronDown className="w-3.5 h-3.5 text-kin-muted" /> : <ChevronRight className="w-3.5 h-3.5 text-kin-muted" />}
              <Target className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
              <span className="text-xs font-medium truncate">Tasks & Roadmap</span>
            </button>
            <div className="flex items-center space-x-1 shrink-0">
              <span className="text-[9px] font-mono px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-500 font-semibold border border-emerald-500/20">
                {tasks.filter((t) => t.status === 'completed').length}/{tasks.length}
              </span>
              <button
                type="button"
                onClick={() => setActiveMainView(activeMainView === 'dag' ? 'chat' : 'dag')}
                className={`p-1 rounded hover:bg-kin-surface transition cursor-pointer ${
                  activeMainView === 'dag' ? 'text-blue-400 bg-blue-500/15' : 'text-kin-muted hover:text-blue-400'
                }`}
                title="Topological Task DAG View"
              >
                <GitCommit className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => setNewGoalModalOpen(true)}
                className="p-1 rounded hover:bg-kin-surface text-kin-muted hover:text-emerald-400 transition cursor-pointer"
                title="Create New Goal"
              >
                <Plus className="w-3 h-3" />
              </button>
            </div>
          </div>

          {isGoalsOpen && (
            <div className="space-y-2 max-h-80 overflow-y-auto pr-0.5 no-scrollbar">
            {uniqueGoals.map((goal) => {
              const goalTasks = tasks.filter((t) => t.goalId === goal.id);
              const completedCount = goalTasks.filter((t) => t.status === 'completed').length;
              const runningCount = goalTasks.filter((t) => t.status === 'running' || t.status === 'assigned').length;
              const reviewCount = goalTasks.filter((t) => t.status === 'review').length;
              const blockedCount = goalTasks.filter((t) => t.status === 'blocked').length;
              const backlogCount = goalTasks.filter((t) => t.status === 'backlog' || t.status === 'ready').length;
              const totalTasks = goalTasks.length || 1;

              return (
                <div key={goal.id} className="p-2.5 rounded-xl bg-kin-card hover:bg-kin-cardHover border border-kin-border transition space-y-2 shadow-xs group/goal">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-kin-text text-xs truncate flex-1 mr-2" title={goal.title}>
                      {goal.title}
                    </span>
                    <div className="flex items-center space-x-1.5 shrink-0">
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-500 font-bold border border-emerald-500/20">
                        {completedCount}/{goalTasks.length}
                      </span>
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (confirmDeleteGoalId === goal.id) {
                            const res = await deleteGoal(goal.id);
                            if (!res?.success) {
                              addToast(res?.error || 'Failed to delete goal', 'error');
                            }
                            setConfirmDeleteGoalId(null);
                          } else {
                            setConfirmDeleteGoalId(goal.id);
                            setTimeout(() => {
                              setConfirmDeleteGoalId((cur) => (cur === goal.id ? null : cur));
                            }, 3500);
                          }
                        }}
                        className={`p-0.5 rounded transition cursor-pointer ${
                          confirmDeleteGoalId === goal.id
                            ? 'bg-red-500 text-white opacity-100 px-1 text-[9px] font-bold shadow-xs'
                            : 'opacity-0 group-hover/goal:opacity-100 hover:bg-red-500/10 text-kin-muted hover:text-red-500'
                        }`}
                        title={confirmDeleteGoalId === goal.id ? `Click again to confirm deleting "${goal.title}"` : 'Delete Goal'}
                      >
                        {confirmDeleteGoalId === goal.id ? 'Delete?' : <Trash2 className="w-3 h-3" />}
                      </button>
                    </div>
                  </div>

                  {/* Multi-State Segmented Progress Bar */}
                  {goalTasks.length > 0 && (
                    <div
                      className="w-full bg-kin-surface h-1.5 rounded-full overflow-hidden flex border border-kin-border/50"
                      title={`Completed: ${completedCount}, Running: ${runningCount}, Review: ${reviewCount}, Blocked: ${blockedCount}, Backlog: ${backlogCount}`}
                    >
                      {completedCount > 0 && (
                        <div
                          className="bg-emerald-500 h-full transition-all"
                          style={{ width: `${(completedCount / totalTasks) * 100}%` }}
                        />
                      )}
                      {runningCount > 0 && (
                        <div
                          className="bg-blue-500 h-full transition-all"
                          style={{ width: `${(runningCount / totalTasks) * 100}%` }}
                        />
                      )}
                      {reviewCount > 0 && (
                        <div
                          className="bg-purple-500 h-full transition-all"
                          style={{ width: `${(reviewCount / totalTasks) * 100}%` }}
                        />
                      )}
                      {blockedCount > 0 && (
                        <div
                          className="bg-amber-500 h-full transition-all"
                          style={{ width: `${(blockedCount / totalTasks) * 100}%` }}
                        />
                      )}
                      {backlogCount > 0 && (
                        <div
                          className="bg-kin-border h-full transition-all"
                          style={{ width: `${(backlogCount / totalTasks) * 100}%` }}
                        />
                      )}
                    </div>
                  )}

                  <div className="space-y-1">
                    {goalTasks.map((task) => {
                      const nextStatus: Record<string, 'ready' | 'running' | 'completed'> = {
                        ready: 'completed',
                        running: 'completed',
                        review: 'completed',
                        blocked: 'ready',
                        backlog: 'ready',
                        completed: 'ready',
                        failed: 'ready',
                        cancelled: 'ready',
                      };

                      return (
                        <div
                          key={task.id}
                          className="flex items-center justify-between px-2 py-1 rounded-lg bg-kin-surface border border-kin-border hover:border-kin-border/80 group/task text-[11px] transition"
                        >
                          <div className="flex items-center space-x-2 truncate flex-1 mr-1">
                            <button
                              onClick={async () => {
                                const res = await updateTaskStatus(task.id, nextStatus[task.status] || 'ready');
                                if (!res?.success) {
                                  addToast(res?.error || 'Failed to update task status', 'error');
                                }
                              }}
                              className="shrink-0 hover:scale-110 transition cursor-pointer"
                              title={`Status: ${task.status}${task.status === 'review' ? ' (Awaiting operator sign-off - Click to approve)' : ' (Click to advance)'}`}
                            >
                              {task.status === 'completed' ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                              ) : task.status === 'running' ? (
                                <PlayCircle className="w-3.5 h-3.5 text-blue-500 animate-pulse" />
                              ) : task.status === 'review' ? (
                                <ShieldAlert className="w-3.5 h-3.5 text-purple-400 animate-pulse" />
                              ) : task.status === 'failed' ? (
                                <AlertCircle className="w-3.5 h-3.5 text-red-500" />
                              ) : (
                                <Clock className="w-3.5 h-3.5 text-amber-500" />
                              )}
                            </button>
                            <span
                              className={`truncate text-[11px] ${
                                task.status === 'completed'
                                  ? 'line-through text-kin-muted'
                                  : task.status === 'running'
                                  ? 'text-blue-500 font-medium'
                                  : task.status === 'review'
                                  ? 'text-purple-400 font-medium'
                                  : 'text-kin-text'
                              }`}
                              title={task.title}
                            >
                              {task.title}
                            </span>
                          </div>

                          <div className="flex items-center space-x-1 shrink-0">
                            <span
                              className={`text-[8px] font-mono uppercase px-1.5 py-0.5 rounded font-semibold ${
                                task.status === 'completed'
                                  ? 'bg-emerald-500/10 text-emerald-500'
                                  : task.status === 'running'
                                  ? 'bg-blue-500/10 text-blue-500'
                                  : task.status === 'review'
                                  ? 'bg-purple-500/15 text-purple-400 border border-purple-500/30'
                                  : 'bg-kin-card text-kin-muted border border-kin-border/50'
                              }`}
                            >
                              {task.status}
                            </span>
                            <button
                              onClick={async () => {
                                const res = await deleteTask(task.id);
                                if (!res?.success) {
                                  addToast(res?.error || 'Failed to delete task', 'error');
                                }
                              }}
                              className="opacity-0 group-hover/task:opacity-100 p-0.5 rounded hover:bg-red-500/10 text-kin-muted hover:text-red-500 transition cursor-pointer"
                              title="Delete Task"
                            >
                              <Trash2 className="w-2.5 h-2.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {goals.length === 0 && (
              <div className="text-[11px] text-kin-muted text-center py-3 italic">
                No active goals in project
              </div>
            )}
          </div>
          )}
        </div>

        {/* Direct Action: Decisions */}
        <div className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg hover:bg-kin-card text-kin-muted hover:text-kin-text transition group">
          <button
            type="button"
            onClick={() => setDecisionsModalOpen(true)}
            className="flex items-center space-x-2 truncate flex-1 text-left cursor-pointer"
            title="Open Architectural Decisions"
          >
            <Scale className="w-3.5 h-3.5 text-amber-500 shrink-0" />
            <span className="text-xs font-medium truncate">Decisions</span>
          </button>
          <div className="flex items-center space-x-1 shrink-0">
            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded-md bg-amber-500/10 text-amber-500 font-semibold border border-amber-500/20">
              {decisions.length}
            </span>
            <button
              type="button"
              onClick={() => setDecisionsModalOpen(true)}
              className="p-1 rounded hover:bg-kin-surface text-kin-muted hover:text-amber-400 transition cursor-pointer"
              title="Add Decision Record"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* Direct Action: Automations */}
        <button
          type="button"
          onClick={() => setActiveMainView('automations')}
          className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg transition group cursor-pointer ${
            activeMainView === 'automations'
              ? 'bg-cyan-500/15 text-cyan-400 font-semibold border border-cyan-500/30'
              : 'text-kin-muted hover:bg-kin-card hover:text-kin-text'
          }`}
          title="Open Automations & Routines"
        >
          <div className="flex items-center space-x-2 truncate">
            <Clock className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span className="text-xs font-medium truncate">Automations</span>
          </div>
          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded-md bg-cyan-500/10 text-cyan-400 font-semibold border border-cyan-500/20">
            {schedules.filter((s) => s.status === 'active').length} active
          </span>
        </button>

        {/* Direct Action: Team Workforce */}
        <button
          type="button"
          onClick={() => setWorkforceModalOpen(true)}
          className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-kin-muted hover:bg-kin-card hover:text-kin-text transition group cursor-pointer"
          title="Open Team Workforce & Specialist Registry"
        >
          <div className="flex items-center space-x-2 truncate">
            <Users className="w-3.5 h-3.5 text-blue-400 shrink-0" />
            <span className="text-xs font-medium truncate">Team & Agents</span>
          </div>
          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded-md bg-blue-500/10 text-blue-400 font-semibold border border-blue-500/20">
            {agents.length}
          </span>
        </button>
      </div>

      {/* Bottom Settings & Preferences Bar */}
      <div className="p-2.5 border-t border-kin-border bg-kin-surface shrink-0">
        <button
          onClick={() => openSettingsModal('general')}
          className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-kin-card hover:bg-kin-cardHover text-kin-text border border-kin-border transition group cursor-pointer"
          title="Open System Settings & Preferences"
        >
          <div className="flex items-center space-x-2 truncate">
            <Settings className="w-4 h-4 text-kin-muted group-hover:text-kin-text group-hover:rotate-45 transition-transform duration-300 shrink-0" />
            <span className="font-semibold text-xs truncate">Settings</span>
          </div>
          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 shrink-0 font-medium">
            {autonomyMode}
          </span>
        </button>
      </div>
    </aside>
  );
};
