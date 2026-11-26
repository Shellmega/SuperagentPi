/**
 * F1d unified v2 gateway — the single upstream send path.
 *
 * Every actual inbound model HTTP request gets a fresh requestId that then runs through the W2
 * attempt count (core batch Router only), the narrow service admission transaction, the required
 * pre-send audit, exactly one upstream fetch, the SSE observation and finally the settlement.
 * The run identity comes from the capability token issued by the supervisor; the request body
 * cannot select actor, namespace, account, profile, path or upstream.
 *
 * Two boundaries are explicit rather than implied:
 *  - "ready" is registration evidence, not a sending right; only a verified STARTED arms a grant.
 *  - the database commit and the HTTP call are not one atomic step, so a dispatched request whose
 *    outcome cannot be proven stays UNKNOWN with its holds and freezes the Space until a trusted
 *    reconciliation. Nothing here claims exactly-once delivery.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError, toAppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import { parseRunKey, runKeyId } from '../contracts/sql/e009-runkey.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import { E009Repository } from '../contracts/sql/e009-repository.ts';
import type { ServiceAmounts } from '../contracts/sql/e009-repository.ts';
import { W2BRepository } from '../contracts/sql/w2-b-repository.ts';
import type { TrustedExecutionContext } from '../contracts/commands.ts';
import { SseObservation } from '../runtime/model-observation.ts';
import type { ModelObservation } from '../runtime/model-observation.ts';
import { RUNNER_PROTOCOL } from '../runner-v2/contract.ts';
import type { RunnerStart } from '../runner-v2/contract.ts';
import type { CapabilityPort, CapabilityStats } from '../runner-v2/capability.ts';
import type { CapabilityFactoryContext, StartConfirmation } from '../runner-v2/run-host.ts';
import {
  persistStartAck, requireReadyState, requireTaskAuthority, verifyArmed,
} from './binding.ts';
import type { Grant, RunKind, TaskBinding } from './binding.ts';
import { admitAndDispatch, MAX_ATTEMPT_SERVICE_REQUESTS } from './service-admission.ts';
import type { AdmissionOutcome } from './service-admission.ts';
import { claimTaskTool, claimedToolCount, claimsForRequest, taskClaimsForRequest } from './tool-billing.ts';
import {
  holdTaskUnknown, planTaskReservation, reserveTaskGroup, reserveTaskRequest, settleTaskGroup, settleTaskRequest, taskRequestGroup,
} from './task-billing.ts';

export const GATEWAY_MODEL_PATH = '/v1/chat/completions';
/** Loopback-only, bounded body; the same limit the F1a capability enforces. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Fields the model may never choose; their presence is refused before any accounting. */
const IDENTITY_FIELDS = [
  'spaceId', 'activityId', 'actor', 'runNamespace', 'runId', 'ownerEpoch',
  'account', 'accounts', 'authorizationRef', 'accountId', 'capability', 'capabilityToken',
] as const;

export interface GatewayFaults {
  /** Host crash right after the W2 count commits and before the service transaction. */
  readonly crashAfterCount?: boolean;
  /** Roll the service transaction back after the request and its holds are written. */
  readonly failBeforeDispatch?: boolean;
  /** Make the required pre-send audit fail after dispatch committed. */
  readonly failPreSendAudit?: boolean;
  /** Truncate the upstream stream after `truncateAfterChunks` chunks. */
  readonly truncateAfterChunks?: number;
  /** Fixture: drop the next tool outcome report, leaving the persisted pending marker behind. */
  readonly dropToolOutcome?: boolean;
  /** Drop the response after dispatch without recording any observation (host death). */
  readonly dieAfterDispatch?: boolean;
}

export interface GatewayOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly rootDir: string;
  readonly upstreamBaseUrl: string;
  readonly policySchemaPath: string;
  readonly faults?: GatewayFaults;
  /** Reserved for the abortable read deadline; the mock answers immediately. */
  readonly requestTimeoutMs?: number;
}

export type TracePhase =
  | 'registered' | 'counted' | 'admitted' | 'audited' | 'forwarded' | 'rejected'
  | 'settled' | 'hold' | 'overrun' | 'replayed' | 'task-settled';

export interface GatewayTrace {
  readonly at: string;
  readonly phase: TracePhase;
  readonly requestId: string;
  readonly runKeyId: string;
  readonly capabilityHash: string | null;
  readonly requestDigest: string | null;
  readonly detail: Record<string, unknown>;
}

export interface GatewayCounters {
  readonly inbound: number;
  readonly refused: number;
  readonly forwarded: number;
  readonly upstreamRequests: number;
  readonly admissions: number;
  readonly settled: number;
  readonly holds: number;
  readonly armed: number;
}

interface GrantState extends Grant {
  capabilityHash: string | null;
  armed: Grant['armed'];
  forwarded: number;
  refused: number;
}

interface PendingToolSettlement {
  readonly keyId: string;
  readonly capabilityHash: string | null;
  readonly requestId: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly proposed: Set<string>;
  readonly executed: Map<string, boolean>;
  /** F1b: a Task request settles its own W2-C group, never the service ledger. */
  readonly taskId?: string;
}

/** Conservative per-request reservation. Usage above it is an overrun, never a clamp. */
export const DEFAULT_OUTPUT_RESERVE = 1024;
export const DEFAULT_TOOL_RESERVE = 3;
export const MAX_INPUT_RESERVE = 8192;

export function planReservation(bodyBytes: number): ServiceAmounts {
  const input = Math.min(MAX_INPUT_RESERVE, Math.max(1, Math.ceil(bodyBytes / 4)));
  return Object.freeze({ input_tokens: input, output_tokens: DEFAULT_OUTPUT_RESERVE, tool_calls: DEFAULT_TOOL_RESERVE });
}

/** Stable per (run, tool) so a tool-only replay resolves to the same persistent request. */
/** Durable marker for a response whose proposed tool calls have not all reported an outcome. */
export function pendingMarkerKey(requestId: string): string {
  return 'w3:tool-pending:v1:' + sha256Hex(stableJson([requestId]));
}

export function toolOnlyRequestId(keyId: string, toolCallId: string): string {
  return 'tool-' + sha256Hex(stableJson([keyId, toolCallId])).slice(0, 60);
}

interface TaskGrantInput {
  readonly runKey: RunKey;
  readonly kind: 'task';
  readonly spaceId: string;
  readonly role: 'worker' | 'reviewer';
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly task: TaskBinding;
  readonly expiresAt: number;
  /** F1b: a real Worker grant is armed only by its own STARTED acknowledgement. */
  readonly expectedTaskRevision?: number;
  readonly fixture?: boolean;
}

export class F1dGateway {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #repo: E009Repository;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #grants = new Map<string, GrantState>();
  readonly #grantsByToken = new Map<string, GrantState>();
  readonly #tokens = new Map<string, string>();
  readonly #spawns = new Map<string, number>();
  readonly #trace: GatewayTrace[] = [];
  readonly #upstreamBaseUrl: string;
  readonly #policySchemaPath: string;
  readonly #faults: GatewayFaults;
  readonly #tracePath: string;
  readonly #activeRequests = new Map<string, string>();
  readonly #pendingTool = new Map<string, PendingToolSettlement>();
  readonly port: number;
  #inbound = 0;
  #refused = 0;
  #forwarded = 0;
  #upstreamRequests = 0;
  #admissions = 0;
  #settled = 0;
  #holds = 0;
  #armed = 0;
  #healthChecks = 0;

