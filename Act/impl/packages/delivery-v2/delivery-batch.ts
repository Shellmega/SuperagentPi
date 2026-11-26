/**
 * F1b delivery batch identity.
 *
 * A batch is a durable generation of the space delivery watermark. Re-opening the same watermark
 * after a crash returns the same batch (blocked/sleeping is stable); a new fact advances the
 * watermark and opens a new batch. The id is host state only; it never authorizes a send or resets
 * an ambiguous delivery.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';

export type BatchStatus = 'open' | 'blocked' | 'sleeping' | 'completed';

export interface DeliveryBatchView {
  readonly batchId: string;
  readonly spaceId: string;
  readonly watermark: number;
  readonly status: BatchStatus;
  readonly openedAt: string;
  readonly closedAt: string | null;
  readonly reason: string | null;
}

const KEY_PREFIX = 'f1b:batch:v1:';

export class DeliveryBatchCoordinator {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;

  constructor(db: DatabaseSync, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }
  #key(spaceId: string): string { return KEY_PREFIX + spaceId; }

  current(spaceId: string): DeliveryBatchView | null {
    const row = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(this.#key(spaceId)) as { receipt_json?: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(String(row.receipt_json)) as DeliveryBatchView; } catch { return null; }
  }

  /** Current durable delivery watermark for this space; a new fact increments it via 007 triggers. */
  watermark(spaceId: string): number {
    const row = this.#db.prepare(
      `SELECT COALESCE(MAX(f.watermark),0) AS w FROM w2f_task_fact_state f
         JOIN task t ON t.id=f.task_id WHERE t.space_id=? AND f.domain='delivery'`,
    ).get(spaceId) as { w: number };
    return Number(row.w);
  }

  /** Re-open after restart: same watermark -> same batch/status; a later watermark -> new batch. */
  open(spaceId: string, reason = 'open'): { readonly batch: DeliveryBatchView; readonly changed: boolean } {
    const watermark = this.watermark(spaceId);
    return this.#tx(() => {
      const existing = this.current(spaceId);
      if (existing && existing.watermark === watermark) return { batch: existing, changed: false };
      if (existing && watermark < existing.watermark) {
        throw new AppError('E_STALE_CONTEXT', 'Delivery watermark moved backwards', {
          details: { spaceId, batchWatermark: existing.watermark, actual: watermark },
        });
      }
      if (existing) {
        const closed: DeliveryBatchView = { ...existing, status: 'completed', closedAt: this.#now(), reason: 'superseded' };
        this.#save(closed);
      }
      const batch: DeliveryBatchView = {
        batchId: 'batch-' + sha256Hex(stableJson([spaceId, watermark, this.#now()])).slice(0, 32),
        spaceId, watermark, status: 'open', openedAt: this.#now(), closedAt: null, reason,
      };
      this.#save(batch);
      return { batch, changed: true };
    });
  }

  markBlocked(spaceId: string, batchId: string, reason: string): DeliveryBatchView {
    const batch = this.#require(spaceId, batchId);
    if (batch.status === 'blocked') return batch;
    if (batch.status === 'completed') throw new AppError('E_STALE_CONTEXT', 'Batch is completed', { details: { batchId } });
    const next: DeliveryBatchView = { ...batch, status: 'blocked', reason };
    this.#save(next);
    return next;
  }

  sleep(spaceId: string, batchId: string): DeliveryBatchView {
    const batch = this.#require(spaceId, batchId);
    if (batch.status === 'completed') throw new AppError('E_STALE_CONTEXT', 'Batch is completed', { details: { batchId } });
    const next: DeliveryBatchView = { ...batch, status: 'sleeping', reason: 'no-consumable-fact' };
    this.#save(next);
    return next;
  }

  #require(spaceId: string, batchId: string): DeliveryBatchView {
    const batch = this.current(spaceId);
    if (!batch || batch.batchId !== batchId) {
      throw new AppError('E_STALE_CONTEXT', 'Batch identity moved', { details: { spaceId, batchId, current: batch?.batchId ?? null } });
    }
    return batch;
  }

  #save(batch: DeliveryBatchView): void {
    this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
      .run(this.#key(batch.spaceId), sha256Hex(stableJson(batch)), stableJson(batch), this.#now());
  }

  #tx<T>(body: () => T): T {
    if (this.#db.isTransaction) return body();
    return atomic(this.#db, body as never) as T;
  }
}
