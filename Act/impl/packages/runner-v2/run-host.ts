/**
 * F1a RunHost: the only business-database writer and the only thing that may declare a run
 * ready or stopped.
 *
 * Ready requires all of: a host-spawned child whose file hash equals the bound implementation
 * hash, the host-observed OS creation identity of that process, a handshake whose RunKey /
 * protocol / profile / tool set / session identity are consistent with this run, a session id
 * shaped like an SDK-generated UUIDv7 inside the start window, and the SDK startup health probe.
 *
 * Stop requires an observed OS exit: an explicit not-found or a changed creation time for the
 * recorded PID. The boot approximation is diagnostic only and is never an exit proof.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { sha256Hex } from '../contracts/text.ts';
import { runKeyId, parseRunKey } from '../contracts/sql/e009-runkey.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import type { ExecutionSlotLimits, ExecutionSlotRecoveryReport, ExecutionSlots } from '../control-v2/execution-slots.ts';
import { CapabilityGateway } from './capability.ts';
import type { CapabilityPort, CapabilityStats } from './capability.ts';
import { CATALOG_PROFILE, RUNNER_PROTOCOL, parseRunnerStart, roleTools, startRunKey } from './contract.ts';
import type { RunnerStart } from './contract.ts';
import { bootIdString, observationFor, sameBootId } from './identity.ts';
import type { IdentitySnapshot, IdentityPort, ProcessObservation } from './identity.ts';
import { HostIpc } from './ipc.ts';
import type { Frame, HostConnection } from './ipc.ts';
import { verifyServicePolicy } from './policy.ts';
import type { ServicePolicySnapshot } from './policy.ts';
import { RunStore } from './store.ts';
import type { ObservedIdentity, RunStore as RunStoreType, ServiceRestart } from './store.ts';

export interface RunHostTimeouts {
  readonly connectMs: number;
  readonly sdkReadyMs: number;
  readonly stopExitMs: number;
  readonly stopSettleMs: number;
}

const DEFAULT_TIMEOUTS: RunHostTimeouts = Object.freeze({ connectMs: 20_000, sdkReadyMs: 120_000, stopExitMs: 4_000, stopSettleMs: 1_500 });

export interface SpawnRecord {
  readonly runKeyId: string;
  readonly pid: number;
  readonly at: string;
  readonly nonce: string;
  readonly reason: string;
  readonly runDir: string;
}

export interface HandshakeReport {
  readonly runKeyId: string;
  readonly nonce: string;
  readonly protocol: string;
  readonly runNamespace: string;
  readonly runId: string;
  readonly role: string;
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly catalogProfile: string;
  readonly toolNames: readonly string[];
  readonly activeToolNames: readonly string[];
  readonly callableToolNames: readonly string[];
  readonly sessionId: string;
  readonly sessionHeader: Record<string, unknown>;
  readonly sessionFile: string | null;
  readonly sdkVersion: string | null;
  readonly sdk?: { readonly initialized?: unknown; readonly packageVersion?: unknown };
  readonly childPid: number | null;
  readonly servedModelRequests: number | null;
}

export interface StartRecord {
  readonly runKeyId: string;
  readonly nonce: string;
  readonly startedAt: string;
  readonly verification: Record<string, unknown>;
  readonly rejected: string | null;
  readonly rejectionCode: string | null;
}

export interface RunHandle {
  readonly key: RunKey;
  readonly keyId: string;
  readonly pid: number;
  readonly creationTime: string;
  readonly bootId: string;
  readonly sessionId: string;
  readonly capabilityId: string;
  readonly capabilityBaseUrl: string;
  readonly state: string;
  readonly nonce: string;
  readonly readyVersion: number;
  readonly policy: ServicePolicySnapshot | null;
  readonly readyObservedAt: string;
  readonly childEntrySha256: string;
}

export interface StopResult {
  readonly runKeyId: string;
  readonly state: 'stopped' | 'unknown' | 'stopping';
  readonly proof: 'exit_observed' | 'supervision_lost' | 'already_stopped';
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly exitEvent: boolean;
  readonly osObservation: string;
  readonly version: number;
}

/** Internal cleanup diagnostics; these are observations, never new run-state facts. */
export interface CleanupRunObservation {
  readonly runKey: RunKey; readonly runKeyId: string; readonly pid: number;
  readonly creationTime: string; readonly nonce: string; readonly bootId: string;
  readonly binding: RunnerStart['binding']; readonly requestedAt: string; readonly finishedAt: string;
  readonly killAttempted: boolean; readonly exitEvent: boolean; readonly exitCode: number | null;
  readonly signal: string | null; readonly osObservation: string;
  readonly observability: 'verified-exited' | 'UNKNOWN';
  readonly killed: 1; readonly verified: 0 | 1; readonly error: string | null;
}

export interface RecoveryEntry {
  readonly runKeyId: string;
  readonly table: 'w2f_run' | 'service_run';
  readonly before: string;
  readonly after: string;
  readonly action: string;
  readonly pidMatched: boolean | null;
  readonly bootMatched: boolean | null;
  readonly startAck: 'confirmed' | 'missing' | 'not-applicable';
  readonly spawned: false;
  readonly killed: boolean;
}

export interface RecoveryReport {
  readonly scanned: number;
  readonly entries: readonly RecoveryEntry[];
  readonly spawnAttempts: number;
  readonly killed: number;
  readonly holdsBefore: ReturnType<RunStoreType['holdCensus']>;
  readonly holdsAfter: ReturnType<RunStoreType['holdCensus']>;
  readonly unobservable: readonly string[];
  /**
   * D4 restart re-check per Space. It never frees a slot: UNKNOWN occupants stay counted and
   * bindings without one effective active assignment are reported, not repaired by guessing.
   */
  readonly slots: readonly ExecutionSlotRecoveryReport[];
}

export interface ToolCallContext {
  readonly runKey: RunKey;
  readonly runKeyId: string;
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly role: string;
  readonly ownerEpoch: number | null;
  readonly state: string;
  readonly toolCallId: string;
  readonly name: string;
  readonly params: unknown;
}

/** Facts the host itself observed when it accepted a STARTED frame. */
export interface StartConfirmation {
  readonly runKey: RunKey;
  readonly runKeyId: string;
  readonly pid: number;
  readonly nonce: string;
  readonly sessionId: string;
  readonly startedAt: string;
}

export interface CapabilityFactoryContext {
  readonly key: RunKey;
  readonly keyId: string;
  readonly nonce: string;
  readonly start: RunnerStart;
  readonly upstreamBaseUrl: string;
}

/** The host's trusted verdict for one tool call, reported exactly once per terminal path. */
export interface ToolOutcome {
  readonly runKey: RunKey;
  readonly runKeyId: string;
  readonly toolCallId: string;
  readonly name: string;
  /** True only when the bound handler completed; any refusal or throw is false. */
  readonly executed: boolean;
  readonly code: string | null;
  readonly reason: string | null;
}

/** Trusted delivery event: the run key is the host's, never the child's claim. */
export interface DeliveryEvent {
  readonly runKey: RunKey;
  readonly runKeyId: string;
  /** DELIVERY_ACK | DELIVERY_OBSERVED | DELIVERY_FAILED */
  readonly type: string;
  readonly frame: Frame;
}

export interface RunHostOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly rootDir: string;
  readonly childEntryPath: string;
  /** SHA-256 of the bound child entry; a different file is refused before registration. */
  readonly childEntrySha256: string;
  readonly identity: IdentityPort;
  readonly upstreamBaseUrl: string;
  readonly policySchemaPath: string;
  readonly timeouts?: Partial<RunHostTimeouts>;
  /** Fault-injection fixture only: which child entry behaviour to ask for. */
  readonly childBehaviour?: string;
  /** Observer for the pre-ready window; it can probe the still-inactive capability. */
  readonly onStarting?: (info: { runKey: RunKey; runKeyId: string; nonce: string; capabilityBaseUrl: string }) => void | Promise<void>;
  /** Host-side business tool dispatch; identity comes from the bound connection, never the params. */
  readonly toolHandler?: (context: ToolCallContext) => Promise<unknown> | unknown;
  /**
   * Trusted pre-execution authorization for a business tool (F1b Task claims). Returning
   * `{execute:false}` refuses the call before the handler runs; a throw is a refusal too.
   */
  readonly toolAuthorizer?: (context: ToolCallContext) => { readonly execute: boolean; readonly reason?: string };
  /** Fault injection: simulate a host crash after the ready commit and before START. */
  readonly crashAfterReadyBeforeStart?: boolean;
  /**
   * Optional capability implementation. Defaults to the F1a loopback gateway; a v2 accounting
   * gateway is injected here. It receives the exact bound start, so it can never be widened.
   */
  readonly capabilityFactory?: (context: CapabilityFactoryContext) => CapabilityPort | Promise<CapabilityPort>;
  /**
   * Trusted host notification that this run's START was acknowledged by its own child on its own
   * IPC connection. Throwing refuses the sending right: an unpersisted confirmation must not arm
   * anything. Never invoked from recover().
   */
  readonly onStartConfirmed?: (confirmation: StartConfirmation) => void | Promise<void>;
  /**
   * Trusted per-tool outcome sink. Invoked exactly once for every tool call the host terminates,
   * including a handler that throws, so a caller that holds a pending tool cost can always resolve
   * it. Silently omitted only by callers that do not bill tools.
   */
  readonly onToolOutcome?: (outcome: ToolOutcome) => void | Promise<void>;
  /**
   * Trusted delivery event sink (F1b). Frames are accepted only on the connection bound to a live,
   * STARTED run; the callback receives the host-verified run key, never a model-supplied one.
   */
  readonly onDeliveryEvent?: (event: DeliveryEvent) => void | Promise<void>;
  /**
   * Catalog profile written into the child config and required in the handshake. Defaults to the
   * F1a/F1d v9 profile; only the F1b host opts into v10, so old batches keep their own profile.
   */
  readonly catalogProfile?: string;
  /** F1b opt-in: enable the fresh Worker variant; every other host keeps the F1a profile set. */
  readonly enableWorker?: boolean;
  /** F1c opt-in: additionally allow the frozen Job tool subset for the fresh Worker. */
  readonly enableF1cTools?: boolean;
  /**
   * Require the STARTED frame to echo this start's nonce. It defaults to true whenever a v2
   * capability implementation is injected, so a v2 host cannot silently fall back to the lenient
   * F1a rule by forgetting the flag; only the pinned F1a child entry needs the override.
   */
  readonly requireStartedNonce?: boolean;
  /**
   * D4 execution slots per Space (Worker/Reviewer shared + Router). Left unset by the legacy
   * low-level compositions (no capacity gate, previous behaviour preserved). The production
   * composition passes `DEFAULT_EXECUTION_SLOT_LIMITS` (4+1) explicitly and records that value.
   */
  readonly slots?: Partial<ExecutionSlotLimits> | null;
}

