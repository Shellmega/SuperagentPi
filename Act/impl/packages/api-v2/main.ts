/**
 * API v2 service entry (D5) — explicit start/stop plus restart recovery.
 *
 * Two lifetimes are kept separate on purpose:
 *
 *   - the **service** lifetime owns the SQLite connection, the `ControlHost` (supervised child
 *     processes, gateway, delivery, jobs) and the loopback socket;
 *   - the **request** lifetime is one HTTP request: an immutable actor/Space context, one scoped
 *     `E010Repository`, one bounded dispatch batch. No request mutates the executor's identity and
 *     no request survives the answer.
 *
 * `startApiService` is the composition root (used by the CLI-smoke runner and by `main`), and
 * `runServiceMain` is the supervised process entry: it prints one non-secret `ready` line on
 * stdout, serves until it is asked to stop (IPC message, signal, shutdown file or timer), then
 * reports the teardown result and exits. Credentials are read from the trusted config file and are
 * never printed, logged or copied into evidence.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { SystemClock } from '../contracts/clock.ts';
import { AppError, toAppError } from '../contracts/errors.ts';
import { openDatabase } from '../contracts/sql/migrate.ts';
import { E010Repository } from '../contracts/sql/e010-repository.ts';
import type { TrustedPorts } from '../contracts/sql/e010-repository.ts';
import { ControlHost, DEFAULT_EXECUTION_SLOT_LIMITS } from '../control-v2/host.ts';
import { resolveExecutionSlotLimits } from '../control-v2/execution-slots.ts';
import type { ExecutionSlotLimits } from '../control-v2/execution-slots.ts';
import { PowerShellIdentity } from '../runner-v2/identity.ts';
import { startApiServer } from './server.ts';
import type { ApiRequestRecord, ApiServer } from './server.ts';
import { assertApiContextConfig } from './request-context.ts';
import type { ApiCredential } from './request-context.ts';

export type HostSystemReadMode = 'native' | 'scoped-rebind';

export interface ApiServiceApiConfig {
  readonly port?: number;
  readonly bindAddress?: string;
  readonly credentials: readonly ApiCredential[];
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly allowMissingOrigin: boolean;
  readonly maxBodyBytes?: number;
  readonly dispatchTimeoutMs?: number;
}

export interface ApiServiceHostConfig {
  readonly rootDir: string;
  /** Loopback script-model endpoint (mock model); a real paid model is never used here. */
  readonly upstreamBaseUrl: string;
  readonly policySchemaPath: string;
  readonly identityDir?: string;
  readonly childEntryPath?: string;
  readonly catalogProfile?: string;
  readonly modelProfileId?: string;
  readonly modelProfileVersion?: number;
  readonly leaseMs?: number;
  readonly leaseOwner?: string;
  readonly jobDeadlineMs?: number;
  readonly jobWaitMs?: number;
  /** Actor id held by the executor repository; it never gains permission from request JSON. */
  readonly systemActorId?: string;
  /**
   * D4 execution slots per Space. Omitted = `DEFAULT_EXECUTION_SLOT_LIMITS` (4 Worker/Reviewer +
   * 1 Router) for the production composition; an explicit value overrides it (tests record what
   * they used); `null` keeps the legacy "gate not installed" behaviour and must never be the
   * production default.
   */
  readonly slots?: Partial<ExecutionSlotLimits> | null;
}

export interface ApiServiceConfig {
  readonly api: ApiServiceApiConfig;
  readonly database: { readonly path: string };
  readonly host: ApiServiceHostConfig;
  /** Reconcile persisted runs (real exit/reconcile evidence) before serving. */
  readonly recoverOnStart?: boolean;
  /** Access journal + recovery/stop summaries; contains no credential material. */
  readonly logDir?: string;
  /**
   * Temporary D5 compatibility, off by default. When the composed `ControlHost` predates the
   * host-internal read scope, the service re-binds `host.e010` to an explicitly system-scoped view
   * of the same database. Only `ControlHost`'s own repository is covered; components that captured
   * the original repository at construction keep the narrow scope, so the native composition
   * (`trustedSystemRead` inside `ControlHost.create`) remains the delivery path.
   */
  readonly allowHostSystemReadRebind?: boolean;
}

