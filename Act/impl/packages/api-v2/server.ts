/**
 * API v2 loopback server (D5) — `POST /v1/inputs` and `GET /v1/operations/:id` only.
 *
 * Deliberately small and transport-shaped:
 *
 *   Host/Origin allowlist (fixed config) -> credential -> immutable RequestContext
 *     -> per-request E010Repository scoped to that context
 *     -> existing E010 persistent acceptance/idempotency (submitInput)
 *     -> existing ControlHost batch path (processSpace) for the accepted Space
 *     -> operation.v2 projection read back through the same request scope
 *
 * The long-lived executor (`ControlHost`) is owned by the caller; this server never starts, stops
 * or reconfigures it, and never mutates its identity. No SSE, no GUI, no model call, no second
 * SQLite writer. Every failure keeps its existing `AppError` code and HTTP status.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { Clock } from '../contracts/clock.ts';
import { AppError, toAppError } from '../contracts/errors.ts';
import type { OperationView } from '../contracts/sql/e010-repository.ts';
import type { ControlHost, SpaceRunReport } from '../control-v2/host.ts';
import { operationResultPayload, readOperationResult } from '../control-v2/operation-result.ts';
import {
  assertApiContextConfig, authenticateRequest, checkTransportTrust, portsForRequest,
} from './request-context.ts';
import type { ApiContextConfig, RequestContext } from './request-context.ts';

export const API_SERVER_SCHEMA = 'pisa.api.server.v1';
export const SUBMIT_INPUT_RESPONSE_SCHEMA = 'pisa.api.submit-input.v1';
export const OPERATION_RESPONSE_SCHEMA = 'pisa.api.operation.v1';
export const ERROR_RESPONSE_SCHEMA = 'pisa.api.error.v1';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_DISPATCH_TIMEOUT_MS = 30_000;
const MAX_OPERATION_ID_CHARS = 128;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface ApiRequestRecord {
  readonly at: string;
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly code?: string;
  readonly actorId?: string;
  readonly credentialId?: string;
  readonly operationId?: string;
  readonly dispatch?: string;
  readonly reason?: string;
  readonly durationMs: number;
}

export interface ApiServerConfig {
  /** The persistent executor; requests borrow it and never own or rebind it. */
  readonly host: ControlHost;
  /** Clock for request timestamps and the bounded inline dispatch wait. */
  readonly clock: Clock;
  /** Credentials and the fixed Host/Origin allowlists. */
  readonly api: ApiContextConfig;
  /** Default 0 (ephemeral). */
  readonly port?: number;
  /** Must be a loopback literal; default `127.0.0.1`. */
  readonly bindAddress?: string;
  readonly maxBodyBytes?: number;
  /** 0 disables inline dispatch (accept only). Default 30000. */
  readonly dispatchTimeoutMs?: number;
  /** Directory for the read-only operation result bodies; omitted means every result is missing. */
  readonly resultDir?: string;
  readonly onRecord?: (record: ApiRequestRecord) => void;
  readonly requestIdFactory?: () => string;
}

export interface ApiServer {
  readonly schemaVersion: typeof API_SERVER_SCHEMA;
  readonly port: number;
  readonly baseUrl: string;
  readonly bindAddress: string;
  /** Bounded, secret-free access journal (also forwarded to `onRecord`). */
  readonly records: readonly ApiRequestRecord[];
  close(): Promise<void>;
}

function isLoopbackBindAddress(value: string): boolean {
  if (value === 'localhost') return true;
  if (value === '::1') return true;
  return /^127(\.\d{1,3}){3}$/.test(value);
}

function safeRequestId(header: string | undefined, factory: () => string): string {
  if (typeof header === 'string' && REQUEST_ID_RE.test(header)) return header;
  return factory();
}

function writeJson(response: ServerResponse, status: number, payload: unknown, requestId: string): void {
  if (response.headersSent) { response.end(); return; }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-request-id': requestId,
  });
  response.end(body);
}

function routeNotFound(method: string, path: string): AppError {
  return new AppError('E_NOT_FOUND', 'route not found', { details: { reason: 'route', method, path } });
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as Uint8Array);
    size += buffer.length;
    if (size > maxBytes) {
      // Drain the rest so the error envelope below can still be written; do not destroy the socket
      // before the client has a chance to read the mapped AppError/HTTP status.
      request.resume();
      throw new AppError('E_VALIDATION', 'request body exceeds the configured bound', {
        details: { reason: 'body-too-large', maxBodyBytes: maxBytes },
      });
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') {
    throw new AppError('E_VALIDATION', 'request body is empty', { details: { reason: 'body-empty' } });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppError('E_VALIDATION', 'request body is not valid JSON', { details: { reason: 'json' } });
  }
}

/**
 * Serializes the dispatch phase per Space. The API accepts one request per connection but the
 * durable batch path is not designed for two concurrent `processSpace` calls over one executor;
 * this gate keeps at most one batch per Space in flight. A client-visible timeout does **not**
 * release the gate: the batch keeps running so a late request cannot start a second writer.
 */
