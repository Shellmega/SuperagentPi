/**
 * E010 control/input/effect store ports (D1 v1.1).
 *
 * Caller supplies the sole host DatabaseSync; every write method owns one BEGIN IMMEDIATE
 * transaction (archive deliberately splits: intent commit -> original W2 command outside this
 * repository's transaction -> separate link transaction). All authorization is a synchronous
 * trusted host port evaluated inside that same transaction; request JSON is never a permission.
 * No network, process launch, second SQLite writer or model call happens here.
 */
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors.ts';
import type { Clock } from '../clock.ts';
import { mapSqliteErrorV9 } from './e009-sqlite-errors.ts';
import { assertSynchronousResult } from './synchronous-result.ts';
import { createE009Validator } from '../e009-validator.ts';
import type { E009Validator } from '../e009-validator.ts';

const DIGEST = /^[a-f0-9]{64}$/;
const EFFECT_DOMAINS = ['delivery', 'runner', 'job', 'adoption'] as const;
export type EffectDomain = (typeof EFFECT_DOMAINS)[number];
export type ProducerId = 'F1.delivery' | 'F1.supervisor' | 'Job' | 'F1.adoption' | 'F1.inventory' | 'F1.question';
const PRODUCER_BY_DOMAIN: Readonly<Record<EffectDomain, 'F1.delivery' | 'F1.supervisor' | 'Job' | 'F1.adoption'>> = Object.freeze({
  delivery: 'F1.delivery', runner: 'F1.supervisor', job: 'Job', adoption: 'F1.adoption',
});

export interface AuthenticatedActor { readonly kind: 'human'; readonly id: string }
export interface AuthorizeInput {
  readonly actor: AuthenticatedActor;
  readonly spaceId: string;
  readonly action: string;
  readonly target?: unknown;
}
export interface AuthorizationProof { readonly allowed: boolean; readonly scopeVersion: number }
export interface ProducerInput {
  readonly producer: ProducerId;
  readonly operationId?: string;
  readonly domain?: string;
  readonly questionId?: string;
  readonly itemId?: string;
}
export interface LegacyArchiveInput {
  readonly schemaVersion: 'w2.command.v1.5';
  readonly commandId: string;
  readonly spaceId: string;
  readonly actor: AuthenticatedActor;
  readonly kind: 'archive';
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number };
  readonly taskId: string;
  readonly expectedTaskRevision: number;
  readonly operationId: string;
  readonly intentId: string;
}
export interface TrustedPorts {
  /** Must return the authenticated human for this call; request JSON cannot supply it. */
  authenticate(): AuthenticatedActor;
  authorize(input: AuthorizeInput): AuthorizationProof;
  authorizeProducer(input: ProducerInput): AuthorizationProof;
  /** Original W2D CommandProcessor archive adapter. Optional; archive fails closed without it. */
  legacyArchive?(input: LegacyArchiveInput): unknown;
  /**
   * Host-internal composition only (D5). A long-lived executor consumes operations that a human
   * submitted through a *request-scoped* port set, so its own repository must be able to read an
   * operation it did not create. This is the only place that widens `#read`; it never widens
   * authorization (the Space/action check still runs) and it never lets a caller read another
   * actor's operation through a request port set, which must leave this unset.
   */
  trustedSystemRead?(): boolean;
}

interface MessageExpected { policyVersion: number; scopeVersion: number; taskRevision?: number; questionStatusVersion?: number }
type RouterTarget = { kind: 'router'; threadRef?: string };
type WorkerTarget = { kind: 'worker'; taskId: string; workItemId: string; assignmentId: string; leaseEpoch: number };
type ContextRef = { kind: 'task'; taskId: string; taskRevision: number } | { kind: 'work_item'; taskId: string; taskRevision: number; workItemId: string };
interface MessageRequest {
  schemaVersion: 'pisa.input.v2'; kind: 'message'; requestId: string; spaceId: string;
  text: string; attachmentRefs: readonly string[]; mode: 'append' | 'next_turn' | 'steer';
  target: RouterTarget | WorkerTarget; expected: MessageExpected; contextRef?: ContextRef;
}
interface QuestionAnswerRequest {
  schemaVersion: 'pisa.input.v2'; kind: 'question_answer'; requestId: string; spaceId: string;
  questionId: string; answerMode: 'current' | 'historical'; text: string; optionId?: string;
  expected: MessageExpected;
}
type ControlTarget = { kind: 'task'; taskId: string } | { kind: 'work_item'; taskId: string; workItemId: string; assignmentId: string; leaseEpoch: number };
interface ControlRequest {
  schemaVersion: 'pisa.control.v1'; requestId: string; spaceId: string; target: ControlTarget;
  kind: 'pause' | 'resume' | 'cancel' | 'revise' | 'archive';
  expected: { policyVersion: number; scopeVersion: number; taskRevision: number; controlVersion: number };
  revisionInput?: { objective: string; inputRefs: readonly string[] };
}
export interface EffectItemInput {
  readonly id: string;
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
export interface EffectProof {
  readonly itemId: string;
  readonly state: 'queued' | 'running' | 'observed' | 'unknown' | 'settled' | 'failed';
  readonly kind: string;
  readonly artifactRef: string;
  readonly digest: string;
  readonly adoptedRevision?: number;
}
export interface ReceiptView { readonly state: 'pending' | 'applied' | 'rejected' | 'blocked'; readonly code?: string; readonly completedAt?: string }
export interface EffectItemView {
  readonly id: string;
  readonly goal: 'delivered' | 'stopped' | 'ready' | 'adopted';
  readonly target: Record<string, unknown>;
  readonly state: string;
  readonly evidence?: Record<string, unknown>;
}
export interface EffectSetView {
  readonly disposition: 'undetermined' | 'required' | 'not_applicable';
  readonly complete: boolean;
  readonly version: number;
  readonly inventoryRef?: string;
  readonly items: readonly EffectItemView[];
}
export interface AnswerView {
  readonly questionId: string;
  readonly answerId: string;
  readonly questionRevision: number;
  readonly statusVersion: number;
  readonly currentTaskRevision: number;
  readonly appliesToCurrentRevision: boolean;
}
export interface OperationView {
  readonly [key: string]: unknown;
  readonly schemaVersion: string;
  readonly operationId: string;
  readonly requestId: string;
  readonly spaceId: string;
  readonly kind: string;
  readonly action?: string;
  readonly target: unknown;
  readonly expected: unknown;
  readonly receipt: ReceiptView;
  readonly effect: string;
  readonly effects: Record<string, EffectSetView>;
  readonly contextRef?: unknown;
  readonly answer?: AnswerView;
}
export interface WriteContext {
  readonly schemaVersion: 'pisa.write-context.v1';
  readonly spaceId: string;
  readonly actorId: string;
  readonly policyVersion: number;
  readonly scopeVersion: number;
  readonly generatedAt: string;
}
interface PreparedControl {
  readonly operationId: string;
  readonly intentId: string;
  readonly legacyCommandId?: string;
  readonly terminal: boolean;
  readonly view?: OperationView;
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(k => [k, sortValue((value as Record<string, unknown>)[k])]));
  }
  return value;
}
export const stableJson = (value: unknown): string => JSON.stringify(sortValue(value));
export const digest = (value: unknown): string => createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex');

