/**
 * F1c control host 闂?the production composition root for one Space.
 *
 * Wires, inside `packages`, only what already exists:
 *
 *   E010 submitControl/submitInput  -> durable policy receipt + intent
 *        -> this host consumes the durable operation
 *        -> RunHost stop/start with real OS-exit / ready proofs (sending right revoked first)
 *        -> F1d gateway (same model path, capability revocation, unknown tool cost)
 *        -> delivery-v2 coordinators (007 delivery facts + 010 effect facts)
 *        -> persistent fake Job service (frozen W3 tool subset)
 *        -> SpaceWakeup (view-log cursor, not the MAX watermark)
 *        -> control effect producer (four-domain sealing and lifecycle facts)
 *        -> close-facts reader (w2f_task_blocker inside the W2 close transaction)
 *        -> legacy archive adapter (E010 intent -> W2D command -> link)
 *
 * One business-DB writer. All model traffic goes through the one gateway. OS/IPC/model waiting
 * happens outside transactions; verified facts commit in short synchronous transactions.
 */
import { messageText, workbenchTurn } from './workbench-turn.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { sha256Hex, stableJson } from '../contracts/text.ts';
import type { CloseInput, Command, TrustedExecutionContext } from '../contracts/commands.ts';
import { E010Repository } from '../contracts/sql/e010-repository.ts';
import type { EffectDomain, OperationView, TrustedPorts } from '../contracts/sql/e010-repository.ts';
import { W2DRepository } from '../contracts/sql/w2-d-repository.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import { runKeyId } from '../contracts/sql/e009-runkey.ts';
import { RunHost } from '../runner-v2/run-host.ts';
import type { DeliveryEvent, StopResult, ToolCallContext } from '../runner-v2/run-host.ts';
import type { IdentityPort } from '../runner-v2/identity.ts';
import { F1dGateway } from '../runtime-v2/gateway.ts';
import type { GatewayFaults } from '../runtime-v2/gateway.ts';
import { DeliveryCoordinator } from '../delivery-v2/coordinator.ts';
import { ServiceDeliveryCoordinator } from '../delivery-v2/service-delivery.ts';
import type { DeliveryRow } from '../delivery-v2/coordinator.ts';
import { DeliveryEffectBridge } from '../delivery-v2/effects.ts';
import { assertDeliveryAuthority } from '../delivery-v2/authority.ts';
import { produceAdoptionArtifact } from '../delivery-v2/adoption.ts';
import { HostFacts } from '../delivery-v2/host-facts.ts';
import { DeliveryBatchCoordinator } from '../delivery-v2/delivery-batch.ts';
import { deliveryIdOf, envelopeDigest } from '../delivery-v2/envelope.ts';
import type { DeliveryEnvelope } from '../delivery-v2/envelope.ts';
import { AssignmentLifecycle, isLeaseExpired } from './assignment-lifecycle.ts';
import type { ExecutionSlotKind, ExecutionSlotLimits, ExecutionSlots } from './execution-slots.ts';
import { ControlEffectProducer } from './control-effects.ts';
import type { JobStopProof, RunnerReadyProof, RunnerStopProof } from './control-effects.ts';
import { FakeJobService, jobRequestKey } from './fake-jobs.ts';
import type { JobTerminalEvent, JobToolResult } from './fake-jobs.ts';
import { saveOperationResult } from './operation-result.ts';
import { SpaceWakeup } from './batch-wakeup.ts';
import type { WakeDecision } from './batch-wakeup.ts';
import { createReadCommandFacts, holdReconciledKey, readUnknownCostFacts } from './close-facts.ts';
import { createLegacyArchivePort } from './archive-adapter.ts';

/** Frozen Job tool subset F1c enables; the old default allowlist is untouched. */
export const F1C_WORKER_TOOLS = [
  'task_get', 'thread_read', 'event_fetch', 'artifact_read', 'clarification_request',
  'command_run', 'job_start', 'job_status', 'job_cancel',
] as const;
export const F1C_ROUTER_TOOLS = ['task_get', 'thread_read', 'event_fetch', 'artifact_read'] as const;

/**
 * D2 lease-recovery refusals that are *expected* retry states, not crashes: the durable operation
 * stays pending and the next batch re-evaluates after the old writer's state becomes provable.
 * Only these reasons turn E_STALE_EPOCH into a blocked report; any other epoch error is re-thrown.
 */
const RECOVERABLE_LEASE_REASONS: ReadonlySet<string> = new Set([
  'lease-expired-unproven',
  'live-writer-elsewhere',
  'run-without-lease',
  'active-assignment',
  'lease-not-expired',
]);

export interface HoldUsageEvidence {
  readonly requestId: string;
  /** settled: a real usage settlement; zero_usage/never_sent: a sourced zero-cost fact. */
  readonly kind: 'settled' | 'zero_usage' | 'never_sent';
  readonly evidenceRef: string;
}

export interface ControlHostFaults {
  /** Test-only: pretend a stop succeeded without an OS proof; the producer must keep it unknown. */
  readonly fakeStopProof?: 'kill-only';
  /** Test-only: make the close blocker query throw (read-failure branch). */
  readonly closeBlockerFailure?: boolean;
  /** Test-only: make dispose report a cleanup failure (proves failures are not swallowed). */
  readonly disposeFailure?: string;
  /** Test-only: fail the first seal of this effect domain (crash between facts and the next domain). */
  readonly sealFaultOnce?: EffectDomain;
  /** Test-only: lose one Job terminal notification inside the host (a failed effect write). */
  readonly jobEffectFailureOnce?: boolean;
  /** Test-only: interrupt a revise after its fresh run started and before the input is enqueued. */
  readonly reviseEnqueueFaultOnce?: boolean;
  /** Test-only: fail host.start before any run row is written (start failure at the identity stage). */
  readonly hostStartFailureOnce?: boolean;
  /** Test-only: drop one Job terminal notification entirely (commit succeeded, listener never ran). */
  readonly jobNotifySkipOnce?: boolean;
  /**
   * Test-only: run inside the async start boundary of a fresh run, after the child reported
   * STARTED and before the control is revalidated. Models a control that arrives while the host
   * is waiting for the child, which the production code must not treat as a successful start.
   */
  readonly afterStartAwait?: (context: { readonly runId: string; readonly purpose: 'resume' | 'revise' }) => void | Promise<void>;
}

export interface ControlHostOptions {
  readonly workbenchTurns?: boolean;
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly rootDir: string;
  readonly upstreamBaseUrl: string;
  readonly policySchemaPath: string;
  readonly ports: Pick<TrustedPorts, 'authenticate' | 'authorize' | 'authorizeProducer'>;
  readonly identity: IdentityPort;
  readonly scopeVersion?: number;
  readonly catalogProfile?: string;
  readonly gatewayFaults?: GatewayFaults;
  readonly childEntryPath?: string;
  readonly childEntrySha256?: string;
  readonly leaseMs?: number;
  readonly leaseOwner?: string;
  /**
   * D4 execution slots per Space (Worker/Reviewer shared + Router). The gate is installed only
   * when a concrete limit object is passed; leaving it unset keeps the legacy ControlHost
   * composition unchanged (existing F1c/E010 batches). Production composition entry `api-v2/main.ts`
   * passes `DEFAULT_EXECUTION_SLOT_LIMITS` (4 Worker/Reviewer + 1 Router) and records that value.
   */
  readonly slots?: Partial<ExecutionSlotLimits> | null;
  readonly modelProfileId?: string;
  readonly modelProfileVersion?: number;
  readonly jobDeadlineMs?: number;
  readonly jobWaitMs?: number;
  readonly faults?: ControlHostFaults;
  readonly onTool?: (context: ToolCallContext) => Promise<unknown> | unknown;
  /** Trusted, sourced usage evidence for a held reservation group (no self-inference). */
  readonly holdUsageEvidence?: (input: {
    readonly taskId: string; readonly groupId: string;
    readonly members: readonly { id: string; requestId: string; state: string }[];
  }) => readonly HoldUsageEvidence[];
}

export interface StopReport {
  readonly runId: string;
  readonly state: 'stopped' | 'unknown';
  readonly proof: string;
  readonly osObservation: string;
  readonly spawned: number;
}

export interface OperationReport {
  readonly operationId: string;
  readonly kind: string;
  readonly action?: string;
  readonly receipt: string;
  readonly effect: string;
  readonly steps: readonly string[];
  readonly blocked: boolean;
  readonly stopProofs: readonly StopReport[];
  readonly detail?: Record<string, unknown>;
}

export interface SpaceRunReport {
  readonly spaceId: string;
  readonly wake: WakeDecision;
  readonly operations: readonly OperationReport[];
  readonly jobs: readonly JobTerminalEvent[];
  readonly cursor: number;
}

export class ControlHost {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #rootDir: string;
  readonly #options: ControlHostOptions;
  readonly e010: E010Repository;
  readonly gateway: F1dGateway;
  readonly host: RunHost;
  readonly coordinator: DeliveryCoordinator;
  readonly service: ServiceDeliveryCoordinator;
  readonly effects: DeliveryEffectBridge;
  readonly facts: HostFacts;
  readonly jobs: FakeJobService;
  readonly lifecycle: AssignmentLifecycle;
  readonly controlEffects: ControlEffectProducer;
  readonly wakeup: SpaceWakeup;
  readonly w2d: W2DRepository;
  readonly readCommandFacts: ReturnType<typeof createReadCommandFacts>;
  readonly #turns = new Map<string, string>();
  readonly #spaceOfTask = new Map<string, string>();
  readonly #jobToolBrokenTurns = new Set<string>();
  #jobEffectFaultUsed = false;
  #reviseEnqueueFaultUsed = false;
  #hostStartFaultUsed = false;
  #jobNotifySkipUsed = false;

