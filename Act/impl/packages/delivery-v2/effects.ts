/**
 * Narrow host port for the 010 delivery/adoption effect facts.
 *
 * The delivery fact tables (007) and the operation effect tables (010) are two domains. When both
 * must move, this module writes the existing 010 rows through a narrow port in the caller's
 * transaction — it does not copy E010 authorization, input or control logic. The caller is
 * host-only code; the model never reaches it.
 *
 * A delivery inventory is enumerated from trusted run rows, never supplied member by member. An
 * effect fact binds the artifact of the actual inbox/session/adoption bytes, and the artifact and
 * fact insert in one transaction so a failed fact cannot leave an orphan artifact.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';
import type { DeliveryEnvelope } from './envelope.ts';

export interface DeliveryEffectItem {
  readonly itemId: string;
  readonly operationId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly taskId?: string;
  readonly taskRevision?: number;
  readonly assignmentId?: string;
  readonly leaseEpoch?: number;
  readonly deliveryId?: string;
}

export interface EffectArtifactRef {
  readonly id: string;
  readonly digest: string;
}

export class DeliveryEffectBridge {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;

  constructor(db: DatabaseSync, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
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

  #createArtifact(evidence: unknown): EffectArtifactRef {
    const bytes = Buffer.from(stableJson(evidence), 'utf8');
    const digest = sha256Hex(bytes);
    const existing = this.#db.prepare('SELECT id FROM artifact WHERE digest=?').get(digest) as { id?: string } | undefined;
    if (existing) return { id: String(existing.id), digest };
    const id = 'f1b-eff-' + digest.slice(0, 32);
    this.#db.prepare('INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)')
      .run(id, digest, 'application/json', bytes.length, this.#now());
    return { id, digest };
  }

  /**
   * Enumerate every applicable delivery of this operation from trusted rows (delivery event ->
   * input submission -> operation) and seal the whole set once. A member added after sealing makes
   * a later call fail rather than silently leaving an unsealed applicable delivery.
   */
  sealCompleteDeliverySet(operationId: string): Readonly<Record<string, string>> {
    return this.#tx(() => {
      const set = this.#db.prepare("SELECT sealed FROM operation_effect_set WHERE operation_id=? AND domain='delivery'")
        .get(operationId) as { sealed?: number } | undefined;
      if (!set) throw new AppError('E_NOT_FOUND', 'Operation has no delivery effect set', { details: { operationId } });
      const operation = this.#db.prepare('SELECT kind,action,intent_id,task_id,task_revision FROM api_operation WHERE id=?').get(operationId) as
        | { kind?: string; action?: string | null; intent_id?: string | null; task_id?: string | null; task_revision?: number | null }
        | undefined;
      if (!operation) throw new AppError('E_NOT_FOUND', 'Operation is not registered', { details: { operationId } });
      // Control-produced input (revise): the delivery is named by the durable intent, not by an
      // input_submission on the operation. Everything else keeps the F1b query untouched.
      const control = String(operation.kind) === 'control';
      let eventId: string | null = null;
      if (control) {
        if (String(operation.action) !== 'revise' || operation.intent_id === null) {
          throw new AppError('E_VALIDATION', 'Only a revise operation seals a control delivery', { details: { operationId } });
        }
        const intent = this.#db.prepare('SELECT payload_json FROM control_intent WHERE id=?').get(String(operation.intent_id)) as { payload_json?: string } | undefined;
        try { eventId = String((JSON.parse(String(intent?.payload_json ?? '{}')) as { inputEventId?: unknown }).inputEventId ?? ''); } catch { eventId = ''; }
        if (eventId === '') throw new AppError('E_INTERNAL', 'Revise intent has no input event', { details: { operationId } });
      }
      const deliveryRows = (control
        ? this.#db.prepare(
          `SELECT d.id AS delivery_id,d.task_id,d.task_revision,d.recipient_kind,
                  r.id AS run_id,r.space_id,r.task_id AS run_task,r.binding_kind,r.assignment_id,r.lease_epoch,r.owner_epoch,
                  t.revision AS task_current,o.work_item_id
             FROM w2f_delivery d
             JOIN api_operation o ON o.id=?
             JOIN w2f_run r ON r.id = CASE WHEN d.recipient_kind='worker' THEN substr(d.recipient_id,6) ELSE d.run_id END
             JOIN task t ON t.id=d.task_id
            WHERE d.event_id=? AND d.task_id=o.task_id AND d.recipient_kind='worker'
            ORDER BY d.id`,
        ).all(operationId, eventId)
        : this.#db.prepare(
          `SELECT d.id AS delivery_id,d.task_id,d.task_revision,d.recipient_kind,
                  r.id AS run_id,r.space_id,r.task_id AS run_task,r.binding_kind,r.assignment_id,r.lease_epoch,r.owner_epoch,
                  t.revision AS task_current,o.work_item_id
             FROM w2f_delivery d
             JOIN input_submission s ON s.event_id=d.event_id
             JOIN api_operation o ON o.input_id=s.id
             JOIN w2f_run r ON r.id = CASE WHEN d.recipient_kind='worker' THEN substr(d.recipient_id,6) ELSE d.run_id END
             JOIN task t ON t.id=d.task_id
            WHERE o.id=? AND d.recipient_kind='worker'
            ORDER BY d.id`,
        ).all(operationId)) as Array<Record<string, unknown>>;
      if (deliveryRows.length === 0) {
        throw new AppError('E_VALIDATION', 'Operation has no applicable core delivery member', { details: { operationId } });
      }
      const existing = this.#db.prepare("SELECT id FROM operation_effect_item WHERE operation_id=? AND domain='delivery'")
        .all(operationId) as Array<{ id: string }>;
      if (Number(set.sealed) === 1) {
        if (existing.length !== deliveryRows.length) {
          throw new AppError('E_STALE_CONTEXT', 'Sealed delivery inventory does not match the applicable set', {
            details: { operationId, sealed: existing.length, applicable: deliveryRows.length },
          });
        }
        const mapped: Record<string, string> = {};
        for (const row of deliveryRows) {
          const item = this.#db.prepare("SELECT id FROM operation_effect_item WHERE operation_id=? AND domain='delivery' AND delivery_id=?")
            .get(operationId, String(row.delivery_id)) as { id?: string } | undefined;
          if (!item) throw new AppError('E_STALE_CONTEXT', 'Sealed delivery inventory is missing a member', { details: { deliveryId: String(row.delivery_id) } });
          mapped[String(row.delivery_id)] = String(item.id);
        }
        return mapped;
      }
      const ids: Record<string, string> = {};
      for (const row of deliveryRows) {
        if (String(row.binding_kind) !== 'assignment' || row.assignment_id === null || row.lease_epoch === null) {
          throw new AppError('E_STALE_CONTEXT', 'Delivery run is not assignment-bound', { details: { deliveryId: String(row.delivery_id) } });
        }
        if (String(row.run_task) !== String(row.task_id) || Number(row.task_current) !== Number(row.task_revision)) {
          throw new AppError('E_STALE_CONTEXT', 'Delivery member is not bound to its current task revision', {
            details: { deliveryId: String(row.delivery_id) },
          });
        }
        const itemId = 'eff-' + sha256Hex(stableJson([operationId, 'delivery', row.delivery_id])).slice(0, 32);
        // A revise operation's own revision is the one it was accepted at; the delivery row already
        // targets the new revision. The frozen item guard binds items to the operation revision.
        const operationRevision = control ? Number(operation.task_revision ?? 0) : Number(row.task_revision);
        this.#db.prepare(
          `INSERT INTO operation_effect_item(id,operation_id,domain,goal,task_id,task_revision,work_item_id,assignment_id,lease_epoch,
             run_namespace,run_id,run_epoch,job_id,delivery_id,requested_revision,created_at)
           VALUES(?,?,'delivery','delivered',?,?,?,?,?, 'core',?,?,NULL,?,?,?)`,
        ).run(itemId, operationId, String(row.task_id), operationRevision, row.work_item_id === null ? null : String(row.work_item_id),
          String(row.assignment_id), Number(row.lease_epoch), String(row.run_id), Number(row.lease_epoch ?? row.owner_epoch ?? 0),
          String(row.delivery_id), Number(row.task_revision), this.#now());
        ids[String(row.delivery_id)] = itemId;
      }
      const changed = this.#db.prepare(
        `UPDATE operation_effect_set SET sealed=1,version=version+1,disposition='required',inventory_ref=?
          WHERE operation_id=? AND domain='delivery' AND sealed=0`,
      ).run(`f1b:delivery:${operationId}`, operationId).changes;
      if (Number(changed) !== 1) throw new AppError('E_VALIDATION', 'Delivery inventory seal failed', { details: { operationId } });
      return ids;
    });
  }

  /** Seal the adoption domain for the task-bound operation of this delivery. */
  sealAdoption(operationId: string, input: {
    readonly runId: string; readonly epoch: number; readonly assignmentId: string; readonly leaseEpoch: number; readonly workItemId?: string;
  }): string {
    return this.#tx(() => {
      const operation = this.#db.prepare('SELECT task_id,task_revision,action FROM api_operation WHERE id=?')
        .get(operationId) as { task_id?: string | null; task_revision?: number | null; action?: string | null } | undefined;
      if (!operation || operation.task_id === null || operation.task_revision === null) {
        throw new AppError('E_VALIDATION', 'Adoption requires a task-bound operation', { details: { operationId } });
      }
      const requested = Number(operation.task_revision) + (operation.action === 'revise' ? 1 : 0);
      const existing = this.#db.prepare("SELECT id FROM operation_effect_item WHERE operation_id=? AND domain='adoption' AND run_namespace='core' AND run_id=?")
        .get(operationId, input.runId) as { id?: string } | undefined;
      if (existing) return String(existing.id);
      const itemId = 'adopt-' + sha256Hex(stableJson([operationId, 'adoption', input.runId])).slice(0, 32);
      this.#db.prepare(
        `INSERT INTO operation_effect_item(id,operation_id,domain,goal,task_id,task_revision,work_item_id,assignment_id,lease_epoch,
           run_namespace,run_id,run_epoch,job_id,delivery_id,requested_revision,created_at)
         VALUES(?,?,'adoption','adopted',?,?,?,?,?, 'core',?,?,NULL,NULL,?,?)`,
      ).run(itemId, operationId, operation.task_id ?? null, operation.task_revision ?? null, input.workItemId ?? null,
        input.assignmentId, input.leaseEpoch, input.runId, input.epoch, requested, this.#now());
      const set = this.#db.prepare("SELECT sealed FROM operation_effect_set WHERE operation_id=? AND domain='adoption'")
        .get(operationId) as { sealed?: number } | undefined;
      if (!set) throw new AppError('E_NOT_FOUND', 'Operation has no adoption effect set', { details: { operationId } });
      if (Number(set.sealed) === 0) {
        const changed = this.#db.prepare(
          `UPDATE operation_effect_set SET sealed=1,version=version+1,disposition='required',inventory_ref=?
            WHERE operation_id=? AND domain='adoption' AND sealed=0`,
        ).run(`f1b:adoption:${operationId}`, operationId).changes;
        if (Number(changed) !== 1) throw new AppError('E_VALIDATION', 'Adoption inventory seal failed', { details: { operationId } });
      }
      return itemId;
    });
  }

  /**
   * Append one effect fact. When the caller supplies the already-registered artifact of the real
   * inbox/session/adoption bytes, that exact artifact is bound; otherwise a digest of the supplied
   * transition evidence is registered. Artifact + fact share one transaction.
   */
  record(itemId: string, state: 'queued' | 'observed' | 'settled' | 'unknown' | 'failed', kind: string,
    evidence: unknown, artifactRef?: EffectArtifactRef): number {
    return this.#tx(() => {
      const item = this.#db.prepare('SELECT id,operation_id,domain,requested_revision FROM operation_effect_item WHERE id=?')
        .get(itemId) as { id?: string; operation_id?: string; domain?: string; requested_revision?: number } | undefined;
      if (!item) throw new AppError('E_NOT_FOUND', 'Effect item is not registered', { details: { itemId } });
      const set = this.#db.prepare('SELECT sealed,disposition FROM operation_effect_set WHERE operation_id=? AND domain=?')
        .get(String(item.operation_id), String(item.domain)) as { sealed?: number; disposition?: string } | undefined;
      if (!set || Number(set.sealed) !== 1 || String(set.disposition) !== 'required') {
        throw new AppError('E_VALIDATION', 'Effect inventory is not sealed as required', { details: { itemId } });
      }
      let artifact: EffectArtifactRef;
      if (artifactRef) {
        const stored = this.#db.prepare('SELECT id,digest FROM artifact WHERE id=?').get(artifactRef.id) as { id?: string; digest?: string } | undefined;
        if (!stored || String(stored.digest) !== artifactRef.digest) {
          throw new AppError('E_EVIDENCE_INVALID', 'Effect artifact reference is not registered', { details: { itemId, artifactId: artifactRef.id } });
        }
        artifact = { id: String(stored.id), digest: String(stored.digest) };
      } else {
        artifact = this.#createArtifact(evidence);
      }
      const sequence = Number((this.#db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM operation_effect_fact WHERE item_id=?')
        .get(itemId) as { n: number }).n) + 1;
      const producer = item.domain === 'adoption' ? 'F1.adoption' : 'F1.delivery';
      const adoptedRevision = state === 'settled' && item.domain === 'adoption'
        ? Number((evidence as { adoptedRevision?: unknown })?.adoptedRevision ?? item.requested_revision ?? 1)
        : null;
      this.#db.prepare(
        `INSERT INTO operation_effect_fact(item_id,sequence,state,producer,evidence_kind,evidence_artifact_id,evidence_digest,adopted_revision,observed_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(itemId, sequence, state, producer, kind, artifact.id, artifact.digest, adoptedRevision, this.#now());
      return sequence;
    });
  }

  static evidence(kind: string, payload: Record<string, unknown>): Record<string, unknown> {
    return { schemaVersion: 'pisa.delivery-effect.v1', kind, ...payload };
  }

  static digest(value: unknown): string { return jsonDigest(value); }
}

export function deliveryEnvelopeRun(envelope: DeliveryEnvelope): { runId: string; epoch: number } {
  return { runId: envelope.recipient.runId, epoch: Number(envelope.recipient.ownerEpoch ?? envelope.recipient.leaseEpoch ?? 0) };
}
