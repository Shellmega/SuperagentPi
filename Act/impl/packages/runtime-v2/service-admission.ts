/**
 * F1d narrow service-admission port.
 *
 * W2 `recordModelRequest` and E009 `createRequest`/`dispatch` each own a BEGIN IMMEDIATE, and
 * `atomic()` refuses to nest. The plan therefore keeps the W2 count as its own committed step and
 * puts everything that must be all-or-nothing for the *service* ledger into this one transaction:
 *
 *   full re-validation of authority → activity-level policy limit → attempt-level JOIN limit →
 *   service_request + three reservations + service_dispatch.
 *
 * This writes the original 009 tables through their original guards. It is deliberately not a
 * second copy of the E009 ledger: reads, settlement, observation and hold extension keep using
 * E009Repository, and errors keep the E009 mapping.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';
import { SERVICE_UNITS } from '../contracts/sql/e009-repository.ts';
import type { ServiceAmounts, ServiceRequestRow, ReservationRow, ServiceUnit } from '../contracts/sql/e009-repository.ts';
import { verifyServicePolicy } from '../runner-v2/policy.ts';
import type { ServicePolicySnapshot } from '../runner-v2/policy.ts';
import type { Grant } from './binding.ts';

/** The same ceiling W2 applies to a batch attempt; the service JOIN may only tighten it. */
export const MAX_ATTEMPT_SERVICE_REQUESTS = 8;

export interface AdmissionRequest {
  readonly id: string;
  readonly activityId: string;
  readonly spaceId: string;
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly ownerEpoch: number;
  readonly requestDigest: string;
  readonly logicalCallId: string;
  readonly httpAttempt: number;
  readonly createdAt: string;
  readonly reservations: ServiceAmounts;
}

export interface AdmissionOptions {
  readonly policySchemaPath: string;
  /** Fault injection: throw after the request and its holds are written, before dispatch. */
  readonly failBeforeDispatch?: boolean;
  /** A tool-only request never reaches the network, so it registers no dispatch row. */
  readonly dispatch?: boolean;
  /** Only an HTTP request from the core batch Router has a W2 model-request receipt. */
  readonly requireModelRequestReceipt?: boolean;
}

export interface AdmissionOutcome {
  readonly request: ServiceRequestRow;
  readonly reservations: readonly ReservationRow[];
  readonly replayed: boolean;
  readonly dispatched: boolean;
  readonly dispatchedAt: string | null;
  readonly activityRequests: number;
  readonly attemptRequests: number | null;
  readonly activityLimit: number;
  readonly snapshot: ServicePolicySnapshot | null;
}

const DIGEST = /^[a-f0-9]{64}$/;

function integer(value: unknown, label: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) {
    throw new AppError('E_VALIDATION', `${label} must be a bounded safe integer`, { details: { reason: 'bounded-integer', label } });
  }
  return value as number;
}

function amounts(value: ServiceAmounts): ServiceAmounts {
  const out = {} as Record<ServiceUnit, number>;
  for (const unit of SERVICE_UNITS) out[unit] = integer(value[unit], `reservations.${unit}`);
  return Object.freeze(out);
}

function requestRow(row: Record<string, unknown>): ServiceRequestRow {
  return {
    id: String(row.id), activityId: String(row.activity_id), runNamespace: row.run_namespace as 'core' | 'service',
    runId: String(row.run_id), ownerEpoch: Number(row.owner_epoch), requestDigest: String(row.request_digest),
    logicalCallId: String(row.logical_call_id), httpAttempt: Number(row.http_attempt), createdAt: String(row.created_at),
  };
}

function reservationRow(row: Record<string, unknown>): ReservationRow {
  return { requestId: String(row.request_id), spaceId: String(row.space_id), unit: row.unit as ServiceUnit, amount: Number(row.amount) };
}

interface ActivityRow {
  readonly id: string;
  readonly space_id: string;
  readonly thread_id: string;
  readonly kind: string;
  readonly policy_version: number;
  readonly owner_epoch: number;
  readonly source_ref: string;
  readonly deadline_at: string;
}

