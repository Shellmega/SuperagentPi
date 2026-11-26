/**
 * F1b Task cost path.
 *
 * A real Worker keeps the original W2-C three-account reservation and settlement, but each model
 * request gets its own reservation group. That makes "a group is already settled" unable to
 * authorize a later HTTP request: the next request must reserve again, or it is not sent.
 *
 * The fixture helpers (`reserveTaskGroup`/`settleTaskGroup`) stay for the F1d Task regression; the
 * request-scoped functions below are what the supervised Worker path uses.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { W2CRepository } from '../contracts/sql/w2-c-repository.ts';
import type { BudgetResult, ByUnit } from '../contracts/sql/w2-c-repository.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';

export interface TaskReservationInput {
  readonly groupId: string;
  readonly taskId: string;
  readonly ownerId: string;
  readonly requestId: string;
  readonly amounts: ByUnit;
}

export interface TaskSettlementInput {
  readonly groupId: string;
  readonly actual: ByUnit;
  readonly usageEventId: string;
  readonly ref: string;
}

export function reserveTaskGroup(db: DatabaseSync, clock: Clock, input: TaskReservationInput): { readonly groupId: string; readonly state: 'reserved' } {
  return new W2CRepository(db, clock).reserve(input.groupId, input.amounts, {
    taskId: input.taskId, ownerId: input.ownerId, requestId: input.requestId,
  });
}

export function settleTaskGroup(db: DatabaseSync, clock: Clock, input: TaskSettlementInput): BudgetResult {
  return new W2CRepository(db, clock).settle(input.groupId, input.actual, {
    usageEventId: input.usageEventId, ref: input.ref,
  });
}

export function taskAccounts(db: DatabaseSync, taskId: string): Array<{ unit: string; allocated: number; spent: number }> {
  return (db.prepare('SELECT unit, allocated, spent FROM budget_account WHERE owner_id=? ORDER BY unit').all(taskId) as Array<Record<string, unknown>>)
    .map(row => ({ unit: String(row.unit), allocated: Number(row.allocated), spent: Number(row.spent) }));
}

export function taskGroupState(db: DatabaseSync, groupId: string): string | null {
  const row = db.prepare('SELECT state FROM reservation WHERE group_id=? ORDER BY rowid LIMIT 1').get(groupId) as { state?: string } | undefined;
  return row ? String(row.state) : null;
}

/** A request id is unique per HTTP attempt, so its group cannot be reused as a later send right. */
export function taskRequestGroup(requestId: string): string {
  return 'f1b-task-req:' + sha256Hex(requestId);
}

export function planTaskReservation(inputTokens: number, toolCalls: number): ByUnit {
  return {
    input_tokens: Math.min(Math.max(1, Math.ceil(inputTokens)), 8192),
    output_tokens: 1024,
    tool_calls: Math.min(Math.max(1, toolCalls), 8),
  };
}

export function reserveTaskRequest(db: DatabaseSync, clock: Clock, input: {
  readonly taskId: string; readonly requestId: string; readonly amounts: ByUnit;
}): { readonly groupId: string; readonly state: 'reserved' } {
  const groupId = taskRequestGroup(input.requestId);
  return reserveTaskGroup(db, clock, {
    groupId, taskId: input.taskId, ownerId: input.taskId, requestId: input.requestId, amounts: input.amounts,
  });
}

export function settleTaskRequest(db: DatabaseSync, clock: Clock, input: {
  readonly requestId: string; readonly actual: ByUnit;
}): BudgetResult {
  return settleTaskGroup(db, clock, {
    groupId: taskRequestGroup(input.requestId), actual: input.actual,
    usageEventId: input.requestId, ref: `f1b-task:${input.requestId}`,
  });
}

/**
 * An incomplete/unknown response never settles zero. The hold is kept and a durable unknown marker
 * records why, so a later restart can reconcile instead of treating the silence as free usage.
 */
export function holdTaskUnknown(db: DatabaseSync, clock: Clock, input: {
  readonly taskId: string; readonly requestId: string; readonly reason: string;
}): { readonly known: false; readonly key: string; readonly groupState: string | null; readonly observedAt: string } {
  const observedAt = new Date(clock.now()).toISOString();
  const key = 'w2c:task-unknown:v1:' + sha256Hex(stableJson([input.taskId, input.requestId]));
  const receipt = { taskId: input.taskId, requestId: input.requestId, reason: input.reason, observedAt, settled: false };
  const existed = db.prepare('SELECT request_digest FROM idempotency WHERE key=?').get(key);
  if (!existed) {
    db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
      .run(key, jsonDigest(receipt), stableJson(receipt), observedAt);
  }
  return { known: false, key, groupState: taskGroupState(db, taskRequestGroup(input.requestId)), observedAt };
}

export function taskRequestUnknown(db: DatabaseSync, requestId: string): Record<string, unknown> | null {
  const key = 'w2c:task-unknown:v1:' + sha256Hex(stableJson([String(
    (db.prepare('SELECT task_id FROM reservation WHERE request_id=? LIMIT 1').get(requestId) as { task_id?: string } | undefined)?.task_id ?? '',
  ), requestId]));
  const row = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(key) as { receipt_json?: string } | undefined;
  if (!row) return null;
  try { return JSON.parse(String(row.receipt_json)) as Record<string, unknown>; } catch { return null; }
}