  private constructor(options: GatewayOptions, server: Server, port: number) {
    this.#db = options.db;
    this.#clock = options.clock;
    this.#repo = new E009Repository(options.db, options.clock);
    this.#server = server;
    this.port = port;
    this.#upstreamBaseUrl = options.upstreamBaseUrl;
    this.#policySchemaPath = options.policySchemaPath;
    this.#faults = options.faults ?? {};
    mkdirSync(options.rootDir, { recursive: true });
    this.#tracePath = join(options.rootDir, 'gateway-trace.jsonl');
    appendFileSync(this.#tracePath, '');
    server.on('connection', socket => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
  }

  static async start(options: GatewayOptions): Promise<F1dGateway> {
    // The only upstream this shard may ever call is a literal loopback endpoint.
    const url = new URL(options.upstreamBaseUrl);
    if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.username || url.password) {
      throw new AppError('E_MODEL_CONFIG', 'F1d upstream must be literal loopback http');
    }
    let gateway: F1dGateway | undefined;
    const server = createServer((request, response) => {
      if (gateway === undefined) { response.writeHead(503).end(); return; }
      void gateway.#handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        try { response.end(); } catch { /* socket already gone */ }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('gateway bind returned no port');
    gateway = new F1dGateway(options, server, address.port);
    // Crash recovery runs before any run is accepted: a pending tool cost from a dead process
    // becomes UNKNOWN with its hold and freeze instead of silently disappearing with the memory.
    gateway.recoverPendingTools();
    return gateway;
  }

  /** An unguessable per-run bearer; the run identity is this token, never the body or query. */
  get baseUrl(): string { return `http://127.0.0.1:${this.port}/v1`; }

  get tracePath(): string { return this.#tracePath; }

  counters(): GatewayCounters {
    return {
      inbound: this.#inbound, refused: this.#refused, forwarded: this.#forwarded,
      upstreamRequests: this.#upstreamRequests, admissions: this.#admissions,
      settled: this.#settled, holds: this.#holds, armed: this.#armed,
    };
  }

  traces(): readonly GatewayTrace[] { return [...this.#trace]; }

  /** Test fixtures only: fault injection is transport shaped and never part of the contract. */
  setFaults(faults: GatewayFaults): void {
    Object.assign(this.#faults as unknown as Record<string, unknown>, faults);
  }

  /** The host tool path: the request a tool call belongs to, or null when none is open. */
  activeRequest(keyId: string): string | null {
    return this.#activeRequests.get(keyId) ?? null;
  }

  /** Host-only: the child receives this token through its config, never from a model message. */
  capabilityToken(keyId: string): string {
    const token = this.#tokens.get(keyId);
    if (!token) throw new AppError('E_NOT_FOUND', 'No capability for this run', { details: { keyId } });
    return token;
  }

  /**
   * A tool that was not requested by a model response still needs one billing source: an explicit
   * request with zero tokens and one tool call, settled as a locally reconciled actual. It never
   * touches the network and therefore registers no dispatch row.
   *
   * The request id is derived from the (run, toolCallId) pair, so a replay of the same tool call
   * resolves to the same persistent request — the admission replay path and the unique settlement
   * then return the original result instead of charging a second tool call.
   */
  requestToolOnly(keyId: string, toolCallId: string): { readonly requestId: string; readonly settled: boolean; readonly replayed: boolean } {
    const grant = this.#grants.get(keyId);
    if (!grant) throw new AppError('E_NOT_FOUND', 'No grant for this run', { details: { keyId } });
    verifyArmed(this.#db, this.#clock, grant);
    requireReadyState(this.#stateOf(grant), grant);
    if (grant.activityId === null) throw new AppError('E_VALIDATION', 'Run has no service activity');
    const requestId = toolOnlyRequestId(keyId, toolCallId);
    const outcome = admitAndDispatch(this.#db, this.#clock, grant, {
      id: requestId, activityId: grant.activityId, spaceId: grant.spaceId,
      runNamespace: grant.key.runNamespace, runId: grant.key.runId, ownerEpoch: grant.ownerEpoch,
      requestDigest: sha256Hex(Buffer.from(`tool-only:${toolCallId}`, 'utf8')),
      logicalCallId: requestId, httpAttempt: 1, createdAt: new Date(this.#clock.now()).toISOString(),
      reservations: { input_tokens: 0, output_tokens: 0, tool_calls: 1 },
    }, {
      policySchemaPath: this.#policySchemaPath, dispatch: false, requireModelRequestReceipt: false,
    });
    const settled = this.#repo.settle({
      requestId, actual: { input_tokens: 0, output_tokens: 0, tool_calls: 1 },
      proofKind: 'reconciled', evidenceRef: `tool-only:${toolCallId}`.slice(0, 512),
      settledAt: new Date(this.#clock.now()).toISOString(),
    });
    this.#settled += settled.replayed ? 0 : 1;
    this.#record({ phase: settled.replayed ? 'replayed' : 'settled', requestId, runKeyId: keyId, capabilityHash: grant.capabilityHash, requestDigest: null,
      detail: { toolOnly: true, toolCallId, dispatched: outcome.dispatched, proofKind: 'reconciled', replayed: settled.replayed } });
    return { requestId, settled: !settled.replayed, replayed: settled.replayed };
  }

  /* ---------------------------------------------------------------- grants ---- */

  /** Registers one supervised run. It is NOT armed: the start acknowledgement does that. */
  issue(context: CapabilityFactoryContext): CapabilityPort {
    const start = context.start;
    const worker = start.runNamespace === 'core' && start.role === 'worker';
    const kind: RunKind = worker ? 'task' : start.runNamespace === 'core' ? 'core_router' : 'service';
    const activityId = worker ? null : start.budgetBinding.activityId;
    const task: TaskBinding | undefined = worker
      ? {
        kind: 'task',
        assignmentId: start.binding.assignmentId,
        taskId: start.taskId,
        leaseEpoch: start.binding.leaseEpoch,
        expectedTaskRevision: start.expected.taskRevision,
        fixture: false,
      }
      : undefined;
    const grant = this.#grantOf({
      key: context.key, keyId: context.keyId, start, kind,
      spaceId: start.spaceId, activityId, ownerEpoch: worker ? start.binding.leaseEpoch : this.#bindingEpoch(start),
      role: start.role, modelProfileId: start.modelProfileId, modelProfileVersion: start.modelProfileVersion,
      expected: start.expected, tools: [...start.tools], nonce: context.nonce,
      upstreamBaseUrl: context.upstreamBaseUrl, expiresAt: this.#clock.now() + 3_600_000,
      ...(task ? { task } : {}),
    });
    this.#spawns.set(context.keyId, (this.#spawns.get(context.keyId) ?? 0) + 1);
    return this.#portFor(grant);
  }

  /**
   * Trusted Task grant. This shard does not run a real Worker lifecycle; a fixture registers both
   * the assignment lease and the Task reservation group, and the gateway still refuses without
   * them. The token never leaves the host process.
   */
  registerTaskGrant(input: TaskGrantInput): { readonly token: string; readonly baseUrl: string } {
    const keyId = runKeyId(input.runKey);
    const grant = this.#grantOf({
      key: input.runKey, keyId, start: null, kind: 'task', spaceId: input.spaceId, activityId: null,
      ownerEpoch: input.task.leaseEpoch, role: input.role, modelProfileId: input.modelProfileId,
      modelProfileVersion: input.modelProfileVersion, expected: { policyVersion: 0, scopeVersion: 0 },
      tools: [], task: { ...input.task, fixture: true }, nonce: 'task-grant', upstreamBaseUrl: this.#upstreamBaseUrl,
      expiresAt: input.expiresAt,
    });
    // A Task path has no web child to prove STARTED; the trusted fixture is the authority and the
    // grant is armed immediately, which is why it is host-only and never reachable from a child.
    grant.armed = {
      pid: 0, nonce: 'task-grant', sessionId: `task:${input.task.assignmentId}`,
      confirmedAt: new Date(this.#clock.now()).toISOString(), ackKey: 'task-grant', ackDigest: 'task-grant',
    };
    this.#armed += 1;
    return { token: this.#tokenOf(grant), baseUrl: this.baseUrl };
  }

  #grantOf(input: {
    key: RunKey; keyId: string; start: RunnerStart | null; kind: RunKind; spaceId: string; activityId: string | null;
    ownerEpoch: number; role: string; modelProfileId: string; modelProfileVersion: number;
    expected: { policyVersion: number; scopeVersion: number }; tools: readonly string[];
    task?: TaskBinding; nonce: string; upstreamBaseUrl: string; expiresAt: number;
  }): GrantState {
    const token = randomBytes(32).toString('hex');
    const grant: GrantState = {
      key: parseRunKey(input.key), keyId: input.keyId, start: input.start, kind: input.kind,
      spaceId: input.spaceId, activityId: input.activityId, ownerEpoch: input.ownerEpoch, role: input.role,
      modelProfileId: input.modelProfileId, modelProfileVersion: input.modelProfileVersion,
      expected: input.expected, tools: input.tools, ...(input.task ? { task: input.task } : {}),
      nonce: input.nonce, upstreamBaseUrl: input.upstreamBaseUrl,
      tokenHash: sha256Hex(token), expiresAt: input.expiresAt,
      armed: null, revoked: false, hostActivated: false,
      capabilityHash: sha256Hex(token), forwarded: 0, refused: 0,
    };
    this.#grants.set(grant.keyId, grant);
    this.#grantsByToken.set(grant.tokenHash, grant);
    this.#tokens.set(grant.keyId, token);
    return grant;
  }

  #tokenOf(grant: GrantState): string {
    const token = this.#tokens.get(grant.keyId);
    if (!token) throw new AppError('E_INTERNAL', 'Grant token is not available');
    return token;
  }

  #portFor(grant: GrantState): CapabilityPort {
    const token = this.#tokenOf(grant);
    return {
      baseUrl: this.baseUrl,
      modelHeaders: Object.freeze({ 'x-pisa-capability': token }),
      activate: () => { grant.hostActivated = true; },
      revoke: () => {
        grant.revoked = true;
        // A stopped run can no longer report a tool outcome; its open tool cost becomes unknown.
        this.#resolvePendingForRun(grant.keyId, 'revoke-tool-pending');
      },
      stats: (): CapabilityStats => ({
        healthChecks: this.#healthChecks, refusedSends: grant.refused, forwardedSends: grant.forwarded,
        lastRefusalPath: null, active: this.#isArmed(grant), revoked: grant.revoked,
      }),
      close: async () => { grant.revoked = true; },
    };
  }