export interface ApiServiceStopReport {
  readonly ok: boolean;
  readonly failures: readonly string[];
  readonly killed: number;
  readonly verified: number;
  readonly hostSystemRead: HostSystemReadMode;
  readonly slots: ExecutionSlotLimits | null;
  readonly slotsEnabled: boolean;
  /** Internal diagnostics only; no public command or effect schema change. */
  readonly runCleanup?: unknown;
}

export interface RunningApiService {
  readonly api: ApiServer;
  readonly host: ControlHost;
  readonly db: DatabaseSync;
  readonly baseUrl: string;
  readonly hostSystemRead: HostSystemReadMode;
  readonly slots: ExecutionSlotLimits | null;
  readonly slotsEnabled: boolean;
  readonly recovery: Record<string, unknown> | undefined;
  records(): readonly ApiRequestRecord[];
  stop(): Promise<ApiServiceStopReport>;
}

function assertServiceConfig(config: ApiServiceConfig): void {
  if (config === null || typeof config !== 'object') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api service config is missing', { details: { reason: 'service-config' } });
  }
  if (config.database === null || typeof config.database !== 'object' || typeof config.database.path !== 'string' || config.database.path === '') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api service config needs database.path', { details: { reason: 'service-config', field: 'database.path' } });
  }
  if (config.host === null || typeof config.host !== 'object') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api service config needs host', { details: { reason: 'service-config', field: 'host' } });
  }
  for (const field of ['rootDir', 'upstreamBaseUrl', 'policySchemaPath'] as const) {
    if (typeof config.host[field] !== 'string' || config.host[field] === '') {
      throw new AppError('E_ENV_UNSUPPORTED', `api service config needs host.${field}`, { details: { reason: 'service-config', field: `host.${field}` } });
    }
  }
  if (config.api === null || typeof config.api !== 'object') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api service config needs api', { details: { reason: 'service-config', field: 'api' } });
  }
  assertApiContextConfig(config.api);
}

function journalWriter(logDir: string | undefined): ((record: ApiRequestRecord) => void) | undefined {
  if (logDir === undefined || logDir === '') return undefined;
  mkdirSync(logDir, { recursive: true });
  const path = join(logDir, 'access.jsonl');
  appendFileSync(path, Buffer.alloc(0));
  return (record: ApiRequestRecord): void => { appendFileSync(path, Buffer.from(JSON.stringify(record) + '\n', 'utf8')); };
}

function writeSummary(logDir: string | undefined, name: string, value: unknown): void {
  if (logDir === undefined || logDir === '') return;
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, name), JSON.stringify(value, null, 2) + '\n');
}

/** Executor-side trusted ports: the host actor holds no request authority and never reads JSON. */
function executorPorts(systemActorId: string): Pick<TrustedPorts, 'authenticate' | 'authorize' | 'authorizeProducer'> {
  return {
    authenticate: () => ({ kind: 'human' as const, id: systemActorId }),
    authorize: () => ({ allowed: true, scopeVersion: 0 }),
    authorizeProducer: () => ({ allowed: true, scopeVersion: 0 }),
  };
}

