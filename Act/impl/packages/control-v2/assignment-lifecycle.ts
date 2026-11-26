/**
 * F1c assignment lifecycle adapter.
 *
 * A control operation never rewrites an old run into a new identity: stopping releases the current
 * assignment, and resume/revise create a *new* runId with a *new* assignment and lease epoch. The
 * work-item fact chain is the only place that binds a work item to that assignment, and the frozen
 * transitions there are respected (runnable -> waiting -> runnable, never invented).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';

export interface AssignmentRow {
  readonly id: string;
  readonly taskId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly owner: string;
  readonly leaseEpoch: number;
  readonly leaseUntil: string;
  readonly status: string;
}

export interface WorkItemRow {
  readonly workItemId: string;
  readonly factVersion: number;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly toState: 'runnable' | 'running' | 'waiting' | 'finished';
  readonly waitKind: string | null;
  readonly waitRef: string | null;
  readonly runId: string | null;
  readonly assignmentId: string | null;
}

export interface AssignmentLifecycleOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
}

/** D2: durable proof required before an expired lease may be released (never status alone). */
export interface AssignmentReleaseProof {
  /** No `w2f_run` row ever existed for the assignment's run: registration precedes spawn. */
  readonly kind: 'never-spawned' | 'exit-observed' | 'already-stopped';
  /** Sourced observation (run row absence, OS exit, or existing stop fact) — bounded text. */
  readonly evidenceRef: string;
}

export interface ExpiredReleaseResult {
  readonly id: string;
  readonly changed: number;
  /** The row was already released by an earlier attempt; the fact is idempotent. */
  readonly alreadyReleased: boolean;
}

/**
 * A lease is expired only when it parses and its instant is not after `nowMs`. An unparsable
 * timestamp is NOT taken over (conservative: no release without a proven expiry).
 */
export function isLeaseExpired(row: Pick<AssignmentRow, 'leaseUntil'>, nowMs: number): boolean {
  const until = Date.parse(row.leaseUntil);
  return Number.isFinite(until) && until <= nowMs;
}

export class AssignmentLifecycle {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;

  constructor(options: AssignmentLifecycleOptions) {
    this.#db = options.db;
    this.#clock = options.clock;
  }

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

  assignment(assignmentId: string): AssignmentRow | null {
    const row = this.#db.prepare('SELECT * FROM assignment WHERE id=?').get(assignmentId) as Record<string, unknown> | undefined;
    return row ? mapAssignment(row) : null;
  }

