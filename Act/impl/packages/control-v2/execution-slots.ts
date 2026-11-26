/**
 * D4 / W3-05: persistent execution-slot admission for one **persistent run domain**.
 *
 * A run domain is the pair of the shared business database and the host run root that owns the
 * supervised run directories (`dbKey` + `runRoot`). Capacity is derived only from durable run
 * facts in that shared database, never from an in-memory counter object:
 *
 *   Worker/Reviewer slots (default 4, domain-wide)
 *     every live `w2f_run` row with role in ('worker','reviewer') and state <> 'stopped' occupies
 *     one slot, across every Space of the domain (a `starting` row already counts because
 *     registration precedes spawn).
 *   Router slot (default 1, domain-wide)
 *     live **core** Router executions (`w2f_run` role='router', state <> 'stopped'), counted by
 *     *binding* (`attempt:<batch>:<attempt>`) rather than by row, **plus** live service Router runs
 *     (`service_run_current` role='router', the long-lived router_chat activity), counted by
 *     activity binding. Retry/recovery rows of the same attempt share the one slot instead of
 *     summing to 2+, and a core Router and a service Router in different Spaces still share the
 *     single domain Router slot.
 *
 * The admission check runs inside the *same* `BEGIN IMMEDIATE` transaction that inserts the run's
 * `starting` row (`RunStore.insertWorkerStarting` / `insertCoreStarting` / `insertServiceStarting`),
 * so two hosts or two database connections serialise on SQLite's single writer lock and the
 * count+insert is atomic across the whole domain. Calling it outside a write transaction is
 * refused: a separate transaction before the insert would not be atomic.
 *
 * An `unknown` row keeps occupying its slot until a real reconciliation fact (`reconciled_dead`)
 * makes it `stopped`. This module therefore never "frees" a slot by itself: only a proven
 * life-cycle fact releases capacity.
 *
 * Per-Space views remain available for observability (`usage(spaceId, kind)` / `census(spaceId)`),
 * but admission (`assertAvailable`) always counts the whole domain.
 */
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../contracts/errors.ts';

export type ExecutionSlotKind = 'worker' | 'router';

export interface ExecutionSlotLimits {
  /** Worker + Reviewer share this many execution slots per run domain. */
  readonly worker: number;
  /** Core Router + service Router executions share this many slots per run domain. */
  readonly router: number;
}

/** S0/W3-05 default: four Worker/Reviewer slots plus one Router slot per run domain. */
export const DEFAULT_EXECUTION_SLOT_LIMITS: ExecutionSlotLimits = Object.freeze({ worker: 4, router: 1 });

/** Identity of the persistent run domain the slots belong to. */
export interface ExecutionSlotDomain {
  readonly dbKey: string;
  readonly runRoot: string;
}

export interface ExecutionSlotOccupant {
  readonly runId: string;
  readonly runNamespace: 'core' | 'service';
  readonly role: string;
  readonly state: string;
  readonly pid: number | null;
  readonly processCreatedAt: string | null;
  readonly assignmentId: string | null;
  /** Logical slot key: `run:<id>` for a Worker, `attempt:<batch>:<attempt>` for a core Router,
   * `activity:<activityId>` for a service Router. */
  readonly slotKey: string;
}

export interface ExecutionSlotBinding {
  readonly key: string;
  readonly runIds: readonly string[];
  readonly states: readonly string[];
}

export interface ExecutionSlotUsage {
  readonly spaceId: string | null;
  readonly kind: ExecutionSlotKind;
  readonly limit: number;
  /** Distinct logical slots in use (`starting`/`unknown` count; only `stopped` releases). */
  readonly active: number;
  readonly available: number;
  /** Live runs backing the slots; a Router binding may have more than one recovery row. */
  readonly occupants: readonly ExecutionSlotOccupant[];
  readonly bindings: readonly ExecutionSlotBinding[];
  readonly scope: 'domain' | 'space';
  readonly domain: ExecutionSlotDomain;
}

export interface ExecutionSlotCensus {
  readonly spaceId: string | null;
  readonly worker: ExecutionSlotUsage;
  readonly router: ExecutionSlotUsage;
  /**
   * Observation only: live service Router runs of the requested Space. They are already included
   * in `router` (domain-wide budget); this list keeps the per-Space diagnostic view.
   */
  readonly serviceRouterRuns: readonly ExecutionSlotOccupant[];
  readonly domain: ExecutionSlotDomain;
  readonly scope: 'domain' | 'space';
}

