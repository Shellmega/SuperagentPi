/** W2-D: stable registration plus synchronous per-item execution and durable receipts. */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Clock } from '../clock.ts';
import type { Command, RouterItem, Receipt, BusinessRejectCode, TrustedExecutionContext } from '../commands.ts';
import type { CommandFacts, ReadCommandFacts } from '../command-facts.ts';
import { AppError } from '../errors.ts';
import type { ErrorCode } from '../errors.ts';
import { checkSchema, ID_SCHEMA, objectSchema, parseCommand, validateCommand, validateTrustedContext } from '../command-validation.ts';
import { newUlid } from '../ids.ts';
import { jsonDigest, stableJson } from '../text.ts';
import { atomic } from './migrate.ts';
import { repositoryOperation } from './repository.ts';
import { sqliteErrorToAppError } from './sqlite-errors.ts';
import { attemptBindingProblem, W2BRepository } from './w2-b-repository.ts';
import { W2CRepository } from './w2-c-repository.ts';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
type Submit = Extract<Command, { kind: 'submit_attempt' }>;
const rejects: BusinessRejectCode[] = ['E_VALIDATION', 'E_ADMISSION_LIMIT', 'E_BUDGET_EXHAUSTED', 'E_STALE_ATTEMPT', 'E_STALE_REVISION', 'E_STALE_EPOCH', 'E_DECISION_CONFLICT', 'E_CLOSE_NOT_JUSTIFIED', 'E_NOT_TERMINAL', 'E_NOT_FOUND', 'E_FORBIDDEN', 'E_CRITERIA_UNAUTHORIZED'];
function fail(code: ErrorCode, reason: string): never { throw new AppError(code, '命令不能在当前状态下完成', { details: { reason } }); }
const sorted = (ids: string[]) => ids.slice().sort();
/** Semantic identity comes exclusively from the immutable payload, never the mutable Task. */
export function itemSemantic(command: Submit, item: RouterItem): string {
  const { itemKey: _key, explanation: _text, expectedDispositionVersions: _versions, triggerIds, ...business } = item;
  return jsonDigest({ spaceId: command.spaceId, actor: command.actor, expected: command.expected, triggerIds: sorted(triggerIds), ...business });
}
export function itemTarget(item: RouterItem): string {
  return jsonDigest({ triggerIds: sorted(item.triggerIds), outcome: item.outcome, ...(item.outcome === 'stop' ? { taskId: item.targetTaskId } : {}) });
}
function assertReceipt(receipt: unknown, key: string, state?: unknown): asserts receipt is Receipt {
  const base = { itemKey: { const: key } };
  const candidate = receipt as Receipt;
  const schemas = {
    applied: objectSchema({ ...base, state: { const: 'applied' }, decisionId: ID_SCHEMA, taskIds: { type: 'array', items: ID_SCHEMA, maxItems: 4, uniqueItems: true } }, ['decisionId', 'taskIds']),
    rejected: objectSchema({ ...base, state: { const: 'rejected' }, code: { enum: rejects }, reason: { type: 'string', minLength: 1, maxLength: 256 }, retryOn: { type: 'string', minLength: 1, maxLength: 4096 } }, ['reason', 'retryOn']),
    blocked: objectSchema({ ...base, state: { const: 'blocked' }, code: { const: 'E_UNKNOWN_RESULT' }, reason: { const: 'unknown_effect' }, reconciliationRequired: {}, evidenceRefs: { type: 'array', items: ID_SCHEMA, maxItems: 64 } }, ['evidenceRefs']),
  };
  if (!candidate || !Object.hasOwn(schemas, candidate.state) || (state !== undefined && state !== candidate.state)) fail('E_INTERNAL', 'receipt_state');
  if (candidate.state === 'blocked' && candidate.reconciliationRequired !== true) fail('E_INTERNAL', 'receipt_reconciliation');
  try { checkSchema(schemas[candidate.state], candidate); } catch (cause) { throw new AppError('E_INTERNAL', '回执格式损坏', { cause }); }
}
export interface CommandResult { commandId: string; requestDigest: string; completed: boolean; receipts: Receipt[] }

