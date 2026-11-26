/** One control writer; asynchronous delivery happens only outside SQLite transactions. */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Clock } from '../clock.ts';
import { AppError } from '../errors.ts';
import { jsonDigest, stableJson } from '../text.ts';
import { atomic } from './migrate.ts';
import { repositoryOperation } from './repository.ts';

export interface OutboxMessage { id: string; kind: string; payloadJson: string }
export interface DeliveryReceipt { key: string; payloadDigest: string; receiptRef: string }
export interface OutboxSink {
  idempotency: 'same_key_same_payload' | 'none';
  /** Stop transport work on abort where possible. Abort is not proof of no effect.
   * Concurrent/late attempts must still honor same-key/same-payload idempotency. */
  deliver(message: OutboxMessage, signal: AbortSignal): Promise<DeliveryReceipt>;
}
export interface OutboxOptions { deliveryTimeoutMs?: number }
export const DEFAULT_DELIVERY_TIMEOUT_MS = 30_000;
type DeliveryOutcome = { kind: 'delivered'; receipt: DeliveryReceipt } | { kind: 'failed' | 'timed_out' };
export type DeliveryState = 'pending' | 'sent' | 'delivery_failed' | 'reconciliation_required';
export function deliveryDigest(message: OutboxMessage): string { return jsonDigest({ kind: message.kind, payloadJson: message.payloadJson }); }
type Row = Record<string, string | number | bigint | Uint8Array | null>;
const retryDelay = (attempt: number) => 1000 * 2 ** (attempt - 1);

