/**
 * F1c persistent fake Job service.
 *
 * W3 鎼? semantics, implemented over existing tables only:
 *  - only a bounded fixture action id and bounded parameters are accepted; no shell text, no model
 *    chosen identity, budget or result;
 *  - `command_run` and `job_start` share one jobId space (`job.request_id` is the tool-call key);
 *  - the short wait defaults to 2 s and an unfinished job returns `{next:'end_turn'}` instead of a
 *    poll; a second status query in the same turn is refused with a wait hint;
 *  - the deadline defaults to 120 s and four live jobs per Task is the cap;
 *  - every simulated action has a durable, countable execution record; replay reads the original
 *    result and never executes twice;
 *  - `job` has no UNKNOWN state: an execution result that could not be observed stays in a defined
 *    non-terminal state plus a durable unknown marker, and a timeout is a terminal FAILED fact, not
 *    a proof that anything stopped.
 *
 * All writes are short synchronous SQLite transactions on the single host connection. Waiting is
 * never done inside a transaction.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';

export const JOB_STATES = ['QUEUED', 'RUNNING', 'CANCELLING', 'STOPPED', 'SUCCEEDED', 'FAILED'] as const;
export type JobState = (typeof JOB_STATES)[number];
const TERMINAL: readonly JobState[] = ['STOPPED', 'SUCCEEDED', 'FAILED'];
const LIVE: readonly JobState[] = ['QUEUED', 'RUNNING', 'CANCELLING'];

export const FIXTURE_ACTIONS = ['fixture.echo', 'fixture.sleep', 'fixture.fail', 'fixture.hang'] as const;
export type FixtureActionId = (typeof FIXTURE_ACTIONS)[number];

const EXEC_PREFIX = 'f1c:job-exec:v1:';
const STATUS_PREFIX = 'f1c:job-status:v1:';
const NOTICE_PREFIX = 'f1c:job-notice:v1:';
const UNKNOWN_PREFIX = 'f1c:job-unknown:v1:';

export interface FakeJobOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  /** Short wait before an unfinished job returns end_turn; W3 default 2 s. */
  readonly waitMs?: number;
  /** Job deadline; W3 default 120 s. */
  readonly deadlineMs?: number;
  readonly maxLivePerTask?: number;
  /** Simulated wall time per fixture action; bounded by the executor. */
  readonly durationFor?: (actionId: FixtureActionId, params: Readonly<Record<string, unknown>>) => number;
  readonly evidenceRoot?: string;
}

export interface JobStartInput {
  readonly taskId: string;
  readonly runId: string;
  readonly leaseEpoch: number;
  readonly actionId: string;
  readonly params: Readonly<Record<string, unknown>>;
  /** Host-owned tool call key; the same key replays the original job. */
  readonly requestId: string;
}

export interface JobStatusInput {
  readonly jobId: string;
  readonly taskId: string;
  readonly runId: string;
  /** Host-observed turn; the same turn may query a job at most once. */
  readonly turnId: string;
}

export interface JobCancelInput {
  readonly jobId: string;
  readonly taskId: string;
  readonly reason: string;
}

export interface JobView {
  readonly jobId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly leaseEpoch: number;
  readonly state: JobState;
  readonly stateVersion: number;
  readonly deadlineAt: string;
  readonly resultRef: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** How many times the simulated action actually executed (0 or 1 in this fake). */
  readonly executions: number;
  readonly unknown: boolean;
}

export interface JobToolResult {
  readonly jobId: string;
  readonly state: 'QUEUED' | 'RUNNING' | 'CANCELLING' | 'STOPPED' | 'SUCCEEDED' | 'FAILED';
  /** `end_turn` means: stop dispatching this tool class and wait for the completion notice. */
  readonly next?: 'end_turn';
  /** Returned instead of a state change when the same turn already queried this job. */
  readonly wait?: 'status-already-queried';
  readonly resultRef?: string;
  readonly deadlineAt?: string;
  /** True when the execution result was lost; the state is not a settlement. */
  readonly unknown?: boolean;
}

