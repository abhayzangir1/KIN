// ============================================================================
// KIN IN-APP SCHEDULER & TIMED AUTONOMY ENGINE
// Durable Antigravity-style scheduler: one-shot timers & recurring cron.
// Agents sleep rather than busy-polling; wakes agents without GPU looping.
// ============================================================================

import { KinDatabase } from '../storage/db.js';
import { Schedule, ScheduleType, ScheduleStatus, ScheduleAttempt } from '../domain/types.js';
import { validateCronExpression, getNextCronOccurrence } from './cron_calendar.js';
import { v4 as uuidv4 } from 'uuid';
import { SecretBroker } from '../security/secret_broker.js';
import { EventLedger } from '../security/event_ledger.js';

export interface CreateOneShotParams {
  projectId: string;
  channelId: string;
  targetAgentId?: string;
  prompt: string;
  durationSeconds: number;
  timerCondition?: string;
}

export interface CreateCronParams {
  projectId?: string;
  channelId: string;
  targetAgentId?: string;
  prompt?: string;
  name?: string;
  cronExpression: string;
  maxIterations?: number;
  exactTiming?: boolean;
  jitterSeconds?: number;
}

export type ScheduleFireCallback = (schedule: Schedule) => Promise<void> | void;
type ScheduleStageCallback = (schedule: Schedule) => (() => void) | void;
type ScheduleDispatcher =
  | { type: 'callback'; run: ScheduleFireCallback }
  | { type: 'transaction'; run: ScheduleStageCallback };

type DispatchMode = 'tick' | 'manual' | 'retry';

interface DispatchClaim {
  id: string;
  schedule: Schedule;
}

export class SchedulerService {
  private db: KinDatabase;
  private timerHandle: NodeJS.Timeout | null = null;
  private dispatcher?: ScheduleDispatcher;
  private onUpdateCallback?: (schedule: Schedule, fired: boolean) => void;
  private isEvaluating: boolean = false;

  constructor(db: KinDatabase) {
    this.db = db;
  }

  /**
   * Registers callback invoked when a timer or cron trigger fires.
   */
  public onScheduleFired(cb: ScheduleFireCallback): void {
    this.dispatcher = { type: 'callback', run: cb };
  }

  /** Stages DB changes atomically with schedule state and returns post-commit work. */
  public stageScheduleDispatch(callback: ScheduleStageCallback): void {
    this.dispatcher = { type: 'transaction', run: callback };
  }

  public onScheduleUpdated(callback: (schedule: Schedule, fired: boolean) => void): void {
    this.onUpdateCallback = callback;
  }

  /**
   * Starts background evaluation loop (ticks every 1000ms).
   */
  public start(): void {
    if (this.timerHandle) return;
    this.timerHandle = setInterval(() => {
      if (this.db.closed) return;
      this.evaluatePendingSchedules().catch((err) => {
        if (!this.db.closed) {
          console.error('[KIN SCHEDULER] Evaluation error:', err);
        }
      });
    }, 1000);
    if (this.timerHandle && typeof (this.timerHandle as any).unref === 'function') {
      (this.timerHandle as any).unref();
    }
  }

  /**
   * Stops background evaluation loop.
   */
  public stop(): void {
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
  }

  /**
   * Creates an Antigravity-style one-shot timer that fires once after DurationSeconds.
   */
  public createOneShotTimer(params: CreateOneShotParams): Schedule {
    const id = `sched-${uuidv4()}`;
    const now = Date.now();
    const durationSec = Math.max(1, params.durationSeconds);
    const nextRunAt = now + durationSec * 1000;

    const schedule: Schedule = {
      id,
      projectId: params.projectId,
      channelId: params.channelId,
      targetAgentId: params.targetAgentId,
      type: 'one_shot',
      prompt: params.prompt,
      durationSeconds: durationSec,
      timerCondition: params.timerCondition || 'never',
      currentIterations: 0,
      status: 'active',
      nextRunAt,
      createdAt: now,
      updatedAt: now,
    };

    this.db.execute(
      `INSERT INTO schedules (id, project_id, channel_id, target_agent_id, requested_target_agent_id, type, prompt, duration_seconds, cron_expression, timer_condition, max_iterations, current_iterations, status, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, 0, 'active', ?, ?, ?)`,
      schedule.id,
      schedule.projectId,
      schedule.channelId,
      schedule.targetAgentId ?? null,
      schedule.targetAgentId ?? null,
      schedule.type,
      schedule.prompt,
      schedule.durationSeconds ?? null,
      schedule.timerCondition ?? 'never',
      schedule.nextRunAt,
      schedule.createdAt,
      schedule.updatedAt
    );

    return schedule;
  }

