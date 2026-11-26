/**
 * F1d run authority.
 *
 * A model request may only be served for a run whose full (namespace, runId) binding, role,
 * Space, owner epoch and profile came from a trusted supervisor start, and whose START was
 * acknowledged by that same child on that same IPC connection. This module owns the two
 * persistence facts behind that statement:
 *
 *  - the per-start capability grant (in memory, token hash only), and
 *  - the durable start acknowledgement in the existing idempotency table (L3 single writer;
 *    this is not a new L2 isolation claim).
 *
 * A ready row alone is never a sending right, and a start-ack row read from disk is never
 * re-issued as a capability: recovery may observe it, it may not arm from it.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import type { RunnerStart } from '../runner-v2/contract.ts';

export type RunKind = 'core_router' | 'service' | 'task';

export interface TaskBinding {
  readonly kind: 'task';
  readonly assignmentId: string;
  readonly taskId: string;
  /** Legacy fixture field; a request-scoped group is derived for real runs. */
  readonly reservationGroup?: string;
  readonly leaseEpoch: number;
  readonly expectedTaskRevision?: number;
  /** True only for `registerTaskGrant` fixtures; a real Worker grant is armed by STARTED. */
  readonly fixture?: boolean;
}

export interface GrantInput {
  readonly key: RunKey;
  readonly keyId: string;
  readonly start: RunnerStart | null;
  readonly kind: RunKind;
  readonly spaceId: string;
  readonly activityId: string | null;
  readonly ownerEpoch: number;
  readonly role: string;
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number };
  readonly tools: readonly string[];
  readonly task?: TaskBinding;
  readonly nonce: string;
  readonly upstreamBaseUrl: string;
  readonly token: string;
  readonly expiresAt: number;
}

export interface ArmedState {
  readonly pid: number;
  readonly nonce: string;
  readonly sessionId: string;
  readonly confirmedAt: string;
  readonly ackKey: string;
  readonly ackDigest: string;
}

export interface Grant {
  readonly key: RunKey;
  readonly keyId: string;
  readonly start: RunnerStart | null;
  readonly kind: RunKind;
  readonly spaceId: string;
  readonly activityId: string | null;
  readonly ownerEpoch: number;
  readonly role: string;
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number };
  readonly tools: readonly string[];
  readonly task?: TaskBinding;
  readonly nonce: string;
  readonly upstreamBaseUrl: string;
  readonly tokenHash: string;
  readonly expiresAt: number;
  /** Set only by a verified STARTED; never by a recovery scan. */
  armed: ArmedState | null;
  revoked: boolean;
  /** The host accepted the handshake (F1a activate()); informational, not a sending right. */
  hostActivated: boolean;
}

export interface StartAckInput {
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly nonce: string;
  readonly pid: number;
  readonly sessionId: string;
  readonly confirmedAt: string;
  readonly spawnCount: number;
  readonly verifiedChecks: readonly string[];
}

export interface StartAckReceipt {
  readonly schemaVersion: 'pisa.start-ack.v1';
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly nonce: string;
  readonly pid: number;
  readonly sessionId: string;
  readonly confirmedAt: string;
  readonly spawnCount: number;
  readonly verifiedChecks: readonly string[];
}

/** One acknowledgement per (run, nonce, pid). A replayed STARTED reads the original record. */
export function startAckKey(input: Pick<StartAckInput, 'runNamespace' | 'runId' | 'nonce' | 'pid'>): string {
  return 'w3:start-ack:v1:' + sha256Hex(stableJson([input.runNamespace, input.runId, input.nonce, input.pid]));
}

export function persistStartAck(db: DatabaseSync, input: StartAckInput): { readonly key: string; readonly digest: string; readonly replayed: boolean } {
  const key = startAckKey(input);
  const receipt: StartAckReceipt = {
    schemaVersion: 'pisa.start-ack.v1',
    runNamespace: input.runNamespace,
    runId: input.runId,
    nonce: input.nonce,
    pid: input.pid,
    sessionId: input.sessionId,
    confirmedAt: input.confirmedAt,
    spawnCount: input.spawnCount,
    verifiedChecks: [...input.verifiedChecks],
  };
  const digest = jsonDigest(receipt);
  try {
    return atomic(db, () => {
      const old = db.prepare('SELECT request_digest, receipt_json FROM idempotency WHERE key=?').get(key) as
        | { request_digest?: unknown; receipt_json?: unknown }
        | undefined;
      if (old) {
        if (String(old.request_digest) !== digest) {
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Start acknowledgement differs for the same start identity', {
            details: { key, reason: 'start-ack-conflict' },
          });
        }
        return { key, digest, replayed: true };
      }
      db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(key, digest, stableJson(receipt), input.confirmedAt);
      return { key, digest, replayed: false };
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('E_EVIDENCE_INVALID', 'Start acknowledgement could not be persisted', { details: { key }, cause: error });
  }
}