interface LiveRun {
  readonly key: RunKey;
  readonly keyId: string;
  readonly child: ChildProcess;
  readonly nonce: string;
  readonly capability: CapabilityPort;
  readonly expected: RunnerStart;
  readonly pid: number;
  readonly runDir: string;
  readonly sessionDir: string;
  readonly spawnRequestedAt: number;
  creationTime: string;
  bootId: string;
  connection: HostConnection | null;
  exit: { code: number | null; signal: NodeJS.Signals | null; at: string } | null;
  notices: string[];
  startedAt: string | null;
  /** Set only when the host actually wrote the START frame; a STARTED without it is refused. */
  startSentAt: string | null;
}

interface PendingHandshake {
  readonly nonce: string;
  readonly keyId: string;
  readonly expected: RunnerStart;
  /** The pid this host spawned; a HELLO may not claim any other process. */
  pid: number | null;
  /** Last refused HELLO claim, so a child that only ever mis-claimed fails with FORBIDDEN. */
  lastHelloProblem: string | null;
  connection: HostConnection | null;
  resolve: (frame: HandshakeReport) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout | null;
}

const CHILD_ENV_KEYS = ['SystemRoot', 'PATH', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'HOMEDRIVE', 'HOMEPATH', 'OS'];
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** An externally supplied prompt is one bounded instruction, never a transcript or a manifest. */
const MAX_PROMPT_CHARS = 2000;

/** SDK session ids are UUIDv7: the first 48 bits carry the creation instant in ms. */
function uuidV7Millis(id: string): number | null {
  if (!UUID_V7.test(id)) return null;
  const hex = id.slice(0, 8) + id.slice(9, 13);
  const value = Number.parseInt(hex, 16);
  return Number.isFinite(value) ? value : null;
}

