/** Deterministic W2-B host ports. This module registers commands; it never executes items.
 * All SQL crosses repositoryOperation; every mutation is inside atomic(). Host ports must
 * stay outside model/HTTP tool manifests. W3 supplies real supervision, W5 authenticates hosts.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Clock } from '../clock.ts';
import type { Actor, Proposal, TrustedExecutionContext } from '../commands.ts';
import { AppError } from '../errors.ts';
import type { ErrorCode } from '../errors.ts';
import { newUlid } from '../ids.ts';
import { jsonDigest, stableJson } from '../text.ts';
import { checkSchema, ID_SCHEMA, objectSchema, parseCommand, submissionDigest, validateCommand, validateTrustedContext } from '../command-validation.ts';
import { atomic } from './migrate.ts';
import { repositoryOperation } from './repository.ts';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
export interface AdmissionPolicy {
  scopeVersion: number; policyVersion: number; grantRef: string; criteriaRef: string; criteriaRevision: number;
  requirementIds: string[]; inputRefs: string[]; budgetPolicyRef: string; fundingOrigin: string; ttlMs: number;
}
export interface ReceivedEvent {
  spaceId: string; threadId: string; source: string; sourceEventId: string; actor: Actor;
  type: 'request' | 'input'; occurredAt: string; text: string; inputRefs: string[]; sensitivity: 'normal' | 'sensitive';
}
export interface IntakeResult { eventId: string; unitId: string; intentId: string; contextId: string; triggerId: string; sequence: number; disposition: string; dispositionVersion: number }
export interface AttemptState { batchId: string; attemptId: string; closed: boolean; ownerRunId: string | null; ownerEpoch: number; actor: Actor }
export function attemptBindingProblem(state: AttemptState, trusted: TrustedExecutionContext): ErrorCode | null {
  const binding = trusted.routerBinding;
  if (state.closed || !binding || binding.batchId !== state.batchId || binding.attemptId !== state.attemptId) return 'E_STALE_ATTEMPT';
  if (!trusted.callerRunId || trusted.callerRunId !== state.ownerRunId || binding.ownerEpoch !== state.ownerEpoch) return 'E_STALE_EPOCH';
  if (stableJson(state.actor) !== stableJson(trusted.authenticatedActor)) return 'E_FORBIDDEN';
  return null;
}
const version = { type: 'integer' as const, minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const refs = { type: 'array' as const, items: ID_SCHEMA, minItems: 0, maxItems: 64, uniqueItems: true };
const actorSchema = objectSchema({ kind: { enum: ['human', 'router', 'system'] }, id: ID_SCHEMA });
const policySchema = objectSchema({ scopeVersion: version, policyVersion: version, grantRef: ID_SCHEMA, criteriaRef: ID_SCHEMA,
  criteriaRevision: version, requirementIds: refs, inputRefs: refs, budgetPolicyRef: ID_SCHEMA, fundingOrigin: ID_SCHEMA,
  ttlMs: { type: 'integer', minimum: 1, maximum: 86_400_000 } });
const eventSchema = objectSchema({ spaceId: ID_SCHEMA, threadId: ID_SCHEMA, source: ID_SCHEMA, sourceEventId: ID_SCHEMA,
  actor: actorSchema, type: { enum: ['request', 'input'] }, occurredAt: { type: 'string', minLength: 1, maxLength: 64 },
  text: { type: 'string', maxLength: 8000 }, inputRefs: refs, sensitivity: { enum: ['normal', 'sensitive'] } });
function error(code: ErrorCode, reason: string): never { throw new AppError(code, '请求不能在当前状态下完成', { details: { reason } }); }
const id = (value: string, path = '/id') => checkSchema(ID_SCHEMA, value, path);
const safeNext = (value: number) => { if (!Number.isSafeInteger(value + 1)) error('E_VALIDATION', 'counter_limit'); return value + 1; };

export class W2BRepository {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  constructor(db: DatabaseSync, clock: Clock) { this.#db = db; this.#clock = clock; }
  #now(): string { return new Date(this.#clock.now()).toISOString(); }
  #id(): string { return newUlid(this.#clock); }
  #get(sql: string, ...args: SQLInputValue[]): Row | undefined { return repositoryOperation(() => this.#db.prepare(sql).get(...args)); }
  #all(sql: string, ...args: SQLInputValue[]): Row[] { return repositoryOperation(() => this.#db.prepare(sql).all(...args)); }
  #run(sql: string, ...args: SQLInputValue[]): number {
    return repositoryOperation(() => {
      if (!this.#db.isTransaction) error('E_INTERNAL', 'write_requires_transaction');
      return Number(this.#db.prepare(sql).run(...args).changes);
    });
  }
  #tx<T>(fn: () => T extends PromiseLike<unknown> ? never : T): T {
    return repositoryOperation<T>(() => {
      if (this.#db.isTransaction) error('E_INTERNAL', 'host_port_requires_own_transaction');
      return atomic(this.#db, fn) as T extends PromiseLike<unknown> ? never : T;
    });
  }
  #fact<T>(key: string): T | undefined {
    const row = this.#get('SELECT receipt_json FROM idempotency WHERE key=?', key);
    return row ? JSON.parse(String(row.receipt_json)) as T : undefined;
  }
  #put(key: string, request: unknown, receipt: unknown): void {
    this.#run('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)', key, jsonDigest(request), stableJson(receipt), this.#now());
  }
  #same(row: Row, digest: string): void { if (row.request_digest !== digest) error('E_IDEMPOTENCY_CONFLICT', 'same_key_different_payload'); }
  #space(spaceId: string): Row {
    const row = this.#get('SELECT * FROM space WHERE id=?', spaceId);
    if (!row) error('E_NOT_FOUND', 'space_missing'); return row;
  }
  #policy(spaceId: string): AdmissionPolicy {
    const row = this.#space(spaceId);
    const policy = this.#fact<AdmissionPolicy>(`w2b:policy:${spaceId}:${row.policy_version}`);
    if (!policy) error('E_NOT_FOUND', 'host_policy_missing'); return policy;
  }

  createSpace(spaceId: string, name: string, policy: AdmissionPolicy): void {
    id(spaceId); checkSchema({ type: 'string', minLength: 1, maxLength: 128 }, name); checkSchema(policySchema, policy);
    this.#tx(() => {
      const key = `w2b:create-space:${spaceId}`, request = { spaceId, name, policy };
      const old = this.#get('SELECT * FROM idempotency WHERE key=?', key);
      if (old) { this.#same(old, jsonDigest(request)); return; }
      if (this.#get('SELECT id FROM space WHERE id=?', spaceId)) error('E_IDEMPOTENCY_CONFLICT', 'space_identity');
      this.#run('INSERT INTO space(id,name,policy_version,quota_json,created_at) VALUES (?,?,?,?,?)', spaceId, name, policy.policyVersion, '{}', this.#now());
      this.#put(`w2b:policy:${spaceId}:${policy.policyVersion}`, policy, policy);
      this.#put(key, request, { spaceId });
    });
  }

  /** Host-authoritative policy version; no caller-selected grant in command payload. */
  replacePolicy(spaceId: string, expectedPolicyVersion: number, policy: AdmissionPolicy): void {
    id(spaceId); checkSchema(version, expectedPolicyVersion); checkSchema(policySchema, policy);
    this.#tx(() => {
      const current = this.#policy(spaceId);
      if (current.policyVersion !== expectedPolicyVersion || policy.policyVersion !== safeNext(expectedPolicyVersion) || policy.scopeVersion < current.scopeVersion) error('E_STALE_REVISION', 'policy_version');
      this.#put(`w2b:policy:${spaceId}:${policy.policyVersion}`, policy, policy);
      this.#run('UPDATE space SET policy_version=? WHERE id=? AND policy_version=?', policy.policyVersion, spaceId, expectedPolicyVersion);
    });
  }

  receive(event: ReceivedEvent): IntakeResult {
    checkSchema(eventSchema, event);
    if (!Number.isFinite(Date.parse(event.occurredAt))) error('E_VALIDATION', 'event_time');
    const digest = jsonDigest(event);
    return this.#tx(() => {
      this.#space(event.spaceId);
      const old = this.#get('SELECT id FROM event WHERE space_id=? AND source=? AND source_event_id=?', event.spaceId, event.source, event.sourceEventId);
      if (old) return this.#replayEvent(String(old.id), digest);
      const thread = this.#get('SELECT space_id FROM thread WHERE id=?', event.threadId);
      if (thread && thread.space_id !== event.spaceId) error('E_FORBIDDEN', 'thread_space');
      if (!thread) this.#run('INSERT INTO thread(id,space_id,topic,created_at) VALUES (?,?,?,?)', event.threadId, event.spaceId, 'research', this.#now());
      const eventId = this.#id(), now = this.#now();
      let sequence = 0;
      for (let retry = 0; ; retry++) {
        sequence = safeNext(Number(this.#get('SELECT COALESCE(MAX(sequence),0) AS n FROM event WHERE thread_id=?', event.threadId)!.n));
        try {
          this.#run('INSERT INTO event(id,space_id,source,source_event_id,thread_id,actor_kind,actor_id,type,sequence,occurred_at,received_at,payload_ref,sensitivity) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
            eventId, event.spaceId, event.source, event.sourceEventId, event.threadId, event.actor.kind, event.actor.id, event.type, sequence, event.occurredAt, now, `w2b:event:${eventId}`, event.sensitivity);
          break;
        } catch (cause) {
          // Classify by native UNIQUE + exact identity queries, never by SQLite message text.
          if (!(cause instanceof AppError) || cause.details?.sqliteCode !== 2067) throw cause;
          const sameSource = this.#get('SELECT id FROM event WHERE space_id=? AND source=? AND source_event_id=?', event.spaceId, event.source, event.sourceEventId);
          if (sameSource) return this.#replayEvent(String(sameSource.id), digest);
          if (retry >= 3 || !this.#get('SELECT id FROM event WHERE thread_id=? AND sequence=?', event.threadId, sequence)) throw cause;
        }
      }
      // Latest RECEIVED activity is reconstructed from persisted event/trigger/unit relations.
      const actorRef = stableJson(event.actor);
      const recent = this.#get(`SELECT u.id,MAX(e.received_at) AS last_received FROM request_unit u
        JOIN trigger t ON t.request_unit_id=u.id JOIN event e ON e.id=t.event_id
        WHERE u.space_id=? AND u.thread_id=? AND u.actor_ref=? AND u.closed_at IS NULL
        GROUP BY u.id ORDER BY last_received DESC,u.id DESC LIMIT 1`, event.spaceId, event.threadId, actorRef);
      const age = recent ? this.#clock.now() - Date.parse(String(recent.last_received)) : Infinity;
      const unitId = recent && age >= 0 && age < 300_000 ? String(recent.id) : this.#id();
      if (!recent || unitId !== recent.id) {
        if (recent) this.#run('UPDATE request_unit SET closed_at=? WHERE id=?', now, String(recent.id));
        this.#run('INSERT INTO request_unit(id,space_id,thread_id,actor_ref,opened_at) VALUES (?,?,?,?,?)', unitId, event.spaceId, event.threadId, actorRef, now);
      }
      const intentId = this.#id(), triggerId = this.#id();
      this.#run('INSERT INTO admission_request(id,request_unit_id,task_kind,origin_event_id,payload_digest,created_at) VALUES (?,?,?,?,?,?)', intentId, unitId, 'research', eventId, digest, now);
      const contextId = this.#issueContext(intentId, this.#policy(event.spaceId));
      this.#run('INSERT INTO trigger(id,event_id,thread_id,request_unit_id,admission_request_id,admitted_at) VALUES (?,?,?,?,?,?)', triggerId, eventId, event.threadId, unitId, intentId, now);
      const result = { eventId, unitId, intentId, contextId, triggerId, sequence, disposition: 'pending', dispositionVersion: 0 };
      this.#put(`w2b:event:${eventId}`, event, { digest, event, result });
      return result;
    });
  }
  #replayEvent(eventId: string, digest: string): IntakeResult {
    const fact = this.#fact<{ digest: string; result: IntakeResult }>(`w2b:event:${eventId}`);
    if (!fact) error('E_INTERNAL', 'event_audit_missing');
    if (fact.digest !== digest) error('E_IDEMPOTENCY_CONFLICT', 'event_payload');
    const trigger = this.#get('SELECT disposition,disposition_version FROM trigger WHERE event_id=?', eventId)!;
    return { ...fact.result, disposition: String(trigger.disposition), dispositionVersion: Number(trigger.disposition_version) };
  }
  #issueContext(intentId: string, policy: AdmissionPolicy): string {
    const contextId = this.#id();
    const next = safeNext(Number(this.#get('SELECT COALESCE(MAX(version),0) AS n FROM admission_context WHERE admission_request_id=?', intentId)!.n));
    const setRef = `w2b:context:${contextId}`;
    this.#put(setRef, policy, policy);
    this.#run(`INSERT INTO admission_context(id,admission_request_id,version,schema_version,grant_ref,scope_version,criteria_ref,criteria_revision,requirement_set_ref,initial_input_set_digest,budget_policy_ref,funding_origin,policy_version,expires_at)
      VALUES (?,?,?,'w2.context.v1',?,?,?,?,?,?,?,?,?,?)`, contextId, intentId, next, policy.grantRef, policy.scopeVersion,
      policy.criteriaRef, policy.criteriaRevision, setRef, jsonDigest(policy.inputRefs), policy.budgetPolicyRef, policy.fundingOrigin, policy.policyVersion,
      new Date(this.#clock.now() + policy.ttlMs).toISOString());
    return contextId;
  }
  issueContext(intentId: string): string {
    id(intentId);
    return this.#tx(() => {
      const ar = this.#get('SELECT e.space_id FROM admission_request ar JOIN event e ON e.id=ar.origin_event_id WHERE ar.id=?', intentId);
      if (!ar) error('E_NOT_FOUND', 'intent_missing');
      if (this.#get('SELECT id FROM admission_context WHERE admission_request_id=? AND superseded_at IS NULL', intentId)) error('E_STALE_REVISION', 'context_already_issued');
      return this.#issueContext(intentId, this.#policy(String(ar.space_id)));
    });
  }
  replaceContext(contextId: string): string {
    id(contextId);
    return this.#tx(() => {
      const context = this.#context(contextId);
      if (context.superseded_at || this.#get('SELECT task_id FROM context_consumption WHERE context_id=?', contextId)) error('E_STALE_REVISION', 'context_frozen');
      const ar = this.#get('SELECT e.space_id FROM admission_request ar JOIN event e ON e.id=ar.origin_event_id WHERE ar.id=?', String(context.admission_request_id))!;
      this.#run('UPDATE admission_context SET superseded_at=? WHERE id=? AND superseded_at IS NULL', this.#now(), contextId);
      return this.#issueContext(String(context.admission_request_id), this.#policy(String(ar.space_id)));
    });
  }
  #context(contextId: string): Row {
    const row = this.#get('SELECT * FROM admission_context WHERE id=?', contextId);
    if (!row) error('E_NOT_FOUND', 'context_missing'); return row;
  }
  #checkContext(contextId: string, proposal: Proposal): { row: Row; policy: AdmissionPolicy; spaceId: string } {
    const row = this.#context(contextId);
    const policy = this.#fact<AdmissionPolicy>(String(row.requirement_set_ref));
    if (!policy) error('E_INTERNAL', 'context_sets_missing');
    const ar = this.#get('SELECT e.space_id FROM admission_request ar JOIN event e ON e.id=ar.origin_event_id WHERE ar.id=?', String(row.admission_request_id))!;
    const spaceId = String(ar.space_id), current = this.#policy(spaceId);
    if (row.superseded_at || Date.parse(String(row.expires_at)) <= this.#clock.now() || stableJson(policy) !== stableJson(current)) error('E_STALE_REVISION', 'context_stale');
    if (proposal.admissionContextId !== contextId || proposal.requirementIds.some(x => !policy.requirementIds.includes(x)) || proposal.inputRefs.some(x => !policy.inputRefs.includes(x))) error('E_CRITERIA_UNAUTHORIZED', 'context_subset');
    if (this.#get('SELECT task_id FROM context_consumption WHERE context_id=?', contextId)) error('E_STALE_REVISION', 'context_consumed');
    return { row, policy, spaceId };
  }
  /** Admission primitive, for a pre-existing open Task. It is NOT a command/item executor. */
  consumeContext(contextId: string, taskId: string, proposal: Proposal): void {
    id(contextId); id(taskId); this.#validateProposal(proposal);
    this.#tx(() => this.#consumeContext(contextId, taskId, proposal));
  }
  /** Composition primitives: W2-D already owns the item transaction/savepoint. */
  checkContext_inTx(contextId: string, proposal: Proposal) {
    if (!this.#db.isTransaction) error('E_INTERNAL', 'transaction_required');
    this.#validateProposal(proposal);
    return this.#checkContext(contextId, proposal);
  }
  consumeContext_inTx(contextId: string, taskId: string, proposal: Proposal): void {
    if (!this.#db.isTransaction) error('E_INTERNAL', 'transaction_required');
    this.#validateProposal(proposal);
    this.#consumeContext(contextId, taskId, proposal);
  }
  #validateProposal(proposal: Proposal): void {
    checkSchema(objectSchema({ admissionContextId: ID_SCHEMA, objective: { type: 'string', maxLength: 8000 }, requirementIds: refs, inputRefs: refs }), proposal);
  }
  #consumeContext(contextId: string, taskId: string, proposal: Proposal): void {
    const { row, policy, spaceId } = this.#checkContext(contextId, proposal);
    const task = this.#get('SELECT * FROM task WHERE id=?', taskId);
    if (!task || task.space_id !== spaceId || task.closed_at || task.acceptance_criteria_ref !== row.criteria_ref || task.criteria_revision !== row.criteria_revision || task.initial_input_set_digest !== row.initial_input_set_digest) error('E_STALE_REVISION', 'task_context_mismatch');
    const trigger = this.#get('SELECT admission_request_id FROM trigger WHERE id=?', String(task.credit_trigger_id));
    if (trigger?.admission_request_id !== row.admission_request_id) error('E_CRITERIA_UNAUTHORIZED', 'task_intent_mismatch');
    this.#run('INSERT INTO context_consumption(context_id,task_id,consumed_at) VALUES (?,?,?)', contextId, taskId, this.#now());
    // Full required set remains task-bound even if the model selects no requirements.
    this.#put(`w2b:task-requirements:${taskId}`, { contextId, taskId }, { requirementIds: policy.requirementIds, inputRefs: policy.inputRefs, selected: proposal });
  }

  openBatch(batchId: string, spaceId: string, triggerIds: string[]): void {
    id(batchId); id(spaceId); checkSchema({ type: 'array', items: ID_SCHEMA, minItems: 1, maxItems: 64, uniqueItems: true }, triggerIds);
    this.#tx(() => {
      const key = `w2b:batch:${batchId}`, request = { batchId, spaceId, triggerIds };
      const old = this.#get('SELECT * FROM idempotency WHERE key=?', key);
      if (old) { this.#same(old, jsonDigest(request)); return; }
      const policy = this.#policy(spaceId);
      const snapshots = triggerIds.map(triggerId => {
        const row = this.#get('SELECT t.*,e.space_id FROM trigger t JOIN event e ON e.id=t.event_id WHERE t.id=?', triggerId);
        if (!row || row.space_id !== spaceId) error('E_NOT_FOUND', 'batch_trigger_space');
        if (row.disposition !== 'pending') error('E_DECISION_CONFLICT', 'batch_trigger_not_pending');
        return { triggerId, dispositionVersion: Number(row.disposition_version) };
      });
      this.#run('INSERT INTO router_batch(id,space_id,policy_version,created_at) VALUES (?,?,?,?)', batchId, spaceId, policy.policyVersion, this.#now());
      triggerIds.forEach((triggerId, ordinal) => this.#run('INSERT INTO batch_trigger(batch_id,trigger_id,ordinal,included_at) VALUES (?,?,?,?)', batchId, triggerId, ordinal, this.#now()));
      this.#put(key, request, { snapshots });
    });
  }
  openAttempt(attemptId: string, batchId: string, actor: Actor): AttemptState {
    id(attemptId); id(batchId); checkSchema(actorSchema, actor);
    return this.#tx(() => {
      const old = this.#get('SELECT * FROM batch_attempt WHERE id=?', attemptId);
      if (old) {
        const snapshot = JSON.parse(String(old.snapshot_json));
        if (old.batch_id !== batchId || stableJson(snapshot.actor) !== stableJson(actor)) error('E_IDEMPOTENCY_CONFLICT', 'attempt_identity');
        return this.#attemptState(attemptId);
      }
      const batch = this.#get('SELECT * FROM router_batch WHERE id=?', batchId);
      if (!batch || batch.closed_at) error('E_STALE_ATTEMPT', 'batch_closed_or_missing');
      const policy = this.#policy(String(batch.space_id));
      if (batch.policy_version !== policy.policyVersion) error('E_STALE_REVISION', 'batch_policy');
      const triggers = this.#all(`SELECT t.id,t.disposition,t.disposition_version,c.id AS context_id,c.version AS context_version
        FROM batch_trigger bt JOIN trigger t ON t.id=bt.trigger_id
        JOIN admission_context c ON c.admission_request_id=t.admission_request_id AND c.superseded_at IS NULL
        WHERE bt.batch_id=? ORDER BY bt.ordinal`, batchId);
      const snapshot = { actor, spaceId: String(batch.space_id), expected: { scopeVersion: policy.scopeVersion, policyVersion: policy.policyVersion }, triggers };
      const seq = safeNext(Number(this.#get('SELECT COALESCE(MAX(attempt_seq),0) AS n FROM batch_attempt WHERE batch_id=?', batchId)!.n));
      this.#run('INSERT INTO batch_attempt(id,batch_id,attempt_seq,snapshot_json,snapshot_digest,opened_at) VALUES (?,?,?,?,?,?)', attemptId, batchId, seq, stableJson(snapshot), jsonDigest(snapshot), this.#now());
      return this.#attemptState(attemptId);
    });
  }
  #attemptState(attemptId: string): AttemptState {
    const row = this.#get('SELECT a.*,b.closed_at AS batch_closed FROM batch_attempt a JOIN router_batch b ON b.id=a.batch_id WHERE a.id=?', attemptId);
    if (!row) error('E_STALE_ATTEMPT', 'attempt_missing');
    const snapshot = JSON.parse(String(row.snapshot_json));
    return { attemptId, batchId: String(row.batch_id), closed: row.closed_at !== null || row.batch_closed !== null,
      ownerRunId: row.owner_run_id === null ? null : String(row.owner_run_id), ownerEpoch: Number(row.owner_epoch), actor: snapshot.actor };
  }
  /** W2 fixtures inject this fact; W3 must verify actual termination/revocation before calling. */
  recordSupervision(factId: string, attemptId: string, ownerRunId: string, ownerEpoch: number, status: 'terminated' | 'revoked'): void {
    [factId, attemptId, ownerRunId].forEach(x => id(x)); checkSchema(version, ownerEpoch); checkSchema({ enum: ['terminated', 'revoked'] }, status);
    this.#tx(() => {
      const request = { attemptId, ownerRunId, ownerEpoch, status }, key = `w2b:supervision:${factId}`;
      const old = this.#get('SELECT * FROM idempotency WHERE key=?', key);
      if (old) { this.#same(old, jsonDigest(request)); return; }
      const state = this.#attemptState(attemptId);
      if (state.ownerRunId !== ownerRunId || state.ownerEpoch !== ownerEpoch) error('E_STALE_EPOCH', 'supervision_owner');
      this.#put(key, request, request);
    });
  }
  bindAttempt(attemptId: string, runId: string, expectedOwnerEpoch: number, supervisionRef?: string): AttemptState {
    id(attemptId); id(runId); checkSchema(version, expectedOwnerEpoch); if (supervisionRef !== undefined) id(supervisionRef);
    return this.#tx(() => {
      const state = this.#attemptState(attemptId);
      if (state.closed) error('E_STALE_ATTEMPT', 'attempt_closed');
      if (state.ownerEpoch !== expectedOwnerEpoch) error('E_STALE_EPOCH', 'owner_cas');
      if (state.ownerRunId === runId) return state;
      if (state.ownerRunId) {
        const fact = supervisionRef ? this.#fact<{ attemptId: string; ownerRunId: string; ownerEpoch: number; status: string }>(`w2b:supervision:${supervisionRef}`) : undefined;
        if (!fact || fact.attemptId !== attemptId || fact.ownerRunId !== state.ownerRunId || fact.ownerEpoch !== state.ownerEpoch || !['terminated', 'revoked'].includes(fact.status)) error('E_FORBIDDEN', 'supervision_required');
      }
      const changed = this.#run('UPDATE batch_attempt SET owner_run_id=?,owner_epoch=? WHERE id=? AND owner_epoch=? AND closed_at IS NULL', runId, safeNext(state.ownerEpoch), attemptId, expectedOwnerEpoch);
      if (changed !== 1) error('E_STALE_EPOCH', 'owner_cas');
      return this.#attemptState(attemptId);
    });
  }
  #bound(trusted: TrustedExecutionContext, target?: { spaceId: string; batchId: string; attemptId: string }): Row {
    if (!trusted.routerBinding) error('E_STALE_ATTEMPT', 'binding_missing');
    const state = this.#attemptState(trusted.routerBinding.attemptId);
    const problem = attemptBindingProblem(state, trusted);
    if (problem) error(problem, 'binding_mismatch');
    const row = this.#get('SELECT * FROM batch_attempt WHERE id=?', state.attemptId)!;
    const snapshot = JSON.parse(String(row.snapshot_json));
    if (target && (target.spaceId !== snapshot.spaceId || target.batchId !== state.batchId || target.attemptId !== state.attemptId)) error('E_STALE_ATTEMPT', 'command_binding_mismatch');
    return row;
  }
  #count(row: Row, field: 'submissions' | 'model_requests'): void {
    const cap = field === 'submissions' ? 4 : 8;
    if (Number(row[field]) >= cap) error('E_ADMISSION_LIMIT', `${field}_limit`);
    const sql = field === 'submissions' ? 'UPDATE batch_attempt SET submissions=submissions+1 WHERE id=? AND submissions<4' : 'UPDATE batch_attempt SET model_requests=model_requests+1 WHERE id=? AND model_requests<8';
    if (this.#run(sql, String(row.id)) !== 1) error('E_ADMISSION_LIMIT', `${field}_limit`);
  }
  #hostError(trusted: TrustedExecutionContext, digest: string, code: ErrorCode): void {
    // Unbound packages have no fabricated attempt charge. Audit only; caller owns rate limiting.
    const auditId = trusted.deliveryId ? jsonDigest({ actor: trusted.authenticatedActor, deliveryId: trusted.deliveryId, digest, code }) : this.#id();
    const key = `w2b:host-error:${auditId}`;
    if (!this.#fact(key)) this.#put(key, { digest, code }, { code, digest, actor: trusted.authenticatedActor });
  }
  #invalidSubmission(digest: string, trusted: TrustedExecutionContext, original: AppError, input?: unknown): never {
    const outcome = this.#tx(() => {
      let attempt: Row;
      try {
        attempt = this.#bound(trusted);
        // A conflicting explicit envelope cannot be charged to the trusted channel's attempt.
        if (input && typeof input === 'object' && !Array.isArray(input)) {
          const fields = Object.getOwnPropertyDescriptors(input);
          const value = (key: string) => fields[key]?.value;
          if (['close', 'archive', 'reopen_trigger'].includes(value('kind'))) error('E_STALE_ATTEMPT', 'not_router_submission');
          const snapshot = JSON.parse(String(attempt.snapshot_json));
          for (const [key, expected] of [['batchId', attempt.batch_id], ['attemptId', attempt.id], ['spaceId', snapshot.spaceId]]) {
            const supplied = value(key);
            if (typeof supplied === 'string' && Array.from(supplied).length >= 1 && Array.from(supplied).length <= 128 && supplied !== expected) error('E_STALE_ATTEMPT', 'invalid_envelope_binding');
          }
        }
      }
      catch (cause) {
        if (!(cause instanceof AppError) || !['E_STALE_ATTEMPT', 'E_STALE_EPOCH', 'E_FORBIDDEN'].includes(cause.code)) throw cause;
        this.#hostError(trusted, digest, cause.code); return original;
      }
      if (!trusted.deliveryId) {
        this.#hostError(trusted, digest, 'E_VALIDATION');
        return new AppError('E_VALIDATION', '缺少可信投递标识', { details: { reason: 'delivery_required', path: '/trustedContext/deliveryId' } });
      }
      const key = `submission-invalid:${attempt.id}:${trusted.deliveryId}`;
      const old = this.#get('SELECT * FROM idempotency WHERE key=?', key);
      if (old) {
        this.#same(old, digest);
        const saved = JSON.parse(String(old.receipt_json));
        return new AppError(saved.code, saved.message, { details: saved.details });
      }
      this.#count(attempt, 'submissions');
      this.#run('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)', key, digest, stableJson(original.toJSON()), this.#now());
      return original;
    });
    // Throw AFTER the short accounting transaction commits.
    throw outcome;
  }
  submitRawCommand(raw: string | Uint8Array, trusted: TrustedExecutionContext): Registration {
    validateTrustedContext(trusted);
    let parsed: unknown;
    try { parsed = parseCommand(raw); }
    catch (cause) { if (!(cause instanceof AppError)) throw cause; return this.#invalidSubmission(submissionDigest(raw, true), trusted, cause); }
    return this.#submit(parsed, trusted, submissionDigest(raw, true));
  }
  submitCommand(command: unknown, trusted: TrustedExecutionContext): Registration {
    validateTrustedContext(trusted); return this.#submit(command, trusted, submissionDigest(command));
  }
  #submit(input: unknown, trusted: TrustedExecutionContext, rawDigest: string): Registration {
    let validated;
    try { validated = validateCommand(input, trusted); }
    catch (cause) { if (!(cause instanceof AppError)) throw cause; return this.#invalidSubmission(rawDigest, trusted, cause, input); }
    const { command, payloadJson, requestDigest, items } = validated;
    const result = this.#tx(() => {
      let attempt: Row | undefined;
      if (command.kind === 'submit_attempt') {
        try { attempt = this.#bound(trusted, command); }
        catch (cause) {
          if (!(cause instanceof AppError) || !['E_STALE_ATTEMPT', 'E_STALE_EPOCH', 'E_FORBIDDEN'].includes(cause.code)) throw cause;
          this.#hostError(trusted, rawDigest, cause.code);
          return { bindingError: cause };
        }
      }
      const old = this.#get('SELECT * FROM command WHERE id=?', command.commandId);
      if (old) {
        this.#same(old, requestDigest);
        return { commandId: command.commandId, requestDigest, state: 'registered' as const, replayed: true, executionAuthorized: false as const, items };
      }
      if (attempt && trusted.deliveryId) {
        const invalidDelivery = this.#get('SELECT * FROM idempotency WHERE key=?', `submission-invalid:${attempt.id}:${trusted.deliveryId}`);
        if (invalidDelivery) this.#same(invalidDelivery, rawDigest);
      }
      this.#space(command.spaceId); // Existence for command FK only; permission/target semantics are W2-D.
      if (attempt) this.#count(attempt, 'submissions');
      this.#run('INSERT INTO command(id,kind,space_id,actor_ref,origin_run_id,batch_id,attempt_id,expected_json,request_digest,payload_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        command.commandId, command.kind, command.spaceId, stableJson(command.actor), trusted.callerRunId ?? null,
        command.kind === 'submit_attempt' ? command.batchId : null, command.kind === 'submit_attempt' ? command.attemptId : null,
        stableJson(command.expected), requestDigest, payloadJson, this.#now());
      return { commandId: command.commandId, requestDigest, state: 'registered' as const, replayed: false, executionAuthorized: false as const, items };
    });
    if ('bindingError' in result) throw result.bindingError;
    return result;
  }
  recordModelRequest(requestId: string, trusted: TrustedExecutionContext): void {
    id(requestId); validateTrustedContext(trusted);
    this.#tx(() => {
      const attempt = this.#bound(trusted), key = `model-request:${attempt.id}:${requestId}`;
      // The stable request identity is independent of owner handover.
      const request = { attemptId: attempt.id, requestId };
      const old = this.#get('SELECT * FROM idempotency WHERE key=?', key);
      if (old) { this.#same(old, jsonDigest(request)); return; }
      this.#count(attempt, 'model_requests'); this.#put(key, request, request);
    });
  }

  /** Read-only inspection is a HOST capability, not current-user authorization or projection. */
  inspect(): Record<string, Row[]> {
    const tables = ['schema_migration', 'space', 'space_capacity', 'thread', 'event', 'request_unit', 'admission_request',
      'admission_context', 'trigger', 'router_batch', 'batch_trigger', 'batch_attempt', 'context_consumption', 'task',
      'command', 'command_item', 'decision', 'decision_trigger', 'outbox', 'idempotency', 'budget_account', 'reservation',
      'assignment', 'storage_gauge', 'job', 'artifact', 'artifact_version', 'head', 'acceptance', 'tool_audit'];
    return Object.fromEntries(tables.map(table => [table, this.#all(`SELECT * FROM ${table} ORDER BY rowid`)]));
  }


}
export interface Registration {
  commandId: string; requestDigest: string; state: 'registered'; replayed: boolean; executionAuthorized: false;
  items: { itemKey: string; itemIndex: number }[];
}
