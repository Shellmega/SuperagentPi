/**
 * API v2 loopback client (D5) — a real HTTP client for `POST /v1/inputs` and
 * `GET /v1/operations/:id`.
 *
 * It owns no database, no clock and no model: every call is one HTTP request over the loopback
 * socket. The answer is validated against the frozen `operation.v2` contract before it is returned,
 * and failures keep the server's `AppError` code/status (`ApiClientError` extends `AppError`), so a
 * CLI can distinguish auth (401), permission (403), not-found/cross-actor (404), idempotency
 * conflict (409) and transient transport (503) without string matching.
 *
 * No automatic retries: the caller decides, using `retryable`.
 */
import { AppError } from '../contracts/errors.ts';
import type { ErrorCode } from '../contracts/errors.ts';
import { createE009Validator } from '../contracts/e009-validator.ts';
import type { OperationView } from '../contracts/sql/e010-repository.ts';

/** Mirrors the server's response envelopes; the dev probe asserts both sides agree. */
export const CLIENT_SUBMIT_RESPONSE_SCHEMA = 'pisa.api.submit-input.v1';
export const CLIENT_OPERATION_RESPONSE_SCHEMA = 'pisa.api.operation.v1';
export const CLIENT_OPERATION_RESULT_SCHEMA = 'pisa.operation-result.v1';
export const CLIENT_ERROR_RESPONSE_SCHEMA = 'pisa.api.error.v1';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OPERATION_ID_CHARS = 128;

export interface ApiClientOptions {
  /** Loopback base URL, e.g. `http://127.0.0.1:43210`. Never contains a credential. */
  readonly baseUrl: string;
  /** Bearer credential from trusted local configuration. Held in memory, never logged. */
  readonly token: string;
  readonly timeoutMs?: number;
  /** Optional `Origin` header (only needed for browser-shaped clients). */
  readonly origin?: string;
}

export interface ApiDispatchSummary {
  readonly mode: 'inline' | 'none';
  readonly ran: boolean;
  readonly timedOut: boolean;
  readonly blocked: boolean;
  readonly steps: readonly string[];
  readonly code?: string;
  readonly message?: string;
}

export interface SubmitInputResult {
  readonly status: number;
  readonly operation: OperationView;
  readonly dispatch: ApiDispatchSummary;
}

export interface ReadOperationResult {
  readonly status: number;
  readonly operation: OperationView;
}

/** Server/protocol answer that is not a business error (transport, malformed body, bad schema). */
export class ApiClientError extends AppError {
  readonly status: number;
  readonly transport: boolean;
  /** What the server said about retryability, when it said anything. */
  readonly serverRetryable: boolean | undefined;

  constructor(input: {
    readonly code: ErrorCode;
    readonly message: string;
    readonly status: number;
    readonly retryable?: boolean;
    readonly details?: Record<string, unknown>;
    readonly transport?: boolean;
    readonly cause?: unknown;
  }) {
    super(input.code, input.message, {
      ...(input.details === undefined ? {} : { details: input.details }),
      ...(input.cause === undefined ? {} : { cause: input.cause }),
    });
    this.name = 'ApiClientError';
    this.status = input.status;
    this.transport = input.transport === true;
    this.serverRetryable = input.retryable;
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(), name: this.name, status: this.status, transport: this.transport,
      ...(this.serverRetryable === undefined ? {} : { serverRetryable: this.serverRetryable }),
    };
  }
}

function isLoopbackClientHost(hostname: string): boolean {
  if (hostname === '::1' || hostname === '[::1]' || hostname === 'localhost') return true;
  return /^127(\.\d{1,3}){3}$/.test(hostname);
}

function parseBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('E_ENV_UNSUPPORTED', 'api client baseUrl is not a URL', { details: { reason: 'base-url' } });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api client baseUrl must be http(s)', { details: { reason: 'base-url' } });
  }
  if (!isLoopbackClientHost(url.hostname.toLowerCase())) {
    throw new AppError('E_ENV_UNSUPPORTED', 'api client baseUrl must be loopback', { details: { reason: 'base-url' } });
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new AppError('E_ENV_UNSUPPORTED', 'api client baseUrl must be a bare loopback origin', { details: { reason: 'base-url' } });
  }
  return url;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiClientError({ code: 'E_INTERNAL', message: `api response is not an object (${label})`, status: 0 });
  }
  return value as Record<string, unknown>;
}

function boundedOperationId(operationId: unknown): string {
  if (typeof operationId !== 'string' || operationId.length === 0 || operationId.length > MAX_OPERATION_ID_CHARS || operationId.includes('/')) {
    throw new AppError('E_VALIDATION', 'operationId must be a bounded non-empty string', {
      details: { reason: 'operationId' },
    });
  }
  return operationId;
}

export class ApiClient {
  readonly baseUrl: string;
  readonly #origin: string;
  readonly #url: URL;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #validator = createE009Validator();