export class W2DRepository {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #readFacts: ReadCommandFacts;
  readonly #b: W2BRepository;
  readonly #c: W2CRepository;
  constructor(db: DatabaseSync, clock: Clock, readFacts: ReadCommandFacts) {
    this.#db = db; this.#clock = clock; this.#readFacts = readFacts;
    this.#b = new W2BRepository(db, clock); this.#c = new W2CRepository(db, clock);
  }
  #now() { return new Date(this.#clock.now()).toISOString(); }
  #id() { return newUlid(this.#clock); }
  #get(sql: string, ...args: SQLInputValue[]): Row | undefined { return repositoryOperation(() => this.#db.prepare(sql).get(...args)); }
  #all(sql: string, ...args: SQLInputValue[]): Row[] { return repositoryOperation(() => this.#db.prepare(sql).all(...args)); }
  #run(sql: string, ...args: SQLInputValue[]) {
    if (!this.#db.isTransaction) fail('E_INTERNAL', 'transaction_required');
    return repositoryOperation(() => Number(this.#db.prepare(sql).run(...args).changes));
  }
  #exec(sql: string) { repositoryOperation(() => this.#db.exec(sql)); }
  #tx<T>(fn: () => T extends PromiseLike<unknown> ? never : T): T {
    return repositoryOperation(() => {
      if (this.#db.isTransaction) fail('E_INTERNAL', 'host_port_requires_own_transaction');
      return atomic(this.#db, fn) as T extends PromiseLike<unknown> ? never : T;
    });
  }
  #access(command: Command, trusted: TrustedExecutionContext, itemKey?: string): CommandFacts {
    // Fresh synchronous lookup both before registration and at the start of EVERY item.
    const facts = repositoryOperation(() => this.#readFacts({ command, trusted, itemKey }));
    const a = facts?.access;
    if (!a || !a.allowed || a.spaceId !== command.spaceId || stableJson(a.actor) !== stableJson(trusted.authenticatedActor)) fail('E_FORBIDDEN', 'space_permission');
    if (!this.#get('SELECT id FROM space WHERE id=?', command.spaceId)) fail('E_NOT_FOUND', 'space_missing');
    const items = command.kind === 'submit_attempt' ? command.items.filter(i => itemKey === undefined || i.itemKey === itemKey) : [];
    const triggers = command.kind === 'reopen_trigger' ? [command.triggerId] : items.flatMap(i => i.triggerIds);
    for (const id of triggers) {
      if (!a.triggerIds.includes(id)) fail('E_FORBIDDEN', 'trigger_permission');
      const row = this.#get('SELECT e.space_id FROM trigger t JOIN event e ON e.id=t.event_id WHERE t.id=?', id);
      if (!row || row.space_id !== command.spaceId) fail('E_NOT_FOUND', 'trigger_space');
    }
    const tasks = command.kind === 'close' || command.kind === 'archive' ? [command.taskId] : items.flatMap(i => i.outcome === 'stop' ? [i.targetTaskId] : i.outcome === 'unavailable' && i.reason === 'needs_clarification' && i.clarification.relatedTaskId ? [i.clarification.relatedTaskId] : []);
    for (const id of tasks) {
      if (!a.taskIds.includes(id)) fail('E_FORBIDDEN', 'task_permission');
      const row = this.#get('SELECT space_id FROM task WHERE id=?', id);
      if (!row || row.space_id !== command.spaceId) fail('E_NOT_FOUND', 'task_space');
    }
    return facts;
  }
  submitRawCommand(raw: string | Uint8Array, trusted: TrustedExecutionContext): CommandResult {
    validateTrustedContext(trusted);
    let input: unknown;
    try { input = parseCommand(raw); }
    catch { this.#b.submitRawCommand(raw, trusted); fail('E_INTERNAL', 'invalid_registration_returned'); }
    return this.submitCommand(input, trusted);
  }
  submitCommand(input: unknown, trusted: TrustedExecutionContext): CommandResult {
    validateTrustedContext(trusted);
    let validated;
    try { validated = validateCommand(input, trusted); }
    catch { this.#b.submitCommand(input, trusted); fail('E_INTERNAL', 'invalid_registration_returned'); }
    const { command, items, requestDigest } = validated;
    this.#access(command, trusted); // All targets preflight BEFORE a new command header.
    const old = this.#get('SELECT * FROM command WHERE id=?', command.commandId);
    if (old) {
      if (old.request_digest !== requestDigest || old.payload_json !== validated.payloadJson) fail('E_IDEMPOTENCY_CONFLICT', 'same_key_different_payload');
    } else this.#b.submitCommand(command, trusted); // Header and submission commit independently.
    const receipts = items.map(({ itemKey, itemIndex }) => this.#executeItem(command, trusted, itemKey, itemIndex));
    const completed = this.#tx(() => {
      this.#access(command, trusted);
      const rows = this.#all('SELECT * FROM command_item WHERE command_id=? ORDER BY item_index', command.commandId);
      if (rows.length > items.length) fail('E_INTERNAL', 'unexpected_receipt_count');
      for (const row of rows) {
        if (!items.some(i => i.itemKey === row.item_key && i.itemIndex === row.item_index)) fail('E_INTERNAL', 'receipt_identity');
        assertReceipt(JSON.parse(String(row.receipt_json)), String(row.item_key), row.state);
      }
      if (rows.length !== items.length) return false;
      if (this.#get('SELECT completed_at FROM command WHERE id=?', command.commandId)?.completed_at) return true;
      // Receipt visibility does not confer write ownership. A stale caller may read all
      // terminal receipts, but only the current owner may repair a missing marker.
      if (command.kind === 'submit_attempt' && this.#callerProblem(command, trusted)) return false;
      this.#run('UPDATE command SET completed_at=? WHERE id=? AND completed_at IS NULL', this.#now(), command.commandId);
      return true;
    });
    return { commandId: command.commandId, requestDigest, completed, receipts };
  }
  #receipt(commandId: string, itemKey: string, itemIndex: number): Receipt | undefined {
    const row = this.#get('SELECT * FROM command_item WHERE command_id=? AND item_key=?', commandId, itemKey);
    if (!row) return undefined;
    if (row.item_index !== itemIndex) fail('E_INTERNAL', 'receipt_index');
    const receipt: unknown = JSON.parse(String(row.receipt_json)); assertReceipt(receipt, itemKey, row.state); return receipt;
  }
  #writeReceipt(commandId: string, itemKey: string, itemIndex: number, receipt: Receipt) {
    assertReceipt(receipt, itemKey);
    this.#run('INSERT INTO command_item(command_id,item_key,item_index,state,receipt_json,created_at) VALUES (?,?,?,?,?,?)', commandId, itemKey, itemIndex, receipt.state, stableJson(receipt), this.#now());
  }
  #executeItem(command: Command, trusted: TrustedExecutionContext, itemKey: string, itemIndex: number): Receipt {
    return this.#tx(() => {
      const facts = this.#access(command, trusted, itemKey);
      const old = this.#receipt(command.commandId, itemKey, itemIndex); if (old) return old;
      if (this.#get('SELECT completed_at FROM command WHERE id=?', command.commandId)?.completed_at) fail('E_INTERNAL', 'completed_command_missing_receipt');
      this.#exec('SAVEPOINT item_business');
      // callerRunId/ownerEpoch/binding are not part of the stable business digest.
      // Failure here aborts this call, outside the catch that persists item results.
      if (command.kind === 'submit_attempt') {
        const problem = this.#callerProblem(command, trusted);
        if (problem) fail(problem, 'current_caller_binding');
      }
      let receipt: Receipt;
      try { receipt = this.#business(command, trusted, facts, itemKey, itemIndex); }
      catch (raw) {
        const error = sqliteErrorToAppError(raw);
        if (error.code !== 'E_UNKNOWN_RESULT' && !rejects.includes(error.code as BusinessRejectCode)) throw error;
        this.#exec('ROLLBACK TO item_business'); this.#exec('RELEASE item_business');
        receipt = error.code === 'E_UNKNOWN_RESULT' ? { itemKey, state: 'blocked', code: 'E_UNKNOWN_RESULT', reason: 'unknown_effect', reconciliationRequired: true }
          : { itemKey, state: 'rejected', code: error.code as BusinessRejectCode,
            ...(typeof error.details?.reason === 'string' ? { reason: error.details.reason } : {}),
            ...(typeof error.details?.retryOn === 'string' ? { retryOn: error.details.retryOn } : {}) };
        this.#writeReceipt(command.commandId, itemKey, itemIndex, receipt); // Failure escapes this catch.
        return receipt;
      }
      // Intentionally OUTSIDE business catch: even a business-coded receipt write error rolls back.
      this.#writeReceipt(command.commandId, itemKey, itemIndex, receipt);
      this.#exec('RELEASE item_business'); return receipt;
    });
  }
  #versions(command: Command) {
    const space = this.#get('SELECT policy_version FROM space WHERE id=?', command.spaceId)!;
    const fact = this.#get('SELECT receipt_json FROM idempotency WHERE key=?', `w2b:policy:${command.spaceId}:${space.policy_version}`);
    if (!fact) fail('E_INTERNAL', 'policy_missing');
    const policy = JSON.parse(String(fact.receipt_json));
    if (command.expected.policyVersion !== space.policy_version || command.expected.scopeVersion !== policy.scopeVersion) fail('E_STALE_REVISION', 'scope_policy_version');
  }
  #callerProblem(command: Submit, trusted: TrustedExecutionContext): ErrorCode | null {
    const row = this.#get('SELECT * FROM batch_attempt WHERE id=?', command.attemptId);
    if (!row) return 'E_STALE_ATTEMPT';
    const snapshot = JSON.parse(String(row.snapshot_json));
    // Actual attempt closure is a stable business fact checked separately in #attempt.
    // Here even a wrong/missing trusted binding must remain a caller-local failure.
    return attemptBindingProblem({ attemptId: command.attemptId, batchId: command.batchId, closed: false,
      ownerRunId: row.owner_run_id === null ? null : String(row.owner_run_id), ownerEpoch: Number(row.owner_epoch), actor: snapshot.actor }, trusted);
  }
  #attempt(command: Submit, item: RouterItem) {
    const row = this.#get('SELECT a.*,b.closed_at AS batch_closed,b.space_id FROM batch_attempt a JOIN router_batch b ON b.id=a.batch_id WHERE a.id=?', command.attemptId);
    if (!row || row.batch_id !== command.batchId || row.space_id !== command.spaceId) fail('E_STALE_ATTEMPT', 'attempt_binding');
    if (row.closed_at !== null || row.batch_closed !== null) fail('E_STALE_ATTEMPT', 'attempt_closed');
    const snapshot = JSON.parse(String(row.snapshot_json));
    for (const id of item.triggerIds) if (!snapshot.triggers.some((t: any) => t.id === id) || !this.#get('SELECT trigger_id FROM batch_trigger WHERE batch_id=? AND trigger_id=?', command.batchId, id)) fail('E_FORBIDDEN', 'trigger_outside_attempt');
    return snapshot;
  }
  #resumes(command: Submit, item: RouterItem, trusted: TrustedExecutionContext, facts: CommandFacts) {
    if (!command.resumes) return;
    const ref = command.resumes;
    const old = this.#get('SELECT payload_json,space_id FROM command WHERE id=?', ref.commandId);
    if (!old || old.space_id !== command.spaceId) fail('E_FORBIDDEN', 'resumes_space');
    const prior = JSON.parse(String(old.payload_json)) as Command;
    if (prior.kind !== 'submit_attempt') fail('E_VALIDATION', 'resumes_kind');
    const index = prior.items.findIndex(i => i.itemKey === ref.itemKey), target = prior.items[index];
    if (!target || itemTarget(target) !== itemTarget(item)) fail('E_VALIDATION', 'resumes_target');
    this.#access(prior, trusted, target.itemKey);
    const receipt = this.#receipt(prior.commandId, target.itemKey, index);
    if (receipt?.state !== 'blocked') fail('E_VALIDATION', 'resumes_requires_blocked');
    if (!facts.reconciliations.some(f => f.commandId === ref.commandId && f.itemKey === ref.itemKey && f.spaceId === command.spaceId && f.targetDigest === itemTarget(item) && f.ref === ref.reconciliationRef && f.confirmed && f.readable)) fail('E_FORBIDDEN', 'reconciliation_unconfirmed');
  }
  #terminal(command: Submit, item: RouterItem, triggers: Row[]): Receipt | undefined {
    if (triggers.every(t => t.disposition === 'pending')) return;
    if (triggers.some(t => t.disposition === 'pending')) fail('E_DECISION_CONFLICT', 'partial_terminal');
    const decisions = triggers.map(t => this.#get(`SELECT d.* FROM decision_trigger dt JOIN decision d ON d.id=dt.decision_id
      WHERE dt.trigger_id=? AND dt.role=? AND d.origin='router'`, t.id, `disposition:${t.disposition_version}`));
    if (decisions.some(d => !d) || new Set(decisions.map(d => d!.id)).size !== 1) fail('E_DECISION_CONFLICT', 'different_terminal_decisions');
    const decision = decisions[0]!;
    const header = this.#get('SELECT payload_json FROM command WHERE id=?', decision.command_id);
    if (!header) fail('E_DECISION_CONFLICT', 'terminal_payload_missing');
    const prior = JSON.parse(String(header.payload_json)) as Submit;
    const index = prior.items.findIndex(i => stableJson(sorted(i.triggerIds)) === stableJson(sorted(item.triggerIds)));
    if (index < 0 || itemSemantic(prior, prior.items[index]) !== itemSemantic(command, item)) fail('E_DECISION_CONFLICT', 'different_terminal_semantics');
    const receipt = this.#receipt(prior.commandId, prior.items[index].itemKey, index);
    if (receipt?.state !== 'applied' || receipt.decisionId !== decision.id) fail('E_INTERNAL', 'terminal_receipt_missing');
    return { ...receipt, itemKey: item.itemKey };
  }
  #decision(command: Command, outcome: string, reasons: unknown, triggers: Row[], disposition: string) {
    const id = this.#id();
    this.#run('INSERT INTO decision(id,origin,attempt_id,command_id,actor_kind,actor_id,outcome,reasons_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)', id,
      command.kind === 'submit_attempt' ? 'router' : 'control', command.kind === 'submit_attempt' ? command.attemptId : null, command.commandId,
      command.actor.kind, command.actor.id, outcome, stableJson(reasons), this.#now());
    for (const t of triggers) {
      this.#run('INSERT INTO decision_trigger(decision_id,trigger_id,role) VALUES (?,?,?)', id, t.id, `disposition:${Number(t.disposition_version) + 1}`);
      this.#run('UPDATE trigger SET disposition=?,disposition_version=disposition_version+1 WHERE id=? AND disposition_version=?', disposition, t.id, t.disposition_version);
    }
    return id;
  }
  #enqueue(kind: string, payload: unknown) { this.#run('INSERT INTO outbox(id,kind,payload_json,created_at) VALUES (?,?,?,?)', this.#id(), kind, stableJson(payload), this.#now()); }
  #business(command: Command, trusted: TrustedExecutionContext, facts: CommandFacts, itemKey: string, itemIndex: number): Receipt {
    if (command.kind === 'submit_attempt') {
      const item = command.items[itemIndex], snapshot = this.#attempt(command, item);
      this.#resumes(command, item, trusted, facts);
      const triggers = item.triggerIds.map(id => this.#get('SELECT * FROM trigger WHERE id=?', id)!);
      const replay = this.#terminal(command, item, triggers); if (replay) return replay;
      this.#versions(command);
      if (stableJson(snapshot.expected) !== stableJson(command.expected)) fail('E_STALE_REVISION', 'attempt_scope_policy');
      for (const t of triggers) if (t.disposition_version !== item.expectedDispositionVersions[String(t.id)] || !snapshot.triggers.some((s: any) => s.id === t.id && s.disposition_version === t.disposition_version)) fail('E_STALE_REVISION', 'disposition_version');
      const taskIds: string[] = [];
      let stopResult: string | undefined;
      if (item.outcome === 'accept') {
        for (const [proposalIndex, proposal] of item.proposals.entries()) {
          const { row: context, spaceId } = this.#b.checkContext_inTx(proposal.admissionContextId, proposal);
          const eligible = triggers.filter(t => t.admission_request_id === context.admission_request_id);
          if (spaceId !== command.spaceId || !eligible.length) fail('E_CRITERIA_UNAUTHORIZED', 'context_trigger_binding');
          if (!snapshot.triggers.some((t: any) => eligible.some(e => e.id === t.id) && t.context_id === context.id && t.context_version === context.version)) fail('E_STALE_REVISION', 'attempt_context_version');
          const admission = facts.admissions.find(a => a.contextId === context.id && a.budgetPolicyRef === context.budget_policy_ref);
          if (!admission) fail('E_UNKNOWN_RESULT', 'admission_policy_unknown');
          const taskId = this.#id();
          const credit = this.#c.consumeCredit_inTx(command.spaceId, taskId, eligible.map(t => String(t.id)), { batchId: command.batchId, purpose: admission.purpose });
          this.#run('INSERT INTO task(id,space_id,kind,objective,acceptance_criteria_ref,criteria_revision,root_task_id,batch_id,credit_trigger_id,initial_input_set_digest,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
            taskId, command.spaceId, 'research', proposal.objective, context.criteria_ref, context.criteria_revision, taskId, command.batchId, credit.triggerId, context.initial_input_set_digest, this.#now());
          this.#b.consumeContext_inTx(proposal.admissionContextId, taskId, proposal);
          this.#c.reserve_inTx(this.#id(), admission.byUnit, { taskId, ownerId: admission.ownerId, requestId: jsonDigest([command.commandId, itemKey, proposalIndex]) });
          taskIds.push(taskId);
        }
      } else if (item.outcome === 'stop') {
        const task = this.#get('SELECT * FROM task WHERE id=?', item.targetTaskId)!;
        if (task.revision !== item.expectedTaskRevision) fail('E_STALE_REVISION', 'task_revision');
        if (!facts.stops.some(s => s.taskId === task.id && s.taskRevision === task.revision && stableJson(sorted(s.triggerIds)) === stableJson(sorted(item.triggerIds)) && s.authorizedIntent && s.evidenceRef)) fail('E_FORBIDDEN', 'explicit_stop_intent_required');
        stopResult = task.closed_at ? 'already_terminal' : 'cancel_requested';
        if (!task.closed_at) { this.#run("UPDATE task SET control_mode='cancel' WHERE id=?", task.id); this.#enqueue('task.cancel_requested', { taskId: task.id, commandId: command.commandId }); }
        taskIds.push(String(task.id));
      }
      const dispositions = { accept: 'accepted', ignore: 'ignored', stop: 'stopped', unavailable: 'unavailable' };
      const decisionId = this.#decision(command, item.outcome, { itemKey, reasonCodes: item.reasonCodes, explanation: item.explanation, ...(stopResult ? { result: stopResult } : {}) }, triggers, dispositions[item.outcome]);
      if (item.outcome === 'accept') this.#enqueue('task.accepted', { decisionId, taskIds });
      if (item.outcome === 'unavailable') this.#enqueue(item.reason === 'needs_clarification' ? 'trigger.clarification' : 'trigger.unavailable', { decisionId, triggerIds: item.triggerIds, reason: item.reason, ...(item.reason === 'needs_clarification' ? { clarification: item.clarification } : {}) });
      return { itemKey, state: 'applied', decisionId, ...(taskIds.length ? { taskIds } : {}) };
    }
    this.#versions(command);
    if (command.kind === 'reopen_trigger') {
      const trigger = this.#get('SELECT * FROM trigger WHERE id=?', command.triggerId)!;
      if (trigger.disposition_version !== command.expectedDispositionVersion) fail('E_STALE_REVISION', 'disposition_version');
      if (trigger.disposition !== 'unavailable') fail('E_DECISION_CONFLICT', 'reopen_requires_unavailable');
      const recovery = facts.recoveries.find(r => r.triggerId === command.triggerId && r.dispositionVersion === command.expectedDispositionVersion && r.reasonCode === command.reasonCode && r.evidenceRef === command.evidenceRef && r.readable && r.relevant && r.confirmed);
      if (!facts.access.reopenAllowed || !recovery) fail('E_FORBIDDEN', 'recovery_evidence_required');
      const key = `trigger:recovery:${jsonDigest([command.triggerId, command.evidenceRef])}`;
      if (this.#get('SELECT key FROM idempotency WHERE key=?', key)) fail('E_FORBIDDEN', 'recovery_evidence_already_used');
      const decisionId = this.#decision(command, 'reopened', { reasonCode: command.reasonCode, evidenceRef: command.evidenceRef }, [trigger], 'pending');
      this.#run('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)', key, jsonDigest(recovery), stableJson({ decisionId }), this.#now());
      return { itemKey, state: 'applied', decisionId };
    }
    const task = this.#get('SELECT * FROM task WHERE id=?', command.taskId)!;
    const authority = { taskId: command.taskId, spaceId: command.spaceId, taskRevision: Number(task.revision), actor: trusted.authenticatedActor, authorized: true as const };
    if (command.kind === 'archive') {
      this.#c.archiveTask_inTx(command.taskId, command.expectedTaskRevision, authority);
      return { itemKey, state: 'applied', taskIds: [command.taskId] };
    }
    const result = this.#c.closeTask_inTx(command.taskId, command.expectedTaskRevision, command.input, authority, facts.closes.find(f => f.taskId === command.taskId)!);
    this.#run('UPDATE decision SET command_id=? WHERE id=? AND command_id IS NULL', command.commandId, result.decisionId);
    return { itemKey, state: 'applied', decisionId: result.decisionId, taskIds: [command.taskId] };
  }
}