function hostValue<T>(value: T, port: string): T {
  assertSynchronousResult(value, `trusted host port ${port} must be synchronous`);
  if (value && typeof (value as { then?: unknown }).then === 'function') {
    throw new AppError('E_INTERNAL', 'trusted host port returned a thenable', { details: { reason: 'async-host-port', port } });
  }
  return value;
}

export class E010Repository {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #ports: TrustedPorts;
  readonly #validator: E009Validator;

  constructor(db: DatabaseSync, clock: Clock, ports: TrustedPorts, options: { readonly validator?: E009Validator } = {}) {
    this.#db = db;
    this.#clock = clock;
    this.#ports = ports;
    // The validator is stateless and frozen; a scoped view may share the compiled instance. The
    // default (no options) path keeps the previous per-instance construction unchanged.
    this.#validator = options.validator ?? createE009Validator();
  }

  /**
   * Explicit scoped view: the same database/clock with a different trusted port set. Nothing is
   * mutated and no "current actor" is stored on a shared object, so a request-scoped actor can
   * never become the long-lived executor's identity (D5).
   */
  withPorts(ports: TrustedPorts): E010Repository {
    return new E010Repository(this.#db, this.#clock, ports, { validator: this.#validator });
  }

  /** Named composition helper for callers that start from a database instead of a repository. */
  static scopedRepository(db: DatabaseSync, clock: Clock, ports: TrustedPorts): E010Repository {
    return new E010Repository(db, clock, ports);
  }

  /** Composition-root introspection: does this instance's port set declare host-internal reads? */
  systemReadScope(): boolean {
    try { return this.#systemRead(); } catch { return false; }
  }

  /* ------------------------------------------------------------ public ports ---- */

  submitInput(raw: unknown): OperationView {
    try {
      this.#validator.validateOrThrow('input.v2', raw);
      const request = raw as MessageRequest | QuestionAnswerRequest;
      const actor = this.#actor();
      return this.#atomic(() => {
        const existing = this.#existing(actor, request.requestId, request.spaceId, raw);
        if (existing) {
          if (request.kind === 'question_answer') {
            const question = this.#one('SELECT * FROM w2f_question WHERE id=?', request.questionId);
            if (!question) throw new AppError('E_NOT_FOUND', 'question');
            this.#authorize(actor, request.spaceId, 'question_answer', { kind: 'question', questionId: String(question.id), taskId: String(question.task_id) });
          } else {
            this.#authorize(actor, request.spaceId, 'submitInput', request.target);
          }
          return this.#read(actor, String(existing.id));
        }
        return request.kind === 'question_answer' ? this.#answer(actor, request, raw) : this.#message(actor, request, raw);
      });
    } catch (cause) { throw this.#map(cause); }
  }

  submitControl(raw: unknown): OperationView {
    try {
      this.#validator.validateOrThrow('control-intent.v1', raw);
      const request = raw as ControlRequest;
      const actor = this.#actor();
      const prepared = this.#atomic(() => this.#prepareControl(actor, request, raw));
      if (prepared.terminal) return prepared.view!;
      if (typeof this.#ports.legacyArchive !== 'function') {
        throw new AppError('E_CAPABILITY_UNAVAILABLE', 'archive requires the original W2 command port', { details: { reason: 'legacy-archive-port' } });
      }
      // Re-authorize immediately before handing the durable pending intent to the legacy port.
      this.#atomic(() => { this.#authorize(actor, request.spaceId, 'submitControl', request.target, request.expected); });
      hostValue(this.#ports.legacyArchive({
        schemaVersion: 'w2.command.v1.5', commandId: prepared.legacyCommandId!, spaceId: request.spaceId,
        actor: { kind: 'human', id: actor.id }, kind: 'archive',
        expected: { policyVersion: request.expected.policyVersion, scopeVersion: request.expected.scopeVersion },
        taskId: request.target.taskId, expectedTaskRevision: request.expected.taskRevision,
        operationId: prepared.operationId, intentId: prepared.intentId,
      }), 'legacyArchive');
      return this.#atomic(() => this.#linkArchive(actor, request, prepared));
    } catch (cause) { throw this.#map(cause); }
  }

  readOperation(operationId: string): OperationView {
    try {
      if (typeof operationId !== 'string' || !operationId) throw new AppError('E_VALIDATION', 'operationId must be a non-empty string');
      const actor = this.#actor();
      return this.#snapshot(() => this.#read(actor, operationId));
    } catch (cause) { throw this.#map(cause); }
  }

  readWriteContext(spaceId: string): WriteContext {
    try {
      if (typeof spaceId !== 'string' || !spaceId) throw new AppError('E_VALIDATION', 'spaceId must be a non-empty string');
      const actor = this.#actor();
      return this.#snapshot(() => {
        const first = this.#authorize(actor, spaceId, 'readWriteContext', { kind: 'space', spaceId });
        const value: WriteContext = {
          schemaVersion: 'pisa.write-context.v1', spaceId, actorId: actor.id,
          policyVersion: first.policyVersion, scopeVersion: first.scopeVersion, generatedAt: this.#now(),
        };
        const again = this.#authorize(actor, spaceId, 'readWriteContext', { kind: 'space', spaceId });
        if (first.policyVersion !== again.policyVersion || first.scopeVersion !== again.scopeVersion) {
          throw new AppError('E_STALE_CONTEXT', 'authorization snapshot changed during the read', { details: { reason: 'authorization-snapshot-changed' } });
        }
        this.#validator.validateOrThrow('write-context.v1', value);
        return value;
      });
    } catch (cause) { throw this.#map(cause); }
  }

