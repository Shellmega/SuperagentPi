/**
 * F1c control effect producer.
 *
 * D1 搂3 in code: for one control operation the trusted host enumerates the complete affected
 * membership per domain from existing rows, seals each domain exactly once, and appends one
 * lifecycle fact per member from evidence the host actually observed.
 *
 *  - runner: every core run of the Task (or exactly the operation's assignment/lease) that is not
 *    stopped; a stop proof is `exit_observed` from RunHost, never a kill/IPC ACK/lease expiry.
 *  - job: every non-terminal job of the Task (or of the operation's run/lease).
 *  - delivery / adoption: only where D1 marks them required (revise, resume, worker input).
 *
 * Empty membership is expressed as `not_applicable` with an inventory ref; it is never a silent
 * empty array. The producer writes only through the E010 repository ports, so producer capability,
 * sealing guards and artifact binding stay in force.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import type { E010Repository, EffectDomain, EffectItemInput, EffectItemView, OperationView } from '../contracts/sql/e010-repository.ts';

export interface InventoryMember {
  readonly goal: 'delivered' | 'stopped' | 'ready' | 'adopted';
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly epoch: number;
  readonly workItemId?: string;
  readonly assignmentId?: string;
  readonly leaseEpoch?: number;
  readonly jobId?: string;
  readonly deliveryId?: string;
  readonly requestedRevision?: number;
}

export interface ControlInventory {
  readonly operationId: string;
  readonly action: string;
  readonly taskId: string | null;
  readonly taskRevision: number | null;
  readonly assignmentId: string | null;
  readonly leaseEpoch: number | null;
  readonly workItemId: string | null;
  readonly threadId: string | null;
  readonly domains: Readonly<Record<EffectDomain, readonly InventoryMember[]>>;
}

export interface SealedDomain {
  readonly domain: EffectDomain;
  readonly disposition: 'required' | 'not_applicable';
  readonly members: number;
  readonly items: readonly EffectItemView[];
}

export interface ControlEffectProducerOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly repo: E010Repository;
  /** Test-only: fail the first seal of exactly this domain (models a crash between facts). */
  readonly sealFaultOnce?: EffectDomain;
}

export class ControlEffectProducer {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #repo: E010Repository;
  #sealFaultOnce?: EffectDomain;
  #sealFaultUsed = false;

