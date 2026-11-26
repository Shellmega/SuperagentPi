/**
 * Service policy snapshot bound to an activity in the existing idempotency table (plan v3 §4.3).
 * Missing, tampered or mis-bound snapshots refuse activation; there is no permissive default.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { stableJson, sha256Hex } from '../contracts/text.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { repositoryOperation } from '../contracts/sql/repository.ts';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020.js').default as new (options: Record<string, unknown>) => {
  compile(schema: unknown): ((value: unknown) => boolean) & { errors?: readonly unknown[] | null };
};

export interface ServicePolicyInput {
  readonly spaceId: string;
  readonly activityId: string;
  readonly activityKind: 'router_chat' | 'router_routing' | 'channel_observation' | 'design_consultation';
  readonly policyVersion: number;
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly maxServiceRequests: number;
  readonly deadlineAt: string;
  readonly authorityRef: string;
}

export interface ServicePolicySnapshot extends Omit<ServicePolicyInput, 'maxServiceRequests'> {
  readonly schemaVersion: 'pisa.service-policy-snapshot.v1';
  readonly limits: { readonly maxServiceRequests: number };
}

export function servicePolicyKey(spaceId: string, activityId: string): string {
  return 'w3:service-policy:v1:' + sha256Hex(stableJson([spaceId, activityId]));
}

export function buildServicePolicySnapshot(input: ServicePolicyInput): ServicePolicySnapshot {
  if (!Number.isInteger(input.policyVersion) || input.policyVersion < 0) {
    throw new AppError('E_VALIDATION', 'policyVersion must be a non-negative integer');
  }
  if (!Number.isInteger(input.modelProfileVersion) || input.modelProfileVersion < 1) {
    throw new AppError('E_VALIDATION', 'modelProfileVersion must be >= 1');
  }
  if (!Number.isInteger(input.maxServiceRequests) || input.maxServiceRequests < 1 || input.maxServiceRequests > 8) {
    throw new AppError('E_VALIDATION', 'maxServiceRequests must be within 1..8', { details: { maxServiceRequests: input.maxServiceRequests } });
  }
  for (const [field, value] of Object.entries({ spaceId: input.spaceId, activityId: input.activityId, modelProfileId: input.modelProfileId, authorityRef: input.authorityRef })) {
    if (typeof value !== 'string' || value.length === 0) throw new AppError('E_VALIDATION', `policy field ${field} must be a non-empty string`);
  }
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(input.deadlineAt)) {
    throw new AppError('E_VALIDATION', 'deadlineAt must be a canonical UTC timestamp');
  }
  return {
    schemaVersion: 'pisa.service-policy-snapshot.v1',
    spaceId: input.spaceId,
    activityId: input.activityId,
    activityKind: input.activityKind,
    policyVersion: input.policyVersion,
    modelProfileId: input.modelProfileId,
    modelProfileVersion: input.modelProfileVersion,
    limits: { maxServiceRequests: input.maxServiceRequests },
    deadlineAt: input.deadlineAt,
    authorityRef: input.authorityRef,
  };
}

export interface ActivityInput {
  readonly id: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly kind: ServicePolicyInput['activityKind'];
  readonly policyVersion: number;
  readonly ownerEpoch: number;
  readonly sourceRef: string;
  readonly relatedTaskId?: string;
  readonly deadlineAt: string;
  readonly createdAt: string;
}

/** Activity and its immutable policy snapshot commit together; a partial write must never exist. */
export function createActivityWithPolicy(db: DatabaseSync, input: ActivityInput, snapshot: ServicePolicySnapshot): ServicePolicySnapshot {
  const receipt = stableJson(snapshot);
  const digest = sha256Hex(receipt);
  try {
    repositoryOperation(() => atomic(db, () => {
      db.prepare(
        'INSERT INTO service_activity(id,space_id,thread_id,kind,policy_version,owner_epoch,source_ref,related_task_id,deadline_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run(input.id, input.spaceId, input.threadId, input.kind, input.policyVersion, input.ownerEpoch,
        input.sourceRef, input.relatedTaskId ?? null, input.deadlineAt, input.createdAt);
      db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)')
        .run(servicePolicyKey(input.spaceId, input.id), digest, receipt, input.createdAt);
    }));
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('E_IO_TRANSIENT', 'Activity and policy snapshot could not be committed', { cause: error });
  }
  return snapshot;
}

