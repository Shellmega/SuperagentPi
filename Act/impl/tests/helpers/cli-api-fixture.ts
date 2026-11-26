/**
 * CLI-smoke loopback API fixture (cli-gate).
 *
 * Builds the real D5 composition used by the CLI-smoke gate on a reviewed v10 fixture database:
 *
 *   f1bFixture (persistent DB + service activity + authorized service budget)
 *     -> MockModelServer (loopback script model; the only model used)
 *     -> ControlHost (real supervised children, gateway, delivery, jobs)
 *     -> optional real service-Router child run (`startCliServiceRun`)
 *     -> startApiServer on 127.0.0.1:0 with fixed Host/Origin/credential configuration
 *
 * It also owns the real restart composition (`spawnCliApiService` -> `api-v2/main.ts` as a separate
 * process on the same database, coordinated through ready/events/shutdown files because piped stdio
 * is denied here) and a teardown that reports real residue instead of assuming zero: socket closed,
 * every spawned child verified by the host, DB closed, trusted config removed, scratch directory
 * removed.
 *
 * Credentials are generated per fixture, held only in memory and never written to the journal or
 * to evidence. Evidence records credential *ids* and non-secret summaries only.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { DatabaseSync } from 'node:sqlite';
import { SystemClock } from '../../packages/contracts/clock.ts';
import { AppError } from '../../packages/contracts/errors.ts';
import { normalizeText, sha256Hex } from '../../packages/contracts/text.ts';
import { ControlHost, DEFAULT_EXECUTION_SLOT_LIMITS, F1C_ROUTER_TOOLS } from '../../packages/control-v2/host.ts';
import { MockModelServer } from '../../packages/pi-adapter/mock-model/server.ts';
import { startSession } from '../../packages/pi-adapter/session.ts';
import { PowerShellIdentity } from '../../packages/runner-v2/identity.ts';
import { ApiClient, ApiClientError } from '../../packages/api-v2/client.ts';
import { startApiServer } from '../../packages/api-v2/server.ts';
import type { ApiRequestRecord, ApiServer } from '../../packages/api-v2/server.ts';
import type { ApiCredential } from '../../packages/api-v2/request-context.ts';
import { f1bFixture } from './f1b-fixture.ts';
import type { F1bFixture } from './f1b-fixture.ts';
import { POLICY_SCHEMA_PATH } from './f1d-fixture.ts';
import { IMPL_ROOT } from './env.ts';

export const CLI_SPACE = 'sp1';
export const CLI_OTHER_SPACE = 'sp2';
export const CLI_PRIMARY_ACTOR = 'u1';
export const CLI_OTHER_ACTOR = 'u2';
export const CLI_CHAT_ACTIVITY = 'act-chat-f1b';
export const CLI_ALLOWED_ORIGIN = 'http://127.0.0.1:5173';
export const CLI_SERVICE_RUN = 'svc-cli-smoke-1';
export const CLI_POLICY_SCHEMA_PATH = POLICY_SCHEMA_PATH;
export const CLI_CHILD_ENTRY_PATH = join(IMPL_ROOT, 'packages', 'control-v2', 'child-entry-f1c.ts');

export interface CliCredentialSet {
  readonly credentials: readonly ApiCredential[];
  readonly tokens: { readonly primary: string; readonly otherActor: string; readonly otherSpace: string };
  readonly ids: { readonly primary: string; readonly otherActor: string; readonly otherSpace: string };
}

/** Per-fixture credentials: the token carries no authority except through this configuration. */
export function cliCredentials(): CliCredentialSet {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  // The token and the credential id must be different strings: the id appears in the audit journal
  // and evidence, the token must never appear there.
  const primary = `tok-${suffix}-primary`;
  const otherActor = `tok-${suffix}-other-actor`;
  const otherSpace = `tok-${suffix}-other-space`;
  const ids = {
    primary: `cred-${suffix}-primary`,
    otherActor: `cred-${suffix}-other-actor`,
    otherSpace: `cred-${suffix}-other-space`,
  } as const;
  return {
    tokens: { primary, otherActor, otherSpace },
    ids,
    credentials: [
      { credentialId: ids.primary, token: primary, actorId: CLI_PRIMARY_ACTOR, grants: [{ spaceId: CLI_SPACE, scopeVersion: 1, actions: '*' }] },
      { credentialId: ids.otherActor, token: otherActor, actorId: CLI_OTHER_ACTOR, grants: [{ spaceId: CLI_SPACE, scopeVersion: 1 }] },
      { credentialId: ids.otherSpace, token: otherSpace, actorId: CLI_PRIMARY_ACTOR, grants: [{ spaceId: CLI_OTHER_SPACE, scopeVersion: 1 }] },
    ],
  };
}

