/**
 * F1b service-Router delivery.
 *
 * A service run cannot be stored in `w2f_delivery` (its run_id FK is w2f_run only). The frozen 010
 * delivery effect domain is the supported representation: an `operation_effect_item` with
 * runNamespace='service', the service run/epoch and `delivery_id=NULL`, plus queued/observed/settled
 * facts. Their artifacts are the same re-read inbox/session records as the core path, so the two
 * paths share evidence rules without sharing an incompatible row.
 */
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';
import type { E010Repository } from '../contracts/sql/e010-repository.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import { deliveryIdOf, envelopeDigest, parseDeliveryEnvelope } from './envelope.ts';
import type { DeliveryEnvelope } from './envelope.ts';
import {
  assertSupervisedSessionDir, scanInboxRecords, scanObservedRecord, verifyInboxRecord, verifyObservedRecord,
} from './evidence.ts';
import type { InboxClaim, ObservedClaim } from './evidence.ts';
import { assertDeliveryAuthority } from './authority.ts';

const MAP_PREFIX = 'f1b:service-delivery:v1:';

export interface ServiceDeliveryRow {
  readonly deliveryId: string;
  readonly operationId: string;
  readonly itemId: string;
  readonly state: string;
  readonly factSequence: number;
}

interface Stored {
  readonly envelope: DeliveryEnvelope;
  readonly deliveryId: string;
  readonly operationId: string;
  readonly itemId: string;
  readonly state: string;
  readonly factSequence: number;
}

export class ServiceDeliveryCoordinator {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #e010: E010Repository;
  readonly #sessionDirFor: (key: RunKey) => string;