export class RunHost {
  readonly #db: DatabaseSync;
  readonly #store: RunStore;
  readonly #clock: Clock;
  readonly #rootDir: string;
  readonly #childEntryPath: string;
  readonly #childEntrySha256: string;
  readonly #identity: IdentityPort;
  readonly #upstreamBaseUrl: string;
  readonly #policySchemaPath: string;
  readonly #timeouts: RunHostTimeouts;
  readonly #ipc: HostIpc;
  readonly #childBehaviour: string;
  readonly #onStarting: RunHostOptions['onStarting'];
  readonly #toolHandler: RunHostOptions['toolHandler'];
  readonly #toolAuthorizer: RunHostOptions['toolAuthorizer'];
  readonly #crashAfterReadyBeforeStart: boolean;
  readonly #capabilityFactory: RunHostOptions['capabilityFactory'];
  readonly #onStartConfirmed: RunHostOptions['onStartConfirmed'];
  readonly #onToolOutcome: RunHostOptions['onToolOutcome'];
  readonly #onDeliveryEvent: RunHostOptions['onDeliveryEvent'];
  readonly #catalogProfile: string;
  readonly #enableWorker: boolean;
  readonly #enableF1cTools: boolean;
  readonly #requireStartedNonce: boolean;
  readonly #live = new Map<string, LiveRun>();
  #cleanupReport: {killed:number;verified:number;runs:CleanupRunObservation[]} | null = null;
  get cleanupReport(): Readonly<{killed:number;verified:number;runs:readonly CleanupRunObservation[]}> | null { return this.#cleanupReport; }
  readonly #capabilities = new Map<string, CapabilityPort>();
  readonly #pending = new Map<string, PendingHandshake>();
  readonly #connectionRun = new Map<HostConnection, string>();
  readonly #probes = new Map<string, (frame: Frame) => void>();
  readonly #startedWaiters = new Map<string, Array<{ resolve: () => void; reject: (error: unknown) => void }>>();
  spawnAttempts: SpawnRecord[] = [];
  starts: StartRecord[] = [];
  ipcRejects: Array<{ at: string; reason: string; nonce: unknown; remote: string }> = [];
  deliveryErrors: Array<{ at: string; runKeyId: string; type: string; error: string }> = [];
  #hostCreation: string | null = null;

  private constructor(options: RunHostOptions, ipc: HostIpc) {
    this.#db = options.db;
    this.#rootDir = resolve(options.rootDir);
    // D4: the capacity gate is enforced over the persistent run domain (shared DB + this run root),
    // not over a single Space.
    this.#store = new RunStore(options.db, options.clock, {
      slots: options.slots,
      domain: { runRoot: this.#rootDir },
    });
    this.#clock = options.clock;
    this.#childEntryPath = resolve(options.childEntryPath);
    this.#childEntrySha256 = options.childEntrySha256;
    this.#identity = options.identity;
    this.#upstreamBaseUrl = options.upstreamBaseUrl;
    this.#policySchemaPath = options.policySchemaPath;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts ?? {}) };
    this.#childBehaviour = options.childBehaviour ?? 'normal';
    this.#onStarting = options.onStarting;
    this.#toolHandler = options.toolHandler;
    this.#toolAuthorizer = options.toolAuthorizer;
    this.#crashAfterReadyBeforeStart = options.crashAfterReadyBeforeStart === true;
    this.#capabilityFactory = options.capabilityFactory;
    this.#onStartConfirmed = options.onStartConfirmed;
    this.#onToolOutcome = options.onToolOutcome;
    this.#onDeliveryEvent = options.onDeliveryEvent;
    this.#catalogProfile = options.catalogProfile ?? CATALOG_PROFILE;
    this.#enableWorker = options.enableWorker === true;
    this.#enableF1cTools = options.enableF1cTools === true;
    // Fail closed for any injected v2 capability: the nonce echo is required unless the caller
    // explicitly opts out for the pinned F1a child entry.
    this.#requireStartedNonce = options.requireStartedNonce ?? (options.capabilityFactory !== undefined);
    this.#ipc = ipc;
    ipc.onConnection(connection => this.#acceptConnection(connection));
  }

  static async create(options: RunHostOptions): Promise<RunHost> {
    // The child entry is part of the implementation spec; anything else may never be spawned.
    let actual: string;
    try {
      actual = createHash('sha256').update(readFileSync(resolve(options.childEntryPath))).digest('hex');
    } catch (error) {
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Child entry cannot be read', {
        details: { childEntryPath: options.childEntryPath, sdkStarted: false, cause: String((error as Error)?.message ?? error) },
      });
    }
    if (actual !== options.childEntrySha256) {
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Child entry does not match the bound implementation hash', {
        details: { childEntryPath: resolve(options.childEntryPath), expected: options.childEntrySha256, actual, sdkStarted: false },
      });
    }
    const ipc = await HostIpc.listen();
    const host = new RunHost(options, ipc);
    const snapshot = await options.identity.snapshot([process.pid]);
    if (snapshot.ok) {
      const self = snapshot.processes.find(item => item.pid === process.pid);
      if (self?.alive === true && self.creationTime !== null) host.#hostCreation = self.creationTime;
    }
    return host;
  }

  get store(): RunStore {
    return this.#store;
  }

  /** D4 slot census/admission view over this host's database connection (read-only). */
  get slots(): ExecutionSlots {
    return this.#store.slots;
  }

  /** Whether this host's store installed the D4 capacity gate (explicit production composition). */
  get slotsEnabled(): boolean {
    return this.#store.slotsEnabled;
  }

  get ipcPort(): number {
    return this.#ipc.port;
  }

  get childEntry(): { path: string; sha256: string } {
    return { path: this.#childEntryPath, sha256: this.#childEntrySha256 };
  }

  /* ----------------------------------------------------------------- start ---- */

  async start(input: unknown): Promise<RunHandle> {
    const start = parseRunnerStart(input, { enableWorker: this.#enableWorker, jobTools: this.#enableF1cTools });
    const key = startRunKey(start);
    const keyId = runKeyId(key);
    if (this.#live.has(keyId)) {
      throw new AppError('E_STALE_EPOCH', 'Run already has a live supervisor', { details: { runKey: keyId } });
    }
    const policy = start.runNamespace === 'service' ? this.#verifyPolicy(start) : null;
    if (start.runNamespace === 'core' && start.role === 'worker') {
      this.#store.assertWorkerAssignment(start);
      this.#store.insertWorkerStarting(start, RUNNER_PROTOCOL);
    } else if (start.runNamespace === 'core') {
      this.#store.assertCoreAttempt(start);
      this.#store.insertCoreStarting(start, RUNNER_PROTOCOL);
    } else {
      this.#store.insertServiceStarting(start, RUNNER_PROTOCOL);
    }
    // Everything from here on must fail closed: a registered run may never be left "starting".
    let capability: CapabilityPort | null = null;
    let live: LiveRun | null = null;
    const nonce = randomBytes(16).toString('hex');
    try {
      const runDir = this.#prepareRunDir(key);
      capability = this.#capabilityFactory
        ? await this.#capabilityFactory({ key, keyId, nonce, start, upstreamBaseUrl: this.#upstreamBaseUrl })
        : await CapabilityGateway.create({ upstreamBaseUrl: this.#upstreamBaseUrl });
      this.#capabilities.set(keyId, capability);
      const configPath = join(runDir, 'child-config.json');
      writeFileSync(configPath, JSON.stringify({
        runKey: { runNamespace: key.runNamespace, runId: key.runId },
        protocol: RUNNER_PROTOCOL,
        catalogProfile: this.#catalogProfile,
        role: start.role,
        ...(start.runNamespace === 'core' && start.role === 'worker' ? { taskId: start.taskId } : {}),
        modelProfileId: start.modelProfileId,
        modelProfileVersion: start.modelProfileVersion,
        tools: [...start.tools],
        modelHeaders: { ...capability.modelHeaders },
        runDir,
        cwd: join(runDir, 'work'),
        agentDir: join(runDir, 'agent'),
        sessionDir: join(runDir, 'session'),
        evidenceDir: join(runDir, 'evidence'),
        logPath: join(runDir, 'child.log'),
        ipcPort: this.#ipc.port,        nonce,
        capabilityBaseUrl: capability.baseUrl,
        expected: start.expected,
        behaviour: this.#childBehaviour,
      }, null, 2) + '\n', 'utf8');
      const handshake = this.#registerPending(nonce, keyId, start);
      // The rejection is awaited below; this guard only stops an early rejection (e.g. a HELLO
      // hijack during the pre-spawn observer) from surfacing as an unhandled rejection.
      handshake.catch(() => { /* handled by the await below */ });
      if (this.#onStarting) await this.#onStarting({ runKey: key, runKeyId: keyId, nonce, capabilityBaseUrl: capability.baseUrl });
      // The bound hash is re-read immediately before and after spawn: a file replaced after
      // RunHost.create must never be executed as this run's child.
      const preSpawnSha = this.#hashChildEntry('pre-spawn');
      const spawnRequestedAt = Date.now();
      const child = spawn(process.execPath, [this.#childEntryPath, configPath], {
        stdio: 'ignore', windowsHide: true, cwd: runDir, env: childEnv(),
      });
      const pid = child.pid;
      if (pid === undefined) throw new AppError('E_ENV_UNSUPPORTED', 'Child process could not be created', { details: { runKeyId: keyId } });
      const postSpawnSha = this.#hashChildEntry('post-spawn');
      this.spawnAttempts.push({ runKeyId: keyId, pid, at: this.#now(), nonce, reason: 'start', runDir });
      const pendingHandshake = this.#pending.get(nonce);
      if (pendingHandshake) pendingHandshake.pid = pid;
      live = {
        key, keyId, child, nonce, capability, expected: start, pid, runDir, sessionDir: join(runDir, 'session'),
        spawnRequestedAt, creationTime: '', bootId: '', connection: null, exit: null, notices: [], startedAt: null, startSentAt: null,
      };
      this.#live.set(keyId, live);
      child.once('exit', (code, signal) => {
        if (live === null) return;
        live.exit = { code, signal, at: this.#now() };
        const pending = this.#pending.get(nonce);
        if (pending) {
          if (pending.timer !== null) clearTimeout(pending.timer);
          this.#pending.delete(nonce);
          if (pending.lastHelloProblem !== null) {
            pending.reject(new AppError('E_FORBIDDEN', 'Child never presented a HELLO for this run', {
              details: { runKeyId: keyId, problem: pending.lastHelloProblem, exitCode: code, signal, sdkStarted: false },
            }));
          } else {
            pending.reject(new AppError('E_EVIDENCE_INVALID', 'Child exited before SDK_READY', {
              details: { runKeyId: keyId, exitCode: code, signal, sdkStarted: false },
            }));
          }
        }
      });
      const identity = await this.#observeIdentity(pid, 'start', spawnRequestedAt);
      live.creationTime = identity.creationTime;
      live.bootId = identity.bootId;
      const frame = await handshake;
      const verification = this.#verifyHandshake(live, frame);
      const stateAtHandshake = this.#stateOf(key);
      const health = capability.stats();
      if (stateAtHandshake !== 'starting') {
        throw new AppError('E_STALE_EPOCH', 'SDK_READY arrived after the run left starting', { details: { runKeyId: keyId, stateAtHandshake } });
      }
      if (health.healthChecks < 1) {
        throw new AppError('E_EVIDENCE_INVALID', 'SDK startup health probe is missing; handshake is not backed by SDK initialisation', {
          details: { runKeyId: keyId, healthChecks: health.healthChecks, sdkStarted: false },
        });
      }
      if (health.forwardedSends !== 0) {
        throw new AppError('E_FORBIDDEN', 'A model request was forwarded before the run was ready', { details: { runKeyId: keyId, forwardedSends: health.forwardedSends } });
      }
      verification.stateAtHandshake = stateAtHandshake;
      verification.capabilityActiveAtHandshake = health.active;
      verification.healthChecks = health.healthChecks;
      verification.childEntrySha256 = this.#childEntrySha256;
      verification.childEntryVerifiedSha = preSpawnSha;
      verification.childEntryPostSpawnSha = postSpawnSha;
      const observed = {
        pid, processCreatedAt: identity.creationTime, bootId: identity.bootId, handshakeNonce: nonce,
      } satisfies ObservedIdentity;
      let readyVersion: number;
      let readyObservedAt: string;
      const evidenceRef = `ipc:${nonce}:pid=${pid}:created=${identity.creationTime}`;
      if (start.runNamespace === 'core' && start.role === 'worker') {
        const promoted = this.#store.promoteWorkerReady(key, observed, frame.sessionId, evidenceRef);
        readyVersion = promoted.version;
        readyObservedAt = promoted.observedAt;
      } else if (start.runNamespace === 'core') {
        const promoted = this.#store.promoteCoreReady(key, observed, frame.sessionId, evidenceRef);
        readyVersion = promoted.version;
        readyObservedAt = promoted.observedAt;
        this.#store.linkCoreServiceRunAfterReady(start.runId, start.budgetBinding.activityId);
      } else {
        const promoted = this.#store.promoteServiceReady(key, observed, evidenceRef);
        readyVersion = promoted.version;
        readyObservedAt = promoted.observedAt;
      }
      if (this.#crashAfterReadyBeforeStart) {
        // Fault injection only: behaves like a host crash between the ready commit and START.
        throw new AppError('E_INTERNAL', 'injected crash after ready commit before START', {
          details: { runKeyId: keyId, fault: 'crash-after-ready' },
        });
      }
      capability.activate();
      this.#send(live, { type: 'START', runKey: { runNamespace: key.runNamespace, runId: key.runId }, activatedAt: readyObservedAt });
      live.startSentAt = this.#now();
      this.starts.push({ runKeyId: keyId, nonce, startedAt: this.#now(), verification, rejected: null, rejectionCode: null });
      return {
        key, keyId, pid, creationTime: identity.creationTime, bootId: identity.bootId, sessionId: frame.sessionId,
        capabilityId: `cap:${keyId}:${nonce}`, capabilityBaseUrl: capability.baseUrl, state: 'ready', nonce,
        readyVersion, policy, readyObservedAt, childEntrySha256: preSpawnSha,
      };
    } catch (error) {
      const fault = error instanceof AppError ? (error.details as { fault?: unknown } | undefined)?.fault : undefined;
      if (fault === 'crash-after-ready') {
        // Fault injection: the host is treated as dead here; the test cleans up the child and
        // the next host recovers from the persisted ready row without a START acknowledgement.
        this.#cancelPending(nonce);
        throw error;
      }
      this.#cancelPending(nonce);
      if (live) this.#killChild(live);
      const failure = error instanceof AppError
        ? error
        : new AppError('E_INTERNAL', 'Run start failed before the run could become ready', { cause: error, details: { runKeyId: keyId } });
      if (capability) {
        capability.revoke();
        try { await capability.close(); } catch { /* already closed */ }
      }
      this.#live.delete(keyId);
      this.starts.push({
        runKeyId: keyId, nonce, startedAt: this.#now(), verification: {},
        rejected: String((failure as Error)?.message ?? failure), rejectionCode: failure.code,
      });
      this.#failClosed(start, failure.code, String((failure as Error)?.message ?? failure));
      throw failure;
    }
  }

  /* ------------------------------------------------------------------ stop ---- */

  async stop(key: RunKey, options: { exitTimeoutMs?: number } = {}): Promise<StopResult> {
    const parsed = parseRunKey(key);
    const keyId = runKeyId(parsed);
    const live = this.#live.get(keyId) ?? null;
    const before = this.#stateOf(parsed);
    if (before === 'stopped') {
      return {
        runKeyId: keyId, state: 'stopped', proof: 'already_stopped', exitCode: live?.exit?.code ?? null,
        signal: live?.exit?.signal ?? null, exitEvent: false, osObservation: 'not-observed', version: this.#versionOf(parsed),
      };
    }
    const row = parsed.runNamespace === 'core' ? this.#store.coreRun(parsed) : this.#store.serviceRun(parsed);
    // 1. Sending/writing right is withdrawn before the exit request.
    live?.capability.revoke();
    if (before === 'unknown') {
      // UNKNOWN may only move through a reconciliation fact (reconciled_dead); never guess here.
      this.#notify(live, { type: 'STOP', runKey: { runNamespace: parsed.runNamespace, runId: parsed.runId } });
      if (row.pid === null || row.processCreatedAt === null) {
        return { runKeyId: keyId, state: 'unknown', proof: 'supervision_lost', exitCode: null, signal: null, exitEvent: false, osObservation: 'no-pid', version: this.#versionOf(parsed) };
      }
      const snapshotUnknown = await this.#identity.snapshot([row.pid]);
      const unknownState = describeObservation(snapshotUnknown, row.pid, row.processCreatedAt);
      if (!unknownState.exitedProof) {
        return { runKeyId: keyId, state: 'unknown', proof: 'supervision_lost', exitCode: null, signal: null, exitEvent: false, osObservation: unknownState.detail, version: this.#versionOf(parsed) };
      }
      this.#killChild(live);
      const reconciled = this.#appendFact(parsed, 'stopped', 'reconciled_dead', `reconciled-exit:${unknownState.detail}`);
      this.#live.delete(keyId);
      return { runKeyId: keyId, state: 'stopped', proof: 'exit_observed', exitCode: null, signal: null, exitEvent: false, osObservation: unknownState.detail, version: reconciled };
    }
    if (before === 'ready') this.#appendFact(parsed, 'stopping', 'stop_requested', `stop-request:${parsed.runId}`);
    if (row.pid === null || row.processCreatedAt === null) {
      const version = this.#appendFact(parsed, 'unknown', 'supervision_lost', 'no-stop-proof:no-process-identity');
      return { runKeyId: keyId, state: 'unknown', proof: 'supervision_lost', exitCode: null, signal: null, exitEvent: false, osObservation: 'no-pid', version };
    }
    this.#notify(live, { type: 'STOP', runKey: { runNamespace: parsed.runNamespace, runId: parsed.runId } });
    // 2. Only an observed OS exit plus a fresh OS observation may prove the stop.
    const exitTimeoutMs = options.exitTimeoutMs ?? this.#timeouts.stopExitMs;
    const exit = live ? await this.#waitForExit(live, exitTimeoutMs) : { exited: false, code: null, signal: null };
    const snapshot = await this.#identity.snapshot([row.pid]);
    const osState = describeObservation(snapshot, row.pid, row.processCreatedAt);
    if (exit.exited && osState.exitedProof) {
      this.#killChild(live);
      const version = this.#appendFact(parsed, 'stopped', 'exit_observed', `os-exit:${osState.detail}`);
      this.#live.delete(keyId);
      return { runKeyId: keyId, state: 'stopped', proof: 'exit_observed', exitCode: exit.code, signal: exit.signal, exitEvent: true, osObservation: osState.detail, version };
    }
    // 3. Timeout / dropped IPC / kill / self-reported exit are not enough on their own.
    const version = this.#appendFact(parsed, 'unknown', 'supervision_lost',
      `no-stop-proof:exitEvent=${exit.exited}:os=${osState.detail}`);
    if (live) this.#killChild(live);
    return { runKeyId: keyId, state: 'unknown', proof: 'supervision_lost', exitCode: exit.code, signal: exit.signal, exitEvent: exit.exited, osObservation: osState.detail, version };
  }

  /* -------------------------------------------------------------- takeover ---- */

  /**
   * D2 recovery proof for a previous writer this host does not supervise (restart or a foreign
   * host): the durable run identity plus one fresh OS observation decide whether the recorded
   * process is gone. This host's own live children always use `stop()` (exit event + OS proof).
   *
   * - no recorded pid/creation identity -> UNKNOWN (a registered-but-unstarted row cannot be
   *   distinguished from a crash before spawn, so it must never be taken over);
   * - alive with the recorded creation identity -> UNKNOWN (old writer may still write);
   * - not-found, or a creation time that no longer matches (PID reuse) -> real OS exit proof, so
   *   the run is moved to `stopped` through the frozen fact vocabulary (`exit_observed`, or
   *   `reconciled_dead` when the run was already UNKNOWN).
   */
  async provePreviousWriterStopped(key: RunKey): Promise<StopResult> {
    const parsed = parseRunKey(key);
    const keyId = runKeyId(parsed);
    if (this.#live.has(keyId)) return await this.stop(parsed);
    const before = this.#stateOf(parsed);
    if (before === 'stopped') {
      return {
        runKeyId: keyId, state: 'stopped', proof: 'already_stopped', exitCode: null, signal: null,
        exitEvent: false, osObservation: 'not-observed', version: this.#versionOf(parsed),
      };
    }
    const row = parsed.runNamespace === 'core' ? this.#store.coreRun(parsed) : this.#store.serviceRun(parsed);
    if (row.pid === null || row.processCreatedAt === null) {
      if (before !== 'unknown') this.#appendFact(parsed, 'unknown', 'supervision_lost', 'no-stop-proof:no-process-identity');
      return {
        runKeyId: keyId, state: 'unknown', proof: 'supervision_lost', exitCode: null, signal: null,
        exitEvent: false, osObservation: 'no-pid', version: this.#versionOf(parsed),
      };
    }
    const snapshot = await this.#identity.snapshot([row.pid]);
    const observation = describeObservation(snapshot, row.pid, row.processCreatedAt);
    if (!observation.exitedProof) {
      if (before !== 'unknown') this.#appendFact(parsed, 'unknown', 'supervision_lost', `no-stop-proof:${observation.detail}`);
      return {
        runKeyId: keyId, state: 'unknown', proof: 'supervision_lost', exitCode: null, signal: null,
        exitEvent: false, osObservation: observation.detail, version: this.#versionOf(parsed),
      };
    }
    const evidenceKind = before === 'unknown' ? 'reconciled_dead' : 'exit_observed';
    const version = this.#appendFact(parsed, 'stopped', evidenceKind, `identity-exit:${observation.detail}`);
    return {
      runKeyId: keyId, state: 'stopped', proof: 'exit_observed', exitCode: null, signal: null,
      exitEvent: false, osObservation: observation.detail, version,
    };
  }

  /** Refused unless the previous owner is provably stopped; never bumps an epoch as a shortcut. */
  assertCanTakeOver(activityId: string, expectedEpoch: number): void {
    const row = this.#store.activity(activityId);
    if (row.ownerEpoch !== expectedEpoch) {
      throw new AppError('E_STALE_EPOCH', 'Activity owner epoch moved', { details: { activityId, expected: expectedEpoch, actual: row.ownerEpoch } });
    }
    if (row.kind === 'router_routing') {
      throw new AppError('E_STALE_EPOCH', 'router_routing activity epochs cannot be bumped; a new activity is required', { details: { activityId, kind: row.kind } });
    }
    for (const entry of this.#store.openRuns()) {
      if (entry.key.runNamespace !== 'service') continue;
      const run = this.#store.serviceRun(entry.key);
      if (run.activityId === activityId) {
        throw new AppError('E_STALE_EPOCH', 'Previous service run is not proven stopped', {
          details: { activityId, runId: run.id, state: run.state },
        });
      }
    }
  }

  /**
   * A restarted service host registers its replacement Router on the same activity. Call only after
   * `recover()`: every earlier run on the activity must already be `stopped`, and the returned
   * `ownerEpoch` is the durable epoch the new run must bind to. The caller still chooses a new run
   * id; this never reuses a run row.
   */
  prepareServiceRestart(activityId: string): ServiceRestart {
    return this.#store.prepareServiceRestart(activityId);
  }

  /* -------------------------------------------------------------- recovery ---- */

  async recover(): Promise<RecoveryReport> {
    const holdsBefore = this.#store.holdCensus();
    const open = this.#store.openRuns();
    const entries: RecoveryEntry[] = [];
    const unobservable: string[] = [];
    let killed = 0;
    for (const row of open) {
      const keyId = runKeyId(row.key);
      const runDir = join(this.#rootDir, 'runs', row.key.runNamespace, row.key.runId);
      const startAck: 'confirmed' | 'missing' | 'not-applicable' = row.state === 'ready'
        ? (existsSync(join(runDir, 'start-ack.json')) ? 'confirmed' : 'missing')
        : 'not-applicable';
      const base = { runKeyId: keyId, table: row.table, before: row.state } as const;
      if (row.pid === null) {
        if (row.state !== 'unknown') this.#appendFact(row.key, 'unknown', 'supervision_lost', `recover:no-process-identity:${row.state}`);
        entries.push({ ...base, after: 'unknown', action: 'started-without-identity -> unknown (no spawn, no kill)', pidMatched: null, bootMatched: null, startAck: 'not-applicable', spawned: false, killed: false });
        continue;
      }
      const snapshot = await this.#identity.snapshot([row.pid]);
      const observation = snapshot.processes.find(item => item.pid === row.pid);
      const bootMatched = sameBootId(row.bootId, snapshot.bootApproxMs);
      if (!snapshot.ok || observation === undefined || observation.alive === null) {
        unobservable.push(keyId);
        entries.push({
          ...base, after: row.state,
          action: 'identity-unobservable (no fact, no spawn, no kill)' + (observation?.error ? `:${observation.error}` : ''),
          pidMatched: null, bootMatched, startAck, spawned: false, killed: false,
        });
        continue;
      }
      const pidMatched = observation.alive && observation.creationTime !== null && observation.creationTime === row.processCreatedAt;
      if (observation.alive) {
        if (!pidMatched) {
          // The recorded PID now belongs to another process: the original child is gone.
          if (row.state !== 'unknown') this.#appendFact(row.key, 'unknown', 'supervision_lost', `recover:pid-reused:pid=${row.pid}`);
          this.#appendFact(row.key, 'stopped', 'reconciled_dead', `recover:reconciled-dead:pid-reused:${row.pid}`);
          entries.push({ ...base, after: 'stopped', action: 'pid reused by another process -> unknown then reconciled_dead (never killed)', pidMatched: false, bootMatched, startAck, spawned: false, killed: false });
          continue;
        }
        // Alive with the recorded creation identity. The boot approximation is diagnostic only.
        if (row.state === 'unknown') {
          this.#appendFact(row.key, 'ready', 'reconciled_alive', `recover:alive:pid=${row.pid}:created=${observation.creationTime}`);
          entries.push({ ...base, after: 'ready', action: 'unknown -> ready (reconciled_alive, no duplicate spawn)', pidMatched: true, bootMatched, startAck, spawned: false, killed: false });
        } else {
          entries.push({
            ...base, after: row.state,
            action: `alive with matching creation identity (kept, no duplicate spawn${bootMatched ? '' : '; boot approximation differs: diagnostic only'}${startAck === 'missing' ? '; ready was committed but START was never confirmed, so no sending right is re-issued' : ''})`,
            pidMatched: true, bootMatched, startAck, spawned: false, killed: false,
          });
        }
        continue;
      }
      // Explicit not-found: the supervised process is gone.
      if (row.state !== 'unknown') {
        this.#appendFact(row.key, 'unknown', 'supervision_lost', `recover:not-alive:pid=${row.pid}`);
      }
      this.#appendFact(row.key, 'stopped', 'reconciled_dead', `recover:reconciled-dead:pid=${row.pid}`);
      entries.push({ ...base, after: 'stopped', action: 'process gone (explicit not-found) -> unknown then reconciled_dead', pidMatched: false, bootMatched, startAck, spawned: false, killed: false });
    }
    const holdsAfter = this.#store.holdCensus();
    // D4: re-check every Space that has run facts. Recovery reconciles run life-cycle facts above;
    // the slot census is derived afterwards, so a reconciled stop is the only way a slot frees up.
    const spaces = (this.#db.prepare(
      `SELECT DISTINCT space_id FROM w2f_run
        UNION SELECT DISTINCT a.space_id FROM service_run_current r JOIN service_activity a ON a.id=r.activity_id
        ORDER BY 1`,
    ).all() as Array<{ space_id: string }>).map(row => String(row.space_id));
    const slots = spaces.map(spaceId => this.#store.slots.recover(spaceId));
    return { scanned: open.length, entries, spawnAttempts: 0, killed, holdsBefore, holdsAfter, unobservable, slots };
  }

  /* ----------------------------------------------------------------- probe ---- */

  /** Local authorization probe: an unactivated capability must refuse without reaching upstream. */
  async probeModelSend(key: RunKey, path = '/chat/completions'): Promise<{ status: number; code: string | null; stats: CapabilityStats }> {
    const keyId = runKeyId(parseRunKey(key));
    const capability = this.#capabilities.get(keyId);
    if (!capability) throw new AppError('E_NOT_FOUND', 'Run has no capability', { details: { runKeyId: keyId } });
    const response = await fetch(`${capability.baseUrl}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'unspecified', messages: [] }),
    });
    const body = await response.json() as { error?: { code?: string } };
    return { status: response.status, code: body.error?.code ?? null, stats: capability.stats() };
  }

  capabilityBaseUrl(key: RunKey): string {
    const capability = this.#capabilities.get(runKeyId(parseRunKey(key)));
    if (!capability) throw new AppError('E_NOT_FOUND', 'Run has no capability');
    return capability.baseUrl;
  }

  capabilityStats(key: RunKey): CapabilityStats {
    const capability = this.#capabilities.get(runKeyId(parseRunKey(key)));
    if (!capability) throw new AppError('E_NOT_FOUND', 'Run has no capability');
    return capability.stats();
  }

  /** Every capability this host created, for evidence accounting. */
  capabilityKeys(): RunKey[] {
    return [...this.#capabilities.keys()].map(keyId => {
      const index = keyId.indexOf(':');
      return { runNamespace: keyId.slice(0, index) as 'core' | 'service', runId: keyId.slice(index + 1) };
    });
  }

  livePid(key: RunKey): number | null {
    return this.#live.get(runKeyId(parseRunKey(key)))?.pid ?? null;
  }

  notices(key: RunKey): readonly string[] {
    return this.#live.get(runKeyId(parseRunKey(key)))?.notices ?? [];
  }

  /**
   * Exercises the bound IPC tool proxy from inside the child: the request is built by the child's
   * proxy and executed by the host handler with the connection's identity, never the params.
   */
  async requestToolProbe(key: RunKey, name: string, params: unknown, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const live = this.#live.get(runKeyId(parseRunKey(key)));
    if (!live?.connection || live.connection.closed) throw new AppError('E_IO_TRANSIENT', 'Run has no live IPC connection', { details: { runKey: runKeyId(parseRunKey(key)) } });
    const requestId = randomBytes(8).toString('hex');
    const reply = new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#probes.delete(requestId);
        reject(new AppError('E_IO_TRANSIENT', 'Tool proxy probe timed out', { details: { requestId } }));
      }, timeoutMs);
      this.#probes.set(requestId, frame => { clearTimeout(timer); resolve(frame); });
    });
    live.connection.send({ type: 'PROBE_TOOL_CALL', requestId, name, params });
    return await reply as unknown as Record<string, unknown>;
  }

  /**
   * Waits until this run's own STARTED frame has been accepted and confirmed. A timeout is a
   * refusal of the sending right, never a hint to prompt anyway.
   */
  async awaitStarted(key: RunKey, timeoutMs = 30_000): Promise<{ runKeyId: string; pid: number; startedAt: string }> {
    const parsed = parseRunKey(key);
    const keyId = runKeyId(parsed);
    const live = this.#live.get(keyId);
    if (!live) throw new AppError('E_NOT_FOUND', 'Run is not live', { details: { runKeyId: keyId } });
    if (live.startedAt !== null) return { runKeyId: keyId, pid: live.pid, startedAt: live.startedAt };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = (this.#startedWaiters.get(keyId) ?? []).filter(item => item.resolve !== wrapped.resolve);
        this.#startedWaiters.set(keyId, current);
        reject(new AppError('E_IO_TRANSIENT', 'STARTED was not confirmed before the deadline', { details: { runKeyId: keyId, timeoutMs } }));
      }, timeoutMs);
      const wrapped = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (error: unknown) => { clearTimeout(timer); reject(error); },
      };
      const list = this.#startedWaiters.get(keyId) ?? [];
      list.push(wrapped);
      this.#startedWaiters.set(keyId, list);
    });
    if (live.startedAt === null) throw new AppError('E_CAPABILITY_UNAVAILABLE', 'START was not confirmed for this run', { details: { runKeyId: keyId } });
    return { runKeyId: keyId, pid: live.pid, startedAt: live.startedAt };
  }

  /**
   * The only way a model turn may be started from outside the child: one bounded prompt, only
   * after STARTED was confirmed, only on the bound connection, only while the run is ready.
   * The text is a plain instruction; it cannot carry a run key, account, actor or tool manifest.
   */
  async promptRun(key: RunKey, text: string, timeoutMs = 120_000): Promise<{ promptId: string; at: string }> {
    const parsed = parseRunKey(key);
    const keyId = runKeyId(parsed);
    if (typeof text !== 'string' || text.length === 0 || text.length > MAX_PROMPT_CHARS || text.includes('\u0000')) {
      throw new AppError('E_VALIDATION', 'Prompt must be a bounded non-empty string', {
        details: { reason: 'prompt-bounds', maxChars: MAX_PROMPT_CHARS },
      });
    }
    const live = this.#live.get(keyId);
    if (!live) throw new AppError('E_NOT_FOUND', 'Run is not live', { details: { runKeyId: keyId } });
    if (live.startedAt === null) {
      throw new AppError('E_CAPABILITY_UNAVAILABLE', 'START was not confirmed for this run; no prompt is permitted', {
        details: { runKeyId: keyId, started: false },
      });
    }
    if (!live.connection || live.connection.closed) throw new AppError('E_IO_TRANSIENT', 'Run has no live IPC connection', { details: { runKeyId: keyId } });
    const state = this.#stateOf(parsed);
    if (state !== 'ready') {
      throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Run is not ready; prompting is withdrawn', { details: { runKeyId: keyId, state } });
    }
    const promptId = randomBytes(8).toString('hex');
    const frame = await new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#probes.delete(promptId);
        reject(new AppError('E_IO_TRANSIENT', 'Prompt did not return before the deadline', { details: { keyId, promptId, timeoutMs } }));
      }, timeoutMs);
      this.#probes.set(promptId, reply => { clearTimeout(timer); resolve(reply); });
      try {
        live.connection!.send({ type: 'PROMPT', promptId, text });
      } catch (error) {
        clearTimeout(timer);
        this.#probes.delete(promptId);
        reject(error);
      }
    });
    if (frame.ok !== true) {
      throw new AppError('E_IO_TRANSIENT', 'Child refused or failed the prompt', {
        details: { runKeyId: keyId, promptId, error: frame.error ?? null, reason: frame.reason ?? null },
      });
    }
    return { promptId, at: this.#now() };
  }

  /**
   * Send one host-built delivery envelope to a STARTED run. The call only writes the frame; a
   * `queued` state still requires the child's persisted inbox record and is never inferred here.
   */
  deliver(key: RunKey, input: {
    readonly deliveryId: string; readonly envelope: unknown; readonly envelopeDigest: string;
    readonly text: string; readonly mode: 'append' | 'steer' | 'next_turn';
  }): { readonly sent: boolean; readonly state: string } {
    const parsed = parseRunKey(key);
    const keyId = runKeyId(parsed);
    if (typeof input.deliveryId !== 'string' || input.deliveryId.length === 0 || input.deliveryId.length > 200) {
      throw new AppError('E_VALIDATION', 'Delivery id is invalid', { details: { reason: 'delivery-id' } });
    }
    if (typeof input.envelopeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.envelopeDigest)) {
      throw new AppError('E_VALIDATION', 'Delivery envelope digest is invalid', { details: { reason: 'envelope-digest' } });
    }
    if (typeof input.text !== 'string' || input.text.length === 0 || input.text.length > MAX_PROMPT_CHARS || input.text.includes('\u0000')) {
      throw new AppError('E_VALIDATION', 'Delivery text must be a bounded non-empty string', { details: { reason: 'delivery-text', maxChars: MAX_PROMPT_CHARS } });
    }
    const live = this.#live.get(keyId);
    if (!live) throw new AppError('E_NOT_FOUND', 'Run is not live', { details: { runKeyId: keyId } });
    if (live.startedAt === null) {
      throw new AppError('E_CAPABILITY_UNAVAILABLE', 'START was not confirmed for this run; no delivery is permitted', {
        details: { runKeyId: keyId, started: false },
      });
    }
    if (!live.connection || live.connection.closed) throw new AppError('E_IO_TRANSIENT', 'Run has no live IPC connection', { details: { runKeyId: keyId } });
    const state = this.#stateOf(parsed);
    if (state !== 'ready') {
      throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Run is not ready; delivery is withdrawn', { details: { runKeyId: keyId, state } });
    }
    live.connection.send({
      type: 'DELIVER', deliveryId: input.deliveryId, envelope: input.envelope,
      envelopeDigest: input.envelopeDigest, text: input.text, mode: input.mode,
    });
    return { sent: true, state: 'dispatching' };
  }

  /** The child's own session directory for this run; evidence readers stay inside it. */
  sessionDirectory(key: RunKey): string {
    const parsed = parseRunKey(key);
    return join(this.#rootDir, 'runs', parsed.runNamespace, parsed.runId, 'session');
  }

  evidenceDirectory(key: RunKey): string {
    const parsed = parseRunKey(key);
    return join(this.#rootDir, 'runs', parsed.runNamespace, parsed.runId, 'evidence');
  }

  /* --------------------------------------------------------------- cleanup ---- */

  /** Test teardown: kill and verify, but never write facts. */
  async cleanup(): Promise<{ killed: number; verified: number; runs: readonly CleanupRunObservation[] }> {
    let killed = 0;
    let verified = 0;
    const runs:CleanupRunObservation[]=[];
    this.#cleanupReport={killed,verified,runs};
    for (const live of [...this.#live.values()]) {
      const requestedAt=new Date().toISOString();
      let killAttempted=false,observed=false,exitEvent=false,exitCode:number|null=null,signal:string|null=null;
      let osObservation='not-observed',error:string|null=null;
      try { live.connection?.close(); } catch { /* already closed */ }
      try { live.capability.revoke(); } catch { /* already revoked */ }
      // Preserve the legacy count of owned cleanup candidates. `killAttempted` records the actual
      // signal separately; a missing identity never licenses signalling a possibly reused PID.
      killed += 1;
      try {
        const before=await this.#identity.snapshot([live.pid]);
        const identity=before.processes.find(p=>p.pid===live.pid);
        const beforeState=describeObservation(before,live.pid,live.creationTime);
        const matches=before.ok&&identity?.alive===true&&identity.creationTime===live.creationTime;
        if(matches&&live.exit===null){killAttempted=true;this.#killChild(live);}
        if(matches||live.exit!==null){const exit=await this.#waitForExit(live,5000);exitEvent=exit.exited;exitCode=exit.code;signal=exit.signal;}
        const after=await this.#identity.snapshot([live.pid]);
        const afterState=describeObservation(after,live.pid,live.creationTime);
        osObservation=afterState.detail;
        observed=afterState.exitedProof&&(exitEvent||beforeState.exitedProof);
        if(observed)verified+=1;
      }catch(cause){error=String(cause);osObservation='unobservable:'+error;}
      runs.push({runKey:live.key,runKeyId:live.keyId,pid:live.pid,creationTime:live.creationTime,nonce:live.nonce,bootId:live.bootId,binding:live.expected.binding,
        requestedAt,finishedAt:new Date().toISOString(),killAttempted,exitEvent,exitCode,signal,osObservation,observability:observed?'verified-exited':'UNKNOWN',killed:1,verified:observed?1:0,error});
      this.#cleanupReport={killed,verified,runs};
      if(observed)this.#live.delete(live.keyId);
      try { await live.capability.close(); } catch { /* already closed */ }
    }
    // Retain unverified ownership for a later cleanup/reconciliation. A repeated call cannot
    // turn a previously unknown child into a zero-candidate success by forgetting its identity.
    for (const capability of this.#capabilities.values()) {
      try { await capability.close(); } catch { /* already closed */ }
    }
    // Capability counters stay readable after teardown so the run can summarise them.
    await this.#ipc.close();
    return { killed, verified, runs };
  }

  /* --------------------------------------------------------------- private ---- */

  #verifyPolicy(start: Extract<RunnerStart, { runNamespace: 'service' }>): ServicePolicySnapshot {
    const activity = this.#store.activity(start.binding.activityId);
    if (activity.spaceId !== start.spaceId) {
      throw new AppError('E_FORBIDDEN', 'Activity belongs to another Space', { details: { activityId: activity.id, spaceId: start.spaceId, sdkStarted: false } });
    }
    if (activity.ownerEpoch !== start.binding.ownerEpoch) {
      throw new AppError('E_STALE_EPOCH', 'Activity owner epoch moved', { details: { activityId: activity.id, expected: start.binding.ownerEpoch, actual: activity.ownerEpoch, sdkStarted: false } });
    }
    if (activity.kind !== start.binding.activityKind) {
      throw new AppError('E_VALIDATION', 'Activity kind does not match the binding', { details: { activityId: activity.id, expected: start.binding.activityKind, actual: activity.kind } });
    }
    return verifyServicePolicy(this.#db, {
      spaceId: start.spaceId, activityId: activity.id, activityKind: start.binding.activityKind,
      policyVersion: activity.policyVersion, modelProfileId: start.modelProfileId,
      modelProfileVersion: start.modelProfileVersion, schemaPath: this.#policySchemaPath,
    }, this.#clock);
  }

  #hashChildEntry(phase: string): string {
    let actual: string;
    try {
      actual = createHash('sha256').update(readFileSync(this.#childEntryPath)).digest('hex');
    } catch (error) {
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Child entry cannot be read at ' + phase, {
        details: { childEntryPath: this.#childEntryPath, phase, sdkStarted: false, cause: String((error as Error)?.message ?? error) },
      });
    }
    if (actual !== this.#childEntrySha256) {
      throw new AppError('E_PROFILE_UNAVAILABLE', 'Child entry changed after it was bound to this host', {
        details: { childEntryPath: this.#childEntryPath, phase, expected: this.#childEntrySha256, actual, sdkStarted: false },
      });
    }
    return actual;
  }

  #writeStartAck(live: LiveRun): void {
    try {
      writeFileSync(join(live.runDir, 'start-ack.json'), JSON.stringify({
        runKeyId: live.keyId, childPid: live.pid, nonce: live.nonce, acknowledgedAt: this.#now(),
      }, null, 2) + '\n', 'utf8');
    } catch { /* the ack is advisory; a write failure must not kill a live run */ }
  }

  #prepareRunDir(key: RunKey): string {
    const parsed = parseRunKey(key);
    const dir = join(this.#rootDir, 'runs', parsed.runNamespace, parsed.runId);
    for (const sub of ['work', 'agent', 'session', 'logs', 'evidence']) mkdirSync(join(dir, sub), { recursive: true });
    return dir;
  }

  async #observeIdentity(pid: number, phase: string, spawnRequestedAt: number): Promise<{ pid: number; creationTime: string; bootId: string; snapshot: IdentitySnapshot }> {
    const snapshot = await this.#identity.snapshot([pid]);
    if (!snapshot.ok) {
      throw new AppError('E_EVIDENCE_INVALID', 'OS process identity could not be observed', { details: { pid, phase, failures: snapshot.failures } });
    }
    const observation = observationFor(snapshot, pid);
    if (observation.alive !== true || observation.creationTime === null) {
      throw new AppError('E_EVIDENCE_INVALID', 'Spawned child is not observable as a live OS process', { details: { pid, phase, observation } });
    }
    // The OS creation time must belong to the process this start created. A PID that predates the
    // spawn belongs to another process (PID reuse / impostor), so it may never become a ready run.
    // The host's own identity is checked first so a host-PID substitution is reported as FORBIDDEN.
    if (pid === process.pid) {
      throw new AppError('E_FORBIDDEN', 'Host PID cannot stand in for a child process', { details: { pid, phase, sdkStarted: false } });
    }
    if (this.#hostCreation !== null && observation.creationTime === this.#hostCreation) {
      throw new AppError('E_FORBIDDEN', 'Observed process identity is the host itself, not a child', {
        details: { pid, phase, creationTime: observation.creationTime, sdkStarted: false },
      });
    }
    const createdMillis = Date.parse(observation.creationTime);
    if (!Number.isFinite(createdMillis)) {
      throw new AppError('E_EVIDENCE_INVALID', 'Observed creation time is not a parseable timestamp', {
        details: { pid, phase, creationTime: observation.creationTime, sdkStarted: false },
      });
    }
    if (createdMillis < spawnRequestedAt - 5_000) {
      throw new AppError('E_EVIDENCE_INVALID', 'Observed process predates this start; the PID belongs to another process', {
        details: { pid, phase, creationTime: observation.creationTime, spawnRequestedAt: new Date(spawnRequestedAt).toISOString(), sdkStarted: false },
      });
    }
    if (createdMillis > Date.now() + 60_000) {
      throw new AppError('E_EVIDENCE_INVALID', 'Observed creation time is in the future', { details: { pid, phase, creationTime: observation.creationTime } });
    }
    return { pid, creationTime: observation.creationTime, bootId: bootIdString(snapshot.bootApproxMs), snapshot };
  }

  #registerPending(nonce: string, keyId: string, expected: RunnerStart): Promise<HandshakeReport> {
    return new Promise<HandshakeReport>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(nonce);
        reject(new AppError('E_IO_TRANSIENT', 'SDK_READY was not received before the deadline', { details: { runKeyId: keyId, sdkReadyMs: this.#timeouts.sdkReadyMs } }));
      }, this.#timeouts.sdkReadyMs);
      this.#pending.set(nonce, { nonce, keyId, expected, pid: null, lastHelloProblem: null, connection: null, resolve, reject, timer });
    });
  }

  #cancelPending(nonce: string): void {
    const pending = this.#pending.get(nonce);
    if (!pending) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    this.#pending.delete(nonce);
  }

  #acceptConnection(connection: HostConnection): void {
    let helloSeen = false;
    connection.onFailure(reason => {
      this.ipcRejects.push({ at: this.#now(), reason: 'frame-' + reason, nonce: null, remote: connection.remote });
      const pending = [...this.#pending.values()].find(item => item.connection === connection);
      if (pending) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        this.#pending.delete(pending.nonce);
        pending.reject(new AppError('E_EVIDENCE_INVALID', 'IPC frame was rejected', {
          details: { runKeyId: pending.keyId, reason, sdkStarted: false },
        }));
      }
    });
    connection.onFrame(frame => {
      if (!helloSeen) {
        if (frame.type !== 'HELLO') {
          this.ipcRejects.push({ at: this.#now(), reason: 'expected-hello', nonce: null, remote: connection.remote });
          connection.close();
          return;
        }
        helloSeen = true;
        const nonce = typeof frame.nonce === 'string' ? frame.nonce : '';
        const pending = this.#pending.get(nonce);
        if (!pending || pending.connection !== null) {
          this.ipcRejects.push({ at: this.#now(), reason: pending ? 'duplicate-connection' : 'nonce', nonce, remote: connection.remote });
          connection.send({ type: 'REJECT', code: 'E_FORBIDDEN', reason: 'nonce' });
          connection.close();
          return;
        }
        // HELLO must already match the pending start; the nonce alone is not a binding.
        const problem = helloProblem(pending, frame);
        if (problem !== null) {
          this.ipcRejects.push({ at: this.#now(), reason: 'hello-' + problem, nonce, remote: connection.remote });
          pending.lastHelloProblem = problem;
          connection.send({ type: 'REJECT', code: 'E_FORBIDDEN', reason: problem });
          connection.close();
          // The claim is refused, but the pending start is untouched: the real child must still
          // be able to connect, so an impostor cannot deny the run start.
          return;
        }
        pending.connection = connection;
        this.#connectionRun.set(connection, pending.keyId);
        connection.send({ type: 'HELLO_ACK' });
        return;
      }
      const keyId = this.#connectionRun.get(connection);
      if (keyId === undefined) { connection.close(); return; }
      if (frame.type === 'SDK_READY') {
        const pending = [...this.#pending.values()].find(item => item.connection === connection);
        if (!pending) { connection.close(); return; }
        const live = this.#live.get(pending.keyId);
        if (live) live.connection = connection;
        if (pending.timer !== null) clearTimeout(pending.timer);
        this.#pending.delete(pending.nonce);
        pending.resolve(frame as unknown as HandshakeReport);
        return;
      }
      if (frame.type === 'TOOL_CALL') {
        void this.#handleToolCall(keyId, connection, frame);
        return;
      }
      if (frame.type === 'PROBE_TOOL_RESULT' || frame.type === 'PROBE_MODEL_RESULT') {
        const waiter = this.#probes.get(String(frame.requestId ?? ''));
        if (waiter) { this.#probes.delete(String(frame.requestId)); waiter(frame); }
        return;
      }
      if (frame.type === 'STARTED') {
        void this.#acceptStarted(keyId, connection, frame);
        return;
      }
      if (frame.type === 'DELIVERY_ACK' || frame.type === 'DELIVERY_OBSERVED' || frame.type === 'DELIVERY_FAILED' || frame.type === 'DELIVERY_RESULT') {
        const live = this.#live.get(keyId);
        if (!live || live.connection !== connection || live.startedAt === null) {
          this.ipcRejects.push({ at: this.#now(), reason: 'delivery-unbound:' + frame.type, nonce: null, remote: connection.remote });
          return;
        }
        if (this.#onDeliveryEvent) {
          try {
            const pending = this.#onDeliveryEvent({ runKey: live.key, runKeyId: keyId, type: frame.type, frame });
            if (pending && typeof (pending as Promise<void>).then === 'function') {
              void (pending as Promise<void>).catch(error => {
                this.deliveryErrors.push({ at: this.#now(), runKeyId: keyId, type: frame.type, error: String((error as Error)?.message ?? error) });
              });
            }
          } catch (error) {
            this.deliveryErrors.push({ at: this.#now(), runKeyId: keyId, type: frame.type, error: String((error as Error)?.message ?? error) });
          }
        }
        return;
      }
      if (frame.type === 'PROMPT_RESULT') {
        const waiter = this.#probes.get(String(frame.promptId ?? ''));
        if (waiter) { this.#probes.delete(String(frame.promptId)); waiter(frame); }
        return;
      }
      if (frame.type === 'EXITING' || frame.type === 'STOPPED' || frame.type === 'NOTICE') {
        const live = this.#live.get(keyId);
        if (live) live.notices.push(`${frame.type}:${this.#now()}`);
        return;
      }
      this.ipcRejects.push({ at: this.#now(), reason: 'unexpected-frame:' + frame.type, nonce: null, remote: connection.remote });
    });
    connection.onClose(() => {
      this.#connectionRun.delete(connection);
      // A dropped connection must not keep the pending slot claimed: the real child may reconnect.
      for (const pending of this.#pending.values()) {
        if (pending.connection === connection) pending.connection = null;
      }
    });
  }

  /**
   * STARTED is the only fact that may create a sending right. It must arrive on the connection
   * bound to this run, from the pid this host spawned, while the run is still ready, and the
   * trusted persistence hook must accept it. Any failure leaves the run unarmed and rejects the
   * waiters: a host that cannot prove the acknowledgement must not prompt.
   */
  async #acceptStarted(keyId: string, connection: HostConnection, frame: Frame): Promise<void> {
    const live = this.#live.get(keyId);
    const refuse = (reason: string, error?: unknown): void => {
      this.ipcRejects.push({ at: this.#now(), reason: 'started-' + reason, nonce: live?.nonce ?? null, remote: connection.remote });
      this.#failStarted(keyId, error ?? new AppError('E_EVIDENCE_INVALID', 'STARTED was refused', {
        details: { reason, runKeyId: keyId, started: false },
      }));
    };
    if (!live || live.connection !== connection) { refuse('unbound-connection'); return; }
    const problem = startedFrameProblem(frame, {
      pid: live.pid, instanceNonce: live.nonce, startSent: live.startSentAt !== null, requireNonce: this.#requireStartedNonce,
    });
    if (problem !== null) { refuse(problem); return; }
    let state: string;
    try { state = this.#stateOf(live.key); } catch (error) { refuse('state-unreadable', error); return; }
    if (state !== 'ready') { refuse(`state:${state}`); return; }
    const startedAt = this.#now();
    if (this.#onStartConfirmed) {
      try {
        await this.#onStartConfirmed({
          runKey: live.key, runKeyId: keyId, pid: live.pid, nonce: live.nonce,
          sessionId: String(this.#sessionIdOf(live.key) ?? ''), startedAt,
        });
      } catch (error) {
        refuse('confirmation-failed', error instanceof AppError ? error : new AppError('E_EVIDENCE_INVALID', 'STARTED confirmation could not be persisted', {
          details: { runKeyId: keyId, started: false },
        }));
        return;
      }
    }
    live.startedAt = startedAt;
    live.notices.push(`STARTED:${startedAt}`);
    this.#writeStartAck(live);
    const waiters = this.#startedWaiters.get(keyId) ?? [];
    this.#startedWaiters.delete(keyId);
    for (const waiter of waiters) waiter.resolve();
  }

  #failStarted(keyId: string, error: unknown): void {
    const waiters = this.#startedWaiters.get(keyId) ?? [];
    this.#startedWaiters.delete(keyId);
    for (const waiter of waiters) waiter.reject(error);
  }

  #sessionIdOf(key: RunKey): string | null {
    return key.runNamespace === 'core'
      ? this.#store.coreRun(key).sessionId
      : this.#store.serviceRun(key).sessionId;
  }

  async #handleToolCall(keyId: string, connection: HostConnection, frame: Frame): Promise<void> {
    const live = this.#live.get(keyId);
    const toolCallId = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    const name = typeof frame.name === 'string' ? frame.name : '';
    const reply = (body: Record<string, unknown>): void => {
      try { connection.send({ type: 'TOOL_RESULT', toolCallId, ...body }); } catch { /* connection gone */ }
    };
    // Every terminal path below reports exactly one trusted outcome for this tool call. A tool that
    // never ran — refused, out of manifest, no handler, or thrown by the handler — is `executed:
    // false`; only a completed handler is `true`. Without this the caller's pending tool cost could
    // never be resolved and a thrown handler would leave the request open forever.
    let reported = false;
    const reportOutcome = (executed: boolean, code: string | null, reason: string | null): void => {
      if (reported) return;
      reported = true;
      if (!this.#onToolOutcome || !live) return;
      try {
        void this.#onToolOutcome({
          runKey: live.key, runKeyId: keyId, toolCallId, name, executed, code, reason,
        });
      } catch { /* an outcome sink failure must not change the reply */ }
    };
    if (!live || live.connection !== connection) {
      reply({ ok: false, error: 'E_FORBIDDEN', reason: 'connection is not bound to a live run' });
      reportOutcome(false, 'E_FORBIDDEN', 'connection is not bound to a live run');
      return;
    }
    const state = this.#stateOf(live.key);
    if (state !== 'ready') {
      reply({ ok: false, error: 'E_CAPABILITY_UNAVAILABLE', reason: `run is ${state}, tool writes are withdrawn` });
      reportOutcome(false, 'E_CAPABILITY_UNAVAILABLE', `run is ${state}`);
      return;
    }
    if (!roleTools(live.expected, { jobTools: this.#enableF1cTools }).includes(name) || !live.expected.tools.includes(name)) {
      reply({ ok: false, error: 'E_TOOL_MANIFEST', reason: 'tool is outside the tools bound to this run' });
      reportOutcome(false, 'E_TOOL_MANIFEST', 'tool is outside the tools bound to this run');
      return;
    }
    if (!this.#toolHandler) {
      reply({ ok: false, error: 'E_CAPABILITY_UNAVAILABLE', reason: 'no host handler is bound for business tools' });
      reportOutcome(false, 'E_CAPABILITY_UNAVAILABLE', 'no host handler is bound for business tools');
      return;
    }
    const row = live.key.runNamespace === 'core' ? this.#store.coreRun(live.key) : this.#store.serviceRun(live.key);
    const ownerEpoch = live.key.runNamespace === 'core' ? this.#store.coreRun(live.key).ownerEpoch : this.#store.serviceRun(live.key).ownerEpoch;
    const context: ToolCallContext = {
      runKey: live.key, runKeyId: keyId, runNamespace: live.key.runNamespace, runId: live.key.runId,
      role: live.expected.role, ownerEpoch, state: row.state, toolCallId, name, params: frame.params,
    };
    if (this.#toolAuthorizer) {
      let decision: { readonly execute: boolean; readonly reason?: string };
      try { decision = this.#toolAuthorizer(context); } catch (error) {
        const code = error instanceof AppError ? error.code : 'E_INTERNAL';
        const reason = String((error as Error)?.message ?? error);
        reply({ ok: false, error: code, reason });
        reportOutcome(false, code, reason);
        return;
      }
      if (!decision.execute) {
        const reason = decision.reason ?? 'tool authorization refused';
        reply({ ok: false, error: 'E_FORBIDDEN', reason });
        reportOutcome(false, 'E_FORBIDDEN', reason);
        return;
      }
    }
    try {
      const result = await this.#toolHandler(context);
      reply({ ok: true, result });
      reportOutcome(true, null, null);
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'E_INTERNAL';
      const reason = String((error as Error)?.message ?? error);
      reply({ ok: false, error: code, reason });
      reportOutcome(false, code, reason);
    }
  }

  #verifyHandshake(live: LiveRun, frame: HandshakeReport): Record<string, unknown> {
    const expected = live.expected;
    const expectedTools = [...roleTools(expected, { jobTools: this.#enableF1cTools })].filter(name => expected.tools.includes(name)).sort();
    const reportedTools = [...(frame.toolNames ?? [])].sort();
    const active = [...(frame.activeToolNames ?? [])].sort();
    const callable = [...(frame.callableToolNames ?? [])].sort();
    const problems: string[] = [];
    if (frame.nonce !== live.nonce) problems.push('nonce');
    if (frame.protocol !== RUNNER_PROTOCOL) problems.push('protocol');
    if (frame.runNamespace !== live.key.runNamespace || frame.runId !== live.key.runId) problems.push('runKey');
    if (frame.role !== expected.role) problems.push('role');
    if (frame.modelProfileId !== expected.modelProfileId) problems.push('modelProfileId');
    if (Number(frame.modelProfileVersion) !== expected.modelProfileVersion) problems.push('modelProfileVersion');
    if (frame.catalogProfile !== this.#catalogProfile) problems.push('catalogProfile');
    if (JSON.stringify(reportedTools) !== JSON.stringify(expectedTools)) problems.push('tools');
    if (JSON.stringify(active) !== JSON.stringify(expectedTools)) problems.push('activeTools');
    if (JSON.stringify(callable) !== JSON.stringify(expectedTools)) problems.push('callableTools');
    if (frame.sdk?.initialized !== true) problems.push('sdkInitialized');
    // SDK session ids are UUIDv7; the embedded instant must fall inside this start window.
    const sessionMillis = uuidV7Millis(String(frame.sessionId ?? ''));
    if (sessionMillis === null) problems.push('sessionIdShape');
    else if (sessionMillis < live.spawnRequestedAt - 120_000 || sessionMillis > Date.now() + 120_000) problems.push('sessionIdWindow');
    const header = frame.sessionHeader ?? {};
    if (header.type !== 'session') problems.push('sessionHeader.type');
    if (header.id !== frame.sessionId) problems.push('sessionHeader.id');
    if (typeof header.timestamp !== 'string' || Number.isNaN(Date.parse(header.timestamp))) problems.push('sessionHeader.timestamp');
    if (header.parentSession !== undefined && header.parentSession !== null) problems.push('sessionHeader.parent');
    if (typeof header.cwd !== 'string' || header.cwd.length === 0) problems.push('sessionHeader.cwd');
    // A fresh unprompted SDK session is only materialised once a message exists; the host still
    // binds the reported path to this run's session directory and verifies the header when present.
    let sessionFileState = 'absent';
    let sessionFileHeaderId: string | null = null;
    if (frame.sessionFile !== null && frame.sessionFile !== undefined) {
      const file = resolve(frame.sessionFile);
      const root = resolve(live.sessionDir);
      if (file !== root && !file.startsWith(root + sep)) {
        problems.push('sessionFileOutsideRun');
      } else if (existsSync(file)) {
        try {
          const first = readFileSync(file, 'utf8').split('\n')[0] ?? '';
          const parsed = JSON.parse(first) as { type?: string; id?: string };
          sessionFileHeaderId = typeof parsed.id === 'string' ? parsed.id : null;
          if (parsed.type !== 'session' || parsed.id !== frame.sessionId) problems.push('sessionFileHeader');
          else sessionFileState = 'header-verified';
        } catch {
          problems.push('sessionFileUnreadable');
        }
      } else {
        sessionFileState = 'pending-first-message';
      }
    }
    if (frame.childPid !== null && frame.childPid !== undefined && frame.childPid !== live.pid) problems.push('childPid');
    if ((frame.servedModelRequests ?? 0) !== 0) problems.push('servedModelRequests');
    if (problems.length > 0) {
      const code = problems.includes('nonce') || problems.includes('runKey') || problems.includes('childPid') ? 'E_FORBIDDEN'
        : problems.includes('protocol') ? 'E_PROTOCOL_UNSUPPORTED'
          : problems.some(p => p.startsWith('session') || p === 'sdkInitialized') ? 'E_EVIDENCE_INVALID'
            : problems.some(p => p === 'tools' || p.endsWith('Tools')) ? 'E_TOOL_MANIFEST'
              : problems.some(p => p.startsWith('modelProfile') || p === 'catalogProfile' || p === 'role') ? 'E_PROFILE_UNAVAILABLE'
                : 'E_EVIDENCE_INVALID';
      throw new AppError(code as never, 'IPC handshake failed verification', { details: { runKeyId: live.keyId, problems } });
    }
    return {
      nonce: frame.nonce, protocol: frame.protocol, runKey: { runNamespace: frame.runNamespace, runId: frame.runId },
      role: frame.role, modelProfileId: frame.modelProfileId, modelProfileVersion: frame.modelProfileVersion,
      catalogProfile: frame.catalogProfile, tools: reportedTools, sessionId: frame.sessionId,
      sessionHeaderId: header.id, sessionFile: frame.sessionFile ?? null, sessionFileState, sessionFileHeaderId,
      sdkVersion: frame.sdkVersion ?? null, sdk: frame.sdk ?? null,
      servedModelRequests: frame.servedModelRequests,
      checks: ['nonce', 'protocol', 'runKey', 'role', 'profile', 'catalogProfile', 'tools', 'activeTools', 'callableTools', 'sdkInitialized', 'sessionId', 'sessionHeader', 'sessionFileBinding', 'servedModelRequests'],
    };
  }

  #failClosed(start: RunnerStart, code: string, message: string): void {
    const key = startRunKey(start);
    try {
      const state = this.#stateOf(key);
      if (state !== 'unknown' && state !== 'stopped') {
        this.#appendFact(key, 'unknown', 'supervision_lost', `handshake-failed:${code}:${sha256Hex(message).slice(0, 16)}`);
      }
    } catch {
      // A run that never got registered needs no fact.
    }
  }

  #notify(live: LiveRun | null, frame: Frame): boolean {
    if (!live || !live.connection || live.connection.closed) return false;
    try { live.connection.send(frame); return true; } catch { return false; }
  }

  #send(live: LiveRun, frame: Frame): void {
    if (!live.connection) throw new AppError('E_IO_TRANSIENT', 'IPC connection is not established');
    live.connection.send(frame);
  }

  #killChild(live: LiveRun | null): void {
    if (!live) return;
    try { live.child.kill(); } catch { /* already gone */ }
    try { live.connection?.close(); } catch { /* already closed */ }
  }

  async #waitForExit(live: LiveRun, timeoutMs: number): Promise<{ exited: boolean; code: number | null; signal: string | null }> {
    if (live.exit !== null) return { exited: true, code: live.exit.code, signal: live.exit.signal };
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ exited: false, code: null, signal: null }), timeoutMs);
      live.child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ exited: true, code, signal: signal ?? null });
      });
    });
  }

  #stateOf(key: RunKey): string {
    return key.runNamespace === 'core' ? this.#store.coreRun(key).state : this.#store.serviceRun(key).state;
  }

  #versionOf(key: RunKey): number {
    return key.runNamespace === 'core' ? this.#store.coreRun(key).stateVersion : this.#store.serviceRun(key).version;
  }

  #appendFact(key: RunKey, toState: 'ready' | 'stopping' | 'stopped' | 'unknown', evidenceKind: string, evidenceRef: string): number {
    return key.runNamespace === 'core'
      ? this.#store.appendCoreFact(key, toState, evidenceKind, evidenceRef)
      : this.#store.appendServiceFact(key, toState, evidenceKind, evidenceRef);
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString();
  }
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** A HELLO may only claim the run this host is waiting for. */
function helloProblem(pending: PendingHandshake, frame: Frame): string | null {
  const key = startRunKey(pending.expected);
  if (frame.protocol !== RUNNER_PROTOCOL) return 'protocol';
  const claimed = frame.runKey as { runNamespace?: unknown; runId?: unknown } | undefined;
  if (!claimed || claimed.runNamespace !== key.runNamespace || claimed.runId !== key.runId) return 'runKey';
  if (pending.pid === null) return 'childPid-pending';
  if (frame.childPid !== pending.pid) return 'childPid';
  return null;
}