export function cliApiConfig(credentials: readonly ApiCredential[]): {
  readonly credentials: readonly ApiCredential[];
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly allowMissingOrigin: boolean;
} {
  return {
    credentials,
    allowedHosts: ['127.0.0.1'],
    allowedOrigins: [CLI_ALLOWED_ORIGIN],
    allowMissingOrigin: true,
  };
}

/** One exact `pisa.input.v2` Router message (the only input shape CLI-smoke submits). */
export function cliRouterInput(spaceId: string, requestId: string, text: string): Record<string, unknown> {
  return {
    schemaVersion: 'pisa.input.v2',
    kind: 'message',
    requestId,
    spaceId,
    text,
    attachmentRefs: [],
    mode: 'append',
    target: { kind: 'router' },
    expected: { policyVersion: 1, scopeVersion: 1 },
  };
}

export function cliServiceStartInput(fixture: F1bFixture, runId: string): Record<string, unknown> {
  return {
    protocol: 'pisa.runner.v2',
    runNamespace: 'service',
    runId,
    spaceId: CLI_SPACE,
    role: 'router',
    modelProfileId: 'mock-router',
    modelProfileVersion: 1,
    historyMode: 'fresh',
    expected: { policyVersion: 1, scopeVersion: 1 },
    binding: { kind: 'service', activityId: CLI_CHAT_ACTIVITY, ownerEpoch: 0, activityKind: 'router_chat' },
    budgetBinding: { kind: 'service', activityId: CLI_CHAT_ACTIVITY },
    tools: [...F1C_ROUTER_TOOLS],
  };
}

export interface CliApiFixtureOptions {
  /** `0` is the explicit accept-only mode (no inline dispatch). Defaults to 0. */
  readonly dispatchTimeoutMs?: number;
  readonly credentials?: CliCredentialSet;
  readonly serviceRunId?: string;
}

export interface CliApiFixture {
  readonly dir: string;
  readonly fixture: F1bFixture;
  readonly mock: MockModelServer;
  readonly host: ControlHost;
  readonly api: ApiServer;
  readonly clock: SystemClock;
  readonly baseUrl: string;
  readonly credentials: CliCredentialSet;
  readonly client: ApiClient;
  readonly journal: ApiRequestRecord[];
  readonly journalPath: string;
  readonly dispatchTimeoutMs: number;
  /** Filled by `startCliServiceRun`; null when no supervised service run was started. */
  serviceRunId: string | null;
  servicePid: number | null;
  servicePromptDigest: string | null;
}

export interface CliServiceRun {
  readonly runId: string;
  readonly pid: number;
  readonly promptDigest: string;
}

/** Executor-side trusted ports: the long-lived host holds no request authority. */
function executorPorts(): {
  authenticate: () => { kind: 'human'; id: string };
  authorize: () => { allowed: boolean; scopeVersion: number };
  authorizeProducer: () => { allowed: boolean; scopeVersion: number };
} {
  return {
    authenticate: () => ({ kind: 'human' as const, id: 'system:cli-smoke-host' }),
    authorize: () => ({ allowed: true, scopeVersion: 1 }),
    authorizeProducer: () => ({ allowed: true, scopeVersion: 1 }),
  };
}

