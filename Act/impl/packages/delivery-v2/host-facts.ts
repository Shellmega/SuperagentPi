/**
 * F1b host fact writers built only on the frozen 007 tables/triggers.
 *
 * These are production-shaped ports, not SQL fixtures: `registerLegacy` is the missing
 * InboundPort.registerLegacy (pending/version 0, never overwrite, changes=1), questions and work
 * items are appended through the same guards the runtime uses, and `readContext` rebuilds the
 * current context exclusively from DB facts. A transcript summary is never an input here.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { digest } from '../contracts/sql/e010-repository.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';

export interface LegacyRegistration {
  readonly eventId: string;
  readonly inserted: boolean;
  readonly changes: number;
  readonly attribution: 'pending';
  readonly attributionVersion: 0;
  readonly inputRef: string;
}

export interface TaskContext {
  readonly taskId: string;
  readonly spaceId: string;
  readonly objective: string;
  readonly revision: number;
  readonly controlMode: string;
  readonly batchId: string;
  readonly closedAt: string | null;
}

export interface AssignmentContext {
  readonly assignmentId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly owner: string;
  readonly leaseEpoch: number;
  readonly leaseUntil: string;
  readonly status: string;
}

export interface QuestionContext {
  readonly questionId: string;
  readonly taskRevision: number;
  readonly status: string;
  readonly required: boolean;
  readonly questionRef: string;
  readonly optionSet: { readonly version: number; readonly optionsDigest: string; readonly artifactId: string } | null;
}

export interface DeliveryContext {
  readonly deliveryId: string;
  readonly eventId: string;
  readonly state: string;
  readonly factVersion: number;
  readonly taskRevision: number | null;
  readonly attemptNo: number;
}

export interface RebuiltContext {
  readonly schemaVersion: 'pisa.f1b-context.v1';
  readonly source: 'database';
  readonly spaceId: string;
  readonly generatedAt: string;
  readonly task: TaskContext | null;
  readonly assignment: AssignmentContext | null;
  readonly questions: readonly QuestionContext[];
  readonly deliveries: readonly DeliveryContext[];
  readonly inbound: ReadonlyArray<{ eventId: string; attribution: string; version: number; taskRevision: number | null }>;
  readonly transcriptDigest: string | null;
}

export class HostFacts {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;

  constructor(db: DatabaseSync, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }

  #tx<T>(body: () => T): T {
    try { return atomic(this.#db, body as never) as T; } catch (error) {
      if (error instanceof AppError) throw error;
      throw mapSqliteErrorV9(error);
    }
  }

  /**
   * Only a real, pre-existing event may be registered. New events are already registered by the
   * 007 trigger; a repeated call reads the original row and writes nothing (changes=0).
   */
  registerLegacy(eventId: string): LegacyRegistration {
    return this.#tx(() => {
      const event = this.#db.prepare('SELECT id,space_id,thread_id,sequence,received_at FROM event WHERE id=?')
        .get(eventId) as Record<string, unknown> | undefined;
      if (!event) {
        throw new AppError('E_NOT_FOUND', 'Legacy event does not exist', { details: { eventId, reason: 'unregistered-event' } });
      }
      const existing = this.#db.prepare('SELECT attribution, attribution_version, input_ref FROM w2f_inbound WHERE event_id=?')
        .get(eventId) as { attribution?: string; attribution_version?: number; input_ref?: string } | undefined;
      if (existing) {
        if (existing.attribution !== 'pending' || Number(existing.attribution_version) !== 0) {
          throw new AppError('E_STALE_REVISION', 'Legacy registration cannot rewrite an attributed inbound row', {
            details: { eventId, attribution: existing.attribution, version: Number(existing.attribution_version) },
          });
        }
        return {
          eventId, inserted: false, changes: 0, attribution: 'pending', attributionVersion: 0,
          inputRef: String(existing.input_ref),
        };
      }
      const inputRef = `w2b:event:${eventId}`;
      const changes = Number(this.#db.prepare(
        `INSERT INTO w2f_inbound(event_id,space_id,thread_id,sequence,received_at,input_ref,attribution,attribution_version,updated_at)
         VALUES(?,?,?,?,?,?, 'pending',0,?)`,
      ).run(String(event.id), String(event.space_id), String(event.thread_id), Number(event.sequence),
        String(event.received_at), inputRef, this.#now()).changes);
      if (changes !== 1) {
        throw new AppError('E_INTERNAL', 'Legacy registration did not change exactly one row', { details: { eventId, changes } });
      }
      return { eventId, inserted: true, changes, attribution: 'pending', attributionVersion: 0, inputRef };
    });
  }

  /** Attribution is a real host write; an event with no inbound row is refused, not invented. */
  attributeInbound(input: {
    readonly eventId: string; readonly taskId: string; readonly taskRevision: number; readonly evidenceRef: string;
  }): { readonly eventId: string; readonly changes: number; readonly attributionVersion: number } {
    if (!input.evidenceRef || input.evidenceRef.length > 512) {
      throw new AppError('E_VALIDATION', 'Attribution evidence ref is required and bounded', { details: { reason: 'attribution-evidence' } });
    }
    return this.#tx(() => {
      const row = this.#db.prepare('SELECT attribution, attribution_version FROM w2f_inbound WHERE event_id=?')
        .get(input.eventId) as { attribution?: string; attribution_version?: number } | undefined;
      if (!row) {
        throw new AppError('E_NOT_FOUND', 'Cannot attribute an event that has no inbound registration', {
          details: { eventId: input.eventId, reason: 'unregistered-attribute' },
        });
      }
      if (row.attribution !== 'pending') {
        throw new AppError('E_STALE_REVISION', 'Inbound is not pending', { details: { eventId: input.eventId, attribution: row.attribution } });
      }
      const task = this.#db.prepare('SELECT revision, closed_at FROM task WHERE id=?').get(input.taskId) as
        | { revision?: number; closed_at?: string | null } | undefined;
      if (!task) throw new AppError('E_NOT_FOUND', 'Task does not exist', { details: { taskId: input.taskId } });
      if (task.closed_at) throw new AppError('E_STALE_CONTEXT', 'Task is closed', { details: { taskId: input.taskId } });
      if (Number(task.revision) !== input.taskRevision) {
        throw new AppError('E_STALE_REVISION', 'Attribution task revision is not current', {
          details: { taskId: input.taskId, expected: Number(task.revision), supplied: input.taskRevision },
        });
      }
      const changes = Number(this.#db.prepare(
        `UPDATE w2f_inbound SET attribution='attributed', task_id=?, task_revision=?, evidence_ref=?,
           attribution_version=attribution_version+1, updated_at=?
         WHERE event_id=? AND attribution='pending'`,
      ).run(input.taskId, input.taskRevision, input.evidenceRef, this.#now(), input.eventId).changes);
      if (changes !== 1) throw new AppError('E_STALE_CONTEXT', 'Attribution lost its race', { details: { eventId: input.eventId } });
      return { eventId: input.eventId, changes, attributionVersion: Number(row.attribution_version) + 1 };
    });
  }

  /**
   * Rebuild the current context from DB facts. `options.transcript` is only digested for comparison;
   * its content can be replaced or lost without changing ownership, revision, questions or inputs.
   */
  readContext(input: {
    readonly spaceId: string; readonly taskId?: string; readonly transcript?: string;
  }): RebuiltContext {
    const taskRow = input.taskId
      ? this.#db.prepare('SELECT id,space_id,objective,revision,control_mode,batch_id,closed_at FROM task WHERE id=? AND space_id=?')
        .get(input.taskId, input.spaceId)
      : this.#db.prepare('SELECT id,space_id,objective,revision,control_mode,batch_id,closed_at FROM task WHERE space_id=? AND closed_at IS NULL ORDER BY created_at LIMIT 1')
        .get(input.spaceId);
    const task = taskRow as Record<string, unknown> | undefined;
    let assignment: AssignmentContext | null = null;
    const questions: QuestionContext[] = [];
    const deliveries: DeliveryContext[] = [];
    const inbound: Array<{ eventId: string; attribution: string; version: number; taskRevision: number | null }> = [];
    if (task) {
      const row = this.#db.prepare(
        `SELECT id,run_id,session_id,owner,lease_epoch,lease_until,status FROM assignment
          WHERE task_id=? AND status IN ('active','recovering') ORDER BY created_at DESC LIMIT 1`,
      ).get(String(task.id)) as Record<string, unknown> | undefined;
      if (row) {
        assignment = {
          assignmentId: String(row.id), runId: String(row.run_id), sessionId: String(row.session_id),
          owner: String(row.owner), leaseEpoch: Number(row.lease_epoch), leaseUntil: String(row.lease_until), status: String(row.status),
        };
      }
      const qRows = this.#db.prepare(
        `SELECT q.id,q.task_revision,q.status,q.required,q.question_ref,o.options_digest,o.artifact_id
           FROM w2f_question q LEFT JOIN question_option_set o ON o.question_id=q.id
          WHERE q.task_id=? ORDER BY q.created_at, q.id`,
      ).all(String(task.id)) as Array<Record<string, unknown>>;
      for (const row2 of qRows) {
        questions.push({
          questionId: String(row2.id), taskRevision: Number(row2.task_revision), status: String(row2.status),
          required: Number(row2.required) === 1, questionRef: String(row2.question_ref),
          optionSet: row2.artifact_id === null || row2.artifact_id === undefined ? null : {
            version: 1, optionsDigest: String(row2.options_digest), artifactId: String(row2.artifact_id),
          },
        });
      }
      const dRows = this.#db.prepare(
        `SELECT id,event_id,state,fact_version,task_revision,attempt_no FROM w2f_delivery
          WHERE task_id=? AND state NOT IN ('settled','failed') ORDER BY created_at, id`,
      ).all(String(task.id)) as Array<Record<string, unknown>>;
      for (const row2 of dRows) {
        deliveries.push({
          deliveryId: String(row2.id), eventId: String(row2.event_id), state: String(row2.state),
          factVersion: Number(row2.fact_version),
          taskRevision: row2.task_revision === null ? null : Number(row2.task_revision), attemptNo: Number(row2.attempt_no),
        });
      }
      const iRows = this.#db.prepare(
        `SELECT i.event_id,i.attribution,i.attribution_version,i.task_revision FROM w2f_inbound i
           JOIN event e ON e.id=i.event_id WHERE i.task_id=? ORDER BY e.sequence`,
      ).all(String(task.id)) as Array<Record<string, unknown>>;
      for (const row2 of iRows) {
        inbound.push({
          eventId: String(row2.event_id), attribution: String(row2.attribution),
          version: Number(row2.attribution_version), taskRevision: row2.task_revision === null ? null : Number(row2.task_revision),
        });
      }
    }
    return {
      schemaVersion: 'pisa.f1b-context.v1', source: 'database', spaceId: input.spaceId, generatedAt: this.#now(),
      task: task ? {
        taskId: String(task.id), spaceId: String(task.space_id), objective: String(task.objective),
        revision: Number(task.revision), controlMode: String(task.control_mode), batchId: String(task.batch_id),
        closedAt: task.closed_at === null ? null : String(task.closed_at),
      } : null,
      assignment, questions, deliveries, inbound,
      transcriptDigest: input.transcript === undefined ? null : digest(input.transcript),
    };
  }

  /** A real question producer: the answer is required for the current task revision by default. */
  recordQuestion(input: {
    readonly taskId: string; readonly taskRevision: number; readonly questionRef: string;
    readonly questionDigest?: string; readonly originRunId?: string; readonly originEventId?: string; readonly required?: boolean;
  }): { readonly questionId: string; readonly changes: number } {
    if (!input.questionRef || input.questionRef.length > 512) {
      throw new AppError('E_VALIDATION', 'questionRef is required and bounded', { details: { reason: 'question-ref' } });
    }
    return this.#tx(() => {
      const task = this.#db.prepare('SELECT revision, thread_id FROM task t JOIN trigger tr ON tr.id=t.credit_trigger_id WHERE t.id=?')
        .get(input.taskId) as { revision?: number; thread_id?: string } | undefined;
      if (!task) throw new AppError('E_NOT_FOUND', 'Task does not exist', { details: { taskId: input.taskId } });
      if (Number(task.revision) !== input.taskRevision) {
        throw new AppError('E_STALE_REVISION', 'Question revision is not current', { details: { expected: Number(task.revision), supplied: input.taskRevision } });
      }
      const questionId = 'q-' + randomUUID();
      const changes = Number(this.#db.prepare(
        `INSERT INTO w2f_question(id,task_id,task_revision,thread_id,origin_event_id,origin_run_id,question_digest,question_ref,required,status,status_version,evidence_ref,created_at,closed_at)
         VALUES(?,?,?,?,?,?,?,?,?, 'open',0,NULL,?,NULL)`,
      ).run(questionId, input.taskId, input.taskRevision, String(task.thread_id), input.originEventId ?? null,
        input.originRunId ?? null, input.questionDigest ?? digest([input.taskId, input.taskRevision, input.questionRef]),
        input.questionRef, input.required === false ? 0 : 1, this.#now()).changes);
      if (changes !== 1) throw new AppError('E_INTERNAL', 'Question write did not change exactly one row', { details: { changes } });
      return { questionId, changes };
    });
  }

  /** A real work-item producer: the next fact version carries the assignment/revision it depends on. */
  advanceWorkItem(input: {
    readonly workItemId: string; readonly taskId: string; readonly taskRevision: number;
    readonly toState: 'runnable' | 'running' | 'waiting' | 'finished';
    readonly waitKind?: 'none' | 'clarification' | 'job' | 'validation' | 'review' | 'dependency' | 'budget' | 'assignment';
    readonly waitRef?: string; readonly runId?: string; readonly assignmentId?: string; readonly evidenceRef?: string;
  }): { readonly workItemId: string; readonly version: number; readonly changes: number } {
    return this.#tx(() => {
      const current = this.#db.prepare('SELECT fact_version,to_state,task_revision FROM w2f_work_item_fact WHERE work_item_id=? ORDER BY fact_version DESC LIMIT 1')
        .get(input.workItemId) as { fact_version?: number; to_state?: string; task_revision?: number } | undefined;
      const version = current ? Number(current.fact_version) + 1 : 1;
      const fromState = current ? String(current.to_state) : null;
      if (current && Number(current.task_revision) !== input.taskRevision) {
        throw new AppError('E_STALE_REVISION', 'Work item belongs to another task revision', {
          details: { workItemId: input.workItemId, expected: Number(current.task_revision), supplied: input.taskRevision },
        });
      }
      const changed = Number(this.#db.prepare(
        `INSERT INTO w2f_work_item_fact(work_item_id,fact_version,task_id,task_revision,from_state,to_state,wait_kind,wait_ref,candidate_id,run_id,assignment_id,evidence_ref,observed_at,producer_id)
         VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?)`,
      ).run(input.workItemId, version, input.taskId, input.taskRevision, fromState, input.toState,
        input.toState === 'waiting' ? (input.waitKind && input.waitKind !== 'none' ? input.waitKind : 'assignment') : null,
        input.waitRef ?? null, input.runId ?? null, input.assignmentId ?? null,
        input.evidenceRef ?? `f1b:work-item:${version}`, this.#now(), 'F1b.delivery').changes);
      if (changed !== 1) throw new AppError('E_INTERNAL', 'Work item write did not change exactly one row', { details: { changes: changed } });
      return { workItemId: input.workItemId, version, changes: changed };
    });
  }
}
