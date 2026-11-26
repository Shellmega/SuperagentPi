/** Host accounting uses gateway request IDs and wire usage, not Pi's estimated monetary cost. */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { repositoryOperation } from '../contracts/sql/repository.ts';
import { W2CRepository } from '../contracts/sql/w2-c-repository.ts';
import { jsonDigest, stableJson } from '../contracts/text.ts';
import type { ModelRequest } from './model-gateway.ts';
import type { ModelObservation, ModelObserver } from './model-observation.ts';

export interface UsageRecord {
  requestId: string; runId: string; state: 'hold' | 'observed'; observation?: ModelObservation;
  piCostObservation?: number; providerBill: null;
}
export class UsageLedger implements ModelObserver {
  readonly #db: DatabaseSync; readonly #clock: Clock;
  constructor(db: DatabaseSync, clock: Clock) { this.#db = db; this.#clock = clock; }
  #key(requestId: string) { return `w3:usage:${jsonDigest(requestId)}`; }
  read(requestId: string): UsageRecord | undefined {
    const row = repositoryOperation(() => this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(this.#key(requestId)));
    return row ? JSON.parse(String(row.receipt_json)) : undefined;
  }
  start(request: ModelRequest): void {
    const identity = { requestId: request.requestId, runId: request.start.runId };
    repositoryOperation(() => atomic(this.#db, () => {
      const old = this.read(request.requestId);
      if (old) {
        if (old.runId !== identity.runId) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Usage identity conflict');
        return;
      }
      const record: UsageRecord = { ...identity, state: 'hold', providerBill: null };
      this.#db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)')
        .run(this.#key(identity.requestId), jsonDigest(identity), stableJson(record), new Date(this.#clock.now()).toISOString());
    }));
  }
  finish(observation: ModelObservation): void {
    repositoryOperation(() => atomic(this.#db, () => {
      const record = this.read(observation.requestId);
      if (!record || record.runId !== observation.runId) throw new AppError('E_EVIDENCE_INVALID', 'Unregistered usage request');
      if (record.observation) {
        if (stableJson(record.observation) !== stableJson(observation)) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Conflicting usage for request');
        return;
      }
      if (observation.usage && ![observation.usage.inputTokens, observation.usage.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0))
        throw new AppError('E_EVIDENCE_INVALID', 'Invalid wire usage');
      record.observation = observation; record.state = observation.complete && observation.usage ? 'observed' : 'hold';
      this.#save(record);
    }));
  }
  #save(record: UsageRecord) {
    this.#db.prepare('UPDATE idempotency SET receipt_json=? WHERE key=?').run(stableJson(record), this.#key(record.requestId));
  }
  observePiCost(requestId: string, estimatedCost: number) {
    if (!Number.isFinite(estimatedCost) || estimatedCost < 0) throw new AppError('E_VALIDATION', 'Invalid cost observation');
    repositoryOperation(() => atomic(this.#db, () => {
      const record = this.read(requestId); if (!record) throw new AppError('E_NOT_FOUND', 'Usage request missing');
      if (record.piCostObservation !== undefined && record.piCostObservation !== estimatedCost) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Cost observation differs');
      record.piCostObservation = estimatedCost; this.#save(record);
    }));
  }
  settle(requestId: string, groupId: string, actualToolCalls: number) {
    if (!Number.isSafeInteger(actualToolCalls) || actualToolCalls < 0) throw new AppError('E_VALIDATION', 'Invalid measured tool usage');
    // Check the held reservation and settle in the same host transaction.
    return repositoryOperation(() => atomic(this.#db, () => {
      const record = this.read(requestId);
      const rows = this.#db.prepare('SELECT request_id FROM reservation WHERE group_id=?').all(groupId);
      if (!record || !rows.length || rows.some(r => r.request_id !== requestId)) throw new AppError('E_FORBIDDEN', 'Usage reservation binding mismatch');
      if (record.state === 'hold' || !record.observation?.usage) return { state: 'hold' as const, reason: 'usage_unknown', requestId, groupId };
      const usage = record.observation.usage;
      return new W2CRepository(this.#db, this.#clock).settle_inTx(groupId,
        { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, tool_calls: actualToolCalls },
        { usageEventId: requestId, ref: `w3-usage:${requestId}` });
    }));
  }
}