export async function buildCliApiFixture(
  dir: string,
  options: CliApiFixtureOptions = {},
): Promise<CliApiFixture> {
  const dispatchTimeoutMs = options.dispatchTimeoutMs ?? 0;
  if (!Number.isSafeInteger(dispatchTimeoutMs) || dispatchTimeoutMs < 0) throw new Error('dispatchTimeoutMs must be a non-negative safe integer');
  mkdirSync(dir, { recursive: true });
  let mock: MockModelServer | undefined;
  let host: ControlHost | undefined;
  let api: ApiServer | undefined;
  let db: DatabaseSync | undefined;
  try {
    const fixture = f1bFixture(join(dir, 'db'));
    db = fixture.db;
    mock = await MockModelServer.start({ rootDir: join(dir, 'mock'), clock: fixture.clock });
    host = await ControlHost.create({
      db: fixture.db,
      clock: fixture.clock,
      rootDir: fixture.rootDir,
      upstreamBaseUrl: mock.baseUrl,
      policySchemaPath: CLI_POLICY_SCHEMA_PATH,
      ports: executorPorts(),
      identity: new PowerShellIdentity(join(dir, 'identity')),
      childEntryPath: CLI_CHILD_ENTRY_PATH,
      // Production D4 composition: 4 Worker/Reviewer + 1 Router slots per Space, explicit.
      slots: DEFAULT_EXECUTION_SLOT_LIMITS,
    });
    if (!host.e010.systemReadScope()) {
      throw new Error('ControlHost was composed without the trusted system-read capability (D5 native path required)');
    }
    const credentials = options.credentials ?? cliCredentials();
    const journal: ApiRequestRecord[] = [];
    const journalPath = join(dir, 'access.jsonl');
    writeFileSync(journalPath, '');
    const clock = new SystemClock();
    api = await startApiServer({
      host,
      clock,
      port: 0,
      api: cliApiConfig(credentials.credentials),
      dispatchTimeoutMs,
      onRecord: record => {
        journal.push(record);
        appendFileSync(journalPath, Buffer.from(JSON.stringify(record) + '\n', 'utf8'));
      },
    });
    const client = new ApiClient({ baseUrl: api.baseUrl, token: credentials.tokens.primary, timeoutMs: 180_000 });
    const built: CliApiFixture = {
      dir,
      fixture,
      mock,
      host,
      api,
      clock,
      baseUrl: api.baseUrl,
      credentials,
      client,
      journal,
      journalPath,
      dispatchTimeoutMs,
      serviceRunId: null,
      servicePid: null,
      servicePromptDigest: null,
    };
    if (options.serviceRunId !== undefined) await startCliServiceRun(built, { runId: options.serviceRunId });
    return built;
  } catch (error) {
    if (api !== undefined) { try { await api.close(); } catch { /* failing composition */ } }
    if (host !== undefined) { try { await host.dispose(); } catch { /* failing composition */ } }
    if (mock !== undefined) { try { await mock.close(); } catch { /* failing composition */ } }
    if (db !== undefined) { try { db.close(); } catch { /* failing composition */ } }
    throw error;
  }
}

/**
 * Start the real supervised service-Router child on the fixture host and compute the exact system
 * prompt digest of the work directory the child will use. Script turns are registered per text.
 */
export async function startCliServiceRun(
  fixture: CliApiFixture,
  options: { readonly runId?: string; readonly scripts?: ReadonlyArray<{ readonly text: string; readonly reply: string; readonly usage?: { readonly promptTokens: number; readonly completionTokens: number } }> } = {},
): Promise<CliServiceRun> {
  const runId = options.runId ?? CLI_SERVICE_RUN;
  await fixture.host.host.start(cliServiceStartInput(fixture.fixture, runId));
  await fixture.host.host.awaitStarted({ runNamespace: 'service', runId });
  const pid = fixture.host.host.livePid({ runNamespace: 'service', runId });
  if (pid === null) throw new Error('the supervised service-Router child has no live pid');
  const promptDigest = await cliServicePromptDigest(fixture, runId);
  for (const script of options.scripts ?? []) {
    fixture.mock.registerScript({
      id: `cli-router-${randomUUID().slice(0, 8)}`,
      match: {
        systemPromptDigest: promptDigest,
        lastUserDigest: sha256Hex(Buffer.from(normalizeText(script.text), 'utf8')),
        lastToolResultDigest: null,
      },
      text: script.reply,
      usage: script.usage ?? { promptTokens: 9, completionTokens: 4 },
    });
  }
  fixture.serviceRunId = runId;
  fixture.servicePid = pid;
  fixture.servicePromptDigest = promptDigest;
  return { runId, pid, promptDigest };
}

/** Register one scripted service-Router answer keyed by the real system prompt and user text. */
export function scriptCliRouterTurn(
  fixture: CliApiFixture,
  promptDigest: string,
  script: { readonly text: string; readonly reply: string; readonly usage?: { readonly promptTokens: number; readonly completionTokens: number } },
): void {
  fixture.mock.registerScript({
    id: `cli-router-${randomUUID().slice(0, 8)}`,
    match: {
      systemPromptDigest: promptDigest,
      lastUserDigest: sha256Hex(Buffer.from(normalizeText(script.text), 'utf8')),
      lastToolResultDigest: null,
    },
    text: script.reply,
    usage: script.usage ?? { promptTokens: 9, completionTokens: 4 },
  });
}

