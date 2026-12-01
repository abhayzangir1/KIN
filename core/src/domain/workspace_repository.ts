import { KinDatabase, safeJsonParseObject } from '../storage/db.js';
import { Workspace, Project, Channel } from './types.js';

export class WorkspaceRepository {
  private db: KinDatabase;

  constructor(db: KinDatabase) {
    this.db = db;
  }

  public createWorkspace(ws: Workspace): void {
    this.db.execute(
      `INSERT INTO workspaces (id, name, root_path, default_autonomy_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ws.id,
      ws.name,
      ws.rootPath ?? '',
      ws.defaultAutonomyMode || 'AUTO',
      ws.createdAt,
      ws.updatedAt
    );
  }

  public getWorkspace(id: string): Workspace | undefined {
    const row = this.db.queryOne<{
      id: string;
      name: string;
      root_path: string;
      default_autonomy_mode: string;
      created_at: number;
      updated_at: number;
    }>('SELECT * FROM workspaces WHERE id = ?', id);

    if (!row) return undefined;

    return {
      id: row.id,
      name: row.name,
      rootPath: row.root_path,
      defaultAutonomyMode: row.default_autonomy_mode as Workspace['defaultAutonomyMode'],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public createProject(project: Project): void {
    const ws = this.getWorkspace(project.workspaceId);
    if (!ws) {
      try {
        this.createWorkspace({
          id: project.workspaceId,
          name: 'Default Workspace',
          rootPath: '.',
          defaultAutonomyMode: 'AUTO',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      } catch (wsErr: unknown) {
        const message = wsErr instanceof Error ? wsErr.message : String(wsErr);
        console.warn('[KIN WORKSPACE REPO] Failed ensuring workspace before createProject:', message);
      }
    }
    try {
      this.db.execute(
        `INSERT INTO projects (id, workspace_id, name, repo_path, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        project.id,
        project.workspaceId,
        project.name,
        project.repoPath,
        JSON.stringify(project.settings ?? {}),
        project.createdAt,
        project.updatedAt ?? project.createdAt
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[KIN WORKSPACE REPO] Failed to insert project:', message);
      throw err;
    }
  }

  public updateProject(project: Project): void {
    this.db.execute(
      `UPDATE projects
       SET name = ?, repo_path = ?, settings_json = ?, updated_at = ?
       WHERE id = ?`,
      project.name,
      project.repoPath,
      JSON.stringify(project.settings ?? {}),
      project.updatedAt ?? Date.now(),
      project.id
    );
  }

  public getProject(id: string): Project | undefined {
    const row = this.db.queryOne<{
      id: string;
      workspace_id: string;
      name: string;
      repo_path: string;
      settings_json: string;
      created_at: number;
      updated_at: number;
    }>('SELECT * FROM projects WHERE id = ?', id);

    if (!row) return undefined;

    return {
      id: row.id,
      workspaceId: row.workspace_id,
      name: row.name,
      repoPath: row.repo_path,
      settings: safeJsonParseObject(row.settings_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public getProjects(workspaceId: string = 'ws-default'): Project[] {
    return this.listProjects(workspaceId);
  }

  public listProjects(workspaceId: string = 'ws-default'): Project[] {
    const rows = this.db.query<{
      id: string;
      workspace_id: string;
      name: string;
      repo_path: string;
      settings_json: string;
      created_at: number;
      updated_at: number;
    }>('SELECT * FROM projects WHERE workspace_id = ? ORDER BY created_at ASC', workspaceId);

    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      name: r.name,
      repoPath: r.repo_path,
      settings: safeJsonParseObject(r.settings_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public listAllProjects(): Project[] {
    const rows = this.db.query<{
      id: string;
      workspace_id: string;
      name: string;
      repo_path: string;
      settings_json: string;
      created_at: number;
      updated_at: number;
    }>('SELECT * FROM projects ORDER BY created_at ASC');

    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      name: r.name,
      repoPath: r.repo_path,
      settings: safeJsonParseObject(r.settings_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public deleteProject(projectId: string): void {
    this.db.execute('DELETE FROM projects WHERE id = ?', projectId);
  }

  public deleteChannel(channelId: string): void {
    this.db.transactionSync(() => {
      this.db.execute('DELETE FROM messages WHERE channel_id = ?', channelId);
      this.db.execute('DELETE FROM channel_members WHERE channel_id = ?', channelId);
      this.db.execute('DELETE FROM channels WHERE id = ?', channelId);
    });
  }

  public pruneEphemeralTestChannels(projectId: string): number {
    const rows = this.db.query<{ id: string }>(
      `SELECT id FROM channels WHERE project_id = ? AND (name LIKE 'stress-%' OR name LIKE 'audit-%' OR name LIKE 'chan-%' OR name LIKE 'test-%') AND id != 'chan-general'`,
      projectId
    );
    for (const r of rows) {
      this.deleteChannel(r.id);
    }
    return rows.length;
  }

  public createChannel(channel: Channel): void {
    const channelType = channel.channelType || (channel.isPrivate ? 'direct_message' : 'channel');
    this.db.execute(
      `INSERT OR IGNORE INTO channels (id, project_id, name, topic, is_private, channel_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      channel.id,
      channel.projectId,
      channel.name,
      channel.topic ?? null,
      channel.isPrivate ? 1 : 0,
      channelType,
      channel.createdAt
    );
  }

  public getChannel(id: string, projectId?: string): Channel | undefined {
    let row = this.db.queryOne<{
      id: string;
      project_id: string;
      name: string;
      topic: string | null;
      is_private: number;
      channel_type?: string | null;
      created_at: number;
    }>('SELECT * FROM channels WHERE id = ?', id);

    if (row && projectId && row.project_id !== projectId) {
      row = undefined;
    }

    if (!row) {
      const cleanName = id.replace(/^#/, '').trim();
      const nameQuery = projectId
        ? 'SELECT * FROM channels WHERE (name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE OR id = ? OR id = ?) AND project_id = ? LIMIT 1'
        : 'SELECT * FROM channels WHERE (name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE OR id = ? OR id = ?) LIMIT 1';
      const nameParams = projectId
        ? [cleanName, `#${cleanName}`, cleanName, `chan-${cleanName}`, projectId]
        : [cleanName, `#${cleanName}`, cleanName, `chan-${cleanName}`];

      row = this.db.queryOne<{
        id: string;
        project_id: string;
        name: string;
        topic: string | null;
        is_private: number;
        channel_type?: string | null;
        created_at: number;
      }>(nameQuery, ...nameParams);
    }

    if (!row) return undefined;

    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      topic: row.topic ?? undefined,
      isPrivate: row.is_private === 1,
      channelType: (row.channel_type as any) || (row.is_private === 1 ? 'direct_message' : 'channel'),
      participantIds: this.listChannelMemberIds(row.id),
      createdAt: row.created_at,
    };
  }

  public listChannels(projectId: string, includePrivate = false): Channel[] {
    const query = includePrivate
      ? 'SELECT * FROM channels WHERE project_id = ? ORDER BY created_at ASC'
      : 'SELECT * FROM channels WHERE project_id = ? AND is_private = 0 ORDER BY created_at ASC';
    const rows = this.db.query<{
      id: string;
      project_id: string;
      name: string;
      topic: string | null;
      is_private: number;
      channel_type?: string | null;
      created_at: number;
    }>(query, projectId);

    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      name: r.name,
      topic: r.topic ?? undefined,
      isPrivate: r.is_private === 1,
      channelType: (r.channel_type as any) || (r.is_private === 1 ? 'direct_message' : 'channel'),
      participantIds: this.listChannelMemberIds(r.id),
      createdAt: r.created_at,
    }));
  }

  public getOrCreateDirectMessageChannel(agentA: string, agentB: string, projectId: string): Channel {
    const [p1, p2] = [agentA, agentB].sort();
    const dmId = `dm-${p1}-${p2}`;
    const existing = this.getChannel(dmId, projectId) || this.getChannel(dmId);
    if (existing) {
      this.addChannelMember(existing.id, agentA, projectId);
      this.addChannelMember(existing.id, agentB, projectId);
      existing.participantIds = this.listChannelMemberIds(existing.id);
      return existing;
    }
    const now = Date.now();
    const channel: Channel = {
      id: dmId,
      projectId,
      name: `dm-${p1}-${p2}`,
      topic: `Private coworker direct message between ${agentA} and ${agentB}`,
      isPrivate: true,
      channelType: 'direct_message',
      participantIds: [agentA, agentB],
      createdAt: now,
    };
    this.createChannel(channel);
    this.addChannelMember(dmId, agentA, projectId);
    this.addChannelMember(dmId, agentB, projectId);
    channel.participantIds = this.listChannelMemberIds(dmId);
    return channel;
  }

  public addChannelMember(channelId: string, agentId: string, projectId?: string): void {
    let targetChanId = channelId;
    const chanExists = this.db.queryOne<{ id: string }>('SELECT id FROM channels WHERE id = ?', channelId);
    if (!chanExists) {
      const cleanName = channelId.replace(/^#/, '').trim();
      const byName = this.db.queryOne<{ id: string }>(
        'SELECT id FROM channels WHERE (name = ? COLLATE NOCASE OR name = ? COLLATE NOCASE OR id = ? OR id = ?) LIMIT 1',
        cleanName,
        `#${cleanName}`,
        cleanName,
        `chan-${cleanName}`
      );
      if (byName) {
        targetChanId = byName.id;
      } else {
        // Channel does not exist yet: dynamically auto-create channel to prevent foreign key errors
        let projId = 'proj-kin';
        const requestedProj = projectId
          ? this.db.queryOne<{ id: string }>('SELECT id FROM projects WHERE id = ?', projectId)
          : undefined;
        const anyProj = requestedProj
          ? requestedProj
          : this.db.queryOne<{ id: string }>('SELECT id FROM projects ORDER BY created_at ASC LIMIT 1');
        if (anyProj) {
          projId = anyProj.id;
        } else {
          const anyWs = this.db.queryOne<{ id: string }>('SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 1');
          let wsId = anyWs?.id;
          if (!wsId) {
            wsId = 'ws-default';
            try {
              this.db.execute(
                `INSERT OR IGNORE INTO workspaces (id, name, root_path, default_autonomy_mode, created_at, updated_at) VALUES (?, 'Default Workspace', '.', 'AUTO', ?, ?)`,
                wsId,
                Date.now(),
                Date.now()
              );
            } catch (wsErr: unknown) {
              const message = wsErr instanceof Error ? wsErr.message : String(wsErr);
              console.warn('[KIN WORKSPACE REPO] Failed ensuring workspace before auto-creating project:', message);
            }
          }
          try {
            this.db.execute(
              `INSERT OR IGNORE INTO projects (id, workspace_id, name, repo_path, settings_json, created_at, updated_at)
               VALUES (?, ?, 'Default Project', '.', '{}', ?, ?)`,
              projId,
              wsId,
              Date.now(),
              Date.now()
            );
          } catch (projErr: unknown) {
            const message = projErr instanceof Error ? projErr.message : String(projErr);
            console.warn('[KIN WORKSPACE REPO] Failed auto-creating default project:', message);
            throw projErr;
          }
        }

        const newChanId = cleanName.startsWith('chan-') ? cleanName : `chan-${cleanName}`;
        try {
          this.db.execute(
            `INSERT OR IGNORE INTO channels (id, project_id, name, topic, is_private, channel_type, created_at)
             VALUES (?, ?, ?, ?, 0, 'channel', ?)`,
            newChanId,
            projId,
            cleanName,
            `Workforce channel for #${cleanName}`,
            Date.now()
          );
          targetChanId = newChanId;
        } catch (err) {
          console.warn('[WORKSPACE REPO] Failed to auto-create channel for member:', err);
        }
      }
    }

    // Resolve agent identifier (handling @DisplayName or name vs ID)
    let targetAgentId = agentId;
    const agentExists = this.db.queryOne<{ id: string }>('SELECT id FROM agent_identities WHERE id = ?', agentId);
    if (!agentExists) {
      const cleanAgent = agentId.replace(/^@/, '').trim();
      const byAgentName = this.db.queryOne<{ id: string }>(
        'SELECT id FROM agent_identities WHERE (id = ? OR display_name = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE OR id = ?) LIMIT 1',
        cleanAgent,
        cleanAgent,
        `@${cleanAgent}`,
        `agent-${cleanAgent.toLowerCase()}`
      );
      if (byAgentName) {
        targetAgentId = byAgentName.id;
      }
    }

    // Check that both foreign key references actually exist before attempting insertion
    const validChan = this.db.queryOne<{ id: string }>('SELECT id FROM channels WHERE id = ?', targetChanId);
    const validAgent = this.db.queryOne<{ id: string }>('SELECT id FROM agent_identities WHERE id = ?', targetAgentId);
    if (!validChan || !validAgent) {
      console.warn(`[WORKSPACE REPO] Skipping addChannelMember: channel exists=${!!validChan}, agent exists=${!!validAgent}`);
      return;
    }

    try {
      this.db.execute(
        `INSERT OR IGNORE INTO channel_members (channel_id, agent_id, joined_at)
         VALUES (?, ?, ?)`,
        targetChanId,
        targetAgentId,
        Date.now()
      );
    } catch (err) {
      console.warn('[WORKSPACE REPO] addChannelMember error:', err);
    }
  }

  public removeChannelMember(channelId: string, agentId: string): void {
    this.db.execute(
      `DELETE FROM channel_members WHERE channel_id = ? AND agent_id = ?`,
      channelId,
      agentId
    );
  }

  public listChannelMemberIds(channelId: string): string[] {
    const rows = this.db.query<{ agent_id: string }>(
      `SELECT agent_id FROM channel_members WHERE channel_id = ? ORDER BY joined_at ASC`,
      channelId
    );
    return rows.map((r) => r.agent_id);
  }

  public listAgentChannelIds(agentId: string, projectId?: string): string[] {
    if (projectId) {
      const rows = this.db.query<{ channel_id: string }>(
        `SELECT cm.channel_id FROM channel_members cm
         JOIN channels c ON cm.channel_id = c.id
         WHERE cm.agent_id = ? AND c.project_id = ?
         ORDER BY cm.joined_at ASC`,
        agentId,
        projectId
      );
      return rows.map((r) => r.channel_id);
    }
    const rows = this.db.query<{ channel_id: string }>(
      `SELECT channel_id FROM channel_members WHERE agent_id = ? ORDER BY joined_at ASC`,
      agentId
    );
    return rows.map((r) => r.channel_id);
  }
}
