/**
 * E009 service ledger repository. Caller supplies the sole host DatabaseSync.
 * Every write method owns one BEGIN IMMEDIATE transaction; no network/process work here.
 */
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors.ts';
import type { Clock } from '../clock.ts';
import { atomic } from './migrate.ts';
import { mapSqliteErrorV9 } from './e009-sqlite-errors.ts';
import { parseRunKey, runKeyId } from './e009-runkey.ts';
import type { RunKey } from './e009-runkey.ts';

export const SERVICE_UNITS = ['input_tokens', 'output_tokens', 'tool_calls'] as const;
export type ServiceUnit = (typeof SERVICE_UNITS)[number];
export type ServiceAmounts = Readonly<Record<ServiceUnit, number>>;
export type ServiceRefs = Readonly<Record<ServiceUnit, string>>;
export type ActivityKind = 'router_chat' | 'router_routing' | 'channel_observation' | 'design_consultation';
export type ServiceRole = 'router' | 'advisor';
export type ProofKind = 'provider_usage' | 'not_dispatched' | 'reconciled';
const MAX = 9007199254740991;
const DIGEST = /^[a-f0-9]{64}$/;

export interface ServiceBudgetRow {
  readonly spaceId: string;
  readonly unit: ServiceUnit;
  readonly allocated: number;
  readonly revision: number;
  readonly authorizationRef: string;
  readonly spent: number;
  readonly held: number;
  readonly available: number;
}
export interface RouterThread { readonly spaceId: string; readonly threadId: string }
export interface ServiceActivityInput {
  readonly id: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly kind: ActivityKind;
  readonly policyVersion: number;
  readonly ownerEpoch?: number;
  readonly sourceRef: string;
  readonly relatedTaskId?: string | null;
  readonly deadlineAt: string;
  readonly createdAt: string;
}
export interface ServiceRunInput {
  readonly id: string;
  readonly activityId: string;
  readonly ownerEpoch: number;
  readonly sessionId: string;
  readonly role: ServiceRole;
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly createdAt: string;
}
export interface ServiceRequestInput {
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
export interface ServiceRequestRow {
  readonly id: string;
  readonly activityId: string;
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly ownerEpoch: number;
  readonly requestDigest: string;
  readonly logicalCallId: string;
  readonly httpAttempt: number;
  readonly createdAt: string;
}
export interface ReservationRow { readonly requestId: string; readonly spaceId: string; readonly unit: ServiceUnit; readonly amount: number }
export interface ServiceRequestResult { readonly request: ServiceRequestRow; readonly reservations: readonly ReservationRow[]; readonly replayed: boolean }
export interface SettlementRow {
  readonly requestId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly toolCalls: number;
  readonly proofKind: ProofKind;
  readonly evidenceRef: string;
  readonly settledAt: string;
}

function integer(value: unknown, label: string, min = 0, max = MAX): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new AppError('E_VALIDATION', `${label} must be a bounded safe integer`, { details: { reason: 'bounded-integer', label } });
  }
  return value as number;
}
function text(value: unknown, label: string, max = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new AppError('E_VALIDATION', `${label} must be a non-empty bounded string`, { details: { reason: 'bounded-string', label } });
  }
  return value;
}
function timestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > 64) {
    throw new AppError('E_VALIDATION', `${label} must be a canonical timestamp`, { details: { reason: 'timestamp-string', label } });
  }
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== value) {
    throw new AppError('E_VALIDATION', `${label} must be canonical UTC with milliseconds`, { details: { reason: 'timestamp-canonical', label } });
  }
  return value;
}
function amounts(value: ServiceAmounts, label: string): ServiceAmounts {
  if (!value || typeof value !== 'object') throw new AppError('E_VALIDATION', `${label} must contain three units`);
  const out = {} as Record<ServiceUnit, number>;
  for (const unit of SERVICE_UNITS) out[unit] = integer((value as Record<string, unknown>)[unit], `${label}.${unit}`);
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

export class E009Repository {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;

  constructor(db: DatabaseSync, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString();
  }
  #one(sql: string, ...args: unknown[]): Record<string, unknown> | undefined {
    return this.#db.prepare(sql).get(...args as never[]) as Record<string, unknown> | undefined;
  }
  #all(sql: string, ...args: unknown[]): Record<string, unknown>[] {
    return this.#db.prepare(sql).all(...args as never[]) as Record<string, unknown>[];
  }
  #run(sql: string, ...args: unknown[]): number {
    const result = this.#db.prepare(sql).run(...args as never[]);
    return Number(result.changes);
  }
  #guard<T>(fn: () => T): T {
    try { return fn(); } catch (error) { throw mapSqliteErrorV9(error); }
  }

  /** Existing or trigger-created Router thread. Reads and verifies; never inserts. */
  ensureRouterThread(spaceId: string): RouterThread {
    text(spaceId, 'spaceId', 128);
    return this.#guard(() => atomic(this.#db, () => {
      if (!this.#one('SELECT id FROM space WHERE id=?', spaceId)) throw new AppError('E_NOT_FOUND', 'Space not found', { details: { spaceId } });
      const rows = this.#all(
        'SELECT r.space_id, r.thread_id, t.topic, t.space_id AS thread_space FROM space_router_thread r JOIN thread t ON t.id=r.thread_id WHERE r.space_id=?',
        spaceId,
      );
      if (rows.length !== 1) throw new AppError('E_INTERNAL', 'Space must have exactly one Router thread', { details: { spaceId, count: rows.length } });
      const row = rows[0];
      if (row.topic !== 'Router' || row.thread_space !== spaceId) {
        throw new AppError('E_INTERNAL', 'Router thread mapping is inconsistent', { details: { spaceId, threadId: row.thread_id } });
      }
      return Object.freeze({ spaceId, threadId: String(row.thread_id) });
    }));
  }

  /** Read-only concurrent ensure probe: same result from every connection, zero inserts. */
  routerThreadCount(spaceId: string): number {
    return this.#guard(() => Number(this.#one('SELECT COUNT(*) AS c FROM space_router_thread WHERE space_id=?', spaceId)?.c ?? 0));
  }

  serviceBudget(spaceId: string): readonly ServiceBudgetRow[] {
    text(spaceId, 'spaceId', 128);
    return this.#guard(() => {
      const rows = this.#all('SELECT * FROM service_balance WHERE space_id=? ORDER BY unit', spaceId);
      if (rows.length !== 3) throw new AppError('E_NOT_FOUND', 'Service budget accounts not found', { details: { spaceId, count: rows.length } });
      return rows.map(row => ({
        spaceId: String(row.space_id), unit: row.unit as ServiceUnit, allocated: Number(row.allocated),
        revision: Number(row.revision), authorizationRef: String(row.authorization_ref), spent: Number(row.spent),
        held: Number(row.held), available: Number(row.allocated) - Number(row.spent) - Number(row.held),
      }));
    });
  }

  /** Three accounts CAS in one transaction. Each account keeps its own revision/auth ref. */
  configureServiceBudget(input: {
    readonly spaceId: string;
    readonly expected: ServiceAmounts;
    readonly allocations: ServiceAmounts;
    readonly authorizationRefs: ServiceRefs;
  }): readonly ServiceBudgetRow[] {
    text(input.spaceId, 'spaceId', 128);
    const expected = amounts(input.expected, 'expected');
    const allocations = amounts(input.allocations, 'allocations');
    const refs = {} as Record<ServiceUnit, string>;
    for (const unit of SERVICE_UNITS) refs[unit] = text((input.authorizationRefs as Record<string, unknown>)[unit], `authorizationRefs.${unit}`, 256);
    try {
      return atomic(this.#db, () => {
        for (const unit of SERVICE_UNITS) {
          const changed = this.#run(
            'UPDATE space_service_account SET allocated=?, revision=revision+1, authorization_ref=? WHERE space_id=? AND unit=? AND revision=?',
            allocations[unit], refs[unit], input.spaceId, unit, expected[unit],
          );
          if (changed !== 1) {
            const current = this.#one('SELECT revision FROM space_service_account WHERE space_id=? AND unit=?', input.spaceId, unit);
            if (!current) throw new AppError('E_NOT_FOUND', 'Service budget account not found', { details: { spaceId: input.spaceId, unit } });
            throw new AppError('E_STALE_REVISION', 'Service budget revision changed', {
              details: { spaceId: input.spaceId, unit, expected: expected[unit], actual: Number(current.revision) },
            });
          }
        }
        return this.serviceBudget(input.spaceId);
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  createActivity(input: ServiceActivityInput): ServiceActivityInput {
    text(input.id, 'activity.id', 128); text(input.spaceId, 'activity.spaceId', 128); text(input.threadId, 'activity.threadId', 128);
    text(input.sourceRef, 'activity.sourceRef', 512); timestamp(input.deadlineAt, 'activity.deadlineAt'); timestamp(input.createdAt, 'activity.createdAt');
    const ownerEpoch = integer(input.ownerEpoch ?? 0, 'activity.ownerEpoch');
    try {
      atomic(this.#db, () => {
        this.#run(
          'INSERT INTO service_activity(id,space_id,thread_id,kind,policy_version,owner_epoch,source_ref,related_task_id,deadline_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
          input.id, input.spaceId, input.threadId, input.kind, integer(input.policyVersion, 'activity.policyVersion'), ownerEpoch,
          input.sourceRef, input.relatedTaskId ?? null, input.deadlineAt, input.createdAt,
        );
      });
      return Object.freeze({ ...input, ownerEpoch });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  /** Insert a service run + process observation + ready handshake in one transaction. */
  createReadyServiceRun(input: ServiceRunInput & {
    readonly pid: number;
    readonly processCreatedAt: string;
    readonly bootId: string;
    readonly handshakeNonce: string;
    readonly observedAt: string;
    readonly evidenceRef: string;
  }): void {
    integer(input.ownerEpoch, 'run.ownerEpoch'); integer(input.modelProfileVersion, 'run.modelProfileVersion', 1);
    text(input.sessionId, 'run.sessionId', 256); text(input.modelProfileId, 'run.modelProfileId', 256);
    integer(input.pid, 'run.pid', 1); timestamp(input.processCreatedAt, 'run.processCreatedAt'); text(input.bootId, 'run.bootId', 256);
    text(input.handshakeNonce, 'run.handshakeNonce', 256); timestamp(input.observedAt, 'run.observedAt'); text(input.evidenceRef, 'run.evidenceRef', 512);
    timestamp(input.createdAt, 'run.createdAt');
    try {
      atomic(this.#db, () => {
        this.#run(
          'INSERT INTO service_run(id,activity_id,owner_epoch,session_id,role,model_profile_id,model_profile_version,history_mode,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
          input.id, input.activityId, input.ownerEpoch, input.sessionId, input.role, input.modelProfileId, input.modelProfileVersion, 'fresh', input.createdAt,
        );
        this.#run(
          'INSERT INTO service_run_process(run_id,pid,process_created_at,boot_id,handshake_nonce) VALUES(?,?,?,?,?)',
          input.id, input.pid, input.processCreatedAt, input.bootId, input.handshakeNonce,
        );
        this.#run(
          "INSERT INTO service_run_fact(run_id,version,state,evidence_kind,evidence_ref,observed_at) VALUES(?,?,?,?,?,?)",
          input.id, 1, 'ready', 'handshake', input.evidenceRef, input.observedAt,
        );
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  /** Append a service-run lifecycle fact; the SQL trigger validates the transition. */
  appendRunFact(input: {
    readonly runId: string;
    readonly state: 'ready' | 'stopping' | 'unknown' | 'stopped';
    readonly evidenceKind: 'handshake' | 'stop_request' | 'supervision_lost' | 'exit_observed' | 'reconciled_alive' | 'reconciled_dead';
    readonly evidenceRef: string;
    readonly observedAt: string;
  }): number {
    text(input.runId, 'runId', 128); text(input.evidenceRef, 'evidenceRef', 512); timestamp(input.observedAt, 'observedAt');
    if (!['ready', 'stopping', 'unknown', 'stopped'].includes(input.state)) throw new AppError('E_VALIDATION', 'invalid run state');
    if (!['handshake', 'stop_request', 'supervision_lost', 'exit_observed', 'reconciled_alive', 'reconciled_dead'].includes(input.evidenceKind)) {
      throw new AppError('E_VALIDATION', 'invalid run evidence');
    }
    try {
      return atomic(this.#db, () => {
        const version = Number(this.#one('SELECT COALESCE(MAX(version),0)+1 AS next FROM service_run_fact WHERE run_id=?', input.runId)?.next);
        this.#run(
          'INSERT INTO service_run_fact(run_id,version,state,evidence_kind,evidence_ref,observed_at) VALUES(?,?,?,?,?,?)',
          input.runId, version, input.state, input.evidenceKind, input.evidenceRef, input.observedAt,
        );
        return version;
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  /** Register the one core run linked to a router_routing activity. Trigger verifies w2f_run. */
  linkCoreServiceRun(coreRunId: string, activityId: string): void {
    text(coreRunId, 'coreRunId', 128); text(activityId, 'activityId', 128);
    try {
      atomic(this.#db, () => { this.#run('INSERT INTO core_service_run(core_run_id,activity_id) VALUES(?,?)', coreRunId, activityId); });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  /** Namespace-aware lookup; bare runId is never used as the storage key. */
  readRunBinding(key: RunKey): Record<string, unknown> | undefined {
    const parsed = parseRunKey(key);
    return this.#guard(() => {
      if (parsed.runNamespace === 'service') {
        return this.#one(
          'SELECT r.id AS run_id, a.space_id, a.id AS activity_id, a.thread_id, r.owner_epoch, a.owner_epoch AS activity_owner_epoch, r.state, r.session_id FROM service_run_current r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=?',
          parsed.runId,
        );
      }
      return this.#one(
        'SELECT b.core_run_id AS run_id, a.space_id, a.id AS activity_id, a.thread_id, r.owner_epoch, a.owner_epoch AS activity_owner_epoch, r.state, r.session_id FROM core_service_run b JOIN w2f_run r ON r.id=b.core_run_id JOIN service_activity a ON a.id=b.activity_id WHERE b.core_run_id=?',
        parsed.runId,
      );
    });
  }

  createRequest(input: ServiceRequestInput): ServiceRequestResult {
    text(input.id, 'request.id', 128); text(input.activityId, 'request.activityId', 128); text(input.spaceId, 'request.spaceId', 128);
    text(input.runId, 'request.runId', 128); text(input.logicalCallId, 'request.logicalCallId', 128);
    text(input.requestDigest, 'request.requestDigest', 64);
    if (!DIGEST.test(input.requestDigest)) throw new AppError('E_VALIDATION', 'requestDigest must be lowercase sha256', { details: { reason: 'request-digest' } });
    const ownerEpoch = integer(input.ownerEpoch, 'request.ownerEpoch');
    timestamp(input.createdAt, 'request.createdAt');
    const attempt = integer(input.httpAttempt, 'request.httpAttempt', 1);
    const reservations = amounts(input.reservations, 'reservations');
    try {
      return atomic(this.#db, () => {
        const existing = this.#one(
          'SELECT * FROM service_request WHERE activity_id=? AND logical_call_id=? AND http_attempt=?',
          input.activityId, input.logicalCallId, attempt,
        );
        if (existing) {
          const row = requestRow(existing);
          const stored = this.#all('SELECT * FROM service_reservation WHERE request_id=? ORDER BY unit', row.id).map(reservationRow);
          if (stored.length !== 3 || stored.some(item => item.spaceId !== input.spaceId)) {
            throw new AppError('E_VALIDATION', 'Replay Space does not match the persistent request binding', {
              details: { reason: 'replay-space-binding', requestId: row.id, spaceId: input.spaceId },
            });
          }
          // A replay is an execution-permission check, not just a payload comparison.
          if (row.runNamespace !== input.runNamespace || row.runId !== input.runId || row.ownerEpoch !== ownerEpoch) {
            throw new AppError('E_STALE_EPOCH', 'Replay RunKey/ownerEpoch does not match the persistent request', {
              details: { reason: 'replay-run-binding', requestId: row.id, expected: { runNamespace: row.runNamespace, runId: row.runId, ownerEpoch: row.ownerEpoch } },
            });
          }
          const same = row.requestDigest === input.requestDigest && stored.length === 3 &&
            SERVICE_UNITS.every(unit => stored.find(x => x.unit === unit)?.amount === reservations[unit]);
          if (!same) {
            throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Same request key has a different payload', {
              details: { requestId: row.id, logicalCallId: input.logicalCallId, httpAttempt: attempt },
            });
          }
          return Object.freeze({ request: row, reservations: stored, replayed: true });
        }
        this.#run(
          'INSERT INTO service_request(id,activity_id,run_namespace,run_id,owner_epoch,request_digest,logical_call_id,http_attempt,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
          input.id, input.activityId, input.runNamespace, input.runId, ownerEpoch, input.requestDigest, input.logicalCallId, attempt, input.createdAt,
        );
        for (const unit of SERVICE_UNITS) {
          this.#run('INSERT INTO service_reservation(request_id,space_id,unit,amount) VALUES(?,?,?,?)', input.id, input.spaceId, unit, reservations[unit]);
        }
        return Object.freeze({
          request: requestRow(this.#one('SELECT * FROM service_request WHERE id=?', input.id)!),
          reservations: this.#all('SELECT * FROM service_reservation WHERE request_id=? ORDER BY unit', input.id).map(reservationRow),
          replayed: false,
        });
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  dispatch(requestId: string, gatewayRef: string): { readonly replayed: boolean; readonly dispatchedAt: string } {
    text(requestId, 'requestId', 128); text(gatewayRef, 'gatewayRef', 256);
    // The caller cannot choose the dispatch timestamp; the injected Clock is authoritative.
    const dispatchedAt = timestamp(this.#now(), 'dispatchedAt');
    try {
      return atomic(this.#db, () => {
        const existing = this.#one('SELECT * FROM service_dispatch WHERE request_id=?', requestId);
        if (existing) return { replayed: true, dispatchedAt: String(existing.dispatched_at) };
        this.#run('INSERT INTO service_dispatch(request_id,dispatched_at,gateway_ref) VALUES(?,?,?)', requestId, dispatchedAt, gatewayRef);
        return { replayed: false, dispatchedAt };
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  observe(input: { readonly requestId: string; readonly outcome: 'unknown' | 'overrun'; readonly actual: ServiceAmounts; readonly evidenceRef: string; readonly observedAt: string }): number {
    text(input.requestId, 'requestId', 128); text(input.evidenceRef, 'evidenceRef', 512); timestamp(input.observedAt, 'observedAt');
    const actual = amounts(input.actual, 'actual');
    try {
      return atomic(this.#db, () => {
        const sequence = Number(this.#one('SELECT COALESCE(MAX(sequence),0)+1 AS next FROM service_usage_observation WHERE request_id=?', input.requestId)?.next);
        this.#run(
          'INSERT INTO service_usage_observation(request_id,sequence,outcome,actual_json,evidence_ref,observed_at) VALUES(?,?,?,?,?,?)',
          input.requestId, sequence, input.outcome, JSON.stringify(actual), input.evidenceRef, input.observedAt,
        );
        return sequence;
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  /**
   * Unique settlement. Same three quantities return the persistent result; different
   * quantities leave an overrun audit observation and keep the hold intact.
   */
  settle(input: {
    readonly requestId: string;
    readonly actual: ServiceAmounts;
    readonly proofKind: ProofKind;
    readonly evidenceRef: string;
    readonly settledAt: string;
  }): { readonly settlement: SettlementRow; readonly replayed: boolean } {
    text(input.requestId, 'requestId', 128); text(input.evidenceRef, 'evidenceRef', 512); timestamp(input.settledAt, 'settledAt');
    if (!['provider_usage', 'not_dispatched', 'reconciled'].includes(input.proofKind)) throw new AppError('E_VALIDATION', 'invalid settlement proof');
    const actual = amounts(input.actual, 'actual');
    if (input.proofKind === 'not_dispatched' && actual.input_tokens + actual.output_tokens + actual.tool_calls !== 0) {
      throw new AppError('E_VALIDATION', 'not_dispatched settlement must be all zero', { details: { reason: 'not-dispatched-zero' } });
    }
    let conflict: { readonly existing: Record<string, unknown>; readonly actual: ServiceAmounts } | undefined;
    try {
      return atomic(this.#db, () => {
        const existing = this.#one('SELECT * FROM service_settlement WHERE request_id=?', input.requestId);
        if (existing) {
          const same = Number(existing.input_tokens) === actual.input_tokens &&
            Number(existing.output_tokens) === actual.output_tokens && Number(existing.tool_calls) === actual.tool_calls;
          if (same) {
            return Object.freeze({ settlement: {
              requestId: input.requestId, inputTokens: actual.input_tokens, outputTokens: actual.output_tokens,
              toolCalls: actual.tool_calls, proofKind: existing.proof_kind as ProofKind,
              evidenceRef: String(existing.evidence_ref), settledAt: String(existing.settled_at),
            }, replayed: true });
          }
          conflict = { existing, actual };
          throw new AppError('E_IDEMPOTENCY_CONFLICT', 'Settlement already exists with different usage', { details: { requestId: input.requestId } });
        }
        this.#run(
          'INSERT INTO service_settlement(request_id,input_tokens,output_tokens,tool_calls,proof_kind,evidence_ref,settled_at) VALUES(?,?,?,?,?,?,?)',
          input.requestId, actual.input_tokens, actual.output_tokens, actual.tool_calls, input.proofKind, input.evidenceRef, input.settledAt,
        );
        return Object.freeze({ settlement: {
          requestId: input.requestId, inputTokens: actual.input_tokens, outputTokens: actual.output_tokens,
          toolCalls: actual.tool_calls, proofKind: input.proofKind, evidenceRef: input.evidenceRef, settledAt: input.settledAt,
        }, replayed: false });
      });
    } catch (error) {
      if (conflict) {
        // The rejected write transaction rolled back; the audit is a separate persisted observation.
        try {
          atomic(this.#db, () => {
            const sequence = Number(this.#one('SELECT COALESCE(MAX(sequence),0)+1 AS next FROM service_usage_observation WHERE request_id=?', input.requestId)?.next);
            this.#run(
              'INSERT INTO service_usage_observation(request_id,sequence,outcome,actual_json,evidence_ref,observed_at) VALUES(?,?,?,?,?,?)',
              input.requestId, sequence, 'overrun', JSON.stringify({ conflict: conflict!.actual, existing: {
                input_tokens: Number(conflict!.existing.input_tokens), output_tokens: Number(conflict!.existing.output_tokens), tool_calls: Number(conflict!.existing.tool_calls),
              } }), `conflict:${input.requestId}`, input.settledAt,
            );
          });
        } catch (auditError) {
          throw mapSqliteErrorV9(auditError);
        }
      }
      throw mapSqliteErrorV9(error);
    }
  }

  /** Authorized extension for an existing overrun; never rewrites the original reservation. */
  extendHold(input: { readonly requestId: string; readonly unit: ServiceUnit; readonly amount: number; readonly authorizationRef: string; readonly createdAt: string }): number {
    text(input.requestId, 'requestId', 128); text(input.authorizationRef, 'authorizationRef', 256); timestamp(input.createdAt, 'createdAt');
    integer(input.amount, 'amount', 1);
    if (!SERVICE_UNITS.includes(input.unit)) throw new AppError('E_VALIDATION', 'invalid service unit');
    try {
      return atomic(this.#db, () => {
        const sequence = Number(this.#one(
          'SELECT COALESCE(MAX(sequence),0)+1 AS next FROM service_hold_extension WHERE request_id=? AND unit=?',
          input.requestId, input.unit,
        )?.next);
        this.#run(
          'INSERT INTO service_hold_extension(request_id,unit,sequence,amount,authorization_ref,created_at) VALUES(?,?,?,?,?,?)',
          input.requestId, input.unit, sequence, input.amount, input.authorizationRef, input.createdAt,
        );
        return sequence;
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  spaceFrozen(spaceId: string): boolean {
    return this.#guard(() => Boolean(this.#one('SELECT space_id FROM service_space_frozen WHERE space_id=?', spaceId)));
  }

  /** ownerEpoch increment is rejected while any service run is not stopped. */
  bumpOwnerEpoch(activityId: string, expectedEpoch: number): void {
    text(activityId, 'activityId', 128);
    try {
      atomic(this.#db, () => {
        const changed = this.#run('UPDATE service_activity SET owner_epoch=owner_epoch+1 WHERE id=? AND owner_epoch=?', activityId, integer(expectedEpoch, 'expectedEpoch'));
        if (changed !== 1) throw new AppError('E_STALE_EPOCH', 'Service activity owner epoch is stale', { details: { activityId, expectedEpoch } });
      });
    } catch (error) {
      throw mapSqliteErrorV9(error);
    }
  }

  requestById(requestId: string): ServiceRequestRow | undefined {
    return this.#guard(() => {
      const row = this.#one('SELECT * FROM service_request WHERE id=?', requestId);
      return row ? requestRow(row) : undefined;
    });
  }
  reservations(requestId: string): readonly ReservationRow[] {
    return this.#guard(() => this.#all('SELECT * FROM service_reservation WHERE request_id=? ORDER BY unit', requestId).map(reservationRow));
  }
  settlement(requestId: string): SettlementRow | undefined {
    return this.#guard(() => {
      const row = this.#one('SELECT * FROM service_settlement WHERE request_id=?', requestId);
      return row ? {
        requestId: String(row.request_id), inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens),
        toolCalls: Number(row.tool_calls), proofKind: row.proof_kind as ProofKind, evidenceRef: String(row.evidence_ref), settledAt: String(row.settled_at),
      } : undefined;
    });
  }
  usageObservations(requestId: string): readonly Record<string, unknown>[] {
    return this.#guard(() => this.#all('SELECT * FROM service_usage_observation WHERE request_id=? ORDER BY sequence', requestId));
  }
  effectiveHold(requestId: string): readonly Record<string, unknown>[] {
    return this.#guard(() => this.#all('SELECT * FROM service_effective_hold WHERE request_id=? ORDER BY unit', requestId));
  }
}
