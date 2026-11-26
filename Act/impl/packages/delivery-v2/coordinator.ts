/**
 * F1b core-run delivery coordinator â€?the host-side, single-writer state machine.
 *
 * The frozen 007 tables/triggers own the legal transitions; this module owns the interpretation of
 * evidence. Every fact is appended in one transaction and the trigger applies the state, so a
 * delivery can never be marked queued/observed/settled without its matching fact row.
 *
 * Ordering contract:
 *   pending -> dispatching (dispatch_attempt) happens BEFORE the IPC write;
 *   dispatching -> queued (pi_queue_ack) only after the inbox record is re-read from disk;
 *   queued -> observed (turn_context_observed) only after the user turn is re-read;
 *   observed -> settled (adoption_recorded) only with a registered artifact whose bytes are read.
 * A send whose ACK was lost stays dispatching until recovery proves one side or records ambiguous.
 * A stale envelope is refused by the injected authority port before any row/inbox exists.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import { deliveryIdOf, deliveryIdentity, envelopeDigest, parseDeliveryEnvelope } from './envelope.ts';
import type { DeliveryEnvelope } from './envelope.ts';
import {
  assertSupervisedSessionDir, findRecord, readSession, scanInboxRecords, scanObservedRecord, verifyAdoptionBytes, verifyInboxRecord, verifyObservedRecord,
} from './evidence.ts';
import type { InboxClaim, ObservedClaim } from './evidence.ts';
import type { EffectArtifactRef } from './effects.ts';

export interface DeliveryRow {
  readonly id: string;
  readonly eventId: string;
  readonly subjectKind: 'space_router' | 'task';
  readonly taskId: string | null;
  readonly taskRevision: number | null;
  readonly recipientKind: 'router' | 'worker' | 'reviewer' | 'human';
  readonly recipientId: string;
  readonly inputDigest: string;
  readonly attemptNo: number;
  readonly redeliveryOf: string | null;
  readonly state: string;
  readonly factVersion: number;
  readonly runId: string | null;
  readonly turnId: string | null;
}

export interface DeliveryFactRow {
  readonly factVersion: number;
  readonly fromState: string;
  readonly toState: string;
  readonly evidenceKind: string;
  readonly evidenceRef: string;
  readonly runId: string | null;
  readonly turnId: string | null;
  readonly adoptedRevision: number | null;
  readonly observedAt: string;
  readonly producerId: string;
}

export interface EnqueueResult {
  readonly deliveryId: string;
  readonly replayed: boolean;
  readonly state: string;
}

export interface DispatchResult {
  readonly deliveryId: string;
  readonly state: string;
  readonly sent: boolean;
}

/** Optional 010 delivery-effect mirror; the host stack supplies this, standalone tests may omit. */
export interface DeliveryEffects {
  seal(envelope: DeliveryEnvelope, deliveryId: string): Readonly<Record<string, string>>;
  record(itemId: string, state: 'queued' | 'observed' | 'settled' | 'unknown' | 'failed', kind: string,
    evidence: unknown, artifactRef?: EffectArtifactRef): void;
  sealAdoption(operationId: string, envelope: DeliveryEnvelope, row: DeliveryRow): string;
  recordAdoption(itemId: string, artifactRef: EffectArtifactRef, adoptedRevision: number): void;
}

export interface DeliveryCoordinatorOptions {
  /** Re-check current Task/assignment/lease/service authority before persist and before send. */
  readonly authority?: (envelope: DeliveryEnvelope) => void;
  /** The supervised run's own session directory; claims from elsewhere are refused. */
  readonly sessionDirFor?: (key: RunKey) => string;
  readonly effects?: DeliveryEffects;
  /** Fault injection only: abort adopt after the named step to prove the whole cross-domain write rolls back. */
  readonly adoptFault?: 'delivery-fact' | 'delivery-effect' | 'seal-adoption' | 'adoption-fact';
}

export interface ObservedReceipt {
  readonly deliveryId: string;
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly sessionId: string;
  readonly inboxDigest: string;
  readonly userEntryId: string;
  readonly userEntrySha256: string;
  readonly assistantEntryId: string | null;
  readonly at: string;
}