/**
 * The STARTED frame may only confirm a START this host actually wrote, from the child it spawned,
 * carrying the per-start nonce. A frame without a nonce is refused rather than treated as a
 * wildcard, so an old or forged acknowledgement cannot arm a run.
 */
export function startedFrameProblem(
  frame: Frame,
  expected: { readonly pid: number; readonly instanceNonce: string; readonly startSent: boolean; readonly requireNonce?: boolean },
): string | null {
  if (!expected.startSent) return 'start-not-sent';
  if (frame.childPid !== expected.pid) return 'childPid';
  if (expected.requireNonce === true) {
    // A v2 capability path requires the explicit echo: the frame must name this exact start.
    if (typeof frame.nonce !== 'string' || frame.nonce !== expected.instanceNonce) return 'nonce';
    return null;
  }
  // The pinned F1a child entry predates the echo; there the connection itself is bound to the
  // nonce. An echoed nonce must still match, and a wrong one is refused.
  if (frame.nonce !== undefined && frame.nonce !== expected.instanceNonce) return 'nonce';
  return null;
}

/**
 * Exit proof is a three-valued OS observation: explicit not-found, or a creation time that no
 * longer matches the recorded child. An unobservable process, or a boot-approximation
 * difference, is never a proof of death.
 */
function describeObservation(snapshot: IdentitySnapshot, pid: number, creationTime: string): { exitedProof: boolean; detail: string } {
  if (!snapshot.ok) return { exitedProof: false, detail: `unobservable:${snapshot.failures.join('|')}` };
  const observation: ProcessObservation | undefined = snapshot.processes.find(item => item.pid === pid);
  if (!observation) return { exitedProof: false, detail: `missing:${pid}` };
  if (observation.alive === null) return { exitedProof: false, detail: `unobservable:${pid}:${observation.error ?? 'unknown'}` };
  if (observation.alive === false) return { exitedProof: true, detail: `gone:${pid}` };
  if (observation.creationTime === null) return { exitedProof: false, detail: `creation-unreadable:${pid}` };
  if (observation.creationTime !== creationTime) return { exitedProof: true, detail: `pid-reused:${pid}` };
  return { exitedProof: false, detail: `alive:${pid}:${observation.creationTime}` };
}
