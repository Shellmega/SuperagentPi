/** F1d fixture: legal non-empty v9 database, router/chat/task bindings and a trusted Task lease. */
import { rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ManualClock } from '../../packages/contracts/clock.ts';
import { E009Repository } from '../../packages/contracts/sql/e009-repository.ts';
import { buildV8Fixture, fixtureClock, open, paths, upgrade } from './e009-fixture.ts';
import { buildServicePolicySnapshot, createActivityWithPolicy } from '../../packages/runner-v2/policy.ts';
import type { ActivityInput } from '../../packages/runner-v2/policy.ts';
import { IMPL_ROOT } from './env.ts';

export const F1D_NOW = '2026-11-03T03:30:00.000Z';
export const F1D_DEADLINE = '2026-11-04T03:30:00.000Z';
export const WORKSPACE_ROOT = resolve(IMPL_ROOT, '..', '..');
export const POLICY_SCHEMA_PATH = join(IMPL_ROOT, 'packages/runner-v2/service-policy-snapshot.schema.json');
export const F1D_CHILD_ENTRY_PATH = join(IMPL_ROOT, 'packages/runtime-v2/child-entry-f1d.ts');

export interface F1dFixture {
  readonly dir: string;
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly clock: ManualClock;
  readonly repo: E009Repository;
  readonly spaceId: string;
  readonly threadId: string;
  readonly batchId: string;
  readonly attemptId: string;
  readonly routingActivityId: string;
  readonly chatActivityId: string;
  readonly taskId: string;
  readonly assignmentId: string;
  readonly rootDir: string;
}

export interface ActivityOptions {
  readonly kind: 'router_chat' | 'router_routing' | 'channel_observation' | 'design_consultation';
  readonly maxServiceRequests?: number;
  readonly ownerEpoch?: number;
  readonly withPolicy?: boolean;
  readonly spaceId?: string;
  readonly threadId?: string;
  readonly sourceRef?: string;
  readonly modelProfileId?: string;
  readonly deadlineAt?: string;
}