  /**
   * Creates a recurring cron schedule with real calendar validation and scheduling.
   */
  public createCronSchedule(params: CreateCronParams): Schedule {
    const validation = validateCronExpression(params.cronExpression);
    if (!validation.valid) {
      throw new Error(`Invalid cron expression '${params.cronExpression}': ${validation.error}`);
    }

    const id = `sched-${uuidv4()}`;
    const now = Date.now();
    const nextRunDate = getNextCronOccurrence(params.cronExpression, now);
    let nextRunAt = nextRunDate.getTime();
    if (!params.exactTiming) {
      const jitterMs = (params.jitterSeconds !== undefined ? params.jitterSeconds : Math.floor(Math.random() * 4)) * 1000;
      nextRunAt += jitterMs;
    }

    const derivedProjectId = params.projectId || this.db.queryOne<{ project_id: string }>(
      'SELECT project_id FROM channels WHERE id = ?',
      params.channelId
    )?.project_id || 'proj-kin';

    const prompt = params.prompt || params.name || 'Scheduled execution';

    const schedule: Schedule = {
      id,
      projectId: derivedProjectId,
      channelId: params.channelId,
      targetAgentId: params.targetAgentId,
      type: 'cron',
      prompt,
      cronExpression: params.cronExpression,
      exactTiming: Boolean(params.exactTiming),
      jitterSeconds: params.jitterSeconds,
      maxIterations: params.maxIterations,
      currentIterations: 0,
      status: 'active',
      nextRunAt,
      createdAt: now,
      updatedAt: now,
    };

    this.db.execute(
      `INSERT INTO schedules (id, project_id, channel_id, target_agent_id, requested_target_agent_id, type, name, prompt, duration_seconds, cron_expression, timer_condition, exact_timing, jitter_seconds, max_iterations, current_iterations, status, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'never', ?, ?, ?, 0, 'active', ?, ?, ?)`,
      schedule.id,
      schedule.projectId,
      schedule.channelId,
      schedule.targetAgentId ?? null,
      schedule.targetAgentId ?? null,
      schedule.type,
      params.name ?? null,
      schedule.prompt,
      schedule.cronExpression ?? null,
      params.exactTiming ? 1 : 0,
      params.jitterSeconds ?? null,
      schedule.maxIterations ?? null,
      schedule.nextRunAt,
      schedule.createdAt,
      schedule.updatedAt
    );

    return schedule;
  }

  /**
   * Cancels an active schedule.
   */
  public cancelSchedule(id: string): boolean {
    const result = this.db.execute(
      "UPDATE schedules SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('active', 'paused') AND dispatch_claim_id IS NULL",
      Date.now(),
      id
    );
    return Number(result.changes) === 1;
  }

  /**
   * Lists all schedules for a project.
   */
  public listSchedules(projectId: string): Schedule[] {
    const rows = this.db.query<any>(
      `SELECT * FROM schedules WHERE project_id = ? ORDER BY created_at DESC`,
      projectId
    );

    return rows.map((r) => this.mapRowToSchedule(r));
  }

  /**
   * Lists all schedules across all projects.
   */
  public listAllSchedules(): Schedule[] {
    const rows = this.db.query<any>(
      `SELECT * FROM schedules ORDER BY created_at DESC`
    );

    return rows.map((r) => this.mapRowToSchedule(r));
  }

  public getSchedule(id: string): Schedule | undefined {
    const row = this.db.queryOne<any>(
      `SELECT * FROM schedules WHERE id = ?`,
      id
    );

    return row ? this.mapRowToSchedule(row) : undefined;
  }

  /**
   * Manually fires a schedule immediately.
   */
  public async triggerSchedule(id: string): Promise<boolean> {
    try {
      const res = await this.triggerScheduleNow(id);
      return !!res;
    } catch (err) {
      console.error('[scheduler] triggerSchedule error:', err);
      return false;
    }
  }

  /**
   * Returns active timers/cron for a project.
   */
  public getActiveSchedules(projectId: string): Schedule[] {
    const rows = this.db.query<any>(
      `SELECT * FROM schedules WHERE project_id = ? AND status = 'active' ORDER BY next_run_at ASC`,
      projectId
    );

    return rows.map((r) => this.mapRowToSchedule(r));
  }