  private constructor(
    options: ControlHostOptions,
    parts: {
      readonly e010: E010Repository; readonly gateway: F1dGateway; readonly host: RunHost;
      readonly coordinator: DeliveryCoordinator; readonly service: ServiceDeliveryCoordinator; readonly effects: DeliveryEffectBridge; readonly facts: HostFacts;
      readonly w2d: W2DRepository; readonly jobs: FakeJobService; readonly lifecycle: AssignmentLifecycle;
      readonly controlEffects: ControlEffectProducer; readonly wakeup: SpaceWakeup;
      readonly readCommandFacts: ReturnType<typeof createReadCommandFacts>;
    },
  ) {
    this.#db = options.db;
    this.#clock = options.clock;
    this.#rootDir = options.rootDir;
    this.#options = options;
    this.e010 = parts.e010;
    this.gateway = parts.gateway;
    this.host = parts.host;
    this.coordinator = parts.coordinator;
    this.service = parts.service;
    this.effects = parts.effects;
    this.facts = parts.facts;
    this.w2d = parts.w2d;
    this.jobs = parts.jobs;
    this.lifecycle = parts.lifecycle;
    this.controlEffects = parts.controlEffects;
    this.wakeup = parts.wakeup;
    this.readCommandFacts = parts.readCommandFacts;
    this.jobs.onTerminal(event => { this.#onJobTerminal(event); });
  }

  static async create(options: ControlHostOptions): Promise<ControlHost> {
    const db = options.db;
    const clock = options.clock;
    const rootDir = options.rootDir;

    const readCommandFacts = createReadCommandFacts({
      db, clock,
      access: request => accessFor(options, request),
      ...(options.faults?.closeBlockerFailure === true
        ? { queries: { blockers: () => { throw new AppError('E_IO_TRANSIENT', 'injected blocker query failure'); } } }
        : {}),
    });
    const w2d = new W2DRepository(db, clock, readCommandFacts);
    const e010 = new E010Repository(db, clock, {
      authenticate: () => options.ports.authenticate(),
      authorize: input => options.ports.authorize(input),
      authorizeProducer: input => options.ports.authorizeProducer(input),
      legacyArchive: createLegacyArchivePort({ w2d }),
      // D5 host-internal composition only: the long-lived executor consumes operations that a
      // human submitted through a request-scoped port set. Request-scoped repositories leave this
      // unset, so cross-actor reads through them still fail closed (E010 CT-02 unchanged).
      trustedSystemRead: () => true,
    });

    const gateway = await F1dGateway.start({
      db, clock, rootDir: join(rootDir, 'gateway'), upstreamBaseUrl: options.upstreamBaseUrl,
      policySchemaPath: options.policySchemaPath,
      ...(options.gatewayFaults === undefined ? {} : { faults: options.gatewayFaults }),
    });
    const effects = new DeliveryEffectBridge(db, clock);
    const facts = new HostFacts(db, clock);
    const sessionDirFor = (key: RunKey): string => join(rootDir, 'runs', key.runNamespace, key.runId, 'session');
    const coordinator = new DeliveryCoordinator(db, clock, {
      authority: (envelope: DeliveryEnvelope) => assertDeliveryAuthority(db, clock, envelope),
      sessionDirFor,
      effects: {
        seal: (envelope: DeliveryEnvelope) => effects.sealCompleteDeliverySet(envelope.operationId),
        record: (itemId, state, kind, evidence, artifactRef) => { effects.record(itemId, state, kind, evidence, artifactRef); },
        sealAdoption: (operationId, envelope) => {
          const operation = db.prepare('SELECT work_item_id FROM api_operation WHERE id=?').get(operationId) as { work_item_id?: string | null } | undefined;
          return effects.sealAdoption(operationId, {
            runId: envelope.recipient.runId, epoch: Number(envelope.recipient.leaseEpoch ?? 0),
            assignmentId: String(envelope.recipient.assignmentId), leaseEpoch: Number(envelope.recipient.leaseEpoch ?? 0),
            ...(operation?.work_item_id === null || operation?.work_item_id === undefined ? {} : { workItemId: String(operation.work_item_id) }),
          });
        },
        recordAdoption: (itemId, artifactRef, adoptedRevision) => { effects.record(itemId, 'settled', 'adoption_recorded', { adoptedRevision }, artifactRef); },
      },
    });
    const service = new ServiceDeliveryCoordinator(db, clock, e010, { sessionDirFor });
    const jobs = new FakeJobService({
      db, clock,
      ...(options.jobDeadlineMs === undefined ? {} : { deadlineMs: options.jobDeadlineMs }),
      ...(options.jobWaitMs === undefined ? {} : { waitMs: options.jobWaitMs }),
    });
    let turnResolver: (keyId: string) => string = keyId => `run:${keyId}`;
    const childEntryPath = options.childEntryPath ?? join(dirname(fileURLToPath(import.meta.url)), 'child-entry-f1c.ts');
    const childEntrySha256 = options.childEntrySha256 ?? sha256Hex(readFileSync(childEntryPath));

    const host = await RunHost.create({
      db, clock, rootDir,
      childEntryPath, childEntrySha256,
      identity: options.identity,
      upstreamBaseUrl: options.upstreamBaseUrl,
      policySchemaPath: options.policySchemaPath,
      catalogProfile: options.catalogProfile ?? 'm0.3.1-v10',
      enableWorker: true,
      enableF1cTools: true,
      ...(options.slots === undefined ? {} : { slots: options.slots }),
      timeouts: { sdkReadyMs: 180_000, stopExitMs: 8_000, stopSettleMs: 2_000 },
      capabilityFactory: context => gateway.issue(context),
      onStartConfirmed: confirmation => gateway.confirmStart(confirmation),
      onToolOutcome: outcome => { gateway.recordToolOutcome(outcome.runKeyId, outcome.toolCallId, outcome.executed); },
      toolAuthorizer: context => authorizeTool(db, gateway, context),
      onDeliveryEvent: event => sinkDeliveryEvent(db, rootDir, coordinator, service, event, options.workbenchTurns === true),
      toolHandler: async (context: ToolCallContext) => {
        if (options.onTool) { const value = await options.onTool(context); if (value !== undefined) return value; }
        return handleToolCall(db, clock, jobs, facts, id => turnResolver(id), context);
      },
    });
    const batches = new DeliveryBatchCoordinator(db, clock);
    const wakeup = new SpaceWakeup({ db, clock, batches });
    const lifecycle = new AssignmentLifecycle({ db, clock });
    const controlEffects = new ControlEffectProducer({
      db, clock, repo: e010,
      ...(options.faults?.sealFaultOnce === undefined ? {} : { sealFaultOnce: options.faults.sealFaultOnce }),
    });
    const instance = new ControlHost(options, {
      e010, gateway, host, coordinator, service, effects, facts, w2d, jobs, lifecycle, controlEffects, wakeup, readCommandFacts,
    });
    turnResolver = keyId => instance.turnOf(keyId);
    return instance;
  }

  turnOf(keyId: string): string { return this.#turns.get(keyId) ?? `run:${keyId}`; }

  /**
   * The same handler a child's tool call reaches, callable by the composed host itself (used by the
   * scope checks to read one object under a specific run's authority).
   */
  async toolCall(context: ToolCallContext): Promise<unknown> {
    return handleToolCall(this.#db, this.#clock, this.jobs, this.facts, keyId => this.turnOf(keyId), context);
  }

  noteTurn(keyId: string, turnId: string): void { this.#turns.set(keyId, turnId); }

  /* ------------------------------------------------------------------ entries ---- */

  submitInput(raw: unknown): OperationView { return this.e010.submitInput(raw); }

  submitControl(raw: unknown): OperationView { return this.e010.submitControl(raw); }

  readOperation(operationId: string): OperationView { return this.e010.readOperation(operationId); }

  /**
   * D4 execution-slot census/admission view (production: 4 Worker/Reviewer + 1 Router per Space).
   *
   * D4 wiring point for the production composition entry (`api-v2/main.ts`, api-cli owns it):
   *
   *   const host = await ControlHost.create({
   *     ...,
   *     slots: DEFAULT_EXECUTION_SLOT_LIMITS,   // 4 Worker/Reviewer + 1 Router, explicit
   *   });
   *   host.slots.census(spaceId)      // durable occupancy / bindings
   *   host.slots.waiting(spaceId)     // durable waiting work items
   *   host.slots.recover(spaceId)     // restart re-check (UNKNOWN stays counted)
   *
   * The low-level legacy compositions (F1a/F1b/F1d fixtures, old ControlHost batches) omit
   * `slots`; they keep the previous behaviour of "capacity gate not installed" rather than getting
   * a different capacity, and their `host.slots` census still reads the same durable facts.
   */
  get slots(): ExecutionSlots { return this.host.slots; }

  /** Whether this host's store has the D4 capacity gate installed (explicit production wiring). */
  get slotsEnabled(): boolean { return this.host.slotsEnabled; }

  wake(spaceId: string): WakeDecision { return this.wakeup.integrate(spaceId, 'host'); }

  /** One host batch: wake decision -> dispatch durable pending operations -> jobs -> cursor. */
  async processSpace(spaceId: string): Promise<SpaceRunReport> {
    const decision = this.wakeup.integrate(spaceId, 'host');
    // Facts that arrive *during* dispatch are not part of this batch's coverage: acknowledge only
    // the cursor observed when the scan started, so a mid-batch input wakes the next batch.
    const scanCursor = this.wakeup.cursor(spaceId);
    const reports: OperationReport[] = [];
    let blocked = false;
    if (decision.wake) {
      for (const operationId of this.pendingOperations(spaceId)) {
        const report = await this.dispatch(operationId);
        reports.push(report);
        blocked ||= report.blocked;
      }
    }
    const jobs = [...this.jobs.tick()];
    for (const event of jobs) this.#noteJobTurn(event);
    // Nothing pending: advancing to the current cursor is safe (there is no uncovered operation).
    const remaining = this.pendingOperations(spaceId).length;
    const cursor = reports.length > 0 || remaining > 0 ? scanCursor : this.wakeup.cursor(spaceId);
    this.wakeup.acknowledge(spaceId, { cursor, outcome: blocked ? 'blocked' : reports.length > 0 ? 'processed' : 'sleeping' });
    return { spaceId, wake: decision, operations: reports, jobs, cursor };
  }

  /**
   * Operations this batch must still work on: an unsealed inventory, or a sealed required inventory
   * with at least one member that has no terminal fact yet (a crash between seal and effect).
   * A stale control decision (superseded by a newer accepted control) is excluded and never retried.
   */
  pendingOperations(spaceId: string): readonly string[] {
    const rows = this.#db.prepare(
      `SELECT o.id FROM api_operation o JOIN api_operation_receipt r ON r.operation_id=o.id
        WHERE o.space_id=? AND r.state IN ('applied','blocked')
          AND NOT EXISTS (SELECT 1 FROM idempotency st WHERE st.key='f1c:stale-op:v1:'||o.id)
          AND (
            EXISTS (SELECT 1 FROM operation_effect_set s WHERE s.operation_id=o.id AND s.sealed=0)
            OR EXISTS (
              SELECT 1 FROM operation_effect_item i
                JOIN operation_effect_set s2 ON s2.operation_id=i.operation_id AND s2.domain=i.domain
               WHERE i.operation_id=o.id AND s2.sealed=1 AND s2.disposition='required'
                 AND NOT EXISTS (SELECT 1 FROM operation_effect_fact f WHERE f.item_id=i.id AND f.state IN ('settled','failed','unknown')))
            OR EXISTS (
              SELECT 1 FROM operation_effect_item i3
                JOIN idempotency p ON p.key='f1c:job-effect-pending:v1:'||i3.id
               WHERE i3.operation_id=o.id)
            OR EXISTS (
              SELECT 1 FROM operation_effect_item i4
               WHERE i4.operation_id=o.id AND i4.domain='job'
                 AND EXISTS (SELECT 1 FROM idempotency tr
                              WHERE tr.key IN ('f1c:job-notice:v1:'||i4.job_id, 'f1c:job-reconciled:v1:'||i4.job_id))
                 AND NOT EXISTS (SELECT 1 FROM operation_effect_fact f4 WHERE f4.item_id=i4.id AND f4.state IN ('settled','failed')))
          )
        ORDER BY o.created_at, o.id`,
    ).all(spaceId) as Array<{ id: string }>;
    return rows.map(row => String(row.id));
  }

  /** The operation that currently owns this control target, or null when nothing is applied. */
  #currentControl(operationId: string): { intentId: string | null; version: number; mode: string } | null {
    const operation = this.#db.prepare('SELECT intent_id FROM api_operation WHERE id=?').get(operationId) as { intent_id?: string } | undefined;
    if (!operation?.intent_id) return null;
    const intent = this.#db.prepare('SELECT target_id FROM control_intent WHERE id=?').get(String(operation.intent_id)) as { target_id?: string } | undefined;
    if (!intent?.target_id) return null;
    const row = this.#db.prepare('SELECT version,mode FROM control_current WHERE id=?').get(String(intent.target_id)) as { version?: number; mode?: string } | undefined;
    const latest = this.#db.prepare('SELECT intent_id FROM control_policy_fact WHERE target_id=? ORDER BY version DESC LIMIT 1').get(String(intent.target_id)) as { intent_id?: string } | undefined;
    return { intentId: latest?.intent_id === undefined ? null : String(latest.intent_id), version: Number(row?.version ?? 0), mode: String(row?.mode ?? 'run') };
  }

  /** A control decision is stale when a newer accepted control already owns the same target. */
  isStaleControl(operationId: string): boolean {
    const operation = this.#db.prepare('SELECT intent_id,action FROM api_operation WHERE id=?').get(operationId) as { intent_id?: string; action?: string } | undefined;
    if (!operation?.intent_id || !operation.action || operation.action === 'archive') return false;
    const current = this.#currentControl(operationId);
    if (!current) return true;
    return current.intentId !== String(operation.intent_id);
  }

  #markStale(operationId: string, reason: string): void {
    this.#db.prepare('INSERT OR IGNORE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
      'f1c:stale-op:v1:' + operationId, sha256Hex(reason),
      stableJson({ schemaVersion: 'pisa.f1c-stale-op.v1', operationId, reason, at: new Date(this.#clock.now()).toISOString() }),
      new Date(this.#clock.now()).toISOString(),
    );
  }

  /**
   * D2/D4 retry mapper. A *recoverable* refusal must end as a `blocked` report: throwing would
   * abort `processSpace` and the durable operation would never be retried. Only conditions with a
   * proven-safe retry path are mapped here; everything else is re-thrown (failures stay visible).
   *
   * | condition | action |
   * |---|---|
   * | `E_STALE_CONTEXT` | superseded control: write the stale marker, block, never retry |
   * | `E_STALE_EPOCH` with a lease-recovery reason | block; no stale marker, old writer not taken over |
   * | `E_ADMISSION_LIMIT` (execution slots) | block; the prepared assignment/run record is kept |
   */
  #staleOrRethrow(error: unknown, operationId: string, base: { operationId: string; kind: string; action?: string; receipt: string }, steps: string[]): OperationReport {
    if (error instanceof AppError && error.code === 'E_STALE_CONTEXT') {
      this.#markStale(operationId, 'superseded-control');
      steps.push('control:stale-at-start');
      return { ...base, effect: String(this.e010.readOperation(operationId).effect), steps, blocked: true, stopProofs: [] };
    }
    if (error instanceof AppError && error.code === 'E_ADMISSION_LIMIT') {
      const details = error.details ?? {};
      const kind = String(details.kind ?? 'worker') as ExecutionSlotKind;
      steps.push(`slots:full:${kind}`);
      return {
        ...base, effect: String(this.e010.readOperation(operationId).effect), steps, blocked: true, stopProofs: [],
        detail: {
          reason: 'execution-slots', code: error.code,
          slotKind: kind, slotKey: details.slotKey, active: details.active, limit: details.limit, spaceId: details.spaceId,
          bindings: details.bindings, occupants: details.occupants,
        },
      };
    }
    if (error instanceof AppError && error.code === 'E_STALE_EPOCH') {
      const details = error.details ?? {};
      const reason = String(details.reason ?? '');
      if (RECOVERABLE_LEASE_REASONS.has(reason)) {
        const purpose = details.purpose === 'revise' ? 'revise' : 'resume';
        steps.push(reason === 'lease-expired-unproven' ? `${purpose}:lease-expired-unproven` : `control:stale-epoch:${reason}`);
        return {
          ...base, effect: String(this.e010.readOperation(operationId).effect), steps, blocked: true, stopProofs: [],
          detail: {
            reason, code: error.code,
            ...(details.assignmentId === undefined ? {} : { assignmentId: details.assignmentId }),
            ...(details.runId === undefined ? {} : { runId: details.runId }),
            ...(details.state === undefined ? {} : { state: details.state }),
            ...(details.leaseUntil === undefined ? {} : { leaseUntil: details.leaseUntil }),
            ...(details.proof === undefined ? {} : { proof: details.proof }),
            ...(details.osObservation === undefined ? {} : { osObservation: details.osObservation }),
          },
        };
      }
    }
    throw error;
  }

  /* ----------------------------------------------------------------- dispatch ---- */

  async dispatch(operationId: string): Promise<OperationReport> {
    const view = this.e010.readOperation(operationId);
    const steps: string[] = [];
    const kind = String(view.kind);
    const action = view.action === undefined ? undefined : String(view.action);
    const base = { operationId, kind, ...(action === undefined ? {} : { action }), receipt: String(view.receipt.state) };
    if (view.receipt.state === 'pending') return { ...base, effect: String(view.effect), steps, blocked: true, stopProofs: [] };
    if (view.receipt.state === 'rejected') return { ...base, effect: String(view.effect), steps: ['rejected:no-effects'], blocked: false, stopProofs: [] };
    if (kind === 'worker_input') {
      const detail = await this.deliverWorkerInput(operationId);
      return { ...detail, receipt: String(view.receipt.state) };
    }
    if (kind === 'router_input') {
      const detail = await this.deliverRouterInput(operationId);
      return { ...detail, receipt: String(view.receipt.state) };
    }
    if (kind === 'question_answer') {
      // A question answer is consumed by the store itself; no delivery domain applies.
      return { ...base, effect: String(view.effect), steps: ['question-answer:store-only'], blocked: false, stopProofs: [] };
    }
    if (kind !== 'control') throw new AppError('E_VALIDATION', 'Unknown operation kind', { details: { operationId, kind } });
    if (action !== 'archive' && this.isStaleControl(operationId)) {
      this.#markStale(operationId, 'superseded-control');
      return { ...base, effect: String(view.effect), steps: ['control:stale-superseded'], blocked: true, stopProofs: [] };
    }
    if (action === 'pause' || action === 'cancel' || action === 'revise') {
      try {
        const outcome = await this.#stopPhase(view, action, steps);
        if (action === 'revise' && !outcome.blocked) await this.#startRevisionRun(view, steps, outcome.stopProofs);
        const after = this.e010.readOperation(operationId);
        return {
          ...base, effect: String(after.effect), steps, blocked: outcome.blocked, stopProofs: outcome.stopProofs,
          detail: { domains: domainState(after) },
        };
      } catch (error) {
        return this.#staleOrRethrow(error, operationId, base, steps);
      }
    }
    if (action === 'resume') {
      try {
        const outcome = await this.#resume(view, steps);
        const after = this.e010.readOperation(operationId);
        return { ...base, effect: String(after.effect), steps, blocked: outcome.blocked, stopProofs: [], detail: { domains: domainState(after) } };
      } catch (error) {
        return this.#staleOrRethrow(error, operationId, base, steps);
      }
    }
    if (action === 'archive') return { ...base, effect: String(view.effect), steps: ['archive:link-owned-by-store'], blocked: false, stopProofs: [] };
    throw new AppError('E_VALIDATION', 'Unknown control action', { details: { operationId, action } });
  }

  /* -------------------------------------------------------------- stop phase ---- */

  async #stopPhase(view: OperationView, action: 'pause' | 'cancel' | 'revise', steps: string[]): Promise<{ blocked: boolean; stopProofs: StopReport[] }> {
    const operationId = view.operationId;
    const inventory = this.controlEffects.enumerate(operationId);
    const stopProofs: StopReport[] = [];
    let blocked = false;
    const effects = view.effects as Record<string, { complete: boolean; disposition: string; items: readonly { id: string; target: Record<string, unknown> }[] }>;

    if (!effects.runner.complete) {
      const members = inventory.domains.runner;
      this.controlEffects.seal(operationId, 'runner', members);
      steps.push(`runner:seal:${members.length}:${members.length === 0 ? 'not_applicable' : 'required'}`);
      blocked = await this.#stopRunnerMembers(operationId, members, stopProofs, steps, action);
    } else {
      // Sealed is not the same as done: an interrupted stop must continue for the members that
      // still have no fact. The sealed membership itself is never re-opened or expanded.
      steps.push('runner:already-sealed');
      if (effects.runner.disposition === 'required') {
        const members = effects.runner.items.map(item => ({
          goal: 'stopped' as const, runNamespace: 'core' as const, runId: String(item.target.runId),
          epoch: Number(item.target.epoch ?? 0),
          ...(item.target.assignmentId === undefined ? {} : { assignmentId: String(item.target.assignmentId) }),
          ...(item.target.leaseEpoch === undefined ? {} : { leaseEpoch: Number(item.target.leaseEpoch) }),
        }));
        blocked = await this.#stopRunnerMembers(operationId, members, stopProofs, steps, action) || blocked;
      }
    }

    if (!effects.job.complete) {
      const members = inventory.domains.job;
      this.controlEffects.seal(operationId, 'job', members);
      steps.push(`job:seal:${members.length}`);
      if (members.length === 0) steps.push('job:not-applicable');
      else blocked = await this.#settleJobMembers(operationId, members, action, steps) || blocked;
    } else {
      steps.push('job:already-sealed');
      if (effects.job.disposition === 'required') {
        const members = effects.job.items.map(item => ({
          goal: 'stopped' as const, runNamespace: 'core' as const, runId: String(item.target.runId), epoch: Number(item.target.epoch ?? 0),
          jobId: String(item.target.jobId),
        }));
        blocked = await this.#settleJobMembers(operationId, members, action, steps) || blocked;
      }
    }

    if (action === 'cancel') steps.push('cancel:policy-applied-close-pending');
    return { blocked, stopProofs };
  }

  /**
   * Pause keeps live Jobs running: no terminal fact is written for them and the operation stays
   * unresolved. Cancel/revise stop the affected Jobs and record only real terminal states.
   */
  async #settleJobMembers(
    operationId: string,
    members: readonly { jobId?: string; runId: string }[],
    action: 'pause' | 'cancel' | 'revise',
    steps: string[],
  ): Promise<boolean> {
    const proofs: Record<string, JobStopProof> = {};
    let live = false;
    for (const member of members) {
      const jobId = String(member.jobId ?? '');
      if (jobId === '') continue;
      const before = this.jobs.job(jobId);
      if (!before) continue;
      if (before.unknown) {
        // An unknown Job stays unresolved until a trusted reconciliation; a cancel is not proof.
        proofs[jobId] = { state: 'UNKNOWN', cause: 'unknown-unresolved', resultRef: null, executions: before.executions ?? 0 };
        live = true;
        steps.push(`job:unknown-unresolved:${jobId}`);
        continue;
      }
      if (action !== 'pause' && !['STOPPED', 'SUCCEEDED', 'FAILED'].includes(before.state)) {
        this.jobs.cancel({ jobId, taskId: String((this.#db.prepare('SELECT task_id FROM job WHERE id=?').get(jobId) as { task_id?: string })?.task_id ?? ''), reason: `${action}:run-stopped` });
      }
      const after = this.jobs.job(jobId);
      if (after && !['STOPPED', 'SUCCEEDED', 'FAILED'].includes(after.state)) { live = true; steps.push(`job:still-live:${jobId}:${after.state}`); continue; }
      proofs[jobId] = {
        state: after?.state ?? 'UNKNOWN', cause: after?.state === 'STOPPED' ? 'cancelled' : 'reconciled',
        resultRef: after?.resultRef ?? null, executions: after?.executions ?? 0,
      };
    }
    const written = this.controlEffects.recordJobsStopped(operationId, proofs);
    // A fact written by this retry also clears the durable intent that the lost notification left.
    for (const fact of written) {
      const itemId = String((fact as { itemId?: string }).itemId ?? '');
      if (itemId !== '') this.#db.prepare('DELETE FROM idempotency WHERE key=?').run('f1c:job-effect-pending:v1:' + itemId);
    }
    if (written.length > 0) steps.push(`job:terminal:${written.length}`);
    if (action === 'pause' && live) steps.push('job:pause-keeps-running');
    return live;
  }

  /** Stop each runner member and append only the facts that are still missing. */
  async #stopRunnerMembers(
    operationId: string,
    members: readonly { runId: string; assignmentId?: string; leaseEpoch?: number }[],
    stopProofs: StopReport[], steps: string[], action: 'pause' | 'cancel' | 'revise',
  ): Promise<boolean> {
    const proofs: Record<string, RunnerStopProof> = {};
    let blocked = false;
    for (const member of members) {
      const spawnedBefore = this.host.spawnAttempts.length;
      let stop: StopResult;
      try { stop = await this.host.stop({ runNamespace: 'core', runId: member.runId }); }
      catch (error) {
        stop = { runKeyId: runKeyId({ runNamespace: 'core', runId: member.runId }), state: 'unknown', proof: 'supervision_lost', exitCode: null, signal: null, exitEvent: false, osObservation: `stop-error:${String((error as Error)?.message ?? error)}`, version: 0 };
      }
      const state = this.#proofState(stop);
      stopProofs.push({ runId: member.runId, state, proof: stop.proof, osObservation: stop.osObservation, spawned: this.host.spawnAttempts.length - spawnedBefore });
      proofs[member.runId] = {
        state, proof: stop.proof, exitCode: stop.exitCode, signal: stop.signal, osObservation: stop.osObservation, version: stop.version,
        ...(stop.state === 'unknown' ? { reason: stop.proof } : {}),
      } as RunnerStopProof;
      if (state === 'stopped') steps.push(`runner:stopped:${member.runId}`);
      else { blocked = true; steps.push(`runner:unknown:${member.runId}:${stop.proof}`); }
    }
    // Facts can only be appended after sealing; unknown is preserved, never rewritten as stopped.
    this.controlEffects.recordRunnerStopped(operationId, proofs);
    // A proven stop also releases the assignment's write authority; the row stays as history.
    for (const proof of stopProofs) {
      if (proof.state !== 'stopped') continue;
      const run = this.#db.prepare('SELECT assignment_id FROM w2f_run WHERE id=?').get(proof.runId) as { assignment_id?: string | null } | undefined;
      if (run?.assignment_id === null || run?.assignment_id === undefined) continue;
      try {
        const released = this.lifecycle.release(String(run.assignment_id), `control:${action}:stopped`);
        if (released.changed === 1) steps.push(`assignment:released:${String(run.assignment_id)}`);
      } catch { /* keep the stop proof; a later pass may release it */ }
    }
    return blocked;
  }

  #proofState(stop: StopResult): 'stopped' | 'unknown' {
    if (this.#options.faults?.fakeStopProof === 'kill-only') return 'unknown';
    if (stop.state === 'stopped' && (stop.proof === 'exit_observed' || stop.proof === 'already_stopped')) return 'stopped';
    return 'unknown';
  }

  /* ------------------------------------------------------------ resume / revise ---- */

  async #prepareFreshRun(view: OperationView, steps: string[], purpose: 'resume' | 'revise'): Promise<{ taskId: string; spaceId: string; revision: number; assignmentId: string; runId: string }> {
    const operation = this.#db.prepare('SELECT * FROM api_operation WHERE id=?').get(view.operationId) as Record<string, unknown>;
    const taskId = String((view.target as { taskId?: string }).taskId ?? operation.task_id ?? '');
    const spaceId = String(operation.space_id);
    const task = this.#db.prepare('SELECT * FROM task WHERE id=?').get(taskId) as Record<string, unknown> | undefined;
    if (!task) throw new AppError('E_NOT_FOUND', 'task', { details: { taskId } });
    if (task.closed_at) throw new AppError('E_STALE_CONTEXT', 'Task is closed', { details: { taskId } });
    const revision = Number(task.revision);
    // Re-read the current control owner before any side effect: an accepted resume/revise that was
    // later superseded (for example by a cancel) must never start a Worker.
    if (this.isStaleControl(view.operationId)) {
      throw new AppError('E_STALE_CONTEXT', 'control decision was superseded', { details: { reason: 'stale-control', operationId: view.operationId } });
    }
    // A retry must continue the run this same operation already prepared instead of treating its own
    // successful start as an old live run. The record is written before the spawn, so a crash at any
    // later point still finds the run and the assignment that belong to this decision.
    const prepared = this.#preparedFreshRun(view.operationId);
    if (prepared !== null && prepared.revision === revision) {
      const recordedRun = this.#db.prepare('SELECT state FROM w2f_run WHERE id=?').get(prepared.runId) as { state?: string } | undefined;
      const recordedAssignment = this.lifecycle.assignment(prepared.assignmentId);
      const assignmentLive = recordedAssignment !== null && ['active', 'recovering'].includes(String(recordedAssignment.status));
      const leaseExpired = recordedAssignment !== null && isLeaseExpired(recordedAssignment, this.#clock.now());
      const liveHere = this.host.livePid({ runNamespace: 'core', runId: prepared.runId }) !== null;
      if (recordedRun !== undefined && assignmentLive && !leaseExpired && liveHere
        && ['ready', 'starting'].includes(String(recordedRun.state))) {
        // The operation's own live attempt is still supervised by this host: continue it; a retry
        // must never prepare a second identity for the same decision.
        this.lifecycle.assertFreshStartAllowed(taskId, { ignoreRunId: prepared.runId });
        steps.push(`fresh-run:reused:${prepared.runId}`);
        await this.host.awaitStarted({ runNamespace: 'core', runId: prepared.runId });
        if (this.#options.faults?.afterStartAwait) await this.#options.faults.afterStartAwait({ runId: prepared.runId, purpose });
        await this.#assertStartedRunCurrent(view, prepared.assignmentId, prepared.runId, steps);
        this.#markWorkItemRunning(taskId, revision, prepared.runId, prepared.assignmentId, purpose, steps);
        return { taskId, spaceId, revision, assignmentId: prepared.assignmentId, runId: prepared.runId };
      }
      if (recordedRun === undefined) {
        // `RunStore.insertWorkerStarting` commits *before* `spawn`, so the absence of a w2f_run row
        // is durable proof that this attempt never reached the process boundary (D2 rule a).
        if (assignmentLive && !leaseExpired) {
          // Registered but never started, lease still this operation's own: continue that identity.
          this.lifecycle.assertFreshStartAllowed(taskId, { ignoreRunId: prepared.runId });
          steps.push(`fresh-run:resumed-assignment:${prepared.assignmentId}`);
          await this.#startPreparedRun(view, {
            runId: prepared.runId, assignmentId: prepared.assignmentId, taskId, spaceId, revision, purpose,
          }, steps);
          return { taskId, spaceId, revision, assignmentId: prepared.assignmentId, runId: prepared.runId };
        }
        if (assignmentLive) {
          // Expired + never spawned: the old lease is released in its own transaction and a new
          // persistent monotonic attempt identity follows. Old operation/hold rows stay readable.
          const released = this.lifecycle.releaseExpired({
            assignmentId: prepared.assignmentId,
            reason: `${purpose}:lease-expired-never-started`,
            proof: { kind: 'never-spawned', evidenceRef: `f1c:lease:${prepared.runId}:no-w2f-run-row` },
          });
          steps.push(released.alreadyReleased
            ? `assignment:already-released:${prepared.assignmentId}`
            : `assignment:released:${prepared.assignmentId}`);
        }
      } else {
        const recordedState = String(recordedRun.state);
        if (assignmentLive && !leaseExpired) {
          // A live lease this host does not supervise belongs to another writer: keep blocking
          // instead of spawning a second worker for the same Task.
          throw new AppError('E_STALE_EPOCH', 'assignment lease is live under another writer', {
            details: {
              reason: 'live-writer-elsewhere', purpose, assignmentId: prepared.assignmentId,
              runId: prepared.runId, state: recordedState, leaseUntil: recordedAssignment?.leaseUntil,
            },
          });
        }
        if (assignmentLive) {
          // The lease expired, but only a real process/OS stop proof may revoke the old writer.
          // A registered-but-unstarted row (`starting`, pid NULL) is UNKNOWN: it stays blocking.
          // A run this host does not supervise is proven through its durable identity + a fresh OS
          // observation (not-found or PID-reuse); this host's own child goes through stop().
          const stop = await this.host.provePreviousWriterStopped({ runNamespace: 'core', runId: prepared.runId });
          if (this.#proofState(stop) !== 'stopped') {
            throw new AppError('E_STALE_EPOCH', 'assignment lease expired and the previous writer is not provably stopped', {
              details: {
                reason: 'lease-expired-unproven', purpose, assignmentId: prepared.assignmentId,
                runId: prepared.runId, state: recordedState, leaseUntil: recordedAssignment?.leaseUntil,
                proof: stop.proof, osObservation: stop.osObservation,
              },
            });
          }
          const released = this.lifecycle.releaseExpired({
            assignmentId: prepared.assignmentId,
            reason: `${purpose}:lease-expired-run-stopped`,
            proof: {
              kind: stop.proof === 'already_stopped' ? 'already-stopped' : 'exit-observed',
              evidenceRef: `f1c:lease:${prepared.runId}:${stop.proof}:${stop.osObservation}`.slice(0, 512),
            },
          });
          steps.push(released.alreadyReleased
            ? `assignment:already-released:${prepared.assignmentId}`
            : `assignment:released:${prepared.assignmentId}`);
        } else if (recordedState !== 'stopped') {
          // A released lease with a non-stopped run: the writer identity is unproven, so no new
          // writer may start. A provably stopped run is safe to continue from.
          throw new AppError('E_STALE_EPOCH', 'prepared run has no live lease and is not provably stopped', {
            details: { reason: 'run-without-lease', purpose, assignmentId: prepared.assignmentId, runId: prepared.runId, state: recordedState },
          });
        }
      }
    }
    this.lifecycle.assertFreshStartAllowed(taskId);
    steps.push('fresh-start:allowed');
    const old = this.lifecycle.activeAssignment(taskId);
    if (old) {
      this.lifecycle.release(old.id, `${purpose}:superseded`);
      steps.push(`assignment:released:${old.id}`);
    }
    // A persistent attempt ordinal keeps the identity unique even when a retry runs on the same
    // ManualClock, instead of relying on time movement to avoid a primary-key collision. It is
    // derived from durable assignment rows (never deleted), so it is monotonic across restarts.
    const attempt = this.lifecycle.nextAttemptOrdinal(taskId);
    const runId = `${purpose === 'resume' ? 'core-resume' : 'core-revise'}-${sha256Hex(stableJson([view.operationId, revision, this.#clock.now(), attempt])).slice(0, 16)}`;
    const leaseMs = this.#options.leaseMs ?? 3_600_000;
    const assignment = this.lifecycle.create({
      taskId, runId, sessionId: `session-${runId}`, owner: this.#options.leaseOwner ?? 'f1c-host', leaseEpoch: 0,
      leaseUntil: new Date(this.#clock.now() + leaseMs).toISOString(),
    });
    steps.push(`assignment:created:${assignment.id}`);
    // Durable intent: this operation owns exactly this fresh run.
    this.#rememberFreshRun(view.operationId, { purpose, runId, assignmentId: assignment.id, taskId, spaceId, revision });
    // Async boundary: the policy may have moved while the assignment was prepared. Re-check right
    // before the spawn and release the fresh assignment when the decision is already stale.
    if (this.isStaleControl(view.operationId)) {
      try { this.lifecycle.release(assignment.id, 'stale-control'); } catch { /* best effort */ }
      throw new AppError('E_STALE_CONTEXT', 'control decision was superseded before start', { details: { reason: 'stale-control', operationId: view.operationId } });
    }
    await this.#startPreparedRun(view, { runId, assignmentId: assignment.id, taskId, spaceId, revision, purpose }, steps);
    return { taskId, spaceId, revision, assignmentId: assignment.id, runId };
  }

  async #resume(view: OperationView, steps: string[]): Promise<{ blocked: boolean }> {
    const operationId = view.operationId;
    const effects = view.effects as Record<string, { complete: boolean }>;
    if (!effects.runner.complete) {
      const prepared = await this.#prepareFreshRun(view, steps, 'resume');
      this.controlEffects.seal(operationId, 'runner', [{
        goal: 'ready', runNamespace: 'core', runId: prepared.runId, epoch: 0,
        assignmentId: prepared.assignmentId, leaseEpoch: 0,
      }]);
      const run = this.#db.prepare('SELECT * FROM w2f_run WHERE id=?').get(prepared.runId) as Record<string, unknown>;
      this.controlEffects.recordRunnerReady(operationId, { [prepared.runId]: this.#readyProof(run) });
      steps.push(`runner:ready:${prepared.runId}`);
      return { blocked: await this.#sealResumeDomains(operationId, steps) };
    }
    // The runner is sealed. Repair only the members the real run state proves ready, then keep going
    // with every other domain: a crash after the ready fact must not strand job/delivery/adoption.
    const missing = this.#runnerItemsMissingFacts(operationId);
    const proofs: Record<string, RunnerReadyProof> = {};
    let allReady = true;
    for (const item of missing) {
      const runId = String(item.target.runId);
      const run = this.#db.prepare('SELECT * FROM w2f_run WHERE id=?').get(runId) as Record<string, unknown> | undefined;
      if (!run || String(run.state) !== 'ready') { allReady = false; continue; }
      proofs[runId] = this.#readyProof(run);
    }
    if (missing.length === 0) steps.push('runner:already-complete');
    else {
      this.controlEffects.recordRunnerReady(operationId, proofs);
      steps.push(`runner:ready-resumed:${Object.keys(proofs).length}`);
    }
    const blocked = await this.#sealResumeDomains(operationId, steps);
    return { blocked: blocked || !allReady };
  }

  #readyProof(run: Record<string, unknown>): RunnerReadyProof {
    return {
      pid: Number(run.pid ?? 0), creationTime: String(run.process_created_at ?? ''), bootId: String(run.boot_id ?? ''),
      sessionId: String(run.session_id ?? ''), nonce: String(run.handshake_nonce ?? ''),
      startedAt: String(run.updated_at ?? new Date(this.#clock.now()).toISOString()),
    };
  }

  /**
   * Resume owns four domains. Sealing and settling continue domain by domain, and one failing
   * domain never aborts the others: the operation is retried with whatever is still open.
   */
  async #sealResumeDomains(operationId: string, steps: string[]): Promise<boolean> {
    const domains = () => this.e010.readOperation(operationId).effects as unknown as Record<string, {
      complete: boolean; disposition: string; items: readonly { id: string; target: Record<string, unknown> }[];
    }>;
    if (!domains().job.complete) {
      try {
        const inventory = this.controlEffects.enumerate(operationId);
        this.controlEffects.seal(operationId, 'job', inventory.domains.job);
        steps.push(`job:seal:${inventory.domains.job.length}`);
      } catch (error) { steps.push(`job:seal-error:${String((error as AppError).code ?? 'unknown')}`); }
    } else steps.push('job:already-sealed');
    if (!domains().delivery.complete) {
      try { this.controlEffects.seal(operationId, 'delivery', []); steps.push('delivery:not-applicable'); }
      catch (error) { steps.push(`delivery:seal-error:${String((error as AppError).code ?? 'unknown')}`); }
    } else steps.push('delivery:already-sealed');
    // Resume itself adopts nothing: D1 allows an explicit not_applicable adoption set here.
    if (!domains().adoption.complete) {
      try { this.controlEffects.seal(operationId, 'adoption', []); steps.push('adoption:not-applicable'); }
      catch (error) { steps.push(`adoption:seal-error:${String((error as AppError).code ?? 'unknown')}`); }
    } else steps.push('adoption:already-sealed');
    let blocked = false;
    const job = domains().job;
    if (job.complete && job.disposition === 'required') {
      const members = job.items.map(item => ({ jobId: String(item.target.jobId), runId: String(item.target.runId) }));
      blocked = await this.#settleJobMembers(operationId, members, 'pause', steps);
    }
    blocked ||= this.#operationUnresolved(operationId);
    return blocked;
  }

  /** True while any sealed domain still has a member without a terminal fact, or a set is unsealed. */
  #operationUnresolved(operationId: string): boolean {
    const sets = this.e010.readOperation(operationId).effects as unknown as Record<string, {
      complete: boolean; disposition: string; items: readonly { state?: string | null }[];
    }>;
    for (const set of Object.values(sets)) {
      if (!set.complete) return true;
      if (set.disposition !== 'required') continue;
      if (set.items.some(item => !['settled', 'failed', 'unknown'].includes(String(item.state ?? '')))) return true;
    }
    return false;
  }

  async #assertStartedRunCurrent(view: OperationView, assignmentId: string, runId: string, steps: string[]): Promise<void> {
    if (!this.isStaleControl(view.operationId)) return;
    try { await this.host.stop({ runNamespace: 'core', runId }); } catch { /* unknown is kept */ }
    try { this.lifecycle.release(assignmentId, 'stale-control'); } catch { /* best effort */ }
    steps.push('control:stale-after-start');
    throw new AppError('E_STALE_CONTEXT', 'control decision was superseded while starting', { details: { reason: 'stale-control', operationId: view.operationId } });
  }

  #markWorkItemRunning(taskId: string, revision: number, runId: string, assignmentId: string, purpose: 'resume' | 'revise', steps: string[]): void {
    const workItemId = this.#currentWorkItemId(taskId, revision);
    if (workItemId === null) { steps.push('work-item:none'); return; }
    const current = this.lifecycle.workItem(workItemId);
    if (current && current.toState !== 'running') {
      this.lifecycle.advanceWorkItem({
        workItemId, taskId, taskRevision: revision, toState: 'running', runId, assignmentId,
        evidenceRef: `f1c:${purpose}:running:${runId}`,
      });
    }
    steps.push(`work-item:${workItemId}:running`);
  }

  /** Start one prepared identity, then revalidate the control and mark the WorkItem. */
  async #startPreparedRun(view: OperationView, identity: {
    runId: string; assignmentId: string; taskId: string; spaceId: string; revision: number; purpose: 'resume' | 'revise';
  }, steps: string[]): Promise<void> {
    if (this.#options.faults?.hostStartFailureOnce === true && !this.#hostStartFaultUsed) {
      this.#hostStartFaultUsed = true;
      throw new AppError('E_PROFILE_UNAVAILABLE', 'injected start failure before the run exists', { details: { reason: 'host-start-fault' } });
    }
    await this.host.start({
      protocol: 'pisa.runner.v2', runNamespace: 'core', runId: identity.runId, spaceId: identity.spaceId, role: 'worker',
      modelProfileId: this.#options.modelProfileId ?? 'mock-worker', modelProfileVersion: this.#options.modelProfileVersion ?? 1,
      historyMode: 'fresh', taskId: identity.taskId,
      expected: {
        policyVersion: Number((this.#db.prepare('SELECT policy_version FROM space WHERE id=?').get(identity.spaceId) as { policy_version: number }).policy_version),
        scopeVersion: this.#options.scopeVersion ?? 1, taskRevision: identity.revision,
      },
      binding: { kind: 'assignment', assignmentId: identity.assignmentId, leaseEpoch: 0 },
      budgetBinding: { kind: 'task', taskId: identity.taskId },
      tools: [...F1C_WORKER_TOOLS],
    });
    await this.host.awaitStarted({ runNamespace: 'core', runId: identity.runId });
    steps.push(`worker:started:${identity.runId}`);
    // The control may have moved while the child was starting. Withdraw the sending right, stop
    // the just-started run and close the decision as stale instead of writing it as a success.
    if (this.#options.faults?.afterStartAwait) await this.#options.faults.afterStartAwait({ runId: identity.runId, purpose: identity.purpose });
    await this.#assertStartedRunCurrent(view, identity.assignmentId, identity.runId, steps);
    this.#markWorkItemRunning(identity.taskId, identity.revision, identity.runId, identity.assignmentId, identity.purpose, steps);
  }

  #preparedFreshRun(operationId: string): { purpose: 'resume' | 'revise'; runId: string; assignmentId: string; revision: number } | null {
    const row = this.#db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get('f1c:fresh-run:v1:' + operationId) as { receipt_json?: string } | undefined;
    if (row === undefined) return null;
    try {
      const parsed = JSON.parse(String(row.receipt_json)) as Record<string, unknown>;
      const purpose = parsed.purpose === 'revise' ? 'revise' : parsed.purpose === 'resume' ? 'resume' : null;
      if (purpose === null || typeof parsed.runId !== 'string' || typeof parsed.assignmentId !== 'string') return null;
      return { purpose, runId: parsed.runId, assignmentId: parsed.assignmentId, revision: Number(parsed.revision ?? 0) };
    } catch { return null; }
  }

  #rememberFreshRun(operationId: string, input: { purpose: 'resume' | 'revise'; runId: string; assignmentId: string; taskId: string; spaceId: string; revision: number }): void {
    const now = new Date(this.#clock.now()).toISOString();
    this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
      'f1c:fresh-run:v1:' + operationId, sha256Hex(stableJson(input)),
      stableJson({ schemaVersion: 'pisa.f1c-fresh-run.v1', ...input, at: now }), now,
    );
  }

  #runnerItemsMissingFacts(operationId: string): Array<{ id: string; target: Record<string, unknown> }> {
    return (this.e010.readOperation(operationId).effects as Record<string, { items: readonly { id: string; target: Record<string, unknown> }[] }>).runner.items
      .filter(item => {
        const fact = this.#db.prepare("SELECT state FROM operation_effect_fact WHERE item_id=? AND state IN ('settled','failed','unknown') LIMIT 1").get(item.id);
        return fact === undefined;
      });
  }

  async #startRevisionRun(view: OperationView, steps: string[], stopProofs: readonly StopReport[]): Promise<void> {
    const operationId = view.operationId;
    if (stopProofs.some(proof => proof.state !== 'stopped')) {
      steps.push('revise:no-takeover-old-run-unproven');
      this.controlEffects.recordUnknown(operationId, 'delivery', 'revise-blocked-old-run-unknown');
      this.controlEffects.recordUnknown(operationId, 'adoption', 'revise-blocked-old-run-unknown');
      return;
    }
    const prepared = await this.#prepareFreshRun(view, steps, 'revise');
    const operation = this.#db.prepare('SELECT intent_id FROM api_operation WHERE id=?').get(operationId) as { intent_id?: string };
    const intent = this.#db.prepare('SELECT payload_json FROM control_intent WHERE id=?').get(String(operation.intent_id)) as { payload_json?: string };
    const payload = JSON.parse(String(intent.payload_json)) as { inputEventId?: string; objective?: string };
    const eventId = String(payload.inputEventId ?? '');
    const text = String(payload.objective ?? 'revision input');
    this.#attributeOrConfirm(eventId, prepared.taskId, prepared.revision, `f1c:revise:${operationId}`);
    steps.push(`revise:inbound-attributed:${eventId}`);
    const envelope: DeliveryEnvelope = {
      schemaVersion: 'pisa.delivery.v1', operationId, inputRef: `operation:${operationId}`, eventId, spaceId: prepared.spaceId,
      subject: { kind: 'task', taskId: prepared.taskId, taskRevision: prepared.revision },
      recipient: { kind: 'worker', id: `core:${prepared.runId}`, runNamespace: 'core', runId: prepared.runId, assignmentId: prepared.assignmentId, leaseEpoch: 0 },
      payloadDigest: sha256Hex(Buffer.from(text, 'utf8')), mode: 'append', attemptNo: 1,
    };
    if (this.#options.faults?.reviseEnqueueFaultOnce === true && !this.#reviseEnqueueFaultUsed) {
      this.#reviseEnqueueFaultUsed = true;
      throw new AppError('E_IO_TRANSIENT', 'injected revise enqueue failure', { details: { reason: 'revise-enqueue-fault' } });
    }
    // A retry continues on the identity this operation already prepared: an existing delivery row is
    // reused instead of being enqueued again, and a completed adoption is not repeated.
    this.coordinator.enqueue(envelope);
    const deliveryId = deliveryIdOf(envelope);
    steps.push(`revise:delivery-created:${deliveryId}`);
    const deliveryState = (): string => String(this.coordinator.row(deliveryId).state);
    if (['pending', 'dispatching'].includes(deliveryState())) {
      await this.coordinator.dispatch(deliveryId, () => {
        this.host.deliver({ runNamespace: 'core', runId: prepared.runId }, {
          deliveryId, envelope, envelopeDigest: envelopeDigest(envelope), text, mode: 'append',
        });
      });
    } else steps.push(`revise:delivery-reused:${deliveryState()}`);
    if (!['observed', 'settled'].includes(deliveryState())) {
      await waitFor(() => ['observed', 'settled'].includes(deliveryState()), 30_000, 'revise delivery observed');
    }
    steps.push('revise:delivery-observed');
    const adoption = (this.e010.readOperation(operationId).effects as unknown as Record<string, { complete: boolean }>).adoption;
    if (adoption?.complete === true) { steps.push('revise:already-adopted'); return; }
    if (deliveryState() === 'observed') {
      await this.#adoptDelivery(envelope, deliveryId, prepared.runId);
      steps.push('revise:adopted');
    } else {
      // The delivery committed its settlement together with adoption; a settled row without the
      // adoption effect is not reproduced here, so the gap is reported instead of being invented.
      steps.push('revise:adoption-unresolved-after-settlement');
    }
  }

  async #adoptDelivery(envelope: DeliveryEnvelope, deliveryId: string, runId: string): Promise<{ artifactId: string; digest: string }> {
    const row: DeliveryRow = this.coordinator.row(deliveryId);
    const observed = this.coordinator.observedReceipt(deliveryId);
    if (!observed) throw new AppError('E_EVIDENCE_INVALID', 'Delivery has no observed receipt', { details: { deliveryId } });
    const produced = await produceAdoptionArtifact({
      db: this.#db, clock: this.#clock, envelope, row, observed,
      evidenceDir: join(this.#rootDir, 'runs', 'core', runId, 'evidence'),
    });
    this.coordinator.adopt(deliveryId, { artifactId: produced.artifactId, artifactDigest: produced.digest, bytes: produced.bytes });
    return { artifactId: produced.artifactId, digest: produced.digest };
  }

  /* --------------------------------------------------------------- worker input ---- */

  /**
   * Deliver one accepted Router input to a live service Router run. The service RunKey/epoch comes
   * from `service_run`, never from the core namespace: a Router input is not a Worker delivery.
   * With no ready service run the input stays pending (blocked), so a later batch can deliver it.
   */
  async deliverRouterInput(operationId: string): Promise<OperationReport> {
    const steps: string[] = [];
    const operation = this.#db.prepare('SELECT * FROM api_operation WHERE id=?').get(operationId) as Record<string, unknown> | undefined;
    if (!operation) throw new AppError('E_NOT_FOUND', 'operation', { details: { operationId } });
    const view = this.e010.readOperation(operationId);
    const request = JSON.parse(String(operation.request_json)) as { text?: string; mode?: string };
    const spaceId = String(operation.space_id);
    const threadId = String(operation.thread_id ?? '');
    const subscription = this.#db.prepare('SELECT event_id FROM input_submission WHERE id=?').get(String(operation.input_id)) as { event_id?: string };
    const eventId = String(subscription.event_id);
    const serviceRun = this.#db.prepare(
      `SELECT r.id,r.owner_epoch FROM service_run r JOIN service_activity a ON a.id=r.activity_id
        WHERE a.space_id=? AND a.thread_id=?
          AND COALESCE((SELECT f.state FROM service_run_fact f WHERE f.run_id=r.id ORDER BY version DESC LIMIT 1),'starting')='ready'
        ORDER BY r.rowid DESC LIMIT 1`,
    ).get(spaceId, threadId) as { id?: string; owner_epoch?: number } | undefined;
    if (!serviceRun?.id) {
      steps.push('router:no-live-service-run');
      return { operationId, kind: 'router_input', receipt: String(view.receipt.state), effect: String(view.effect), steps, blocked: true, stopProofs: [], detail: { reason: 'no-live-service-run' } };
    }
    const runId = String(serviceRun.id);
    const ownerEpoch = Number(serviceRun.owner_epoch ?? 0);
    const text = String(request.text ?? '');
    const envelope: DeliveryEnvelope = {
      schemaVersion: 'pisa.delivery.v1', operationId, inputRef: `operation:${operationId}`, eventId, spaceId,
      subject: { kind: 'space_router' },
      recipient: { kind: 'router', id: `service:${runId}`, runNamespace: 'service', runId, ownerEpoch },
      payloadDigest: sha256Hex(Buffer.from(text, 'utf8')),
      mode: request.mode === 'steer' ? 'steer' : request.mode === 'next_turn' ? 'next_turn' : 'append', attemptNo: 1,
    };
    this.service.enqueue(envelope);
    const deliveryId = deliveryIdOf(envelope);
    steps.push(`router-delivery:created:${deliveryId}`);
    await this.service.dispatch(deliveryId, () => {
      this.host.deliver({ runNamespace: 'service', runId }, {
        deliveryId, envelope, envelopeDigest: envelopeDigest(envelope), text, mode: envelope.mode,
      });
    });
    await waitFor(() => this.service.row(deliveryId).state === 'observed', 30_000, 'router delivery observed');
    steps.push('router-delivery:observed');
    this.service.settle(deliveryId, {
      schemaVersion: 'pisa.service-delivery.v1', operationId, deliveryId, runId, ownerEpoch,
      settledAt: new Date(this.#clock.now()).toISOString(),
    });
    steps.push('router-delivery:settled');
    const after = this.e010.readOperation(operationId);
    return { operationId, kind: 'router_input', receipt: String(view.receipt.state), effect: String(after.effect), steps, blocked: false, stopProofs: [], detail: { deliveryId, domains: domainState(after) } };
  }

  /** Deliver one accepted worker input to the live assignment; adoption is recorded from bytes. */
  async deliverWorkerInput(operationId: string): Promise<OperationReport> {
    const steps: string[] = [];
    const operation = this.#db.prepare('SELECT * FROM api_operation WHERE id=?').get(operationId) as Record<string, unknown> | undefined;
    if (!operation) throw new AppError('E_NOT_FOUND', 'operation', { details: { operationId } });
    const view = this.e010.readOperation(operationId);
    const request = JSON.parse(String(operation.request_json)) as { text?: string; mode?: string };
    const taskId = String(operation.task_id);
    const revision = Number(operation.task_revision);
    const assignmentId = String(operation.assignment_id);
    const leaseEpoch = Number(operation.lease_epoch);
    const assignment = this.lifecycle.assignment(assignmentId);
    if (!assignment) throw new AppError('E_NOT_FOUND', 'assignment', { details: { assignmentId } });
    const subscription = this.#db.prepare('SELECT event_id FROM input_submission WHERE id=?').get(String(operation.input_id)) as { event_id?: string };
    const eventId = String(subscription.event_id);
    this.#attributeOrConfirm(eventId, taskId, revision, `f1c:input:${operationId}`);
    steps.push('input:attributed');
    const text = String(request.text ?? '');
    const envelope: DeliveryEnvelope = {
      schemaVersion: 'pisa.delivery.v1', operationId, inputRef: `operation:${operationId}`, eventId, spaceId: String(operation.space_id),
      subject: { kind: 'task', taskId, taskRevision: revision },
      recipient: { kind: 'worker', id: `core:${assignment.runId}`, runNamespace: 'core', runId: assignment.runId, assignmentId, leaseEpoch },
      payloadDigest: sha256Hex(Buffer.from(text, 'utf8')),
      mode: request.mode === 'steer' ? 'steer' : request.mode === 'next_turn' ? 'next_turn' : 'append', attemptNo: 1,
    };
    this.coordinator.enqueue(envelope);
    const deliveryId = deliveryIdOf(envelope);
    steps.push(`delivery:created:${deliveryId}`);
    await this.coordinator.dispatch(deliveryId, () => {
      this.host.deliver({ runNamespace: 'core', runId: assignment.runId }, {
        deliveryId, envelope, envelopeDigest: envelopeDigest(envelope), text, mode: envelope.mode,
      });
    });
    await waitFor(() => this.coordinator.row(deliveryId).state === 'observed', 30_000, 'worker delivery observed');
    steps.push('delivery:observed');
    await this.#adoptDelivery(envelope, deliveryId, assignment.runId);
    steps.push('adoption:recorded');
    const after = this.e010.readOperation(operationId);
    return { operationId, kind: 'worker_input', receipt: 'applied', effect: String(after.effect), steps, blocked: false, stopProofs: [], detail: { deliveryId, domains: domainState(after) } };
  }

  /* ------------------------------------------------------------------- close ---- */

  /**
   * Trusted budget reconciliation before a close. A reservation may only be released when this
   * snapshot positively proves that nothing can still spend it: every run of the Task stopped,
   * every Job terminal, and no Task-scoped unknown cost marker (task-unknown / pending tool /
   * anomaly). The record cites those observations; the close reader refuses to release any group
   * that has no such record, so "not found" can never become "usage cleared".
   */
  reconcileHold(taskId: string, groupIds?: readonly string[]): {
    readonly reconciled: readonly string[];
    readonly blocked: readonly { groupId: string; reason: string }[];
  } {
    const task = this.#db.prepare('SELECT id,space_id FROM task WHERE id=?').get(taskId) as { id?: string; space_id?: string } | undefined;
    if (!task?.id) throw new AppError('E_NOT_FOUND', 'task', { details: { taskId } });
    const liveRuns = (this.#db.prepare("SELECT id,state FROM w2f_run WHERE task_id=? AND state<>'stopped' ORDER BY id").all(taskId) as Array<{ id: string; state: string }>);
    const liveJobs = (this.#db.prepare("SELECT id,state FROM job WHERE task_id=? AND state NOT IN ('STOPPED','SUCCEEDED','FAILED') ORDER BY created_at").all(taskId) as Array<{ id: string; state: string }>);
    const unknown = readUnknownCostFacts(this.#db, taskId);
    const groups = groupIds === undefined
      ? (this.#db.prepare("SELECT DISTINCT group_id FROM reservation WHERE task_id=? AND state='reserved' ORDER BY group_id").all(taskId) as Array<{ group_id: string }>).map(row => String(row.group_id))
      : [...groupIds];
    const reconciled: string[] = [];
    const blocked: Array<{ groupId: string; reason: string }> = [];
    for (const groupId of groups) {
      if (liveRuns.length > 0) { blocked.push({ groupId, reason: `run-live:${liveRuns.map(run => `${run.id}:${run.state}`).join(',')}` }); continue; }
      if (liveJobs.length > 0) { blocked.push({ groupId, reason: `job-live:${liveJobs.map(job => `${job.id}:${job.state}`).join(',')}` }); continue; }
      if (unknown.taskUnknown.length > 0) { blocked.push({ groupId, reason: `task-unknown:${unknown.taskUnknown.map(item => item.requestId).join(',')}` }); continue; }
      if (unknown.pendingTools.length > 0) { blocked.push({ groupId, reason: `tool-pending:${unknown.pendingTools.join(',')}` }); continue; }
      if (unknown.anomalies.includes(groupId)) { blocked.push({ groupId, reason: 'budget-anomaly' }); continue; }
      const members = this.#db.prepare("SELECT id,account_id,task_id,request_id,state FROM reservation WHERE group_id=? ORDER BY id").all(groupId) as Array<Record<string, unknown>>;
      // An empty group proves nothing about later spending: no member existed to observe, so the
      // snapshot is not a usage proof and must not become a release record.
      if (members.length === 0) { blocked.push({ groupId, reason: 'hold-empty' }); continue; }
      if (members.some(member => String(member.task_id) !== taskId)) { blocked.push({ groupId, reason: 'hold-task-binding' }); continue; }
      // A stopped process and an empty query are not proof that usage is zero. Every still-held
      // request needs a sourced per-request fact from the trusted budget owner.
      const sources = this.#options.holdUsageEvidence?.({
        taskId, groupId,
        members: members.map(member => ({ id: String(member.id), requestId: String(member.request_id), state: String(member.state) })),
      }) ?? [];
      const proven: string[] = [];
      const proofs: Array<{ requestId: string; kind: string; evidenceRef: string }> = [];
      let unproven = false;
      for (const member of members) {
        if (String(member.state) !== 'reserved') continue;
        const requestId = String(member.request_id);
        const fact = sources.find(candidate => candidate.requestId === requestId
          && ['settled', 'zero_usage', 'never_sent'].includes(candidate.kind)
          && typeof candidate.evidenceRef === 'string' && candidate.evidenceRef.length > 0 && candidate.evidenceRef.length <= 96);
        if (!fact) { blocked.push({ groupId, reason: `usage-unproven:${requestId}` }); unproven = true; break; }
        proven.push(`${requestId}:${fact.kind}:${fact.evidenceRef}`);
        proofs.push({ requestId, kind: fact.kind, evidenceRef: fact.evidenceRef });
      }
      if (unproven) continue;
      const evidence = {
        schemaVersion: 'pisa.f1c-hold-reconciled.v1', taskId, groupId,
        runsStopped: (this.#db.prepare("SELECT id,state FROM w2f_run WHERE task_id=? ORDER BY id").all(taskId) as Array<Record<string, unknown>>).map(row => `${String(row.id)}:${String(row.state)}`),
        jobsTerminal: (this.#db.prepare('SELECT id,state FROM job WHERE task_id=? ORDER BY created_at').all(taskId) as Array<Record<string, unknown>>).map(row => `${String(row.id)}:${String(row.state)}`),
        reservations: members.map(member => `${String(member.id)}:${String(member.request_id)}:${String(member.state)}`),
        // The record is a proof about exactly this member set; the close reader re-checks it against
        // the reservations that exist at close time and refuses members created later.
        members: members.map(member => ({ id: String(member.id), requestId: String(member.request_id), state: String(member.state) })),
        usageEvidence: proven,
        // Structured, per-field proof: requestId/kind/evidenceRef keep their own contracts.
        usageProofs: proofs,
        reconciledAt: new Date(this.#clock.now()).toISOString(),
      };
      const evidenceRef = `f1c:hold:${groupId.slice(0, 24)}:${sha256Hex(stableJson(evidence)).slice(0, 24)}`;
      this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
        holdReconciledKey(groupId), sha256Hex(stableJson(evidence)),
        stableJson({
          taskId, groupId, evidenceRef, evidenceDigest: sha256Hex(stableJson(evidence)), usageEvidence: proven,
          usageProofs: proofs,
          // The stored proof names the members it observed; the close reader re-checks them.
          members: members.map(member => ({ id: String(member.id), requestId: String(member.request_id), state: String(member.state) })),
          at: evidence.reconciledAt,
        }),
        evidence.reconciledAt,
      );
      reconciled.push(groupId);
    }
    return { reconciled, blocked };
  }

  closeTask(input: {
    readonly taskId: string; readonly taskRevision: number; readonly commandId: string;
    readonly actor: { readonly kind: 'human' | 'router' | 'system'; readonly id: string };
    readonly policyVersion: number; readonly scopeVersion: number; readonly closure: CloseInput;
  }): { readonly state: string; readonly code?: string; readonly decisionId?: string; readonly closure?: string } {
    const space = this.#db.prepare('SELECT space_id FROM task WHERE id=?').get(input.taskId) as { space_id?: string } | undefined;
    if (!space?.space_id) throw new AppError('E_NOT_FOUND', 'task', { details: { taskId: input.taskId } });
    const command: Command = {
      schemaVersion: 'w2.command.v1.5', commandId: input.commandId, spaceId: String(space.space_id),
      actor: input.actor, expected: { policyVersion: input.policyVersion, scopeVersion: input.scopeVersion },
      kind: 'close', taskId: input.taskId, expectedTaskRevision: input.taskRevision, input: input.closure,
    };
    const trusted: TrustedExecutionContext = { authenticatedActor: input.actor };
    const result = this.w2d.submitCommand(command, trusted);
    const receipt = result.receipts[0] as { state?: string; code?: string; decisionId?: string } | undefined;
    const task = this.#db.prepare('SELECT closure FROM task WHERE id=?').get(input.taskId) as { closure?: string } | undefined;
    return {
      state: String(receipt?.state ?? 'unknown'),
      ...(receipt?.code === undefined ? {} : { code: receipt.code }),
      ...(receipt?.decisionId === undefined ? {} : { decisionId: receipt.decisionId }),
      ...(task?.closure === undefined || task.closure === null ? {} : { closure: task.closure }),
    };
  }

  /* ----------------------------------------------------------------- archive ---- */

  archiveTask(input: {
    readonly requestId: string; readonly spaceId: string; readonly taskId: string; readonly taskRevision: number;
    readonly policyVersion: number; readonly scopeVersion: number; readonly controlVersion: number;
  }): OperationView {
    return this.e010.submitControl({
      schemaVersion: 'pisa.control.v1', requestId: input.requestId, spaceId: input.spaceId,
      target: { kind: 'task', taskId: input.taskId }, kind: 'archive',
      expected: { policyVersion: input.policyVersion, scopeVersion: input.scopeVersion, taskRevision: input.taskRevision, controlVersion: input.controlVersion },
    });
  }

  /* -------------------------------------------------------------------- jobs ---- */

  startJob(input: { taskId: string; runId: string; leaseEpoch: number; actionId: string; params: Record<string, unknown>; requestId: string }): JobToolResult { return this.jobs.start(input); }

  jobStatus(input: { jobId: string; taskId: string; runId: string; turnId: string }): JobToolResult { return this.jobs.status(input); }

  jobCancel(input: { jobId: string; taskId: string; reason: string }): JobToolResult { return this.jobs.cancel(input); }

  tickJobs(): readonly JobTerminalEvent[] { return this.jobs.tick(); }

  jobToolBrokenInTurn(turnKey: string): boolean { return this.#jobToolBrokenTurns.has(turnKey); }

  markJobToolBroken(turnKey: string): void { this.#jobToolBrokenTurns.add(turnKey); }

  /* ---------------------------------------------------------------- recovery ---- */

  async recover(): Promise<Record<string, unknown>> {
    const tools = this.gateway.recoverPendingTools();
    const runs = await this.host.recover();
    const jobRecovery = this.jobs.recover();
    return { tools, runs, jobs: jobRecovery };
  }

  /**
   * Teardown with an explicit, non-swallowed report. Every resource is attempted even when an
   * earlier one fails; the caller decides how to record failures. A failure here is never evidence
   * of zero residue.
   */
  async dispose(): Promise<{ readonly ok: boolean; readonly failures: readonly string[]; readonly killed: number; readonly verified: number }> {
    const failures: string[] = [];
    let killed = 0;
    let verified = 0;
    try {
      const result = await this.host.cleanup();
      killed = result.killed;
      verified = result.verified;
      // A kill that cannot be verified is possible residue, not a successful teardown.
      if (killed !== verified) failures.push(`run-host cleanup: unverified-kill: killed=${killed} verified=${verified}`);
    } catch (error) { failures.push(`run-host cleanup: ${String((error as Error)?.message ?? error)}`); }
    try { await this.gateway.close(); } catch (error) { failures.push(`gateway close: ${String((error as Error)?.message ?? error)}`); }
    if (this.#options.faults?.disposeFailure) failures.push('injected: ' + this.#options.faults.disposeFailure);
    return { ok: failures.length === 0, failures, killed, verified };
  }

  /**
   * Abandon a host whose supervised processes are already gone (the database stays as it is).
   * Closes the local transports so the process can exit naturally; never waits for a child and
   * never claims the children were stopped.
   */
  async closeTransport(): Promise<{ readonly ok: boolean; readonly failures: readonly string[] }> {
    const failures: string[] = [];
    try { await this.host.cleanup(); } catch (error) { failures.push(`run-host transport: ${String((error as Error)?.message ?? error)}`); }
    try { await this.gateway.close(); } catch (error) { failures.push(`gateway close: ${String((error as Error)?.message ?? error)}`); }
    return { ok: failures.length === 0, failures };
  }

  spaceOfTask(taskId: string): string | null {
    const cached = this.#spaceOfTask.get(taskId);
    if (cached !== undefined) return cached;
    const row = this.#db.prepare('SELECT space_id FROM task WHERE id=?').get(taskId) as { space_id?: string } | undefined;
    if (row?.space_id === undefined) return null;
    this.#spaceOfTask.set(taskId, String(row.space_id));
    return String(row.space_id);
  }

  /* ----------------------------------------------------------------- helpers ---- */

  #onJobTerminal(event: JobTerminalEvent): void {
    // The terminal state and its notice/reconciliation record are already durable at this point, so
    // the next batch can rediscover the operation even when this notification never runs.
    if (this.#options.faults?.jobNotifySkipOnce === true && !this.#jobNotifySkipUsed) {
      this.#jobNotifySkipUsed = true;
      return;
    }
    const items = this.#db.prepare("SELECT id,operation_id FROM operation_effect_item WHERE domain='job' AND job_id=?").all(event.jobId) as Array<{ id: string; operation_id: string }>;
    for (const item of items) {
      const facts = this.#db.prepare('SELECT state FROM operation_effect_fact WHERE item_id=?').all(String(item.id)) as Array<{ state: string }>;
      // An unknown fact is repairable: a trusted terminal event (a real stop, or an explicit
      // reconciliation) must still be able to close the item, with the producer choosing the
      // reconciled evidence kind. Only settled/failed are final.
      if (facts.some(fact => ['settled', 'failed'].includes(fact.state))) continue;
      const now = new Date(this.#clock.now()).toISOString();
      const pendingKey = 'f1c:job-effect-pending:v1:' + String(item.id);
      // Durable intent first: the trusted terminal fact is already committed, so an effect write that
      // is lost must stay recoverable by the next dispatch instead of depending on this notification.
      this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
        pendingKey, sha256Hex(stableJson([event.jobId, event.state])),
        stableJson({
          schemaVersion: 'pisa.f1c-job-effect-pending.v1', operationId: String(item.operation_id), itemId: String(item.id),
          jobId: event.jobId, state: event.state, cause: event.cause, evidenceRef: event.evidenceRef, at: now,
        }),
        now,
      );
      if (this.#options.faults?.jobEffectFailureOnce === true && !this.#jobEffectFaultUsed) {
        this.#jobEffectFaultUsed = true;
        continue;
      }
      try {
        this.controlEffects.recordJobsStopped(String(item.operation_id), {
          [event.jobId]: { state: event.state, cause: event.cause, resultRef: event.resultRef, executions: this.jobs.executionCount(event.jobId) },
        });
        this.#db.prepare('DELETE FROM idempotency WHERE key=?').run(pendingKey);
      } catch { /* the durable intent above keeps the retry available */ }
    }
  }

  #noteJobTurn(event: JobTerminalEvent): void { this.#turns.set(`job:${event.jobId}`, String(this.#clock.now())); }

  /**
   * Attribute once. A retry after a crash may find the inbound already attributed to the same
   * Task/revision, which is the legitimate state to continue from; any other attribution is a
   * real conflict and is rethrown.
   */
  #attributeOrConfirm(eventId: string, taskId: string, taskRevision: number, evidenceRef: string): void {
    try {
      this.facts.attributeInbound({ eventId, taskId, taskRevision, evidenceRef });
      return;
    } catch (error) {
      const row = this.#db.prepare('SELECT attribution,task_id,task_revision FROM w2f_inbound WHERE event_id=?').get(eventId) as
        | { attribution?: string; task_id?: string | null; task_revision?: number | null }
        | undefined;
      const same = row?.attribution === 'attributed' && String(row.task_id ?? '') === taskId && Number(row.task_revision) === taskRevision;
      if (!same) throw error;
    }
  }

  #currentWorkItemId(taskId: string, revision: number): string | null {
    const row = this.#db.prepare(
      `SELECT work_item_id FROM w2f_work_item_current WHERE task_id=? AND task_revision=? AND to_state<>'finished' ORDER BY fact_version DESC LIMIT 1`,
    ).get(taskId, revision) as { work_item_id?: string } | undefined;
    return row?.work_item_id === undefined ? null : String(row.work_item_id);
  }
}

/* ---------------------------------------------------------------- tool wiring ---- */

function authorizeTool(db: DatabaseSync, gateway: F1dGateway, context: ToolCallContext): { readonly execute: boolean; readonly reason?: string } {
  if (context.runNamespace !== 'core' || context.role !== 'worker') return { execute: true };
  try {
    const task = db.prepare('SELECT control_mode,closed_at FROM task WHERE id=(SELECT task_id FROM w2f_run WHERE id=?)')
      .get(context.runId) as { control_mode?: string; closed_at?: string | null } | undefined;
    if (!task || task.closed_at !== null || task.control_mode === 'cancel' || task.control_mode === 'pause') {
      return { execute: false, reason: `control-mode:${String(task?.control_mode ?? 'missing')}` };
    }
    const claim = gateway.claimTaskTool(context.runKeyId, context.toolCallId);
    return claim.execute ? { execute: true } : { execute: false, reason: 'task-tool-already-claimed' };
  } catch (error) {
    return { execute: false, reason: String((error as Error)?.message ?? error) };
  }
}

/** Provenance of an artifact version's producer: a core run or a service run, else undefined. */
function producerSpace(db: DatabaseSync, producerRunId: string): string | undefined {
  const core = db.prepare('SELECT space_id FROM w2f_run WHERE id=?').get(producerRunId) as { space_id?: string } | undefined;
  const service = db.prepare(
    'SELECT a.space_id AS space_id FROM service_run r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=?',
  ).get(producerRunId) as { space_id?: string } | undefined;
  const coreSpace = core?.space_id === undefined ? undefined : String(core.space_id);
  const serviceSpace = service?.space_id === undefined ? undefined : String(service.space_id);
  // The same id string may exist independently in both namespaces. A bare producer_run_id cannot
  // prove which one signed the version, so ambiguity is refused instead of resolved by lookup order.
  if (coreSpace !== undefined && serviceSpace !== undefined) return undefined;
  return coreSpace ?? serviceSpace;
}

async function handleToolCall(db: DatabaseSync, clock: Clock, jobs: FakeJobService, facts: HostFacts, turnOf: (keyId: string) => string, context: ToolCallContext): Promise<unknown> {
  const run = db.prepare('SELECT task_id FROM w2f_run WHERE id=?').get(context.runId) as { task_id?: string } | undefined;
  const taskId = String(run?.task_id ?? '');
  const params = (context.params ?? {}) as Record<string, unknown>;
  if (context.name === 'command_run' || context.name === 'job_start') {
    const actionId = typeof params.actionId === 'string' ? params.actionId : typeof params.action === 'string' ? params.action : '';
    return jobs.start({
      taskId, runId: context.runId, leaseEpoch: 0, actionId,
      params: { ...(params.label === undefined ? {} : { label: params.label }), ...(params.durationMs === undefined ? {} : { durationMs: params.durationMs }) },
      requestId: jobRequestKey(context.runId, context.toolCallId),
    });
  }
  if (context.name === 'job_status') return jobs.status({ jobId: String(params.jobId ?? ''), taskId, runId: context.runId, turnId: turnOf(context.runKeyId) });
  if (context.name === 'job_cancel') return jobs.cancel({ jobId: String(params.jobId ?? ''), taskId, reason: 'model-requested-cancel' });
  if (context.name === 'task_get') {
    const task = db.prepare('SELECT id,objective,revision,control_mode,closure,closed_at,initial_input_set_digest FROM task WHERE id=?').get(taskId);
    if (!task) throw new AppError('E_NOT_FOUND', 'task', { details: { taskId } });
    return { task, at: new Date(clock.now()).toISOString() };
  }
  if (context.name === 'thread_read') {
    // Real, bounded read of the Task's thread and its most recent events.
    const thread = db.prepare(
      'SELECT e.thread_id FROM task t JOIN trigger tr ON tr.id=t.credit_trigger_id JOIN event e ON e.id=tr.event_id WHERE t.id=?',
    ).get(taskId) as { thread_id?: string } | undefined;
    if (!thread?.thread_id) throw new AppError('E_NOT_FOUND', 'thread', { details: { taskId } });
    const rows = db.prepare(
      'SELECT id,source,type,sequence,occurred_at,payload_ref FROM event WHERE thread_id=? ORDER BY sequence DESC LIMIT 20',
    ).all(String(thread.thread_id)) as Array<Record<string, unknown>>;
    return { threadId: String(thread.thread_id), events: rows.reverse() };
  }
  if (context.name === 'event_fetch') {
    const eventId = String(params.eventId ?? '');
    const row = eventId === '' ? undefined : db.prepare('SELECT id,space_id,thread_id,source,type,sequence,occurred_at,payload_ref FROM event WHERE id=?').get(eventId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'event', { details: { eventId } });
    // Knowing an id is not authorization: the event must live in the caller run's Space.
    const run = db.prepare('SELECT space_id FROM w2f_run WHERE id=?').get(context.runId) as { space_id?: string } | undefined;
    if (!run?.space_id || String(row.space_id) !== String(run.space_id)) {
      throw new AppError('E_FORBIDDEN', 'Event is outside the caller Space', { details: { reason: 'event-scope', eventId } });
    }
    return { event: row };
  }
  if (context.name === 'artifact_read') {
    const artifactId = String(params.artifactId ?? '');
    const row = artifactId === '' ? undefined : db.prepare('SELECT id,digest,media_type,size,created_at FROM artifact WHERE id=?').get(artifactId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError('E_NOT_FOUND', 'artifact', { details: { artifactId } });
    const caller = db.prepare('SELECT space_id FROM w2f_run WHERE id=?').get(context.runId) as { space_id?: string } | undefined;
    const callerSpace = String(caller?.space_id ?? '');
    if (callerSpace === '') throw new AppError('E_FORBIDDEN', 'Caller has no resolvable Space', { details: { reason: 'artifact-scope', artifactId } });
    const versions = db.prepare('SELECT version,manifest_json,producer_run_id,created_at FROM artifact_version WHERE artifact_id=? ORDER BY version DESC LIMIT 5').all(artifactId) as Array<Record<string, unknown>>;
    // Provenance is part of authorization: every version must resolve to a real core or service
    // producer and to the caller's own Space. An artifact whose ownership cannot be proven is
    // refused, never treated as public.
    const spaces: string[] = [];
    for (const version of versions) {
      const producerRunId = String(version.producer_run_id ?? '');
      const space = producerRunId === '' ? undefined : producerSpace(db, producerRunId);
      if (space === undefined) {
        throw new AppError('E_FORBIDDEN', 'Artifact provenance cannot be resolved', { details: { reason: 'artifact-provenance', artifactId } });
      }
      spaces.push(space);
    }
    if (spaces.length === 0) throw new AppError('E_FORBIDDEN', 'Artifact has no registered provenance', { details: { reason: 'artifact-provenance', artifactId } });
    if (spaces.some(space => space !== callerSpace)) {
      throw new AppError('E_FORBIDDEN', 'Artifact belongs to another Space', { details: { reason: 'artifact-scope', artifactId } });
    }
    return { artifact: row, versions };
  }
  if (context.name === 'clarification_request') {
    const text = typeof params.question === 'string' ? params.question : typeof params.text === 'string' ? params.text : '';
    if (text.length === 0 || text.length > 500) throw new AppError('E_VALIDATION', 'clarification question must be bounded', { details: { reason: 'question-bounds' } });
    const task = db.prepare('SELECT revision FROM task WHERE id=?').get(taskId) as { revision?: number } | undefined;
    if (!task?.revision) throw new AppError('E_NOT_FOUND', 'task', { details: { taskId } });
    const recorded = facts.recordQuestion({ taskId, taskRevision: Number(task.revision), questionRef: `clarification:${sha256Hex(text).slice(0, 32)}` });
    return { questionId: recorded.questionId, taskRevision: Number(task.revision), status: 'open' };
  }
  throw new AppError('E_FORBIDDEN', 'Tool is enabled but has no F1c handler', { details: { tool: context.name } });
}

function sinkDeliveryEvent(db: DatabaseSync, rootDir: string, coordinator: DeliveryCoordinator, service: ServiceDeliveryCoordinator, event: DeliveryEvent, workbenchTurns: boolean): void {
  void db;
  const deliveryId = String(event.frame.deliveryId ?? '');
  const sessionDir = join(rootDir, 'runs', event.runKey.runNamespace, event.runKey.runId, 'session');
  if (event.runKey.runNamespace === 'service') {
    if (event.type === 'DELIVERY_FAILED') { try { service.invalidate(deliveryId, String(event.frame.reason ?? 'delivery-failed')); } catch { /* keep */ } return; }
    if (event.type === 'DELIVERY_RESULT') {
      // The child sends the final assistant text for exactly this delivery's user turn. Persist it
      // beside the operation; a missing file later is reported as missing, never reconstructed.
      try {
        const row = service.row(deliveryId);
        const text = typeof event.frame.text === 'string' ? event.frame.text : '';
        if (workbenchTurns) {
          const facts = service.facts(deliveryId);
          const observed = facts.find(fact => fact.state === 'observed');
          const ack = facts.find(fact => fact.evidence_kind === 'queue_ack');
          if (!observed || !ack) return;
          const turn = workbenchTurn(sessionDir, deliveryId, String(event.frame.sessionFile ?? ''),
            String(event.frame.sessionId ?? ''), String(observed.evidence_digest), String(ack.evidence_digest));
          if (!turn?.assistant || turn.assistant.id !== event.frame.assistantEntryId || messageText(turn.assistant) !== text) return;
        }
        if (text !== '') {
          saveOperationResult(rootDir, {
            operationId: row.operationId,
            deliveryId,
            source: {
              kind: 'service-router',
              runNamespace: 'service',
              runId: event.runKey.runId,
              sessionId: String(event.frame.sessionId ?? ''),
              assistantEntryId: String(event.frame.assistantEntryId ?? ''),
              ...(typeof event.frame.modelProfileId === 'string' ? { modelProfileId: event.frame.modelProfileId } : {}),
              ...(typeof event.frame.modelProfileVersion === 'number' ? { modelProfileVersion: event.frame.modelProfileVersion } : {}),
            },
            body: text,
          });
        }
      } catch { /* an unreadable delivery mapping never changes the delivery state */ }
      return;
    }
    if (event.type === 'DELIVERY_ACK') {
      service.acceptAck(deliveryId, {
        sessionDir, ledgerSha256: String(event.frame.inboxDigest ?? ''),
        inboxRef: `inbox:${String(event.frame.inboxDigest ?? '')}`, at: String(event.frame.at ?? ''), mode: String(event.frame.mode ?? ''),
      });
    } else if (event.type === 'DELIVERY_OBSERVED') {
      if (workbenchTurns) {
        const turn = workbenchTurn(sessionDir, deliveryId, String(event.frame.sessionFile ?? ''),
          String(event.frame.sessionId ?? ''), String(event.frame.userEntrySha256 ?? ''), String(event.frame.inboxDigest ?? ''));
        if (!turn || turn.user.id !== event.frame.userEntryId || turn.user.id !== event.frame.turnId) return;
      }
      service.observe(deliveryId, { sessionDir, sessionFile: String(event.frame.sessionFile ?? ''), sessionId: String(event.frame.sessionId ?? ''), inboxDigest: String(event.frame.inboxDigest ?? ''), turnId: String(event.frame.turnId ?? ''), userEntryId: String(event.frame.userEntryId ?? ''), userEntrySha256: String(event.frame.userEntrySha256 ?? '') });
    }
    return;
  }
  if (event.type === 'DELIVERY_FAILED') {
    try { coordinator.invalidate(deliveryId, String(event.frame.reason ?? 'delivery-failed')); } catch { /* keep the row */ }
    return;
  }
  if (event.type === 'DELIVERY_ACK') {
    coordinator.acceptAck(deliveryId, {
      sessionDir, ledgerSha256: String(event.frame.inboxDigest ?? ''),
      inboxRef: `inbox:${String(event.frame.inboxDigest ?? '')}`, at: String(event.frame.at ?? ''), mode: String(event.frame.mode ?? ''),
    });
  } else if (event.type === 'DELIVERY_OBSERVED') {
    coordinator.observe(deliveryId, {
      sessionDir, sessionFile: String(event.frame.sessionFile ?? ''),
      sessionId: String(event.frame.sessionId ?? ''), inboxDigest: String(event.frame.inboxDigest ?? ''),
      turnId: String(event.frame.turnId ?? ''), userEntryId: String(event.frame.userEntryId ?? ''),
      userEntrySha256: String(event.frame.userEntrySha256 ?? ''),
    });
  }
}

function domainState(view: OperationView): Record<string, { disposition: string; complete: boolean; items: number }> {
  const effects = view.effects as Record<string, { disposition: string; complete: boolean; items: readonly unknown[] }>;
  return Object.fromEntries(Object.entries(effects).map(([domain, set]) => [domain, { disposition: set.disposition, complete: set.complete, items: set.items.length }]));
}

function accessFor(options: ControlHostOptions, request: { command: Command; trusted: TrustedExecutionContext; itemKey?: string }): {
  actor: { kind: 'human' | 'router' | 'system'; id: string }; spaceId: string; allowed: boolean;
  triggerIds: string[]; taskIds: string[]; reopenAllowed: boolean;
} {
  const command = request.command;
  const taskIds: string[] = [];
  if (command.kind === 'close' || command.kind === 'archive') taskIds.push(command.taskId);
  if (command.kind === 'submit_attempt') for (const item of command.items) if (item.outcome === 'stop') taskIds.push(item.targetTaskId);
  const proof = options.ports.authorize({
    actor: { kind: 'human', id: request.trusted.authenticatedActor.id }, spaceId: command.spaceId,
    action: command.kind, target: { kind: 'task', taskId: taskIds[0] ?? '' },
  });
  return {
    actor: request.trusted.authenticatedActor, spaceId: command.spaceId, allowed: proof.allowed,
    triggerIds: command.kind === 'submit_attempt' ? [...new Set(command.items.flatMap(item => item.triggerIds))] : [],
    taskIds, reopenAllowed: command.kind === 'reopen_trigger',
  };
}

export async function waitFor<T>(fn: () => T | undefined | false | null, timeoutMs = 30_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value as T;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

export function hostDigest(value: unknown): string { return createHash('sha256').update(stableJson(value)).digest('hex'); }

// D4 production wiring: the single explicit 4 Worker/Reviewer + 1 Router value used by the
// production composition entry. Re-exported here so the composition root only needs one import.
export { DEFAULT_EXECUTION_SLOT_LIMITS } from './execution-slots.ts';