export function readStartAck(db: DatabaseSync, key: string): { readonly digest: string; readonly receipt: StartAckReceipt } | undefined {
  const row = db.prepare('SELECT request_digest, receipt_json FROM idempotency WHERE key=?').get(key) as
    | { request_digest?: unknown; receipt_json?: unknown }
    | undefined;
  if (!row || typeof row.receipt_json !== 'string') return undefined;
  let parsed: StartAckReceipt;
  try { parsed = JSON.parse(row.receipt_json) as StartAckReceipt; } catch { return undefined; }
  if (jsonDigest(parsed) !== String(row.request_digest)) return undefined;
  return { digest: String(row.request_digest), receipt: parsed };
}

/**
 * The armed state must still be true right now: the same run, the same start identity, the same
 * nonce and pid, and an unmodified acknowledgement record. A deleted or rewritten ack disarms.
 */
export function verifyArmed(db: DatabaseSync, clock: Clock, grant: Grant): void {
  if (grant.revoked) throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Run capability was revoked', { details: { runKeyId: grant.keyId } });
  if (clock.now() >= grant.expiresAt) throw new AppError('E_UNAUTHENTICATED', 'Run capability lease expired', { details: { runKeyId: grant.keyId } });
  if (grant.armed === null) {
    throw new AppError('E_CAPABILITY_UNAVAILABLE', 'START was not confirmed for this run; sending is not authorized', {
      details: { runKeyId: grant.keyId, reason: 'start-not-confirmed' },
    });
  }
  const record = readStartAck(db, grant.armed.ackKey);
  if (!record
    || record.receipt.runNamespace !== grant.key.runNamespace
    || record.receipt.runId !== grant.key.runId
    || record.receipt.nonce !== grant.armed.nonce
    || record.receipt.pid !== grant.armed.pid
    || record.receipt.confirmedAt !== grant.armed.confirmedAt) {
    throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Start acknowledgement is missing or no longer matches this run', {
      details: { runKeyId: grant.keyId, reason: 'start-ack-drift' },
    });
  }
}

/** A run that has left ready may not send; the supervisor state is the authority, not the lease. */
export function requireReadyState(state: string, grant: Grant): void {
  if (state !== 'ready') {
    throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Run is not ready; sending and tool writes are withdrawn', {
      details: { runKeyId: grant.keyId, state },
    });
  }
}

/**
 * Re-check the real Worker authority immediately before every model request: the assignment must
 * still belong to this task and run, the lease epoch must be unchanged and unexpired, and the task
 * must still be at the revision the START bound. Different numeric revision or a stale lease is a
 * refusal, never a reason to renegotiate silently.
 */
export function requireTaskAuthority(db: DatabaseSync, clock: Clock, grant: Grant): void {
  const task = grant.task;
  if (grant.kind !== 'task' || !task) {
    throw new AppError('E_PROFILE_UNAVAILABLE', 'Grant is not a Task grant', { details: { runKeyId: grant.keyId } });
  }
  if (task.fixture === true) return;
  const row = db.prepare(
    `SELECT a.id, a.task_id, a.run_id, a.lease_epoch, a.lease_until, a.status,
            t.revision, t.closed_at, t.space_id
       FROM assignment a JOIN task t ON t.id=a.task_id WHERE a.id=?`,
  ).get(task.assignmentId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new AppError('E_NOT_FOUND', 'Worker assignment disappeared', { details: { assignmentId: task.assignmentId } });
  }
  if (String(row.task_id) !== task.taskId || String(row.space_id) !== grant.spaceId) {
    throw new AppError('E_FORBIDDEN', 'Assignment no longer belongs to this task/Space', { details: { assignmentId: task.assignmentId } });
  }
  if (String(row.run_id) !== grant.key.runId) {
    throw new AppError('E_STALE_EPOCH', 'Assignment now belongs to another run', { details: { assignmentId: task.assignmentId } });
  }
  if (!['active', 'recovering'].includes(String(row.status))) {
    throw new AppError('E_STALE_EPOCH', 'Assignment is not active', { details: { assignmentId: task.assignmentId, status: String(row.status) } });
  }
  if (Number(row.lease_epoch) !== task.leaseEpoch) {
    throw new AppError('E_STALE_EPOCH', 'Assignment lease epoch moved', {
      details: { assignmentId: task.assignmentId, expected: task.leaseEpoch, actual: Number(row.lease_epoch) },
    });
  }
  if (Date.parse(String(row.lease_until)) <= clock.now()) {
    throw new AppError('E_STALE_EPOCH', 'Assignment lease expired', { details: { assignmentId: task.assignmentId, leaseUntil: String(row.lease_until) } });
  }
  if (row.closed_at !== null) throw new AppError('E_STALE_CONTEXT', 'Task is closed', { details: { taskId: task.taskId } });
  if (task.expectedTaskRevision !== undefined && Number(row.revision) !== task.expectedTaskRevision) {
    throw new AppError('E_STALE_REVISION', 'Task revision moved since START', {
      details: { taskId: task.taskId, expected: task.expectedTaskRevision, actual: Number(row.revision) },
    });
  }
}