export interface JobTerminalEvent {
  readonly jobId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly leaseEpoch: number;
  readonly state: 'STOPPED' | 'SUCCEEDED' | 'FAILED';
  /**
   * completed | deadline_exceeded | cancelled | model_run_stopped | reconciled
   *
   * `reconciled` is only produced by an explicit trusted reconciliation of a lost execution; it
   * tells the effect producer that this terminal fact is repaired evidence, not an observed finish.
   */
  readonly cause: 'completed' | 'deadline_exceeded' | 'cancelled' | 'model_run_stopped' | 'reconciled';
  readonly resultRef: string | null;
  readonly evidenceRef: string;
  readonly wake: boolean;
}

export interface JobExecutionRecord {
  readonly schemaVersion: 'pisa.fake-job-exec.v1';
  readonly jobId: string;
  readonly actionId: string;
  readonly paramsDigest: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly executions: number;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly outcome: 'pending' | 'succeeded' | 'failed' | 'stopped' | 'deadline_exceeded';
}

const MAX_PARAM_BYTES = 4096;

export class FakeJobService {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #waitMs: number;
  readonly #deadlineMs: number;
  readonly #maxLive: number;
  readonly #durationFor: (actionId: FixtureActionId, params: Readonly<Record<string, unknown>>) => number;
  readonly #terminal: Array<(event: JobTerminalEvent) => void> = [];

  constructor(options: FakeJobOptions) {
    this.#db = options.db;
    this.#clock = options.clock;
    this.#waitMs = options.waitMs ?? 2_000;
    this.#deadlineMs = options.deadlineMs ?? 120_000;
    this.#maxLive = options.maxLivePerTask ?? 4;
    this.#durationFor = options.durationFor ?? defaultDuration;
  }