  activeAssignment(taskId: string): AssignmentRow | null {
    const row = this.#db.prepare(
      "SELECT * FROM assignment WHERE task_id=? AND status IN ('active','recovering') ORDER BY created_at DESC LIMIT 1",
    ).get(taskId) as Record<string, unknown> | undefined;
    return row ? mapAssignment(row) : null;
  }

  workItem(workItemId: string): WorkItemRow | null {
    const row = this.#db.prepare('SELECT * FROM w2f_work_item_current WHERE work_item_id=?').get(workItemId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      workItemId: String(row.work_item_id), factVersion: Number(row.fact_version), taskId: String(row.task_id),
      taskRevision: Number(row.task_revision), toState: String(row.to_state) as WorkItemRow['toState'],
      waitKind: row.wait_kind === null ? null : String(row.wait_kind), waitRef: row.wait_ref === null ? null : String(row.wait_ref),
      runId: row.run_id === null ? null : String(row.run_id), assignmentId: row.assignment_id === null ? null : String(row.assignment_id),
    };
  }

  /**
   * Release the current assignment so a new one can be created. The row is historical evidence; it
   * is never deleted and the old run/lease stays readable.
   */
  release(assignmentId: string, reason: string): { readonly id: string; readonly changed: number } {
    return this.#tx(() => {
      const row = this.assignment(assignmentId);
      if (!row) throw new AppError('E_NOT_FOUND', 'assignment', { details: { assignmentId } });
      if (row.status === 'released' || row.status === 'stopped') return { id: assignmentId, changed: 0 };
      const changed = Number(this.#db.prepare("UPDATE assignment SET status='released' WHERE id=? AND status IN ('active','recovering')")
        .run(assignmentId).changes);
      if (changed !== 1) throw new AppError('E_STALE_EPOCH', 'Assignment could not be released', { details: { assignmentId, status: row.status, reason } });
      return { id: assignmentId, changed };
    });
  }

  /**
   * D2 controlled release of an *expired* lease, only with a durable proof that no writer can still
   * exist (`never-spawned`/`exit-observed`/`already-stopped`). It re-reads the row and the lease
   * inside the transaction: a lease that is not expired, or that changed while the caller was
   * observing the process, is refused instead of released. The historical assignment row, the old
   * run/hold/operation associations are untouched; only `status -> 'released'` changes and one
   * durable release record is appended (`idempotency`, INSERT OR IGNORE, so a retry keeps the first
   * proof).
   */
  releaseExpired(input: {
    readonly assignmentId: string;
    readonly reason: string;
    readonly proof: AssignmentReleaseProof;
  }): ExpiredReleaseResult {
    return this.#tx(() => {
      const row = this.assignment(input.assignmentId);
      if (!row) throw new AppError('E_NOT_FOUND', 'assignment', { details: { assignmentId: input.assignmentId } });
      if (row.status === 'released' || row.status === 'stopped') {
        return { id: input.assignmentId, changed: 0, alreadyReleased: true };
      }
      if (!isLeaseExpired(row, this.#clock.now())) {
        throw new AppError('E_STALE_EPOCH', 'Assignment lease is still live; a new writer must not take it over', {
          details: { reason: 'lease-not-expired', assignmentId: row.id, leaseUntil: row.leaseUntil, status: row.status },
        });
      }
      if (!['never-spawned', 'exit-observed', 'already-stopped'].includes(input.proof.kind)
        || input.proof.evidenceRef.length === 0 || input.proof.evidenceRef.length > 512) {
        throw new AppError('E_VALIDATION', 'Expired assignment release needs a bounded durable proof', {
          details: { assignmentId: row.id, proof: input.proof },
        });
      }
      const now = this.#now();
      const changed = Number(this.#db.prepare(
        "UPDATE assignment SET status='released' WHERE id=? AND status IN ('active','recovering') AND lease_until<=?",
      ).run(row.id, now).changes);
      if (changed !== 1) {
        throw new AppError('E_STALE_EPOCH', 'Expired assignment could not be released', {
          details: { reason: 'assignment-release-contended', assignmentId: row.id, status: row.status },
        });
      }
      const record = {
        schemaVersion: 'pisa.f1c-assignment-release.v1', assignmentId: row.id, taskId: row.taskId, runId: row.runId,
        leaseEpoch: row.leaseEpoch, leaseUntil: row.leaseUntil, reason: input.reason,
        proof: { kind: input.proof.kind, evidenceRef: input.proof.evidenceRef }, releasedAt: now,
      };
      this.#db.prepare('INSERT OR IGNORE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
        'f1c:assignment-release:v1:' + row.id, sha256Hex(stableJson(record)), stableJson(record), now,
      );
      return { id: row.id, changed, alreadyReleased: false };
    });
  }

  /**
   * Persistent, monotonic attempt ordinal for one Task: assignment rows are never deleted, so
   * `COUNT(*)+1` survives retries on the same ManualClock, restarts and late callbacks.
   */
  nextAttemptOrdinal(taskId: string): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM assignment WHERE task_id=?').get(taskId) as { n: number };
    return Number(row.n) + 1;
  }

  /** Active/recovering assignments whose lease is already expired (recovery/tests/evidence). */
  expiredAssignments(taskId: string): AssignmentRow[] {
    const now = this.#now();
    const rows = this.#db.prepare(
      "SELECT * FROM assignment WHERE task_id=? AND status IN ('active','recovering') AND lease_until<=? ORDER BY created_at, id",
    ).all(taskId, now) as Array<Record<string, unknown>>;
    return rows.map(row => mapAssignment(row)).filter(row => isLeaseExpired(row, this.#clock.now()));
  }

  /** A fresh assignment with a fresh runId: the old run is history, never rewritten. */
  create(input: {
    readonly taskId: string; readonly runId: string; readonly sessionId: string; readonly owner: string;
    readonly leaseEpoch: number; readonly leaseUntil: string;
  }): AssignmentRow {
    return this.#tx(() => {
      const existing = this.activeAssignment(input.taskId);
      if (existing) {
        throw new AppError('E_STALE_EPOCH', 'Task already has an active assignment', {
          details: { reason: 'active-assignment', taskId: input.taskId, assignmentId: existing.id },
        });
      }
      const id = 'asg-' + sha256Hex(stableJson([input.taskId, input.runId, input.leaseEpoch, this.#now()])).slice(0, 24);
      this.#db.prepare('INSERT INTO assignment(id,task_id,run_id,session_id,owner,lease_epoch,lease_until,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, input.taskId, input.runId, input.sessionId, input.owner, input.leaseEpoch, input.leaseUntil, 'active', this.#now());
      const created = this.assignment(id);
      if (!created) throw new AppError('E_INTERNAL', 'Assignment insert was not readable');
      return created;
    });
  }

  /** Advance the work-item fact chain using only transitions the frozen trigger allows. */
  advanceWorkItem(input: {
    readonly workItemId: string; readonly taskId: string; readonly taskRevision: number;
    readonly toState: 'runnable' | 'running' | 'waiting' | 'finished';
    readonly waitKind?: 'assignment' | 'job' | 'clarification' | 'dependency' | 'validation' | 'review' | 'budget';
    readonly waitRef?: string; readonly runId?: string; readonly assignmentId?: string; readonly evidenceRef: string;
  }): WorkItemRow {
    return this.#tx(() => {
      const current = this.workItem(input.workItemId);
      const task = this.#db.prepare('SELECT revision,closed_at FROM task WHERE id=?').get(input.taskId) as { revision?: number; closed_at?: string | null } | undefined;
      if (!task) throw new AppError('E_NOT_FOUND', 'task', { details: { taskId: input.taskId } });
      if (task.closed_at) throw new AppError('E_STALE_CONTEXT', 'Task is closed', { details: { taskId: input.taskId } });
      if (Number(task.revision) !== input.taskRevision) {
        throw new AppError('E_STALE_REVISION', 'Work item revision is not current', { details: { expected: Number(task.revision), supplied: input.taskRevision } });
      }
      const factVersion = current === null ? 1 : current.factVersion + 1;
      const from = current === null ? null : current.toState;
      if (current !== null && current.taskRevision !== input.taskRevision) {
        throw new AppError('E_STALE_REVISION', 'A work item cannot change Task revision', { details: { workItemId: input.workItemId } });
      }
      const waitKind = input.toState === 'waiting' ? (input.waitKind ?? 'assignment') : null;
      const waitRef = input.toState === 'waiting' ? (input.waitRef ?? input.assignmentId ?? null) : null;
      if (input.toState === 'running' && !input.runId) {
        throw new AppError('E_VALIDATION', 'A running work item needs a run', { details: { workItemId: input.workItemId } });
      }
      this.#db.prepare(
        `INSERT INTO w2f_work_item_fact(work_item_id,fact_version,task_id,task_revision,from_state,to_state,wait_kind,wait_ref,candidate_id,run_id,assignment_id,evidence_ref,observed_at,producer_id)
         VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?)`,
      ).run(input.workItemId, factVersion, input.taskId, input.taskRevision, from, input.toState, waitKind, waitRef,
        input.runId ?? null, input.assignmentId ?? null, input.evidenceRef, this.#now(), 'f1c.host');
      const next = this.workItem(input.workItemId);
      if (!next) throw new AppError('E_INTERNAL', 'Work item fact was not readable');
      return next;
    });
  }

  /** `waiting` is reachable from both `runnable` and `running`; used before a new assignment. */
  bindToAssignment(input: { readonly workItemId: string; readonly taskId: string; readonly taskRevision: number; readonly assignmentId: string }): WorkItemRow {
    return this.advanceWorkItem({
      workItemId: input.workItemId, taskId: input.taskId, taskRevision: input.taskRevision,
      toState: 'waiting', waitKind: 'assignment', waitRef: input.assignmentId, assignmentId: input.assignmentId,
      evidenceRef: `f1c:work-item:${input.workItemId}:waiting:${input.assignmentId}`,
    });
  }

  /** Unfinished runs of a Task (any state other than stopped). */
  liveRuns(taskId: string): Array<{ id: string; state: string; assignmentId: string | null; leaseEpoch: number | null; ownerEpoch: number | null; bindingKind: string }> {
    const rows = this.#db.prepare("SELECT * FROM w2f_run WHERE task_id=? AND state<>'stopped' ORDER BY id").all(taskId) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      id: String(row.id), state: String(row.state),
      assignmentId: row.assignment_id === null ? null : String(row.assignment_id),
      leaseEpoch: row.lease_epoch === null ? null : Number(row.lease_epoch),
      ownerEpoch: row.owner_epoch === null ? null : Number(row.owner_epoch),
      bindingKind: String(row.binding_kind),
    }));
  }

  liveJobs(taskId: string): Array<{ id: string; state: string; runId: string; leaseEpoch: number }> {
    const rows = this.#db.prepare(
      "SELECT * FROM job WHERE task_id=? AND state NOT IN ('STOPPED','SUCCEEDED','FAILED') ORDER BY created_at",
    ).all(taskId) as Array<Record<string, unknown>>;
    return rows.map(row => ({ id: String(row.id), state: String(row.state), runId: String(row.run_id), leaseEpoch: Number(row.lease_epoch) }));
  }

  /**
   * Resume/revise may only take over when every old run is provably stopped and every job is
   * terminal. A resumed run must never overwrite an unknown old process.
   */
  assertFreshStartAllowed(taskId: string, options: { readonly ignoreRunId?: string } = {}): { readonly runs: number; readonly jobs: number } {
    return this.#tx(() => {
      const runs = this.liveRuns(taskId).filter(run => run.id !== options.ignoreRunId);
      if (runs.length > 0) {
        throw new AppError('E_UNKNOWN_RESULT', 'An old run is not provably stopped; a new Worker must not start', {
          details: { reason: 'old-run-live', taskId, runs: runs.map(run => ({ id: run.id, state: run.state })) },
        });
      }
      const jobs = this.liveJobs(taskId);
      if (jobs.length > 0) {
        throw new AppError('E_UNKNOWN_RESULT', 'A job is not terminal; a new Worker must not start', {
          details: { reason: 'old-job-live', taskId, jobs: jobs.map(job => ({ id: job.id, state: job.state })) },
        });
      }
      return { runs: 0, jobs: 0 };
    });
  }
}

function mapAssignment(row: Record<string, unknown>): AssignmentRow {
  return {
    id: String(row.id), taskId: String(row.task_id), runId: String(row.run_id), sessionId: String(row.session_id),
    owner: String(row.owner), leaseEpoch: Number(row.lease_epoch), leaseUntil: String(row.lease_until), status: String(row.status),
  };
}
