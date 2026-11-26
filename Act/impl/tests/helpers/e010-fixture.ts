/** E010 fixture: non-empty reviewed v9 database upgraded to v10, plus trusted host port doubles.
 * Synthetic rows here are trusted test facts only; they do not promote any production gate. */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ManualClock } from '../../packages/contracts/clock.ts';
import { openDatabase } from '../../packages/contracts/sql/migrate.ts';
import { applySchemaV9 } from '../../packages/contracts/sql/migrate-v9.ts';
import { applySchemaV10 } from '../../packages/contracts/sql/migrate-v10.ts';
import { E010Repository, digest } from '../../packages/contracts/sql/e010-repository.ts';
import type {
  AuthenticatedActor, AuthorizeInput, LegacyArchiveInput, ProducerInput, TrustedPorts,
} from '../../packages/contracts/sql/e010-repository.ts';
import { buildV8Fixture, fixtureClock, fresh } from './e009-fixture.ts';

export const NOW = '2026-11-03T03:30:00.000Z';
export const DEADLINE = '2026-11-04T03:30:00.000Z';
export const ACTOR = 'u1';
export const hex = (char: string): string => char.repeat(64);

export interface FixturePaths {
  readonly dir: string;
  readonly v9: string;
  readonly v10: string;
  readonly backup: string;
  readonly restored: string;
  readonly failed: string;
}
export function paths(dir: string): FixturePaths {
  return {
    dir, v9: join(dir, 'fixture-v9.sqlite'), v10: join(dir, 'fixture-v10.sqlite'), backup: join(dir, 'backup-v9.sqlite'),
    restored: join(dir, 'restored-v10.sqlite'), failed: join(dir, 'failed-v10.sqlite'),
  };
}

export function buildV9(file: string): { version: number; diagnostics: number } {
  buildV8Fixture(file);
  const db = openDatabase(file);
  try {
    const result = applySchemaV9(db, { clock: fixtureClock() });
    return { version: result.version, diagnostics: result.diagnosticExecutions };
  } finally { db.close(); }
}

export function upgradeV10(file: string): { version: number; diagnostics: number; files: ReadonlyArray<{ file: string; phase: string; statements: number }>; inserted: number } {
  const db = openDatabase(file);
  try {
    const result = applySchemaV10(db, { clock: fixtureClock() });
    return { version: result.version, diagnostics: result.diagnosticExecutions, files: result.diagnosticFiles, inserted: result.migrationRecordsInserted };
  } finally { db.close(); }
}