  /** Trusted F1.question publication; ordinary input cannot reach this port. */
  publishQuestionOptions(input: { questionId: unknown; options: unknown; artifactId: unknown; optionsDigest: unknown }): { questionId: string; version: number; inventoryRef: string } {
    try {
      return this.#atomic(() => {
        const questionId = this.#text(input.questionId, 'questionId');
        const artifactId = this.#text(input.artifactId, 'artifactId');
        const declared = this.#text(input.optionsDigest, 'optionsDigest');
        if (!DIGEST.test(declared)) throw new AppError('E_VALIDATION', 'optionsDigest must be a sha256 hex digest');
        if (!Array.isArray(input.options)) throw new AppError('E_VALIDATION', 'options must be an array');
        const options = input.options as readonly { id: string; label: string }[];
        const canonical = digest(options);
        if (canonical !== declared) throw new AppError('E_EVIDENCE_INVALID', 'published options digest does not match canonical options', { details: { reason: 'options-digest' } });
        this.#producer({ producer: 'F1.question', questionId }, 'F1.question');
        // E010-LABEL-01: labels are exact after JSON decoding (no trim, case folding or Unicode
        // normalization) and must be unique inside one published set. Non-string or malformed
        // members keep their existing frozen-SQL rejection instead of raising a raw TypeError.
        const labels = new Set<string>();
        for (const option of options) {
          if (option === null || typeof option !== 'object') continue;
          const label = (option as { label?: unknown }).label;
          if (typeof label !== 'string') continue;
          if (labels.has(label)) {
            throw new AppError('E_VALIDATION', 'duplicate option label in one published set', { details: { reason: 'duplicate-option-label' } });
          }
          labels.add(label);
        }
        this.#run('INSERT INTO question_option_set(question_id,artifact_id,options_digest,options_json,created_at) VALUES (?,?,?,?,?)',
          questionId, artifactId, declared, stableJson(options), this.#now());
        return { questionId, version: 1, inventoryRef: artifactId };
      });
    } catch (cause) { throw this.#map(cause); }
  }

  /** Trusted F1.inventory seal: members frozen, disposition explicit, never an empty-list proof. */
  sealEffects(input: { operationId: unknown; domain: unknown; items: unknown; inventoryRef: unknown }): { operationId: string; domain: EffectDomain; disposition: 'required' | 'not_applicable'; version: number; members: number } {
    try {
      return this.#atomic(() => {
        const operationId = this.#text(input.operationId, 'operationId');
        const domain = this.#text(input.domain, 'domain') as EffectDomain;
        if (!EFFECT_DOMAINS.includes(domain)) throw new AppError('E_VALIDATION', 'unknown effect domain', { details: { domain } });
        const inventoryRef = this.#text(input.inventoryRef, 'inventoryRef', 128);
        if (!Array.isArray(input.items) || input.items.length > 256) throw new AppError('E_VALIDATION', 'effect membership must be a bounded array');
        const operation = this.#one('SELECT * FROM api_operation WHERE id=?', operationId);
        if (!operation) throw new AppError('E_NOT_FOUND', 'operation');
        const current = this.#one('SELECT * FROM operation_effect_set WHERE operation_id=? AND domain=?', operationId, domain);
        if (!current) throw new AppError('E_NOT_FOUND', 'effect-set', { details: { domain } });
        if (Number(current.sealed) === 1) throw new AppError('E_VALIDATION', 'effect inventory is already sealed', { details: { reason: 'effect-inventory', domain } });
        this.#producer({ producer: 'F1.inventory', operationId, domain }, 'F1.inventory');
        const items = input.items as readonly EffectItemInput[];
        const seen = new Set<string>();
        for (const item of items) {
          const id = this.#text(item.id, 'item.id');
          if (seen.has(id)) throw new AppError('E_VALIDATION', 'duplicate effect item id', { details: { reason: 'duplicate-item', id } });
          seen.add(id);
          this.#run('INSERT INTO operation_effect_item(id,operation_id,domain,goal,task_id,task_revision,work_item_id,assignment_id,lease_epoch,run_namespace,run_id,run_epoch,job_id,delivery_id,requested_revision,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            id, operationId, domain, item.goal, operation.task_id, operation.task_revision,
            item.workItemId ?? operation.work_item_id ?? null, item.assignmentId ?? operation.assignment_id ?? null,
            item.leaseEpoch ?? operation.lease_epoch ?? null, item.runNamespace, item.runId, item.epoch,
            item.jobId ?? null, item.deliveryId ?? null, item.requestedRevision ?? null, this.#now());
        }
        const disposition = items.length ? 'required' : 'not_applicable';
        const changed = this.#runChanges('UPDATE operation_effect_set SET sealed=1,version=version+1,disposition=?,inventory_ref=? WHERE operation_id=? AND domain=? AND sealed=0',
          disposition, inventoryRef, operationId, domain);
        if (changed !== 1) throw new AppError('E_VALIDATION', 'effect inventory seal did not apply exactly once', { details: { reason: 'effect-inventory', domain } });
        const sealed = this.#one('SELECT * FROM operation_effect_set WHERE operation_id=? AND domain=?', operationId, domain);
        if (!sealed || Number(sealed.sealed) !== 1) throw new AppError('E_EVIDENCE_INVALID', 'effect inventory was not sealed', { details: { reason: 'effect-inventory' } });
        return { operationId, domain, disposition, version: Number(sealed.version), members: items.length };
      });
    } catch (cause) { throw this.#map(cause); }
  }

  /** Trusted producer fact append. Producer identity comes from the item domain, never the caller. */
  appendEffect(proof: EffectProof): Record<string, unknown> {
    try {
      return this.#atomic(() => {
        const itemId = this.#text(proof.itemId, 'itemId');
        const item = this.#one('SELECT * FROM operation_effect_item WHERE id=?', itemId);
        if (!item) throw new AppError('E_NOT_FOUND', 'effect-item');
        const domain = String(item.domain) as EffectDomain;
        const producer = PRODUCER_BY_DOMAIN[domain];
        this.#producer({ producer, itemId }, producer);
        const sequence = Number(this.#one('SELECT COALESCE(MAX(sequence),0) AS n FROM operation_effect_fact WHERE item_id=?', itemId)?.n ?? 0) + 1;
        const digestValue = this.#text(proof.digest, 'proof.digest');
        if (!DIGEST.test(digestValue)) throw new AppError('E_VALIDATION', 'proof.digest must be a sha256 hex digest');
        const observedAt = this.#now();
        this.#run('INSERT INTO operation_effect_fact(item_id,sequence,state,producer,evidence_kind,evidence_artifact_id,evidence_digest,adopted_revision,observed_at) VALUES (?,?,?,?,?,?,?,?,?)',
          itemId, sequence, proof.state, producer, this.#text(proof.kind, 'proof.kind'), this.#text(proof.artifactRef, 'proof.artifactRef'),
          digestValue, proof.adoptedRevision ?? null, observedAt);
        return { itemId, sequence, state: proof.state, producer, kind: proof.kind, artifactRef: proof.artifactRef, digest: digestValue, adoptedRevision: proof.adoptedRevision ?? null, observedAt };
      });
    } catch (cause) { throw this.#map(cause); }
  }

  /* -------------------------------------------------------------- input paths ---- */

  #existing(actor: AuthenticatedActor, requestId: string, spaceId: string, raw: unknown): Record<string, unknown> | null {
    const existing = this.#one('SELECT * FROM api_operation WHERE space_id=? AND actor_id=? AND request_id=?', spaceId, actor.id, requestId);
    if (!existing) return null;
    if (existing.request_digest !== digest(raw)) {
      throw new AppError('E_IDEMPOTENCY_CONFLICT', 'same requestId with a different request digest', { details: { reason: 'request-payload' } });
    }
    return existing;
  }

  #message(actor: AuthenticatedActor, request: MessageRequest, raw: unknown): OperationView {
    const spaceId = request.spaceId;
    this.#authorize(actor, spaceId, 'submitInput', request.target, request.expected);
    let threadId: string;
    let taskId: string | null = null;
    let taskRevision: number | null = null;
    let workItemId: string | null = null;
    let assignmentId: string | null = null;
    let leaseEpoch: number | null = null;
    let controlTargetId: string | null = null;
    if (request.target.kind === 'router') {
      threadId = this.#thread(spaceId, request.target.threadRef);
      this.#authorize(actor, spaceId, 'thread', { kind: 'thread', threadId }, request.expected);
      if (request.contextRef) {
        this.#authorize(actor, spaceId, 'context', request.contextRef, request.expected);
        this.#contextVisible(spaceId, request.contextRef);
      }
    } else {
      const bound = this.#workerTarget(spaceId, request.target, request.expected);
      controlTargetId = bound.targetId;
      taskId = request.target.taskId;
      taskRevision = request.expected.taskRevision ?? null;
      workItemId = request.target.workItemId;
      assignmentId = request.target.assignmentId;
      leaseEpoch = request.target.leaseEpoch;
      threadId = this.#thread(spaceId, bound.threadId ?? undefined);
    }
    for (const artifactId of request.attachmentRefs) {
      this.#authorize(actor, spaceId, 'attachment', { kind: 'artifact', artifactId }, request.expected);
      if (!this.#one('SELECT id FROM artifact WHERE id=?', artifactId)) throw new AppError('E_NOT_FOUND', 'attachment', { details: { artifactId } });
    }
    const eventId = this.#event(spaceId, threadId, actor, request.requestId, 'input.v2', `input-request:${digest([spaceId, actor.id, request.requestId])}`);
    const inputId = 'input-' + randomUUID();
    this.#run('INSERT INTO input_submission(id,space_id,actor_id,idempotency_key,request_digest,target_kind,thread_id,control_target_id,expected_task_revision,mode,event_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      inputId, spaceId, actor.id, request.requestId, digest(raw), request.target.kind, threadId, controlTargetId, taskRevision, request.mode, eventId, this.#now());
    if (request.contextRef) {
      this.#run('INSERT INTO input_context_ref(input_id,space_id,task_id,task_revision,work_item_id) VALUES (?,?,?,?,?)',
        inputId, spaceId, request.contextRef.taskId, request.contextRef.taskRevision,
        request.contextRef.kind === 'work_item' ? request.contextRef.workItemId : null);
    }
    const kind = request.target.kind === 'router' ? 'router_input' : 'worker_input';
    const operationId = this.#createOperation(actor, raw, request.requestId, spaceId, kind, {
      inputId, action: null, taskId, taskRevision, workItemId, assignmentId, leaseEpoch, threadId, originalTarget: request.target,
    });
    this.#writeReceipt(operationId, 'applied');
    return this.#read(actor, operationId);
  }

  #answer(actor: AuthenticatedActor, request: QuestionAnswerRequest, raw: unknown): OperationView {
    const spaceId = request.spaceId;
    const question = this.#one('SELECT q.*,t.space_id AS task_space,t.revision AS current_revision,t.closed_at AS task_closed FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=?', request.questionId);
    if (!question || question.task_space !== spaceId) throw new AppError('E_NOT_FOUND', 'question');
    const originalTarget = { kind: 'question', questionId: String(question.id), taskId: String(question.task_id), threadId: String(question.thread_id) };
    this.#authorize(actor, spaceId, 'question_answer', originalTarget, request.expected);
    if (question.task_closed) throw new AppError('E_STALE_CONTEXT', 'task is closed', { details: { reason: 'task-closed' } });
    if (request.expected.taskRevision !== undefined && request.expected.taskRevision !== Number(question.task_revision)) {
      throw new AppError('E_STALE_REVISION', 'question revision does not match the expected task revision', { details: { reason: 'question-task-revision' } });
    }
    if (request.expected.questionStatusVersion !== undefined && request.expected.questionStatusVersion !== Number(question.status_version)) {
      throw new AppError('E_STALE_CONTEXT', 'question status version is stale', { details: { reason: 'question-status-version' } });
    }
    if (!['open', 'answered'].includes(String(question.status))) {
      throw new AppError('E_STALE_CONTEXT', 'question is not answerable', { details: { reason: 'question-status' } });
    }
    if (request.answerMode === 'current' && Number(question.task_revision) !== Number(question.current_revision)) {
      throw new AppError('E_STALE_REVISION', 'current answer does not apply to the current task revision', { details: { reason: 'question-current-revision' } });
    }
    if (request.answerMode === 'historical' && !(Number(question.current_revision) > Number(question.task_revision))) {
      throw new AppError('E_STALE_REVISION', 'historical answer requires a newer current task revision', { details: { reason: 'question-historical-revision' } });
    }
    if (request.optionId !== undefined) {
      const published = this.#one('SELECT options_json FROM question_option_set WHERE question_id=?', request.questionId);
      if (!published || !this.#optionExists(String(published.options_json), request.optionId)) {
        throw new AppError('E_STALE_CONTEXT', 'optionId is not in the published option set', { details: { reason: 'question-option' } });
      }
    }
    const threadId = String(question.thread_id);
    const answerId = 'answer-' + randomUUID();
    const answerRequestId = 'answer-request-' + randomUUID();
    const answerDigest = digest([request.questionId, request.text, request.optionId ?? null, actor.id]);
    if (this.#one('SELECT id FROM w2f_answer WHERE question_id=? AND answer_digest=?', request.questionId, answerDigest)) {
      throw new AppError('E_VALIDATION', 'an identical answer is already recorded; old answers are never overwritten', { details: { reason: 'duplicate-answer' } });
    }
    const eventId = this.#event(spaceId, threadId, actor, request.requestId, 'input.v2', `question-answer:${digest([spaceId, actor.id, request.requestId])}`);
    this.#run('INSERT INTO question_answer_request(id,space_id,actor_id,request_id,request_digest,question_id,question_revision,expected_status_version,answer_mode,option_id,event_id,answer_id,answer_digest,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      answerRequestId, spaceId, actor.id, request.requestId, digest(raw), request.questionId, Number(question.task_revision),
      Number(question.status_version), request.answerMode, request.optionId ?? null, eventId, answerId, answerDigest, this.#now());
    this.#run('INSERT INTO w2f_answer(id,question_id,task_id,task_revision,answer_event_id,answer_digest,answered_by,created_at) VALUES (?,?,?,?,?,?,?,?)',
      answerId, request.questionId, String(question.task_id), Number(question.task_revision), eventId, answerDigest, actor.id, this.#now());
    const operationId = this.#createOperation(actor, raw, request.requestId, spaceId, 'question_answer', {
      answerRequestId, action: null, taskId: String(question.task_id), taskRevision: Number(question.task_revision),
      workItemId: null, assignmentId: null, leaseEpoch: null, threadId, originalTarget,
    });
    this.#writeReceipt(operationId, 'applied');
    return this.#read(actor, operationId);
  }

  /* ------------------------------------------------------------ control paths ---- */

  #prepareControl(actor: AuthenticatedActor, request: ControlRequest, raw: unknown): PreparedControl {
    const existing = this.#existing(actor, request.requestId, request.spaceId, raw);
    if (existing) {
      if (existing.kind === 'control') this.#authorize(actor, request.spaceId, 'submitControl', request.target);
      const view = this.#read(actor, String(existing.id));
      if ((view.receipt as { state?: string }).state === 'pending' && existing.kind === 'control' && existing.action === 'archive') {
        const intent = this.#one('SELECT * FROM control_intent WHERE id=?', existing.intent_id);
        if (!intent) throw new AppError('E_INTERNAL', 'archive intent is missing');
        const payload = JSON.parse(String(intent.payload_json)) as { legacyCommandId?: string };
        if (typeof payload.legacyCommandId !== 'string') throw new AppError('E_INTERNAL', 'archive intent payload is missing its command id');
        return { operationId: String(existing.id), intentId: String(intent.id), legacyCommandId: payload.legacyCommandId, terminal: false };
      }
      return { operationId: String(existing.id), intentId: String(existing.intent_id ?? ''), terminal: true, view };
    }
    const spaceId = request.spaceId;
    this.#authorize(actor, spaceId, 'submitControl', request.target, request.expected);
    const task = this.#one('SELECT * FROM task WHERE id=? AND space_id=?', request.target.taskId, spaceId);
    if (!task) throw new AppError('E_NOT_FOUND', 'task');
    let targetId: string;
    if (request.target.kind === 'task') {
      targetId = 'target-' + digest([spaceId, request.target.taskId]);
      if (!this.#one('SELECT id FROM control_target WHERE id=?', targetId)) {
        this.#run('INSERT INTO control_target(id,space_id,kind,task_id,work_item_id,assignment_id,lease_epoch) VALUES (?,?,?,?,?,?,?)',
          targetId, spaceId, 'task', request.target.taskId, null, null, null);
      }
    } else {
      targetId = this.#workerTarget(spaceId, { ...request.target, kind: 'worker' }, {}).targetId;
    }
    const intentId = 'intent-' + randomUUID();
    const archive = request.kind === 'archive';
    const legacyCommandId = archive ? 'archive-' + digest([spaceId, actor.id, request.requestId]) : undefined;
    let payload: Record<string, unknown> = archive ? { legacyCommandId } : {};
    let reviseIds: { eventId: string; inputId: string } | undefined;
    if (request.kind === 'revise') {
      revisionInput(request);
      const refs = this.#inputRefs(actor, request);
      reviseIds = { eventId: 'event-' + randomUUID(), inputId: 'input-' + randomUUID() };
      payload = { objective: request.revisionInput!.objective, inputSetDigest: digest(refs), inputEventId: reviseIds.eventId, inputSubmissionId: reviseIds.inputId };
    }
    this.#run('INSERT INTO control_intent(id,space_id,actor_id,idempotency_key,request_digest,target_id,kind,expected_task_revision,expected_control_version,policy_version,scope_version,payload_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      intentId, spaceId, actor.id, request.requestId, digest(raw), targetId, request.kind, request.expected.taskRevision,
      request.expected.controlVersion, request.expected.policyVersion, request.expected.scopeVersion, stableJson(payload), this.#now());
    const operationId = this.#createOperation(actor, raw, request.requestId, spaceId, 'control', {
      intentId, action: request.kind, taskId: request.target.taskId, taskRevision: request.expected.taskRevision,
      workItemId: request.target.kind === 'work_item' ? request.target.workItemId : null,
      assignmentId: request.target.kind === 'work_item' ? request.target.assignmentId : null,
      leaseEpoch: request.target.kind === 'work_item' ? request.target.leaseEpoch : null,
      threadId: null, originalTarget: request.target,
    });
    if (archive) return { operationId, intentId, legacyCommandId, terminal: false };
    return { operationId, intentId, terminal: true, view: this.#applyControl(actor, request, operationId, intentId, targetId, task, reviseIds) };
  }

  #inputRefs(actor: AuthenticatedActor, request: ControlRequest): Array<{ artifactId: string; digest: string }> {
    const refs: Array<{ artifactId: string; digest: string }> = [];
    for (const artifactId of request.revisionInput!.inputRefs) {
      this.#authorize(actor, request.spaceId, 'attachment', { kind: 'artifact', artifactId }, request.expected);
      const artifact = this.#one('SELECT digest FROM artifact WHERE id=?', artifactId);
      if (!artifact) throw new AppError('E_NOT_FOUND', 'input-ref', { details: { artifactId } });
      refs.push({ artifactId, digest: String(artifact.digest) });
    }
    return refs;
  }

  #applyControl(actor: AuthenticatedActor, request: ControlRequest, operationId: string, intentId: string, targetId: string, task: Record<string, unknown>, reviseIds?: { eventId: string; inputId: string }): OperationView {
    const mode = request.kind === 'resume' ? 'run' : request.kind === 'revise' ? String(task.control_mode) : request.kind;
    const nextRevision = Number(task.revision) + (request.kind === 'revise' ? 1 : 0);
    this.#db.exec('SAVEPOINT policy_apply');
    try {
      if (request.kind === 'revise' && reviseIds) this.#reviseInput(actor, request, reviseIds);
      this.#run('INSERT INTO control_policy_fact(target_id,version,intent_id,mode,task_revision,created_at) VALUES (?,?,?,?,?,?)',
        targetId, request.expected.controlVersion + 1, intentId, mode, nextRevision, this.#now());
      this.#db.exec('RELEASE policy_apply');
    } catch (cause) {
      this.#db.exec('ROLLBACK TO policy_apply');
      this.#db.exec('RELEASE policy_apply');
      const mapped = this.#map(cause);
      if (mapped.code === 'E_INTERNAL') throw mapped;
      return this.#rejectControl(actor, operationId, intentId, mapped.code);
    }
    const at = this.#now();
    this.#run("INSERT INTO control_receipt(intent_id,state,code,legacy_command_id,completed_at) VALUES (?,?,?,?,?)", intentId, 'applied', null, null, at);
    this.#run('INSERT INTO api_operation_receipt(operation_id,state,code,completed_at) VALUES (?,?,?,?)', operationId, 'applied', null, at);
    return this.#read(actor, operationId);
  }

  #reviseInput(actor: AuthenticatedActor, request: ControlRequest, ids: { eventId: string; inputId: string }): void {
    const spaceId = request.spaceId;
    const threadId = this.#thread(spaceId, undefined);
    const at = this.#now();
    this.#run('INSERT INTO event(id,space_id,source,source_event_id,thread_id,actor_kind,actor_id,type,sequence,occurred_at,received_at,payload_ref,sensitivity) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ids.eventId, spaceId, 'control.v1', 'api:' + digest([actor.id, request.requestId]), threadId, 'human', actor.id, 'input',
      Number(this.#one('SELECT COALESCE(MAX(sequence),0) AS n FROM event WHERE thread_id=?', threadId)?.n ?? 0) + 1, at, at,
      `revision-input:${digest([spaceId, actor.id, request.requestId])}`, 'normal');
    this.#run('INSERT INTO input_submission(id,space_id,actor_id,idempotency_key,request_digest,target_kind,thread_id,control_target_id,expected_task_revision,mode,event_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      ids.inputId, spaceId, actor.id, 'revise:' + request.requestId, digest({ kind: 'revise', requestId: request.requestId }),
      'router', threadId, null, null, 'append', ids.eventId, at);
  }

  #rejectControl(actor: AuthenticatedActor, operationId: string, intentId: string, code: string): OperationView {
    const at = this.#now();
    this.#run('INSERT INTO control_receipt(intent_id,state,code,legacy_command_id,completed_at) VALUES (?,?,?,?,?)', intentId, 'rejected', code, null, at);
    this.#run('INSERT INTO api_operation_receipt(operation_id,state,code,completed_at) VALUES (?,?,?,?)', operationId, 'rejected', code, at);
    return this.#read(actor, operationId);
  }

  #linkArchive(actor: AuthenticatedActor, request: ControlRequest, prepared: PreparedControl): OperationView {
    const existing = this.#one('SELECT * FROM control_receipt WHERE intent_id=?', prepared.intentId);
    if (existing) return this.#read(actor, prepared.operationId);
    this.#authorize(actor, request.spaceId, 'submitControl', request.target, request.expected);
    const commandId = prepared.legacyCommandId!;
    const command = this.#one('SELECT * FROM command WHERE id=?', commandId);
    const item = this.#one("SELECT * FROM command_item WHERE command_id=? AND item_key='$control' AND item_index=0", commandId);
    if (!command || !command.completed_at || !item) {
      throw new AppError('E_UNKNOWN_RESULT', 'archive command has no durable completion yet', { details: { reason: 'archive-command-incomplete', commandId } });
    }
    const state = String(item.state) as 'applied' | 'rejected' | 'blocked';
    const receipt = JSON.parse(String(item.receipt_json)) as { code?: string };
    const code = state === 'applied' ? null : state === 'blocked' ? 'E_UNKNOWN_RESULT' : (receipt.code ?? 'E_VALIDATION');
    const at = this.#now();
    this.#run('INSERT INTO control_receipt(intent_id,state,code,legacy_command_id,completed_at) VALUES (?,?,?,?,?)', prepared.intentId, state, code, commandId, at);
    this.#run('INSERT INTO api_operation_receipt(operation_id,state,code,completed_at) VALUES (?,?,?,?)', prepared.operationId, state, code, at);
    return this.#read(actor, prepared.operationId);
  }

  /* ----------------------------------------------------------- operation facts ---- */

  #createOperation(actor: AuthenticatedActor, raw: unknown, requestId: string, spaceId: string, kind: string,
    options: {
      inputId?: string | null; intentId?: string | null; answerRequestId?: string | null; action: string | null;
      taskId: string | null; taskRevision: number | null; workItemId: string | null; assignmentId: string | null;
      leaseEpoch: number | null; threadId: string | null; originalTarget: unknown;
    }): string {
    const operationId = 'op-' + randomUUID();
    this.#run('INSERT INTO api_operation(id,space_id,actor_id,request_id,request_digest,kind,input_id,intent_id,answer_request_id,action,task_id,task_revision,work_item_id,assignment_id,lease_epoch,thread_id,target_json,expected_json,request_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      operationId, spaceId, actor.id, requestId, digest(raw), kind,
      options.inputId ?? null, options.intentId ?? null, options.answerRequestId ?? null, options.action,
      options.taskId, options.taskRevision, options.workItemId, options.assignmentId, options.leaseEpoch, options.threadId,
      stableJson(options.originalTarget), stableJson((raw as { expected?: unknown }).expected), stableJson(raw), this.#now());
    this.#initializeEffects(operationId, kind, options.action);
    return operationId;
  }

  #initializeEffects(operationId: string, kind: string, action: string | null): void {
    for (const domain of EFFECT_DOMAINS) {
      this.#run("INSERT INTO operation_effect_set(operation_id,domain,disposition,sealed,version) VALUES (?,?,'undetermined',0,1)", operationId, domain);
      if (this.#autoNotApplicable(kind, action, domain)) {
        this.#run("UPDATE operation_effect_set SET sealed=1,version=2,disposition='not_applicable',inventory_ref=? WHERE operation_id=? AND domain=?",
          `action-policy:${kind}:${action ?? ''}`, operationId, domain);
      }
    }
  }

  #autoNotApplicable(kind: string, action: string | null, domain: EffectDomain): boolean {
    if (kind === 'question_answer') return true;
    if (kind === 'router_input') return domain !== 'delivery';
    if (kind === 'worker_input') return domain === 'runner' || domain === 'job';
    if (kind === 'control') {
      if (action === 'archive') return true;
      if (action === 'pause' || action === 'cancel') return domain === 'delivery' || domain === 'adoption';
    }
    return false;
  }

  #read(actor: AuthenticatedActor, operationId: string): OperationView {
    const operation = this.#one('SELECT * FROM api_operation WHERE id=?', operationId);
    // Cross-actor/cross-Space reads fail closed. Only a host-internal repository may see an
    // operation owned by another actor, and only because it consumes operations that humans
    // submitted through their own request-scoped port sets (D5). Never set for a request scope.
    if (!operation || (operation.actor_id !== actor.id && !this.#systemRead())) throw new AppError('E_NOT_FOUND', 'operation');
    const spaceId = String(operation.space_id);
    const originalRequest = JSON.parse(String(operation.request_json)) as Record<string, unknown>;
    this.#authorize(actor, spaceId, 'readOperation', JSON.parse(String(operation.target_json)));
    const contextRef = originalRequest.contextRef as ContextRef | undefined;
    if (contextRef) this.#authorize(actor, spaceId, 'readContext', contextRef);
    if (String(operation.kind) === 'question_answer') {
      const request = this.#one('SELECT * FROM question_answer_request WHERE id=?', operation.answer_request_id);
      if (!request) throw new AppError('E_INTERNAL', 'question answer request is missing');
      const question = this.#one('SELECT * FROM w2f_question WHERE id=?', request.question_id);
      if (!question) throw new AppError('E_INTERNAL', 'question is missing');
      this.#authorize(actor, spaceId, 'question_answer', { kind: 'question', questionId: String(question.id), taskId: String(question.task_id) });
    }
    const receipt = this.#one('SELECT * FROM api_operation_receipt WHERE operation_id=?', operationId);
    const effect = this.#one('SELECT effect FROM api_operation_effect WHERE operation_id=?', operationId);
    const value: Record<string, unknown> = {
      schemaVersion: 'pisa.operation.v2',
      operationId,
      requestId: String(operation.request_id),
      spaceId,
      kind: String(operation.kind),
      ...(operation.action === null ? {} : { action: String(operation.action) }),
      target: JSON.parse(String(operation.target_json)),
      expected: JSON.parse(String(operation.expected_json)),
      receipt: receipt
        ? { state: String(receipt.state), ...(receipt.code === null ? {} : { code: String(receipt.code) }), completedAt: String(receipt.completed_at) }
        : { state: 'pending' },
      effect: String(effect?.effect ?? 'not_started'),
      effects: this.#effects(operationId),
      ...(contextRef ? { contextRef } : {}),
    };
    if (String(operation.kind) === 'question_answer') {
      const request = this.#one('SELECT r.*,q.task_id,q.status_version,t.revision AS current_revision FROM question_answer_request r JOIN w2f_question q ON q.id=r.question_id JOIN task t ON t.id=q.task_id WHERE r.id=?', operation.answer_request_id);
      if (!request) throw new AppError('E_INTERNAL', 'question answer request is missing');
      value.answer = {
        questionId: String(request.question_id),
        answerId: String(request.answer_id),
        questionRevision: Number(request.question_revision),
        statusVersion: Number(request.status_version),
        currentTaskRevision: Number(request.current_revision),
        appliesToCurrentRevision: Number(request.question_revision) === Number(request.current_revision),
      };
    }
    const validation = this.#validator.validate('operation.v2', value);
    if (!validation.valid) throw new AppError('E_INTERNAL', 'operation view violates the pisa.operation.v2 contract', { details: { errors: validation.errors } });
    return value as unknown as OperationView;
  }

  #effects(operationId: string): Record<string, unknown> {
    const sets = this.#all('SELECT * FROM operation_effect_set WHERE operation_id=? ORDER BY domain', operationId);
    const effects: Record<string, unknown> = {};
    for (const set of sets) {
      const sealed = Number(set.sealed) === 1;
      const disposition = String(set.disposition);
      const items = this.#all('SELECT * FROM operation_effect_current WHERE operation_id=? AND domain=? ORDER BY id', operationId, String(set.domain))
        .map(row => this.#effectItem(row));
      effects[String(set.domain)] = {
        disposition,
        complete: sealed,
        version: Number(set.version),
        ...(sealed ? { inventoryRef: String(set.inventory_ref) } : {}),
        items: disposition === 'not_applicable' ? [] : items,
      };
    }
    for (const domain of EFFECT_DOMAINS) if (!(domain in effects)) throw new AppError('E_INTERNAL', 'operation is missing an effect domain', { details: { domain } });
    return effects;
  }

  #effectItem(row: Record<string, unknown>): Record<string, unknown> {
    const target: Record<string, unknown> = { runNamespace: String(row.run_namespace), runId: String(row.run_id), epoch: Number(row.run_epoch) };
    for (const [key, column] of [['taskId', 'task_id'], ['taskRevision', 'task_revision'], ['workItemId', 'work_item_id'],
      ['assignmentId', 'assignment_id'], ['leaseEpoch', 'lease_epoch'], ['jobId', 'job_id'], ['deliveryId', 'delivery_id'],
      ['requestedRevision', 'requested_revision']] as const) {
      if (row[column] !== null && row[column] !== undefined) target[key] = row[column];
    }
    const item: Record<string, unknown> = {
      id: String(row.id), goal: String(row.goal), target, state: row.state === null || row.state === undefined ? 'not_started' : String(row.state),
    };
    if (row.sequence !== null && row.sequence !== undefined) {
      item.evidence = {
        sequence: Number(row.sequence), producer: String(row.producer), kind: String(row.evidence_kind),
        artifactRef: String(row.evidence_artifact_id), digest: String(row.evidence_digest), observedAt: String(row.observed_at),
        ...(row.adopted_revision === null || row.adopted_revision === undefined ? {} : { adoptedRevision: Number(row.adopted_revision) }),
      };
    }
    return item;
  }

  /* ------------------------------------------------------------------ helpers ---- */

  #atomic<T>(fn: () => T): T {
    if (this.#db.isTransaction) throw new AppError('E_INTERNAL', 'repository method requires its own transaction');
    if (types.isAsyncFunction(fn)) throw new AppError('E_INTERNAL', 'transaction callback must be synchronous');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      assertSynchronousResult(value, 'transaction callback must not return a Promise or thenable');
      this.#db.exec('COMMIT');
      return value;
    } catch (cause) {
      try { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back */ }
      throw cause;
    }
  }

  #snapshot<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec('BEGIN');
    try {
      const value = fn();
      assertSynchronousResult(value, 'snapshot callback must not return a Promise or thenable');
      this.#db.exec('COMMIT');
      return value;
    } catch (cause) {
      try { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw cause;
    }
  }

  #actor(): AuthenticatedActor {
    const value = hostValue(this.#ports.authenticate(), 'authenticate');
    if (!value || value.kind !== 'human' || typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 128) {
      throw new AppError('E_UNAUTHENTICATED', 'an authenticated human actor is required', { details: { reason: 'authenticated-human-required' } });
    }
    return { kind: 'human', id: value.id };
  }

  #systemRead(): boolean {
    if (typeof this.#ports.trustedSystemRead !== 'function') return false;
    return hostValue(this.#ports.trustedSystemRead(), 'trustedSystemRead') === true;
  }

  #authorize(actor: AuthenticatedActor, spaceId: string, action: string, target: unknown, expected?: { policyVersion: number; scopeVersion: number }): { policyVersion: number; scopeVersion: number } {
    const proof = hostValue(this.#ports.authorize({ actor, spaceId, action, target }), 'authorize');
    if (!proof || proof.allowed !== true) throw new AppError('E_FORBIDDEN', 'space permission denied', { details: { action } });
    const space = this.#one('SELECT policy_version FROM space WHERE id=?', spaceId);
    if (!space) throw new AppError('E_NOT_FOUND', 'space');
    if (!Number.isSafeInteger(proof.scopeVersion) || proof.scopeVersion < 0) {
      throw new AppError('E_PORTAL_FACTS', 'authorization scope version is unavailable', { details: { reason: 'scope-unavailable' } });
    }
    const policyVersion = Number(space.policy_version);
    if (expected) {
      if (expected.policyVersion !== policyVersion) throw new AppError('E_STALE_CONTEXT', 'policy version is stale', { details: { reason: 'policy-version', expected: expected.policyVersion, actual: policyVersion } });
      if (expected.scopeVersion !== proof.scopeVersion) throw new AppError('E_STALE_CONTEXT', 'scope version is stale', { details: { reason: 'scope-version', expected: expected.scopeVersion, actual: proof.scopeVersion } });
    }
    return { policyVersion, scopeVersion: proof.scopeVersion };
  }

  #producer(input: ProducerInput, label: string): void {
    const proof = hostValue(this.#ports.authorizeProducer(input), 'authorizeProducer');
    if (!proof || proof.allowed !== true) throw new AppError('E_FORBIDDEN', 'producer capability is required', { details: { reason: 'producer', producer: label } });
  }

  #thread(spaceId: string, ref?: string): string {
    const threadId = ref ?? this.#one('SELECT thread_id FROM space_router_thread WHERE space_id=?', spaceId)?.thread_id;
    if (typeof threadId !== 'string' || !this.#one('SELECT id FROM thread WHERE id=? AND space_id=?', threadId, spaceId)) {
      throw new AppError('E_STALE_CONTEXT', 'thread is not visible in this Space', { details: { reason: 'thread' } });
    }
    return threadId;
  }

  #workerTarget(spaceId: string, target: WorkerTarget, expected: { taskRevision?: number }): { targetId: string; threadId?: string | null } {
    const task = this.#one('SELECT * FROM task WHERE id=? AND space_id=?', target.taskId, spaceId);
    if (!task) throw new AppError('E_NOT_FOUND', 'task');
    if (expected.taskRevision !== undefined && expected.taskRevision !== Number(task.revision)) {
      throw new AppError('E_STALE_REVISION', 'task revision is stale', { details: { reason: 'task-revision', expected: expected.taskRevision, actual: task.revision } });
    }
    if (task.closed_at) throw new AppError('E_STALE_CONTEXT', 'task is closed', { details: { reason: 'task-closed' } });
    const assignment = this.#one('SELECT * FROM assignment WHERE id=?', target.assignmentId);
    if (!assignment || assignment.task_id !== target.taskId) throw new AppError('E_NOT_FOUND', 'assignment');
    if (Number(assignment.lease_epoch) !== target.leaseEpoch || String(assignment.status) !== 'active') {
      throw new AppError('E_STALE_EPOCH', 'assignment lease is stale or inactive', { details: { reason: 'worker-target' } });
    }
    const workItem = this.#one('SELECT * FROM w2f_work_item_current WHERE work_item_id=? AND task_id=?', target.workItemId, target.taskId);
    if (!workItem || workItem.assignment_id !== target.assignmentId || String(workItem.to_state) === 'finished' || Number(workItem.task_revision) !== Number(task.revision)) {
      throw new AppError('E_STALE_CONTEXT', 'work item does not belong to this Task revision/assignment', { details: { reason: 'worker-target' } });
    }
    const targetId = 'target-' + digest([spaceId, target.workItemId, target.assignmentId, target.leaseEpoch]);
    if (!this.#one('SELECT id FROM control_target WHERE id=?', targetId)) {
      this.#run('INSERT INTO control_target(id,space_id,kind,task_id,work_item_id,assignment_id,lease_epoch) VALUES (?,?,?,?,?,?,?)',
        targetId, spaceId, 'work_item', target.taskId, target.workItemId, target.assignmentId, target.leaseEpoch);
    }
    const thread = this.#one('SELECT e.thread_id FROM task t JOIN trigger tr ON tr.id=t.credit_trigger_id JOIN event e ON e.id=tr.event_id WHERE t.id=?', target.taskId);
    return { targetId, threadId: thread?.thread_id === undefined ? null : String(thread.thread_id) };
  }

  #contextVisible(spaceId: string, ref: ContextRef): void {
    const task = this.#one('SELECT * FROM task WHERE id=? AND space_id=?', ref.taskId, spaceId);
    if (!task) throw new AppError('E_NOT_FOUND', 'task');
    if (Number(task.revision) !== ref.taskRevision) {
      throw new AppError('E_STALE_REVISION', 'context task revision is stale', { details: { reason: 'context-revision', expected: ref.taskRevision, actual: task.revision } });
    }
    if (ref.kind === 'work_item') {
      const workItem = this.#one('SELECT * FROM w2f_work_item_current WHERE work_item_id=? AND task_id=?', ref.workItemId, ref.taskId);
      if (!workItem || Number(workItem.task_revision) !== ref.taskRevision) {
        throw new AppError('E_STALE_CONTEXT', 'context work item does not belong to this Task revision', { details: { reason: 'context-work-item' } });
      }
    }
  }

  #event(spaceId: string, threadId: string, actor: AuthenticatedActor, requestId: string, source: string, payloadRef: string): string {
    const id = 'event-' + randomUUID();
    const sequence = Number(this.#one('SELECT COALESCE(MAX(sequence),0) AS n FROM event WHERE thread_id=?', threadId)?.n ?? 0) + 1;
    const at = this.#now();
    this.#run('INSERT INTO event(id,space_id,source,source_event_id,thread_id,actor_kind,actor_id,type,sequence,occurred_at,received_at,payload_ref,sensitivity) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, spaceId, source, 'api:' + digest([actor.id, requestId]), threadId, 'human', actor.id, 'input', sequence, at, at, payloadRef, 'normal');
    return id;
  }

  #writeReceipt(operationId: string, state: 'applied' | 'rejected' | 'blocked', code: string | null = null): void {
    const at = this.#now();
    this.#run('INSERT INTO api_operation_receipt(operation_id,state,code,completed_at) VALUES (?,?,?,?)', operationId, state, code, at);
  }

  #optionExists(optionsJson: string, optionId: string): boolean {
    try {
      const options = JSON.parse(optionsJson) as Array<{ id?: unknown }>;
      return Array.isArray(options) && options.some(option => option.id === optionId);
    } catch { return false; }
  }

  #now(): string { return new Date(this.#clock.now()).toISOString(); }
  #text(value: unknown, label: string, max = 128): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > max) {
      throw new AppError('E_VALIDATION', `${label} must be a non-empty bounded string`, { details: { reason: 'bounded-string', label } });
    }
    return value;
  }
  #map(cause: unknown): AppError {
    if (cause instanceof AppError) return cause;
    return mapSqliteErrorV9(cause);
  }
  #one(sql: string, ...args: unknown[]): Record<string, unknown> | undefined {
    return this.#db.prepare(sql).get(...args as never[]) as Record<string, unknown> | undefined;
  }
  #all(sql: string, ...args: unknown[]): Array<Record<string, unknown>> {
    return this.#db.prepare(sql).all(...args as never[]) as Array<Record<string, unknown>>;
  }
  #run(sql: string, ...args: unknown[]): void {
    this.#db.prepare(sql).run(...args as never[]);
  }
  #runChanges(sql: string, ...args: unknown[]): number {
    return Number(this.#db.prepare(sql).run(...args as never[]).changes);
  }
}

function revisionInput(request: ControlRequest): void {
  if (!request.revisionInput) throw new AppError('E_VALIDATION', 'revise requires revisionInput');
}
