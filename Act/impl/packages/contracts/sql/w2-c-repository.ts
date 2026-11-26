/** W2-C domain primitives. No command execution, receipt writing or fact injection ports.
 * Host methods own atomic(); _inTx methods participate in the caller's synchronous transaction.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Clock } from '../clock.ts';
import type { CloseInput } from '../commands.ts';
import type { CloseFacts, Fact, TaskAuthority } from '../close-facts.ts';
import { AppError } from '../errors.ts';
import type { ErrorCode } from '../errors.ts';
import { newUlid } from '../ids.ts';
import { jsonDigest, sha256Hex, stableJson } from '../text.ts';
import { checkSchema, ID_SCHEMA, objectSchema } from '../command-validation.ts';
import { atomic } from './migrate.ts';
import { repositoryOperation } from './repository.ts';

export const BUDGET_UNITS = ['input_tokens', 'output_tokens', 'tool_calls'] as const;
export type BudgetUnit = typeof BUDGET_UNITS[number];
export type ByUnit = Record<BudgetUnit, number>;
export interface BudgetBinding { taskId: string; ownerId: string; requestId: string }
export interface UsageEvidence { usageEventId: string; ref: string }
export interface ReleaseFact {
  groupId: string;
  status: 'confirmed_stopped' | 'unknown' | 'may_produce';
  evidenceRef?: string;
  /**
   * 释放预约必须同时证明"已停止"与"用量已核清为零"（§5.1 空耗条件）。
   * 缺省表示未核清：此时保留 hold 并返回 blocked，不得释放。
   */
  usageCleared?: { confirmed: true; evidenceRef: string; measuredAt?: string };
}
/** Purpose is trusted host policy, never a proposal-selected capacity override. */
export interface AdmissionContext { batchId: string; purpose: 'ordinary' | 'completion' }
export type AdmissionResult = { admissible: true; creditTriggerIds: string[]; batchRemaining: number; spaceRemaining: number; familyRemaining: number }
  | { admissible: false; code: 'E_ADMISSION_LIMIT'; reason: string; retryOn: string };