  onTerminal(listener: (event: JobTerminalEvent) => void): void { this.#terminal.push(listener); }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }

  #tx<T>(body: () => T): T {
    const run = (): T => {
      try { return body(); } catch (error) {
        if (error instanceof AppError) throw error;
        throw mapSqliteErrorV9(error);
      }
    };
    if (this.#db.isTransaction) return run();
    return atomic(this.#db, run as never) as T;
  }

  /* ------------------------------------------------------------------- start ---- */

  start(input: JobStartInput): JobToolResult {
    return this.#tx(() => {
      const actionId = this.#action(input.actionId);
      const params = this.#params(input.params);
      const digest = jsonDigest(params);
      const existing = this.#db.prepare('SELECT * FROM job WHERE request_id=?').get(input.requestId) as Record<string, unknown> | undefined;
      if (existing) {
        if (String(existing.task_id) !== input.taskId || String(existing.run_id) !== input.runId) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'The same job request belongs to another Task or run', {
            details: { reason: 'job-request-identity', requestId: input.requestId },
          });
        }
        const record = this.#execution(String(existing.id));
        if (record && record.paramsDigest !== digest) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'The same job request has different parameters', { details: { reason: 'job-request-params' } });
        }
        return this.#view(String(existing.id)).result;
      }
      const live = Number((this.#db.prepare(
        `SELECT COUNT(*) AS n FROM job WHERE task_id=? AND state IN ('QUEUED','RUNNING','CANCELLING')`,
      ).get(input.taskId) as { n: number }).n);
      if (live >= this.#maxLive) {
        throw new AppError('E_ADMISSION_LIMIT', 'Task already has the maximum number of live jobs', {
          details: { reason: 'job-live-limit', taskId: input.taskId, live, max: this.#maxLive },
        });
      }
      const jobId = 'job-' + randomUUID();
      const at = this.#now();
      const deadlineAt = new Date(this.#clock.now() + this.#deadlineMs).toISOString();
      this.#db.prepare('INSERT INTO job(id,request_id,task_id,run_id,lease_epoch,state,deadline_at,result_ref,state_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(jobId, input.requestId, input.taskId, input.runId, input.leaseEpoch, 'QUEUED', deadlineAt, null, 1, at);
      this.#saveExecution({
        schemaVersion: 'pisa.fake-job-exec.v1', jobId, actionId, paramsDigest: digest, params,
        executions: 0, startedAt: null, finishedAt: null, outcome: 'pending',
      });
      this.#advance(jobId);
      return this.#view(jobId).result;
    });
  }

  /* ------------------------------------------------------------------ status ---- */

  status(input: JobStatusInput): JobToolResult {
    return this.#tx(() => {
      const job = this.#job(input.jobId);
      if (!job) throw new AppError('E_NOT_FOUND', 'job', { details: { jobId: input.jobId } });
      if (String(job.task_id) !== input.taskId || String(job.run_id) !== input.runId) {
        throw new AppError('E_FORBIDDEN', 'Job belongs to another Task or run', { details: { jobId: input.jobId } });
      }
      const marker = STATUS_PREFIX + input.jobId + ':' + sha256Hex(input.turnId).slice(0, 32);
      if (this.#db.prepare('SELECT key FROM idempotency WHERE key=?').get(marker)) {
        return { jobId: input.jobId, state: String(job.state) as JobToolResult['state'], wait: 'status-already-queried', next: 'end_turn' };
      }
      this.#db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(marker, sha256Hex(stableJson([input.jobId, input.turnId])), stableJson({ jobId: input.jobId, turnId: input.turnId }), this.#now());
      this.#advance(input.jobId);
      return this.#view(input.jobId).result;
    });
  }

  /* ------------------------------------------------------------------ cancel ---- */

  cancel(input: JobCancelInput): JobToolResult {
    return this.#tx(() => {
      const job = this.#job(input.jobId);
      if (!job) throw new AppError('E_NOT_FOUND', 'job', { details: { jobId: input.jobId } });
      if (String(job.task_id) !== input.taskId) throw new AppError('E_FORBIDDEN', 'Job belongs to another Task', { details: { jobId: input.jobId } });
      if (this.isUnknown(input.jobId)) {
        throw new AppError('E_UNKNOWN_RESULT', 'Job result is unknown; a cancel cannot prove it stopped', {
          details: { reason: 'job-unknown', jobId: input.jobId },
        });
      }
      if (TERMINAL.includes(String(job.state) as JobState)) return this.#view(input.jobId).result;
      this.#move(input.jobId, 'CANCELLING', null);
      this.#finish(input.jobId, 'STOPPED', 'cancelled', null, input.reason);
      return this.#view(input.jobId).result;
    });
  }

  /**
   * Trusted reconciliation of a job whose result was lost. This is the only path that may move an
   * unknown job to a terminal state; ordinary tick/status/deadline never do.
   */
  reconcile(jobId: string, input: { readonly state: 'STOPPED' | 'SUCCEEDED' | 'FAILED'; readonly evidenceRef: string }): JobView {
    if (!input.evidenceRef || input.evidenceRef.length > 512) {
      throw new AppError('E_VALIDATION', 'Reconciliation evidence ref is required and bounded', { details: { reason: 'job-reconcile-evidence' } });
    }
    const replayRow = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get('f1c:job-reconciled:v1:' + jobId) as
      | { receipt_json?: string }
      | undefined;
    if (replayRow !== undefined) {
      // A completed reconciliation is replayed, never rewritten: the same state returns the recorded
      // result and re-notifies, so a host that lost the effect write can still catch up.
      let recorded: { state?: unknown } = {};
      try { recorded = JSON.parse(String(replayRow.receipt_json)) as { state?: unknown }; } catch { recorded = {}; }
      if (String(recorded.state ?? '') !== input.state) {
        throw new AppError('E_VALIDATION', 'Job was already reconciled to another state', {
          details: { reason: 'job-reconcile-conflict', jobId, recorded: String(recorded.state ?? ''), requested: input.state },
        });
      }
      const view = this.#view(jobId).view;
      const job = this.#job(jobId);
      if (job) {
        const event: JobTerminalEvent = {
          jobId, taskId: String(job.task_id), runId: String(job.run_id), leaseEpoch: Number(job.lease_epoch),
          state: input.state, cause: 'reconciled', resultRef: null, evidenceRef: input.evidenceRef, wake: true,
        };
        for (const listener of this.#terminal) listener(event);
      }
      return view;
    }
    if (!this.isUnknown(jobId)) {
      throw new AppError('E_VALIDATION', 'Job is not in the unknown state; reconciliation is not applicable', { details: { reason: 'job-not-unknown', jobId } });
    }
    const outcome = this.#tx(() => {
      const job = this.#job(jobId);
      if (!job) throw new AppError('E_NOT_FOUND', 'job', { details: { jobId } });
      const key = 'f1c:job-reconciled:v1:' + jobId;
      if (this.#db.prepare('SELECT key FROM idempotency WHERE key=?').get(key)) {
        return { view: this.#view(jobId).view, event: null as JobTerminalEvent | null };
      }
      this.#db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
        key, sha256Hex(stableJson([jobId, input.state])),
        stableJson({ schemaVersion: 'pisa.fake-job-reconciled.v1', jobId, state: input.state, evidenceRef: input.evidenceRef, at: this.#now() }),
        this.#now(),
      );
      const record = this.#execution(jobId);
      if (record) this.#bumpExecution(record, input.state === 'SUCCEEDED' ? 'succeeded' : input.state === 'FAILED' ? 'failed' : 'stopped', 'finish');
      this.#move(jobId, input.state, null);
      // The trusted record resolves the lost-result marker; keeping it would leave the Job reported
      // as unknown forever to status and close readers.
      this.#db.prepare('DELETE FROM idempotency WHERE key=?').run(UNKNOWN_PREFIX + jobId);
      const event: JobTerminalEvent = {
        jobId, taskId: String(job.task_id), runId: String(job.run_id), leaseEpoch: Number(job.lease_epoch),
        state: input.state, cause: 'reconciled', resultRef: null, evidenceRef: input.evidenceRef, wake: true,
      };
      return { view: this.#view(jobId).view, event };
    });
    // Notify after the transaction commits: a listener writes effect facts, and those writes must
    // not be rolled back with the Job state change.
    if (outcome.event) for (const listener of this.#terminal) listener(outcome.event);
    return outcome.view;
  }

  /** Cancellation driven by a Task stop: same job identity, distinct recorded cause. */
  cancelForRun(runId: string, reason: string): readonly JobTerminalEvent[] {
    const events = this.#tx(() => {
      const rows = this.#db.prepare(
        `SELECT id FROM job WHERE run_id=? AND state IN ('QUEUED','RUNNING','CANCELLING') ORDER BY created_at`,
      ).all(runId) as Array<{ id: string }>;
      const out: JobTerminalEvent[] = [];
      for (const row of rows) {
        this.#move(row.id, 'CANCELLING', null);
        out.push(this.#finish(row.id, 'STOPPED', 'model_run_stopped', null, reason));
      }
      return out;
    });
    for (const event of events) for (const listener of this.#terminal) listener(event);
    return events;
  }

  /* -------------------------------------------------------------------- tick ---- */

  /** Advance every live job against the clock. Every terminal transition notifies exactly once. */
  tick(): readonly JobTerminalEvent[] {
    const events = this.#tx(() => {
      const rows = this.#db.prepare(
        `SELECT id,state,deadline_at FROM job WHERE state IN ('QUEUED','RUNNING','CANCELLING') ORDER BY created_at`,
      ).all() as Array<{ id: string; state: string; deadline_at: string }>;
      const out: JobTerminalEvent[] = [];
      for (const row of rows) {
        const event = this.#advance(row.id);
        if (event) out.push(event);
      }
      return out;
    });
    for (const event of events) for (const listener of this.#terminal) listener(event);
    return events;
  }

  /* ----------------------------------------------------------------- recovery ---- */

  /**
   * Host restart. A job whose execution was live under a dead process is NOT re-executed: it stays
   * in its non-terminal state and gains a durable unknown marker the close/effect paths must treat
   * as unknown. Terminal jobs are left untouched.
   */
  recover(): { readonly scanned: number; readonly unknown: readonly string[]; readonly replayed: readonly string[] } {
    return this.#tx(() => {
      const rows = this.#db.prepare(
        `SELECT id,state FROM job WHERE state IN ('QUEUED','RUNNING','CANCELLING') ORDER BY created_at`,
      ).all() as Array<{ id: string; state: string }>;
      const unknown: string[] = [];
      for (const row of rows) {
        const key = UNKNOWN_PREFIX + row.id;
        if (this.#db.prepare('SELECT key FROM idempotency WHERE key=?').get(key)) { unknown.push(row.id); continue; }
        this.#db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
          key, sha256Hex(stableJson([row.id, row.state])),
          stableJson({ schemaVersion: 'pisa.fake-job-unknown.v1', jobId: row.id, stateAtRecovery: row.state, reason: 'host-restart', at: this.#now() }),
          this.#now(),
        );
        unknown.push(row.id);
      }
      return { scanned: rows.length, unknown, replayed: [] };
    });
  }

  /* ------------------------------------------------------------------- reads ---- */

  job(jobId: string): JobView | null { return this.#view(jobId).view; }

  listForTask(taskId: string): readonly JobView[] {
    const rows = this.#db.prepare('SELECT id FROM job WHERE task_id=? ORDER BY created_at, id').all(taskId) as Array<{ id: string }>;
    return rows.map(row => this.#view(row.id).view);
  }

  execution(jobId: string): JobExecutionRecord | null { return this.#execution(jobId); }

  executionCount(jobId: string): number { return this.#execution(jobId)?.executions ?? 0; }

  isUnknown(jobId: string): boolean { return !!this.#db.prepare('SELECT key FROM idempotency WHERE key=?').get(UNKNOWN_PREFIX + jobId); }

  /* ------------------------------------------------------------------ internals ---- */

  #advance(jobId: string): JobTerminalEvent | null {
    const job = this.#job(jobId);
    if (!job) return null;
    // A job whose execution result was lost is permanently unresolved under the ordinary clock:
    // neither a tick nor the deadline may synthesise success or failure. Only an explicit
    // reconciliation (reconcile()) may move it.
    if (this.isUnknown(jobId)) return null;
    const state = String(job.state) as JobState;
    if (TERMINAL.includes(state)) return null;
    const record = this.#execution(jobId);
    if (!record) return null;
    const now = this.#clock.now();
    const deadline = Date.parse(String(job.deadline_at));
    if (now >= deadline) {
      if (state === 'RUNNING') this.#bumpExecution(record, 'deadline_exceeded');
      return this.#finish(jobId, 'FAILED', 'deadline_exceeded', null, `deadline:${String(job.deadline_at)}`);
    }
    const actionId = record.actionId as FixtureActionId;
    const params = this.#paramsOf(jobId);
    const duration = this.#durationFor(actionId, params);
    if (state === 'QUEUED') {
      this.#move(jobId, 'RUNNING', null);
      this.#bumpExecution(record, 'pending', 'start');
      if (record.actionId === 'fixture.hang') return null;
      if (record.actionId === 'fixture.fail') {
        const result = this.#resultArtifact(jobId, 'FAILED', { reason: 'fixture-failure' });
        return this.#finish(jobId, 'FAILED', 'completed', result, 'fixture:fail');
      }
      if (duration <= 0) {
        const result = this.#resultArtifact(jobId, 'SUCCEEDED', { actionId: record.actionId, paramsDigest: record.paramsDigest });
        return this.#finish(jobId, 'SUCCEEDED', 'completed', result, 'fixture:immediate');
      }
      return null;
    }
    if (state === 'RUNNING') {
      const startedAt = record.startedAt === null ? Date.parse(String(job.created_at)) : Date.parse(record.startedAt);
      if (record.actionId === 'fixture.hang') return null;
      if (now - startedAt >= duration) {
        const result = this.#resultArtifact(jobId, 'SUCCEEDED', { actionId: record.actionId, paramsDigest: record.paramsDigest });
        return this.#finish(jobId, 'SUCCEEDED', 'completed', result, 'fixture:completed');
      }
      return null;
    }
    return null;
  }

  #finish(jobId: string, state: 'STOPPED' | 'SUCCEEDED' | 'FAILED', cause: JobTerminalEvent['cause'], resultRef: string | null,
    evidenceRef: string): JobTerminalEvent {
    const job = this.#job(jobId);
    if (!job) throw new AppError('E_NOT_FOUND', 'job', { details: { jobId } });
    this.#move(jobId, state, resultRef);
    const record = this.#execution(jobId);
    if (record) this.#bumpExecution(record, state === 'SUCCEEDED' ? 'succeeded' : state === 'STOPPED' ? 'stopped' : (cause === 'deadline_exceeded' ? 'deadline_exceeded' : 'failed'), 'finish');
    const noticeKey = NOTICE_PREFIX + jobId;
    const first = !this.#db.prepare('SELECT key FROM idempotency WHERE key=?').get(noticeKey);
    if (first) {
      this.#db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
        noticeKey, sha256Hex(stableJson([jobId, state])),
        stableJson({ schemaVersion: 'pisa.fake-job-notice.v1', jobId, state, cause, evidenceRef, at: this.#now() }),
        this.#now(),
      );
    }
    return {
      jobId, taskId: String(job.task_id), runId: String(job.run_id), leaseEpoch: Number(job.lease_epoch),
      state, cause, resultRef, evidenceRef, wake: first,
    };
  }

  #move(jobId: string, state: JobState, resultRef: string | null): void {
    const changed = this.#db.prepare('UPDATE job SET state=?, result_ref=?, state_version=state_version+1 WHERE id=?')
      .run(state, resultRef, jobId).changes;
    if (Number(changed) !== 1) throw new AppError('E_INTERNAL', 'Job state move did not apply', { details: { jobId } });
  }

  #job(jobId: string): Record<string, unknown> | undefined {
    return this.#db.prepare('SELECT * FROM job WHERE id=?').get(jobId) as Record<string, unknown> | undefined;
  }

  #view(jobId: string): { view: JobView; result: JobToolResult } {
    const job = this.#job(jobId);
    if (!job) throw new AppError('E_NOT_FOUND', 'job', { details: { jobId } });
    const record = this.#execution(jobId);
    const state = String(job.state) as JobState;
    const view: JobView = {
      jobId, taskId: String(job.task_id), runId: String(job.run_id), leaseEpoch: Number(job.lease_epoch),
      state, stateVersion: Number(job.state_version), deadlineAt: String(job.deadline_at),
      resultRef: job.result_ref === null ? null : String(job.result_ref), createdAt: String(job.created_at),
      updatedAt: this.#now(), executions: record?.executions ?? 0, unknown: this.isUnknown(jobId),
    };
    const result: JobToolResult = {
      jobId, state,
      ...(LIVE.includes(state) ? { next: 'end_turn' as const } : {}),
      ...(view.resultRef === null ? {} : { resultRef: view.resultRef }),
      deadlineAt: view.deadlineAt,
      ...(view.unknown ? { unknown: true } : {}),
    };
    return { view, result };
  }

  #execution(jobId: string): JobExecutionRecord | null {
    const row = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(EXEC_PREFIX + jobId) as { receipt_json?: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(String(row.receipt_json)) as JobExecutionRecord; } catch { return null; }
  }

  #saveExecution(record: JobExecutionRecord): void {
    this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
      EXEC_PREFIX + record.jobId, sha256Hex(stableJson(record)), stableJson(record), this.#now(),
    );
  }

  #bumpExecution(record: JobExecutionRecord, outcome: JobExecutionRecord['outcome'], phase?: 'start' | 'finish'): void {
    const at = this.#now();
    const next: JobExecutionRecord = {
      ...record,
      executions: record.executions + (phase === 'start' ? 1 : 0),
      startedAt: phase === 'start' ? at : record.startedAt,
      finishedAt: phase === 'finish' ? at : record.finishedAt,
      outcome: outcome === 'pending' ? record.outcome : outcome,
    };
    this.#saveExecution(next);
  }

  #paramsOf(jobId: string): Readonly<Record<string, unknown>> {
    return this.#execution(jobId)?.params ?? {};
  }

  #resultArtifact(jobId: string, outcome: string, payload: Record<string, unknown>): string {
    const document = {
      schemaVersion: 'pisa.fake-job-result.v1', jobId, outcome,
      ...payload, producedAt: this.#now(),
    };
    const bytes = Buffer.from(stableJson(document), 'utf8');
    const digest = sha256Hex(bytes);
    const existing = this.#db.prepare('SELECT id FROM artifact WHERE digest=?').get(digest) as { id?: string } | undefined;
    if (existing) return String(existing.id);
    const id = 'f1c-job-' + digest.slice(0, 32);
    this.#db.prepare('INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)')
      .run(id, digest, 'application/json', bytes.length, this.#now());
    this.#db.prepare('INSERT INTO artifact_version(id,artifact_id,version,manifest_json,producer_run_id,parents_json,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(`${id}-v1`, id, 1, '{}', 'f1c-fake-job', '[]', this.#now());
    return id;
  }

  #action(value: string): FixtureActionId {
    if (typeof value !== 'string' || !(FIXTURE_ACTIONS as readonly string[]).includes(value)) {
      throw new AppError('E_VALIDATION', 'Unsupported fixture action id', { details: { reason: 'fixture-action', actionId: value } });
    }
    return value as FixtureActionId;
  }

  #params(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new AppError('E_VALIDATION', 'Job parameters must be an object', { details: { reason: 'job-params' } });
    }
    const text = stableJson(value);
    if (text.length > MAX_PARAM_BYTES) {
      throw new AppError('E_VALIDATION', 'Job parameters exceed the bound', { details: { reason: 'job-params-size', bytes: text.length } });
    }
    const allowed = new Set(['label', 'durationMs']);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) throw new AppError('E_VALIDATION', 'Job parameter is not in the fixture allowlist', { details: { reason: 'job-param-key', key } });
    }
    if (value.durationMs !== undefined) {
      const duration = value.durationMs;
      if (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration < 0 || duration > 600_000) {
        throw new AppError('E_VALIDATION', 'durationMs must be a bounded non-negative integer', { details: { reason: 'job-duration' } });
      }
    }
    if (value.label !== undefined && (typeof value.label !== 'string' || value.label.length > 128)) {
      throw new AppError('E_VALIDATION', 'label must be a bounded string', { details: { reason: 'job-label' } });
    }
    return { ...value };
  }
}

function defaultDuration(actionId: FixtureActionId, params: Readonly<Record<string, unknown>>): number {
  switch (actionId) {
    case 'fixture.echo': return 0;
    case 'fixture.sleep': return typeof params.durationMs === 'number' ? params.durationMs : 5_000;
    case 'fixture.fail': return 0;
    case 'fixture.hang': return Number.POSITIVE_INFINITY;
    default: return 0;
  }
}

export function jobRequestKey(runId: string, toolCallId: string): string {
  return `job:${runId}:${toolCallId}`;
}
