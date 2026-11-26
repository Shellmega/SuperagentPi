/**
 * F1d tool billing: exactly one billing source per (runKey, toolCallId, parent) triple.
 *
 * A tool call is paid for either by the model request that requested it (the parent request's
 * tool reservation) or by an explicit tool-only request with tokens=0 / tool_calls=1. Never both.
 * A replayed claim is a read: it neither charges again nor executes the tool again.
 *
 * The claim key is derived from trusted facts only. The model's arguments cannot choose the
 * parent request, the account or the namespace.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';

export interface ToolClaimInput {
  readonly key: RunKey;
  readonly toolCallId: string;
  readonly mode: 'parent' | 'tool-only';
  readonly parentRequestId: string | null;
  readonly toolOnlyRequestId: string | null;
  readonly activityId: string;
  readonly claimedAt: string;
}

export interface ToolClaim {
  readonly schemaVersion: 'pisa.tool-claim.v1';
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly toolCallId: string;
  readonly mode: 'parent' | 'tool-only';
  readonly parentRequestId: string | null;
  readonly toolOnlyRequestId: string | null;
  readonly activityId: string;
  readonly claimedAt: string;
  readonly count: 1;
}

export interface ToolClaimResult {
  readonly claim: ToolClaim;
  readonly replayed: boolean;
  /** True only for the first claim: the caller may execute the tool once. */
  readonly execute: boolean;
  readonly key: string;
}

export function toolClaimKey(key: RunKey, toolCallId: string): string {
  return 'w3:tool-claim:v1:' + sha256Hex(stableJson([key.runNamespace, key.runId, toolCallId]));
}

/** Exact per-request prefix so counting never scans unrelated claims. */
function claimIndexPrefix(requestId: string): string {
  return 'w3:tool-claim-index:v1:' + sha256Hex(requestId) + ':';
}
function claimIndexKey(requestId: string, toolCallId: string): string {
  return claimIndexPrefix(requestId) + sha256Hex(toolCallId);
}

/** A stored claim may only be replayed by the exact same run, tool call and billing source. */
function assertSameClaim(stored: ToolClaim, input: ToolClaimInput, key: string): void {
  if (stored.toolCallId !== input.toolCallId || stored.runId !== input.key.runId || stored.runNamespace !== input.key.runNamespace) {
    throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Tool claim key collides with another run identity', {
      details: { reason: 'tool-claim-run', key },
    });
  }
  if (stored.mode !== input.mode || stored.parentRequestId !== input.parentRequestId || stored.toolOnlyRequestId !== input.toolOnlyRequestId) {
    throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Tool call already has a different billing source', {
      details: {
        reason: 'tool-claim-binding', key,
        stored: { mode: stored.mode, parentRequestId: stored.parentRequestId, toolOnlyRequestId: stored.toolOnlyRequestId },
      },
    });
  }
}

/**
 * A claim must resolve to a request this run actually owns and that belongs to the same activity.
 * Without this, a fabricated parent id would let a tool execute outside any billed request.
 */
function assertOwnerRequest(db: DatabaseSync, input: ToolClaimInput, requestId: string): void {
  const row = db.prepare(
    'SELECT id, activity_id, run_namespace, run_id, owner_epoch FROM service_request WHERE id=?',
  ).get(requestId) as { id?: string; activity_id?: string; run_namespace?: string; run_id?: string } | undefined;
  if (!row) {
    throw new AppError('E_NOT_FOUND', 'Tool claim names a request that does not exist', {
      details: { reason: 'tool-claim-owner', requestId },
    });
  }
  if (String(row.run_namespace) !== input.key.runNamespace || String(row.run_id) !== input.key.runId) {
    throw new AppError('E_FORBIDDEN', 'Tool claim request belongs to another run', {
      details: { reason: 'tool-claim-run', requestId, expected: { runNamespace: input.key.runNamespace, runId: input.key.runId } },
    });
  }
  if (String(row.activity_id) !== input.activityId) {
    throw new AppError('E_FORBIDDEN', 'Tool claim activity does not match its request', {
      details: { reason: 'tool-claim-activity', requestId, expected: String(row.activity_id), supplied: input.activityId },
    });
  }
  const settled = db.prepare('SELECT request_id FROM service_settlement WHERE request_id=?').get(requestId);
  if (settled) {
    throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Tool claim arrived after its request was settled', {
      details: { reason: 'tool-claim-after-settlement', requestId },
    });
  }
  if (input.mode === 'parent') {
    const dispatched = db.prepare('SELECT request_id FROM service_dispatch WHERE request_id=?').get(requestId);
    if (!dispatched) {
      throw new AppError('E_VALIDATION', 'A parent-mode tool claim requires a dispatched model request', {
        details: { reason: 'tool-claim-undispatched', requestId },
      });
    }
  }
}