  /**
   * Evaluates and fires any schedules whose nextRunAt timestamp has arrived.
   */
  public async evaluatePendingSchedules(): Promise<Schedule[]> {
    if (this.isEvaluating || this.db.closed) return [];
    this.isEvaluating = true;
    try {
      this.pauseInterruptedDispatches();
      const dueAt = Date.now();
      const rows = this.db.query<{ id: string }>(
        "SELECT id FROM schedules WHERE status = 'active' AND dispatch_claim_id IS NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
        dueAt
      );

      const fired: Schedule[] = [];
      for (const { id } of rows) {
        if (this.db.closed) break;
        const result = await this.dispatchOccurrence(id, 'tick', dueAt);
        if (result && !result.error) fired.push(result.schedule);
      }
      return fired;
    } finally {
      this.isEvaluating = false;
    }
  }

  public shouldCancelTimerCondition(schedule: Schedule): boolean {
    if (!schedule.timerCondition || schedule.timerCondition === 'never') return false;
    const condition = schedule.timerCondition.trim();
    if (condition === 'any') {
      const recent = this.db.queryOne<{ id: string }>(
        `SELECT id FROM messages WHERE channel_id = ? AND created_at > ? LIMIT 1`,
        schedule.channelId,
        schedule.createdAt
      );
      return !!recent;
    } else {
      const senderMatch = this.db.queryOne<{ id: string }>(
        `SELECT id FROM messages WHERE channel_id = ? AND sender_id = ? AND created_at > ? LIMIT 1`,
        schedule.channelId,
        condition,
        schedule.createdAt
      );
      return !!senderMatch;
    }
  }

  /**
   * Retained for backward-compatibility with interval helper tests.
   */
  public parseCronIntervalSeconds(expr: string): number {
    const trimmed = expr.trim();
    // Bare seconds or seconds notation: '30', '30s', '45s', '*/30s', or '*/30'
    const secMatch = trimmed.match(/^(\*\/)?(\d+)\s*s?$/i);
    if (secMatch) {
      return Math.max(5, parseInt(secMatch[2], 10));
    }

    // Minute intervals: '*/5 * * * *'
    const minMatch = trimmed.match(/^\*\/(\d+)/);
    if (minMatch) {
      const minutes = parseInt(minMatch[1], 10);
      return Math.max(10, minutes * 60);
    }

    // Daily: '0 0 * * *' or '30 2 * * *'
    if (/^\d+\s+\d+\s+\*\s+\*\s+\*/.test(trimmed)) {
      return 86400;
    }

    // Hourly with interval: '0 */2 * * *'
    const hourIntervalMatch = trimmed.match(/^\d+\s+\*\/(\d+)\s+\*\s+\*\s+\*/);
    if (hourIntervalMatch) {
      const hours = parseInt(hourIntervalMatch[1], 10);
      return Math.max(3600, hours * 3600);
    }

    // Hourly: '0 * * * *'
    if (trimmed.startsWith('0 *')) return 3600;

    // Every minute: '* * * * *' or fallback
    return 60;
  }

  /**
   * Manually triggers an active schedule immediately without waiting for nextRunAt.
   * Enforces that the schedule is active and has not reached its maxIterations limit.
   */
  public async triggerScheduleNow(id: string): Promise<Schedule | null> {
    return this.trigger(id, 'manual');
  }

  /** Retries a failed dispatch without making it eligible for the timer tick. */
  public async retrySchedule(id: string): Promise<Schedule | null> {
    return this.trigger(id, 'retry');
  }

  private async trigger(id: string, mode: 'manual' | 'retry'): Promise<Schedule | null> {
    const result = await this.dispatchOccurrence(id, mode);
    if (!result) return null;
    if (result.error) throw result.error;
    return result.schedule;
  }