  constructor(options: ControlEffectProducerOptions) {
    this.#db = options.db;
    this.#clock = options.clock;
    this.#repo = options.repo;
    this.#sealFaultOnce = options.sealFaultOnce;
  }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }

  /** Test-only: arm the one-shot seal fault after the setup calls that must not fail. */
  armSealFault(domain: EffectDomain): void {
    this.#sealFaultOnce = domain;
    this.#sealFaultUsed = false;
  }

  operation(operationId: string): OperationView { return this.#repo.readOperation(operationId); }

  /* --------------------------------------------------------------- inventory ---- */

  /** Enumerate from rows, never from caller-supplied members. */
  enumerate(operationId: string): ControlInventory {
    const operation = this.#db.prepare('SELECT * FROM api_operation WHERE id=?').get(operationId) as Record<string, unknown> | undefined;
    if (!operation) throw new AppError('E_NOT_FOUND', 'operation', { details: { operationId } });
    if (String(operation.kind) !== 'control') {
      throw new AppError('E_VALIDATION', 'Effect inventory is a control-operation port', { details: { operationId, kind: String(operation.kind) } });
    }
    const action = String(operation.action ?? '');
    const taskId = operation.task_id === null ? null : String(operation.task_id);
    const taskRevision = operation.task_revision === null ? null : Number(operation.task_revision);
    const assignmentId = operation.assignment_id === null ? null : String(operation.assignment_id);
    const leaseEpoch = operation.lease_epoch === null ? null : Number(operation.lease_epoch);
    const workItemId = operation.work_item_id === null ? null : String(operation.work_item_id);
    const domains: Record<EffectDomain, InventoryMember[]> = { delivery: [], runner: [], job: [], adoption: [] };
    if (taskId === null || taskRevision === null) {
      return { operationId, action, taskId, taskRevision, assignmentId, leaseEpoch, workItemId, threadId: null, domains };
    }
    const threadId = this.#threadOfTask(taskId);

    // runner: unfinished core runs of the Task (or exactly the operation's assignment/lease).
    if (action === 'pause' || action === 'cancel' || action === 'revise') {
      const rows = this.#db.prepare(
        `SELECT * FROM w2f_run WHERE task_id=? AND state<>'stopped' ORDER BY id`,
      ).all(taskId) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const binding = String(row.binding_kind);
        if (assignmentId !== null && (String(row.assignment_id ?? '') !== assignmentId || Number(row.lease_epoch) !== leaseEpoch)) continue;
        domains.runner.push({
          goal: 'stopped', runNamespace: 'core', runId: String(row.id),
          epoch: Number(binding === 'router' ? row.owner_epoch : row.lease_epoch ?? 0),
          ...(binding === 'assignment' ? { assignmentId: String(row.assignment_id), leaseEpoch: Number(row.lease_epoch) } : {}),
        });
      }
    }

    // job: non-terminal jobs of the Task (or the operation's run/lease).
    if (action === 'pause' || action === 'cancel' || action === 'revise' || action === 'resume') {
      const rows = this.#db.prepare(
        `SELECT j.*,r.binding_kind,r.assignment_id AS run_assignment,r.lease_epoch AS run_lease,r.owner_epoch AS run_owner
           FROM job j JOIN w2f_run r ON r.id=j.run_id
          WHERE j.task_id=? AND j.state NOT IN ('STOPPED','SUCCEEDED','FAILED') ORDER BY j.created_at, j.id`,
      ).all(taskId) as Array<Record<string, unknown>>;
      for (const row of rows) {
        if (assignmentId !== null) {
          const assigned = this.#db.prepare('SELECT run_id,lease_epoch FROM assignment WHERE id=?').get(assignmentId) as { run_id?: string; lease_epoch?: number } | undefined;
          if (!assigned || String(row.run_id) !== String(assigned.run_id) || Number(row.lease_epoch) !== Number(assigned.lease_epoch)) continue;
        }
        const routerBound = String(row.binding_kind) === 'router';
        domains.job.push({
          goal: 'stopped', runNamespace: 'core', runId: String(row.run_id),
          epoch: Number(routerBound ? row.run_owner : row.run_lease),
          ...(routerBound ? {} : { assignmentId: String(row.run_assignment), leaseEpoch: Number(row.run_lease) }),
          jobId: String(row.id),
        });
      }
    }

    // adoption: the assignment whose revision is being adopted (revise) or a fresh assignment.
    if (action === 'revise' || action === 'resume') {
      const assignment = assignmentId === null
        ? this.#db.prepare("SELECT * FROM assignment WHERE task_id=? ORDER BY created_at DESC LIMIT 1").get(taskId) as Record<string, unknown> | undefined
        : this.#db.prepare('SELECT * FROM assignment WHERE id=?').get(assignmentId) as Record<string, unknown> | undefined;
      if (assignment) {
        domains.adoption.push({
          goal: 'adopted', runNamespace: 'core', runId: String(assignment.run_id),
          epoch: Number(assignment.lease_epoch), assignmentId: String(assignment.id),
          leaseEpoch: Number(assignment.lease_epoch),
          ...(workItemId === null ? {} : { workItemId }),
          requestedRevision: taskRevision + (action === 'revise' ? 1 : 0),
        });
      }
    }

    // delivery: the revision-input delivery of a revise operation.
    if (action === 'revise') {
      const intent = this.#db.prepare("SELECT payload_json FROM control_intent WHERE id=?").get(String(operation.intent_id)) as { payload_json?: string } | undefined;
      if (!intent) throw new AppError('E_INTERNAL', 'revise intent is missing', { details: { operationId } });
      const payload = JSON.parse(String(intent.payload_json)) as { inputEventId?: string };
      if (typeof payload.inputEventId !== 'string') throw new AppError('E_INTERNAL', 'revise payload has no input event', { details: { operationId } });
      const deliveries = this.#db.prepare(
        `SELECT * FROM w2f_delivery WHERE event_id=? AND subject_kind='task' AND task_id=? ORDER BY id`,
      ).all(payload.inputEventId, taskId) as Array<Record<string, unknown>>;
      for (const row of deliveries) {
        domains.delivery.push({
          goal: 'delivered', runNamespace: 'core', runId: String(row.run_id ?? ''), epoch: Number(row.task_revision ?? 0),
          deliveryId: String(row.id),
        });
      }
    }
    return { operationId, action, taskId, taskRevision, assignmentId, leaseEpoch, workItemId, threadId, domains };
  }

  /**
   * Seal one domain exactly once. For a `not_applicable` domain the frozen guard still verifies no
   * applicable member exists, so an empty enumeration is a proof of absence, not an omission.
   */
  seal(operationId: string, domain: EffectDomain, members?: readonly InventoryMember[], inventoryRef?: string): SealedDomain {
    if (this.#sealFaultOnce === domain && !this.#sealFaultUsed) {
      this.#sealFaultUsed = true;
      throw new AppError('E_IO_TRANSIENT', 'injected seal failure', { details: { reason: 'seal-fault', domain } });
    }
    const inventory = this.enumerate(operationId);
    const chosen = members ?? inventory.domains[domain];
    const items: EffectItemInput[] = chosen.map(member => ({
      id: 'eff-' + sha256Hex(stableJson([operationId, domain, member.runNamespace, member.runId, member.epoch, member.jobId ?? null, member.deliveryId ?? null])).slice(0, 32),
      goal: member.goal,
      runNamespace: member.runNamespace,
      runId: member.runId,
      epoch: member.epoch,
      ...(member.workItemId === undefined ? {} : { workItemId: member.workItemId }),
      ...(member.assignmentId === undefined ? {} : { assignmentId: member.assignmentId }),
      ...(member.leaseEpoch === undefined ? {} : { leaseEpoch: member.leaseEpoch }),
      ...(member.jobId === undefined ? {} : { jobId: member.jobId }),
      ...(member.deliveryId === undefined ? {} : { deliveryId: member.deliveryId }),
      ...(member.requestedRevision === undefined ? {} : { requestedRevision: member.requestedRevision }),
    }));
    const ref = inventoryRef ?? `f1c:inventory:${operationId}:${domain}:${sha256Hex(stableJson(items)).slice(0, 24)}`;
    const sealed = this.#repo.sealEffects({ operationId, domain, items, inventoryRef: ref });
    return { domain, disposition: sealed.disposition, members: sealed.members, items: this.#items(operationId, domain) };
  }

  /** Seal the domains this action requires; already auto-sealed domains stay untouched. */
  sealForAction(operationId: string): readonly SealedDomain[] {
    const inventory = this.enumerate(operationId);
    const subject = this.#repo.readOperation(operationId);
    const effects = subject.effects as Record<string, { complete: boolean }>;
    const order: EffectDomain[] = ['runner', 'job', 'delivery', 'adoption'];
    const sealed: SealedDomain[] = [];
    for (const domain of order) {
      if (effects[domain]?.complete === true) continue;
      if (inventory.action === 'resume' && domain === 'delivery') {
        // Resume has no new inbound of its own; an empty recovery-delivery set is a real
        // not_applicable (D1 allows it), and the guard only blocks runner.
        sealed.push(this.seal(operationId, domain, []));
        continue;
      }
      sealed.push(this.seal(operationId, domain, inventory.domains[domain]));
    }
    return sealed;
  }

  /* ------------------------------------------------------------------- facts ---- */

  items(operationId: string, domain: EffectDomain): readonly EffectItemView[] {
    return this.#items(operationId, domain);
  }

  #items(operationId: string, domain: EffectDomain): EffectItemView[] {
    const view = this.#repo.readOperation(operationId);
    const set = (view.effects as Record<string, { items: readonly EffectItemView[] }>)[domain];
    return set ? [...set.items] : [];
  }

  #currentFact(itemId: string): string | null {
    const row = this.#db.prepare('SELECT state FROM operation_effect_fact WHERE item_id=? ORDER BY sequence DESC LIMIT 1').get(itemId) as { state?: string } | undefined;
    return row?.state === undefined ? null : String(row.state);
  }

  /** Runner stop proofs: one fact per member, settled only with a real exit observation. */
  recordRunnerStopped(operationId: string, proofs: Readonly<Record<string, RunnerStopProof>>): readonly Record<string, unknown>[] {
    const items = this.#items(operationId, 'runner');
    const written: Record<string, unknown>[] = [];
    for (const item of items) {
      // Recovery after a crash between seal and fact: members that already have a terminal fact are
      // never appended twice; only the unfinished ones continue.
      if (['settled', 'failed'].includes(String(this.#currentFact(item.id)))) continue;
      const runId = String(item.target.runId);
      const proof = proofs[runId];
      if (!proof) {
        written.push(this.append(item, 'unknown', 'lost', { reason: 'no-stop-proof', runId }, 'lost'));
        continue;
      }
      if (proof.state === 'stopped') {
        written.push(this.append(item, 'settled', 'exit_observed', {
          runId, proof: proof.proof, exitCode: proof.exitCode, signal: proof.signal, osObservation: proof.osObservation,
          version: proof.version,
        }, 'exit_observed'));
      } else {
        written.push(this.append(item, 'unknown', 'lost', {
          runId, reason: proof.reason, osObservation: proof.osObservation,
        }, 'lost'));
      }
    }
    return written;
  }

  recordRunnerReady(operationId: string, proofs: Readonly<Record<string, RunnerReadyProof>>): readonly Record<string, unknown>[] {
    const items = this.#items(operationId, 'runner');
    const written: Record<string, unknown>[] = [];
    for (const item of items) {
      if (['settled', 'failed'].includes(String(this.#currentFact(item.id)))) continue;
      const runId = String(item.target.runId);
      const proof = proofs[runId];
      if (!proof) {
        written.push(this.append(item, 'unknown', 'lost', { reason: 'ready-not-observed', runId }, 'lost'));
        continue;
      }
      written.push(this.append(item, 'settled', 'ready_observed', {
        runId, pid: proof.pid, creationTime: proof.creationTime, bootId: proof.bootId, sessionId: proof.sessionId,
        nonce: proof.nonce, startedAt: proof.startedAt,
      }, 'ready_observed'));
    }
    return written;
  }

  recordJobsStopped(operationId: string, proofs: Readonly<Record<string, JobStopProof>>): readonly Record<string, unknown>[] {
    const items = this.#items(operationId, 'job');
    const written: Record<string, unknown>[] = [];
    for (const item of items) {
      const current = this.#currentFact(item.id);
      if (['settled', 'failed'].includes(String(current))) continue;
      const jobId = String(item.target.jobId);
      const proof = proofs[jobId];
      // A live Job is not a terminal effect: leaving it without a fact keeps the operation
      // unresolved, and the later terminal fact can still be written.
      if (!proof) continue;
      if (proof.state === 'UNKNOWN') {
        if (current === 'unknown') continue;
        written.push(this.append(item, 'unknown', 'lost', { reason: 'job-result-unknown', jobId }, 'lost'));
        continue;
      }
      // A settled fact after an unknown one must use the reconciled evidence kind.
      const kind = current === 'unknown' ? 'reconciled_settled' : 'job_terminal';
      written.push(this.append(item, 'settled', kind, {
        jobId, state: proof.state, cause: proof.cause, resultRef: proof.resultRef, executions: proof.executions,
      }, kind));
    }
    return written;
  }

  recordDeliverySettled(operationId: string, deliveryId: string, evidence: Record<string, unknown>): Record<string, unknown> {
    const item = this.#items(operationId, 'delivery').find(candidate => String(candidate.target.deliveryId) === deliveryId);
    if (!item) throw new AppError('E_NOT_FOUND', 'delivery effect item', { details: { operationId, deliveryId } });
    return this.append(item, 'settled', 'delivery_settled', evidence, 'delivery_settled');
  }

  recordAdopted(operationId: string, input: { runId: string; adoptedRevision: number; evidence: Record<string, unknown> }): Record<string, unknown> {
    const items = this.#items(operationId, 'adoption');
    const item = items.find(candidate => String(candidate.target.runId) === input.runId) ?? items[0];
    if (!item) throw new AppError('E_NOT_FOUND', 'adoption effect item', { details: { operationId } });
    return this.append(item, 'settled', 'adoption_recorded', input.evidence, 'adoption_recorded', input.adoptedRevision);
  }

  recordUnknown(operationId: string, domain: EffectDomain, reason: string, detail: Record<string, unknown> = {}): readonly Record<string, unknown>[] {
    const written: Record<string, unknown>[] = [];
    for (const item of this.#items(operationId, domain)) {
      written.push(this.append(item, 'unknown', 'lost', { reason, ...detail }, 'lost'));
    }
    return written;
  }

  /** The artifact is registered and the fact inserted in one host transaction. */
  append(item: EffectItemView, state: 'queued' | 'running' | 'observed' | 'unknown' | 'settled' | 'failed',
    kind: string, evidence: Record<string, unknown>, evidenceKind: string, adoptedRevision?: number): Record<string, unknown> {
    const artifact = this.#artifact({ schemaVersion: 'pisa.control-effect.v1', itemId: item.id, state, kind, evidence });
    return this.#repo.appendEffect({
      itemId: item.id, state, kind: evidenceKind, artifactRef: artifact.id, digest: artifact.digest,
      ...(adoptedRevision === undefined ? {} : { adoptedRevision }),
    });
  }

  #artifact(evidence: Record<string, unknown>): { id: string; digest: string } {
    const bytes = Buffer.from(stableJson(evidence), 'utf8');
    const digest = sha256Hex(bytes);
    const existing = this.#db.prepare('SELECT id FROM artifact WHERE digest=?').get(digest) as { id?: string } | undefined;
    if (existing) return { id: String(existing.id), digest };
    const id = 'f1c-eff-' + digest.slice(0, 32);
    this.#db.prepare('INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)')
      .run(id, digest, 'application/json', bytes.length, this.#now());
    this.#db.prepare('INSERT INTO artifact_version(id,artifact_id,version,manifest_json,producer_run_id,parents_json,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(`${id}-v1`, id, 1, '{}', 'f1c-control', '[]', this.#now());
    return { id, digest };
  }

  #threadOfTask(taskId: string): string | null {
    const row = this.#db.prepare(
      'SELECT e.thread_id FROM task t JOIN trigger tr ON tr.id=t.credit_trigger_id JOIN event e ON e.id=tr.event_id WHERE t.id=?',
    ).get(taskId) as { thread_id?: string } | undefined;
    return row?.thread_id === undefined ? null : String(row.thread_id);
  }
}

export interface RunnerStopProof {
  readonly state: 'stopped' | 'unknown';
  readonly proof: 'exit_observed' | 'already_stopped' | 'reconciled_dead' | 'supervision_lost';
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly osObservation: string;
  readonly version: number;
  readonly reason?: string;
}

export interface RunnerReadyProof {
  readonly pid: number;
  readonly creationTime: string;
  readonly bootId: string;
  readonly sessionId: string;
  readonly nonce: string;
  readonly startedAt: string;
}

export interface JobStopProof {
  readonly state: string;
  readonly cause: string;
  readonly resultRef: string | null;
  readonly executions: number;
}

export function newEffectItemId(parts: readonly unknown[]): string {
  return 'eff-' + sha256Hex(stableJson([...parts, randomUUID()])).slice(0, 24);
}

export function inventoryDigest(value: unknown): string { return jsonDigest(value); }