async function cliServicePromptDigest(fixture: CliApiFixture, runId: string): Promise<string> {
  const cwd = join(fixture.fixture.rootDir, 'runs', 'service', runId, 'work');
  mkdirSync(cwd, { recursive: true });
  const session = await startSession({
    role: 'router',
    cwd,
    agentDir: join(fixture.dir, 'digest', 'agent'),
    clock: fixture.fixture.clock,
    runId: `cli-digest-${runId}`,
    mockBaseUrl: fixture.mock.baseUrl,
    modelId: 'mock-router',
    sessionManager: SessionManager.create(cwd, join(fixture.dir, 'digest', 'session')),
    enabledTools: [...F1C_ROUTER_TOOLS],
  });
  const digest = sha256Hex(Buffer.from(normalizeText(session.session.systemPrompt), 'utf8'));
  session.session.dispose();
  return digest;
}

export async function stopCliServiceRun(fixture: CliApiFixture): Promise<Record<string, unknown>> {
  if (fixture.serviceRunId === null) return { skipped: true, reason: 'no-service-run' };
  const runId = fixture.serviceRunId;
  const stopped = await fixture.host.host.stop({ runNamespace: 'service', runId });
  return { ...(stopped as unknown as Record<string, unknown>), runId };
}

/* ------------------------------------------------------------------ raw HTTP ---- */

export interface RawHttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly text: string;
  readonly body: Record<string, unknown> | undefined;
}

/** One raw loopback HTTP request, used for Host/Origin/credential boundary cases. */
export function rawLoopbackRequest(input: {
  readonly baseUrl: string;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
}): Promise<RawHttpResult> {
  const url = new URL(input.baseUrl);
  return new Promise<RawHttpResult>((resolve, reject) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: Number(url.port),
      method: input.method,
      path: input.path,
      headers: {
        ...input.headers,
        ...(input.body === undefined ? {} : { 'content-length': String(Buffer.byteLength(input.body, 'utf8')) }),
      },
      timeout: input.timeoutMs ?? 30_000,
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> | undefined;
        if (text !== '') {
          try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = undefined; }
        }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, text, body });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('raw request timed out')));
    if (input.body !== undefined) request.write(input.body);
    request.end();
  });
}

/** A failed loopback connection after `close()` is the positive proof that the port was released. */
export async function portRefuses(baseUrl: string): Promise<boolean> {
  try {
    await rawLoopbackRequest({
      baseUrl, method: 'GET', path: '/v1/operations/port-probe',
      headers: { authorization: 'Bearer port-probe-token' },
    });
    return false;
  } catch {
    // Any transport-level failure (connection refused/reset) proves the listener is gone; a served
    // 404 would have resolved instead of throwing.
    return true;
  }
}

/* ------------------------------------------------------------------- restart ---- */

export interface CliSpawnOptions {
  readonly dir: string;
  readonly dbPath: string;
  readonly hostRoot: string;
  readonly mockBaseUrl: string;
  readonly credentials: CliCredentialSet;
  readonly logDir: string;
  readonly dispatchTimeoutMs?: number;
  readonly readyTimeoutMs?: number;
}

export interface CliSpawnedService {
  readonly child: ChildProcess;
  readonly configPath: string;
  readonly readyPath: string;
  readonly eventsPath: string;
  readonly shutdownPath: string;
  readonly logDir: string;
  readonly ready: Record<string, unknown>;
  readonly baseUrl: string;
  readonly port: number;
  readonly client: ApiClient;
}

/**
 * Restart the service as a separate supervised process through the real entry
 * (`packages/api-v2/main.ts`). Coordination uses ready/events/shutdown files because captured
 * stdio pipes are denied in this sandbox. The config file holds credentials and is deleted with
 * the scratch directory; nothing printed or persisted in evidence contains a token.
 */