/** The parent's tool reservation is the ceiling; a claim may never exceed it. */
function assertToolQuota(db: DatabaseSync, input: ToolClaimInput, requestId: string): void {
  const reserved = Number((db.prepare("SELECT amount FROM service_reservation WHERE request_id=? AND unit='tool_calls'")
    .get(requestId) as { amount?: number } | undefined)?.amount ?? 0);
  const claimed = claimsForRequest(db, requestId).length;
  const already = claimsForRequest(db, requestId).some(item => item.toolCallId === input.toolCallId);
  if (already) return;
  if (claimed >= reserved) {
    throw new AppError('E_BUDGET_EXHAUSTED', 'Tool reservation is exhausted for this request', {
      details: { reason: 'tool-quota', requestId, claimed, reserved },
    });
  }
}

/**
 * A tool may only be billed against a call the model response actually proposed. The gateway
 * persists that proposal set as a durable pending marker; a claim for any other id is refused, so a
 * fabricated tool call cannot consume the parent's reservation.
 */
function assertProposed(db: DatabaseSync, input: ToolClaimInput, requestId: string): void {
  const marker = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(pendingMarkerKey(requestId)) as
    | { receipt_json?: string }
    | undefined;
  if (!marker) return; // No pending set (e.g. an already settled request): the other guards apply.
  let proposed: string[] = [];
  try {
    proposed = (JSON.parse(String(marker.receipt_json)) as { proposed?: string[] }).proposed ?? [];
  } catch { proposed = []; }
  if (!proposed.includes(input.toolCallId)) {
    throw new AppError('E_VALIDATION', 'Tool call was not proposed by this request', {
      details: { reason: 'tool-not-proposed', requestId, toolCallId: input.toolCallId, proposed },
    });
  }
}

/** Same key derivation as the gateway's pending marker; kept local to avoid a circular import. */
function pendingMarkerKey(requestId: string): string {
  return 'w3:tool-pending:v1:' + sha256Hex(stableJson([requestId]));
}