const DELIVERY_MAP_PREFIX = 'f1b:delivery-map:v1:';
const OBSERVED_PREFIX = 'f1b:observed:v1:';
const UNKNOWN_PREFIX = 'f1b:delivery-unknown:v1:';

export class DeliveryCoordinator {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #authority: DeliveryCoordinatorOptions['authority'];
  readonly #sessionDirFor: DeliveryCoordinatorOptions['sessionDirFor'];
  readonly #effects: DeliveryEffects | undefined;
  readonly #adoptFault: DeliveryCoordinatorOptions['adoptFault'];

  constructor(db: DatabaseSync, clock: Clock, options: DeliveryCoordinatorOptions = {}) {
    this.#db = db;
    this.#clock = clock;
    this.#authority = options.authority;
    this.#sessionDirFor = options.sessionDirFor;
    this.#effects = options.effects;
    this.#adoptFault = options.adoptFault;
  }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }

  #mapKey(envelope: DeliveryEnvelope): string {
    return DELIVERY_MAP_PREFIX + sha256Hex(stableJson(deliveryIdentity(envelope)));
  }

  row(deliveryId: string): DeliveryRow {
    const row = this.#db.prepare(
      `SELECT id,event_id,subject_kind,task_id,task_revision,recipient_kind,recipient_id,input_digest,
              attempt_no,redelivery_of,state,fact_version,run_id,turn_id FROM w2f_delivery WHERE id=?`,
    ).get(deliveryId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Delivery is not registered', { details: { deliveryId } });
    return {
      id: String(row.id), eventId: String(row.event_id),
      subjectKind: row.subject_kind as DeliveryRow['subjectKind'],
      taskId: row.task_id === null ? null : String(row.task_id),
      taskRevision: row.task_revision === null ? null : Number(row.task_revision),
      recipientKind: row.recipient_kind as DeliveryRow['recipientKind'],
      recipientId: String(row.recipient_id), inputDigest: String(row.input_digest),
      attemptNo: Number(row.attempt_no), redeliveryOf: row.redelivery_of === null ? null : String(row.redelivery_of),
      state: String(row.state), factVersion: Number(row.fact_version),
      runId: row.run_id === null ? null : String(row.run_id), turnId: row.turn_id === null ? null : String(row.turn_id),
    };
  }

  facts(deliveryId: string): DeliveryFactRow[] {
    return (this.#db.prepare(
      `SELECT fact_version,from_state,to_state,evidence_kind,evidence_ref,run_id,turn_id,adopted_revision,observed_at,producer_id
         FROM w2f_delivery_fact WHERE delivery_id=? ORDER BY fact_version`,
    ).all(deliveryId) as Array<Record<string, unknown>>).map(row => ({
      factVersion: Number(row.fact_version), fromState: String(row.from_state), toState: String(row.to_state),
      evidenceKind: String(row.evidence_kind), evidenceRef: String(row.evidence_ref),
      runId: row.run_id === null ? null : String(row.run_id), turnId: row.turn_id === null ? null : String(row.turn_id),
      adoptedRevision: row.adopted_revision === null ? null : Number(row.adopted_revision),
      observedAt: String(row.observed_at), producerId: String(row.producer_id),
    }));
  }

  envelopeOf(deliveryId: string): DeliveryEnvelope {
    const stored = this.#stored(deliveryId);
    if (!stored) throw new AppError('E_NOT_FOUND', 'Delivery envelope is not registered', { details: { deliveryId } });
    return stored.envelope;
  }

  observedReceipt(deliveryId: string): ObservedReceipt | null {
    const row = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(OBSERVED_PREFIX + sha256Hex(deliveryId)) as { receipt_json?: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(String(row.receipt_json)) as ObservedReceipt; } catch { return null; }
  }

  #stored(deliveryId: string): { envelope: DeliveryEnvelope; digest: string; itemId?: string } | null {
    const rows = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key LIKE ?').all(DELIVERY_MAP_PREFIX + '%') as Array<{ receipt_json?: string }>;
    for (const row of rows) {
      let parsed: { deliveryId?: unknown; envelope?: unknown; itemId?: unknown } | null = null;
      try { parsed = JSON.parse(String(row.receipt_json)) as { deliveryId?: unknown; envelope?: unknown; itemId?: unknown }; } catch { continue; }
      if (String(parsed.deliveryId) !== deliveryId) continue;
      const envelope = parseDeliveryEnvelope(parsed.envelope);
      return { envelope, digest: envelopeDigest(envelope), ...(typeof parsed.itemId === 'string' ? { itemId: parsed.itemId } : {}) };
    }
    return null;
  }

  #saveMapping(deliveryId: string, envelope: DeliveryEnvelope, digest: string, itemId?: string): void {
    this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
      .run(this.#mapKey(envelope), digest, stableJson({ deliveryId, envelopeDigest: digest, envelope, ...(itemId ? { itemId } : {}) }), this.#now());
  }

  /** Persist a new pending delivery, or return the original mapping for the same identity. */
  enqueue(value: DeliveryEnvelope): EnqueueResult {
    const envelope = parseDeliveryEnvelope(value);
    const deliveryId = deliveryIdOf(envelope);
    const digest = envelopeDigest(envelope);
    const key = this.#mapKey(envelope);
    const old = this.#db.prepare('SELECT request_digest,receipt_json FROM idempotency WHERE key=?').get(key) as
      | { request_digest?: string; receipt_json?: string } | undefined;
    if (old) {
      let stored: { deliveryId?: unknown; envelope?: unknown } | null = null;
      try { stored = JSON.parse(String(old.receipt_json)) as { deliveryId?: unknown; envelope?: unknown }; } catch { stored = null; }
      if (!stored) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Stored delivery mapping is unreadable', { details: { key } });
      const previous = parseDeliveryEnvelope(stored.envelope);
      if (envelopeDigest(previous) !== digest || String(stored.deliveryId) !== deliveryId) {
        throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Same delivery identity with a different digest or target', {
          details: { reason: 'delivery-identity', deliveryId },
        });
      }
      return { deliveryId, replayed: true, state: this.row(deliveryId).state };
    }
    // Refuse a stale envelope before it can produce any row or inbox record.
    this.#authority?.(envelope);
    return this.#tx('delivery.enqueue', () => {
      const existing = this.#db.prepare('SELECT input_digest, subject_kind, task_id, task_revision, recipient_kind, recipient_id FROM w2f_delivery WHERE id=?')
        .get(deliveryId) as Record<string, unknown> | undefined;
      if (existing) {
        if (String(existing.input_digest) !== digest || String(existing.subject_kind) !== envelope.subject.kind
          || String(existing.recipient_kind) !== envelope.recipient.kind || String(existing.recipient_id) !== envelope.recipient.id
          || (existing.task_id === null ? null : String(existing.task_id)) !== (envelope.subject.taskId ?? null)
          || (existing.task_revision === null ? null : Number(existing.task_revision)) !== (envelope.subject.taskRevision ?? null)) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Delivery id collides with a different identity', { details: { deliveryId } });
        }
      } else {
        this.#db.prepare(
          `INSERT INTO w2f_delivery(id,event_id,subject_kind,task_id,task_revision,recipient_kind,recipient_id,
             input_digest,attempt_no,redelivery_of,state,fact_version,run_id,turn_id,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?, 'pending',0,NULL,NULL,?)`,
        ).run(deliveryId, envelope.eventId, envelope.subject.kind, envelope.subject.taskId ?? null,
          envelope.subject.taskRevision ?? null, envelope.recipient.kind, envelope.recipient.id,
          digest, envelope.attemptNo, envelope.redeliveryOf ?? null, this.#now());
      }
      // Enumerate the operation's whole applicable set after the row exists and seal it once. The
      // bridge joins this transaction, so a failed seal leaves neither delivery nor effect rows.
      const sealed = this.#effects?.seal(envelope, deliveryId);
      const itemId = sealed?.[deliveryId];
      this.#saveMapping(deliveryId, envelope, digest, itemId);
      return { deliveryId, replayed: false, state: 'pending' };
    });
  }

  /**
   * Mark the dispatch attempt (and commit it), then send. A synchronous send failure is the only
   * case that may be recorded as undeliverable; an exception after a partial write is not.
   */
  async dispatch(deliveryId: string, send: () => Promise<void> | void): Promise<DispatchResult> {
    const row = this.row(deliveryId);
    if (row.state === 'queued' || row.state === 'observed' || row.state === 'settled') {
      return { deliveryId, state: row.state, sent: false };
    }
    if (row.state !== 'pending' && row.state !== 'dispatching') {
      throw new AppError('E_DECISION_CONFLICT', 'Delivery is not dispatchable', { details: { deliveryId, state: row.state } });
    }
    const envelope = this.envelopeOf(deliveryId);
    this.#authority?.(envelope);
    if (row.state === 'pending') {
      const itemId = this.#stored(deliveryId)?.itemId;
      this.#tx('delivery.dispatch', () => {
        this.#appendFact(deliveryId, 'pending', 'dispatching', 'dispatch_attempt', `dispatch:${this.#now()}`.slice(0, 512), {});
        if (this.#effects && itemId) this.#effects.record(itemId, 'queued', 'dispatch', { deliveryId, envelopeDigest: envelopeDigest(envelope), at: this.#now() });
      });
    }
    try {
      await send();
      return { deliveryId, state: 'dispatching', sent: true };
    } catch (error) {
      const current = this.row(deliveryId);
      if (current.state === 'dispatching') {
        const itemId = this.#stored(deliveryId)?.itemId;
        this.#tx('delivery.dispatch-failed', () => {
          this.#appendFact(deliveryId, 'dispatching', 'failed', 'undeliverable', `ipc-send-failed:${String((error as Error)?.message ?? error)}`.slice(0, 512), {});
          if (this.#effects && itemId) this.#effects.record(itemId, 'failed', 'failed_known', { deliveryId, reason: 'ipc-send-failed' });
        });
      }
      throw error;
    }
  }

  /** ACK is accepted only when the persisted inbox ledger proves it and comes from this run's dir. */
  acceptAck(deliveryId: string, claim: InboxClaim): DeliveryRow {
    const envelope = this.envelopeOf(deliveryId);
    const sessionDir = this.#sessionDirFor
      ? assertSupervisedSessionDir(this.#sessionDirFor({ runNamespace: envelope.recipient.runNamespace, runId: envelope.recipient.runId }), claim.sessionDir)
      : claim.sessionDir;
    const verified = verifyInboxRecord({ sessionDir, ledgerSha256: claim.ledgerSha256, envelope });
    return this.#tx('delivery.ack', () => {
      const row = this.row(deliveryId);
      if (row.state === 'queued' || row.state === 'observed' || row.state === 'settled') {
        if (row.runId !== null && row.runId !== envelope.recipient.runId) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Delivery already maps to another run', { details: { deliveryId } });
        }
        return row;
      }
      if (row.state === 'failed') throw new AppError('E_DECISION_CONFLICT', 'A failed attempt cannot be acknowledged', { details: { deliveryId } });
      const from = row.state;
      const evidenceKind = from === 'ambiguous' ? 'reconciliation' : 'pi_queue_ack';
      if (from !== 'dispatching' && from !== 'ambiguous') {
        throw new AppError('E_DECISION_CONFLICT', 'ACK is not legal in this state', { details: { deliveryId, state: from } });
      }
      const artifactId = this.#evidenceArtifact(verified.ledgerSha256, verified.bytes ?? 1);
      this.#appendFact(deliveryId, from, 'queued', evidenceKind, verified.inboxRef, {
        runId: envelope.recipient.runId, evidenceArtifactId: artifactId,
      });
      const itemId = this.#stored(deliveryId)?.itemId;
      if (this.#effects && itemId) {
        this.#effects.record(itemId, 'queued', 'queue_ack', {
          deliveryId, inbox: verified.inboxRef, inboxDigest: verified.ledgerSha256,
          sessionId: verified.sessionId, at: verified.at,
        }, this.#factArtifact(deliveryId, evidenceKind));
      }
      return this.row(deliveryId);
    });
  }

  /** `observed` additionally needs the real user turn that followed the context marker. */
  observe(deliveryId: string, claim: {
    readonly sessionDir: string; readonly sessionFile: string; readonly sessionId: string; readonly inboxDigest: string;
    readonly turnId: string; readonly userEntryId: string; readonly userEntrySha256: string;
  }): ObservedClaim {
    const envelope = this.envelopeOf(deliveryId);
    const sessionDir = this.#sessionDirFor
      ? assertSupervisedSessionDir(this.#sessionDirFor({ runNamespace: envelope.recipient.runNamespace, runId: envelope.recipient.runId }), claim.sessionDir)
      : claim.sessionDir;
    const verified = verifyObservedRecord({ ...claim, sessionDir, envelope });
    return this.#tx('delivery.observe', () => {
      const row = this.row(deliveryId);
      if (row.state === 'observed' || row.state === 'settled') {
        if (row.turnId !== null && row.turnId !== verified.userEntryId) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Delivery was already observed at another turn', { details: { deliveryId } });
        }
        return verified;
      }
      if (row.state !== 'queued' && row.state !== 'ambiguous') {
        throw new AppError('E_DECISION_CONFLICT', 'Observation requires a queued delivery', { details: { deliveryId, state: row.state } });
      }
      const artifactId = this.#evidenceArtifact(claim.userEntrySha256, verified.userBytes);
      this.#appendFact(deliveryId, row.state, 'observed',
        row.state === 'ambiguous' ? 'reconciliation' : 'turn_context_observed',
        `session:${verified.sessionId}:turn=${verified.userEntryId}:sha=${claim.userEntrySha256}`,
        { runId: envelope.recipient.runId, turnId: verified.userEntryId, evidenceArtifactId: artifactId });
      const receipt: ObservedReceipt = {
        deliveryId, sessionDir, sessionFile: verified.sessionFile, sessionId: verified.sessionId,
        inboxDigest: claim.inboxDigest, userEntryId: verified.userEntryId,
        userEntrySha256: claim.userEntrySha256, assistantEntryId: verified.assistantEntryId, at: this.#now(),
      };
      this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(OBSERVED_PREFIX + sha256Hex(deliveryId), sha256Hex(stableJson(receipt)), stableJson(receipt), this.#now());
      const itemId = this.#stored(deliveryId)?.itemId;
      if (this.#effects && itemId) {
        this.#effects.record(itemId, 'observed', 'turn_observed', {
          deliveryId, turnId: verified.userEntryId, assistantEntryId: verified.assistantEntryId,
          userEntrySha256: claim.userEntrySha256, inboxDigest: claim.inboxDigest,
        }, this.#factArtifact(deliveryId, 'turn_context_observed'));
      }
      return verified;
    });
  }

  /**
   * Adoption: the artifact must already be registered, its bytes re-read, and its content must bind
   * the observed turn, the original Task, the actual assistant entry and exactly the requested
   * revision. A model's prose cannot call this.
   */
  adopt(deliveryId: string, input: {
    readonly artifactId: string; readonly artifactDigest: string; readonly bytes: Uint8Array; readonly adoptedRevision?: number;
  }): DeliveryRow {
    // The effect port must exist before any 007/010 write; otherwise a no-effects build would leave
    // the delivery settled with no operation adoption domain.
    if (!this.#effects) {
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Operation adoption effect port is not wired', { details: { deliveryId } });
    }
    const effects = this.#effects;
    return this.#tx('delivery.adopt', () => {
      const row = this.row(deliveryId);
      const envelope = this.envelopeOf(deliveryId);
      if (row.state !== 'observed') {
        throw new AppError('E_DECISION_CONFLICT', 'Adoption requires an observed delivery', { details: { deliveryId, state: row.state } });
      }
      if (row.runId === null || row.turnId === null) {
        throw new AppError('E_EVIDENCE_INVALID', 'Observed delivery lacks its run/turn evidence', { details: { deliveryId } });
      }
      const observed = this.observedReceipt(deliveryId);
      if (!observed || observed.userEntryId !== row.turnId) {
        throw new AppError('E_EVIDENCE_INVALID', 'Observed receipt is missing or names another turn', { details: { reason: 'observed-receipt' } });
      }
      const artifact = this.#db.prepare('SELECT id,digest,size FROM artifact WHERE id=? AND digest=?')
        .get(input.artifactId, input.artifactDigest) as { id?: string; digest?: string; size?: number } | undefined;
      if (!artifact) throw new AppError('E_NOT_FOUND', 'Adoption artifact is not registered', { details: { artifactId: input.artifactId } });
      if (Number(artifact.size) !== input.bytes.length) {
        throw new AppError('E_EVIDENCE_INVALID', 'Registered artifact size differs from the bytes', { details: { artifactId: input.artifactId } });
      }
      const version = this.#db.prepare('SELECT producer_run_id FROM artifact_version WHERE artifact_id=? ORDER BY version DESC LIMIT 1')
        .get(input.artifactId) as { producer_run_id?: string } | undefined;
      if (!version || String(version.producer_run_id) !== row.runId) {
        throw new AppError('E_EVIDENCE_INVALID', 'Adoption artifact was not produced by this delivery run', {
          details: { artifactId: input.artifactId, expectedRun: row.runId },
        });
      }
      if (row.taskId === null || row.taskRevision === null || envelope.subject.kind !== 'task') {
        throw new AppError('E_VALIDATION', 'Adoption is only defined for a task delivery', { details: { deliveryId } });
      }
      const adoption = verifyAdoptionBytes(input.bytes, {
        digest: input.artifactDigest, deliveryId,
        runKey: { runNamespace: envelope.recipient.runNamespace, runId: envelope.recipient.runId } as RunKey,
        sessionId: observed.sessionId, inboxDigest: this.#inboxDigestOf(deliveryId),
        userEntryId: row.turnId, assistantEntryId: this.#assistantEntryFor(observed, row.turnId),
        taskId: row.taskId, taskRevision: row.taskRevision, adoptedRevision: row.taskRevision,
        assignmentId: String(envelope.recipient.assignmentId ?? ''),
        leaseEpoch: Number(envelope.recipient.leaseEpoch ?? -1),
      });
      if (input.adoptedRevision !== undefined && input.adoptedRevision !== adoption.adoptedRevision) {
        throw new AppError('E_EVIDENCE_INVALID', 'Adopted revision differs from the verified artifact', { details: { deliveryId } });
      }
      this.#appendFact(deliveryId, 'observed', 'settled', 'adoption_recorded',
        `artifact:${input.artifactId}:sha=${input.artifactDigest}`,
        { runId: row.runId, turnId: row.turnId, adoptedRevision: adoption.adoptedRevision, evidenceArtifactId: input.artifactId });
      this.#abortAdopt('delivery-fact');
      const itemId = this.#stored(deliveryId)?.itemId;
      const adoptionRef = { id: input.artifactId, digest: input.artifactDigest };
      if (itemId) {
        effects.record(itemId, 'settled', 'delivery_settled', {
          deliveryId, artifactId: input.artifactId, adoptedRevision: adoption.adoptedRevision,
        }, adoptionRef);
      }
      this.#abortAdopt('delivery-effect');
      const adoptionItem = effects.sealAdoption(envelope.operationId, envelope, row);
      this.#abortAdopt('seal-adoption');
      effects.recordAdoption(adoptionItem, adoptionRef, adoption.adoptedRevision);
      this.#abortAdopt('adoption-fact');
      return this.row(deliveryId);
    });
  }

  #abortAdopt(point: NonNullable<DeliveryCoordinatorOptions['adoptFault']>): void {
    if (this.#adoptFault === point) {
      throw new AppError('E_INTERNAL', 'Injected adopt abort', { details: { reason: 'adopt-fault', point } });
    }
  }

  /**
   * A revise/takeover after the envelope was persisted makes the pending text stale. It is closed as
   * a stable ambiguous fact (reconciliation), never left as a perpetual queued delivery.
   */
  invalidate(deliveryId: string, reason: string): DeliveryRow {
    const row = this.row(deliveryId);
    if (row.state === 'settled' || row.state === 'failed' || row.state === 'ambiguous') return row;
    if (row.state !== 'queued' && row.state !== 'observed' && row.state !== 'dispatching') {
      throw new AppError('E_DECISION_CONFLICT', 'Delivery is not invalidatable', { details: { deliveryId, state: row.state } });
    }
    this.#tx('delivery.invalidate', () => {
      const kind = row.state === 'dispatching' ? 'ack_lost' : 'reconciliation';
      this.#appendFact(deliveryId, row.state, 'ambiguous', kind, `invalidate:${reason}`.slice(0, 512), {});
      const itemId = this.#stored(deliveryId)?.itemId;
      if (this.#effects && itemId) this.#effects.record(itemId, 'unknown', 'lost', { deliveryId, reason });
    });
    return this.row(deliveryId);
  }

  #assistantEntryFor(observed: ObservedReceipt, turnId: string): string | null {
    if (observed.assistantEntryId !== null) return observed.assistantEntryId;
    try {
      const document = readSession(observed.sessionDir, observed.sessionFile);
      const user = findRecord(document, turnId);
      for (let index = user.index + 1; index < document.records.length; index += 1) {
        const candidate = document.records[index].entry;
        if (candidate.type === 'message' && (candidate.message as { role?: unknown } | undefined)?.role === 'assistant') return String(candidate.id);
      }
    } catch { return null; }
    return null;
  }

  #factArtifact(deliveryId: string, evidenceKind: string): EffectArtifactRef | undefined {
    const row = this.#db.prepare(
      `SELECT f.evidence_artifact_id AS id,a.digest AS digest FROM w2f_delivery_fact f
         JOIN artifact a ON a.id=f.evidence_artifact_id
        WHERE f.delivery_id=? AND f.evidence_kind=? ORDER BY f.fact_version DESC LIMIT 1`,
    ).get(deliveryId, evidenceKind) as { id?: string; digest?: string } | undefined;
    return row?.id && row.digest ? { id: String(row.id), digest: String(row.digest) } : undefined;
  }

  #inboxDigestOf(deliveryId: string): string {
    const fact = this.facts(deliveryId).find(item => item.evidenceKind === 'pi_queue_ack' || item.evidenceKind === 'reconciliation');
    const match = /^inbox:([a-f0-9]{64})$/.exec(fact?.evidenceRef ?? '');
    if (!match) throw new AppError('E_EVIDENCE_INVALID', 'ACK fact does not name its inbox ledger digest', { details: { deliveryId } });
    return match[1];
  }

  /**
   * Recovery of two windows without re-sending: a missing ACK is promoted through the frozen
   * dispatching->ambiguous->queued path; an already observed user turn is re-read from this run's
   * session directory and promoted queued->observed.
   */
  recover(deliveryId: string, sessionDir: string): { readonly deliveryId: string; readonly result: 'queued' | 'observed' | 'ambiguous' | 'unchanged'; readonly state: string } {
    const row = this.row(deliveryId);
    if (row.state !== 'dispatching' && row.state !== 'queued') return { deliveryId, result: 'unchanged', state: row.state };
    const envelope = this.envelopeOf(deliveryId);
    const supervised = this.#sessionDirFor
      ? assertSupervisedSessionDir(this.#sessionDirFor({ runNamespace: envelope.recipient.runNamespace, runId: envelope.recipient.runId }), sessionDir)
      : sessionDir;
    if (row.state === 'queued') {
      const observed = scanObservedRecord(supervised, envelope);
      if (!observed) return { deliveryId, result: 'unchanged', state: row.state };
      this.#tx('delivery.recover-observed', () => {
        const artifactId = this.#evidenceArtifact(observed.userEntrySha256, observed.userBytes);
        this.#appendFact(deliveryId, 'queued', 'observed', 'turn_context_observed',
          `session:${observed.sessionId}:turn=${observed.userEntryId}:sha=${observed.userEntrySha256}`,
          { runId: envelope.recipient.runId, turnId: observed.userEntryId, evidenceArtifactId: artifactId });
        const receipt: ObservedReceipt = {
          deliveryId, sessionDir: supervised, sessionFile: observed.sessionFile, sessionId: observed.sessionId,
          inboxDigest: this.#inboxDigestOf(deliveryId), userEntryId: observed.userEntryId,
          userEntrySha256: observed.userEntrySha256, assistantEntryId: observed.assistantEntryId, at: this.#now(),
        };
        this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
          .run(OBSERVED_PREFIX + sha256Hex(deliveryId), sha256Hex(stableJson(receipt)), stableJson(receipt), this.#now());
        const itemId = this.#stored(deliveryId)?.itemId;
        if (this.#effects && itemId) this.#effects.record(itemId, 'observed', 'turn_observed', { deliveryId, recovered: true }, this.#factArtifact(deliveryId, 'turn_context_observed'));
      });
      return { deliveryId, result: 'observed', state: 'observed' };
    }
    let claims: InboxClaim[];
    try { claims = scanInboxRecords(supervised, envelope); } catch { claims = []; }
    if (claims.length === 1) {
      const verified = verifyInboxRecord({ sessionDir: supervised, ledgerSha256: claims[0].ledgerSha256, envelope });
      this.#tx('delivery.recover', () => {
        this.#appendFact(deliveryId, 'dispatching', 'ambiguous', 'ack_lost', 'recovery:verified-inbox-record', {});
        const artifactId = this.#evidenceArtifact(verified.ledgerSha256, verified.bytes ?? 1);
        this.#appendFact(deliveryId, 'ambiguous', 'queued', 'reconciliation',
          `${verified.inboxRef}`.slice(0, 512),
          { runId: envelope.recipient.runId, evidenceArtifactId: artifactId });
        const itemId = this.#stored(deliveryId)?.itemId;
        if (this.#effects && itemId) this.#effects.record(itemId, 'queued', 'queue_ack', { deliveryId, inbox: verified.inboxRef, inboxDigest: verified.ledgerSha256, sessionId: verified.sessionId, recovered: true }, this.#factArtifact(deliveryId, 'reconciliation'));
      });
      return { deliveryId, result: 'queued', state: 'queued' };
    }
    this.#appendFact(deliveryId, 'dispatching', 'ambiguous', 'ack_lost',
      `recovery:${claims.length === 0 ? 'no-inbox-record' : 'multiple-inbox-records'}`, {});
    this.#db.prepare('INSERT OR IGNORE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
      .run(UNKNOWN_PREFIX + sha256Hex(deliveryId), sha256Hex(stableJson({ deliveryId, reason: 'ack-lost' })),
        stableJson({ deliveryId, reason: claims.length === 0 ? 'no-inbox-record' : 'multiple-inbox-records', observedAt: this.#now() }), this.#now());
    const itemId = this.#stored(deliveryId)?.itemId;
    if (this.#effects && itemId) this.#effects.record(itemId, 'unknown', 'lost', { deliveryId, reason: 'ack-lost' });
    return { deliveryId, result: 'ambiguous', state: 'ambiguous' };
  }

  #evidenceArtifact(digest: string, bytes: number): string {
    const existing = this.#db.prepare('SELECT id FROM artifact WHERE digest=?').get(digest) as { id?: string } | undefined;
    if (existing) return String(existing.id);
    const id = 'f1b-ev-' + digest.slice(0, 40);
    this.#db.prepare('INSERT OR IGNORE INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)')
      .run(id, digest, 'application/json', bytes, this.#now());
    const row = this.#db.prepare('SELECT id FROM artifact WHERE digest=?').get(digest) as { id?: string } | undefined;
    if (!row) throw new AppError('E_EVIDENCE_INVALID', 'Evidence artifact could not be registered', { details: { digest } });
    return String(row.id);
  }

  #appendFact(deliveryId: string, from: string, to: string, evidenceKind: string, evidenceRef: string,
    extra: { readonly runId?: string; readonly turnId?: string; readonly adoptedRevision?: number; readonly evidenceArtifactId?: string }): number {
    const row = this.row(deliveryId);
    if (row.state !== from) {
      throw new AppError('E_DECISION_CONFLICT', 'Delivery state moved before this fact', {
        details: { deliveryId, expected: from, actual: row.state },
      });
    }
    const version = row.factVersion + 1;
    this.#db.prepare(
      `INSERT INTO w2f_delivery_fact(delivery_id,fact_version,from_state,to_state,evidence_kind,evidence_ref,
         run_id,turn_id,adopted_revision,observed_at,producer_id,evidence_artifact_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(deliveryId, version, from, to, evidenceKind, evidenceRef,
      extra.runId ?? null, extra.turnId ?? null, extra.adoptedRevision ?? null, this.#now(), 'F1b.delivery',
      extra.evidenceArtifactId ?? null);
    return version;
  }

  #tx<T>(name: string, body: () => T): T {
    if (this.#db.isTransaction) throw new AppError('E_INTERNAL', 'Delivery transaction cannot nest', { details: { name } });
    try {
      return atomic(this.#db, body as never) as T;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw mapSqliteErrorV9(error);
    }
  }
}

export function deliveryEvidenceDigest(value: unknown): string { return jsonDigest(value); }
