/**
 * Host-only persistence ports for supervised runs. The business database has exactly one
 * writer (the host process); the child never receives this module or a database handle.
 * Every state change goes through the frozen 007/009 triggers: starting/version 0 first,
 * ready only together with the observed process identity, and append-only facts afterwards.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { atomic } from '../contracts/sql/migrate.ts';
import { mapSqliteErrorV9 } from '../contracts/sql/e009-sqlite-errors.ts';
import { sqliteErrorToAppError } from '../contracts/sql/sqlite-errors.ts';
import { parseRunKey, runKeyId } from '../contracts/sql/e009-runkey.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import type { ExecutionSlotDomain, ExecutionSlotLimits } from '../control-v2/execution-slots.ts';
import { ExecutionSlots } from '../control-v2/execution-slots.ts';
import type { RunnerStart } from './contract.ts';

export interface RunSlot {
  readonly key: RunKey;
  readonly keyId: string;
  readonly table: 'w2f_run' | 'service_run';
  readonly state: string;
  readonly version: number;
  readonly ownerEpoch: number | null;
  readonly pid: number | null;
}

export interface CoreRunRow extends RunSlot {
  readonly id: string;
  readonly spaceId: string;
  readonly attemptId: string | null;
  readonly batchId: string | null;
  readonly role: string;
  readonly state: string;
  readonly stateVersion: number;
  readonly pid: number | null;
  readonly processCreatedAt: string | null;
  readonly bootId: string | null;
  readonly handshakeNonce: string | null;
  readonly sessionId: string | null;
}

export interface ServiceRunRow extends RunSlot {
  readonly id: string;
  readonly activityId: string;
  readonly spaceId: string;
  readonly ownerEpoch: number;
  readonly sessionId: string | null;
  readonly pid: number | null;
  readonly processCreatedAt: string | null;
  readonly bootId: string | null;
  readonly handshakeNonce: string | null;
}

export interface ObservedIdentity {
  readonly pid: number;
  readonly processCreatedAt: string;
  readonly bootId: string;
  readonly handshakeNonce: string;
}

/** Result of preparing a service Router replacement on its durable activity. */
export interface ServiceRestart {
  readonly activityId: string;
  readonly previousEpoch: number;
  readonly ownerEpoch: number;
  /** False only for the very first run of an activity (the epoch was not moved). */
  readonly replaced: boolean;
  /** Prior runs on this activity, all proven `stopped` before a replacement is admitted. */
  readonly runs: number;
}

export interface TransactionTrace {
  readonly name: string;
  readonly statements: readonly string[];
  readonly committed: boolean;
}

export interface RunStoreOptions {
  /**
   * D4 execution slots per persistent run domain (Worker/Reviewer share the first, Router has the
   * second). `undefined`/`null` keeps the legacy composition unchanged: no capacity gate is
   * installed. The production composition (`api-v2/main.ts`) passes
   * `DEFAULT_EXECUTION_SLOT_LIMITS` (4 Worker/Reviewer + 1 Router) explicitly, and that actual
   * value is recorded in evidence.
   */
  readonly slots?: Partial<ExecutionSlotLimits> | null;
  /**
   * Persistent run domain identity (`dbKey` + `runRoot`). The RunHost composition passes its run
   * root; admission counts the whole domain, not a single Space.
   */
  readonly domain?: Partial<ExecutionSlotDomain> | null;
}

interface AttemptRow {
  id: string;
  batch_id: string;
  space_id: string;
  owner_run_id: string | null;
  owner_epoch: number;
  batch_closed: string | null;
  attempt_closed: string | null;
  snapshot_json: string;
}

const CORE_STATES = ['starting', 'ready', 'stopping', 'unknown'] as const;
const FACT_EVIDENCE = ['handshake_ready', 'exit_observed', 'stop_requested', 'supervision_lost', 'reconciled_alive', 'reconciled_dead'] as const;
function assertEvidence(kind: string): asserts kind is (typeof FACT_EVIDENCE)[number] {
  if (!(FACT_EVIDENCE as readonly string[]).includes(kind)) throw new AppError('E_VALIDATION', 'Invalid fact evidence kind', { details: { kind } });
}

export class RunStore {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #slots: ExecutionSlots;
  /** False for "legacy low-level composition" callers that never opted into D4 capacity. */
  readonly #slotsEnabled: boolean;
  readonly traces: TransactionTrace[] = [];
  #trace: { name: string; statements: string[] } | null = null;

  constructor(db: DatabaseSync, clock: Clock, options: RunStoreOptions = {}) {
    this.#db = db;
    this.#clock = clock;
    // D4: the 4+1 execution slots are a durable, domain-wide property of the run facts (shared
    // database + run root). The gate is installed only for an explicit production configuration;
    // existing low-level fixture hosts (F1a/F1b/F1d, and ControlHost without `slots`) keep their
    // previous behaviour. The census surface below is available either way.
    this.#slots = new ExecutionSlots({ db, limits: options.slots, domain: options.domain ?? null });
    this.#slotsEnabled = options.slots !== undefined && options.slots !== null;
  }