export function claimTool(db: DatabaseSync, clock: Clock, input: ToolClaimInput): ToolClaimResult {
  void clock;
  if (typeof input.toolCallId !== 'string' || input.toolCallId.length === 0 || input.toolCallId.length > 256) {
    throw new AppError('E_VALIDATION', 'toolCallId must be a bounded string', { details: { reason: 'tool-call-id' } });
  }
  if (input.mode === 'parent' && !input.parentRequestId) {
    throw new AppError('E_VALIDATION', 'A parent-mode tool claim needs its parent request', { details: { reason: 'parent-request-required' } });
  }
  if (input.mode === 'tool-only' && !input.toolOnlyRequestId) {
    throw new AppError('E_VALIDATION', 'A tool-only claim needs its own request id', { details: { reason: 'tool-only-request-required' } });
  }
  const key = toolClaimKey(input.key, input.toolCallId);
  const ownerRequestId = input.mode === 'parent' ? input.parentRequestId! : input.toolOnlyRequestId!;
  // A replay of an already-recorded claim is a read: it must not be refused just because the
  // request has settled since, and it must never charge or execute again.
  const existing = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(key) as { receipt_json?: string } | undefined;
  if (existing) {
    const stored = JSON.parse(String(existing.receipt_json)) as ToolClaim;
    assertSameClaim(stored, input, key);
    return { claim: stored, replayed: true, execute: false, key };
  }
  assertOwnerRequest(db, input, ownerRequestId);
  assertProposed(db, input, ownerRequestId);
  assertToolQuota(db, input, ownerRequestId);
  const claim: ToolClaim = {
    schemaVersion: 'pisa.tool-claim.v1',
    runNamespace: input.key.runNamespace,
    runId: input.key.runId,
    toolCallId: input.toolCallId,
    mode: input.mode,
    parentRequestId: input.parentRequestId,
    toolOnlyRequestId: input.toolOnlyRequestId,
    activityId: input.activityId,
    claimedAt: input.claimedAt,
    count: 1,
  };
  try {
    return atomic(db, () => {
      const old = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(key) as { receipt_json?: string } | undefined;
      if (old) {
        const stored = JSON.parse(String(old.receipt_json)) as ToolClaim;
        if (stored.toolCallId !== claim.toolCallId || stored.runId !== claim.runId || stored.runNamespace !== claim.runNamespace) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Tool claim key collides with another run identity', {
            details: { reason: 'tool-claim-run', key },
          });
        }
        if (stored.mode !== claim.mode || stored.parentRequestId !== claim.parentRequestId || stored.toolOnlyRequestId !== claim.toolOnlyRequestId) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Tool call already has a different billing source', {
            details: { reason: 'tool-claim-binding', key, stored: { mode: stored.mode, parentRequestId: stored.parentRequestId, toolOnlyRequestId: stored.toolOnlyRequestId } },
          });
        }
        return { claim: stored, replayed: true, execute: false, key };
      }
      db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(key, sha256Hex(stableJson(claim)), stableJson(claim), input.claimedAt);
      const owner = input.mode === 'parent' ? input.parentRequestId! : input.toolOnlyRequestId!;
      const indexKey = claimIndexKey(owner, input.toolCallId);
      db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(indexKey, sha256Hex(stableJson({ owner, toolCallId: input.toolCallId, mode: input.mode })), stableJson(claim), input.claimedAt);
      return { claim, replayed: false, execute: true, key };
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapSqliteErrorV9(error);
  }
}

/** How many tool calls a request must settle; read from claims, never from model output. */
export function claimedToolCount(db: DatabaseSync, requestId: string): number {
  return claimsForRequest(db, requestId).length;
}

export function claimsForRequest(db: DatabaseSync, requestId: string): readonly ToolClaim[] {
  const rows = db.prepare('SELECT receipt_json FROM idempotency WHERE key LIKE ?').all(claimIndexPrefix(requestId) + '%') as Array<{ receipt_json?: string }>;
  const out: ToolClaim[] = [];
  for (const row of rows) {
    try { out.push(JSON.parse(String(row.receipt_json)) as ToolClaim); } catch { /* foreign value */ }
  }
  return out;
}

/* ------------------------------------------------------------------ task ---- */

export interface TaskToolClaim {
  readonly schemaVersion: 'pisa.task-tool-claim.v1';
  readonly runNamespace: 'core';
  readonly runId: string;
  readonly taskId: string;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly claimedAt: string;
  readonly count: 1;
}

export function taskToolClaimKey(key: RunKey, requestId: string, toolCallId: string): string {
  return 'w3:task-tool-claim:v1:' + sha256Hex(stableJson([key.runNamespace, key.runId, requestId, toolCallId]));
}

function taskClaimIndexPrefix(requestId: string): string {
  return 'w3:task-tool-claim-index:v1:' + sha256Hex(requestId) + ':';
}

/**
 * A Task tool call consumes the tool_call units of its own request-scoped W2-C group and may only
 * name an id the model response actually proposed. A replay is a read: no second execution and no
 * second charge. This is the Task analogue of claimTool; it never touches the service ledger.
 */