export async function spawnCliApiService(options: CliSpawnOptions): Promise<CliSpawnedService> {
  mkdirSync(options.dir, { recursive: true });
  const configPath = join(options.dir, 'service-config.json');
  const readyPath = join(options.dir, 'ready.json');
  const eventsPath = join(options.dir, 'events.jsonl');
  const shutdownPath = join(options.dir, 'shutdown');
  rmSync(readyPath, { force: true });
  rmSync(shutdownPath, { force: true });
  writeFileSync(eventsPath, '');
  const config = {
    api: {
      port: 0,
      bindAddress: '127.0.0.1',
      credentials: [...options.credentials.credentials],
      allowedHosts: ['127.0.0.1'],
      allowedOrigins: [CLI_ALLOWED_ORIGIN],
      allowMissingOrigin: true,
      dispatchTimeoutMs: options.dispatchTimeoutMs ?? 120_000,
    },
    database: { path: options.dbPath },
    host: {
      rootDir: options.hostRoot,
      upstreamBaseUrl: options.mockBaseUrl,
      policySchemaPath: CLI_POLICY_SCHEMA_PATH,
      identityDir: join(options.dir, 'identity'),
      childEntryPath: CLI_CHILD_ENTRY_PATH,
      systemActorId: 'system:cli-smoke-restart',
      slots: { worker: 4, router: 1 },
    },
    recoverOnStart: true,
    logDir: options.logDir,
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  const child = spawn(process.execPath, [
    join(IMPL_ROOT, 'packages', 'api-v2', 'main.ts'),
    '--config', configPath,
    '--ready-file', readyPath,
    '--events-file', eventsPath,
    '--shutdown-file', shutdownPath,
  ], { cwd: IMPL_ROOT, stdio: 'ignore', windowsHide: true });
  let exitedEarly: number | null | undefined;
  const earlyExit = new Promise<never>((_, reject) => {
    child.once('exit', code => {
      exitedEarly = code;
      let events = '';
      try { events = readEventLines(eventsPath).map(event => JSON.stringify(event)).join(' | '); } catch { /* no events */ }
      reject(new Error(`api service exited before ready (code ${String(code)})${events === '' ? '' : `; events=${events}`}`));
    });
  });
  try {
    const ready = await Promise.race([
      waitForJsonFile(readyPath, options.readyTimeoutMs ?? 180_000),
      earlyExit,
    ]) as Record<string, unknown>;
    if (ready.event !== 'ready') throw new Error(`api service ready file has no ready event: ${JSON.stringify(ready)}`);
    if (ready.hostSystemRead !== 'native') throw new Error(`api service hostSystemRead is ${String(ready.hostSystemRead)}; native is required`);
    const baseUrl = String(ready.baseUrl);
    if (!baseUrl.startsWith('http://127.0.0.1:')) throw new Error(`api service baseUrl is not a loopback origin: ${baseUrl}`);
    return {
      child, configPath, readyPath, eventsPath, shutdownPath, logDir: options.logDir, ready, baseUrl,
      port: Number(ready.port),
      client: new ApiClient({ baseUrl, token: options.credentials.tokens.primary, timeoutMs: 120_000 }),
    };
  } catch (error) {
    if (exitedEarly === undefined) {
      try { child.kill(); } catch { /* already gone */ }
    }
    throw error;
  }
}

async function waitForJsonFile(path: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(path)) {
      try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; } catch { /* partial write; retry */ }
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
}

export interface CliSpawnedStopReport {
  readonly exitCode: number | null;
  readonly stopped: Record<string, unknown> | undefined;
  readonly portClosed: boolean;
  readonly baseUrl: string;
  readonly events: readonly Record<string, unknown>[];
}

/** Ask the spawned service to stop through its shutdown file and wait for a real process exit. */
export async function stopSpawnedCliService(service: CliSpawnedService): Promise<CliSpawnedStopReport> {
  const exited = new Promise<number | null>(resolve => {
    if (service.child.exitCode !== null) { resolve(service.child.exitCode); return; }
    service.child.once('exit', code => resolve(code));
  });
  writeFileSync(service.shutdownPath, 'shutdown\n');
  let exitDeadline: ReturnType<typeof setTimeout> | undefined;
  const exitTimeout = new Promise<number | null>((_, reject) => {
    exitDeadline = setTimeout(() => reject(new Error('spawned api service did not exit after the shutdown file')), 120_000);
    (exitDeadline as unknown as { unref?: () => void }).unref?.();
  });
  const exitCode = await Promise.race([exited, exitTimeout]);
  if (exitDeadline !== undefined) clearTimeout(exitDeadline);
  const portClosed = await portRefuses(service.baseUrl);
  const events = readEventLines(service.eventsPath);
  const stopped = events.filter(event => event.event === 'stopped').at(-1);
  return { exitCode, stopped, portClosed, baseUrl: service.baseUrl, events };
}

function readEventLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try { out.push(JSON.parse(line) as Record<string, unknown>); } catch { /* a torn line is not evidence */ }
  }
  return out;
}

/* ------------------------------------------------------------------ database ---- */

export function dbRow(target: CliApiFixture | DatabaseSync, sql: string, ...args: unknown[]): Record<string, unknown> | undefined {
  return databaseOf(target).prepare(sql).get(...args as never[]) as Record<string, unknown> | undefined;
}

export function dbRows(target: CliApiFixture | DatabaseSync, sql: string, ...args: unknown[]): Array<Record<string, unknown>> {
  return databaseOf(target).prepare(sql).all(...args as never[]) as Array<Record<string, unknown>>;
}

export function dbCount(target: CliApiFixture | DatabaseSync, sql: string, ...args: unknown[]): number {
  const row = dbRow(target, sql, ...args);
  return Number(row?.c ?? 0);
}

function databaseOf(target: CliApiFixture | DatabaseSync): DatabaseSync {
  return (target as CliApiFixture).fixture === undefined ? target as DatabaseSync : (target as CliApiFixture).fixture.db;
}

/* --------------------------------------------------------------- case helpers ---- */

export function errorCode(error: unknown): string {
  return error instanceof AppError ? error.code : 'NOT_AN_APP_ERROR';
}

export function httpStatusOf(error: unknown): number {
  return error instanceof ApiClientError ? error.status : error instanceof AppError ? error.http : 0;
}

export interface Rejection {
  readonly code: string;
  readonly status: number;
  readonly reason: string | undefined;
  readonly message: string;
}

/** Assert that one client call fails with the exact AppError code and record its HTTP mapping. */
export async function expectApiRejection(fn: () => Promise<unknown>, code: string): Promise<Rejection> {
  try {
    await fn();
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (error.code !== code) {
      throw new Error(`expected ${code}, got ${error.code}: ${error.message}`);
    }
    return {
      code: error.code,
      status: httpStatusOf(error),
      reason: typeof error.details?.reason === 'string' ? error.details.reason : undefined,
      message: error.message,
    };
  }
  throw new Error(`expected ${code}, but the call succeeded`);
}

/** Errors recorded by the server envelope (raw HTTP path). */
export function rawError(result: RawHttpResult): { code: string; reason: string | undefined; status: number } {
  const envelope = result.body?.error;
  if (envelope === null || typeof envelope !== 'object') throw new Error('raw response has no error envelope');
  const record = envelope as Record<string, unknown>;
  const details = record.details;
  return {
    code: typeof record.code === 'string' ? record.code : 'MISSING_CODE',
    reason: details !== null && typeof details === 'object' && typeof (details as Record<string, unknown>).reason === 'string'
      ? String((details as Record<string, unknown>).reason) : undefined,
    status: result.status,
  };
}

/** Assistant message texts in a run's session directory (real script-model output evidence). */
export function sessionAssistantTexts(sessionDir: string): string[] {
  if (!existsSync(sessionDir)) return [];
  const texts: string[] = [];
  for (const name of readdirSync(sessionDir)) {
    if (!name.endsWith('.jsonl') || name === 'delivery-inbox.jsonl') continue;
    for (const line of readFileSync(join(sessionDir, name), 'utf8').split(/\r?\n/)) {
      if (line.trim() === '') continue;
      try {
        const entry = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
        if (entry.type !== 'message' || entry.message?.role !== 'assistant') continue;
        const content = entry.message.content;
        const text = Array.isArray(content)
          ? content.map(part => (part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? String((part as { text: string }).text) : '')).join('')
          : typeof content === 'string' ? content : '';
        if (text !== '') texts.push(text);
      } catch { /* a torn line is not evidence */ }
    }
  }
  return texts;
}