  constructor(db: DatabaseSync, clock: Clock, e010: E010Repository, options: { readonly sessionDirFor: (key: RunKey) => string }) {
    this.#db = db;
    this.#clock = clock;
    this.#e010 = e010;
    this.#sessionDirFor = options.sessionDirFor;
  }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }
  #key(deliveryId: string): string { return MAP_PREFIX + deliveryId; }

  #stored(deliveryId: string): Stored {
    const row = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(this.#key(deliveryId)) as { receipt_json?: string } | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Service delivery is not registered', { details: { deliveryId } });
    const parsed = JSON.parse(String(row.receipt_json)) as Omit<Stored, 'envelope'> & { envelope: unknown };
    const envelope = parseDeliveryEnvelope(parsed.envelope);
    return { ...parsed, envelope, deliveryId, operationId: String(parsed.operationId), itemId: String(parsed.itemId) };
  }

  #save(stored: Stored): void {
    this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
      .run(this.#key(stored.deliveryId), sha256Hex(stableJson(stored)), stableJson(stored), this.#now());
  }

  row(deliveryId: string): ServiceDeliveryRow {
    const stored = this.#stored(deliveryId);
    return { deliveryId, operationId: stored.operationId, itemId: stored.itemId, state: stored.state, factSequence: stored.factSequence };
  }

  facts(deliveryId: string): Array<Record<string, unknown>> {
    const stored = this.#stored(deliveryId);
    return this.#db.prepare('SELECT sequence,state,producer,evidence_kind,evidence_artifact_id,evidence_digest,observed_at FROM operation_effect_fact WHERE item_id=? ORDER BY sequence')
      .all(stored.itemId) as Array<Record<string, unknown>>;
  }

  #artifact(bytes: Uint8Array, media = 'application/json'): { id: string; digest: string } {
    const digest = sha256Hex(bytes);
    const existing = this.#db.prepare('SELECT id FROM artifact WHERE digest=?').get(digest) as { id?: string } | undefined;
    if (existing) return { id: String(existing.id), digest };
    const id = 'f1b-svc-' + digest.slice(0, 32);
    this.#db.prepare('INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)')
      .run(id, digest, media, bytes.length, this.#now());
    return { id, digest };
  }

  #append(stored: Stored, state: string, kind: string, evidence: unknown, adoptedRevision?: number,
    artifactRef?: { readonly id: string; readonly digest: string; readonly size: number }): Stored {
    const bytes = Buffer.from(stableJson(evidence), 'utf8');
    let artifact: { id: string; digest: string };
    if (artifactRef) {
      artifact = { id: artifactRef.id, digest: artifactRef.digest };
      const existing = this.#db.prepare('SELECT id FROM artifact WHERE id=?').get(artifactRef.id) as { id?: string } | undefined;
      if (!existing) {
        this.#db.prepare('INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)')
          .run(artifactRef.id, artifactRef.digest, 'application/json', artifactRef.size, this.#now());
      }
    } else {
      artifact = this.#artifact(bytes);
    }
    const result = this.#e010.appendEffect({
      itemId: stored.itemId, state: state as never, kind,
      artifactRef: artifact.id, digest: artifact.digest, ...(adoptedRevision === undefined ? {} : { adoptedRevision }),
    });
    const next = { ...stored, state, factSequence: Number(result.sequence) };
    this.#save(next);
    return next;
  }

  enqueue(value: DeliveryEnvelope): { deliveryId: string; replayed: boolean; state: string } {
    const envelope = parseDeliveryEnvelope(value);
    if (envelope.recipient.runNamespace !== 'service' || envelope.recipient.kind !== 'router' || envelope.subject.kind !== 'space_router') {
      throw new AppError('E_VALIDATION', 'Service delivery requires a service Router envelope', { details: { reason: 'service-envelope' } });
    }
    const deliveryId = deliveryIdOf(envelope);
    const existing = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(this.#key(deliveryId)) as { receipt_json?: string } | undefined;
    if (existing) {
      const stored = this.#stored(deliveryId);
      if (envelopeDigest(stored.envelope) !== envelopeDigest(envelope)) {
        throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Same service delivery identity with another digest', { details: { deliveryId } });
      }
      return { deliveryId, replayed: true, state: stored.state };
    }
    assertDeliveryAuthority(this.#db, this.#clock, envelope);
    const set = this.#db.prepare("SELECT sealed FROM operation_effect_set WHERE operation_id=? AND domain='delivery'").get(envelope.operationId) as { sealed?: number } | undefined;
    if (!set) throw new AppError('E_NOT_FOUND', 'Operation has no delivery effect set', { details: { operationId: envelope.operationId } });
    let item: { id?: string } | undefined;
    if (Number(set.sealed) === 1) {
      item = this.#db.prepare("SELECT id FROM operation_effect_item WHERE operation_id=? AND domain='delivery' AND run_namespace='service' AND run_id=?")
        .get(envelope.operationId, envelope.recipient.runId) as { id?: string } | undefined;
      if (!item) throw new AppError('E_STALE_CONTEXT', 'Delivery inventory is sealed without this service run', { details: { operationId: envelope.operationId } });
    } else {
      // E010Repository owns its own transaction; seal before the mapping transaction.
      const itemId = 'svc-eff-' + sha256Hex(stableJson([envelope.operationId, envelope.recipient.runId, envelope.recipient.ownerEpoch])).slice(0, 32);
      this.#e010.sealEffects({
        operationId: envelope.operationId,
        domain: 'delivery',
        inventoryRef: `f1b-service:${envelope.operationId}`,
        items: [{
          id: itemId, goal: 'delivered', runNamespace: 'service', runId: envelope.recipient.runId,
          epoch: Number(envelope.recipient.ownerEpoch),
        }],
      });
      item = { id: itemId };
    }
    return this.#tx(() => {
      const stored: Stored = {
        envelope, deliveryId, operationId: envelope.operationId, itemId: String(item.id),
        state: 'pending', factSequence: 0,
      };
      this.#save(stored);
      return { deliveryId, replayed: false, state: 'pending' };
    });
  }

  async dispatch(deliveryId: string, send: () => Promise<void> | void): Promise<{ deliveryId: string; state: string; sent: boolean }> {
    const stored = this.#stored(deliveryId);
    if (['queued', 'observed', 'settled'].includes(stored.state)) return { deliveryId, state: stored.state, sent: false };
    if (stored.state === 'failed' || stored.state === 'unknown') {
      throw new AppError('E_DECISION_CONFLICT', 'Service delivery is terminal', { details: { deliveryId, state: stored.state } });
    }
    assertDeliveryAuthority(this.#db, this.#clock, stored.envelope);
    let dispatched = stored;
    if (stored.state === 'pending') {
      dispatched = this.#append(stored, 'queued', 'dispatch', { deliveryId, envelopeDigest: envelopeDigest(stored.envelope), at: this.#now() });
      // The durable effect fact says queued/dispatch; the host mapping is still awaiting the ACK.
      dispatched = { ...dispatched, state: 'dispatching' };
      this.#save(dispatched);
    }
    try {
      await send();
      return { deliveryId, state: 'dispatching', sent: true };
    } catch (error) {
      const failed = this.#append({ ...dispatched, state: 'queued' }, 'failed', 'failed_known', { deliveryId, reason: String((error as Error)?.message ?? error) });
      this.#save({ ...failed, state: 'failed' });
      throw error;
    }
  }

  acceptAck(deliveryId: string, claim: InboxClaim): ServiceDeliveryRow {
    const stored = this.#stored(deliveryId);
    const expected = this.#sessionDirFor({ runNamespace: 'service', runId: stored.envelope.recipient.runId });
    assertSupervisedSessionDir(expected, claim.sessionDir);
    const verified = verifyInboxRecord({ sessionDir: expected, ledgerSha256: claim.ledgerSha256, envelope: stored.envelope });
    if (['queued', 'observed', 'settled'].includes(stored.state)) return this.row(deliveryId);
    if (stored.state !== 'dispatching') throw new AppError('E_DECISION_CONFLICT', 'ACK is not legal in this state', { details: { deliveryId, state: stored.state } });
    this.#append(stored, 'queued', 'queue_ack', {
      deliveryId, inbox: verified.inboxRef, inboxDigest: verified.ledgerSha256,
      sessionId: verified.sessionId, at: verified.at,
    }, undefined, { id: `f1b-ledger-${verified.ledgerSha256}`, digest: verified.ledgerSha256, size: verified.bytes ?? 1 });
    return this.row(deliveryId);
  }

  observe(deliveryId: string, claim: {
    readonly sessionDir: string; readonly sessionFile: string; readonly sessionId: string; readonly inboxDigest: string;
    readonly turnId: string; readonly userEntryId: string; readonly userEntrySha256: string;
  }): ObservedClaim {
    const stored = this.#stored(deliveryId);
    const expected = this.#sessionDirFor({ runNamespace: 'service', runId: stored.envelope.recipient.runId });
    assertSupervisedSessionDir(expected, claim.sessionDir);
    const verified = verifyObservedRecord({ ...claim, sessionDir: expected, envelope: stored.envelope });
    if (['observed', 'settled'].includes(stored.state)) return verified;
    if (stored.state !== 'queued') throw new AppError('E_DECISION_CONFLICT', 'Observation requires a queued service delivery', { details: { deliveryId, state: stored.state } });
    this.#append(stored, 'observed', 'turn_observed', {
      deliveryId, turnId: verified.userEntryId, userEntryId: verified.userEntryId,
      assistantEntryId: verified.assistantEntryId, sessionId: verified.sessionId, at: this.#now(),
    }, undefined, { id: `f1b-entry-${claim.userEntrySha256}`, digest: claim.userEntrySha256, size: verified.userBytes });
    return verified;
  }

  settle(deliveryId: string, evidence: unknown): ServiceDeliveryRow {
    const stored = this.#stored(deliveryId);
    if (stored.state === 'settled') return this.row(deliveryId);
    if (stored.state !== 'observed') throw new AppError('E_DECISION_CONFLICT', 'Settlement requires an observed service delivery', { details: { deliveryId, state: stored.state } });
    this.#append(stored, 'settled', 'delivery_settled', evidence);
    return this.row(deliveryId);
  }

  /** A revise/takeover/stale failure closes the delivery as a stable unknown, never a perpetuity. */
  invalidate(deliveryId: string, reason: string): ServiceDeliveryRow {
    const stored = this.#stored(deliveryId);
    if (['settled', 'failed', 'unknown'].includes(stored.state)) return this.row(deliveryId);
    this.#append(stored, 'unknown', 'lost', { deliveryId, reason });
    return this.row(deliveryId);
  }

  /** Re-scan this run's own evidence after a host restart; never sends again. */
  recover(deliveryId: string): { readonly deliveryId: string; readonly result: 'queued' | 'observed' | 'unknown' | 'unchanged'; readonly state: string } {
    const stored = this.#stored(deliveryId);
    const sessionDir = this.#sessionDirFor({ runNamespace: 'service', runId: stored.envelope.recipient.runId });
    if (stored.state === 'dispatching') {
      const claims = scanInboxRecords(sessionDir, stored.envelope);
      if (claims.length === 1) {
        const verified = verifyInboxRecord({ sessionDir, ledgerSha256: claims[0].ledgerSha256, envelope: stored.envelope });
        this.#append(stored, 'queued', 'queue_ack', {
          deliveryId, inbox: verified.inboxRef, inboxDigest: verified.ledgerSha256,
          sessionId: verified.sessionId, recovered: true, at: verified.at,
        }, undefined, { id: `f1b-ledger-${verified.ledgerSha256}`, digest: verified.ledgerSha256, size: verified.bytes ?? 1 });
        return { deliveryId, result: 'queued', state: 'queued' };
      }
      if (claims.length === 0) {
        this.#append(stored, 'unknown', 'lost', { deliveryId, reason: 'no-inbox-record' });
        return { deliveryId, result: 'unknown', state: 'unknown' };
      }
      this.#append(stored, 'unknown', 'lost', { deliveryId, reason: 'multiple-inbox-records', count: claims.length });
      return { deliveryId, result: 'unknown', state: 'unknown' };
    }
    if (stored.state === 'queued') {
      const observed = scanObservedRecord(sessionDir, stored.envelope);
      if (observed) {
        this.#append(stored, 'observed', 'turn_observed', {
          deliveryId, turnId: observed.userEntryId, userEntryId: observed.userEntryId,
          assistantEntryId: observed.assistantEntryId, sessionId: observed.sessionId, recovered: true, at: this.#now(),
        }, undefined, { id: `f1b-entry-${observed.userEntrySha256}`, digest: observed.userEntrySha256, size: observed.userBytes });
        return { deliveryId, result: 'observed', state: 'observed' };
      }
    }
    return { deliveryId, result: 'unchanged', state: stored.state };
  }

  #tx<T>(body: () => T): T {
    if (this.#db.isTransaction) throw new AppError('E_INTERNAL', 'Service delivery transaction cannot nest');
    try { return atomic(this.#db, body as never) as T; } catch (error) {
      if (error instanceof AppError) throw error;
      throw mapSqliteErrorV9(error);
    }
  }
}

export function serviceDeliveryId(envelope: DeliveryEnvelope): string { return deliveryIdOf(envelope); }
export function serviceEnvelopeDigest(envelope: DeliveryEnvelope): string { return envelopeDigest(envelope); }
export function serviceEvidenceNonce(): string { return randomUUID(); }
export function serviceEvidenceDigest(value: unknown): string { return jsonDigest(value); }