export function claimTaskTool(db: DatabaseSync, input: {
  readonly key: RunKey; readonly taskId: string; readonly requestId: string; readonly toolCallId: string; readonly claimedAt: string;
}): { readonly claim: TaskToolClaim; readonly replayed: boolean; readonly execute: boolean; readonly key: string } {
  if (typeof input.toolCallId !== 'string' || input.toolCallId.length === 0 || input.toolCallId.length > 256) {
    throw new AppError('E_VALIDATION', 'toolCallId must be a bounded string', { details: { reason: 'tool-call-id' } });
  }
  const key = taskToolClaimKey(input.key, input.requestId, input.toolCallId);
  const existing = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(key) as { receipt_json?: string } | undefined;
  if (existing) {
    const stored = JSON.parse(String(existing.receipt_json)) as TaskToolClaim;
    if (stored.requestId !== input.requestId || stored.taskId !== input.taskId || stored.runId !== input.key.runId) {
      throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Task tool claim key collides with another request', { details: { reason: 'task-tool-claim', key } });
    }
    return { claim: stored, replayed: true, execute: false, key };
  }
  const marker = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(pendingMarkerKey(input.requestId)) as
    | { receipt_json?: string } | undefined;
  if (!marker) {
    throw new AppError('E_VALIDATION', 'Task tool claim has no pending proposal set', { details: { reason: 'task-tool-pending', requestId: input.requestId } });
  }
  let proposed: string[] = [];
  try { proposed = (JSON.parse(String(marker.receipt_json)) as { proposed?: string[] }).proposed ?? []; } catch { proposed = []; }
  if (!proposed.includes(input.toolCallId)) {
    throw new AppError('E_VALIDATION', 'Task tool call was not proposed by this request', {
      details: { reason: 'tool-not-proposed', requestId: input.requestId, toolCallId: input.toolCallId },
    });
  }
  const reserved = Number((db.prepare("SELECT r.amount FROM reservation r JOIN budget_account a ON a.id=r.account_id WHERE r.request_id=? AND a.unit='tool_calls'")
    .get(input.requestId) as { amount?: number } | undefined)?.amount ?? 0);
  const indexRows = db.prepare('SELECT receipt_json FROM idempotency WHERE key LIKE ?').all(taskClaimIndexPrefix(input.requestId) + '%') as Array<{ receipt_json?: string }>;
  if (indexRows.length >= reserved) {
    throw new AppError('E_BUDGET_EXHAUSTED', 'Task tool reservation is exhausted', {
      details: { reason: 'task-tool-quota', requestId: input.requestId, claimed: indexRows.length, reserved },
    });
  }
  const claim: TaskToolClaim = {
    schemaVersion: 'pisa.task-tool-claim.v1', runNamespace: 'core', runId: input.key.runId,
    taskId: input.taskId, requestId: input.requestId, toolCallId: input.toolCallId,
    claimedAt: input.claimedAt, count: 1,
  };
  try {
    return atomic(db, () => {
      db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(key, sha256Hex(stableJson(claim)), stableJson(claim), input.claimedAt);
      db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(taskClaimIndexPrefix(input.requestId) + sha256Hex(input.toolCallId),
          sha256Hex(stableJson({ requestId: input.requestId, toolCallId: input.toolCallId })), stableJson(claim), input.claimedAt);
      return { claim, replayed: false, execute: true, key };
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapSqliteErrorV9(error);
  }
}

export function taskClaimsForRequest(db: DatabaseSync, requestId: string): readonly TaskToolClaim[] {
  const rows = db.prepare('SELECT receipt_json FROM idempotency WHERE key LIKE ?').all(taskClaimIndexPrefix(requestId) + '%') as Array<{ receipt_json?: string }>;
  const out: TaskToolClaim[] = [];
  for (const row of rows) {
    try { out.push(JSON.parse(String(row.receipt_json)) as TaskToolClaim); } catch { /* foreign value */ }
  }
  return out;
}