  #isArmed(grant: GrantState): boolean {
    return grant.armed !== null && !grant.revoked;
  }

  #bindingEpoch(start: RunnerStart): number {
    return 'ownerEpoch' in start.binding ? Number((start.binding as { ownerEpoch?: number }).ownerEpoch ?? 0) : 0;
  }

  /**
   * The trusted host notification. Persisting the acknowledgement and arming the grant are the
   * same step: a failed write leaves the run unable to send, and a replay reads the original row.
   */
  async confirmStart(confirmation: StartConfirmation): Promise<void> {
    const grant = this.#grants.get(confirmation.runKeyId);
    if (!grant) throw new AppError('E_FORBIDDEN', 'STARTED arrived for an unknown run', { details: { runKeyId: confirmation.runKeyId } });
    if (grant.nonce !== confirmation.nonce) throw new AppError('E_FORBIDDEN', 'STARTED nonce does not match this start', { details: { runKeyId: confirmation.runKeyId } });
    const ack = persistStartAck(this.#db, {
      runNamespace: grant.key.runNamespace, runId: grant.key.runId, nonce: confirmation.nonce,
      pid: confirmation.pid, sessionId: confirmation.sessionId, confirmedAt: confirmation.startedAt,
      spawnCount: this.#spawns.get(confirmation.runKeyId) ?? 1,
      verifiedChecks: ['ipc-connection-bound', 'child-pid', 'child-nonce', 'run-state-ready', 'runner-protocol', 'single-spawn'],
    });
    grant.armed = {
      pid: confirmation.pid, nonce: confirmation.nonce, sessionId: confirmation.sessionId,
      confirmedAt: confirmation.startedAt, ackKey: ack.key, ackDigest: ack.digest,
    };
    this.#armed += 1;
    this.#record({ phase: 'registered', requestId: '-', runKeyId: grant.keyId, capabilityHash: grant.capabilityHash, requestDigest: null,
      detail: { event: 'start-ack', ackKey: ack.key, replayed: ack.replayed, pid: confirmation.pid, sessionId: confirmation.sessionId } });
  }

  /* -------------------------------------------------------------- recovery ---- */

  /**
   * Restart-time reconciliation of a dispatched request whose outcome cannot be proven. It never
   * sends, never settles and never releases the hold; it only records the unknown observation that
   * keeps the Space frozen until an explicit authorization resolves it.
   */
  reconcileUnknown(input: { readonly requestId: string; readonly evidenceRef: string }): { readonly frozen: boolean; readonly holdKept: boolean } {
    const request = this.#repo.requestById(input.requestId);
    if (!request) throw new AppError('E_NOT_FOUND', 'Request does not exist', { details: { requestId: input.requestId } });
    const settled = this.#repo.settlement(input.requestId);
    if (settled) return { frozen: this.#repo.spaceFrozen(this.#grantSpace(request.activityId)), holdKept: false };
    const observations = this.#repo.usageObservations(input.requestId);
    if (!observations.some(item => String(item.outcome) === 'unknown')) {
      this.#repo.observe({
        requestId: input.requestId, outcome: 'unknown',
        actual: { input_tokens: 0, output_tokens: 0, tool_calls: 0 },
        evidenceRef: input.evidenceRef, observedAt: new Date(this.#clock.now()).toISOString(),
      });
    }
    this.#holds += 1;
    this.#record({ phase: 'hold', requestId: input.requestId, runKeyId: `${request.runNamespace}:${request.runId}`, capabilityHash: null,
      requestDigest: request.requestDigest, detail: { reason: 'reconciled-unknown', evidenceRef: input.evidenceRef } });
    return { frozen: this.#repo.spaceFrozen(this.#grantSpace(request.activityId)), holdKept: this.#repo.settlement(input.requestId) === undefined };
  }

  #grantSpace(activityId: string): string {
    const row = this.#db.prepare('SELECT space_id FROM service_activity WHERE id=?').get(activityId) as { space_id?: string } | undefined;
    return String(row?.space_id ?? '');
  }

  /**
   * Read-only replay of an existing requestId. It returns what is persisted and grants no second
   * send: `replayed: true` is a receipt, never an authorization.
   */
  replay(requestId: string, token: string): { readonly outcome: AdmissionOutcome | null; readonly fetched: boolean; readonly dispatched: boolean } {
    const grant = this.#grantsByToken.get(sha256Hex(token));
    if (!grant) throw new AppError('E_UNAUTHENTICATED', 'Unknown capability');
    verifyArmed(this.#db, this.#clock, grant);
    const request = this.#repo.requestById(requestId);
    if (!request) throw new AppError('E_NOT_FOUND', 'Request does not exist', { details: { requestId } });
    // A receipt is readable only by the run and Space that produced it. Another run's capability
    // must not be able to read this request, even though the lookup is read-only.
    if (request.runNamespace !== grant.key.runNamespace || request.runId !== grant.key.runId) {
      throw new AppError('E_FORBIDDEN', 'Request belongs to another run', {
        details: { reason: 'replay-run-binding', requestId, expected: { runNamespace: grant.key.runNamespace, runId: grant.key.runId } },
      });
    }
    const reservations = this.#repo.reservations(requestId);
    if (reservations.some(item => item.spaceId !== grant.spaceId)) {
      throw new AppError('E_FORBIDDEN', 'Request belongs to another Space', {
        details: { reason: 'replay-space-binding', requestId, spaceId: grant.spaceId },
      });
    }
    const dispatch = this.#db.prepare('SELECT dispatched_at FROM service_dispatch WHERE request_id=?').get(requestId) as { dispatched_at?: string } | undefined;
    this.#record({ phase: 'replayed', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
      requestDigest: request.requestDigest, detail: { dispatched: dispatch !== undefined, fetched: false } });
    return {
      outcome: Object.freeze({
        request, reservations, replayed: true, dispatched: dispatch !== undefined,
        dispatchedAt: dispatch ? String(dispatch.dispatched_at) : null,
        activityRequests: reservations.length, attemptRequests: null, activityLimit: 0, snapshot: null,
      }),
      fetched: false,
      dispatched: dispatch !== undefined,
    };
  }

  /* ------------------------------------------------------------------ http ---- */

  async close(): Promise<void> {
    for (const grant of this.#grants.values()) grant.revoked = true;
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    await new Promise<void>(resolve => this.#server.close(() => resolve()));
  }

  #record(entry: Omit<GatewayTrace, 'at'>): void {
    const line: GatewayTrace = { at: new Date(this.#clock.now()).toISOString(), ...entry };
    this.#trace.push(line);
    appendFileSync(this.#tracePath, JSON.stringify(line) + '\n');
  }

  /** The pre-send audit. It is required: if it cannot be written, nothing is sent. */
  #audit(entry: Omit<GatewayTrace, 'at'>): void {
    if (this.#faults.failPreSendAudit === true) {
      throw new AppError('E_IO_TRANSIENT', 'Pre-send audit could not be written', {
        details: { reason: 'fault-audit', fault: 'fault-audit', requestId: entry.requestId },
      });
    }
    this.#record(entry);
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = request.url ?? '/';
    if (request.method === 'GET' && (url === '/health' || url === '/v1/health')) {
      // The child's SDK startup probe hits this endpoint, so it must present the same contract as
      // the signed mock. A health check is explicitly not a model request and proves nothing about
      // readiness: it never counts, never forwards and never arms.
      this.#healthChecks += 1;
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ok: true, service: 'superagentpi-mock', gateway: 'f1d-gateway', armed: this.#armed }));
      return;
    }
    const requestId = randomUUID();
    this.#inbound += 1;
    let grant: GrantState | undefined;
    try {
      if (request.method !== 'POST' || url !== GATEWAY_MODEL_PATH) throw new AppError('E_VALIDATION', 'Unsupported route');
      const token = request.headers['x-pisa-capability'];
      if (typeof token !== 'string' || token.length === 0) throw new AppError('E_UNAUTHENTICATED', 'Missing run capability');
      grant = this.#grantsByToken.get(sha256Hex(token));
      if (!grant) throw new AppError('E_UNAUTHENTICATED', 'Unknown run capability');
      const body = await readBody(request);
      await this.#serve(grant, requestId, body, response);
    } catch (cause) {
      this.#refused += 1;
      if (grant) grant.refused += 1;
      const error = toAppError(cause);
      // An injected fixture fault is reported as a terminal host-side failure so the client does
      // not multiply attempts; a genuine retryable provider error is exercised by the mock itself.
      const isFault = (error.details as { fault?: unknown } | undefined)?.fault !== undefined;
      const status = isFault ? 422 : error.http;
      try {
        this.#record({
          phase: 'rejected', requestId, runKeyId: grant?.keyId ?? 'unbound', capabilityHash: grant?.capabilityHash ?? null,
          requestDigest: null, detail: { code: error.code, message: error.message, details: error.details ?? {}, status },
        });
      } catch { /* a broken sink must not resurrect a refused request */ }
      failResponse(response, status, error.code, error.details ?? {});
    }
  }

  async #serve(grant: GrantState, requestId: string, body: Buffer, response: ServerResponse): Promise<void> {
    if (grant.kind === 'task') {
      // A host-only Task fixture has no child to acknowledge STARTED; its authority is the trusted
      // assignment registration plus the unexpired lease. A real Worker grant is the opposite: it
      // must be armed by its own STARTED and every request re-checks assignment/lease/revision.
      if (grant.task?.fixture === true) {
        if (grant.revoked) throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Task grant was revoked', { details: { runKeyId: grant.keyId } });
        if (this.#clock.now() >= grant.expiresAt) throw new AppError('E_UNAUTHENTICATED', 'Task grant lease expired', { details: { runKeyId: grant.keyId } });
        if (grant.armed === null) throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Task grant is not registered', { details: { runKeyId: grant.keyId } });
      } else {
        verifyArmed(this.#db, this.#clock, grant);
        requireReadyState(this.#stateOf(grant), grant);
        requireTaskAuthority(this.#db, this.#clock, grant);
      }
    } else {
      verifyArmed(this.#db, this.#clock, grant);
      const state = this.#stateOf(grant);
      requireReadyState(state, grant);
    }
    const parsed = parseBody(body);
    const overrides = IDENTITY_FIELDS.filter(field => Object.hasOwn(parsed, field));
    if (overrides.length > 0) {
      throw new AppError('E_FORBIDDEN', 'The request body may not select identity, account or namespace', {
        details: { reason: 'body-identity-field', fields: overrides },
      });
    }
    if (typeof parsed.model === 'string' && parsed.model !== grant.modelProfileId) {
      throw new AppError('E_MODEL_CONFIG', 'Requested model is outside this run profile', {
        details: { reason: 'model-profile', requested: parsed.model, bound: grant.modelProfileId },
      });
    }
    if (grant.kind === 'task') {
      await this.#serveTask(grant, requestId, body, response, parsed);
      return;
    }
    await this.#serveService(grant, requestId, body, response);
  }

  #stateOf(grant: GrantState): string {
    if (grant.key.runNamespace === 'core') {
      const row = this.#db.prepare('SELECT state FROM w2f_run WHERE id=?').get(grant.key.runId) as { state?: string } | undefined;
      return String(row?.state ?? 'missing');
    }
    const row = this.#db.prepare('SELECT state FROM service_run_current WHERE id=?').get(grant.key.runId) as { state?: string } | undefined;
    return String(row?.state ?? 'missing');
  }

  /* ------------------------------------------------------- service / core ---- */

  async #serveService(grant: GrantState, requestId: string, body: Buffer, response: ServerResponse): Promise<void> {
    const requestDigest = sha256Hex(body);
    const activityId = grant.activityId;
    if (activityId === null) throw new AppError('E_VALIDATION', 'Run has no service activity');
    this.#assertRoutingSource(grant);
    this.#record({ phase: 'registered', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
      requestDigest, detail: { activityId, kind: grant.kind, bodyBytes: body.length } });

    if (grant.kind === 'core_router') {
      // Step 1: the W2 attempt count in its own committed transaction.
      const trusted = this.#routerTrusted(grant);
      new W2BRepository(this.#db, this.#clock).recordModelRequest(requestId, trusted);
      this.#record({ phase: 'counted', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
        requestDigest, detail: { attemptId: trusted.routerBinding?.attemptId ?? null } });
      if (this.#faults.crashAfterCount === true) {
        throw new AppError('E_INTERNAL', 'Injected crash after the model-request count committed', {
          details: { fault: 'crash-after-count', requestId },
        });
      }
    }

    // Step 2: one transaction for the whole service admission.
    const reservations = planReservation(body.length);
    const outcome = admitAndDispatch(this.#db, this.#clock, grant, {
      id: requestId, activityId, spaceId: grant.spaceId,
      runNamespace: grant.key.runNamespace, runId: grant.key.runId, ownerEpoch: grant.ownerEpoch,
      requestDigest, logicalCallId: requestId, httpAttempt: 1,
      createdAt: new Date(this.#clock.now()).toISOString(), reservations,
    }, {
      policySchemaPath: this.#policySchemaPath,
      failBeforeDispatch: this.#faults.failBeforeDispatch === true,
      dispatch: true,
      requireModelRequestReceipt: grant.kind === 'core_router',
    });
    if (!outcome.replayed) this.#admissions += 1;
    this.#record({ phase: 'admitted', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash, requestDigest,
      detail: { replayed: outcome.replayed, dispatched: outcome.dispatched,
        reservations: reservations, activityRequests: outcome.activityRequests,
        attemptRequests: outcome.attemptRequests, activityLimit: outcome.activityLimit } });

    // Step 3: the required pre-send audit, then exactly one fetch.
    this.#audit({ phase: 'audited', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash, requestDigest,
      detail: { dispatchedAt: outcome.dispatchedAt, upstream: this.#upstreamBaseUrl } });
    // Kept until this run starts its next request: a tool call executes just after its response
    // stream ends, and it still belongs to that request for billing provenance.
    this.#activeRequests.set(grant.keyId, requestId);
    await this.#forward(grant, requestId, body, response, {
      onObservation: observation => this.#settleService(grant, requestId, observation),
    });
  }

  /**
   * A routing activity must belong to the Space default Router thread and its host-generated
   * source_ref must match this run field by field. The model cannot submit or choose it.
   */
  #assertRoutingSource(grant: GrantState): void {
    if (grant.activityId === null) return;
    const activity = this.#db.prepare('SELECT kind, space_id, thread_id, owner_epoch, source_ref FROM service_activity WHERE id=?')
      .get(grant.activityId) as { kind?: string; space_id?: string; thread_id?: string; owner_epoch?: number; source_ref?: string } | undefined;
    if (!activity) throw new AppError('E_NOT_FOUND', 'Service activity not found', { details: { activityId: grant.activityId } });
    if (String(activity.kind) !== 'router_routing') return;
    const problems: string[] = [];
    const mapping = this.#db.prepare('SELECT thread_id FROM space_router_thread WHERE space_id=?').get(grant.spaceId) as { thread_id?: string } | undefined;
    if (!mapping || String(activity.thread_id) !== String(mapping.thread_id)) problems.push('default-thread');
    let source: Record<string, unknown>;
    try { source = JSON.parse(String(activity.source_ref)) as Record<string, unknown>; } catch {
      throw new AppError('E_FORBIDDEN', 'Routing source_ref is not the canonical host JSON', {
        details: { reason: 'routing-source-mismatch', field: 'shape', activityId: grant.activityId },
      });
    }
    const start = grant.start;
    const expected = start !== null && start.binding.kind === 'router'
      ? { schemaVersion: 'pisa.routing-source.v1', spaceId: grant.spaceId, batchId: start.binding.batchId, attemptId: start.binding.attemptId, coreRunId: grant.key.runId, ownerEpoch: start.binding.ownerEpoch }
      : null;
    if (expected === null) problems.push('binding');
    for (const field of ['schemaVersion', 'spaceId', 'batchId', 'attemptId', 'coreRunId', 'ownerEpoch'] as const) {
      if (expected !== null && source[field] !== expected[field]) problems.push(field);
    }
    if (Number(activity.owner_epoch) !== grant.ownerEpoch) problems.push('activity-epoch');
    if (problems.length > 0) {
      throw new AppError('E_FORBIDDEN', 'Routing source_ref does not match this run', {
        details: { reason: 'routing-source-mismatch', problems, activityId: grant.activityId },
      });
    }
  }

  #routerTrusted(grant: GrantState): TrustedExecutionContext {
    const start = grant.start;
    if (start === null || start.runNamespace !== 'core' || start.binding.kind !== 'router') {
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Only a core router run has a batch attempt', { details: { runKeyId: grant.keyId } });
    }
    const attempt = this.#db.prepare(
      `SELECT a.id, a.batch_id, a.owner_run_id, a.owner_epoch, a.snapshot_json, a.closed_at AS attempt_closed,
              b.space_id, b.closed_at AS batch_closed
         FROM batch_attempt a JOIN router_batch b ON b.id=a.batch_id WHERE a.id=?`,
    ).get(start.binding.attemptId) as Record<string, unknown> | undefined;
    if (!attempt) throw new AppError('E_STALE_ATTEMPT', 'Attempt is not registered', { details: { attemptId: start.binding.attemptId } });
    if (attempt.batch_closed !== null || attempt.attempt_closed !== null) {
      throw new AppError('E_STALE_ATTEMPT', 'Batch or attempt is closed', { details: { attemptId: String(attempt.id) } });
    }
    if (String(attempt.space_id) !== grant.spaceId) {
      throw new AppError('E_FORBIDDEN', 'Attempt Space does not match the run binding', { details: { reason: 'attempt-space' } });
    }
    if (Number(attempt.owner_epoch) !== start.binding.ownerEpoch) {
      throw new AppError('E_STALE_EPOCH', 'Attempt owner epoch moved', {
        details: { expected: start.binding.ownerEpoch, actual: Number(attempt.owner_epoch) },
      });
    }
    if (attempt.owner_run_id !== null && String(attempt.owner_run_id) !== grant.key.runId) {
      throw new AppError('E_STALE_ATTEMPT', 'Attempt is owned by another run', { details: { ownerRunId: String(attempt.owner_run_id) } });
    }
    const snapshot = JSON.parse(String(attempt.snapshot_json)) as { actor?: unknown };
    return {
      authenticatedActor: snapshot.actor as TrustedExecutionContext['authenticatedActor'],
      callerRunId: grant.key.runId,
      routerBinding: {
        batchId: String(attempt.batch_id), attemptId: String(attempt.id), ownerEpoch: Number(attempt.owner_epoch),
      },
    };
  }

  async #serveTask(grant: GrantState, requestId: string, body: Buffer, response: ServerResponse, parsed: Record<string, unknown>): Promise<void> {
    const task = grant.task;
    if (!task) throw new AppError('E_VALIDATION', 'Task grant is missing its assignment binding');
    void parsed;
    const requestDigest = sha256Hex(body);
    this.#record({ phase: 'registered', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
      requestDigest, detail: { taskId: task.taskId, assignmentId: task.assignmentId, kind: grant.kind } });
    this.#assertTaskBody(body, task);
    // A real Task request reserves before it may send. A fixture group is the F1d regression path.
    const fixtureGroup = task.fixture === true ? task.reservationGroup : undefined;
    if (fixtureGroup === undefined) {
      requireTaskAuthority(this.#db, this.#clock, grant);
      const amounts = planTaskReservation(Math.ceil(body.length / 4), DEFAULT_TOOL_RESERVE);
      reserveTaskRequest(this.#db, this.#clock, { taskId: task.taskId, requestId, amounts });
      this.#record({ phase: 'admitted', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash, requestDigest,
        detail: { path: 'task', group: taskRequestGroup(requestId), amounts } });
    }
    this.#audit({ phase: 'audited', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash, requestDigest,
      detail: { path: 'task', reservationGroup: fixtureGroup ?? taskRequestGroup(requestId) } });
    this.#activeRequests.set(grant.keyId, requestId);
    await this.#forward(grant, requestId, body, response, {
      onObservation: observation => {
        const usage = observation.usage ?? { inputTokens: 0, outputTokens: 0 };
        const toolCalls = new Set(observation.toolCallIds).size;
        if (fixtureGroup !== undefined) {
          // Historical F1d fixture path: the pre-registered group is settled exactly as before.
          const result = settleTaskGroup(this.#db, this.#clock, {
            groupId: fixtureGroup,
            actual: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, tool_calls: toolCalls },
            usageEventId: requestId, ref: `f1d-task:${requestId}`,
          });
          this.#record({ phase: 'task-settled', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
            requestDigest, detail: { state: result.state, code: 'code' in result ? result.code : null } });
          return;
        }
        if (!observation.complete || !observation.usage) {
          // No trustworthy usage: keep the reservation and record UNKNOWN; never settle zero.
          holdTaskUnknown(this.#db, this.#clock, { taskId: task.taskId, requestId, reason: observation.complete ? 'no-usage' : 'incomplete' });
          this.#holds += 1;
          this.#record({ phase: 'hold', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
            requestDigest, detail: { reason: 'usage-unproven', providerStatus: observation.status } });
          return;
        }
        if (toolCalls > 0) {
          // Tool calls must report outcomes before the request can be settled; the pending marker is
          // durable so a host death becomes UNKNOWN instead of a released reservation.
          const pending: PendingToolSettlement = {
            keyId: grant.keyId, capabilityHash: grant.capabilityHash, requestId,
            usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
            proposed: new Set(observation.toolCallIds), executed: new Map(), taskId: task.taskId,
          };
          this.#pendingTool.set(requestId, pending);
          this.#persistPendingMarker(pending);
          this.#record({ phase: 'hold', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
            requestDigest, detail: { reason: 'tool-pending', proposed: [...pending.proposed] } });
          return;
        }
        const result = settleTaskRequest(this.#db, this.#clock, {
          requestId, actual: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, tool_calls: 0 },
        });
        if (result.state === 'settled') this.#settled += 1;
        this.#record({ phase: result.state === 'blocked' ? 'hold' : 'task-settled', requestId, runKeyId: grant.keyId,
          capabilityHash: grant.capabilityHash, requestDigest,
          detail: { state: result.state, code: 'code' in result ? result.code : null, actual: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, tool_calls: 0 } } });
      },
    });
  }

  /** The model cannot widen the request beyond the bound Task/profile. */
  #assertTaskBody(body: Buffer, task: TaskBinding): void {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>; } catch {
      throw new AppError('E_VALIDATION', 'Task request body is not JSON', { details: { reason: 'body-json' } });
    }
    const claimed = parsed.taskId;
    if (claimed !== undefined && claimed !== task.taskId) {
      throw new AppError('E_FORBIDDEN', 'Request body may not select another task', { details: { reason: 'task-body', taskId: task.taskId } });
    }
    const revision = parsed.taskRevision;
    if (revision !== undefined && (task.expectedTaskRevision === undefined || revision !== task.expectedTaskRevision)) {
      throw new AppError('E_STALE_REVISION', 'Request body names a stale task revision', {
        details: { reason: 'task-body-revision', expected: task.expectedTaskRevision ?? null, supplied: revision },
      });
    }
  }

  /* ---------------------------------------------------------------- fetch ---- */

  async #forward(
    grant: GrantState,
    requestId: string,
    body: Buffer,
    response: ServerResponse,
    hooks: { readonly onObservation: (observation: ModelObservation) => void },
  ): Promise<void> {
    if (this.#faults.dieAfterDispatch === true) {
      // The host dies between dispatch and usage: nothing is proven, so nothing is released.
      this.#holds += 1;
      try { response.destroy(); } catch { /* already gone */ }
      throw new AppError('E_INTERNAL', 'Injected host death after dispatch', { details: { fault: 'die-after-dispatch', requestId } });
    }
    this.#upstreamRequests += 1;
    let upstream: Response;
    try {
      upstream = await fetch(`${this.#upstreamBaseUrl}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: new Uint8Array(body), redirect: 'error',
      });
    } catch (cause) {
      // The request is dispatched but nothing can be proven about the wire: keep the hold.
      hooks.onObservation({ requestId, runId: grant.keyId, status: 0, complete: false, toolCallIds: [] });
      throw cause;
    }
    this.#forwarded += 1;
    grant.forwarded += 1;
    this.#record({ phase: 'forwarded', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
      requestDigest: sha256Hex(body), detail: { status: upstream.status } });
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
      'x-pisa-request-id': requestId,
    });
    const observation = new SseObservation();
    let chunks = 0;
    const truncateAfter = this.#faults.truncateAfterChunks;
    try {
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          observation.write(chunk);
          response.write(chunk);
          chunks += 1;
          if (truncateAfter !== undefined && chunks >= truncateAfter) {
            // A severed stream is not an error the caller may interpret as "nothing happened".
            try { response.destroy(); } catch { /* already gone */ }
            break;
          }
        }
      }
    } catch (error) {
      // A transport reset or a failed write after dispatch is exactly the window the contract calls
      // UNKNOWN: no terminal event, no trustworthy usage. The observation must be recorded here or
      // the hold would linger with no freeze and the next request would be admitted.
      this.#record({ phase: 'hold', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash,
        requestDigest: null, detail: { status: upstream.status, reason: 'stream-error', error: String((error as Error)?.message ?? error) } });
      hooks.onObservation(observation.summary(requestId, grant.keyId, upstream.status));
      throw error;
    }
    const summary = observation.summary(requestId, grant.keyId, upstream.status);
    if (truncateAfter !== undefined && chunks >= truncateAfter && !summary.complete) {
      hooks.onObservation({ ...summary, complete: false });
      return;
    }
    response.end();
    hooks.onObservation(summary);
  }

  /* ----------------------------------------------------------- settlement ---- */

  #settleService(grant: GrantState, requestId: string, observation: ModelObservation): void {
    const settledAt = new Date(this.#clock.now()).toISOString();
    const toolCalls = new Set(observation.toolCallIds).size;
    if (!observation.complete || !observation.usage) {
      const held = this.#repo.settlement(requestId) === undefined;
      if (held) {
        this.#holds += 1;
        this.#repo.observe({
          requestId, outcome: 'unknown',
          actual: { input_tokens: observation.usage?.inputTokens ?? 0, output_tokens: observation.usage?.outputTokens ?? 0, tool_calls: toolCalls },
          evidenceRef: `gateway:unknown:${observation.status}:${observation.complete ? 'no-usage' : 'incomplete'}`,
          observedAt: settledAt,
        });
      }
      this.#record({ phase: 'hold', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash, requestDigest: null,
        detail: { status: observation.status, complete: observation.complete, reason: 'usage-unproven' } });
      return;
    }
    if (toolCalls > 0) {
      // The stream ended but the tool calls it proposed have not been executed yet. A response end
      // is not proof that a tool ran, so the parent stays unsettled (hold) until every proposed
      // tool call reports an outcome. A thrown tool handler therefore cannot have been billed.
      const pending = {
        keyId: grant.keyId, capabilityHash: grant.capabilityHash, requestId,
        usage: observation.usage, proposed: new Set(observation.toolCallIds), executed: new Map<string, boolean>(),
      };
      this.#pendingTool.set(requestId, pending);
      // Durable: a crash before the outcome must be recoverable by a fresh process.
      this.#persistPendingMarker(pending);
      this.#record({ phase: 'hold', requestId, runKeyId: grant.keyId, capabilityHash: grant.capabilityHash, requestDigest: null,
        detail: { reason: 'tool-outcome-pending', proposed: [...observation.toolCallIds] } });
      return;
    }
    this.#finalizeSettlement({ keyId: grant.keyId, capabilityHash: grant.capabilityHash, requestId,
      input: observation.usage.inputTokens, output: observation.usage.outputTokens, toolCalls: 0,
      evidenceRef: `gateway:usage:${observation.requestId}` });
  }

  /**
   * A tool call's real outcome. `executed` is what the host actually did, never what the proposal
   * said: a handler that threw before running contributes zero tool cost, and an "executed" report
   * without a matching claim is treated as not executed so an unclaimed tool can never be billed.
   */
  recordToolOutcome(keyId: string, toolCallId: string, executed: boolean): { readonly resolved: boolean; readonly settled: boolean } {
    for (const [requestId, pending] of this.#pendingTool) {
      if (pending.keyId !== keyId || !pending.proposed.has(toolCallId)) continue;
      if (this.#faults.dropToolOutcome === true) {
        // Fixture: a lost report leaves the persisted marker behind, exactly as a host crash would.
        this.#record({ phase: 'hold', requestId, runKeyId: keyId, capabilityHash: pending.capabilityHash, requestDigest: null,
          detail: { reason: 'tool-outcome-dropped', toolCallId } });
        return { resolved: false, settled: false };
      }
      const claimed = pending.taskId !== undefined
        ? taskClaimsForRequest(this.#db, requestId).some(item => item.toolCallId === toolCallId)
        : claimsForRequest(this.#db, requestId).some(item => item.toolCallId === toolCallId);
      const reallyExecuted = executed && claimed;
      if (executed && !claimed) {
        this.#record({ phase: 'hold', requestId, runKeyId: keyId, capabilityHash: pending.capabilityHash, requestDigest: null,
          detail: { reason: 'tool-executed-without-claim', toolCallId } });
      }
      pending.executed.set(toolCallId, reallyExecuted);
      if (pending.executed.size < pending.proposed.size) {
        this.#record({ phase: 'hold', requestId, runKeyId: keyId, capabilityHash: pending.capabilityHash, requestDigest: null,
          detail: { reason: 'tool-outcome-partial', toolCallId, executed: reallyExecuted, remaining: pending.proposed.size - pending.executed.size } });
        return { resolved: false, settled: false };
      }
      this.#pendingTool.delete(requestId);
      this.#clearPendingMarker(requestId);
      const executedCount = [...pending.executed.values()].filter(Boolean).length;
      if (pending.taskId !== undefined) {
        const result = settleTaskRequest(this.#db, this.#clock, {
          requestId,
          actual: { input_tokens: pending.usage.inputTokens, output_tokens: pending.usage.outputTokens, tool_calls: executedCount },
        });
        if (result.state === 'settled') this.#settled += 1;
        this.#record({ phase: result.state === 'blocked' ? 'hold' : 'task-settled', requestId, runKeyId: keyId,
          capabilityHash: pending.capabilityHash, requestDigest: null,
          detail: { state: result.state, code: 'code' in result ? result.code : null, toolCalls: executedCount } });
        return { resolved: true, settled: result.state === 'settled' };
      }
      this.#finalizeSettlement({ keyId, capabilityHash: pending.capabilityHash, requestId,
        input: pending.usage.inputTokens, output: pending.usage.outputTokens, toolCalls: executedCount,
        evidenceRef: `gateway:usage:tools:${requestId}` });
      return { resolved: true, settled: true };
    }
    return { resolved: false, settled: false };
  }

  /** Requests whose response proposed tool calls that have not all reported an outcome yet. */
  pendingToolRequests(): Array<{ requestId: string; proposed: string[]; resolved: string[] }> {
    return [...this.#pendingTool.values()].map(item => ({
      requestId: item.requestId, proposed: [...item.proposed], resolved: [...item.executed.keys()],
    }));
  }

  /**
   * Crash recovery. A pending tool settlement is persisted, so a new gateway over the same database
   * finds it without the dead process's memory: each one becomes an UNKNOWN observation that keeps
   * its hold and freezes the Space until a trusted reconciliation. Called at start, before any run
   * is accepted; it never sends and never settles.
   */
  recoverPendingTools(): { readonly recovered: string[] } {
    const found = this.#db.prepare('SELECT key, receipt_json FROM idempotency WHERE key LIKE ?')
      .all('w3:tool-pending:v1:%') as Array<{ key: string; receipt_json: string }>;
    const recovered: string[] = [];
    for (const row of found) {
      let marker: { requestId?: string; keyId?: string; proposed?: string[]; taskId?: string } = {};
      try { marker = JSON.parse(String(row.receipt_json)); } catch { /* unreadable marker */ }
      const requestId = String(marker.requestId ?? '');
      if (requestId.length > 0) {
        if (marker.taskId !== undefined) {
          holdTaskUnknown(this.#db, this.#clock, { taskId: String(marker.taskId), requestId, reason: 'recovered-tool-pending' });
          this.#holds += 1;
          recovered.push(requestId);
          this.#record({ phase: 'hold', requestId, runKeyId: String(marker.keyId ?? ''), capabilityHash: null,
            requestDigest: null, detail: { reason: 'recovered-task-tool-pending', proposed: marker.proposed ?? [] } });
        } else if (this.#repo.settlement(requestId) === undefined) {
          this.#repo.observe({
            requestId, outcome: 'unknown',
            actual: { input_tokens: 0, output_tokens: 0, tool_calls: 0 },
            evidenceRef: `gateway:recover:tool-pending:${requestId}`.slice(0, 512),
            observedAt: new Date(this.#clock.now()).toISOString(),
          });
          this.#holds += 1;
          recovered.push(requestId);
          this.#record({ phase: 'hold', requestId, runKeyId: String(marker.keyId ?? ''), capabilityHash: null,
            requestDigest: null, detail: { reason: 'recovered-tool-pending', proposed: marker.proposed ?? [] } });
        }
      }
      this.#db.prepare('DELETE FROM idempotency WHERE key=?').run(String(row.key));
    }
    return { recovered };
  }

  #persistPendingMarker(pending: PendingToolSettlement): void {
    const now = new Date(this.#clock.now()).toISOString();
    this.#db.prepare('INSERT OR REPLACE INTO idempotency(key,request_digest,receipt_json,created_at) VALUES(?,?,?,?)').run(
      pendingMarkerKey(pending.requestId),
      sha256Hex(stableJson([pending.requestId, [...pending.proposed]])),
      stableJson({ schemaVersion: 'pisa.tool-pending.v1', requestId: pending.requestId, keyId: pending.keyId,
        proposed: [...pending.proposed], ...(pending.taskId === undefined ? {} : { taskId: pending.taskId }), createdAt: now }),
      now,
    );
  }

  #clearPendingMarker(requestId: string): void {
    this.#db.prepare('DELETE FROM idempotency WHERE key=?').run(pendingMarkerKey(requestId));
  }

  /** A stopped or revoked run can no longer report: its open tool costs become unknown, not zero. */
  #resolvePendingForRun(keyId: string, reason: string): void {
    for (const [requestId, pending] of [...this.#pendingTool]) {
      if (pending.keyId !== keyId) continue;
      this.#pendingTool.delete(requestId);
      if (pending.taskId !== undefined) {
        holdTaskUnknown(this.#db, this.#clock, { taskId: pending.taskId, requestId, reason });
        this.#holds += 1;
        this.#record({ phase: 'hold', requestId, runKeyId: keyId, capabilityHash: pending.capabilityHash, requestDigest: null,
          detail: { reason, proposed: [...pending.proposed], resolved: [...pending.executed.keys()] } });
      } else if (this.#repo.settlement(requestId) === undefined) {
        this.#repo.observe({
          requestId, outcome: 'unknown',
          actual: { input_tokens: pending.usage.inputTokens, output_tokens: pending.usage.outputTokens, tool_calls: 0 },
          evidenceRef: `gateway:${reason}:${requestId}`.slice(0, 512),
          observedAt: new Date(this.#clock.now()).toISOString(),
        });
        this.#holds += 1;
        this.#record({ phase: 'hold', requestId, runKeyId: keyId, capabilityHash: pending.capabilityHash, requestDigest: null,
          detail: { reason, proposed: [...pending.proposed], resolved: [...pending.executed.keys()] } });
      }
      this.#clearPendingMarker(requestId);
    }
  }

  #finalizeSettlement(input: {
    readonly keyId: string; readonly capabilityHash: string | null; readonly requestId: string;
    readonly input: number; readonly output: number; readonly toolCalls: number; readonly evidenceRef: string;
  }): void {
    const settledAt = new Date(this.#clock.now()).toISOString();
    const actual: ServiceAmounts = { input_tokens: input.input, output_tokens: input.output, tool_calls: input.toolCalls };
    const effective = this.#repo.effectiveHold(input.requestId);
    const overrun = (['input_tokens', 'output_tokens', 'tool_calls'] as const)
      .filter(unit => actual[unit] > Number(effective.find(row => row.unit === unit)?.effective_amount ?? 0));
    if (overrun.length > 0) {
      // The true amount is preserved; the hold is kept and the Space stays frozen.
      this.#holds += 1;
      this.#repo.observe({ requestId: input.requestId, outcome: 'overrun', actual, evidenceRef: `gateway:overrun:${overrun.join(',')}`, observedAt: settledAt });
      this.#record({ phase: 'overrun', requestId: input.requestId, runKeyId: input.keyId, capabilityHash: input.capabilityHash, requestDigest: null,
        detail: { actual, overrunUnits: overrun } });
      return;
    }
    try {
      const result = this.#repo.settle({
        requestId: input.requestId, actual, proofKind: 'provider_usage',
        evidenceRef: input.evidenceRef, settledAt,
      });
      if (!result.replayed) this.#settled += 1;
      this.#record({ phase: 'settled', requestId: input.requestId, runKeyId: input.keyId, capabilityHash: input.capabilityHash, requestDigest: null,
        detail: { replayed: result.replayed, actual } });
    } catch (error) {
      // A conflicting second observation must never overwrite the first settlement.
      this.#holds += 1;
      const code = error instanceof AppError ? error.code : 'E_INTERNAL';
      this.#repo.observe({
        requestId: input.requestId, outcome: 'overrun', actual,
        evidenceRef: `gateway:conflict:${code}`.slice(0, 512), observedAt: settledAt,
      });
      this.#record({ phase: 'overrun', requestId: input.requestId, runKeyId: input.keyId, capabilityHash: input.capabilityHash, requestDigest: null,
        detail: { conflict: code, actual } });
    }
  }

  /* -------------------------------------------------------------- tool path ---- */

  /** Tool accounting helper for the host tool handler: reads the claim ledger only. */
  toolClaims(requestId: string): number {
    return claimedToolCount(this.#db, requestId);
  }

  /**
   * Task tool claim used by the host handler. The request must still be the active Task request
   * for this run and the id must be in its proposed set; only the first claim executes.
   */
  claimTaskTool(keyId: string, toolCallId: string): { readonly requestId: string; readonly execute: boolean; readonly replayed: boolean } {
    const pending = [...this.#pendingTool.values()].find(item => item.keyId === keyId && item.taskId !== undefined && item.proposed.has(toolCallId));
    if (!pending || pending.taskId === undefined) {
      throw new AppError('E_VALIDATION', 'Tool call is not pending for this Task run', { details: { reason: 'task-tool-not-pending', keyId, toolCallId } });
    }
    const grant = this.#grants.get(keyId);
    if (!grant) throw new AppError('E_NOT_FOUND', 'No grant for this run', { details: { keyId } });
    const result = claimTaskTool(this.#db, {
      key: grant.key,
      taskId: pending.taskId, requestId: pending.requestId, toolCallId,
      claimedAt: new Date(this.#clock.now()).toISOString(),
    });
    return { requestId: pending.requestId, execute: result.execute, replayed: result.replayed };
  }

  /** Total service requests an attempt has made (HTTP + tool-only), for evidence. */
  attemptServiceRequestCount(attemptId: string): number {
    return Number((this.#db.prepare(
      `SELECT COUNT(*) AS c FROM service_request q
         JOIN core_service_run b ON b.core_run_id=q.run_id AND q.run_namespace='core'
         JOIN w2f_run r ON r.id=b.core_run_id WHERE r.attempt_id=?`,
    ).get(attemptId) as { c: number }).c);
  }

  attemptModelRequests(attemptId: string): number {
    return Number((this.#db.prepare('SELECT model_requests FROM batch_attempt WHERE id=?').get(attemptId) as { model_requests?: number } | undefined)?.model_requests ?? 0);
  }

  taskServiceRows(runId: string): number {
    return Number((this.#db.prepare('SELECT COUNT(*) AS c FROM service_request WHERE run_id=?').get(runId) as { c: number }).c);
  }
}

/* ------------------------------------------------------------------ helpers ---- */

function parseBody(body: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')); } catch {
    throw new AppError('E_VALIDATION', 'Body is not JSON', { details: { reason: 'body-json' } });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('E_VALIDATION', 'Body must be a JSON object', { details: { reason: 'body-shape' } });
  }
  return parsed as Record<string, unknown>;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += (chunk as Buffer).length;
    if (bytes > MAX_BODY_BYTES) throw new AppError('E_VALIDATION', 'Body too large', { details: { reason: 'body-size', max: MAX_BODY_BYTES } });
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

function failResponse(response: ServerResponse, status: number, code: string, details: Record<string, unknown>): void {
  try {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) { response.destroy(); return; }
    response.writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { code, message: code, details } }));
  } catch {
    try { response.destroy(); } catch { /* no remaining channel */ }
  }
}
