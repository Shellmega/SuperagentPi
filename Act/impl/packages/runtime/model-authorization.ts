/** Host-side DB adapter. Never imported by the Pi runner. */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, stableJson } from '../contracts/text.ts';
import { repositoryOperation } from '../contracts/sql/repository.ts';
import { attemptBindingProblem, W2BRepository } from '../contracts/sql/w2-b-repository.ts';
import { routerIdentity } from './run-start.ts';
import type { RunStart } from './run-start.ts';
import type { ModelAuthorization } from './model-gateway.ts';

export function createModelAuthorization(db: DatabaseSync, clock: Clock): ModelAuthorization {
  const repository = new W2BRepository(db, clock);
  const assertBound = (start: RunStart) => repositoryOperation(() => {
    const trusted = routerIdentity(start);
    const row = db.prepare(`SELECT a.*, b.space_id, b.closed_at AS batch_closed FROM batch_attempt a
      JOIN router_batch b ON b.id=a.batch_id WHERE a.id=?`).get(trusted.routerBinding!.attemptId);
    if (!row) throw new AppError('E_STALE_ATTEMPT', 'Attempt is not registered');
    const snapshot = JSON.parse(String(row.snapshot_json));
    const code = attemptBindingProblem({ attemptId: String(row.id), batchId: String(row.batch_id),
      closed: row.closed_at !== null || row.batch_closed !== null, ownerRunId: row.owner_run_id as string | null,
      ownerEpoch: Number(row.owner_epoch), actor: snapshot.actor }, trusted);
    if (code) throw new AppError(code, 'Run is not currently bound');
    if (row.space_id !== start.spaceId || stableJson(snapshot.expected) !== stableJson({
      policyVersion: start.expected.policyVersion, scopeVersion: start.expected.scopeVersion }))
      throw new AppError('E_FORBIDDEN', 'Run scope does not match attempt');
    const policyRow = db.prepare(`SELECT s.policy_version, p.request_digest, p.receipt_json FROM space s
      LEFT JOIN idempotency p ON p.key='w2b:policy:' || s.id || ':' || s.policy_version WHERE s.id=?`).get(start.spaceId);
    if (!policyRow?.receipt_json) throw new AppError('E_FORBIDDEN', 'Current host policy missing');
    const policy = JSON.parse(String(policyRow.receipt_json));
    if (policyRow.request_digest !== jsonDigest(policy) || policy.policyVersion !== policyRow.policy_version)
      throw new AppError('E_EVIDENCE_INVALID', 'Current host policy integrity failure');
    if (policy.policyVersion !== start.expected.policyVersion || policy.scopeVersion !== start.expected.scopeVersion)
      throw new AppError('E_STALE_REVISION', 'Current policy or scope supersedes run authorization');
  });
  return { assertBound, authorize(request) {
    assertBound(request.start);
    repository.recordModelRequest(request.requestId, routerIdentity(request.start));
  } };
}