export async function startApiService(config: ApiServiceConfig): Promise<RunningApiService> {
  assertServiceConfig(config);
  const clock = new SystemClock();
  const hostConfig = config.host;
  const systemActorId = hostConfig.systemActorId ?? 'system:api-host';
  // D4: the production composition enables the per-Space 4 Worker/Reviewer + 1 Router gate
  // explicitly. Legacy shards that omit `slots` keep the previous "gate not installed" behaviour.
  const configuredSlots = hostConfig.slots === undefined ? DEFAULT_EXECUTION_SLOT_LIMITS : hostConfig.slots;
  const slotLimits = configuredSlots === null ? null : resolveExecutionSlotLimits(configuredSlots);
  const slotsEnabled = slotLimits !== null;
  mkdirSync(hostConfig.rootDir, { recursive: true });
  const db = openDatabase(config.database.path);
  let host: ControlHost | undefined;
  let api: ApiServer | undefined;
  let stopping = false;
  let stopReport: ApiServiceStopReport | undefined;
  try {
    host = await ControlHost.create({
      db, clock,
      rootDir: hostConfig.rootDir,
      upstreamBaseUrl: hostConfig.upstreamBaseUrl,
      policySchemaPath: hostConfig.policySchemaPath,
      ports: executorPorts(systemActorId),
      identity: new PowerShellIdentity(hostConfig.identityDir ?? join(hostConfig.rootDir, 'identity')),
      slots: configuredSlots,
      ...(hostConfig.childEntryPath === undefined ? {} : { childEntryPath: hostConfig.childEntryPath }),
      ...(hostConfig.catalogProfile === undefined ? {} : { catalogProfile: hostConfig.catalogProfile }),
      ...(hostConfig.modelProfileId === undefined ? {} : { modelProfileId: hostConfig.modelProfileId }),
      ...(hostConfig.modelProfileVersion === undefined ? {} : { modelProfileVersion: hostConfig.modelProfileVersion }),
      ...(hostConfig.leaseMs === undefined ? {} : { leaseMs: hostConfig.leaseMs }),
      ...(hostConfig.leaseOwner === undefined ? {} : { leaseOwner: hostConfig.leaseOwner }),
      ...(hostConfig.jobDeadlineMs === undefined ? {} : { jobDeadlineMs: hostConfig.jobDeadlineMs }),
      ...(hostConfig.jobWaitMs === undefined ? {} : { jobWaitMs: hostConfig.jobWaitMs }),
    });

    let hostSystemRead: HostSystemReadMode = host.e010.systemReadScope() ? 'native' : 'scoped-rebind';
    if (hostSystemRead === 'scoped-rebind') {
      if (config.allowHostSystemReadRebind !== true) {
        throw new AppError('E_ENV_UNSUPPORTED',
          'ControlHost was composed without the trusted system-read capability; requests cannot be dispatched (see api-v2 README)', {
            details: { reason: 'host-system-read', composition: 'native-required' },
          });
      }
      const systemPorts: TrustedPorts = { ...executorPorts(systemActorId), trustedSystemRead: () => true };
      (host as unknown as { e010: E010Repository }).e010 = host.e010.withPorts(systemPorts);
    }

    let recovery: Record<string, unknown> | undefined;
    if (config.recoverOnStart === true) {
      recovery = await host.recover();
      writeSummary(config.logDir, 'recovery.json', {
        schemaVersion: 'pisa.api.service-recovery.v1', hostSystemRead, slots: slotLimits, slotsEnabled, recovery,
      });
    }
    if (slotsEnabled) {
      // Record what the executor actually resolved; a restart re-checks bindings, not memory.
      const serviceSpaces = [...new Set(config.api.credentials.flatMap(credential => credential.grants.map(grant => grant.spaceId)))].sort();
      writeSummary(config.logDir, 'slots.json', {
        schemaVersion: 'pisa.api.service-slots.v1',
        slots: slotLimits,
        spaces: serviceSpaces,
        census: serviceSpaces.map(spaceId => host!.slots.census(spaceId)),
      });
    }

    const onRecord = journalWriter(config.logDir);
    api = await startApiServer({
      host,
      clock,
      api: config.api,
      resultDir: hostConfig.rootDir,
      ...(config.api.port === undefined ? {} : { port: config.api.port }),
      ...(config.api.bindAddress === undefined ? {} : { bindAddress: config.api.bindAddress }),
      ...(config.api.maxBodyBytes === undefined ? {} : { maxBodyBytes: config.api.maxBodyBytes }),
      ...(config.api.dispatchTimeoutMs === undefined ? {} : { dispatchTimeoutMs: config.api.dispatchTimeoutMs }),
      ...(onRecord === undefined ? {} : { onRecord }),
    });

    const running: RunningApiService = {
      api,
      host,
      db,
      baseUrl: api.baseUrl,
      hostSystemRead,
      slots: slotLimits,
      slotsEnabled,
      recovery,
      records: () => api === undefined ? [] : api.records,
      stop: async (): Promise<ApiServiceStopReport> => {
        if (stopping && stopReport !== undefined) return stopReport;
        stopping = true;
        const failures: string[] = [];
        if (api !== undefined) {
          try { await api.close(); } catch (error) { failures.push(`api close: ${String((error as Error)?.message ?? error)}`); }
        }
        let killed = 0;
        let verified = 0;
        if (host !== undefined) {
          try {
            const disposal = await host.dispose();
            killed = disposal.killed;
            verified = disposal.verified;
            failures.push(...disposal.failures);
            if (killed !== verified) failures.push(`unverified-kill: killed=${killed} verified=${verified}`);
          } catch (error) {
            failures.push(`host dispose: ${String((error as Error)?.message ?? error)}`);
          }
        }
        try { db.close(); } catch (error) { failures.push(`db close: ${String((error as Error)?.message ?? error)}`); }
        stopReport = { ok: failures.length === 0, failures, killed, verified, hostSystemRead, slots: slotLimits, slotsEnabled,
          runCleanup: host?.host.cleanupReport ?? null };
        writeSummary(config.logDir, 'stop.json', { schemaVersion: 'pisa.api.service-stop.v1', ...stopReport });
        return stopReport;
      },
    };
    return running;
  } catch (cause) {
    if (api !== undefined) { try { await api.close(); } catch { /* already failing */ } }
    if (host !== undefined) { try { await host.dispose(); } catch { /* already failing */ } }
    try { db.close(); } catch { /* already failing */ }
    throw toAppError(cause);
  }
}

