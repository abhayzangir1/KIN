import * as http from 'node:http';
import * as fs from 'node:fs';
import { McpClientManager, type McpServerConfig } from '../../execution/mcp_client.js';
import { assertEgressAllowed, EgressBlockedError } from '../../security/egress_policy.js';
import { BaseController } from './base_controller.js';
import { OAuthHandler } from '../../api/oauth_handler.js';
import type { McpOAuthBinding } from '../../security/mcp_oauth_credential.js';

export class McpController extends BaseController {
  public async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    parsedUrl: URL
  ): Promise<boolean> {
      // 35. GET /api/mcp/tools
      if (req.method === 'GET' && pathname === '/api/mcp/tools') {
        const tools = this.mcpClient.getAllTools();
        return this.sendJson(res, 200, { tools });
      }

      // 35-c. GET /api/mcp/servers
      if (req.method === 'GET' && pathname === '/api/mcp/servers') {
        const servers = this.mcpClient.getAllServers();
        return this.sendJson(res, 200, { success: true, count: servers.length, servers });
      }

      // 35b. POST /api/mcp/reload — Explicitly reload MCP servers from project configuration
      if (req.method === 'POST' && pathname === '/api/mcp/reload') {
        const body = await this.parseJsonBody<{ projectRoot?: string; projectId?: string }>(req).catch(() => ({} as { projectRoot?: string; projectId?: string }));
        let targetRoot = body?.projectRoot;
        if (!targetRoot && body?.projectId) {
          targetRoot = this.workspaceRepo.getProject(body.projectId)?.repoPath;
        }

        const boundaryCheck = this.validateProjectBoundary(targetRoot);
        if (!boundaryCheck.valid) {
          return this.sendJson(res, 403, { error: boundaryCheck.error });
        }
        targetRoot = boundaryCheck.root;

        if (!fs.existsSync(targetRoot)) {
          return this.sendJson(res, 404, { error: `projectRoot '${targetRoot}' does not exist.` });
        }

        const tools = await this.mcpClient.reloadProject(targetRoot, true);
        const servers = this.mcpClient.getAllServers();
        return this.sendJson(res, 200, { success: true, projectRoot: targetRoot, toolsCount: tools.length, tools, servers });
      }

      // 35d. GET /api/mcp/connectors — Lists configured connectors across Global and Project scopes
      if (req.method === 'GET' && pathname === '/api/mcp/connectors') {
        let customRoot = parsedUrl.searchParams.get('projectRoot') || undefined;
        const queryProjectId = parsedUrl.searchParams.get('projectId');
        if (!customRoot && queryProjectId) {
          customRoot = this.workspaceRepo.getProject(queryProjectId)?.repoPath;
        }
        const boundaryCheck = this.validateProjectBoundary(customRoot);
        if (!boundaryCheck.valid) {
          return this.sendJson(res, 403, { error: boundaryCheck.error });
        }
        customRoot = boundaryCheck.root;

        const connectors = this.mcpClient.listConfiguredConnectors(customRoot);
        const globalPath = McpClientManager.getGlobalConfigPath();
        const projectPath = this.mcpClient.getProjectConfigPath(customRoot);
        return this.sendJson(res, 200, {
          success: true,
          count: connectors.length,
          connectors,
          globalPath,
          projectPath,
          paths: {
            global: globalPath,
            project: projectPath,
          },
          activeProjectId: this.activeProjectId,
        });
      }

      // 35d-2. GET /api/mcp/connectors/:name — Retrieves single connector details
      const connectorGetMatch = pathname.match(/^\/api\/mcp\/connectors\/([^/]+)$/);
      if (req.method === 'GET' && connectorGetMatch) {
        const name = decodeURIComponent(connectorGetMatch[1]);
        const scope = parsedUrl.searchParams.get('scope') as ('global' | 'project' | null);
        let customRoot = parsedUrl.searchParams.get('projectRoot') || undefined;
        const queryProjectId = parsedUrl.searchParams.get('projectId');
        if (!customRoot && queryProjectId) {
          customRoot = this.workspaceRepo.getProject(queryProjectId)?.repoPath;
        }
        const boundaryCheck = this.validateProjectBoundary(customRoot);
        if (!boundaryCheck.valid) {
          return this.sendJson(res, 403, { error: boundaryCheck.error });
        }
        customRoot = boundaryCheck.root;

        const connectors = this.mcpClient.listConfiguredConnectors(customRoot);
        const match = connectors.find((c) => c.name === name && (!scope || c.scope === scope));
        if (!match) {
          return this.sendJson(res, 404, { error: `Connector '${name}' not found` });
        }
        return this.sendJson(res, 200, { success: true, connector: match });
      }

      // 35e. POST /api/mcp/connectors/save — Saves or updates connector configuration in global or project scope
      if (req.method === 'POST' && (pathname === '/api/mcp/connectors/save' || pathname === '/api/mcp/connectors')) {
        const body = await this.parseJsonBody<{
          scope: 'global' | 'project';
          name: string;
          config: any;
          projectRoot?: string;
          projectId?: string;
        }>(req).catch(() => ({} as any));

        if (!body.scope || !body.name || !body.config) {
          return this.sendJson(res, 400, { error: 'scope ("global" | "project"), name, and config are required' });
        }
        let customRoot = body.projectRoot;
        if (!customRoot && body.projectId) {
          customRoot = this.workspaceRepo.getProject(body.projectId)?.repoPath;
        }
        const boundaryCheck = this.validateProjectBoundary(customRoot);
        if (!boundaryCheck.valid) {
          return this.sendJson(res, 403, { error: boundaryCheck.error });
        }
        customRoot = boundaryCheck.root;

        try {
          const result = await this.mcpClient.saveConnector(body.scope, body.name, body.config, customRoot);
          this.broadcastEvent('mcp:connectors_updated', { scope: body.scope, name: body.name, connector: result.connector });
          const connectors = this.mcpClient.listConfiguredConnectors(customRoot);
          return this.sendJson(res, 200, {
            ...result,
            toolsCount: result.tools?.length || result.connector?.toolsCount || 0,
            connectors,
          });
        } catch (saveErr: any) {
          return this.sendJson(res, 400, { error: saveErr.message || 'Failed to save connector configuration' });
        }
      }

      // 35f. POST /api/mcp/connectors/toggle — Enables or disables a connector in global or project scope
      if (req.method === 'POST' && pathname === '/api/mcp/connectors/toggle') {
        const body = await this.parseJsonBody<{
          scope: 'global' | 'project';
          name: string;
          disabled: boolean;
          projectRoot?: string;
          projectId?: string;
        }>(req).catch(() => ({} as any));

        if (!body.scope || !body.name || typeof body.disabled !== 'boolean') {
          return this.sendJson(res, 400, { error: 'scope ("global" | "project"), name, and disabled (boolean) are required' });
        }
        let customRoot = body.projectRoot;
        if (!customRoot && body.projectId) {
          customRoot = this.workspaceRepo.getProject(body.projectId)?.repoPath;
        }
        const boundaryCheck = this.validateProjectBoundary(customRoot);
        if (!boundaryCheck.valid) {
          return this.sendJson(res, 403, { error: boundaryCheck.error });
        }
        customRoot = boundaryCheck.root;

        try {
          const result = await this.mcpClient.toggleConnector(body.scope, body.name, body.disabled, customRoot);
          this.broadcastEvent('mcp:connectors_updated', { scope: body.scope, name: body.name, disabled: body.disabled });
          const connectors = this.mcpClient.listConfiguredConnectors(customRoot);
          return this.sendJson(res, 200, {
            ...result,
            connectors,
          });
        } catch (toggleErr: any) {
          return this.sendJson(res, 400, { error: toggleErr.message || 'Failed to toggle connector' });
        }
      }

      // 35g. DELETE or POST /api/mcp/connectors/delete — Removes connector from config file
      const connectorDeleteMatch = pathname.match(/^\/api\/mcp\/connectors\/([^/]+)$/);
      if ((req.method === 'DELETE' && connectorDeleteMatch) || (req.method === 'POST' && pathname === '/api/mcp/connectors/delete')) {
        let name = connectorDeleteMatch ? decodeURIComponent(connectorDeleteMatch[1]) : '';
        let scope: 'global' | 'project' = (parsedUrl.searchParams.get('scope') as any) || 'project';
        let customRoot = parsedUrl.searchParams.get('projectRoot') || undefined;
        const queryProjectId = parsedUrl.searchParams.get('projectId');
        if (!customRoot && queryProjectId) {
          customRoot = this.workspaceRepo.getProject(queryProjectId)?.repoPath;
        }

        if (req.method === 'POST') {
          const body = await this.parseJsonBody<{ name?: string; scope?: 'global' | 'project'; projectRoot?: string; projectId?: string }>(req).catch(() => ({} as any));
          if (body.name) name = body.name;
          if (body.scope) scope = body.scope;
          if (body.projectRoot) customRoot = body.projectRoot;
          if (!customRoot && body.projectId) {
            customRoot = this.workspaceRepo.getProject(body.projectId)?.repoPath;
          }
        }
        if (!name) {
          return this.sendJson(res, 400, { error: 'Connector name is required' });
        }
        const boundaryCheck = this.validateProjectBoundary(customRoot);
        if (!boundaryCheck.valid) {
          return this.sendJson(res, 403, { error: boundaryCheck.error });
        }
        customRoot = boundaryCheck.root;

        try {
          const result = await this.mcpClient.deleteConnector(scope, name, customRoot);
          this.broadcastEvent('mcp:connectors_updated', { scope, name, deleted: true });
          const connectors = this.mcpClient.listConfiguredConnectors(customRoot);
          return this.sendJson(res, 200, {
            ...result,
            connectors,
          });
        } catch (delErr: any) {
          return this.sendJson(res, 400, { error: delErr.message || 'Failed to delete connector' });
        }
      }

      // 35h. POST /api/mcp/connectors/test — Tests connection and tools discovery for a connector
      if (req.method === 'POST' && (pathname === '/api/mcp/connectors/test' || pathname === '/api/mcp/test')) {
        const body = await this.parseJsonBody<{
          config?: McpServerConfig;
          connector?: { scope: 'global' | 'project'; name: string };
          timeoutMs?: number;
          projectRoot?: string;
          projectId?: string;
        }>(req).catch(() => undefined);
        if (!body || Boolean(body.config) === Boolean(body.connector)) {
          return this.sendJson(res, 400, { error: 'Send either a draft config or a saved connector reference.' });
        }
        let customRoot = body.projectRoot;
        if (!customRoot && body.projectId) {
          customRoot = this.workspaceRepo.getProject(body.projectId)?.repoPath;
          if (!customRoot) return this.sendJson(res, 404, { error: 'Project not found.' });
        }
        const boundaryCheck = this.validateProjectBoundary(customRoot);
        if (!boundaryCheck.valid) {
          return this.sendJson(res, 403, { error: boundaryCheck.error });
        }
        customRoot = boundaryCheck.root;

        let config = body.config;
        let oauthBinding: McpOAuthBinding | undefined;
        if (body.connector) {
          const { scope, name } = body.connector;
          if ((scope !== 'global' && scope !== 'project') || typeof name !== 'string' || !name) {
            return this.sendJson(res, 400, { error: 'Saved connector scope and name are required.' });
          }
          config = this.mcpClient.getConfiguredConnector(scope, name, customRoot);
          if (!config) return this.sendJson(res, 404, { error: 'Saved connector not found.' });
          oauthBinding = this.mcpClient.getConnectorOAuthBinding(scope, name, customRoot);
        }
        if (!config || (!config.command && !config.url)) {
          return this.sendJson(res, 400, { error: 'config with valid command or url is required' });
        }
        const timeoutMs = typeof body.timeoutMs === 'number' && body.timeoutMs > 0 ? body.timeoutMs : 10000;
        const result = await this.mcpClient.testConnector(config, timeoutMs, customRoot, oauthBinding);
        return this.sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/mcp/connectors/oauth/authorize') {
        const body = await this.parseJsonBody<{
          scope?: unknown; name?: unknown; clientId?: unknown; requestedScope?: unknown; projectId?: unknown;
          openInSystemBrowser?: unknown;
        }>(req).catch(() => undefined);
        if (!body || (body.scope !== 'project' && body.scope !== 'global') ||
            typeof body.name !== 'string' || typeof body.clientId !== 'string' ||
            (body.requestedScope !== undefined && typeof body.requestedScope !== 'string') ||
            (body.projectId !== undefined && typeof body.projectId !== 'string')) {
          return this.sendJson(res, 400, { error: 'Connector scope, name, and OAuth client ID are required.' });
        }
        const { scope, name, clientId, requestedScope, projectId } = body;
        const root = projectId ? this.workspaceRepo.getProject(projectId)?.repoPath : undefined;
        if (projectId && !root) return this.sendJson(res, 404, { error: 'Project not found.' });
        const boundary = this.validateProjectBoundary(root);
        if (!boundary.valid) return this.sendJson(res, 403, { error: boundary.error });
        const binding = this.mcpClient.getConnectorOAuthBinding(scope, name, boundary.root);
        if (!binding) return this.sendJson(res, 400, { error: 'Select a saved, enabled HTTP connector without its own Authorization header.' });
        try {
          const auth = await OAuthHandler.startMcpAuthFlow(
            this.db, this.port, binding, clientId, requestedScope ?? '',
            () => this.isStopping ? undefined : this.server.egressConsent,
            () => {
              const current = this.mcpClient.getConnectorOAuthBinding(scope, name, boundary.root);
              return current?.configPath === binding.configPath && current.resource === binding.resource;
            },
            () => {
              this.broadcastEvent('credentials:updated', { provider: 'mcp-oauth' });
              void this.mcpClient.activateAuthorizedConnector(scope, name, boundary.root).then(() => {
                this.broadcastEvent('mcp:connectors_updated', { scope, name });
              }).catch(() => {});
            },
            body.openInSystemBrowser === true,
          );
          res.setHeader('Cache-Control', 'no-store');
          return this.sendJson(res, 200, { success: true, ...auth });
        } catch (error) {
          const blocked = error instanceof EgressBlockedError;
          return this.sendJson(res, blocked ? 403 : 400, {
            error: error instanceof Error ? error.message : 'Could not start MCP sign-in.',
            ...(blocked && { code: error.code }),
          });
        }
      }

      // 35i. GET /api/mcp/registry — Search Official MCP Registry (with resilient offline fallback)
      if (req.method === 'GET' && pathname === '/api/mcp/registry') {
        const query = (parsedUrl.searchParams.get('q') || '').trim();
        const url = `https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent(query)}&limit=20`;
        try {
          assertEgressAllowed(url, 'mcp', () => this.server.egressConsent);
        } catch (err) {
          if (err instanceof EgressBlockedError || (err as any)?.code === 'EGRESS_BLOCKED') {
            return this.sendJson(res, 403, {
              error: (err as Error).message,
              code: 'EGRESS_BLOCKED',
              source: 'egress_blocked',
              servers: [],
            });
          }
          throw err;
        }
        try {
          const regRes = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
          if (regRes.ok) {
            const data = (await regRes.json()) as any;
            const servers = Array.isArray(data?.servers) ? data.servers : [];
            return this.sendJson(res, 200, { source: 'official_registry', servers });
          }
        } catch {
          // Fall back cleanly when offline
        }
        return this.sendJson(res, 200, { source: 'offline_fallback', servers: [] });
      }

      if (req.method === 'GET' && (pathname === '/api/mcp/apps' || pathname === '/api/mcp/apps/read')) {
        const serverName = parsedUrl.searchParams.get('server') || '';
        if (!serverName) return this.sendJson(res, 400, { error: 'A connector name is required.' });
        const read = pathname.endsWith('/read');
        const uri = parsedUrl.searchParams.get('uri') || '';
        if (read && !uri.startsWith('ui://')) return this.sendJson(res, 400, { error: 'A valid ui:// resource is required.' });
        const cancellation = new AbortController();
        const cancel = () => cancellation.abort();
        res.once('close', cancel);
        res.setHeader('Cache-Control', 'no-store');
        try {
          if (read) {
            const content = await this.mcpClient.readResource(serverName, uri, cancellation.signal);
            return cancellation.signal.aborted || this.sendJson(res, 200, { server: serverName, uri, ...content });
          }
          const resources = await this.mcpClient.listResources(serverName, cancellation.signal);
          if (cancellation.signal.aborted) return true;
          const apps = new Map<string, string>();
          for (const item of resources) {
            if (typeof item?.uri !== 'string' || !item.uri.startsWith('ui://')) continue;
            if (item.mimeType && (typeof item.mimeType !== 'string' || item.mimeType.split(';', 1)[0].trim().toLowerCase() !== 'text/html')) continue;
            apps.set(item.uri, typeof item.name === 'string' && item.name ? item.name : item.uri);
          }
          return this.sendJson(res, 200, { resources: Array.from(apps, ([uri, name]) => ({ uri, name })) });
        } catch (error) {
          if (cancellation.signal.aborted) return true;
          if (error instanceof EgressBlockedError) return this.sendJson(res, 403, { error: 'Allow cloud egress before reading this connector.' });
          return this.sendJson(res, 502, { error: read ? 'Could not read this MCP App resource.' : 'Could not list app resources from this connector.' });
        } finally {
          res.off('close', cancel);
        }
      }

      // 35k. GET /api/mcp/elicitations & POST /api/mcp/elicitation/:id/respond
      if (req.method === 'GET' && pathname === '/api/mcp/elicitations') {
        return this.sendJson(res, 200, { elicitations: this.mcpClient.listPendingElicitations() });
      }
      const elicitMatch = pathname.match(/^\/api\/mcp\/elicitation\/([^/]+)\/respond$/);
      if (req.method === 'POST' && elicitMatch) {
        const body = await this.parseJsonBody<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, any> }>(req);
        const ok = this.mcpClient.resolveElicitation(elicitMatch[1], {
          action: body?.action || 'decline',
          content: body?.content,
        });
        return this.sendJson(res, ok ? 200 : 404, { success: ok });
      }

    return false;
  }
}
