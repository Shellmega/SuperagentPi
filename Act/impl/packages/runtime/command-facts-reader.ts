/** Host-side synchronous, read-only facts. Unsupported fact domains fail closed. */
import type { DatabaseSync } from 'node:sqlite';
import type { ReadCommandFacts } from '../contracts/command-facts.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, stableJson } from '../contracts/text.ts';
import { checkSchema, ID_SCHEMA, objectSchema } from '../contracts/command-validation.ts';
import { BUDGET_UNITS } from '../contracts/sql/w2-c-repository.ts';
import type { ByUnit } from '../contracts/sql/w2-c-repository.ts';
import type { Clock } from '../contracts/clock.ts';
import { atomic } from '../contracts/sql/migrate.ts';

export interface AdmissionBudgetPolicy {
  spaceId: string; policyVersion: number; budgetPolicyRef: string; purpose: 'ordinary' | 'completion'; ownerId: string; byUnit: ByUnit;
}
const integer = { type: 'integer' as const, minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const budgetSchema = objectSchema({ spaceId: ID_SCHEMA, policyVersion: integer, budgetPolicyRef: ID_SCHEMA,
  purpose: { enum: ['ordinary', 'completion'] }, ownerId: ID_SCHEMA,
  byUnit: objectSchema(Object.fromEntries(BUDGET_UNITS.map(unit => [unit, integer]))) });
export const budgetPolicyKey = (spaceId: string, version: number, ref: string) => `w3:admission-policy:${jsonDigest([spaceId, version, ref])}`;
function validateBudget(value: unknown): asserts value is AdmissionBudgetPolicy {
  checkSchema(budgetSchema, value);
  const policy = value as AdmissionBudgetPolicy;
  if (policy.ownerId !== policy.spaceId || !BUDGET_UNITS.some(unit => policy.byUnit[unit] > 0))
    throw new AppError('E_ADMISSION_LIMIT', 'Nonzero host space budget required');
}
/** Explicit host configuration; no policy-writing capability is exposed to the runner or model. */
export function registerAdmissionBudgetPolicy(db: DatabaseSync, clock: Clock, policy: AdmissionBudgetPolicy): void {
  validateBudget(policy);
  atomic(db, () => {
    const space = db.prepare('SELECT policy_version FROM space WHERE id=?').get(policy.spaceId);
    if (space?.policy_version !== policy.policyVersion) throw new AppError('E_FORBIDDEN', 'Policy space/version missing');
    const key = budgetPolicyKey(policy.spaceId, policy.policyVersion, policy.budgetPolicyRef), digest = jsonDigest(policy);
    const old = db.prepare('SELECT request_digest FROM idempotency WHERE key=?').get(key);
    if (old) {
      if (old.request_digest !== digest) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Host policy is immutable within a version');
      return;
    }
    db.prepare('INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES (?,?,?,?)')
      .run(key, digest, stableJson(policy), new Date(clock.now()).toISOString());
  });
}
export function createCommandFactsReader(db: DatabaseSync): ReadCommandFacts {
  return ({ command, trusted }) => {
    if (command.kind !== 'submit_attempt' || command.resumes || command.items.some(i => i.outcome === 'stop' ||
      (i.outcome === 'unavailable' && i.reason === 'needs_clarification')))
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Close, archive, reopen, stop, clarification and reconciliation facts require later owners');
    const space = db.prepare('SELECT * FROM space WHERE id=?').get(command.spaceId);
    const attempt = db.prepare(`SELECT a.snapshot_json, b.space_id FROM batch_attempt a JOIN router_batch b ON b.id=a.batch_id WHERE a.id=? AND b.id=?`)
      .get(command.attemptId, command.batchId);
    const expectedActor = { kind: 'router', id: `router:${command.spaceId}` };
    if (!space || !attempt || attempt.space_id !== command.spaceId || stableJson(trusted.authenticatedActor) !== stableJson(expectedActor) ||
      stableJson(JSON.parse(String(attempt.snapshot_json)).actor) !== stableJson(expectedActor))
      throw new AppError('E_FORBIDDEN', 'Current database does not grant this router access');
    const policyRow = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(`w2b:policy:${command.spaceId}:${space.policy_version}`);
    if (!policyRow) throw new AppError('E_FORBIDDEN', 'Current host access policy missing');
    const triggerIds = db.prepare(`SELECT t.id FROM trigger t JOIN event e ON e.id=t.event_id
      JOIN batch_trigger bt ON bt.trigger_id=t.id WHERE e.space_id=? AND bt.batch_id=?`).all(command.spaceId, command.batchId).map(r => String(r.id));
    const taskIds = db.prepare('SELECT id FROM task WHERE space_id=?').all(command.spaceId).map(r => String(r.id));
    const admissions = command.items.flatMap(item => item.outcome === 'accept' ? item.proposals.map(proposal => {
      const context = db.prepare(`SELECT c.*, u.space_id FROM admission_context c JOIN admission_request a ON a.id=c.admission_request_id
        JOIN request_unit u ON u.id=a.request_unit_id WHERE c.id=?`).get(proposal.admissionContextId);
      if (!context || context.space_id !== command.spaceId) throw new AppError('E_ADMISSION_LIMIT', 'Admission context missing or outside space');
      const key = budgetPolicyKey(command.spaceId, Number(context.policy_version), String(context.budget_policy_ref));
      const row = db.prepare('SELECT request_digest,receipt_json FROM idempotency WHERE key=?').get(key);
      if (!row) throw new AppError('E_ADMISSION_LIMIT', 'Persistent admission budget policy missing');
      let policy: AdmissionBudgetPolicy;
      try { policy = JSON.parse(String(row.receipt_json)); validateBudget(policy); }
      catch { throw new AppError('E_ADMISSION_LIMIT', 'Persistent admission budget policy invalid'); }
      if (row.request_digest !== jsonDigest(policy) || policy.spaceId !== command.spaceId || policy.policyVersion !== context.policy_version || policy.budgetPolicyRef !== context.budget_policy_ref)
        throw new AppError('E_ADMISSION_LIMIT', 'Admission policy binding mismatch');
      return { contextId: String(context.id), budgetPolicyRef: policy.budgetPolicyRef, purpose: policy.purpose, ownerId: policy.ownerId, byUnit: policy.byUnit };
    }) : []);
    // These domains are not applicable to the supported kinds above. Never used to implement close/stop/reopen.
    return { access: { actor: trusted.authenticatedActor, spaceId: command.spaceId, allowed: true, triggerIds, taskIds, reopenAllowed: false },
      admissions, stops: [], closes: [], recoveries: [], reconciliations: [] };
  };
}
