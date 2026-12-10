import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as child_process from 'node:child_process';
import { KinDatabase, safeJsonParseObject, safeJsonParseArray } from '../storage/db.js';
import { Goal, Task, TaskStatus, Decision, DecisionStatus } from './types.js';
import { GoalRepository } from './goal_repository.js';

export function computeFileSha256Streaming(filePath: string): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

export class TaskRepository {
  private db: KinDatabase;
  private goalRepo: GoalRepository;

  constructor(db: KinDatabase) {
    this.db = db;
    this.goalRepo = new GoalRepository(db);
  }

  public createGoal(goal: Goal): void {
    this.goalRepo.createGoal(goal);
  }

  public getGoal(id: string): Goal | undefined {
    return this.goalRepo.getGoal(id);
  }

  public updateGoal(goal: Goal): void {
    this.goalRepo.updateGoal(goal);
  }

  public deleteGoal(id: string): void {
    this.goalRepo.deleteGoal(id);
  }

  public createTask(task: Task, dependsOnTaskIds: string[] = []): void {
    this.db.transactionSync(() => {
      this.db.execute(
        `INSERT INTO tasks (id, goal_id, title, description, assigned_agent_id, status, verification_spec_json, evidence_bundle_id, claimed_by_run_id, lease_expires_at, retry_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        task.id,
        task.goalId ?? null,
        task.title,
        task.description ?? '',
        task.assignedAgentId ?? null,
        task.status,
        task.verificationSpec ? JSON.stringify(task.verificationSpec) : '{}',
        task.evidenceBundleId ?? null,
        task.claimedByRunId ?? null,
        task.leaseExpiresAt ?? null,
        task.retryCount ?? 0,
        task.createdAt ?? Date.now(),
        task.updatedAt ?? Date.now()
      );

      for (const depId of dependsOnTaskIds) {
        const depTask = this.getTask(depId);
        if (!depTask) {
          throw new Error(`Invalid dependency: Task '${depId}' does not exist.`);
        }
        if (this.wouldCreateCycle(task.id, depId)) {
          throw new Error(`Circular dependency detected: Task '${task.id}' cannot depend on '${depId}'.`);
        }
        this.db.execute(
          `INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)`,
          task.id,
          depId
        );
      }
    });
  }


  /**
   * Checks whether adding a dependency would introduce a cycle in the task DAG.
   */
  public wouldCreateCycle(taskId: string, dependsOnTaskId: string): boolean {
    if (taskId === dependsOnTaskId) return true;
    const row = this.db.queryOne<{ found: number }>(
      `WITH RECURSIVE reach(id) AS (
         SELECT ?
         UNION
         SELECT td.depends_on_task_id
         FROM task_dependencies td
         JOIN reach r ON td.task_id = r.id
       )
       SELECT 1 AS found FROM reach WHERE id = ? LIMIT 1`,
      dependsOnTaskId,
      taskId
    );
    return Boolean(row?.found);
  }

  public getTaskDependencies(taskId: string): string[] {
    const rows = this.db.query<{ depends_on_task_id: string }>(
      'SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ? ORDER BY depends_on_task_id ASC',
      taskId
    );
    return rows.map((r) => r.depends_on_task_id);
  }

  public getTaskDependents(taskId: string): string[] {
    const rows = this.db.query<{ task_id: string }>(
      'SELECT task_id FROM task_dependencies WHERE depends_on_task_id = ? ORDER BY task_id ASC',
      taskId
    );
    return rows.map((r) => r.task_id);
  }

  public addDependency(taskId: string, dependsOnTaskId: string): void {
    this.db.transactionSync(() => {
      if (taskId === dependsOnTaskId) {
        throw new Error(`Self-dependency not permitted for task '${taskId}'.`);
      }
      if (this.wouldCreateCycle(taskId, dependsOnTaskId)) {
        throw new Error(`Adding dependency '${taskId}' -> '${dependsOnTaskId}' would introduce a cycle.`);
      }
      this.db.execute(
        'INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)',
        taskId,
        dependsOnTaskId
      );
    });
  }

  public removeDependency(taskId: string, dependsOnTaskId: string): void {
    this.db.execute(
      'DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?',
      taskId,
      dependsOnTaskId
    );
  }

  public cascadeBlockDependents(failedOrCancelledTaskId: string): string[] {
    return this.db.transactionSync(() => {
      const rows = this.db.query<{ id: string }>(
        `WITH RECURSIVE downstream(id) AS (
           SELECT t.id FROM task_dependencies td
           JOIN tasks t ON t.id = td.task_id
           WHERE td.depends_on_task_id = ? AND t.status IN ('backlog', 'ready', 'assigned')
           UNION
           SELECT t.id FROM task_dependencies td
           JOIN downstream d ON td.depends_on_task_id = d.id
           JOIN tasks t ON t.id = td.task_id
           WHERE t.status IN ('backlog', 'ready', 'assigned')
         )
         SELECT id FROM downstream`,
        failedOrCancelledTaskId
      );
      const blockedTaskIds: string[] = [];
      const now = Date.now();
      for (const r of rows) {
        const res = this.db.execute(
          `UPDATE tasks SET status = 'blocked', updated_at = ? WHERE id = ? AND status IN ('backlog', 'ready', 'assigned')`,
          now,
          r.id
        );
        if (Number(res.changes) > 0) {
          blockedTaskIds.push(r.id);
        }
      }
      return blockedTaskIds;
    });
  }

  public getTask(id: string): Task | undefined {
    const row = this.db.queryOne<{
      id: string;
      goal_id: string;
      title: string;
      description: string;
      assigned_agent_id: string | null;
      status: string;
      verification_spec_json: string;
      evidence_bundle_id: string | null;
      claimed_by_run_id: string | null;
      lease_expires_at: number | null;
      retry_count: number | null;
      created_at: number;
      updated_at: number;
    }>('SELECT * FROM tasks WHERE id = ?', id);

    if (!row) return undefined;

    const verificationSpec = safeJsonParseObject(row.verification_spec_json, {});
    const dependsOnTaskIds = this.getTaskDependencies(row.id);

    return {
      id: row.id,
      goalId: row.goal_id,
      title: row.title,
      description: row.description,
      assignedAgentId: row.assigned_agent_id ?? undefined,
      status: row.status as TaskStatus,
      verificationSpec,
      evidenceBundleId: row.evidence_bundle_id ?? undefined,
      claimedByRunId: row.claimed_by_run_id ?? undefined,
      leaseExpiresAt: row.lease_expires_at ?? undefined,
      retryCount: row.retry_count ?? 0,
      dependsOnTaskIds,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Atomic task claim.
   * Ensures that only one agent claims a ready task.
   */
  public claimTask(taskId: string, agentId: string): boolean {
    const result = this.db.execute(
      `UPDATE tasks
       SET status = 'assigned', assigned_agent_id = ?, updated_at = ?
       WHERE id = ? AND status = 'ready'`,
      agentId,
      Date.now(),
      taskId
    );

    return Number(result.changes) > 0;
  }

  /**
   * Atomic task lease claim.
   * Ensures that only one agent run claims a task with a timed lease.
   * Allows reclaiming expired leases from stalled/crashed runs.
   */
  public claimTaskWithLease(taskId: string, agentId: string, runId: string, leaseDurationMs: number = 300000): boolean {
    return this.db.transactionSync(() => {
      const now = Date.now();
      const leaseExpiresAt = now + leaseDurationMs;

      if (runId) {
        try {
          const existingRun = this.db.queryOne('SELECT id FROM agent_runs WHERE id = ?', runId);
          if (!existingRun) {
            this.db.execute(
              `INSERT INTO agent_runs (id, agent_id, state, heartbeat_at, allocated_tokens, used_tokens, created_at)
               VALUES (?, ?, 'running', ?, 50000, 0, ?)`,
              runId,
              agentId,
              now,
              now
            );
          }
        } catch (e) {
          console.warn('[TASK_REPO] Notice ensuring agent run record:', e);
        }
      }

      const result = this.db.execute(
        `UPDATE tasks
         SET status = 'running',
             assigned_agent_id = ?,
             claimed_by_run_id = ?,
             lease_expires_at = ?,
             fence_token = COALESCE(fence_token, 0) + 1,
             updated_at = ?
         WHERE id = ?
           AND (assigned_agent_id IS NULL OR assigned_agent_id = '' OR assigned_agent_id = ?)
           AND (
             status = 'ready'
             OR status = 'assigned'
             OR (status = 'running' AND claimed_by_run_id = ?)
             OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < ?))
           )`,
        agentId,
        runId,
        leaseExpiresAt,
        now,
        taskId,
        agentId,
        runId,
        now
      );

      return Number(result.changes) > 0;
    });
  }

  /**
   * Returns the current monotonic fencing token for a task.
   */
  public getFenceToken(taskId: string): number {
    const row = this.db.queryOne<{ fence_token: number }>('SELECT fence_token FROM tasks WHERE id = ?', taskId);
    return row?.fence_token ?? 0;
  }

  /**
   * Renews the active lease for a running task.
   */
  public renewTaskLease(taskId: string, runId: string, extensionMs: number = 300000, expectedFenceToken?: number): boolean {
    return this.db.transactionSync(() => {
      // Read the clock after taking the write lock so contention cannot extend an expired lease.
      const now = Date.now();
      const fence = expectedFenceToken ?? null;
      const result = this.db.execute(
        `UPDATE tasks
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND claimed_by_run_id = ? AND status = 'running'
           AND lease_expires_at > ? AND (? IS NULL OR fence_token = ?)`,
        now + extensionMs, now, taskId, runId, now, fence, fence
      );
      return Number(result.changes) > 0;
    });
  }

  /**
   * Releases an active lease on task completion or failure.
   */
  public releaseTaskLease(taskId: string, runId: string, markFailed = false, expectedFenceToken?: number): void {
    this.db.transactionSync(() => {
      const fence = expectedFenceToken ?? null;
      const released = this.db.queryOne<{ status: TaskStatus }>(
        `UPDATE tasks
         SET status = CASE WHEN status IN ('blocked', 'review', 'completed') THEN status ELSE ? END,
             claimed_by_run_id = NULL, lease_expires_at = NULL,
             retry_count = retry_count + ?, updated_at = ?
         WHERE id = ? AND claimed_by_run_id = ? AND (? IS NULL OR fence_token = ?)
         RETURNING status`,
        markFailed ? 'failed' : 'ready', markFailed ? 1 : 0, Date.now(), taskId, runId, fence, fence
      );
      if (released?.status === 'failed') this.cascadeBlockDependents(taskId);
    });
  }

  /**
   * Scans for tasks with expired leases, terminated runs, or missing claim leases,
   * and safely resets them to 'ready' (or 'failed' if max retries exceeded) for other agents.
   */
  public reclaimExpiredTaskLeases(): string[] {
    const now = Date.now();
    const expired = this.db.query<{ id: string; retry_count: number; claimed_by_run_id?: string | null }>(
      `SELECT t.id, t.retry_count, t.claimed_by_run_id FROM tasks t
       LEFT JOIN agent_runs r ON t.claimed_by_run_id = r.id
       WHERE t.status = 'running'
         AND (
           -- 1. Orphaned running task with no claimed run
           t.claimed_by_run_id IS NULL
           -- 2. Claimed run terminated without completing or failing task
           OR (r.state IS NOT NULL AND r.state IN ('completed', 'failed', 'cancelled'))
           -- 3. Running task without lease expiration timestamp set
           OR t.lease_expires_at IS NULL
           -- 4. Expired lease and run is not actively waiting for human approval
           OR (t.lease_expires_at < ? AND (r.state IS NULL OR r.state != 'waiting_for_approval'))
           -- 5. Extended approval grace period (24h) expired even if waiting for approval
           OR (r.state = 'waiting_for_approval' AND t.lease_expires_at + 86400000 < ?)
         )`,
      now,
      now
    );

    if (expired.length === 0) return [];

    const reclaimedIds: string[] = [];
    this.db.transactionSync(() => {
      for (const row of expired) {
        const nextStatus = (row.retry_count || 0) >= 5 ? 'failed' : 'ready';
        const hasClaimedRun = row.claimed_by_run_id !== null && row.claimed_by_run_id !== undefined;
        const res = hasClaimedRun
          ? this.db.execute(
              `UPDATE tasks
               SET status = ?,
                   assigned_agent_id = CASE WHEN ? = 'ready' THEN NULL ELSE assigned_agent_id END,
                   claimed_by_run_id = NULL,
                   lease_expires_at = NULL,
                   retry_count = retry_count + 1,
                   updated_at = ?
               WHERE id = ? AND status = 'running' AND claimed_by_run_id = ?
                 AND (
                   lease_expires_at IS NULL
                   OR lease_expires_at < ?
                   OR (SELECT state FROM agent_runs WHERE id = tasks.claimed_by_run_id) IN ('completed', 'failed', 'cancelled')
                 )`,
              nextStatus,
              nextStatus,
              now,
              row.id,
              row.claimed_by_run_id!,
              now
            )
          : this.db.execute(
              `UPDATE tasks
               SET status = ?,
                   assigned_agent_id = CASE WHEN ? = 'ready' THEN NULL ELSE assigned_agent_id END,
                   claimed_by_run_id = NULL,
                   lease_expires_at = NULL,
                   retry_count = retry_count + 1,
                   updated_at = ?
               WHERE id = ? AND status = 'running' AND claimed_by_run_id IS NULL AND (lease_expires_at IS NULL OR lease_expires_at < ?)`,
              nextStatus,
              nextStatus,
              now,
              row.id,
              now
            );
        if (Number(res.changes) > 0) {
          reclaimedIds.push(row.id);
          if (nextStatus === 'failed') {
            this.cascadeBlockDependents(row.id);
          }
        }
      }
    });

    return reclaimedIds;
  }

  public findExpiredLeases(): string[] {
    return this.reclaimExpiredTaskLeases();
  }

  public updateTaskStatus(taskId: string, status: TaskStatus): void {
    this.db.transactionSync(() => {
      this.db.execute(
        `UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?`,
        status,
        Date.now(),
        taskId
      );
      if (status === 'failed' || status === 'cancelled') {
        this.cascadeBlockDependents(taskId);
      } else if (status === 'completed') {
        this.promoteDependentTasks(taskId);
      }
    });
  }

  public finishOwnedTaskLease(
    taskId: string, runId: string, fenceToken: number, status: 'blocked' | 'review' | 'failed', countFailure = false
  ): boolean {
    return this.db.transactionSync(() => {
      const now = Date.now();
      const result = this.db.execute(
        `UPDATE tasks SET status = ?, claimed_by_run_id = NULL, lease_expires_at = NULL,
                          retry_count = retry_count + ?, updated_at = ?
         WHERE id = ? AND status IN ('running', 'review') AND claimed_by_run_id = ?
           AND fence_token = ? AND lease_expires_at > ?`,
        status, countFailure ? 1 : 0, now, taskId, runId, fenceToken, now
      );
      const updated = Number(result.changes) > 0;
      if (updated && status === 'failed') this.cascadeBlockDependents(taskId);
      return updated;
    });
  }

  /**
   * Evidence-gated task completion.
   * A task CANNOT complete without a valid verified evidence record in the evidence table.
   * An automated completion requires a current run claim, an active lease, and the matching fence.
   */
  public completeTask(
    taskId: string,
    evidenceBundleId: string,
    expectedRunId?: string,
    expectedFenceToken?: number
  ): string[] {
    const ownershipClause = expectedFenceToken !== undefined
      ? ' AND claimed_by_run_id = ? AND fence_token = ? AND lease_expires_at > ?'
      : expectedRunId ? ' AND (claimed_by_run_id = ? OR claimed_by_run_id IS NULL)' : '';
    const ownershipArgs = (now: number): (string | number | null)[] => expectedFenceToken !== undefined
      ? [expectedRunId ?? null, expectedFenceToken, now]
      : expectedRunId ? [expectedRunId] : [];
    const finalizableTask = `id = ? AND status IN ('running', 'review')${ownershipClause}`;
    const fenceError = () => new Error(`Failed to complete task '${taskId}': Task is not in running/review status or run claim mismatch (stale run). Fence check failed.`);
    if (expectedFenceToken !== undefined && !this.db.queryOne(
      `SELECT id FROM tasks WHERE ${finalizableTask}`, taskId, ...ownershipArgs(Date.now())
    )) throw fenceError();

    const evidenceRecord = this.db.queryOne<{
      id: string;
      task_id: string;
      run_id: string;
      type: string;
      content_uri: string;
      verified: number | boolean;
    }>(
      'SELECT id, task_id, run_id, type, content_uri, verified FROM evidence WHERE id = ?',
      evidenceBundleId
    );
    const markReview = () => {
      this.db.transactionSync(() => {
        const now = Date.now();
        const result = this.db.execute(
          `UPDATE tasks SET status = 'review', updated_at = ? WHERE ${finalizableTask}`,
          now, taskId, ...ownershipArgs(now)
        );
        if (expectedFenceToken !== undefined && Number(result.changes) === 0) throw fenceError();
      });
    };

    if (!evidenceRecord) {
      markReview();
      throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' not found in database. Task remains in review.`);
    }

    if (evidenceRecord.task_id !== taskId) {
      markReview();
      throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' belongs to task '${evidenceRecord.task_id}', not '${taskId}'. Task remains in review.`);
    }

    if (expectedRunId && (!evidenceRecord.run_id || evidenceRecord.run_id !== expectedRunId)) {
      markReview();
      throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' belongs to run '${evidenceRecord.run_id || 'unassigned'}', not expected run '${expectedRunId}'. Task remains in review.`);
    }

    const isVerified = evidenceRecord.verified === 1 || evidenceRecord.verified === true || String(evidenceRecord.verified) === '1';
    if (!isVerified) {
      markReview();
      throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' is unverified (verified = 0). Task remains in review.`);
    }

    const uri = (evidenceRecord.content_uri || '').trim();
    if (!uri) {
      markReview();
      throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' has empty content_uri proof. Task remains in review.`);
    }

    // Resolve project repo path for verifying repository and disk artifacts
    const projectRow = this.db.queryOne<{ repo_path: string }>(
      `SELECT p.repo_path
       FROM tasks t
       LEFT JOIN goals g ON t.goal_id = g.id
       LEFT JOIN projects p ON g.project_id = p.id
       WHERE t.id = ?`,
      taskId
    );
    const repoPath = (projectRow?.repo_path && projectRow.repo_path !== '.') ? path.resolve(process.cwd(), projectRow.repo_path) : process.cwd();

    // Verifiable Artifact Grounding: Prove the artifact actually exists and matches
    if (evidenceRecord.type === 'artifact_hash') {
      if (uri.startsWith('git://commit/')) {
        const commitSha = uri.replace('git://commit/', '').trim();
        if (!/^[0-9a-fA-F]{7,40}$/.test(commitSha)) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Malformed git commit SHA '${commitSha}'. Task remains in review.`);
        }
        let isCommit = false;
        try {
          const objType = child_process.execFileSync('git', ['cat-file', '-t', commitSha], {
            cwd: repoPath,
            stdio: 'pipe',
            timeout: 5000,
          }).toString().trim();
          if (objType === 'commit') {
            isCommit = true;
          }
        } catch {
          try {
            const objType = child_process.execFileSync('git', ['cat-file', '-t', commitSha], {
              cwd: process.cwd(),
              stdio: 'pipe',
              timeout: 5000,
            }).toString().trim();
            if (objType === 'commit') {
              isCommit = true;
            }
          } catch (err) { console.debug("[task_repository] Suppressed exception in catch block:", err); }
        }
        if (!isCommit) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Git commit '${commitSha}' does not exist in repository '${repoPath}'. Task remains in review.`);
        }
      } else if (uri.startsWith('file://')) {
        let filePath = uri.replace(/^file:\/\//, '');
        let expectedSha: string | null = null;
        if (filePath.includes('?sha256=')) {
          const parts = filePath.split('?sha256=');
          filePath = parts[0];
          expectedSha = parts[1];
        } else if (filePath.includes('?')) {
          filePath = filePath.split('?')[0];
        }
        try { filePath = decodeURIComponent(filePath); } catch (err) { console.debug("[task_repository] Suppressed exception in catch block:", err); }
        if (process.platform === 'win32' && filePath.startsWith('/') && filePath.length > 2 && filePath[2] === ':') {
          filePath = filePath.slice(1);
        }
        const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(repoPath, filePath);
        if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Evidence artifact file '${resolvedPath}' does not exist on disk. Task remains in review.`);
        }
        if (expectedSha) {
          const actualHash = computeFileSha256Streaming(resolvedPath);
          if (actualHash.toLowerCase() !== expectedSha.toLowerCase()) {
            markReview();
            throw new Error(`Cannot complete task '${taskId}': Artifact file '${resolvedPath}' SHA256 '${actualHash}' does not match expected '${expectedSha}'. Task remains in review.`);
          }
        }
      } else {
        const resolvedPath = path.isAbsolute(uri) ? uri : path.resolve(repoPath, uri);
        if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' contains invalid artifact proof URI '${uri}' that does not resolve to an existing artifact. Task remains in review.`);
        }
      }
    } else if (evidenceRecord.type === 'human_signoff') {
      const isOperatorSignoff = uri.startsWith('operator://signoff/') && uri.replace('operator://signoff/', '').trim().length > 0;
      if (uri.startsWith('file://')) {
        let filePath = uri.replace(/^file:\/\//, '');
        if (filePath.includes('?')) {
          filePath = filePath.split('?')[0];
        }
        try { filePath = decodeURIComponent(filePath); } catch (err) { console.debug("[task_repository] Suppressed exception in catch block:", err); }
        if (process.platform === 'win32' && filePath.startsWith('/') && filePath.length > 2 && filePath[2] === ':') {
          filePath = filePath.slice(1);
        }
        const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(repoPath, filePath);
        if (!fs.existsSync(resolvedPath)) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Human signoff file '${resolvedPath}' does not exist on disk. Task remains in review.`);
        }
      } else if (!isOperatorSignoff) {
        markReview();
        throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' contains invalid human_signoff URI '${uri}'. Task remains in review.`);
      }
    } else if (evidenceRecord.type === 'test_output' || evidenceRecord.type === 'build_log') {
      if (uri.startsWith('file://')) {
        let filePath = uri.replace(/^file:\/\//, '');
        let expectedSha: string | null = null;
        if (filePath.includes('?sha256=')) {
          const parts = filePath.split('?sha256=');
          filePath = parts[0];
          expectedSha = parts[1];
        } else if (filePath.includes('?')) {
          filePath = filePath.split('?')[0];
        }
        try { filePath = decodeURIComponent(filePath); } catch (err) { console.debug("[task_repository] Suppressed exception in catch block:", err); }
        if (process.platform === 'win32' && filePath.startsWith('/') && filePath.length > 2 && filePath[2] === ':') {
          filePath = filePath.slice(1);
        }
        const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(repoPath, filePath);
        if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': ${evidenceRecord.type} file '${resolvedPath}' does not exist on disk. Task remains in review.`);
        }
        if (expectedSha) {
          const actualHash = computeFileSha256Streaming(resolvedPath);
          if (actualHash.toLowerCase() !== expectedSha.toLowerCase()) {
            markReview();
            throw new Error(`Cannot complete task '${taskId}': ${evidenceRecord.type} file '${resolvedPath}' SHA256 '${actualHash}' does not match expected '${expectedSha}'. Task remains in review.`);
          }
        }
      } else if (uri.startsWith('git://commit/')) {
        const commitSha = uri.replace('git://commit/', '').trim();
        if (!/^[0-9a-fA-F]{7,40}$/.test(commitSha)) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Malformed git commit SHA '${commitSha}'. Task remains in review.`);
        }
        let isCommit = false;
        try {
          const objType = child_process.execFileSync('git', ['cat-file', '-t', commitSha], { cwd: repoPath, stdio: 'pipe', timeout: 5000 }).toString().trim();
          if (objType === 'commit') isCommit = true;
        } catch {
          try {
            const objType = child_process.execFileSync('git', ['cat-file', '-t', commitSha], { cwd: process.cwd(), stdio: 'pipe', timeout: 5000 }).toString().trim();
            if (objType === 'commit') isCommit = true;
          } catch (err) { console.debug("[task_repository] Suppressed exception in catch block:", err); }
        }
        if (!isCommit) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Git commit '${commitSha}' does not exist in repository. Task remains in review.`);
        }
      } else {
        const resolvedPath = path.isAbsolute(uri) ? uri : path.resolve(repoPath, uri);
        if (!fs.existsSync(resolvedPath)) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' contains insufficient test/build proof or nonexistent file. Task remains in review.`);
        }
      }
    } else if (evidenceRecord.type === 'analysis_summary') {
      const isMemoUri = uri.startsWith('memo://analysis/') && uri.length > 'memo://analysis/'.length;
      if (uri.startsWith('file://')) {
        let filePath = uri.replace(/^file:\/\//, '');
        let expectedSha: string | null = null;
        if (filePath.includes('?sha256=')) {
          const parts = filePath.split('?sha256=');
          filePath = parts[0];
          expectedSha = parts[1];
        } else if (filePath.includes('?')) {
          filePath = filePath.split('?')[0];
        }
        try { filePath = decodeURIComponent(filePath); } catch (err) { console.debug("[task_repository] Suppressed exception in catch block:", err); }
        if (process.platform === 'win32' && filePath.startsWith('/') && filePath.length > 2 && filePath[2] === ':') {
          filePath = filePath.slice(1);
        }
        const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(repoPath, filePath);
        if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
          markReview();
          throw new Error(`Cannot complete task '${taskId}': Analysis summary file '${resolvedPath}' does not exist on disk. Task remains in review.`);
        }
        if (expectedSha) {
          const actualHash = computeFileSha256Streaming(resolvedPath);
          if (actualHash.toLowerCase() !== expectedSha.toLowerCase()) {
            markReview();
            throw new Error(`Cannot complete task '${taskId}': Analysis summary file '${resolvedPath}' SHA256 '${actualHash}' does not match expected '${expectedSha}'. Task remains in review.`);
          }
        }
      } else if (!isMemoUri) {
        markReview();
        throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' contains invalid analysis_summary URI '${uri}'. Task remains in review.`);
      }
    } else {
      markReview();
      throw new Error(`Cannot complete task '${taskId}': Evidence record '${evidenceBundleId}' has unrecognized evidence type '${evidenceRecord.type}'. Task remains in review.`);
    }

    const task = this.getTask(taskId);
    if (task?.verificationSpec?.expectedArtifactType && evidenceRecord.type !== task.verificationSpec.expectedArtifactType) {
      markReview();
      throw new Error(`Cannot complete task '${taskId}': Evidence type '${evidenceRecord.type}' does not match expected artifact type '${task.verificationSpec.expectedArtifactType}'. Task remains in review.`);
    }

    let unblockedTasks: string[] = [];
    this.db.transactionSync(() => {
      const now = Date.now();
      const result = this.db.execute(
        `UPDATE tasks
         SET status = 'completed', evidence_bundle_id = ?, claimed_by_run_id = NULL, lease_expires_at = NULL,
             fence_token = COALESCE(fence_token, 0) + 1, updated_at = ?
         WHERE ${finalizableTask}`,
        evidenceBundleId, now, taskId, ...ownershipArgs(now)
      );
      if (Number(result.changes) === 0) throw fenceError();

      // Check if dependent tasks can now transition from 'backlog' to 'ready'
      unblockedTasks = this.promoteDependentTasks(taskId);
    });

    return unblockedTasks;
  }

  public promoteDependentTasks(completedTaskId: string): string[] {
    const dependentTaskIds = this.db.query<{ task_id: string }>(
      `SELECT task_id FROM task_dependencies WHERE depends_on_task_id = ?`,
      completedTaskId
    ).map((r) => r.task_id);

    const promotedTaskIds: string[] = [];

    for (const depTaskId of dependentTaskIds) {
      // Check if all dependencies of depTaskId are completed (completedTaskId is considered completed)
      const incompleteDeps = this.db.query<{ count: number }>(
        `SELECT COUNT(*) as count FROM task_dependencies td
         JOIN tasks t ON td.depends_on_task_id = t.id
         WHERE td.task_id = ? AND td.depends_on_task_id != ? AND t.status != 'completed'`,
        depTaskId,
        completedTaskId
      );

      if (incompleteDeps[0]?.count === 0) {
        const res = this.db.execute(
          `UPDATE tasks SET status = 'ready', updated_at = ? WHERE id = ? AND status IN ('backlog', 'blocked')`,
          Date.now(),
          depTaskId
        );
        if (Number(res.changes) > 0) {
          promotedTaskIds.push(depTaskId);
        }
      }
    }

    return promotedTaskIds;
  }

  public listGoals(projectId: string, deduplicate: boolean = true): Goal[] {
    return this.goalRepo.listGoals(projectId, deduplicate);
  }

  public pruneDuplicateGoals(projectId: string): number {
    return this.goalRepo.pruneDuplicateGoals(projectId);
  }

  private batchGetTaskDependencies(taskIds: string[]): Map<string, string[]> {
    const depsByTaskId = new Map<string, string[]>();
    if (taskIds.length === 0) return depsByTaskId;
    const CHUNK_SIZE = 500;
    for (let i = 0; i < taskIds.length; i += CHUNK_SIZE) {
      const chunk = taskIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const depRows = this.db.query<{ task_id: string; depends_on_task_id: string }>(
        `SELECT task_id, depends_on_task_id FROM task_dependencies WHERE task_id IN (${placeholders})`,
        ...chunk
      );
      for (const d of depRows) {
        const arr = depsByTaskId.get(d.task_id) || [];
        arr.push(d.depends_on_task_id);
        depsByTaskId.set(d.task_id, arr);
      }
    }
    return depsByTaskId;
  }

  public listTasksByGoal(goalId: string): Task[] {
    const rows = this.db.query<{
      id: string;
      goal_id: string;
      title: string;
      description: string;
      assigned_agent_id: string | null;
      status: string;
      verification_spec_json: string;
      evidence_bundle_id: string | null;
      claimed_by_run_id: string | null;
      lease_expires_at: number | null;
      retry_count: number | null;
      created_at: number;
      updated_at: number;
    }>('SELECT * FROM tasks WHERE goal_id = ? ORDER BY created_at ASC', goalId);

    if (rows.length === 0) return [];
    const depsMap = this.batchGetTaskDependencies(rows.map((r) => r.id));

    return rows.map((r) => ({
      id: r.id,
      goalId: r.goal_id,
      title: r.title,
      description: r.description,
      assignedAgentId: r.assigned_agent_id ?? undefined,
      status: r.status as TaskStatus,
      verificationSpec: safeJsonParseObject(r.verification_spec_json, {}),
      evidenceBundleId: r.evidence_bundle_id ?? undefined,
      claimedByRunId: r.claimed_by_run_id ?? undefined,
      leaseExpiresAt: r.lease_expires_at ?? undefined,
      retryCount: r.retry_count ?? 0,
      dependsOnTaskIds: depsMap.get(r.id) || [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public listTasksByProject(projectId: string): Task[] {
    const rows = this.db.query<{
      id: string;
      goal_id: string;
      title: string;
      description: string;
      assigned_agent_id: string | null;
      status: string;
      verification_spec_json: string;
      evidence_bundle_id: string | null;
      claimed_by_run_id: string | null;
      lease_expires_at: number | null;
      retry_count: number | null;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT t.* FROM tasks t
       JOIN goals g ON t.goal_id = g.id
       WHERE g.project_id = ?
       ORDER BY t.created_at ASC`,
      projectId
    );

    if (rows.length === 0) return [];
    const depsMap = this.batchGetTaskDependencies(rows.map((r) => r.id));

    return rows.map((r) => ({
      id: r.id,
      goalId: r.goal_id,
      title: r.title,
      description: r.description,
      assignedAgentId: r.assigned_agent_id ?? undefined,
      status: r.status as TaskStatus,
      verificationSpec: safeJsonParseObject(r.verification_spec_json, {}),
      evidenceBundleId: r.evidence_bundle_id ?? undefined,
      claimedByRunId: r.claimed_by_run_id ?? undefined,
      leaseExpiresAt: r.lease_expires_at ?? undefined,
      retryCount: r.retry_count ?? 0,
      dependsOnTaskIds: depsMap.get(r.id) || [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public deleteTasksByGoal(goalId: string): void {
    this.db.execute('DELETE FROM tasks WHERE goal_id = ?', goalId);
  }

  public deleteTask(id: string): void {
    this.db.transactionSync(() => {
      this.db.execute('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_task_id = ?', id, id);
      this.db.execute('DELETE FROM tasks WHERE id = ?', id);
    });
  }

  public createDecision(decision: Decision): void {
    this.db.execute(
      `INSERT INTO decisions (id, project_id, task_id, decided_by_id, title, rationale, alternatives_considered_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      decision.id,
      decision.projectId,
      decision.taskId ?? null,
      decision.decidedById,
      decision.title,
      decision.rationale,
      JSON.stringify(decision.alternativesConsidered || []),
      decision.status,
      decision.createdAt
    );
  }

  public getDecision(id: string): Decision | undefined {
    const row = this.db.queryOne<{
      id: string;
      project_id: string;
      task_id: string | null;
      decided_by_id: string;
      title: string;
      rationale: string;
      alternatives_considered_json: string;
      status: string;
      created_at: number;
    }>('SELECT * FROM decisions WHERE id = ?', id);

    if (!row) return undefined;

    return {
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id ?? undefined,
      decidedById: row.decided_by_id,
      title: row.title,
      rationale: row.rationale,
      alternativesConsidered: safeJsonParseArray<string>(row.alternatives_considered_json, []),
      status: row.status as DecisionStatus,
      createdAt: row.created_at,
    };
  }

  public listDecisionsByProject(projectId: string): Decision[] {
    const rows = this.db.query<{
      id: string;
      project_id: string;
      task_id: string | null;
      decided_by_id: string;
      title: string;
      rationale: string;
      alternatives_considered_json: string;
      status: string;
      created_at: number;
    }>('SELECT * FROM decisions WHERE project_id = ? ORDER BY created_at DESC', projectId);

    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      taskId: r.task_id ?? undefined,
      decidedById: r.decided_by_id,
      title: r.title,
      rationale: r.rationale,
      alternativesConsidered: safeJsonParseArray<string>(r.alternatives_considered_json, []),
      status: r.status as DecisionStatus,
      createdAt: r.created_at,
    }));
  }

  public listDecisions(projectId: string = 'proj-kin'): Decision[] {
    return this.listDecisionsByProject(projectId);
  }

  public listAllDecisions(): Decision[] {
    const rows = this.db.query<{
      id: string;
      project_id: string;
      task_id: string | null;
      decided_by_id: string;
      title: string;
      rationale: string;
      alternatives_considered_json: string;
      status: string;
      created_at: number;
    }>('SELECT * FROM decisions ORDER BY created_at DESC');

    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      taskId: r.task_id ?? undefined,
      decidedById: r.decided_by_id,
      title: r.title,
      rationale: r.rationale,
      alternativesConsidered: safeJsonParseArray<string>(r.alternatives_considered_json, []),
      status: r.status as DecisionStatus,
      createdAt: r.created_at,
    }));
  }

  public updateDecisionStatus(id: string, status: DecisionStatus): void {
    this.db.execute('UPDATE decisions SET status = ? WHERE id = ?', status, id);
  }

  public deleteDecision(id: string): void {
    this.db.execute('DELETE FROM decisions WHERE id = ?', id);
  }
}