/** Adds worker assignment / work items / job / question / artifacts / policy idempotency row. */
export function seedE010(file: string): void {
  const db = openDatabase(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const run = (sql: string, ...args: unknown[]): void => { db.prepare(sql).run(...args as never[]); };
    run("INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)", 'art-in1', hex('b'), 'text/plain', 1, NOW);
    run("INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)", 'art-in2', hex('c'), 'text/plain', 1, NOW);
    run("INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)", 'art-ev-delivery', hex('d'), 'application/json', 1, NOW);
    run("INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)", 'art-ev-runner', hex('e'), 'application/json', 1, NOW);
    run("INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)", 'art-ev-job', hex('a'), 'application/json', 1, NOW);
    run("INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)", 'art-ev-adopt', hex('9'), 'application/json', 1, NOW);
    run("INSERT INTO assignment(id,task_id,run_id,session_id,owner,lease_epoch,lease_until,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      'asg1', 't1', 'run-w1', 'sess-w1', 'u1', 1, '2026-11-05T00:00:00.000Z', 'active', NOW);
    run("INSERT INTO w2f_run(id,space_id,task_id,role,protocol,binding_kind,batch_id,attempt_id,owner_epoch,assignment_id,lease_epoch,pid,process_created_at,boot_id,handshake_nonce,session_id,state,state_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      'run-w1', 'sp1', 't1', 'worker', 'pi.v2', 'assignment', null, null, null, 'asg1', 1, 4321, NOW, 'boot-w1', 'nonce-w1', 'sess-w1', 'starting', 0, NOW, NOW);
    run("INSERT INTO w2f_run_fact(run_id,fact_version,from_state,to_state,evidence_kind,evidence_ref,observed_at,producer_id) VALUES(?,?,?,?,?,?,?,?)",
      'run-w1', 1, 'starting', 'ready', 'handshake_ready', 'fixture:run-w1:ready', NOW, 'fixture');
    run("INSERT INTO w2f_work_item_fact(work_item_id,fact_version,task_id,task_revision,from_state,to_state,wait_kind,wait_ref,candidate_id,run_id,assignment_id,evidence_ref,observed_at,producer_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      'wi1', 1, 't1', 1, null, 'runnable', null, null, null, null, null, 'fixture:wi1:1', NOW, 'fixture');
    run("INSERT INTO w2f_work_item_fact(work_item_id,fact_version,task_id,task_revision,from_state,to_state,wait_kind,wait_ref,candidate_id,run_id,assignment_id,evidence_ref,observed_at,producer_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      'wi1', 2, 't1', 1, 'runnable', 'running', null, null, null, 'run-w1', 'asg1', 'fixture:wi1:2', NOW, 'fixture');
    run("INSERT INTO job(id,request_id,task_id,run_id,lease_epoch,state,deadline_at,result_ref,state_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      'job1', 'req-job1', 't1', 'run-w1', 1, 'RUNNING', DEADLINE, null, 1, NOW);
    run("INSERT INTO w2f_question(id,task_id,task_revision,thread_id,origin_event_id,origin_run_id,question_digest,question_ref,required,status,status_version,evidence_ref,created_at,closed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      'q1', 't1', 1, 'th1', null, null, hex('3'), 'question:q1', 1, 'open', 0, null, NOW, null);
    run("INSERT INTO w2f_question(id,task_id,task_revision,thread_id,origin_event_id,origin_run_id,question_digest,question_ref,required,status,status_version,evidence_ref,created_at,closed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      'q-old', 't1', 1, 'th1', null, null, hex('4'), 'question:q-old', 1, 'open', 0, null, NOW, null);
    run("INSERT INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)",
      'w2b:policy:sp1:1', hex('8'), stableJson({ scopeVersion: 1 }), NOW);
    db.exec('COMMIT');
  } finally { db.close(); }
}

function stableJson(value: unknown): string {
  const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map(k => [k, sort((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sort(value));
}

export function buildV10(file: string): void {
  buildV9(file);
  const db = openDatabase(file);
  try { applySchemaV10(db, { clock: fixtureClock() }); } finally { db.close(); }
  seedE010(file);
}

/* ------------------------------------------------------------- trusted ports ---- */

export interface PortOptions {
  actorId?: string;
  actorKind?: 'human' | 'router';
  scopeVersion?: number;
  allowed?: boolean;
  denyActions?: string[];
  denySpaceIds?: string[];
  denyTaskIds?: string[];
  producerAllowed?: boolean;
  denyProducers?: string[];
  asyncAuthenticate?: boolean;
  asyncAuthorize?: boolean;
  asyncProducer?: boolean;
  asyncArchive?: boolean;
  scopeVersionSequence?: number[];
  archive?: ((input: LegacyArchiveInput) => void) | null;
}
export interface PortHarness {
  options: PortOptions;
  calls: { authenticate: number; authorize: number; producer: number; archive: number };
  authorizeInputs: AuthorizeInput[];
  producerInputs: ProducerInput[];
  archiveInputs: LegacyArchiveInput[];
}
export function portHarness(options: PortOptions = {}): PortHarness {
  return {
    options: { actorId: ACTOR, actorKind: 'human', scopeVersion: 1, allowed: true, producerAllowed: true, ...options },
    calls: { authenticate: 0, authorize: 0, producer: 0, archive: 0 },
    authorizeInputs: [], producerInputs: [], archiveInputs: [],
  };
}
export function portsFor(harness: PortHarness): TrustedPorts {
  let scopeCursor = 0;
  const scopeVersion = (): number => {
    const sequence = harness.options.scopeVersionSequence;
    if (!sequence || sequence.length === 0) return harness.options.scopeVersion ?? 1;
    return sequence[Math.min(scopeCursor++, sequence.length - 1)]!;
  };
  const ports: TrustedPorts = {
    authenticate() {
      harness.calls.authenticate += 1;
      const actor: AuthenticatedActor = { kind: harness.options.actorKind === 'router' ? 'router' as never : 'human', id: harness.options.actorId ?? ACTOR };
      return harness.options.asyncAuthenticate ? (async () => actor)() as never : actor;
    },
    authorize(input) {
      harness.calls.authorize += 1;
      harness.authorizeInputs.push(input);
      const denied = harness.options.allowed === false
        || (harness.options.denyActions ?? []).includes(input.action)
        || (harness.options.denySpaceIds ?? []).includes(input.spaceId)
        || (harness.options.denyTaskIds ?? []).includes(taskIdOf(input.target));
      const proof = { allowed: !denied, scopeVersion: scopeVersion() };
      return harness.options.asyncAuthorize ? (async () => proof)() as never : proof;
    },
    authorizeProducer(input) {
      harness.calls.producer += 1;
      harness.producerInputs.push(input);
      const denied = harness.options.producerAllowed === false || (harness.options.denyProducers ?? []).includes(input.producer);
      const proof = { allowed: !denied, scopeVersion: harness.options.scopeVersion ?? 1 };
      return harness.options.asyncProducer ? (async () => proof)() as never : proof;
    },
    legacyArchive(input) {
      harness.calls.archive += 1;
      harness.archiveInputs.push(input);
      if (harness.options.asyncArchive) return (async () => undefined)() as never;
      if (typeof harness.options.archive === 'function') harness.options.archive(input);
      return undefined;
    },
  };
  return ports;
}
function taskIdOf(target: unknown): string {
  const value = target as { taskId?: unknown } | null;
  return value && typeof value.taskId === 'string' ? value.taskId : '';
}

/* ------------------------------------------------------------------ fixture ---- */

export interface Fixture {
  readonly dir: string;
  readonly path: string;
  readonly clock: ManualClock;
  readonly harness: PortHarness;
  readonly repo: E010Repository;
  db(): DatabaseSync;
  seedOptions(digestValue: string): void;
  close(): void;
  reopen(): E010Repository;
}
export function fixture(dir: string, options: PortOptions = {}): Fixture {
  const p = paths(dir);
  mkdirSync(dirname(p.v10), { recursive: true });
  fresh(p.v10);
  buildV10(p.v10);
  const clock = new ManualClock(Date.parse(NOW));
  const harness = portHarness(options);
  let db = openDatabase(p.v10);
  let repo = new E010Repository(db, clock, portsFor(harness));
  return {
    dir, path: p.v10, clock, harness,
    get repo() { return repo; },
    db: () => db,
    seedOptions(digestValue: string) {
      db.prepare("INSERT INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)").run('art-opts', digestValue, 'application/json', 1, NOW);
    },
    close() { db.close(); },
    reopen() { db.close(); db = openDatabase(p.v10); repo = new E010Repository(db, clock, portsFor(harness)); return repo; },
  };
}

export const optionsDigest = (options: readonly { id: string; label: string }[]): string => digest(options);

export function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
}
export function snapshot(db: DatabaseSync, tables = tableNames(db)): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) out[table] = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as unknown[];
  return out;
}
export function digestSnapshot(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export const BUSINESS_TABLES = [
  'task', 'assignment', 'job', 'w2f_run', 'w2f_work_item_fact', 'w2f_question', 'w2f_answer',
  'control_target', 'input_submission', 'input_context_ref', 'control_intent', 'control_policy_fact',
  'control_receipt', 'control_effect_fact', 'api_operation', 'api_operation_receipt', 'operation_effect_set',
  'operation_effect_item', 'operation_effect_fact', 'space_view_event', 'event', 'command', 'command_item',
  'question_option_set', 'question_answer_request', 'reservation', 'budget_account',
] as const;
export function businessSnapshot(db: DatabaseSync): Record<string, unknown[]> {
  return snapshot(db, [...BUSINESS_TABLES]);
}

/** Deterministic request fixtures. */
export function messageRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'pisa.input.v2', kind: 'message', requestId: 'req-1', spaceId: 'sp1', text: 'hello router',
    attachmentRefs: [], mode: 'append', target: { kind: 'router' },
    expected: { policyVersion: 1, scopeVersion: 1 }, ...overrides,
  };
}
export function workerRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return messageRequest({
    requestId: 'req-w1', text: 'hello worker',
    target: { kind: 'worker', taskId: 't1', workItemId: 'wi1', assignmentId: 'asg1', leaseEpoch: 1 },
    expected: { policyVersion: 1, scopeVersion: 1, taskRevision: 1 }, ...overrides,
  });
}
export function controlRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'pisa.control.v1', requestId: 'req-c1', spaceId: 'sp1', kind: 'pause',
    target: { kind: 'task', taskId: 't1' },
    expected: { policyVersion: 1, scopeVersion: 1, taskRevision: 1, controlVersion: 0 }, ...overrides,
  };
}
export function answerRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'pisa.input.v2', kind: 'question_answer', requestId: 'req-a1', spaceId: 'sp1',
    questionId: 'q1', answerMode: 'current', text: 'answer text',
    expected: { policyVersion: 1, scopeVersion: 1, taskRevision: 1, questionStatusVersion: 0 }, ...overrides,
  };
}