export interface CloseResult { taskId: string; closure: CloseInput['closure']; capacity: { before: number; after: number; released: number }; decisionId: string; outboxId: string }
export type BudgetResult = { groupId: string; state: 'settled' | 'released'; actualByUnit?: ByUnit; usage?: UsageEvidence } | {
  groupId: string; state: 'blocked'; code: 'E_UNKNOWN_RESULT'; reason: string;
  actualByUnit?: ByUnit; usage?: UsageEvidence; reconciliationRequired: true;
};
type Row = Record<string, string | number | bigint | Uint8Array | null>;
const integer = { type: 'integer' as const, minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const unitsSchema = objectSchema(Object.fromEntries(BUDGET_UNITS.map(unit => [unit, integer])));
const id = (value: string) => checkSchema(ID_SCHEMA, value);
function fail(code: ErrorCode, reason: string, details: Record<string, unknown> = {}): never {
  throw new AppError(code, `当前状态不允许此操作：${reason}`, { details: { reason, ...details } });
}

export class W2CRepository {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  constructor(db: DatabaseSync, clock: Clock) { this.#db = db; this.#clock = clock; }
  #now() { return new Date(this.#clock.now()).toISOString(); }
  #id() { return newUlid(this.#clock); }
  #inTx() { if (!this.#db.isTransaction) fail('E_INTERNAL', 'transaction_required'); }
  #tx<T>(fn: () => T extends PromiseLike<unknown> ? never : T): T {
    return repositoryOperation(() => {
      if (this.#db.isTransaction) fail('E_INTERNAL', 'host_port_requires_own_transaction');
      return atomic(this.#db, fn) as T extends PromiseLike<unknown> ? never : T;
    });
  }
  #get(sql: string, ...args: SQLInputValue[]): Row | undefined { return repositoryOperation(() => this.#db.prepare(sql).get(...args)); }
  #all(sql: string, ...args: SQLInputValue[]): Row[] { return repositoryOperation(() => this.#db.prepare(sql).all(...args)); }
  #run(sql: string, ...args: SQLInputValue[]): number {
    this.#inTx(); return repositoryOperation(() => Number(this.#db.prepare(sql).run(...args).changes));
  }
  #saved(key: string): Row | undefined { return this.#get('SELECT * FROM idempotency WHERE key=?', key); }
  #replay<T>(row: Row, request: unknown): T {
    if (row.request_digest !== jsonDigest(request)) fail('E_IDEMPOTENCY_CONFLICT', 'same_key_different_payload');
    return JSON.parse(String(row.receipt_json)) as T;
  }
  #put(key: string, request: unknown, result: unknown) {
    this.#run('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)', key, jsonDigest(request), stableJson(result), this.#now());
  }
  #task(taskId: string): Row {
    const task = this.#get('SELECT * FROM task WHERE id=?', taskId);
    if (!task) fail('E_NOT_FOUND', 'task_missing'); return task;
  }
  reserve(groupId: string, byUnit: ByUnit, binding: BudgetBinding) {
    return this.#tx(() => this.reserve_inTx(groupId, byUnit, binding));
  }
  reserve_inTx(groupId: string, byUnit: ByUnit, binding: BudgetBinding) {
    this.#inTx(); id(groupId); checkSchema(unitsSchema, byUnit);
    checkSchema(objectSchema({ taskId: ID_SCHEMA, ownerId: ID_SCHEMA, requestId: ID_SCHEMA }), binding);
    if (!BUDGET_UNITS.some(u => byUnit[u] > 0)) fail('E_VALIDATION', 'empty_reservation');
    const request = { groupId, byUnit, binding }, key = `budget:reserve:${groupId}`, old = this.#saved(key);
    if (old) return this.#replay<{ groupId: string; state: 'reserved' }>(old, request);
    const task = this.#task(binding.taskId);
    if (task.closed_at) fail('E_NOT_TERMINAL', 'task_already_closed');
    if (binding.ownerId !== binding.taskId && binding.ownerId !== task.space_id) fail('E_FORBIDDEN', 'budget_owner');
    for (const unit of BUDGET_UNITS) {
      if (!byUnit[unit]) continue;
      // The conditional UPDATE is the admission decision: never read a balance then write.
      const changed = this.#run(`UPDATE budget_account SET allocated=allocated WHERE owner_id=? AND unit=?
        AND EXISTS (SELECT 1 FROM account_available v WHERE v.account_id=budget_account.id AND v.available>=?)`, binding.ownerId, unit, byUnit[unit]);
      if (changed !== 1) fail('E_BUDGET_EXHAUSTED', 'dimension_insufficient', { unit });
      this.#run(`INSERT INTO reservation(id,group_id,account_id,task_id,request_id,amount,state,created_at)
        SELECT ?,?,id,?,?,?,'reserved',? FROM budget_account WHERE owner_id=? AND unit=?`, this.#id(), groupId, binding.taskId, binding.requestId, byUnit[unit], this.#now(), binding.ownerId, unit);
    }
    const result = { groupId, state: 'reserved' as const }; this.#put(key, request, result); return result;
  }
  #group(groupId: string) {
    const rows = this.#all('SELECT r.*,a.unit FROM reservation r JOIN budget_account a ON a.id=r.account_id WHERE r.group_id=? ORDER BY a.unit', groupId);
    if (!rows.length) fail('E_NOT_FOUND', 'reservation_group_missing');
    if (new Set(rows.map(r => r.state)).size !== 1 || new Set(rows.map(r => r.unit)).size !== rows.length) fail('E_INTERNAL', 'reservation_group_inconsistent');
    return rows;
  }
  /**
   * 异常用量的键：(groupId, usageEventId) 都可能含冒号，直接拼接会碰撞
   * （`g:child`+`u` 与 `g`+`child:u`）。这里用二元组摘要做无歧义键，
   * 并另存每组的标记键，使"该组有异常"可精确查询、不依赖前缀扫描。
   */
  #anomalyKey(groupId: string, usageEventId: string) {
    return `budget:anomaly:${sha256Hex(stableJson([groupId, usageEventId]))}`;
  }
  #anomalyGroupKey(groupId: string) { return `budget:anomaly-group:${sha256Hex(groupId)}`; }
  #anomaly(groupId: string) {
    const row = this.#get('SELECT receipt_json FROM idempotency WHERE key=?', this.#anomalyGroupKey(groupId));
    return row ? JSON.parse(String(row.receipt_json)) as BudgetResult : undefined;
  }
  settle(groupId: string, actualByUnit: ByUnit, usage: UsageEvidence): BudgetResult {
    return this.#tx(() => this.settle_inTx(groupId, actualByUnit, usage));
  }
  settle_inTx(groupId: string, actualByUnit: ByUnit, usage: UsageEvidence): BudgetResult {
    this.#inTx(); id(groupId); checkSchema(unitsSchema, actualByUnit);
    checkSchema(objectSchema({ usageEventId: ID_SCHEMA, ref: ID_SCHEMA }), usage);
    const request = { groupId, actualByUnit }, key = `budget:settle:${groupId}`, old = this.#saved(key);
    if (old) return this.#replay<BudgetResult>(old, request);
    const rows = this.#group(groupId), prior = this.#anomaly(groupId);
    const aboveBound = BUDGET_UNITS.some(unit => actualByUnit[unit] > Number(rows.find(r => r.unit === unit)?.amount ?? 0));
    if (prior || aboveBound || rows[0].state === 'released') {
      const anomalyKey = this.#anomalyKey(groupId, usage.usageEventId), anomalyRequest = { ...request, usage };
      const saved = this.#saved(anomalyKey);
      if (saved) return this.#replay<BudgetResult>(saved, anomalyRequest);
      const result: BudgetResult = { groupId, state: 'blocked', code: 'E_UNKNOWN_RESULT', reconciliationRequired: true,
        reason: prior ? 'reconciliation_pending' : rows[0].state === 'released' ? 'usage_after_release' : 'usage_above_reserved', actualByUnit, usage };
      this.#put(anomalyKey, anomalyRequest, result);
      // 每组一条标记键（幂等）：让 #anomaly 精确命中，且不受 ID 中冒号影响。
      if (!this.#saved(this.#anomalyGroupKey(groupId))) this.#put(this.#anomalyGroupKey(groupId), { groupId }, result);
      return result; // Commit evidence; never throw away the usage or original hold.
    }
    if (rows[0].state !== 'reserved') fail('E_IDEMPOTENCY_CONFLICT', 'group_already_terminal');
    // Release this group's hold first, then add actual spending, in the SAME transaction.
    this.#run("UPDATE reservation SET state='settled',settled_at=? WHERE group_id=? AND state='reserved'", this.#now(), groupId);
    for (const row of rows) {
      const actual = actualByUnit[String(row.unit) as BudgetUnit];
      if (this.#run('UPDATE budget_account SET spent=spent+? WHERE id=? AND spent<=?', actual, row.account_id, Number.MAX_SAFE_INTEGER - actual) !== 1) fail('E_VALIDATION', 'spent_integer_overflow');
    }
    const result: BudgetResult = { groupId, state: 'settled', actualByUnit, usage }; this.#put(key, request, result); return result;
  }
  release(groupId: string, fact: ReleaseFact): BudgetResult { return this.#tx(() => this.release_inTx(groupId, fact)); }
  release_inTx(groupId: string, fact: ReleaseFact): BudgetResult {
    this.#inTx(); id(groupId);
    const rows = this.#group(groupId);
    if (rows[0].state === 'settled' || rows[0].state === 'released') return { groupId, state: rows[0].state };
    const prior = this.#anomaly(groupId); if (prior) return prior;
    if (!fact || fact.groupId !== groupId || fact.status !== 'confirmed_stopped' || !fact.evidenceRef) {
      return { groupId, state: 'blocked', code: 'E_UNKNOWN_RESULT', reason: 'release_not_confirmed', reconciliationRequired: true };
    }
    id(fact.evidenceRef);
    // 已停止 ≠ 已零用量：没有核清事实就保留 hold，避免把可能已发生的用量释放掉。
    const cleared = fact.usageCleared;
    if (!cleared || cleared.confirmed !== true || typeof cleared.evidenceRef !== 'string' || !cleared.evidenceRef) {
      return { groupId, state: 'blocked', code: 'E_UNKNOWN_RESULT', reason: 'usage_not_cleared', reconciliationRequired: true };
    }
    id(cleared.evidenceRef);
    this.#run("UPDATE reservation SET state='released',settled_at=? WHERE group_id=? AND state='reserved'", this.#now(), groupId);
    const result: BudgetResult = { groupId, state: 'released' };
    this.#put(`budget:release:${groupId}`, { groupId }, { ...result, evidenceRef: fact.evidenceRef, usageCleared: cleared }); return result;
  }
  admissionCheck(spaceId: string, rootTaskId: string, triggerIds: string[], context: AdmissionContext): AdmissionResult {
    return this.#tx(() => this.admissionCheck_inTx(spaceId, rootTaskId, triggerIds, context));
  }
  admissionCheck_inTx(spaceId: string, rootTaskId: string, triggerIds: string[], context: AdmissionContext): AdmissionResult {
    this.#inTx(); id(spaceId); id(rootTaskId);
    checkSchema({ type: 'array', items: ID_SCHEMA, minItems: 1, maxItems: 64 }, triggerIds);
    checkSchema(objectSchema({ batchId: ID_SCHEMA, purpose: { enum: ['ordinary', 'completion'] } }), context);
    const batch = this.#get('SELECT * FROM router_batch WHERE id=?', context.batchId);
    if (!batch || batch.space_id !== spaceId) fail('E_FORBIDDEN', 'batch_space');
    if (batch.closed_at) fail('E_STALE_ATTEMPT', 'batch_closed');
    const familyRoot = this.#get('SELECT * FROM task WHERE id=?', rootTaskId);
    if (familyRoot && (familyRoot.space_id !== spaceId || familyRoot.root_task_id !== rootTaskId)) fail('E_FORBIDDEN', 'family_root');
    const members = this.#all(`SELECT t.id,t.credit_consumed,t.disposition FROM batch_trigger bt JOIN trigger t ON t.id=bt.trigger_id WHERE bt.batch_id=?`, context.batchId);
    const selected = [...new Set(triggerIds)];
    if (selected.some(t => !members.some(m => m.id === t))) fail('E_FORBIDDEN', 'trigger_outside_batch');
    const denied = (reason: string, retryOn: string): AdmissionResult => ({ admissible: false, code: 'E_ADMISSION_LIMIT', reason, retryOn });
    // Count durable credit claims too: consumeCredit is useful before task insertion by W2-D.
    const batchUsed = Number(this.#get(`SELECT COUNT(*) AS n FROM (
      SELECT credit_trigger_id AS id FROM task WHERE batch_id=? UNION
      SELECT json_extract(receipt_json,'$.triggerId') AS id FROM idempotency
      WHERE substr(key,1,18)='admission:consume:' AND json_extract(receipt_json,'$.batchId')=?)`, context.batchId, context.batchId)!.n);
    const batchRemaining = Math.min(4, new Set(members.map(m => m.id)).size) - batchUsed;
    if (batchRemaining <= 0) return denied('batch_cap', `batch:${context.batchId}`);
    const creditTriggerIds = selected.filter(t => members.some(m => m.id === t && m.credit_consumed === 0 && m.disposition === 'pending') && !this.#get('SELECT id FROM task WHERE credit_trigger_id=?', t));
    if (!creditTriggerIds.length) return denied('credit_consumed', `credit:${selected.slice().sort().join(',')}`);
    const capacity = this.#get('SELECT open_limit FROM space_capacity WHERE space_id=?', spaceId);
    if (!capacity) fail('E_NOT_FOUND', 'space_capacity_missing');
    const open = Number(this.#get('SELECT COUNT(*) AS n FROM task WHERE space_id=? AND closed_at IS NULL', spaceId)!.n);
    const spaceRemaining = (context.purpose === 'ordinary' ? Math.min(12, Number(capacity.open_limit)) : Number(capacity.open_limit)) - open;
    if (spaceRemaining <= 0) return denied(context.purpose === 'ordinary' ? 'ordinary_cap' : 'space_cap', `capacity:${spaceId}`);
    const familyRemaining = 16 - Number(this.#get('SELECT COUNT(*) AS n FROM task WHERE root_task_id=?', rootTaskId)!.n);
    if (familyRemaining <= 0) return denied('family_cap', `family:${rootTaskId}`);
    return { admissible: true, creditTriggerIds, batchRemaining, spaceRemaining, familyRemaining };
  }
  consumeCredit(spaceId: string, rootTaskId: string, triggerIds: string[], context: AdmissionContext) {
    return this.#tx(() => this.consumeCredit_inTx(spaceId, rootTaskId, triggerIds, context));
  }
  consumeCredit_inTx(spaceId: string, rootTaskId: string, triggerIds: string[], context: AdmissionContext): { taskId: string; triggerId: string; batchId: string } {
    this.#inTx();
    const request = { spaceId, rootTaskId, triggerIds, context }, key = `admission:consume:${rootTaskId}`, old = this.#saved(key);
    if (old) return this.#replay(old, request);
    const check = this.admissionCheck_inTx(spaceId, rootTaskId, triggerIds, context);
    if (!check.admissible) fail(check.code, check.reason, { retryOn: check.retryOn });
    if (this.#get('SELECT id FROM task WHERE id=?', rootTaskId)) fail('E_VALIDATION', 'root_task_already_exists');
    const triggerId = check.creditTriggerIds[0];
    if (this.#run("UPDATE trigger SET credit_consumed=1 WHERE id=? AND credit_consumed=0 AND disposition='pending'", triggerId) !== 1) fail('E_ADMISSION_LIMIT', 'credit_consumed', { retryOn: `credit:${triggerId}` });
    const result = { taskId: rootTaskId, triggerId, batchId: context.batchId }; this.#put(key, request, result); return result;
  }
  #authorize(task: Row, revision: number, authority: TaskAuthority) {
    checkSchema(integer, revision);
    if (!authority || authority.authorized !== true || authority.taskId !== task.id || authority.spaceId !== task.space_id) fail('E_FORBIDDEN', 'task_permission');
    checkSchema(objectSchema({ kind: { enum: ['human', 'router', 'system'] }, id: ID_SCHEMA }), authority.actor);
    if (task.revision !== revision || authority.taskRevision !== revision) fail('E_STALE_REVISION', 'task_revision');
  }
  #known<T>(fact: Fact<T> | undefined, reason: string, code: ErrorCode = 'E_NOT_TERMINAL'): T {
    if (!fact || fact.state !== 'known') fail(code, reason); return fact.value;
  }
  #closeInput(input: CloseInput) {
    const schemas = {
      succeeded: objectSchema({ closure: { const: 'succeeded' }, acceptanceId: ID_SCHEMA, reasonCode: { const: 'accepted_current_candidate' } }),
      failed: objectSchema({ closure: { const: 'failed' }, reasonCode: { enum: ['budget_exhausted', 'deadline_exceeded', 'verification_exhausted', 'unrecoverable_error'] }, evidenceRefs: { type: 'array', items: ID_SCHEMA, minItems: 1, maxItems: 64, uniqueItems: true } }),
      cancelled: objectSchema({ closure: { const: 'cancelled' }, reasonCode: { enum: ['user_cancelled', 'authorized_rule_cancelled'] } }),
    };
    if (!input || !Object.hasOwn(schemas, input.closure)) fail('E_VALIDATION', 'closure');
    checkSchema(schemas[input.closure], input);
  }
  closeTask(taskId: string, expectedTaskRevision: number, input: CloseInput, authority: TaskAuthority, facts: CloseFacts): CloseResult {
    return this.#tx(() => this.closeTask_inTx(taskId, expectedTaskRevision, input, authority, facts));
  }
  closeTask_inTx(taskId: string, expectedTaskRevision: number, input: CloseInput, authority: TaskAuthority, facts: CloseFacts): CloseResult {
    this.#inTx(); id(taskId); this.#closeInput(input);
    const task = this.#task(taskId); this.#authorize(task, expectedTaskRevision, authority);
    const request = { taskId, expectedTaskRevision, input }, key = `task:close:${taskId}`, old = this.#saved(key);
    if (old) {
      if (old.request_digest !== jsonDigest(request)) fail('E_DECISION_CONFLICT', 'conflicting_close');
      return this.#replay<CloseResult>(old, request);
    }
    if (task.closed_at) fail('E_DECISION_CONFLICT', 'terminal_without_matching_close');
    if (!facts || facts.taskId !== taskId || facts.taskRevision !== task.revision || facts.criteriaRevision !== task.criteria_revision || facts.inputSetDigest !== task.initial_input_set_digest) fail('E_NOT_TERMINAL', 'current_work_facts_missing');
    const unknownEffects = this.#known(facts.unknownEffects, 'unknown_effects_unavailable', 'E_UNKNOWN_RESULT');
    if (!Array.isArray(unknownEffects) || unknownEffects.length) fail('E_UNKNOWN_RESULT', 'unknown_effect');
    const assignments = this.#known(facts.assignmentFacts, 'assignment_facts_unavailable');
    if (!Array.isArray(assignments) || assignments.some(a => a.status !== 'stopped')) fail('E_NOT_TERMINAL', 'active_assignment');
    const jobs = this.#known(facts.jobFacts, 'job_facts_unavailable');
    if (!Array.isArray(jobs) || jobs.some(j => !['STOPPED', 'SUCCEEDED', 'FAILED'].includes(j.state))) fail('E_NOT_TERMINAL', 'active_job');
    const inbound = this.#known(facts.undeliveredInbound, 'inbound_facts_unavailable');
    if (!Array.isArray(inbound) || inbound.length) fail('E_NOT_TERMINAL', 'undelivered_inbound');
    const holds = this.#known(facts.openHolds, 'hold_facts_unavailable');
    const groups = this.#all('SELECT DISTINCT group_id,state FROM reservation WHERE task_id=?', taskId);
    if (groups.some(g => this.#anomaly(String(g.group_id)))) fail('E_UNKNOWN_RESULT', 'budget_reconciliation_pending');
    const open = groups.filter(g => g.state === 'reserved').map(g => String(g.group_id)).sort();
    if (!Array.isArray(holds) || stableJson(holds.map(h => h.groupId).sort()) !== stableJson(open)) fail('E_NOT_TERMINAL', 'hold_facts_incomplete');
    for (const hold of holds) {
      if (!hold.release || hold.release.groupId !== hold.groupId || hold.release.status !== 'confirmed_stopped' || !hold.release.evidenceRef) fail('E_NOT_TERMINAL', 'unsettled_hold');
      // §5.1：只有"已确认空耗"（用量核清为零）的预约才允许在关闭事务里释放；停止本身不是空耗证据。
      const cleared = hold.release.usageCleared;
      if (!cleared || cleared.confirmed !== true || typeof cleared.evidenceRef !== 'string' || !cleared.evidenceRef) fail('E_NOT_TERMINAL', 'usage_not_cleared');
      if (this.#group(hold.groupId).some(r => r.task_id !== taskId)) fail('E_NOT_TERMINAL', 'hold_task_binding');
    }
    if (input.closure === 'succeeded') {
      const a = this.#known(facts.acceptanceFacts, 'acceptance_facts_unavailable', 'E_CLOSE_NOT_JUSTIFIED');
      const stored = this.#get('SELECT * FROM acceptance WHERE id=?', input.acceptanceId);
      if (!a || !stored || a.id !== input.acceptanceId || a.taskId !== taskId || a.taskRevision !== task.revision || a.criteriaRevision !== task.criteria_revision || a.inputSetDigest !== task.initial_input_set_digest || !a.validatorId || !a.sourceRef || stored.task_id !== taskId || stored.task_revision !== task.revision || stored.criteria_revision !== task.criteria_revision || stored.initial_input_set_digest !== task.initial_input_set_digest || stored.accepted_by !== a.validatorId) fail('E_CLOSE_NOT_JUSTIFIED', 'current_acceptance_required');
    } else if (input.closure === 'failed') {
      const evidence = this.#known(facts.failureFacts, 'failure_facts_unavailable', 'E_CLOSE_NOT_JUSTIFIED');
      if (!Array.isArray(evidence) || !evidence.some(e => e.reasonCode === input.reasonCode && input.evidenceRefs.every(ref => e.evidenceRefs.includes(ref)))) fail('E_CLOSE_NOT_JUSTIFIED', 'failure_evidence_required');
    } else {
      const cancel = this.#known(facts.cancelFacts, 'cancel_facts_unavailable', 'E_CLOSE_NOT_JUSTIFIED');
      if (!cancel || cancel.authorized !== true || cancel.stopped !== true || !Array.isArray(cancel.evidenceRefs) || !cancel.evidenceRefs.length) fail('E_CLOSE_NOT_JUSTIFIED', 'cancel_stop_confirmation_required');
    }
    for (const hold of holds) if (this.release_inTx(hold.groupId, hold.release!).state !== 'released') fail('E_NOT_TERMINAL', 'unsettled_hold');
    const before = Number(this.#get('SELECT COUNT(*) AS n FROM task WHERE space_id=? AND closed_at IS NULL', task.space_id)!.n);
    const now = this.#now(), decisionId = this.#id(), outboxId = this.#id();
    this.#run('UPDATE task SET closure=?,closed_at=? WHERE id=? AND closed_at IS NULL', input.closure, now, taskId);
    this.#run("INSERT INTO decision(id,origin,actor_kind,actor_id,outcome,reasons_json,created_at) VALUES (?,'control',?,?,?,?,?)", decisionId, authority.actor.kind, authority.actor.id, input.closure, stableJson({ taskId, input }), now);
    this.#run("INSERT INTO outbox(id,kind,payload_json,created_at) VALUES (?,'task.closed',?,?)", outboxId, stableJson({ taskId, closure: input.closure, decisionId }), now);
    const result: CloseResult = { taskId, closure: input.closure, capacity: { before, after: before - 1, released: 1 }, decisionId, outboxId };
    this.#put(key, request, result); return result;
  }
  archiveTask(taskId: string, expectedTaskRevision: number, authority: TaskAuthority) {
    return this.#tx(() => this.archiveTask_inTx(taskId, expectedTaskRevision, authority));
  }
  archiveTask_inTx(taskId: string, expectedTaskRevision: number, authority: TaskAuthority): { taskId: string; archivedAt: string } {
    this.#inTx(); id(taskId); const task = this.#task(taskId); this.#authorize(task, expectedTaskRevision, authority);
    if (!task.closed_at) fail('E_NOT_TERMINAL', 'archive_open_task');
    const archivedAt = task.archived_at === null ? this.#now() : String(task.archived_at);
    if (task.archived_at === null) this.#run('UPDATE task SET archived_at=? WHERE id=?', archivedAt, taskId);
    return { taskId, archivedAt };
  }
}
