/**
 * F1c batch wakeup.
 *
 * The F1b `DeliveryBatchCoordinator` watermark is `MAX` across a Space's Tasks, so a new input on a
 * smaller-watermark Task (or a pure Router input, which has no Task watermark at all) would not
 * move it and could be missed. Production wakeup therefore uses an explicit host progress cursor
 * over the existing `space_view_event` log: every relevant write already appends a row there, the
 * cursor is per Space and monotone, and the batch's own bookkeeping lives in `idempotency` (which
 * has no view trigger), so a batch cannot wake itself.
 *
 * The batch object stays the durable generation/blocked evidence; it is not used as the wake
 * predicate.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import type { DeliveryBatchCoordinator, DeliveryBatchView } from '../delivery-v2/delivery-batch.ts';

const PROGRESS_PREFIX = 'f1c:progress:v1:';

/** Domains whose new rows mean "there is something a host batch may need to look at". */
export const WAKE_DOMAINS: readonly string[] = Object.freeze([
  'api_operation', 'api_operation_receipt', 'operation_effect_set', 'operation_effect_item', 'operation_effect_fact',
  'input_submission', 'input_context_ref', 'control_target', 'control_intent', 'control_policy_fact', 'control_receipt',
  'job', 'assignment', 'w2f_run', 'w2f_delivery', 'w2f_inbound', 'w2f_question', 'question_answer_request',
  'event', 'task', 'thread', 'acceptance', 'reservation', 'trigger', 'service_run', 'service_activity',
  'service_run_fact', 'service_dispatch', 'service_settlement', 'w2f_task_snapshot', 'w2f_work_item_fact',
]);

export interface SpaceProgress {
  readonly schemaVersion: 'pisa.f1c-progress.v1';
  readonly spaceId: string;
  readonly cursor: number;
  readonly batchId: string | null;
  readonly status: 'idle' | 'processed' | 'sleeping' | 'blocked';
  readonly updatedAt: string;
}

export interface WakeDecision {
  readonly spaceId: string;
  readonly batch: DeliveryBatchView;
  readonly batchChanged: boolean;
  readonly cursor: number;
  readonly lastCursor: number;
  readonly newFacts: number;
  readonly wake: boolean;
  /** blocking vs sleeping is stable across restarts when no new facts arrived */
  readonly why: 'new-facts' | 'stable-blocked' | 'stable-sleeping' | 'already-processed';
}

export class SpaceWakeup {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #batches: DeliveryBatchCoordinator;

  constructor(options: { readonly db: DatabaseSync; readonly clock: Clock; readonly batches: DeliveryBatchCoordinator }) {
    this.#db = options.db;
    this.#clock = options.clock;
    this.#batches = options.batches;
  }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }
  #key(spaceId: string): string { return PROGRESS_PREFIX + spaceId; }

  progress(spaceId: string): SpaceProgress {
    const row = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(this.#key(spaceId)) as { receipt_json?: string } | undefined;
    if (!row) {
      return { schemaVersion: 'pisa.f1c-progress.v1', spaceId, cursor: 0, batchId: null, status: 'idle', updatedAt: this.#now() };
    }
    try { return JSON.parse(String(row.receipt_json)) as SpaceProgress; }
    catch { throw new AppError('E_EVIDENCE_INVALID', 'Stored space progress is unreadable', { details: { spaceId } }); }
  }

  /** Highest view-event cursor for the Space; 0 when the Space has no events yet. */
  cursor(spaceId: string): number {
    const row = this.#db.prepare('SELECT COALESCE(MAX(cursor),0) AS c FROM space_view_event WHERE space_id=?').get(spaceId) as { c: number };
    return Number(row.c);
  }

  /** Relevant facts after a cursor; the batch's own idempotency writes never appear here. */
  factsAfter(spaceId: string, cursor: number, limit = 500): Array<{ cursor: number; domain: string; objectId: string; changeKind: string }> {
    const rows = this.#db.prepare(
      'SELECT cursor,domain,object_id,change_kind FROM space_view_event WHERE space_id=? AND cursor>? ORDER BY cursor LIMIT ?',
    ).all(spaceId, cursor, limit) as Array<Record<string, unknown>>;
    return rows.map(row => ({ cursor: Number(row.cursor), domain: String(row.domain), objectId: String(row.object_id), changeKind: String(row.change_kind) }));
  }

  /**
   * Open/inspect the durable batch and decide whether this Space needs a new batch run. The decision
   * uses the view cursor, never the batch watermark, so two Tasks with different watermarks and
   * pure Router inputs are both visible.
   */
  integrate(spaceId: string, reason = 'host'): WakeDecision {
    const opened = this.#batches.open(spaceId, reason);
    const progress = this.progress(spaceId);
    const cursor = this.cursor(spaceId);
    const newFacts = Math.max(0, cursor - progress.cursor);
    const current = opened.batch;
    const sameBatch = progress.batchId === current.batchId;
    if (newFacts > 0) {
      return { spaceId, batch: current, batchChanged: opened.changed, cursor, lastCursor: progress.cursor, newFacts, wake: true, why: 'new-facts' };
    }
    if (sameBatch && progress.status === 'blocked' && current.status === 'blocked') {
      return { spaceId, batch: current, batchChanged: opened.changed, cursor, lastCursor: progress.cursor, newFacts: 0, wake: false, why: 'stable-blocked' };
    }
    if (sameBatch && progress.status === 'sleeping' && current.status === 'sleeping') {
      return { spaceId, batch: current, batchChanged: opened.changed, cursor, lastCursor: progress.cursor, newFacts: 0, wake: false, why: 'stable-sleeping' };
    }
    if (sameBatch && progress.status === 'processed' && current.status === 'open') {
      return { spaceId, batch: current, batchChanged: opened.changed, cursor, lastCursor: progress.cursor, newFacts: 0, wake: false, why: 'already-processed' };
    }
    // A new generation with no visible new fact still needs one run: the batch changed.
    return { spaceId, batch: current, batchChanged: opened.changed, cursor, lastCursor: progress.cursor, newFacts: 0, wake: opened.changed, why: opened.changed ? 'new-facts' : 'already-processed' };
  }

  /** Persist the cursor that was actually consumed (never ahead of a processed fact). */
  acknowledge(spaceId: string, input: { readonly cursor: number; readonly outcome: 'processed' | 'sleeping' | 'blocked' }): SpaceProgress {
    return this.#tx(() => {
      const batch = this.#batches.current(spaceId);
      if (!batch) throw new AppError('E_STALE_CONTEXT', 'No batch generation to acknowledge', { details: { spaceId } });
      const previous = this.progress(spaceId);
      const maximum = this.cursor(spaceId);
      const cursor = Math.min(Math.max(input.cursor, previous.cursor), maximum);
      if (input.outcome === 'blocked') this.#batches.markBlocked(spaceId, batch.batchId, 'integrity-or-unknown-fact');
      if (input.outcome === 'sleeping') this.#batches.sleep(spaceId, batch.batchId);
      const next: SpaceProgress = {
        schemaVersion: 'pisa.f1c-progress.v1', spaceId, cursor,
        batchId: batch.batchId, status: input.outcome === 'processed' ? 'processed' : input.outcome, updatedAt: this.#now(),
      };
      this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
        this.#key(spaceId), sha256Hex(stableJson(next)), stableJson(next), this.#now(),
      );
      return next;
    });
  }

  #tx<T>(body: () => T): T {
    if (this.#db.isTransaction) return body();
    return atomic(this.#db, body as never) as T;
  }
}