  private claimDispatch(
    id: string,
    mode: DispatchMode,
    dueAt?: number
  ): DispatchClaim | null {
    return this.db.transactionSync(() => {
      const row = this.db.queryOne<Record<string, unknown>>('SELECT * FROM schedules WHERE id = ?', id);
      if (!row) return null;
      const schedule = this.mapRowToSchedule(row);
      const expectedStatus = mode === 'retry' ? 'failed' : 'active';
      if (schedule.status !== expectedStatus) {
        if (mode === 'tick') return null;
        const action = mode === 'retry' ? 'retry' : 'trigger';
        throw new Error(`Cannot ${action} schedule '${id}': status is '${schedule.status}', expected '${expectedStatus}'.`);
      }
      if (schedule.dispatchInProgress) {
        if (mode === 'tick') return null;
        throw new Error(`Schedule '${id}' dispatch is already in progress.`);
      }
      if (schedule.maxIterations !== undefined && (schedule.currentIterations ?? 0) >= schedule.maxIterations) {
        if (mode === 'tick') return null;
        throw new Error(`Cannot trigger schedule '${id}': maxIterations limit of ${schedule.maxIterations} reached.`);
      }
      if (dueAt !== undefined) {
        if (schedule.nextRunAt > dueAt) return null;
        if (schedule.type === 'one_shot' && this.shouldCancelTimerCondition(schedule)) {
          this.cancelSchedule(id);
          return null;
        }
      }
      if (!this.dispatcher) {
        if (mode === 'tick') return null;
        throw new Error('No scheduler dispatch handler is registered.');
      }

      const claimId = uuidv4();
      this.db.execute(
        'UPDATE schedules SET dispatch_claim_id = ?, dispatch_owner_pid = ? WHERE id = ?',
        claimId,
        process.pid,
        id
      );
      return { id: claimId, schedule };
    });
  }

  private async dispatchOccurrence(id: string, mode: DispatchMode, dueAt?: number): Promise<{
    schedule: Schedule;
    error?: Error;
  } | null> {
    const dispatcher = this.dispatcher;
    if (dispatcher?.type === 'transaction') {
      const result = this.db.transactionSync(() => {
        const claim = this.claimDispatch(id, mode, dueAt);
        if (!claim) return null;
        let afterCommit: (() => void) | void = undefined;
        let error: Error | undefined;
        try {
          afterCommit = this.db.transactionSync(() => dispatcher.run(claim.schedule));
        } catch (err) {
          error = this.sanitizeDispatchError(err);
        }
        return { ...this.finalizeDispatch(claim, mode, error), afterCommit };
      });
      if (!result) return null;
      try {
        result.afterCommit?.();
      } catch (err) {
        console.error('[KIN SCHEDULER] Could not publish a committed dispatch:', this.sanitizeDispatchError(err));
      }
      this.notifyUpdate(result.schedule, !result.error);
      return result;
    }

    const claim = this.claimDispatch(id, mode, dueAt);
    if (!claim || !dispatcher) return null;
    this.notifyUpdate({ ...claim.schedule, dispatchInProgress: true }, false);
    let error: Error | undefined;
    try {
      await dispatcher.run(claim.schedule);
    } catch (err) {
      error = this.sanitizeDispatchError(err);
    }
    const result = this.finalizeDispatch(claim, mode, error);
    this.notifyUpdate(result.schedule, !error);
    return result;
  }

  private finalizeDispatch(claim: DispatchClaim, mode: DispatchMode, error?: Error): { schedule: Schedule; error?: Error } {
    const { schedule } = claim;
    const attemptNumber = (schedule.currentIterations ?? 0) + 1;
    const completedAt = Date.now();
    const recurring = schedule.type === 'cron';
    const reachedLimit = schedule.maxIterations !== undefined && attemptNumber >= schedule.maxIterations;
    let status: ScheduleStatus;
    if (error) {
      status = recurring ? 'active' : 'failed';
    } else {
      status = recurring && !reachedLimit ? 'active' : 'completed';
    }

    let nextRunAt = schedule.nextRunAt;
    if (recurring && (!error || mode === 'tick')) {
      nextRunAt = !error && reachedLimit
        ? completedAt
        : getNextCronOccurrence(schedule.cronExpression || '*/1 * * * *', completedAt).getTime();
      if (!error && mode === 'tick' && !reachedLimit && !schedule.exactTiming) {
        const maxJitter = Math.max(0, schedule.jitterSeconds ?? 3);
        nextRunAt += Math.floor(Math.random() * (maxJitter + 1)) * 1000;
      }
    }

    const finalized = this.db.transactionSync(() => {
      const update = this.db.execute(
        `UPDATE schedules SET status = ?, current_iterations = ?, last_run_at = ?, next_run_at = ?,
         last_error = ?, updated_at = ?, dispatch_claim_id = NULL, dispatch_owner_pid = NULL
         WHERE id = ? AND dispatch_claim_id = ?`,
        status,
        error ? (schedule.currentIterations ?? 0) : attemptNumber,
        error ? (schedule.lastRunAt ?? null) : completedAt,
        nextRunAt,
        error?.message ?? null,
        completedAt,
        schedule.id,
        claim.id
      );
      if (Number(update.changes) !== 1) return undefined;
      this.recordAttempt(schedule.id, attemptNumber, error ? 'failure' : 'success', error?.message, completedAt);
      return this.getSchedule(schedule.id);
    });
    if (!finalized) throw new Error(`Schedule '${schedule.id}' was removed before its dispatch could be recorded.`);
    return { schedule: finalized, error };
  }