/** True when the OS still reports the pid. `signal 0` only probes existence. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readJsonFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/** Evidence docs carry no credential material; this check is applicable to any journal/evidence text. */
export function assertNoCredentials(text: string, tokens: ReadonlyArray<string>, label: string): void {
  for (const token of tokens) {
    if (token !== '' && text.includes(token)) throw new Error(`${label} contains a credential token`);
  }
  if (/authorization/i.test(text)) throw new Error(`${label} contains an authorization header marker`);
  if (/bearer/i.test(text)) throw new Error(`${label} contains a bearer marker`);
}

export function writeJsonEvidence(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

/* ------------------------------------------------------------------ teardown ---- */

export interface CliCleanupReport {
  readonly ok: boolean;
  readonly failures: readonly string[];
  readonly killed: number;
  readonly verified: number;
  readonly portClosed: boolean;
  readonly port: number;
  readonly spawnPid: number | null;
  readonly spawnPidGone: boolean;
  readonly dirRemoved: boolean;
  readonly tokenLeakFree: boolean;
}

/** Real teardown with residue accounting: every failure is reported, never turned into zero. */
export async function disposeCliApiFixture(
  fixture: CliApiFixture,
  options: { readonly removeDir?: boolean } = {},
): Promise<CliCleanupReport> {
  const failures: string[] = [];
  const port = fixture.api.port;
  let portClosed = false;
  try { await fixture.api.close(); } catch (error) { failures.push(`api close: ${String((error as Error)?.message ?? error)}`); }
  try { portClosed = await portRefuses(fixture.baseUrl); } catch (error) { failures.push(`port probe: ${String((error as Error)?.message ?? error)}`); }
  if (!portClosed) failures.push('api port still accepts connections after close');
  let killed = 0;
  let verified = 0;
  const spawnPid = fixture.servicePid;
  try {
    const report = await fixture.host.dispose();
    killed = report.killed;
    verified = report.verified;
    failures.push(...report.failures);
    if (killed !== verified) failures.push(`unverified-kill: killed=${killed} verified=${verified}`);
  } catch (error) { failures.push(`host dispose: ${String((error as Error)?.message ?? error)}`); }
  const spawnPidGone = spawnPid === null ? true : !processAlive(spawnPid);
  if (!spawnPidGone) failures.push(`supervised child pid still alive after dispose: ${spawnPid}`);
  try { await fixture.mock.close(); } catch (error) { failures.push(`mock close: ${String((error as Error)?.message ?? error)}`); }
  try { fixture.fixture.db.close(); } catch (error) { failures.push(`db close: ${String((error as Error)?.message ?? error)}`); }
  let tokenLeakFree = true;
  try {
    const journalText = existsSync(fixture.journalPath) ? readFileSync(fixture.journalPath, 'utf8') : '';
    const tokens = [fixture.credentials.tokens.primary, fixture.credentials.tokens.otherActor, fixture.credentials.tokens.otherSpace];
    assertNoCredentials(journalText, tokens, 'access journal');
  } catch (error) { tokenLeakFree = false; failures.push(String((error as Error)?.message ?? error)); }
  let dirRemoved = false;
  if (options.removeDir !== false) {
    try { rmSync(fixture.dir, { recursive: true, force: true }); dirRemoved = !existsSync(fixture.dir); }
    catch (error) { failures.push(`scratch removal: ${String((error as Error)?.message ?? error)}`); }
    if (!dirRemoved) failures.push('scratch directory was not removed');
  }
  return {
    ok: failures.length === 0,
    failures,
    killed,
    verified,
    portClosed,
    port,
    spawnPid,
    spawnPidGone,
    dirRemoved,
    tokenLeakFree,
  };
}

/** Teardown check used by cases: a partial cleanup must fail the case, not be reported as zero. */
export function assertCleanup(report: CliCleanupReport, label: string, options: { readonly expectDirRemoved?: boolean } = {}): void {
  const expectDirRemoved = options.expectDirRemoved ?? true;
  if (!report.ok) throw new Error(`${label} cleanup failed: ${report.failures.join('; ')}`);
  if (report.killed !== report.verified) throw new Error(`${label} cleanup unverified: killed=${report.killed} verified=${report.verified}`);
  if (!report.portClosed) throw new Error(`${label} port was not released`);
  if (!report.spawnPidGone) throw new Error(`${label} left a supervised child alive`);
  if (!report.tokenLeakFree) throw new Error(`${label} leaked credential material`);
  if (expectDirRemoved && !report.dirRemoved) throw new Error(`${label} did not remove its scratch directory`);
}