  /** Read/admission facade for evidence and recovery; it never frees a slot by itself. */
  get slots(): ExecutionSlots { return this.#slots; }

  /** Persistent run domain this store admits against. */
  get domain(): ExecutionSlotDomain { return this.#slots.domain; }

  /** True only when this store was constructed with an explicit D4 capacity configuration. */
  get slotsEnabled(): boolean { return this.#slotsEnabled; }

  #admit(spaceId: string, kind: 'worker' | 'router', runId: string, slotKey?: string): void {
    if (!this.#slotsEnabled) return;
    this.#slots.assertAvailable(spaceId, kind, runId, slotKey);
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString();
  }

  #record(statement: string): void {
    if (this.#trace !== null) this.#trace.statements.push(statement);
  }

  #transaction<T>(name: string, body: () => T): T {
    if (this.#trace !== null) throw new AppError('E_INTERNAL', 'Nested run transaction', { details: { name } });
    this.#trace = { name, statements: [] };
    const active = this.#trace;
    let result: T;
    try {
      result = atomic(this.#db, (() => body()) as never) as unknown as T;
      this.traces.push({ name, statements: [...active.statements], committed: true });
      return result;
    } catch (error) {
      this.traces.push({ name, statements: [...active.statements], committed: false });
      const mapped = sqliteErrorToAppError(error);
      const cause = (mapped as { cause?: unknown }).cause;
      if (cause instanceof Error && mapped.code === 'E_INTERNAL') {
        throw new AppError(mapped.code, mapped.message, {
          details: { ...(mapped.details ?? {}), reason: cause.message.slice(0, 160), transaction: name },
          cause: mapped,
        });
      }
      throw mapped;
    } finally {
      this.#trace = null;
    }
  }

  /* ---------------------------------------------------------------- core ---- */

  assertCoreAttempt(start: Extract<RunnerStart, { runNamespace: 'core'; role: 'router' }>): AttemptRow {
    const row = this.#db.prepare(
      `SELECT a.id, a.batch_id, a.owner_run_id, a.owner_epoch, a.snapshot_json, a.closed_at AS attempt_closed,
              b.space_id, b.closed_at AS batch_closed
         FROM batch_attempt a JOIN router_batch b ON b.id=a.batch_id WHERE a.id=?`,
    ).get(start.binding.attemptId) as AttemptRow | undefined;
    if (!row) {
      throw new AppError('E_STALE_ATTEMPT', 'Attempt is not registered', { details: { attemptId: start.binding.attemptId, sdkStarted: false } });
    }
    if (row.batch_id !== start.binding.batchId) {
      throw new AppError('E_STALE_ATTEMPT', 'Attempt does not belong to the batch', {
        details: { attemptId: row.id, expectedBatch: start.binding.batchId, actualBatch: row.batch_id, sdkStarted: false },
      });
    }
    if (row.batch_closed !== null || row.attempt_closed !== null) {
      throw new AppError('E_STALE_ATTEMPT', 'Batch or attempt is closed', {
        details: { attemptId: row.id, batchClosed: row.batch_closed !== null, attemptClosed: row.attempt_closed !== null, sdkStarted: false },
      });
    }
    if (row.space_id !== start.spaceId) {
      throw new AppError('E_FORBIDDEN', 'Run Space does not own the attempt', { details: { spaceId: start.spaceId, attemptSpace: row.space_id, sdkStarted: false } });
    }
    if (Number(row.owner_epoch) !== start.binding.ownerEpoch) {
      throw new AppError('E_STALE_EPOCH', 'Attempt owner epoch moved', {
        details: { attemptId: row.id, expected: start.binding.ownerEpoch, actual: Number(row.owner_epoch), sdkStarted: false },
      });
    }
    if (row.owner_run_id !== null && row.owner_run_id !== start.runId) {
      throw new AppError('E_STALE_ATTEMPT', 'Attempt is owned by another run', { details: { attemptId: row.id, ownerRunId: row.owner_run_id, sdkStarted: false } });
    }
    return row;
  }

  coreSlot(key: RunKey): RunSlot {
    const parsed = parseRunKey(key);
    if (parsed.runNamespace !== 'core') throw new AppError('E_VALIDATION', 'core slot requires the core namespace');
    const row = this.#db.prepare('SELECT id, state, state_version, owner_epoch, pid FROM w2f_run WHERE id=?').get(parsed.runId) as
      | { id: string; state: string; state_version: number; owner_epoch: number | null; pid: number | null }
      | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Core run is not registered', { details: { runId: parsed.runId } });
    return { key: parsed, keyId: runKeyId(parsed), table: 'w2f_run', state: row.state, version: Number(row.state_version), ownerEpoch: row.owner_epoch === null ? null : Number(row.owner_epoch), pid: row.pid === null ? null : Number(row.pid) };
  }

  insertCoreStarting(start: Extract<RunnerStart, { runNamespace: 'core'; role: 'router' }>, protocol: string): void {
    const createdAt = this.#now();
    this.#transaction('core.starting', () => {
      const existing = this.#db.prepare('SELECT state FROM w2f_run WHERE id=?').get(start.runId) as { state?: string } | undefined;
      if (existing) {
        throw new AppError(existing.state === 'stopped' ? 'E_IDEMPOTENCY_CONFLICT' : 'E_STALE_EPOCH', 'Core run id is already registered', {
          details: { runId: start.runId, state: existing.state, sdkStarted: false },
        });
      }
      // Windows paths are case-insensitive: two run ids that differ only by case would share a
      // directory, so the collision is rejected instead of silently aliasing the run directory.
      const caseTwin = this.#db.prepare('SELECT id FROM w2f_run WHERE lower(id)=lower(?)').get(start.runId) as { id?: string } | undefined;
      if (caseTwin && caseTwin.id !== start.runId) {
        throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Run id collides case-insensitively with another core run', {
          details: { runId: start.runId, existing: caseTwin.id, reason: 'case-insensitive-directory' },
        });
      }
      // D4: the core Router slot is admitted inside this same BEGIN IMMEDIATE transaction, before
      // the starting row exists (only when this store opted into capacity). It is counted per
      // batch-attempt binding, so recovery rows of the same attempt do not consume a second slot.
      this.#admit(start.spaceId, 'router', start.runId, `attempt:${start.binding.batchId}:${start.binding.attemptId}`);
      this.#record('INSERT w2f_run starting/0');
      this.#db.prepare(
        `INSERT INTO w2f_run(id, space_id, task_id, role, protocol, binding_kind, batch_id, attempt_id, owner_epoch,
                             assignment_id, lease_epoch, pid, process_created_at, boot_id, handshake_nonce, session_id,
                             state, state_version, created_at, updated_at)
         VALUES(?,?,NULL,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'starting',0,?,?)`,
      ).run(start.runId, start.spaceId, start.role, protocol, 'router', start.binding.batchId, start.binding.attemptId,
        start.binding.ownerEpoch, createdAt, createdAt);
    });
  }

  /** Identity and the ready fact commit in exactly one BEGIN IMMEDIATE / COMMIT pair. */
  promoteCoreReady(key: RunKey, identity: ObservedIdentity, sessionId: string, evidenceRef: string): { version: number; observedAt: string } {
    const parsed = parseRunKey(key);
    const observedAt = this.#now();
    return this.#transaction('core.ready', () => {
      const current = this.#db.prepare('SELECT state, state_version FROM w2f_run WHERE id=?').get(parsed.runId) as
        | { state: string; state_version: number } | undefined;
      if (!current) throw new AppError('E_NOT_FOUND', 'Core run missing before ready', { details: { runId: parsed.runId } });
      if (current.state !== 'starting' || Number(current.state_version) !== 0) {
        throw new AppError('E_STALE_EPOCH', 'Core run is not in starting/version 0', { details: { runId: parsed.runId, state: current.state, version: Number(current.state_version) } });
      }
      this.#record('UPDATE w2f_run identity');
      this.#db.prepare(
        'UPDATE w2f_run SET pid=?, process_created_at=?, boot_id=?, handshake_nonce=?, session_id=?, updated_at=? WHERE id=? AND state=? AND state_version=0',
      ).run(identity.pid, identity.processCreatedAt, identity.bootId, identity.handshakeNonce, sessionId, observedAt, parsed.runId, 'starting');
      this.#record('INSERT w2f_run_fact handshake_ready');
      this.#db.prepare(
        `INSERT INTO w2f_run_fact(run_id, fact_version, from_state, to_state, evidence_kind, evidence_ref, observed_at, producer_id)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(parsed.runId, 1, 'starting', 'ready', 'handshake_ready', evidenceRef, observedAt, 'f1a.run-host');
      return { version: 1, observedAt };
    });
  }

  appendCoreFact(key: RunKey, toState: 'ready' | 'stopping' | 'stopped' | 'unknown', evidenceKind: string, evidenceRef: string): number {
    const parsed = parseRunKey(key);
    assertEvidence(evidenceKind);
    const observedAt = this.#now();
    return this.#transaction('core.fact:' + toState, () => {
      const row = this.#db.prepare('SELECT state, state_version FROM w2f_run WHERE id=?').get(parsed.runId) as
        | { state: string; state_version: number } | undefined;
      if (!row) throw new AppError('E_NOT_FOUND', 'Core run missing', { details: { runId: parsed.runId } });
      const version = Number(row.state_version) + 1;
      this.#record(`INSERT w2f_run_fact ${row.state}->${toState}`);
      this.#db.prepare(
        `INSERT INTO w2f_run_fact(run_id, fact_version, from_state, to_state, evidence_kind, evidence_ref, observed_at, producer_id)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(parsed.runId, version, row.state, toState, evidenceKind, evidenceRef, observedAt, 'f1a.run-host');
      return version;
    });
  }

  coreRun(key: RunKey): CoreRunRow {
    const parsed = parseRunKey(key);
    const row = this.#db.prepare(
      `SELECT id, space_id, role, binding_kind, batch_id, attempt_id, owner_epoch, pid, process_created_at, boot_id,
              handshake_nonce, session_id, state, state_version FROM w2f_run WHERE id=?`,
    ).get(parsed.runId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Core run is not registered', { details: { runId: parsed.runId } });
    return {
      key: parsed, keyId: runKeyId(parsed), table: 'w2f_run',
      id: String(row.id), spaceId: String(row.space_id), attemptId: row.attempt_id === null ? null : String(row.attempt_id),
      batchId: row.batch_id === null ? null : String(row.batch_id), role: String(row.role), state: String(row.state),
      stateVersion: Number(row.state_version), version: Number(row.state_version),
      ownerEpoch: row.owner_epoch === null ? null : Number(row.owner_epoch),
      pid: row.pid === null ? null : Number(row.pid), processCreatedAt: row.process_created_at === null ? null : String(row.process_created_at),
      bootId: row.boot_id === null ? null : String(row.boot_id), handshakeNonce: row.handshake_nonce === null ? null : String(row.handshake_nonce),
      sessionId: row.session_id === null ? null : String(row.session_id),
    };
  }

  /** Core Router runs only link the routing activity once the run is ready. */
  linkCoreServiceRunAfterReady(coreRunId: string, activityId: string): void {
    const run = this.coreRun({ runNamespace: 'core', runId: coreRunId });
    if (run.state !== 'ready') {
      throw new AppError('E_STALE_EPOCH', 'core_service_run requires a ready core run', { details: { coreRunId, state: run.state } });
    }
    this.#transaction('core.link', () => {
      this.#record('INSERT core_service_run');
      this.#db.prepare('INSERT INTO core_service_run(core_run_id, activity_id) VALUES(?,?)').run(coreRunId, activityId);
    });
  }

  /* ------------------------------------------------------------- service ---- */

  serviceSlot(key: RunKey): RunSlot {
    const parsed = parseRunKey(key);
    if (parsed.runNamespace !== 'service') throw new AppError('E_VALIDATION', 'service slot requires the service namespace');
    const row = this.#db.prepare(
      `SELECT r.id, r.owner_epoch, r.state, r.version, p.pid FROM service_run_current r
         LEFT JOIN service_run_process p ON p.run_id=r.id WHERE r.id=?`,
    ).get(parsed.runId) as { id: string; owner_epoch: number; state: string; version: number; pid: number | null } | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Service run is not registered', { details: { runId: parsed.runId } });
    return { key: parsed, keyId: runKeyId(parsed), table: 'service_run', state: row.state, version: Number(row.version), ownerEpoch: Number(row.owner_epoch), pid: row.pid === null ? null : Number(row.pid) };
  }

  insertServiceStarting(start: Extract<RunnerStart, { runNamespace: 'service' }>, protocol: string): void {
    const createdAt = this.#now();
    const sessionId = `svc-${start.runId}`;
    this.#transaction('service.starting', () => {
      const existing = this.#db.prepare('SELECT id FROM service_run WHERE id=?').get(start.runId);
      if (existing) throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Service run id is already registered', { details: { runId: start.runId, sdkStarted: false } });
      const caseTwin = this.#db.prepare('SELECT id FROM service_run WHERE lower(id)=lower(?)').get(start.runId) as { id?: string } | undefined;
      if (caseTwin && caseTwin.id !== start.runId) {
        throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Run id collides case-insensitively with another service run', {
          details: { runId: start.runId, existing: caseTwin.id, reason: 'case-insensitive-directory' },
        });
      }
      const duplicate = this.#db.prepare('SELECT id FROM service_run WHERE activity_id=? AND owner_epoch=?').get(start.binding.activityId, start.binding.ownerEpoch);
      if (duplicate) throw new AppError('E_STALE_EPOCH', 'Activity epoch is already owned by another run', { details: { activityId: start.binding.activityId, runId: String((duplicate as { id: string }).id) } });
      // D4: service Router runs share the domain-wide Router slot with core Router executions. The
      // admission is inside the same registration transaction; advisor runs are outside both
      // budgets by design.
      if (start.role === 'router') {
        this.#admit(start.spaceId ?? '', 'router', start.runId, `activity:${start.binding.activityId}`);
      }
      this.#record('INSERT service_run starting');
      this.#db.prepare(
        `INSERT INTO service_run(id, activity_id, owner_epoch, session_id, role, model_profile_id, model_profile_version, history_mode, created_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(start.runId, start.binding.activityId, start.binding.ownerEpoch, sessionId, start.role,
        start.modelProfileId, start.modelProfileVersion, 'fresh', createdAt);
      void protocol;
    });
  }

  promoteServiceReady(key: RunKey, identity: ObservedIdentity, evidenceRef: string): { version: number; observedAt: string } {
    const parsed = parseRunKey(key);
    const observedAt = this.#now();
    return this.#transaction('service.ready', () => {
      const current = this.#db.prepare('SELECT state, version FROM service_run_current WHERE id=?').get(parsed.runId) as
        | { state: string; version: number } | undefined;
      if (!current) throw new AppError('E_NOT_FOUND', 'Service run missing before ready', { details: { runId: parsed.runId } });
      if (current.state !== 'starting' || Number(current.version) !== 0) {
        throw new AppError('E_STALE_EPOCH', 'Service run is not in starting/version 0', { details: { runId: parsed.runId, state: current.state } });
      }
      this.#record('INSERT service_run_process');
      this.#db.prepare('INSERT INTO service_run_process(run_id, pid, process_created_at, boot_id, handshake_nonce) VALUES(?,?,?,?,?)')
        .run(parsed.runId, identity.pid, identity.processCreatedAt, identity.bootId, identity.handshakeNonce);
      this.#record('INSERT service_run_fact ready/handshake');
      this.#db.prepare(
        'INSERT INTO service_run_fact(run_id, version, state, evidence_kind, evidence_ref, observed_at) VALUES(?,?,?,?,?,?)',
      ).run(parsed.runId, 1, 'ready', 'handshake', evidenceRef, observedAt);
      return { version: 1, observedAt };
    });
  }

  appendServiceFact(key: RunKey, state: 'ready' | 'stopping' | 'stopped' | 'unknown', evidenceKind: string, evidenceRef: string): number {
    const parsed = parseRunKey(key);
    assertEvidence(evidenceKind);
    // 009 names stop_request/handshake; the host API uses the 007 names. Translate explicitly so
    // neither domain is fed the other's evidence vocabulary.
    const kind = evidenceKind === 'stop_requested' ? 'stop_request' : evidenceKind === 'handshake_ready' ? 'handshake' : evidenceKind;
    const observedAt = this.#now();
    return this.#transaction('service.fact:' + state, () => {
      const row = this.#db.prepare('SELECT COALESCE(MAX(version),0)+1 AS next FROM service_run_fact WHERE run_id=?').get(parsed.runId) as { next: number };
      const version = Number(row.next);
      this.#record(`INSERT service_run_fact ->${state}`);
      this.#db.prepare(
        'INSERT INTO service_run_fact(run_id, version, state, evidence_kind, evidence_ref, observed_at) VALUES(?,?,?,?,?,?)',
      ).run(parsed.runId, version, state, kind, evidenceRef, observedAt);
      return version;
    });
  }

  serviceRun(key: RunKey): ServiceRunRow {
    const parsed = parseRunKey(key);
    const row = this.#db.prepare(
      `SELECT r.id, r.activity_id, r.owner_epoch, r.session_id, r.state, r.version,
              p.pid, p.process_created_at, p.boot_id, p.handshake_nonce,
              a.space_id
         FROM service_run_current r JOIN service_activity a ON a.id=r.activity_id
         LEFT JOIN service_run_process p ON p.run_id=r.id WHERE r.id=?`,
    ).get(parsed.runId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Service run is not registered', { details: { runId: parsed.runId } });
    return {
      key: parsed, keyId: runKeyId(parsed), table: 'service_run', id: String(row.id), activityId: String(row.activity_id),
      spaceId: String(row.space_id), ownerEpoch: Number(row.owner_epoch), sessionId: row.session_id === null ? null : String(row.session_id),
      state: String(row.state), version: Number(row.version), pid: row.pid === null ? null : Number(row.pid),
      processCreatedAt: row.process_created_at === null ? null : String(row.process_created_at),
      bootId: row.boot_id === null ? null : String(row.boot_id),
      handshakeNonce: row.handshake_nonce === null ? null : String(row.handshake_nonce),
    };
  }

  /**
   * Prepare the replacement Router registration for a service activity across a host restart.
   *
   * `recover()` first proves the previous child is gone and appends the frozen run facts. Only when
   * every run on this activity is `stopped` may the durable owner epoch move; the 009 `sa_epoch`
   * trigger re-checks that condition in the same statement, so a live/UNKNOWN previous writer still
   * blocks a second Router. An activity that has never had a run keeps its current epoch (the first
   * start is not a takeover). The replacement run id is chosen by the caller and must be new.
   */
  prepareServiceRestart(activityId: string): ServiceRestart {
    try {
      const activity = this.#db.prepare('SELECT id, kind, owner_epoch FROM service_activity WHERE id=?').get(activityId) as
        | { id: string; kind: string; owner_epoch: number } | undefined;
      if (!activity) throw new AppError('E_NOT_FOUND', 'Service activity not found', { details: { activityId } });
      if (activity.kind === 'router_routing') {
        throw new AppError('E_STALE_EPOCH', 'router_routing activity epochs cannot be bumped; a new activity is required', {
          details: { activityId, kind: activity.kind, sdkStarted: false },
        });
      }
      const runs = this.#db.prepare('SELECT id, state FROM service_run_current WHERE activity_id=? ORDER BY id').all(activityId) as
        Array<{ id: string; state: string }>;
      const open = runs.find(row => row.state !== 'stopped');
      if (open !== undefined) {
        throw new AppError('E_STALE_EPOCH', 'Previous service run is not proven stopped', {
          details: { activityId, runId: open.id, state: open.state, sdkStarted: false },
        });
      }
      const previousEpoch = Number(activity.owner_epoch);
      if (runs.length === 0) {
        return { activityId, previousEpoch, ownerEpoch: previousEpoch, replaced: false, runs: 0 };
      }
      this.#record('UPDATE service_activity owner_epoch+1');
      const changed = this.#db.prepare('UPDATE service_activity SET owner_epoch=owner_epoch+1 WHERE id=? AND owner_epoch=?')
        .run(activityId, previousEpoch);
      if (Number(changed.changes) !== 1) {
        throw new AppError('E_STALE_EPOCH', 'Service activity owner epoch is stale', {
          details: { activityId, expectedEpoch: previousEpoch, sdkStarted: false },
        });
      }
      return { activityId, previousEpoch, ownerEpoch: previousEpoch + 1, replaced: true, runs: runs.length };
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  /* --------------------------------------------------------------- worker ---- */

  /**
   * A fresh Worker starts from a real assignment, never from a fabricated Router attempt. The
   * assignment, its lease, the task Space and the expected task revision are all checked in the
   * host before the starting row exists.
   */
  assertWorkerAssignment(start: Extract<RunnerStart, { runNamespace: 'core'; role: 'worker' }>): {
    readonly assignmentId: string; readonly taskId: string; readonly revision: number; readonly sessionId: string; readonly leaseEpoch: number;
  } {
    const row = this.#db.prepare(
      `SELECT a.id, a.task_id, a.run_id, a.session_id, a.lease_epoch, a.lease_until, a.status,
              t.space_id, t.revision, t.closed_at
         FROM assignment a JOIN task t ON t.id=a.task_id WHERE a.id=?`,
    ).get(start.binding.assignmentId) as
      | { id: string; task_id: string; run_id: string; session_id: string; lease_epoch: number; lease_until: string; status: string; space_id: string; revision: number; closed_at: string | null }
      | undefined;
    if (!row) {
      throw new AppError('E_NOT_FOUND', 'Worker assignment is not registered', { details: { assignmentId: start.binding.assignmentId, sdkStarted: false } });
    }
    if (row.task_id !== start.taskId || row.space_id !== start.spaceId) {
      throw new AppError('E_FORBIDDEN', 'Assignment does not belong to this task/Space', {
        details: { assignmentTask: row.task_id, startTask: start.taskId, assignmentSpace: row.space_id, startSpace: start.spaceId, sdkStarted: false },
      });
    }
    if (row.run_id !== start.runId) {
      throw new AppError('E_FORBIDDEN', 'Assignment was issued to another run', {
        details: { assignmentId: row.id, assignmentRun: row.run_id, startRun: start.runId, sdkStarted: false },
      });
    }
    if (row.status !== 'active' && row.status !== 'recovering') {
      throw new AppError('E_STALE_EPOCH', 'Assignment is not active', { details: { assignmentId: row.id, status: row.status, sdkStarted: false } });
    }
    if (Number(row.lease_epoch) !== start.binding.leaseEpoch) {
      throw new AppError('E_STALE_EPOCH', 'Assignment lease epoch moved', {
        details: { assignmentId: row.id, expected: start.binding.leaseEpoch, actual: Number(row.lease_epoch), sdkStarted: false },
      });
    }
    if (Date.parse(row.lease_until) <= this.#clock.now()) {
      throw new AppError('E_STALE_EPOCH', 'Assignment lease has expired', { details: { assignmentId: row.id, leaseUntil: row.lease_until, sdkStarted: false } });
    }
    if (row.closed_at !== null) {
      throw new AppError('E_STALE_CONTEXT', 'Worker task is closed', { details: { taskId: start.taskId, sdkStarted: false } });
    }
    if (Number(row.revision) !== start.expected.taskRevision) {
      throw new AppError('E_STALE_REVISION', 'Worker expected task revision is not current', {
        details: { taskId: start.taskId, expected: Number(row.revision), supplied: start.expected.taskRevision, sdkStarted: false },
      });
    }
    return { assignmentId: row.id, taskId: row.task_id, revision: Number(row.revision), sessionId: row.session_id, leaseEpoch: Number(row.lease_epoch) };
  }

  insertWorkerStarting(start: Extract<RunnerStart, { runNamespace: 'core'; role: 'worker' }>, protocol: string): void {
    const createdAt = this.#now();
    this.#transaction('worker.starting', () => {
      const existing = this.#db.prepare('SELECT state FROM w2f_run WHERE id=?').get(start.runId) as { state?: string } | undefined;
      if (existing) {
        throw new AppError(existing.state === 'stopped' ? 'E_IDEMPOTENCY_CONFLICT' : 'E_STALE_EPOCH', 'Worker run id is already registered', {
          details: { runId: start.runId, state: existing.state, sdkStarted: false },
        });
      }
      const caseTwin = this.#db.prepare('SELECT id FROM w2f_run WHERE lower(id)=lower(?)').get(start.runId) as { id?: string } | undefined;
      if (caseTwin && caseTwin.id !== start.runId) {
        throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Run id collides case-insensitively with another run', {
          details: { runId: start.runId, existing: caseTwin.id, reason: 'case-insensitive-directory' },
        });
      }
      // D4: Worker/Reviewer capacity is admitted inside this same BEGIN IMMEDIATE transaction,
      // before the starting row exists (only when this store opted into capacity); a full slot
      // means no run row and therefore no spawn.
      this.#admit(start.spaceId, 'worker', start.runId);
      this.#record('INSERT w2f_run worker starting/0');
      this.#db.prepare(
        `INSERT INTO w2f_run(id, space_id, task_id, role, protocol, binding_kind, batch_id, attempt_id, owner_epoch,
                             assignment_id, lease_epoch, pid, process_created_at, boot_id, handshake_nonce, session_id,
                             state, state_version, created_at, updated_at)
         VALUES(?,?,?,'worker',?,'assignment',NULL,NULL,NULL,?,?,NULL,NULL,NULL,NULL,NULL,'starting',0,?,?)`,
      ).run(start.runId, start.spaceId, start.taskId, protocol, start.binding.assignmentId,
        start.binding.leaseEpoch, createdAt, createdAt);
    });
  }

  promoteWorkerReady(key: RunKey, identity: ObservedIdentity, sessionId: string, evidenceRef: string): { version: number; observedAt: string } {
    const parsed = parseRunKey(key);
    const observedAt = this.#now();
    return this.#transaction('worker.ready', () => {
      const current = this.#db.prepare('SELECT state, state_version, session_id FROM w2f_run WHERE id=?').get(parsed.runId) as
        | { state: string; state_version: number; session_id: string | null } | undefined;
      if (!current) throw new AppError('E_NOT_FOUND', 'Worker run missing before ready', { details: { runId: parsed.runId } });
      if (current.state !== 'starting' || Number(current.state_version) !== 0) {
        throw new AppError('E_STALE_EPOCH', 'Worker run is not in starting/version 0', {
          details: { runId: parsed.runId, state: current.state, version: Number(current.state_version) },
        });
      }
      this.#record('UPDATE w2f_run worker identity');
      this.#db.prepare(
        'UPDATE w2f_run SET pid=?, process_created_at=?, boot_id=?, handshake_nonce=?, session_id=?, updated_at=? WHERE id=? AND state=? AND state_version=0',
      ).run(identity.pid, identity.processCreatedAt, identity.bootId, identity.handshakeNonce, sessionId, observedAt, parsed.runId, 'starting');
      this.#record('INSERT w2f_run_fact handshake_ready');
      this.#db.prepare(
        `INSERT INTO w2f_run_fact(run_id, fact_version, from_state, to_state, evidence_kind, evidence_ref, observed_at, producer_id)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(parsed.runId, 1, 'starting', 'ready', 'handshake_ready', evidenceRef, observedAt, 'f1b.run-host');
      return { version: 1, observedAt };
    });
  }

  workerRun(key: RunKey): CoreRunRow & { taskId: string | null; assignmentId: string | null; leaseEpoch: number | null } {
    const parsed = parseRunKey(key);
    const row = this.#db.prepare(
      `SELECT id, space_id, task_id, role, binding_kind, batch_id, attempt_id, owner_epoch, assignment_id, lease_epoch,
              pid, process_created_at, boot_id, handshake_nonce, session_id, state, state_version
         FROM w2f_run WHERE id=?`,
    ).get(parsed.runId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Worker run is not registered', { details: { runId: parsed.runId } });
    if (String(row.role) !== 'worker' || String(row.binding_kind) !== 'assignment') {
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Run is not an assignment-bound worker', { details: { runId: parsed.runId } });
    }
    return {
      key: parsed, keyId: runKeyId(parsed), table: 'w2f_run', id: String(row.id), spaceId: String(row.space_id),
      attemptId: null, batchId: null, role: 'worker', state: String(row.state), stateVersion: Number(row.state_version),
      version: Number(row.state_version), ownerEpoch: row.owner_epoch === null ? null : Number(row.owner_epoch),
      pid: row.pid === null ? null : Number(row.pid),
      processCreatedAt: row.process_created_at === null ? null : String(row.process_created_at),
      bootId: row.boot_id === null ? null : String(row.boot_id),
      handshakeNonce: row.handshake_nonce === null ? null : String(row.handshake_nonce),
      sessionId: row.session_id === null ? null : String(row.session_id),
      taskId: row.task_id === null ? null : String(row.task_id),
      assignmentId: row.assignment_id === null ? null : String(row.assignment_id),
      leaseEpoch: row.lease_epoch === null ? null : Number(row.lease_epoch),
    };
  }

  /* ------------------------------------------------------------ recovery ---- */

  openRuns(): Array<{ key: RunKey; table: 'w2f_run' | 'service_run'; state: string; version: number; pid: number | null; processCreatedAt: string | null; bootId: string | null }> {
    const rows: Array<{ key: RunKey; table: 'w2f_run' | 'service_run'; state: string; version: number; pid: number | null; processCreatedAt: string | null; bootId: string | null }> = [];
    const core = this.#db.prepare(
      `SELECT id, state, state_version, pid, process_created_at, boot_id FROM w2f_run WHERE state IN (${CORE_STATES.map(() => '?').join(',')})`,
    ).all(...CORE_STATES) as Array<Record<string, unknown>>;
    for (const row of core) {
      rows.push({
        key: { runNamespace: 'core', runId: String(row.id) }, table: 'w2f_run', state: String(row.state), version: Number(row.state_version),
        pid: row.pid === null ? null : Number(row.pid), processCreatedAt: row.process_created_at === null ? null : String(row.process_created_at),
        bootId: row.boot_id === null ? null : String(row.boot_id),
      });
    }
    const service = this.#db.prepare(
      `SELECT r.id, r.state, r.version, p.pid, p.process_created_at, p.boot_id FROM service_run_current r
         LEFT JOIN service_run_process p ON p.run_id=r.id WHERE r.state IN (${CORE_STATES.map(() => '?').join(',')})`,
    ).all(...CORE_STATES) as Array<Record<string, unknown>>;
    for (const row of service) {
      rows.push({
        key: { runNamespace: 'service', runId: String(row.id) }, table: 'service_run', state: String(row.state), version: Number(row.version),
        pid: row.pid === null ? null : Number(row.pid), processCreatedAt: row.process_created_at === null ? null : String(row.process_created_at),
        bootId: row.boot_id === null ? null : String(row.boot_id),
      });
    }
    return rows;
  }

  activity(activityId: string): { id: string; spaceId: string; threadId: string; kind: string; policyVersion: number; ownerEpoch: number; deadlineAt: string } {
    const row = this.#db.prepare('SELECT id, space_id, thread_id, kind, policy_version, owner_epoch, deadline_at FROM service_activity WHERE id=?').get(activityId) as
      | Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'Service activity not found', { details: { activityId } });
    return {
      id: String(row.id), spaceId: String(row.space_id), threadId: String(row.thread_id), kind: String(row.kind),
      policyVersion: Number(row.policy_version), ownerEpoch: Number(row.owner_epoch), deadlineAt: String(row.deadline_at),
    };
  }

  /** Read-only hold census: an unknown settlement must keep its holds after any recovery scan. */
  holdCensus(): { reservations: number; effectiveHolds: number; frozenSpaces: string[] } {
    const reservations = Number((this.#db.prepare('SELECT COUNT(*) AS c FROM service_reservation').get() as { c: number }).c);
    const effectiveHolds = Number((this.#db.prepare('SELECT COUNT(*) AS c FROM service_effective_hold').get() as { c: number }).c);
    const frozenSpaces = (this.#db.prepare('SELECT space_id FROM service_space_frozen ORDER BY space_id').all() as Array<{ space_id: string }>).map(row => row.space_id);
    return { reservations, effectiveHolds, frozenSpaces };
  }
}