  private sanitizeDispatchError(err: unknown): Error {
    return new Error(SecretBroker.getInstance(this.db).redactSecrets(err instanceof Error ? err.message : String(err)));
  }

  private notifyUpdate(schedule: Schedule, fired: boolean): void {
    try {
      this.onUpdateCallback?.(schedule, fired);
    } catch (err) {
      console.error('[KIN SCHEDULER] Could not publish a schedule state update:', this.sanitizeDispatchError(err));
    }
  }

  private pauseInterruptedDispatches(): void {
    const dispatches = this.db.query<{ id: string; dispatch_claim_id: string; dispatch_owner_pid: number }>(
      'SELECT id, dispatch_claim_id, dispatch_owner_pid FROM schedules WHERE dispatch_claim_id IS NOT NULL AND dispatch_owner_pid <> ?',
      process.pid
    );
    for (const dispatch of dispatches) {
      try {
        process.kill(dispatch.dispatch_owner_pid, 0);
        continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }

      // The callback may have committed a side effect before the process exited.
      // Pause for operator review instead of replaying an uncertain dispatch.
      const update = this.db.execute(
        `UPDATE schedules SET status = 'paused', dispatch_claim_id = NULL, dispatch_owner_pid = NULL,
         last_error = ?, updated_at = ? WHERE id = ? AND dispatch_claim_id = ?`,
        'Dispatch was interrupted. Verify the result before creating a replacement schedule.',
        Date.now(),
        dispatch.id,
        dispatch.dispatch_claim_id
      );
      if (Number(update.changes) === 1) {
        const schedule = this.getSchedule(dispatch.id);
        if (schedule) this.notifyUpdate(schedule, false);
      }
    }
  }

  private recordAttempt(
    scheduleId: string,
    attemptNumber: number,
    status: 'success' | 'failure',
    errorMessage: string | undefined,
    executedAt: number
  ): void {
    EventLedger.ensureInitialized(this.db).record({
      eventType: 'schedule_attempt',
      entityType: 'schedule',
      entityId: scheduleId,
      payload: { attemptNumber, status, errorMessage, executedAt },
    });
  }

  /**
   * Retrieves durable attempt execution history for a schedule from event_journal.
   */
  public getScheduleAttempts(scheduleId: string): ScheduleAttempt[] {
    try {
      const rows = this.db.query<{
        id: number;
        payload_json: string;
        created_at: number;
      }>(
        `SELECT id, payload_json, created_at FROM event_journal WHERE entity_type = 'schedule' AND entity_id = ? AND event_type = 'schedule_attempt' ORDER BY id ASC`,
        scheduleId
      );
      return rows.map((r) => {
        let payload: any = {};
        try {
          payload = JSON.parse(r.payload_json);
        } catch (parseErr) {
          console.warn(`[Scheduler] Failed to parse payload_json for attempt ${r.id}:`, parseErr);
        }
        return {
          id: `att-${r.id}`,
          scheduleId,
          attemptNumber: payload.attemptNumber ?? 1,
          status: (payload.status as 'success' | 'failure') ?? 'failure',
          errorMessage: payload.errorMessage ?? undefined,
          executedAt: r.created_at,
        };
      });
    } catch (dbErr) {
      console.warn(`[Scheduler] Failed to query attempts for schedule ${scheduleId}:`, dbErr);
      return [];
    }
  }

  private mapRowToSchedule(row: any): Schedule {
    return {
      id: row.id,
      projectId: row.project_id,
      channelId: row.channel_id,
      targetAgentId: row.requested_target_agent_id ?? row.target_agent_id ?? undefined,
      type: row.type as ScheduleType,
      prompt: row.prompt,
      durationSeconds: row.duration_seconds ?? undefined,
      cronExpression: row.cron_expression ?? undefined,
      timerCondition: row.timer_condition ?? 'never',
      exactTiming: Boolean(row.exact_timing),
      jitterSeconds: row.jitter_seconds ?? undefined,
      maxIterations: row.max_iterations ?? undefined,
      currentIterations: row.current_iterations,
      status: row.status as ScheduleStatus,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at ?? undefined,
      lastError: row.last_error ?? undefined,
      dispatchInProgress: row.dispatch_claim_id == null ? undefined : true,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

export { SchedulerService as Scheduler };