export interface PolicyExpectation {
  readonly spaceId: string;
  readonly activityId: string;
  readonly activityKind: ServicePolicyInput['activityKind'];
  readonly policyVersion: number;
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly schemaPath: string;
}

let compiled: { path: string; validate: ((value: unknown) => boolean) & { errors?: readonly unknown[] | null } } | undefined;

function schemaValidator(schemaPath: string): ((value: unknown) => boolean) & { errors?: readonly unknown[] | null } {
  if (compiled?.path === schemaPath) return compiled.validate;
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true, validateFormats: false, coerceTypes: false, useDefaults: false, removeAdditional: false });
  compiled = { path: schemaPath, validate: ajv.compile(schema) };
  return compiled.validate;
}

/** Re-reads the persisted snapshot and every binding; never repairs or defaults a missing value. */
export function verifyServicePolicy(db: DatabaseSync, expectation: PolicyExpectation, clock: Clock): ServicePolicySnapshot {
  const key = servicePolicyKey(expectation.spaceId, expectation.activityId);
  const row = db.prepare('SELECT request_digest, receipt_json FROM idempotency WHERE key=?').get(key) as
    | { request_digest?: unknown; receipt_json?: unknown }
    | undefined;
  if (!row || typeof row.receipt_json !== 'string') {
    throw new AppError('E_PROFILE_UNAVAILABLE', 'Service policy snapshot is missing', {
      details: { activityId: expectation.activityId, key, sdkStarted: false },
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.receipt_json);
  } catch {
    throw new AppError('E_EVIDENCE_INVALID', 'Service policy snapshot is not JSON', { details: { activityId: expectation.activityId } });
  }
  const validate = schemaValidator(expectation.schemaPath);
  if (!validate(parsed)) {
    throw new AppError('E_PROFILE_UNAVAILABLE', 'Service policy snapshot fails its schema', {
      details: { activityId: expectation.activityId, errors: [...(validate.errors ?? [])].slice(0, 6), sdkStarted: false },
    });
  }
  const receipt = stableJson(parsed);
  if (sha256Hex(receipt) !== row.request_digest) {
    throw new AppError('E_EVIDENCE_INVALID', 'Service policy snapshot digest mismatch', { details: { activityId: expectation.activityId } });
  }
  const snapshot = parsed as ServicePolicySnapshot;
  const activity = db.prepare('SELECT space_id, kind, policy_version, deadline_at FROM service_activity WHERE id=?').get(expectation.activityId) as
    | { space_id?: unknown; kind?: unknown; policy_version?: unknown; deadline_at?: unknown }
    | undefined;
  if (!activity) throw new AppError('E_NOT_FOUND', 'Service activity not found', { details: { activityId: expectation.activityId } });
  const problems: string[] = [];
  if (snapshot.spaceId !== expectation.spaceId || activity.space_id !== expectation.spaceId) problems.push('space');
  if (snapshot.activityId !== expectation.activityId) problems.push('activity');
  if (snapshot.activityKind !== expectation.activityKind || activity.kind !== expectation.activityKind) problems.push('kind');
  if (snapshot.policyVersion !== expectation.policyVersion || Number(activity.policy_version) !== expectation.policyVersion) problems.push('policyVersion');
  if (snapshot.deadlineAt !== String(activity.deadline_at)) problems.push('deadline');
  if (snapshot.modelProfileId !== expectation.modelProfileId) problems.push('modelProfileId');
  if (snapshot.modelProfileVersion !== expectation.modelProfileVersion) problems.push('modelProfileVersion');
  if (Date.parse(snapshot.deadlineAt) <= clock.now()) problems.push('expired');
  if (problems.length > 0) {
    throw new AppError('E_PROFILE_UNAVAILABLE', 'Service policy snapshot is bound to another activity/profile', {
      details: { activityId: expectation.activityId, problems, sdkStarted: false },
    });
  }
  return snapshot;
}

export function policyDigest(snapshot: ServicePolicySnapshot): string {
  return createHash('sha256').update(stableJson(snapshot), 'utf8').digest('hex');
}