export function createF1dFixture(dir: string): F1dFixture {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const p = paths(dir);
  buildV8Fixture(p.v8);
  upgrade(p.v8);
  const db = open(p.v8);
  const clock = fixtureClock();
  const repo = new E009Repository(db, clock);
  const spaceId = 'sp1';
  const router = repo.ensureRouterThread(spaceId);
  const batchId = 'rb-f1d';
  const attemptId = 'ba-f1d';
  db.prepare('INSERT INTO router_batch(id,space_id,policy_version,created_at,closed_at) VALUES(?,?,?,?,?)')
    .run(batchId, spaceId, 1, F1D_NOW, null);
  db.prepare('INSERT INTO batch_attempt(id,batch_id,attempt_seq,snapshot_json,snapshot_digest,opened_at,closed_at,owner_run_id,owner_epoch) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(attemptId, batchId, 3,
      JSON.stringify({ spaceId, actor: { kind: 'router', id: `router:${spaceId}` }, expected: { policyVersion: 1, scopeVersion: 1 } }),
      'a'.repeat(64), F1D_NOW, null, null, 0);
  repo.configureServiceBudget({
    spaceId,
    expected: { input_tokens: 1, output_tokens: 1, tool_calls: 1 },
    allocations: { input_tokens: 10_000, output_tokens: 10_000, tool_calls: 1_000 },
    authorizationRefs: { input_tokens: 'auth:input', output_tokens: 'auth:output', tool_calls: 'auth:tool' },
  });
  const routingSource = routingSourceRef({ spaceId, batchId, attemptId, coreRunId: 'core-f1d', ownerEpoch: 0 });
  createActivityWithPolicy(db, {
    id: 'act-route', spaceId, threadId: router.threadId, kind: 'router_routing', policyVersion: 1,
    ownerEpoch: 0, sourceRef: routingSource, deadlineAt: F1D_DEADLINE, createdAt: F1D_NOW,
  }, buildServicePolicySnapshot({
    spaceId, activityId: 'act-route', activityKind: 'router_routing', policyVersion: 1,
    modelProfileId: 'mock-router', modelProfileVersion: 1, maxServiceRequests: 8,
    deadlineAt: F1D_DEADLINE, authorityRef: 'authority:f1d-route',
  }));
  createActivityWithPolicy(db, {
    id: 'act-chat', spaceId, threadId: router.threadId, kind: 'router_chat', policyVersion: 1,
    ownerEpoch: 0, sourceRef: 'fixture:chat', deadlineAt: F1D_DEADLINE, createdAt: F1D_NOW,
  }, buildServicePolicySnapshot({
    spaceId, activityId: 'act-chat', activityKind: 'router_chat', policyVersion: 1,
    modelProfileId: 'mock-router', modelProfileVersion: 1, maxServiceRequests: 8,
    deadlineAt: F1D_DEADLINE, authorityRef: 'authority:f1d-chat',
  }));
  // A registered assignment lease makes the Task path a trusted fixture, not a fabricated grant.
  db.prepare('INSERT INTO assignment(id,task_id,run_id,session_id,owner,lease_epoch,lease_until,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('as-f1d', 't1', 'core-task-f1d', 'session-task-f1d', 'owner:fixture', 0, F1D_DEADLINE, 'active', F1D_NOW);
  return {
    dir, dbPath: p.v8, db, clock, repo, spaceId, threadId: router.threadId,
    batchId, attemptId, routingActivityId: 'act-route', chatActivityId: 'act-chat',
    taskId: 't1', assignmentId: 'as-f1d', rootDir: join(dir, 'host-root'),
  };
}

export function routingSourceRef(input: {
  readonly spaceId: string; readonly batchId: string; readonly attemptId: string;
  readonly coreRunId: string; readonly ownerEpoch: number;
}): string {
  return JSON.stringify({
    schemaVersion: 'pisa.routing-source.v1',
    spaceId: input.spaceId, batchId: input.batchId, attemptId: input.attemptId,
    coreRunId: input.coreRunId, ownerEpoch: input.ownerEpoch,
  });
}

export function addActivity(fixture: F1dFixture, id: string, options: ActivityOptions): string {
  const spaceId = options.spaceId ?? fixture.spaceId;
  const threadId = options.threadId ?? fixture.threadId;
  const modelProfileId = options.modelProfileId ?? 'mock-router';
  const deadlineAt = options.deadlineAt ?? F1D_DEADLINE;
  const input: ActivityInput = {
    id, spaceId, threadId, kind: options.kind, policyVersion: 1, ownerEpoch: options.ownerEpoch ?? 0,
    sourceRef: options.sourceRef ?? `fixture:${id}`, deadlineAt, createdAt: F1D_NOW,
  };
  if (options.withPolicy === false) {
    fixture.db.prepare(
      'INSERT INTO service_activity(id,space_id,thread_id,kind,policy_version,owner_epoch,source_ref,related_task_id,deadline_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(id, spaceId, threadId, options.kind, 1, options.ownerEpoch ?? 0, input.sourceRef, null, deadlineAt, F1D_NOW);
    return id;
  }
  createActivityWithPolicy(fixture.db, input, buildServicePolicySnapshot({
    spaceId, activityId: id, activityKind: options.kind, policyVersion: 1, modelProfileId,
    modelProfileVersion: 1, maxServiceRequests: options.maxServiceRequests ?? 8,
    deadlineAt, authorityRef: `authority:${id}`,
  }));
  return id;
}

export function coreStart(fixture: F1dFixture, runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: 'pisa.runner.v2',
    runNamespace: 'core',
    runId,
    spaceId: fixture.spaceId,
    role: 'router',
    modelProfileId: 'mock-router',
    modelProfileVersion: 1,
    historyMode: 'fresh',
    expected: { policyVersion: 1, scopeVersion: 1 },
    binding: { kind: 'router', batchId: fixture.batchId, attemptId: fixture.attemptId, ownerEpoch: 0 },
    budgetBinding: { kind: 'service', activityId: fixture.routingActivityId },
    tools: ['task_get', 'thread_read'],
    ...overrides,
  };
}

export function serviceStart(fixture: F1dFixture, runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: 'pisa.runner.v2',
    runNamespace: 'service',
    runId,
    spaceId: fixture.spaceId,
    role: 'router',
    modelProfileId: 'mock-router',
    modelProfileVersion: 1,
    historyMode: 'fresh',
    expected: { policyVersion: 1, scopeVersion: 1 },
    binding: { kind: 'service', activityId: fixture.chatActivityId, ownerEpoch: 0, activityKind: 'router_chat' },
    budgetBinding: { kind: 'service', activityId: fixture.chatActivityId },
    tools: ['task_get', 'thread_read'],
    ...overrides,
  };
}

/** The trusted start claims the attempt for this run; the gateway refuses a run that does not own it. */
export function claimAttempt(fixture: F1dFixture, runId: string, ownerEpoch = 0): void {
  fixture.db.prepare('UPDATE batch_attempt SET owner_run_id=?, owner_epoch=? WHERE id=?')
    .run(runId, ownerEpoch, fixture.attemptId);
}

export function row(db: DatabaseSync, sql: string, ...args: unknown[]): Record<string, unknown> | undefined {
  return db.prepare(sql).get(...args as never[]) as Record<string, unknown> | undefined;
}

export function rows(db: DatabaseSync, sql: string, ...args: unknown[]): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...args as never[]) as Array<Record<string, unknown>>;
}

export function count(db: DatabaseSync, table: string, where = '1=1', ...args: unknown[]): number {
  return Number((row(db, `SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`, ...args) as { c: number }).c);
}

export function drainBudget(fixture: F1dFixture, spaceId = fixture.spaceId): { input_tokens: number; output_tokens: number; tool_calls: number } {
  fixture.repo.configureServiceBudget({
    spaceId,
    expected: { input_tokens: Number(row(fixture.db, 'SELECT revision FROM space_service_account WHERE space_id=? AND unit=?', spaceId, 'input_tokens')?.revision), output_tokens: Number(row(fixture.db, 'SELECT revision FROM space_service_account WHERE space_id=? AND unit=?', spaceId, 'output_tokens')?.revision), tool_calls: Number(row(fixture.db, 'SELECT revision FROM space_service_account WHERE space_id=? AND unit=?', spaceId, 'tool_calls')?.revision) },
    allocations: { input_tokens: 0, output_tokens: 0, tool_calls: 0 },
    authorizationRefs: { input_tokens: 'auth:drain-input', output_tokens: 'auth:drain-output', tool_calls: 'auth:drain-tool' },
  });
  return { input_tokens: 0, output_tokens: 0, tool_calls: 0 };
}