export interface WaitingWorkItem {
  readonly workItemId: string;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly toState: string;
  readonly waitKind: string | null;
  readonly waitRef: string | null;
  readonly runId: string | null;
  readonly assignmentId: string | null;
}

export interface ExecutionSlotRecoveryReport {
  /** Per-Space view for the requested Space. */
  readonly census: ExecutionSlotCensus;
  /** Domain-wide view: admission is enforced on this census. */
  readonly domainCensus: ExecutionSlotCensus;
  /** Occupants the OS/DB state cannot explain; they stay counted (conservative). */
  readonly unknown: readonly ExecutionSlotOccupant[];
  /** Live runs whose assignment is no longer active/recovering (binding already released). */
  readonly releasedAssignments: readonly { readonly runId: string; readonly assignmentId: string; readonly assignmentStatus: string }[];
  /** One assignment claimed by more than one live run: at most one may be the effective writer. */
  readonly duplicateBindings: readonly { readonly assignmentId: string; readonly runIds: readonly string[] }[];
  /** Durable work items still waiting for an assignment/journal slot (not an in-memory queue). */
  readonly waiting: readonly WaitingWorkItem[];
  readonly domain: ExecutionSlotDomain;
}

export interface ExecutionSlotsOptions {
  readonly db: DatabaseSync;
  /** Explicit override; production uses DEFAULT_EXECUTION_SLOT_LIMITS (4+1). */
  readonly limits?: Partial<ExecutionSlotLimits> | null;
  /** Persistent run domain identity; production passes the host run root. */
  readonly domain?: Partial<ExecutionSlotDomain> | null;
}

interface CoreRouterRow {
  readonly id: string;
  readonly role: string;
  readonly state: string;
  readonly pid: number | null;
  readonly process_created_at: string | null;
  readonly assignment_id: string | null;
  readonly batch_id: string | null;
  readonly attempt_id: string | null;
}

/** Validate and freeze the configured limits; an invalid value is refused, never defaulted. */
export function resolveExecutionSlotLimits(overrides?: Partial<ExecutionSlotLimits> | null): ExecutionSlotLimits {
  const limits = { ...DEFAULT_EXECUTION_SLOT_LIMITS, ...(overrides ?? {}) };
  for (const kind of ['worker', 'router'] as const) {
    const value = limits[kind];
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new AppError('E_VALIDATION', `execution slot limit for ${kind} must be a positive integer`, {
        details: { kind, value },
      });
    }
  }
  return Object.freeze({ worker: limits.worker, router: limits.router });
}

function slotLimit(limits: ExecutionSlotLimits, kind: ExecutionSlotKind): number {
  return kind === 'worker' ? limits.worker : limits.router;
}

function databaseKey(db: DatabaseSync): string {
  try {
    // DatabaseSync.location is a method: it must be called with the handle as `this`.
    const loc = (db as unknown as { location?: () => string }).location;
    if (typeof loc === 'function') return String(loc.call(db));
  } catch { /* unobservable database location */ }
  return '';
}

export function resolveExecutionSlotDomain(db: DatabaseSync, overrides?: Partial<ExecutionSlotDomain> | null): ExecutionSlotDomain {
  return Object.freeze({
    dbKey: overrides?.dbKey ?? databaseKey(db),
    runRoot: overrides?.runRoot ?? '',
  });
}

function workerOccupant(row: Record<string, unknown>): ExecutionSlotOccupant {
  const runId = String(row.id);
  return {
    runId,
    runNamespace: 'core',
    role: String(row.role),
    state: String(row.state),
    pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
    processCreatedAt: row.process_created_at === null || row.process_created_at === undefined ? null : String(row.process_created_at),
    assignmentId: row.assignment_id === null || row.assignment_id === undefined ? null : String(row.assignment_id),
    slotKey: `run:${runId}`,
  };
}