/**
 * One BEGIN IMMEDIATE. Everything below either commits together or leaves no half-written
 * request, no partial reservation set and no dispatch.
 */
export function admitAndDispatch(
  db: DatabaseSync,
  clock: Clock,
  grant: Grant,
  request: AdmissionRequest,
  options: AdmissionOptions,
): AdmissionOutcome {
  if (!DIGEST.test(request.requestDigest)) {
    throw new AppError('E_VALIDATION', 'requestDigest must be lowercase sha256', { details: { reason: 'request-digest' } });
  }
  const reservations = amounts(request.reservations);
  const httpAttempt = integer(request.httpAttempt, 'httpAttempt', 1);
  const ownerEpoch = integer(request.ownerEpoch, 'ownerEpoch');
  try {
    return atomic(db, () => {
      const activity = db.prepare(
        'SELECT id, space_id, thread_id, kind, policy_version, owner_epoch, source_ref, deadline_at FROM service_activity WHERE id=?',
      ).get(request.activityId) as ActivityRow | undefined;
      if (!activity) throw new AppError('E_NOT_FOUND', 'Service activity not found', { details: { activityId: request.activityId } });
      if (activity.space_id !== request.spaceId || activity.space_id !== grant.spaceId) {
        throw new AppError('E_FORBIDDEN', 'Request Space does not own the activity', {
          details: { reason: 'activity-space', activityId: activity.id, spaceId: request.spaceId },
        });
      }
      if (Number(activity.owner_epoch) !== ownerEpoch || ownerEpoch !== grant.ownerEpoch) {
        throw new AppError('E_STALE_EPOCH', 'Owner epoch does not match the activity', {
          details: { reason: 'activity-epoch', activityId: activity.id, expected: Number(activity.owner_epoch), supplied: ownerEpoch },
        });
      }
      // The stored snapshot is re-validated against the frozen schema, its digest and every field
      // that binds it to this activity; a missing or edited snapshot refuses the request.
      const snapshot = verifyServicePolicy(db, {
        spaceId: request.spaceId,
        activityId: activity.id,
        activityKind: activity.kind as ServicePolicySnapshot['activityKind'],
        policyVersion: Number(activity.policy_version),
        modelProfileId: grant.modelProfileId,
        modelProfileVersion: grant.modelProfileVersion,
        schemaPath: options.policySchemaPath,
      }, clock);
      const limit = snapshot.limits.maxServiceRequests;
      if (Date.parse(String(activity.deadline_at)) <= clock.now()) {
        throw new AppError('E_STALE_EPOCH', 'Activity deadline has passed', {
          details: { reason: 'activity-deadline', activityId: activity.id, deadlineAt: String(activity.deadline_at) },
        });
      }
      // Authority is re-read inside this transaction: the run must still be ready on the same epoch.
      if (request.runNamespace === 'core') {
        const binding = db.prepare(
          `SELECT r.state, r.owner_epoch, r.attempt_id FROM core_service_run b JOIN w2f_run r ON r.id=b.core_run_id
            WHERE b.core_run_id=? AND b.activity_id=?`,
        ).get(request.runId, activity.id) as { state?: string; owner_epoch?: number; attempt_id?: string | null } | undefined;
        if (!binding) {
          throw new AppError('E_STALE_EPOCH', 'core_service_run does not link this run to the activity', {
            details: { reason: 'core-service-binding', runId: request.runId, activityId: activity.id },
          });
        }
        if (String(binding.state) !== 'ready') {
          throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Core run is not ready', { details: { reason: 'run-state', state: String(binding.state) } });
        }
        if (Number(binding.owner_epoch) !== ownerEpoch) {
          throw new AppError('E_STALE_EPOCH', 'Core run owner epoch moved', {
            details: { reason: 'run-epoch', expected: ownerEpoch, actual: Number(binding.owner_epoch) },
          });
        }
        // Step 1 must already be committed for this exact requestId; the count is the admission.
        if (options.requireModelRequestReceipt !== false) {
          const receipt = db.prepare('SELECT request_digest FROM idempotency WHERE key=?')
            .get(`model-request:${String(binding.attempt_id)}:${request.id}`);
          if (!receipt) {
            throw new AppError('E_STALE_ATTEMPT', 'Model-request receipt is missing for this requestId', {
              details: { reason: 'model-request-receipt', requestId: request.id, attemptId: String(binding.attempt_id) },
            });
          }
        }
      } else {
        const run = db.prepare('SELECT state, owner_epoch, activity_id FROM service_run_current WHERE id=?')
          .get(request.runId) as { state?: string; owner_epoch?: number; activity_id?: string } | undefined;
        if (!run || String(run.activity_id) !== activity.id) {
          throw new AppError('E_STALE_EPOCH', 'service_run does not belong to this activity', {
            details: { reason: 'service-run-binding', runId: request.runId, activityId: activity.id },
          });
        }
        if (String(run.state) !== 'ready') {
          throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Service run is not ready', { details: { reason: 'run-state', state: String(run.state) } });
        }
        if (Number(run.owner_epoch) !== ownerEpoch) {
          throw new AppError('E_STALE_EPOCH', 'Service run owner epoch moved', {
            details: { reason: 'run-epoch', expected: ownerEpoch, actual: Number(run.owner_epoch) },
          });
        }
      }
      // A frozen Space refuses new service dispatch until the unknown/overrun is reconciled.
      const frozen = db.prepare('SELECT space_id FROM service_space_frozen WHERE space_id=?').get(request.spaceId);
      if (frozen) {
        throw new AppError('E_BUDGET_EXHAUSTED', 'Space service dispatch is frozen by an unreconciled usage', {
          details: { reason: 'space-frozen', spaceId: request.spaceId },
        });
      }
      const existing = db.prepare(
        'SELECT * FROM service_request WHERE activity_id=? AND logical_call_id=? AND http_attempt=?',
      ).get(request.activityId, request.logicalCallId, httpAttempt) as Record<string, unknown> | undefined;
      if (existing) return replay(db, existing, reservations, request);
      const activityRequests = Number((db.prepare('SELECT COUNT(*) AS c FROM service_request WHERE activity_id=?')
        .get(activity.id) as { c: number }).c);
      if (activityRequests >= limit) {
        throw new AppError('E_ADMISSION_LIMIT', 'Activity service-request policy limit reached', {
          details: { reason: 'activity-policy-limit', activityId: activity.id, count: activityRequests, limit },
        });
      }
      let attemptRequests: number | null = null;
      if (request.runNamespace === 'core') {
        // Every service request this attempt ever made: all activities, all epochs, HTTP and tool-only.
        const attemptId = String((db.prepare('SELECT attempt_id FROM w2f_run WHERE id=?').get(request.runId) as { attempt_id?: string } | undefined)?.attempt_id ?? '');
        attemptRequests = Number((db.prepare(
          `SELECT COUNT(*) AS c FROM service_request q
             JOIN core_service_run b ON b.core_run_id=q.run_id AND q.run_namespace='core'
             JOIN w2f_run r ON r.id=b.core_run_id
            WHERE r.attempt_id=?`,
        ).get(attemptId) as { c: number }).c);
        if (attemptRequests >= MAX_ATTEMPT_SERVICE_REQUESTS) {
          throw new AppError('E_ADMISSION_LIMIT', 'Attempt service-request ceiling reached', {
            details: {
              reason: 'attempt-service-limit', attemptId, count: attemptRequests,
              limit: MAX_ATTEMPT_SERVICE_REQUESTS, activityLimit: limit,
            },
          });
        }
      }
      const createdAt = request.createdAt;
      db.prepare(
        'INSERT INTO service_request(id,activity_id,run_namespace,run_id,owner_epoch,request_digest,logical_call_id,http_attempt,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(request.id, activity.id, request.runNamespace, request.runId, ownerEpoch, request.requestDigest,
        request.logicalCallId, httpAttempt, createdAt);
      for (const unit of SERVICE_UNITS) {
        db.prepare('INSERT INTO service_reservation(request_id,space_id,unit,amount) VALUES(?,?,?,?)')
          .run(request.id, request.spaceId, unit, reservations[unit]);
      }
      if (options.failBeforeDispatch === true) {
        throw new AppError('E_INTERNAL', 'Injected failure after reservation, before dispatch', {
          details: { reason: 'fault-before-dispatch', fault: 'fault-before-dispatch', requestId: request.id },
        });
      }
      if (options.dispatch === false) {
        return Object.freeze({
          request: requestRow(db.prepare('SELECT * FROM service_request WHERE id=?').get(request.id) as Record<string, unknown>),
          reservations: (db.prepare('SELECT * FROM service_reservation WHERE request_id=? ORDER BY unit').all(request.id) as Record<string, unknown>[])
            .map(reservationRow),
          replayed: false, dispatched: false, dispatchedAt: null,
          activityRequests: activityRequests + 1,
          attemptRequests: attemptRequests === null ? null : attemptRequests + 1,
          activityLimit: limit, snapshot,
        });
      }
      const dispatchedAt = new Date(clock.now()).toISOString();
      db.prepare('INSERT INTO service_dispatch(request_id,dispatched_at,gateway_ref) VALUES(?,?,?)')
        .run(request.id, dispatchedAt, `f1d-gateway:${request.id}`);
      return Object.freeze({
        request: requestRow(db.prepare('SELECT * FROM service_request WHERE id=?').get(request.id) as Record<string, unknown>),
        reservations: (db.prepare('SELECT * FROM service_reservation WHERE request_id=? ORDER BY unit').all(request.id) as Record<string, unknown>[])
          .map(reservationRow),
        replayed: false,
        dispatched: true,
        dispatchedAt,
        activityRequests: activityRequests + 1,
        attemptRequests: attemptRequests === null ? null : attemptRequests + 1,
        activityLimit: limit,
        snapshot,
      });
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw mapSqliteErrorV9(error);
  }
}

/** A replay reads the persistent result and grants no second send. */
function replay(
  db: DatabaseSync,
  existing: Record<string, unknown>,
  reservations: ServiceAmounts,
  request: AdmissionRequest,
): AdmissionOutcome {
  const row = requestRow(existing);
  const stored = (db.prepare('SELECT * FROM service_reservation WHERE request_id=? ORDER BY unit').all(row.id) as Record<string, unknown>[])
    .map(reservationRow);
  if (stored.length !== 3 || stored.some(item => item.spaceId !== request.spaceId)) {
    throw new AppError('E_VALIDATION', 'Replay Space does not match the persistent request binding', {
      details: { reason: 'replay-space-binding', requestId: row.id },
    });
  }
  if (row.runNamespace !== request.runNamespace || row.runId !== request.runId || row.ownerEpoch !== request.ownerEpoch) {
    throw new AppError('E_STALE_EPOCH', 'Replay RunKey/ownerEpoch does not match the persistent request', {
      details: { reason: 'replay-run-binding', requestId: row.id },
    });
  }
  const same = row.requestDigest === request.requestDigest
    && SERVICE_UNITS.every(unit => stored.find(item => item.unit === unit)?.amount === reservations[unit]);
  if (!same) {
    throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Same request key has a different payload', {
      details: { requestId: row.id, logicalCallId: request.logicalCallId, httpAttempt: request.httpAttempt },
    });
  }
  const dispatch = db.prepare('SELECT dispatched_at FROM service_dispatch WHERE request_id=?').get(row.id) as { dispatched_at?: string } | undefined;
  return Object.freeze({
    request: row, reservations: stored, replayed: true, dispatched: dispatch !== undefined,
    dispatchedAt: dispatch ? String(dispatch.dispatched_at) : null,
    activityRequests: Number((db.prepare('SELECT COUNT(*) AS c FROM service_request WHERE activity_id=?').get(row.activityId) as { c: number }).c),
    attemptRequests: null,
    activityLimit: Number.MAX_SAFE_INTEGER,
    snapshot: null,
  });
}