export class OutboxDispatcher {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #sink: OutboxSink;
  readonly #deliveryTimeoutMs: number;
  #running = false;
  constructor(db: DatabaseSync, clock: Clock, sink: OutboxSink, options: OutboxOptions = {}) {
    const timeout = options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new AppError('E_VALIDATION', '投递期限必须为正安全整数毫秒');
    this.#db = db; this.#clock = clock; this.#sink = sink; this.#deliveryTimeoutMs = timeout;
  }
  #outside() { if (this.#db.isTransaction) throw new AppError('E_INTERNAL', '投递必须在事务外运行'); }
  #get(sql: string, ...args: SQLInputValue[]): Row | undefined { return repositoryOperation(() => this.#db.prepare(sql).get(...args)); }
  #run(sql: string, ...args: SQLInputValue[]) { return repositoryOperation(() => this.#db.prepare(sql).run(...args)); }
  #tx<T>(fn: () => T extends PromiseLike<unknown> ? never : T): T {
    this.#outside(); return repositoryOperation(() => atomic(this.#db, fn) as T extends PromiseLike<unknown> ? never : T);
  }
  #key(id: string, suffix: string) { return `outbox:${jsonDigest(id)}:${suffix}`; }
  #fact(id: string, suffix: string): any {
    const row = this.#get('SELECT receipt_json FROM idempotency WHERE key=?', this.#key(id, suffix));
    return row ? JSON.parse(String(row.receipt_json)) : undefined;
  }
  #put(id: string, suffix: string, fact: unknown) {
    const key = this.#key(id, suffix);
    if (this.#get('SELECT key FROM idempotency WHERE key=?', key)) return;
    this.#run('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)', key, jsonDigest(fact), stableJson(fact), new Date(this.#clock.now()).toISOString());
  }
  #row(id: string) {
    const row = this.#get('SELECT * FROM outbox WHERE id=?', id);
    if (!row) throw new AppError('E_NOT_FOUND', '投递消息不存在'); return row;
  }
  state(id: string): DeliveryState {
    const row = this.#row(id);
    if (row.sent_at !== null) return 'sent';
    if (Number(row.attempts) >= 5) return 'delivery_failed';
    if (this.#fact(id, 'reconciliation')) return 'reconciliation_required';
    return 'pending';
  }
  async #deliver(message: OutboxMessage): Promise<DeliveryOutcome> {
    this.#outside();
    const transport = new AbortController(), timer = new AbortController();
    // Observe both resolution and rejection even if the sink ignores cancellation and
    // settles late. Neither losing branch has any database-write continuation.
    const delivery = Promise.resolve().then(() => this.#sink.deliver(message, transport.signal))
      .then<DeliveryOutcome, DeliveryOutcome>(receipt => ({ kind: 'delivered', receipt }), () => ({ kind: 'failed' }));
    const deadline = this.#clock.sleep(this.#deliveryTimeoutMs, timer.signal)
      .then<DeliveryOutcome>(() => ({ kind: 'timed_out' }));
    try {
      const outcome = await Promise.race([delivery, deadline]);
      if (outcome.kind === 'timed_out') transport.abort();
      return outcome;
    } finally { timer.abort(); } // No stale Clock timers after success, failure or timeout.
  }
  async dispatch(id: string): Promise<{ id: string; state: DeliveryState; attempts: number }> {
    this.#outside();
    if (this.#running) throw new AppError('E_IO_TRANSIENT', '投递器已有运行中的派发');
    this.#running = true;
    try {
      if (this.#sink.idempotency !== 'same_key_same_payload' && this.state(id) === 'pending') {
        this.#tx(() => this.#put(id, 'reconciliation', { reason: 'sink_idempotency_unproven', reconciliationRequired: true }));
      }
      while (this.state(id) === 'pending') {
        const row = this.#row(id), priorAttempt = Number(row.attempts);
        const prior = this.#fact(id, `result:${priorAttempt}`) ?? this.#fact(id, `claim:${priorAttempt}`);
        const due = prior?.nextAttemptAt;
        if (typeof due === 'number' && due > this.#clock.now()) { this.#outside(); await this.#clock.sleep(due - this.#clock.now()); }
        const claim = this.#tx(() => {
          if (this.state(id) !== 'pending') return undefined;
          const current = this.#row(id), attempt = Number(current.attempts) + 1;
          const message: OutboxMessage = { id, kind: String(current.kind), payloadJson: String(current.payload_json) };
          this.#run('UPDATE outbox SET attempts=attempts+1 WHERE id=? AND attempts=? AND attempts<5 AND sent_at IS NULL', id, current.attempts);
          // A crash before the sink call still consumes this dispatch budget; recovery waits.
          this.#put(id, `claim:${attempt}`, { attempt, payloadDigest: deliveryDigest(message), deliveryTimeoutMs: this.#deliveryTimeoutMs, nextAttemptAt: this.#clock.now() + retryDelay(attempt) });
          return { message, attempt };
        });
        if (!claim) break;
        this.#outside();
        const outcome = await this.#deliver(claim.message);
        if (outcome.kind !== 'delivered') {
          this.#tx(() => this.#put(id, `result:${claim.attempt}`, { result: outcome.kind,
            ...(outcome.kind === 'timed_out' ? { reason: 'delivery_deadline', cancellationRequested: true, effect: 'unknown' } : {}),
            nextAttemptAt: this.#clock.now() + retryDelay(claim.attempt) }));
          continue;
        }
        const { receipt } = outcome;
        if (!receipt || receipt.key !== id || receipt.payloadDigest !== deliveryDigest(claim.message) || !receipt.receiptRef) {
          this.#tx(() => this.#put(id, 'reconciliation', { reason: 'sink_receipt_mismatch', reconciliationRequired: true }));
          break;
        }
        // Deliberately outside delivery catch: persistence failure propagates. Retry retains id.
        this.#tx(() => {
          this.#put(id, `result:${claim.attempt}`, { result: 'delivered', receipt });
          this.#run('UPDATE outbox SET sent_at=? WHERE id=? AND sent_at IS NULL', new Date(this.#clock.now()).toISOString(), id);
        });
      }
      return { id, state: this.state(id), attempts: Number(this.#row(id).attempts) };
    } finally { this.#running = false; }
  }
  async drain(): Promise<{ id: string; state: DeliveryState; attempts: number }[]> {
    this.#outside();
    const rows = repositoryOperation(() => this.#db.prepare('SELECT id FROM outbox WHERE sent_at IS NULL ORDER BY created_at,id').all());
    const results = [];
    for (const row of rows) results.push(await this.dispatch(String(row.id)));
    return results;
  }
}