class SpaceDispatchGate {
  readonly #tail = new Map<string, Promise<void>>();

  enqueue<T>(spaceId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#tail.get(spaceId) ?? Promise.resolve();
    const started = previous.then(task, task);
    const tail = started.then(() => undefined, () => undefined);
    this.#tail.set(spaceId, tail);
    void tail.then(() => { if (this.#tail.get(spaceId) === tail) this.#tail.delete(spaceId); });
    return started;
  }
}

export interface DispatchSummary {
  readonly mode: 'inline' | 'none';
  readonly ran: boolean;
  readonly timedOut: boolean;
  readonly blocked: boolean;
  readonly steps: readonly string[];
  readonly code?: string;
  readonly message?: string;
}

export async function startApiServer(config: ApiServerConfig): Promise<ApiServer> {
  assertApiContextConfig(config.api);
  const bindAddress = config.bindAddress ?? '127.0.0.1';
  if (!isLoopbackBindAddress(bindAddress)) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api server must bind to a loopback address', {
      details: { reason: 'bind-address', bindAddress },
    });
  }
  const port = config.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api server port must be an integer in 0..65535', {
      details: { reason: 'port', port },
    });
  }
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api server maxBodyBytes must be a positive integer', {
      details: { reason: 'max-body-bytes', maxBodyBytes },
    });
  }
  const dispatchTimeoutMs = config.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
  if (!Number.isSafeInteger(dispatchTimeoutMs) || dispatchTimeoutMs < 0) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api server dispatchTimeoutMs must be a non-negative integer', {
      details: { reason: 'dispatch-timeout', dispatchTimeoutMs },
    });
  }
  // The executor must be able to consume operations that a human submitted through a request
  // scope. Without the host-internal read capability every dispatch would fail closed.
  if (!config.host.e010.systemReadScope()) {
    throw new AppError('E_ENV_UNSUPPORTED', 'ControlHost repository does not declare the trusted system-read capability', {
      details: { reason: 'host-system-read' },
    });
  }

  const clock = config.clock;
  const host = config.host;
  const gate = new SpaceDispatchGate();
  const records: ApiRequestRecord[] = [];
  const sockets = new Set<Socket>();
  const requestIdFactory = config.requestIdFactory ?? ((): string => randomUUID());

  const record = (entry: ApiRequestRecord): void => {
    records.push(entry);
    if (records.length > 4096) records.shift();
    if (config.onRecord !== undefined) {
      try { config.onRecord(entry); } catch { /* a journal failure must not change the answer */ }
    }
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const startedAt = Date.now();
    const requestId = safeRequestId(
      typeof request.headers['x-request-id'] === 'string' ? request.headers['x-request-id'] : undefined,
      requestIdFactory,
    );
    const method = request.method ?? 'GET';
    let path = '/';
    let status = 500;
    let code: string | undefined;
    let reason: string | undefined;
    let operationId: string | undefined;
    let dispatch: string | undefined;
    let context: RequestContext | undefined;
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      path = url.pathname;
      checkTransportTrust(config.api, {
        host: typeof request.headers.host === 'string' ? request.headers.host : undefined,
        origin: typeof request.headers.origin === 'string' ? request.headers.origin : undefined,
      });

      if (path === '/v1/inputs') {
        if (method !== 'POST') throw routeNotFound(method, path);
        const contentType = String(request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        if (contentType !== 'application/json') {
          throw new AppError('E_VALIDATION', 'content-type must be application/json', {
            details: { reason: 'content-type', contentType },
          });
        }
        context = authenticateRequest(config.api, {
          authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
          requestId,
          receivedAt: new Date(clock.now()).toISOString(),
        });
        const body = await readJsonBody(request, maxBodyBytes);
        const repo = host.e010.withPorts(portsForRequest(context));
        const accepted = repo.submitInput(body);
        operationId = accepted.operationId;
        const summary = await dispatchAccepted(accepted);
        dispatch = summary.mode === 'none' ? 'none' : summary.timedOut ? 'timeout' : summary.code === undefined ? 'done' : 'error';
        const view = repo.readOperation(accepted.operationId);
        const notFinal = summary.blocked || summary.timedOut || summary.code !== undefined
          || view.receipt.state === 'pending' || view.effect === 'unknown';
        status = notFinal ? 202 : 200;
        writeJson(response, status, {
          schemaVersion: SUBMIT_INPUT_RESPONSE_SCHEMA,
          operation: view,
          dispatch: summary,
        }, requestId);
        return;
      }

      if (path.startsWith('/v1/operations/')) {
        if (method !== 'GET') throw routeNotFound(method, path);
        const rest = path.slice('/v1/operations/'.length);
        const isResult = rest.endsWith('/result');
        const raw = isResult ? rest.slice(0, -'/result'.length) : rest;
        if (raw === '' || raw.includes('/')) throw routeNotFound(method, path);
        let decoded: string;
        try { decoded = decodeURIComponent(raw); } catch {
          throw new AppError('E_VALIDATION', 'operation id is not valid URL encoding', { details: { reason: 'operation-id' } });
        }
        if (decoded.length === 0 || decoded.length > MAX_OPERATION_ID_CHARS) {
          throw new AppError('E_VALIDATION', 'operation id is outside its bounds', { details: { reason: 'operation-id' } });
        }
        context = authenticateRequest(config.api, {
          authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
          requestId,
          receivedAt: new Date(clock.now()).toISOString(),
        });
        const repo = host.e010.withPorts(portsForRequest(context));
        // The same repository read performs the actor/Space check; a result never bypasses it.
        const view = repo.readOperation(decoded);
        if (view.operationId !== decoded) {
          throw new AppError('E_INTERNAL', 'operation projection does not match the requested id');
        }
        operationId = decoded;
        if (isResult) {
          const read = config.resultDir === undefined
            ? { ok: false as const, reason: 'missing' as const }
            : readOperationResult(config.resultDir, decoded);
          const payload = operationResultPayload(view, read);
          status = payload.state === 'pending' ? 202 : 200;
          writeJson(response, status, payload, requestId);
          return;
        }
        status = 200;
        writeJson(response, status, { schemaVersion: OPERATION_RESPONSE_SCHEMA, operation: view }, requestId);
        return;
      }

      throw routeNotFound(method, path);
    } catch (cause) {
      const app = cause instanceof AppError ? cause : toAppError(cause);
      status = app.http;
      code = app.code;
      reason = typeof app.details?.reason === 'string' ? String(app.details.reason) : undefined;
      writeJson(response, status, { schemaVersion: ERROR_RESPONSE_SCHEMA, error: app.toJSON() }, requestId);
    } finally {
      record({
        at: new Date(clock.now()).toISOString(),
        requestId,
        method,
        path,
        status,
        ...(code === undefined ? {} : { code }),
        ...(context === undefined ? {} : { actorId: context.actor.id, credentialId: context.credentialId }),
        ...(operationId === undefined ? {} : { operationId }),
        ...(dispatch === undefined ? {} : { dispatch }),
        ...(reason === undefined ? {} : { reason }),
        durationMs: Date.now() - startedAt,
      });
    }
  };

  const dispatchAccepted = async (accepted: OperationView): Promise<DispatchSummary> => {
    if (dispatchTimeoutMs === 0) {
      return { mode: 'none', ran: false, timedOut: false, blocked: false, steps: [] };
    }
    if (accepted.receipt.state === 'rejected') {
      return { mode: 'inline', ran: false, timedOut: false, blocked: false, steps: ['rejected:no-effects'] };
    }
    const spaceId = accepted.spaceId;
    const running = gate.enqueue(spaceId, async (): Promise<{ report?: SpaceRunReport; error?: unknown }> => {
      try {
        return { report: await host.processSpace(spaceId) };
      } catch (error) {
        return { error };
      }
    });
    // The dispatch deadline is a transport timer, not a logical-clock observation. It must be
    // cancelled once the dispatch settles, otherwise it keeps the event loop alive for up to
    // dispatchTimeoutMs after the response (and delays graceful stop).
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      deadline = setTimeout(() => resolve({ timedOut: true as const }), dispatchTimeoutMs);
      (deadline as unknown as { unref?: () => void }).unref?.();
    });
    const raced = await Promise.race([
      running.then(value => ({ timedOut: false as const, ...value })),
      timeout,
    ]);
    if (deadline !== undefined) clearTimeout(deadline);
    if (raced.timedOut) {
      // The batch keeps running behind the gate; the caller is told the answer is not final.
      return { mode: 'inline', ran: true, timedOut: true, blocked: true, steps: ['dispatch:timeout'] };
    }
    if (raced.error !== undefined) {
      const app = raced.error instanceof AppError ? raced.error : toAppError(raced.error);
      return {
        mode: 'inline', ran: true, timedOut: false, blocked: true, steps: ['dispatch:error'],
        code: app.code, message: app.message,
      };
    }
    const report = raced.report;
    const mine = report?.operations.find(item => item.operationId === accepted.operationId);
    return {
      mode: 'inline', ran: true, timedOut: false, blocked: mine?.blocked ?? false, steps: mine?.steps ?? [],
    };
  };

  let boundPort = port;
  let boundHost = bindAddress;
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      const app = error instanceof AppError ? error : toAppError(error);
      try { writeJson(response, app.http, { schemaVersion: ERROR_RESPONSE_SCHEMA, error: app.toJSON() }, 'unknown'); } catch { /* connection gone */ }
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bindAddress, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new AppError('E_ENV_UNSUPPORTED', 'api server did not bind a TCP port');
  }
  boundPort = address.port;
  boundHost = address.address;
  const hostForUrl = boundHost.includes(':') ? `[${boundHost}]` : boundHost;

  return Object.freeze({
    schemaVersion: API_SERVER_SCHEMA,
    port: boundPort,
    baseUrl: `http://${hostForUrl}:${boundPort}`,
    bindAddress: boundHost,
    get records(): readonly ApiRequestRecord[] { return [...records]; },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error === undefined || error === null ? resolve() : reject(error)));
      });
    },
  });
}