function routerBindingKey(row: CoreRouterRow): string {
  const attemptId = row.attempt_id === null || row.attempt_id === undefined || String(row.attempt_id) === '' ? null : String(row.attempt_id);
  const batchId = row.batch_id === null || row.batch_id === undefined || String(row.batch_id) === '' ? null : String(row.batch_id);
  if (attemptId !== null) return `attempt:${batchId ?? '-'}:${attemptId}`;
  // A router binding always carries an attempt; the fallback keeps a malformed row observable
  // (it still occupies its own slot) instead of being silently merged with another run.
  return `run:${row.id}`;
}

function coreRouterOccupant(row: CoreRouterRow): ExecutionSlotOccupant {
  return {
    runId: String(row.id),
    runNamespace: 'core',
    role: String(row.role),
    state: String(row.state),
    pid: row.pid === null ? null : Number(row.pid),
    processCreatedAt: row.process_created_at === null ? null : String(row.process_created_at),
    assignmentId: row.assignment_id === null ? null : String(row.assignment_id),
    slotKey: routerBindingKey(row),
  };
}

function serviceRouterOccupant(row: Record<string, unknown>): ExecutionSlotOccupant {
  return {
    runId: String(row.id),
    runNamespace: 'service',
    role: String(row.role),
    state: String(row.state),
    pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
    processCreatedAt: row.process_created_at === null || row.process_created_at === undefined ? null : String(row.process_created_at),
    assignmentId: null,
    slotKey: `activity:${String(row.activity_id)}`,
  };
}

function routerOccupant(row: CoreRouterRow & { readonly activity_id?: string | null; readonly run_namespace?: string }): ExecutionSlotOccupant {
  if (String(row.run_namespace) === 'service') return serviceRouterOccupant(row as unknown as Record<string, unknown>);
  return coreRouterOccupant(row);
}