export interface ServiceMainOptions {
  readonly configPath: string;
  readonly shutdownFile?: string;
  readonly stopAfterMs?: number;
  /** Opt-in: stop when stdin closes (useful for `spawn(..., {stdio:['pipe',...]})`). */
  readonly shutdownOnStdinClose?: boolean;
  /**
   * Write the `ready` event as one JSON file. Supervisors that cannot capture the child's stdout
   * (piped stdio is denied in some sandboxes) poll this file instead of parsing streams.
   */
  readonly readyFile?: string;
  /** Append every service event (`ready`/`stopped`/`error`) as one JSON line. */
  readonly eventsFile?: string;
}

export function parseServiceMainArgs(argv: readonly string[]): ServiceMainOptions {
  let configPath: string | undefined;
  let shutdownFile: string | undefined;
  let stopAfterMs: number | undefined;
  let shutdownOnStdinClose = false;
  let readyFile: string | undefined;
  let eventsFile: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--config') { configPath = argv[index + 1]; index += 1; continue; }
    if (arg === '--shutdown-file') { shutdownFile = argv[index + 1]; index += 1; continue; }
    if (arg === '--ready-file') { readyFile = argv[index + 1]; index += 1; continue; }
    if (arg === '--events-file') { eventsFile = argv[index + 1]; index += 1; continue; }
    if (arg === '--stop-after-ms') {
      const raw = argv[index + 1];
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value <= 0) throw new AppError('E_VALIDATION', '--stop-after-ms needs a positive integer');
      stopAfterMs = value;
      index += 1;
      continue;
    }
    if (arg === '--shutdown-on-stdin-close') { shutdownOnStdinClose = true; continue; }
    throw new AppError('E_VALIDATION', `unknown argument: ${arg}`, { details: { reason: 'argument' } });
  }
  if (typeof configPath !== 'string' || configPath === '') {
    throw new AppError('E_VALIDATION',
      'usage: main.ts --config <api-service-config.json> [--ready-file <path>] [--events-file <path>] [--shutdown-file <path>] [--stop-after-ms <n>]');
  }
  return {
    configPath: resolve(configPath),
    ...(shutdownFile === undefined ? {} : { shutdownFile: resolve(shutdownFile) }),
    ...(readyFile === undefined ? {} : { readyFile: resolve(readyFile) }),
    ...(eventsFile === undefined ? {} : { eventsFile: resolve(eventsFile) }),
    ...(stopAfterMs === undefined ? {} : { stopAfterMs }),
    shutdownOnStdinClose,
  };
}