  constructor(options: ApiClientOptions) {
    this.#url = parseBaseUrl(options.baseUrl);
    this.baseUrl = this.#url.origin;
    if (typeof options.token !== 'string' || options.token.length === 0) {
      throw new AppError('E_ENV_UNSUPPORTED', 'api client needs a credential token', { details: { reason: 'token' } });
    }
    this.#token = options.token;
    this.#origin = options.origin ?? '';
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new AppError('E_ENV_UNSUPPORTED', 'api client timeoutMs must be a positive integer', { details: { reason: 'timeout' } });
    }
    this.#timeoutMs = timeoutMs;
  }

  async submitInput(input: unknown): Promise<SubmitInputResult> {
    const { status, body } = await this.#readJsonWithStatus('POST', '/v1/inputs', input);
    const envelope = asRecord(body, 'submit-input');
    if (envelope.schemaVersion !== CLIENT_SUBMIT_RESPONSE_SCHEMA) {
      throw new ApiClientError({ code: 'E_INTERNAL', message: 'api submit response has an unknown schema', status });
    }
    const operation = this.#operation(envelope.operation, status);
    const dispatch = envelope.dispatch === undefined
      ? { mode: 'none' as const, ran: false, timedOut: false, blocked: false, steps: [] }
      : this.#dispatch(envelope.dispatch, status);
    return { status, operation, dispatch };
  }

  async readOperation(operationId: string): Promise<ReadOperationResult> {
    const id = boundedOperationId(operationId);
    const { status, body } = await this.#readJsonWithStatus('GET', `/v1/operations/${encodeURIComponent(id)}`);
    const envelope = asRecord(body, 'operation');
    if (envelope.schemaVersion !== CLIENT_OPERATION_RESPONSE_SCHEMA) {
      throw new ApiClientError({ code: 'E_INTERNAL', message: 'api operation response has an unknown schema', status });
    }
    const operation = this.#operation(envelope.operation, status);
    if (operation.operationId !== id) {
      throw new ApiClientError({
        code: 'E_INTERNAL', message: 'api returned a different operation than the one requested', status,
        details: { requested: id, returned: operation.operationId },
      });
    }
    return { status, operation };
  }

  /** Read-only user-visible result; pending/missing/unavailable are understandable 202/200 states. */
  async readOperationResult(operationId: string): Promise<{ readonly status: number; readonly result: Record<string, unknown> }> {
    const id = boundedOperationId(operationId);
    const { status, body } = await this.#readJsonWithStatus('GET', `/v1/operations/${encodeURIComponent(id)}/result`);
    const result = asRecord(body, 'operation-result');
    if (result.schemaVersion !== CLIENT_OPERATION_RESULT_SCHEMA) {
      throw new ApiClientError({ code: 'E_INTERNAL', message: 'api result response has an unknown schema', status });
    }
    if (result.operationId !== undefined && result.operationId !== id) {
      throw new ApiClientError({ code: 'E_INTERNAL', message: 'api returned a result for another operation', status });
    }
    return { status, result };
  }

  /** Symmetry for composition roots; the client holds no socket of its own. */
  async close(): Promise<void> { /* fetch keeps no persistent handle */ }

  #operation(value: unknown, status: number): OperationView {
    const operation = asRecord(value, 'operation.v2');
    const validation = this.#validator.validate('operation.v2', operation);
    if (!validation.valid) {
      throw new ApiClientError({
        code: 'E_INTERNAL', message: 'api operation does not satisfy the pisa.operation.v2 contract', status,
        details: { errors: validation.errors },
      });
    }
    return operation as unknown as OperationView;
  }

  #dispatch(value: unknown, status: number): ApiDispatchSummary {
    const dispatch = asRecord(value, 'dispatch');
    return {
      mode: dispatch.mode === 'none' ? 'none' : 'inline',
      ran: dispatch.ran === true,
      timedOut: dispatch.timedOut === true,
      blocked: dispatch.blocked === true,
      steps: Array.isArray(dispatch.steps) ? dispatch.steps.map(step => String(step)) : [],
      ...(typeof dispatch.code === 'string' ? { code: dispatch.code } : {}),
      ...(typeof dispatch.message === 'string' ? { message: dispatch.message } : {}),
    };
  }

  async #readJsonWithStatus(
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${this.#token}`,
    };
    if (this.#origin !== '') headers.origin = this.#origin;
    let body: string | undefined;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(payload);
    }
    let response: Response;
    try {
      response = await fetch(new URL(path, this.#url), {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (cause) {
      const name = (cause as { name?: string } | null)?.name ?? '';
      throw new ApiClientError({
        code: 'E_CHANNEL_TRANSPORT',
        message: name === 'TimeoutError' ? 'api request timed out' : 'api transport failed',
        status: 0,
        retryable: true,
        transport: true,
        details: { reason: name === 'TimeoutError' ? 'timeout' : 'transport', method, path },
        ...(cause === undefined ? {} : { cause }),
      });
    }
    const text = await response.text();
    let parsed: unknown;
    if (text !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new ApiClientError({
          code: 'E_INTERNAL', message: 'api response body is not JSON', status: response.status, details: { method, path },
        });
      }
    }
    if (!response.ok) throw this.#serverError(parsed, response.status, { method, path });
    if (parsed === undefined) {
      throw new ApiClientError({ code: 'E_INTERNAL', message: 'api response body is empty', status: response.status });
    }
    return { status: response.status, body: parsed };
  }

  #serverError(body: unknown, status: number, request: { method: string; path: string }): ApiClientError {
    const envelope = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {};
    const error = envelope.schemaVersion === CLIENT_ERROR_RESPONSE_SCHEMA && envelope.error !== null && typeof envelope.error === 'object'
      ? envelope.error as Record<string, unknown>
      : {};
    const code = typeof error.code === 'string' ? error.code as ErrorCode : 'E_INTERNAL';
    const message = typeof error.message === 'string' ? error.message : `api request failed with HTTP ${status}`;
    const retryable = error.retryable === true;
    return new ApiClientError({
      code,
      message,
      status,
      retryable,
      details: {
        ...(error.details !== null && typeof error.details === 'object' ? error.details as Record<string, unknown> : {}),
        method: request.method,
        path: request.path,
      },
    });
  }
}
