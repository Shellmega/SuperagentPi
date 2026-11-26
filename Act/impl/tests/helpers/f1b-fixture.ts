/** F1b fixture: reviewed v10 database plus a real service activity, worker assignment and budget. */
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ManualClock } from '../../packages/contracts/clock.ts';
import { openDatabase } from '../../packages/contracts/sql/migrate.ts';
import { E009Repository } from '../../packages/contracts/sql/e009-repository.ts';
import { E010Repository } from '../../packages/contracts/sql/e010-repository.ts';
import { HostFacts } from '../../packages/delivery-v2/host-facts.ts';
import { buildServicePolicySnapshot, createActivityWithPolicy } from '../../packages/runner-v2/policy.ts';
import { fresh as freshFile } from './e009-fixture.ts';
import { buildV10, portsFor, portHarness, paths } from './e010-fixture.ts';
import type { PortHarness } from './e010-fixture.ts';

export const F1B_NOW = '2026-11-03T03:30:00.000Z';
export const F1B_DEADLINE = '2026-11-06T03:30:00.000Z';
export const WORKER_RUN = 'core-f1b-worker';

export interface F1bFixture {
  readonly dir: string;
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly clock: ManualClock;
  readonly repo: E009Repository;
  readonly e010: E010Repository;
  readonly facts: HostFacts;
  readonly harness: PortHarness;
  readonly spaceId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly assignmentId: string;
  readonly workItemId: string;
  readonly questionId: string;
  readonly chatActivityId: string;
  readonly routingActivityId: string;
  readonly rootDir: string;
}

export function f1bFixture(dir: string): F1bFixture {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const p = paths(dir);
  buildV10(p.v10);
  const db = openDatabase(p.v10);
  const clock = new ManualClock(Date.parse(F1B_NOW));
  const repo = new E009Repository(db, clock);
  const harness = portHarness();
  const e010 = new E010Repository(db, clock, portsFor(harness));
  const facts = new HostFacts(db, clock);
  const spaceId = 'sp1';
  const mapped = db.prepare('SELECT thread_id FROM space_router_thread WHERE space_id=?').get(spaceId) as { thread_id?: string } | undefined;
  const threadId = mapped?.thread_id === undefined ? 'th1' : String(mapped.thread_id);
  // The seeded fixture run/assignment stay as history; this shard binds its own active assignment
  // and work item to the real Worker run, so the host's authority check (run_id/task/lease) passes.
  db.prepare("UPDATE assignment SET status='released' WHERE id='asg1'").run();
  db.prepare("INSERT INTO assignment(id,task_id,run_id,session_id,owner,lease_epoch,lease_until,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run('asg-f1b', 't1', WORKER_RUN, 'session-f1b-worker', 'u1', 0, F1B_DEADLINE, 'active', F1B_NOW);
  db.prepare("INSERT INTO w2f_work_item_fact(work_item_id,fact_version,task_id,task_revision,from_state,to_state,wait_kind,wait_ref,candidate_id,run_id,assignment_id,evidence_ref,observed_at,producer_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run('wi-f1b', 1, 't1', 1, null, 'runnable', null, null, null, null, null, 'fixture:wi-f1b:1', F1B_NOW, 'fixture');
  db.prepare("INSERT INTO w2f_work_item_fact(work_item_id,fact_version,task_id,task_revision,from_state,to_state,wait_kind,wait_ref,candidate_id,run_id,assignment_id,evidence_ref,observed_at,producer_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run('wi-f1b', 2, 't1', 1, 'runnable', 'waiting', 'assignment', 'asg-f1b', null, null, 'asg-f1b', 'fixture:wi-f1b:2', F1B_NOW, 'fixture');
  // A router chat activity for the service Router delivery path.
  repo.configureServiceBudget({
    spaceId,
    expected: { input_tokens: 1, output_tokens: 1, tool_calls: 1 },
    allocations: { input_tokens: 10_000, output_tokens: 10_000, tool_calls: 1_000 },
    authorizationRefs: { input_tokens: 'auth:input', output_tokens: 'auth:output', tool_calls: 'auth:tool' },
  });
  // The seeded attempt has an empty snapshot; a real routing start carries the trusted actor.
  db.prepare('UPDATE batch_attempt SET snapshot_json=? WHERE id=?')
    .run(JSON.stringify({ spaceId, actor: { kind: 'router', id: `router:${spaceId}` }, expected: { policyVersion: 1, scopeVersion: 1 } }), 'ba1');
  // The seeded task accounts are small; a multi-turn Worker needs headroom while keeping the W2-C
  // invariant (spent + reserved <= allocated) untouched.
  db.prepare("UPDATE budget_account SET allocated=100000 WHERE owner_id='t1'").run();
  createActivityWithPolicy(db, {
    id: 'act-chat-f1b', spaceId, threadId, kind: 'router_chat', policyVersion: 1, ownerEpoch: 0,
    sourceRef: 'fixture:f1b-chat', deadlineAt: F1B_DEADLINE, createdAt: F1B_NOW,
  }, buildServicePolicySnapshot({
    spaceId, activityId: 'act-chat-f1b', activityKind: 'router_chat', policyVersion: 1,
    modelProfileId: 'mock-router', modelProfileVersion: 1, maxServiceRequests: 8,
    deadlineAt: F1B_DEADLINE, authorityRef: 'authority:f1b-chat',
  }));
  // A routing activity, kept for the router identity check in F1B-08.
  createActivityWithPolicy(db, {
    id: 'act-routing-f1b', spaceId, threadId, kind: 'router_routing', policyVersion: 1, ownerEpoch: 0,
    sourceRef: JSON.stringify({ schemaVersion: 'pisa.routing-source.v1', spaceId, batchId: 'rb1', attemptId: 'ba1', coreRunId: 'core-f1b-router', ownerEpoch: 0 }),
    deadlineAt: F1B_DEADLINE, createdAt: F1B_NOW,
  }, buildServicePolicySnapshot({
    spaceId, activityId: 'act-routing-f1b', activityKind: 'router_routing', policyVersion: 1,
    modelProfileId: 'mock-router', modelProfileVersion: 1, maxServiceRequests: 8,
    deadlineAt: F1B_DEADLINE, authorityRef: 'authority:f1b-routing',
  }));
  return {
    dir, dbPath: p.v10, db, clock, repo, e010, facts, harness, spaceId, threadId,
    taskId: 't1', assignmentId: 'asg-f1b', workItemId: 'wi-f1b', questionId: 'q1',
    chatActivityId: 'act-chat-f1b', routingActivityId: 'act-routing-f1b',
    rootDir: join(dir, 'host-root'),
  };
}

export function f1bPaths(dir: string) { return paths(dir); }
export { freshFile };
