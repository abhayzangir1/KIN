import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { CoreServer } from '../src/server/core_server.js';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('CORS Clobbering Fix & Project Creation Idempotency', () => {
  let server: CoreServer;
  let baseUrl: string;
  let testPort: number;
  const dbPath = ':memory:';

  beforeAll(async () => {
    server = new CoreServer({ port: 0, dbPath, requireIpcAuth: true });
    testPort = await server.start();
    baseUrl = `http://127.0.0.1:${testPort}`;
  });

  afterAll(async () => {
    await server.stop();
  });

  function makeRequest(
    method: string,
    urlPath: string,
    headers: Record<string, string> = {},
    body?: any
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; data: any }> {
    return new Promise((resolve, reject) => {
      const u = new URL(urlPath, baseUrl);
      const req = http.request(
        u,
        {
          method,
          headers: {
            ...headers,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
        },
        (res) => {
          let chunks = '';
          res.on('data', (c) => (chunks += c));
          res.on('end', () => {
            let data: any;
            try {
              data = chunks ? JSON.parse(chunks) : null;
            } catch {
              data = chunks;
            }
            resolve({ status: res.statusCode || 0, headers: res.headers, data });
          });
        }
      );
      req.on('error', reject);
      req.setTimeout(3000, () => req.destroy(new Error(`Timed out waiting for ${method} ${u.pathname}`)));
      if (body) {
        req.write(JSON.stringify(body));
      }
      req.end();
    });
  }

  it('1. Returns Access-Control-Allow-Origin: http://tauri.localhost and allows PUT method', async () => {
    const res = await makeRequest('OPTIONS', '/api/projects', {
      Origin: 'http://tauri.localhost',
      'Access-Control-Request-Method': 'PUT',
    });

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://tauri.localhost');
    expect(res.headers['access-control-allow-methods']).toContain('PUT');
    expect(res.headers['access-control-allow-methods']).toContain('GET, POST, PUT, PATCH, DELETE, OPTIONS');
  });

  it('2. Preserves Access-Control-Allow-Origin http://tauri.localhost on GET state and projects', async () => {
    const token = (server as any).ipcAuthToken;
    const res = await makeRequest('GET', '/api/state', {
      Origin: 'http://tauri.localhost',
      Authorization: `Bearer ${token}`,
    });

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('http://tauri.localhost');
    expect(res.data).toHaveProperty('projects');
  });

  it('3. Supports origin === "null" from loopback or with valid IPC token', async () => {
    const token = (server as any).ipcAuthToken;
    const res = await makeRequest('GET', '/api/state', {
      Origin: 'null',
      Authorization: `Bearer ${token}`,
    });

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('null');
  });

  it('exchanges header authentication for one origin-bound event stream connection', async () => {
    const token = server.getIpcAuthToken();
    expect((await makeRequest('POST', '/api/events/ticket')).status).toBe(401);
    expect((await makeRequest('GET', `/api/events?token=${token}`)).status).toBe(401);
    expect((await makeRequest('OPTIONS', '/api/events/ticket', { Origin: 'http://localhost:65432' })).status).toBe(403);

    const issued = await makeRequest('POST', '/api/events/ticket', { Origin: baseUrl, 'X-IPC-Token': token });
    expect(issued.status).toBe(201);
    expect(issued.headers['cache-control']).toBe('no-store');
    expect(issued.data.ticket).toMatch(/^[\w-]{43}$/);
    const stream = `/api/events?ticket=${issued.data.ticket}`;
    expect((await makeRequest('GET', stream, { Origin: 'http://tauri.localhost' })).status).toBe(401);

    const connected = await fetch(`${baseUrl}${stream}`);
    expect(connected.status).toBe(200);
    expect(connected.headers.get('content-type')).toContain('text/event-stream');
    await connected.body?.cancel();
    expect((await makeRequest('GET', stream)).status).toBe(401);
  });

  it('4. Project creation idempotency: repeated POST with same name returns 200 and existing project', async () => {
    const token = (server as any).ipcAuthToken;
    const uniqueProjectName = `IdempotentTest-${Date.now()}`;
    const repoPath = path.resolve(process.cwd(), 'test_repo_idempotent');

    // First creation -> 201
    const res1 = await makeRequest(
      'POST',
      '/api/projects',
      {
        Origin: 'http://tauri.localhost',
        Authorization: `Bearer ${token}`,
      },
      { name: uniqueProjectName, repoPath }
    );

    expect(res1.status).toBe(201);
    expect(res1.headers['access-control-allow-origin']).toBe('http://tauri.localhost');
    expect(res1.data.project.name).toBe(uniqueProjectName);
    const createdId = res1.data.project.id;

    // Second creation with exact same name -> 200 (idempotent, no duplicates)
    const res2 = await makeRequest(
      'POST',
      '/api/projects',
      {
        Origin: 'http://tauri.localhost',
        Authorization: `Bearer ${token}`,
      },
      { name: uniqueProjectName, repoPath }
    );

    expect(res2.status).toBe(200);
    expect(res2.headers['access-control-allow-origin']).toBe('http://tauri.localhost');
    expect(res2.data.project.id).toBe(createdId);
    expect(res2.data.project.name).toBe(uniqueProjectName);

    // Clean up temporary folder if created
    if (fs.existsSync(repoPath)) {
      try { fs.rmdirSync(repoPath); } catch {}
    }
  });
});

it('drains an admitted diagnostics request before closing SQLite and rejects new work', async () => {
  const server = new CoreServer({ port: 0, dbPath: ':memory:', requireIpcAuth: true });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(server, 'getLocalOllamaModels').mockResolvedValue({ online: false, models: [] });
  vi.spyOn(server, 'execCommand').mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return { stdout: 'git version integration-fixture', stderr: '', exitCode: 0 };
  });

  try {
    const origin = `http://127.0.0.1:${await server.start()}`;
    const headers = { 'x-ipc-token': server.getIpcAuthToken() };
    const diagnostics = fetch(`${origin}/api/system/health`, { headers, signal: AbortSignal.timeout(4000) });
    await Promise.race([entered.promise, diagnostics.then(response => {
      throw new Error(`Diagnostics returned ${response.status} before reaching the Git probe.`);
    })]);
    const shutdown = server.stop();
    const refused = await fetch(`${origin}/api/state`, { headers, signal: AbortSignal.timeout(1000) });
    expect(refused.status).toBe(503);
    expect(server.stop()).toBe(shutdown);
    expect(server.getDatabase().closed).toBe(false);
    release.resolve();
    const response = await diagnostics;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ checks: { sqlite: { status: 'ok' } } });
    await shutdown;
    expect(server.getDatabase().closed).toBe(true);
  } finally {
    release.resolve();
    await server.stop();
  }
});