function bindingsOf(occupants: readonly ExecutionSlotOccupant[]): ExecutionSlotBinding[] {
  const byKey = new Map<string, { runIds: string[]; states: string[] }>();
  for (const occupant of occupants) {
    const entry = byKey.get(occupant.slotKey) ?? { runIds: [], states: [] };
    entry.runIds.push(occupant.runId);
    entry.states.push(occupant.state);
    byKey.set(occupant.slotKey, entry);
  }
  return [...byKey.entries()]
    .map(([key, value]) => ({ key, runIds: [...value.runIds].sort(), states: [...value.states].sort() }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

const WORKER_SQL = `SELECT id, role, state, pid, process_created_at, assignment_id
   FROM w2f_run
  WHERE role IN ('worker','reviewer') AND state<>'stopped' AND id<>?`;
// Both Router sources are projected to the same column set so they can be UNION ALL'ed; the
// namespace column decides which occupant mapper applies.
const CORE_ROUTER_SQL = `SELECT id, role, state, pid, process_created_at, assignment_id, batch_id, attempt_id,
       NULL AS activity_id, 'core' AS run_namespace
   FROM w2f_run
  WHERE role='router' AND state<>'stopped' AND id<>?`;
const SERVICE_ROUTER_SQL = `SELECT r.id, r.role, r.state, p.pid, p.process_created_at,
       NULL AS assignment_id, NULL AS batch_id, NULL AS attempt_id, r.activity_id, 'service' AS run_namespace
   FROM service_run_current r
   LEFT JOIN service_run_process p ON p.run_id=r.id
  WHERE r.role='router' AND r.state<>'stopped' AND r.id<>?`;

/** Durable occupants of one slot class in one Space (observability only). */
export function readExecutionSlotOccupants(
  db: DatabaseSync,
  spaceId: string,
  kind: ExecutionSlotKind,
  excludeRunId = '',
): readonly ExecutionSlotOccupant[] {
  if (kind === 'worker') {
    const rows = db.prepare(`${WORKER_SQL} AND space_id=? ORDER BY created_at, id`)
      .all(excludeRunId, spaceId) as unknown as Array<Record<string, unknown>>;
    return rows.map(workerOccupant);
  }
  const rows = db.prepare(
    `SELECT * FROM (${CORE_ROUTER_SQL} AND space_id=?
      UNION ALL
      SELECT * FROM (${SERVICE_ROUTER_SQL}) svc WHERE svc.id IN (
        SELECT r.id FROM service_run_current r JOIN service_activity a ON a.id=r.activity_id WHERE a.space_id=?
      )) ORDER BY run_namespace, id`,
  ).all(excludeRunId, spaceId, excludeRunId, spaceId) as unknown as CoreRouterRow[];
  return rows.map(routerOccupant);
}

/** Durable occupants of one slot class across the whole persistent run domain (admission). */
export function readDomainExecutionSlotOccupants(
  db: DatabaseSync,
  kind: ExecutionSlotKind,
  excludeRunId = '',
): readonly ExecutionSlotOccupant[] {
  if (kind === 'worker') {
    const rows = db.prepare(`${WORKER_SQL} ORDER BY created_at, id`)
      .all(excludeRunId) as unknown as Array<Record<string, unknown>>;
    return rows.map(workerOccupant);
  }
  const rows = db.prepare(
    `SELECT * FROM (${CORE_ROUTER_SQL} UNION ALL ${SERVICE_ROUTER_SQL}) ORDER BY run_namespace, id`,
  ).all(excludeRunId, excludeRunId) as unknown as CoreRouterRow[];
  return rows.map(routerOccupant);
}

/** Observation only: live service Router runs of one Space. */
export function readServiceRouterOccupants(db: DatabaseSync, spaceId: string): readonly ExecutionSlotOccupant[] {
  const rows = db.prepare(
    `SELECT * FROM (${SERVICE_ROUTER_SQL}) svc WHERE svc.id IN (
       SELECT r.id FROM service_run_current r JOIN service_activity a ON a.id=r.activity_id WHERE a.space_id=?
     ) ORDER BY svc.id`,
  ).all('', spaceId) as unknown as Array<Record<string, unknown>>;
  return rows.map(serviceRouterOccupant);
}

function usageFrom(
  spaceId: string | null, kind: ExecutionSlotKind, limit: number,
  occupants: readonly ExecutionSlotOccupant[], scope: 'domain' | 'space', domain: ExecutionSlotDomain,
): ExecutionSlotUsage {
  const bindings = bindingsOf(occupants);
  return {
    spaceId, kind, limit,
    active: bindings.length,
    available: Math.max(0, limit - bindings.length),
    occupants,
    bindings,
    scope,
    domain,
  };
}

export interface ExecutionSlotUsageQuery {
  readonly spaceId: string;
  readonly kind: ExecutionSlotKind;
  readonly limits?: ExecutionSlotLimits;
  readonly excludeRunId?: string;
  /** Domain-wide admission census (admission path) or per-Space observability (default). */
  readonly scope?: 'domain' | 'space';
  readonly domain?: ExecutionSlotDomain;
}

export function readExecutionSlotUsage(db: DatabaseSync, query: ExecutionSlotUsageQuery): ExecutionSlotUsage {
  const limits = query.limits ?? DEFAULT_EXECUTION_SLOT_LIMITS;
  const limit = slotLimit(limits, query.kind);
  const domain = query.domain ?? resolveExecutionSlotDomain(db);
  const scope = query.scope ?? 'space';
  const occupants = scope === 'domain'
    ? readDomainExecutionSlotOccupants(db, query.kind, query.excludeRunId ?? '')
    : readExecutionSlotOccupants(db, query.spaceId, query.kind, query.excludeRunId ?? '');
  return usageFrom(scope === 'domain' ? null : query.spaceId, query.kind, limit, occupants, scope, domain);
}

export function readExecutionSlotCensus(
  db: DatabaseSync,
  spaceId: string,
  limits: ExecutionSlotLimits = DEFAULT_EXECUTION_SLOT_LIMITS,
  domain?: ExecutionSlotDomain,
): ExecutionSlotCensus {
  const resolved = domain ?? resolveExecutionSlotDomain(db);
  return {
    spaceId,
    worker: readExecutionSlotUsage(db, { spaceId, kind: 'worker', limits, scope: 'space', domain: resolved }),
    router: readExecutionSlotUsage(db, { spaceId, kind: 'router', limits, scope: 'space', domain: resolved }),
    serviceRouterRuns: readServiceRouterOccupants(db, spaceId),
    domain: resolved,
    scope: 'space',
  };
}

export function readDomainExecutionSlotCensus(
  db: DatabaseSync,
  limits: ExecutionSlotLimits = DEFAULT_EXECUTION_SLOT_LIMITS,
  domain?: ExecutionSlotDomain,
): ExecutionSlotCensus {
  const resolved = domain ?? resolveExecutionSlotDomain(db);
  return {
    spaceId: null,
    worker: readExecutionSlotUsage(db, { spaceId: '', kind: 'worker', limits, scope: 'domain', domain: resolved }),
    router: readExecutionSlotUsage(db, { spaceId: '', kind: 'router', limits, scope: 'domain', domain: resolved }),
    serviceRouterRuns: [],
    domain: resolved,
    scope: 'domain',
  };
}

/** Durable work items waiting for an assignment or Job capacity in one Space. */
export function readWaitingWorkItems(db: DatabaseSync, spaceId: string): readonly WaitingWorkItem[] {
  const rows = db.prepare(
    `SELECT w.work_item_id, w.task_id, w.task_revision, w.to_state, w.wait_kind, w.wait_ref, w.run_id, w.assignment_id
       FROM w2f_work_item_current w JOIN task t ON t.id=w.task_id
      WHERE t.space_id=? AND w.to_state='waiting'
      ORDER BY w.task_id, w.work_item_id`,
  ).all(spaceId) as Array<Record<string, unknown>>;
  return rows.map(row => ({
    workItemId: String(row.work_item_id),
    taskId: String(row.task_id),
    taskRevision: Number(row.task_revision),
    toState: String(row.to_state),
    waitKind: row.wait_kind === null ? null : String(row.wait_kind),
    waitRef: row.wait_ref === null ? null : String(row.wait_ref),
    runId: row.run_id === null ? null : String(row.run_id),
    assignmentId: row.assignment_id === null ? null : String(row.assignment_id),
  }));
}

export interface ExecutionSlotAdmission {
  readonly spaceId: string;
  readonly kind: ExecutionSlotKind;
  readonly runId: string;
  readonly limits?: ExecutionSlotLimits;
  /**
   * The logical slot this registration would consume. A Worker is always its own slot; a core
   * Router passes its `attempt:<batch>:<attempt>` binding so recovery rows of the same attempt do
   * not count twice; a service Router passes its `activity:<activityId>` binding.
   */
  readonly slotKey?: string;
  readonly domain?: ExecutionSlotDomain;
}

/**
 * Production admission guard (domain-wide). It MUST run inside the run-registration write
 * transaction (`atomic()`/`BEGIN IMMEDIATE`), immediately before the `starting` row is inserted;
 * the caller throws, so the registration (and therefore the spawn that is only reached after it)
 * never happens. Returns the observed usage for evidence/step text.
 */
export function assertExecutionSlot(db: DatabaseSync, admission: ExecutionSlotAdmission): ExecutionSlotUsage {
  if (!db.isTransaction) {
    throw new AppError('E_INTERNAL', 'execution-slot admission must run inside the run registration transaction', {
      details: { reason: 'slot-check-outside-transaction', kind: admission.kind, spaceId: admission.spaceId, runId: admission.runId },
    });
  }
  const limits = admission.limits ?? DEFAULT_EXECUTION_SLOT_LIMITS;
  const limit = slotLimit(limits, admission.kind);
  const domain = admission.domain ?? resolveExecutionSlotDomain(db);
  const occupants = readDomainExecutionSlotOccupants(db, admission.kind, admission.runId);
  const ownSlot = admission.slotKey ?? `run:${admission.runId}`;
  const alreadyCounted = occupants.some(occupant => occupant.slotKey === ownSlot);
  const usage = usageFrom(null, admission.kind, limit, occupants, 'domain', domain);
  // Same binding already occupies its slot (e.g. a recovery row of a batch attempt, or a retry of
  // an already registered run): capacity is not increased, and the binding/writer rules own the
  // decision. A *new* logical slot is refused when all domain slots are occupied.
  if (!alreadyCounted && usage.active >= usage.limit) {
    throw new AppError('E_ADMISSION_LIMIT', 'execution slot limit reached', {
      details: {
        reason: 'execution-slots',
        scope: 'domain',
        domain: { dbKey: domain.dbKey, runRoot: domain.runRoot },
        kind: admission.kind,
        spaceId: admission.spaceId,
        runId: admission.runId,
        slotKey: ownSlot,
        active: usage.active,
        limit: usage.limit,
        // Evidence only: the exact durable slots that made the slot unavailable.
        bindings: usage.bindings,
        occupants: usage.occupants.map(occupant => ({
          runId: occupant.runId, runNamespace: occupant.runNamespace, role: occupant.role,
          state: occupant.state, slotKey: occupant.slotKey,
        })),
      },
    });
  }
  return usage;
}

/**
 * Read/admission facade over one database handle. Production wiring uses it through `RunStore`
 * (which enforces the guard inside every `insert*Starting` transaction); a second host/connection
 * opens its own instance to observe the same durable domain census. No state is kept in this object.
 */
export class ExecutionSlots {
  readonly #db: DatabaseSync;
  readonly #limits: ExecutionSlotLimits;
  readonly #domain: ExecutionSlotDomain;

  constructor(options: ExecutionSlotsOptions) {
    this.#db = options.db;
    this.#limits = resolveExecutionSlotLimits(options.limits);
    this.#domain = resolveExecutionSlotDomain(options.db, options.domain ?? null);
  }

  get limits(): ExecutionSlotLimits { return this.#limits; }
  get domain(): ExecutionSlotDomain { return this.#domain; }

  /** Per-Space observability view. */
  usage(spaceId: string, kind: ExecutionSlotKind): ExecutionSlotUsage {
    return readExecutionSlotUsage(this.#db, { spaceId, kind, limits: this.#limits, scope: 'space', domain: this.#domain });
  }

  /** Domain-wide view; admission uses this. */
  domainUsage(kind: ExecutionSlotKind): ExecutionSlotUsage {
    return readExecutionSlotUsage(this.#db, { spaceId: '', kind, limits: this.#limits, scope: 'domain', domain: this.#domain });
  }

  /** Per-Space observability census. */
  census(spaceId: string): ExecutionSlotCensus {
    return readExecutionSlotCensus(this.#db, spaceId, this.#limits, this.#domain);
  }

  /** Domain-wide admission census. */
  domainCensus(): ExecutionSlotCensus {
    return readDomainExecutionSlotCensus(this.#db, this.#limits, this.#domain);
  }

  waiting(spaceId: string): readonly WaitingWorkItem[] {
    return readWaitingWorkItems(this.#db, spaceId);
  }

  /** Same guard as production; callers must already be inside the registration transaction. */
  assertAvailable(spaceId: string, kind: ExecutionSlotKind, runId: string, slotKey?: string): ExecutionSlotUsage {
    return assertExecutionSlot(this.#db, {
      spaceId, kind, runId, limits: this.#limits, domain: this.#domain,
      ...(slotKey === undefined ? {} : { slotKey }),
    });
  }

  /**
   * Restart/recovery re-check. It writes nothing: run life-cycle facts (including UNKNOWN) are
   * re-censused conservatively across the domain and bindings that no longer have one effective
   * writer are reported instead of being "fixed" by guessing.
   */
  recover(spaceId: string): ExecutionSlotRecoveryReport {
    const census = this.census(spaceId);
    const domainCensus = this.domainCensus();
    const occupants = [...domainCensus.worker.occupants, ...domainCensus.router.occupants];
    const unknown = occupants.filter(occupant => occupant.state === 'unknown');
    const releasedAssignments: Array<{ runId: string; assignmentId: string; assignmentStatus: string }> = [];
    const byAssignment = new Map<string, string[]>();
    for (const occupant of occupants) {
      if (occupant.assignmentId === null) continue;
      const row = this.#db.prepare('SELECT status FROM assignment WHERE id=?').get(occupant.assignmentId) as { status?: string } | undefined;
      const status = row?.status === undefined ? 'missing' : String(row.status);
      if (status !== 'active' && status !== 'recovering') {
        releasedAssignments.push({ runId: occupant.runId, assignmentId: occupant.assignmentId, assignmentStatus: status });
      }
      const list = byAssignment.get(occupant.assignmentId) ?? [];
      list.push(occupant.runId);
      byAssignment.set(occupant.assignmentId, list);
    }
    const duplicateBindings = [...byAssignment.entries()]
      .filter(([, runIds]) => runIds.length > 1)
      .map(([assignmentId, runIds]) => ({ assignmentId, runIds: [...runIds].sort() }))
      .sort((left, right) => left.assignmentId.localeCompare(right.assignmentId));
    return { census, domainCensus, unknown, releasedAssignments, duplicateBindings, waiting: this.waiting(spaceId), domain: this.#domain };
  }
}