/** Load the trusted local config. The file may hold credentials; its contents are never printed. */
export function loadServiceConfig(configPath: string): ApiServiceConfig {
  let text: string;
  try { text = readFileSync(configPath, 'utf8'); } catch (cause) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api service config file is unreadable', {
      details: { reason: 'config-read', configPath }, cause,
    });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch {
    throw new AppError('E_ENV_UNSUPPORTED', 'api service config file is not JSON', { details: { reason: 'config-json', configPath } });
  }
  return parsed as ApiServiceConfig;
}

function emit(value: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function publish(options: ServiceMainOptions, event: Record<string, unknown>): void {
  emit(event);
  if (options.eventsFile !== undefined) {
    try { appendFileSync(options.eventsFile, Buffer.from(JSON.stringify(event) + '\n', 'utf8')); } catch { /* keep serving */ }
  }
  if (event.event === 'ready' && options.readyFile !== undefined) {
    try { writeFileSync(options.readyFile, JSON.stringify(event, null, 2) + '\n'); } catch { /* the supervisor falls back to the events file */ }
  }
}

/**
 * Supervised process entry. Returns the exit code; prints exactly one `ready` line (plus a final
 * `stopped` line) and can also publish the same events to `--ready-file` / `--events-file` for
 * supervisors that cannot capture a child's stdio. Nothing published ever contains a credential.
 */
export async function runServiceMain(argv: readonly string[]): Promise<number> {
  let options: ServiceMainOptions;
  try {
    options = parseServiceMainArgs(argv);
  } catch (cause) {
    const app = toAppError(cause);
    process.stderr.write(`api service: ${app.code}: ${app.message}\n`);
    return 2;
  }
  let service: RunningApiService;
  let config: ApiServiceConfig;
  try {
    config = loadServiceConfig(options.configPath);
    service = await startApiService(config);
  } catch (cause) {
    const app = toAppError(cause);
    publish(options, { schemaVersion: 'pisa.api.service-event.v1', event: 'error', code: app.code, message: app.message });
    return 1;
  }

  const credentialSpaces = [...new Set(config.api.credentials.flatMap(credential => credential.grants.map(grant => grant.spaceId)))];
  publish(options, {
    schemaVersion: 'pisa.api.service-event.v1',
    event: 'ready',
    baseUrl: service.baseUrl,
    port: service.api.port,
    bindAddress: service.api.bindAddress,
    hostSystemRead: service.hostSystemRead,
    slots: service.slots,
    slotsEnabled: service.slotsEnabled,
    recovered: service.recovery !== undefined,
    spaces: credentialSpaces,
  });

  let requested = false;
  const stopRequest = new Promise<string>(resolveStop => {
    const request = (why: string): void => {
      if (requested) return;
      requested = true;
      resolveStop(why);
    };
    process.on('SIGTERM', () => request('sigterm'));
    process.on('SIGINT', () => request('sigint'));
    if (typeof process.send === 'function') {
      process.on('message', message => {
        if (message !== null && typeof message === 'object' && (message as { type?: unknown }).type === 'shutdown') request('ipc');
      });
    }
    if (options.shutdownFile !== undefined) {
      const timer = setInterval(() => { if (existsSync(options.shutdownFile!)) request('shutdown-file'); }, 100);
      timer.unref();
    }
    if (options.stopAfterMs !== undefined) {
      const timer = setTimeout(() => request('timer'), options.stopAfterMs);
      timer.unref();
    }
    if (options.shutdownOnStdinClose && !process.stdin.isTTY) {
      process.stdin.once('end', () => request('stdin-close'));
      process.stdin.once('close', () => request('stdin-close'));
      process.stdin.resume();
    }
  });

  const reason = await stopRequest;
  const report = await service.stop();
  publish(options, {
    schemaVersion: 'pisa.api.service-event.v1',
    event: 'stopped',
    reason,
    ok: report.ok,
    failures: report.failures,
    killed: report.killed,
    verified: report.verified,
    hostSystemRead: report.hostSystemRead,
    slots: report.slots,
    slotsEnabled: report.slotsEnabled,
  });
  return report.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  runServiceMain(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    const app = toAppError(error);
    process.stderr.write(`api service: ${app.code}: ${app.message}\n`);
    process.exitCode = 1;
  });
}
