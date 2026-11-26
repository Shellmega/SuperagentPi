/** Loopback M0 gateway: identity only from capability headers; script engine is composed, not copied. */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Clock } from '../contracts/clock.ts';
import { AppError, toAppError } from '../contracts/errors.ts';
import { sha256Hex, stableJson } from '../contracts/text.ts';
import { validateRunStart } from './run-start.ts';
import type { RunStart } from './run-start.ts';
import { SseObservation } from './model-observation.ts';
import type { ModelObserver } from './model-observation.ts';

export interface ModelRequest { requestId: string; start: RunStart }
export interface ModelAuthorization {
  assertBound(start: RunStart): void;
  authorize(request: ModelRequest): void;
}
export interface RunCapability {
  baseUrl: string; headers: Record<string, string>; revoke(): void;
}
export interface GatewayPort { issue(start: RunStart): RunCapability }
export const CAPABILITY_TTL_MS = 300_000;
export interface CapabilityLease { runId: string; expiresAt: number }
interface Grant { start: RunStart; hash: string; expiresAt: number; revoked: boolean }
interface GatewayOptions { clock: Clock; rootDir: string; upstreamBaseUrl: string; authorization: ModelAuthorization; observer?: ModelObserver }
export interface GatewayTrace {
  at: string; requestId?: string; eventId?: string; runId?: string; capabilityHash?: string;
  phase: 'registered' | 'forwarded' | 'rejected' | 'renewed'; status?: number; code?: string; requestDigest?: string; expiresAt?: number;
}
export class ModelGateway implements GatewayPort {
  readonly #server: Server; readonly #clock: Clock; readonly #authorization: ModelAuthorization;
  readonly #upstream: string; readonly #grants = new Map<string, Grant>();
  readonly tracePath: string; readonly baseUrl: string;
  #registered = 0; #forwarded = 0;
  readonly #observer?: ModelObserver;
  private constructor(server: Server, port: number, options: GatewayOptions) {
    this.#server = server; this.#clock = options.clock; this.#authorization = options.authorization;
    this.#upstream = options.upstreamBaseUrl; this.tracePath = join(options.rootDir, 'gateway-trace.jsonl');
    this.#observer = options.observer;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
    mkdirSync(options.rootDir, { recursive: true }); appendFileSync(this.tracePath, '');
  }
  static async start(options: GatewayOptions): Promise<ModelGateway> {
    const url = new URL(options.upstreamBaseUrl);
    if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.username || url.password)
      throw new AppError('E_MODEL_CONFIG', 'M0 upstream must be literal loopback');
    let gateway: ModelGateway;
    const server = createServer((req, res) => {
      // A final boundary independent of the audit sink: no rejected handler promise escapes.
      void gateway.#handle(req, res).catch(() => gateway.#failResponse(res, 500, 'E_INTERNAL'));
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new AppError('E_MODEL_CONFIG', 'Gateway bind failed');
    gateway = new ModelGateway(server, address.port, options); return gateway;
  }
  get registeredRequests() { return this.#registered; }
  get forwardedRequests() { return this.#forwarded; }
  issue(input: RunStart): RunCapability {
    const start = validateRunStart(input);
    this.#authorization.assertBound(start); // Must precede models.json / SDK construction.
    if (this.#grants.has(start.runId)) throw new AppError('E_FORBIDDEN', 'Run capability already issued');
    const capability = randomBytes(32).toString('hex');
    const grant: Grant = { start, hash: sha256Hex(capability), expiresAt: this.#clock.now() + CAPABILITY_TTL_MS, revoked: false };
    this.#grants.set(start.runId, grant);
    return { baseUrl: this.baseUrl, headers: { 'x-pisa-run-id': start.runId, 'x-pisa-capability': capability },
      revoke: () => { grant.revoked = true; } };
  }
  /** Host-only lease renewal; deliberately absent from GatewayPort and RunCapability.
   * The host schedules this before expiry using its Clock/liveness policy. A request,
   * model output or possession of the HTTP token cannot renew its own authority.
   */
  renew(input: RunStart): CapabilityLease {
    const start = validateRunStart(input), grant = this.#grants.get(start.runId), now = this.#clock.now();
    if (!grant || grant.revoked || now >= grant.expiresAt) throw new AppError('E_UNAUTHENTICATED', 'Capability lease is no longer renewable');
    if (stableJson(start) !== stableJson(grant.start)) throw new AppError('E_FORBIDDEN', 'Renewal cannot change the run profile');
    this.#authorization.assertBound(grant.start);
    const expiresAt = now + CAPABILITY_TTL_MS;
    // Audit contains only the token hash. A failed audit write cannot silently extend the lease.
    this.#trace({ eventId: randomUUID(), runId: start.runId, capabilityHash: grant.hash, phase: 'renewed', expiresAt });
    grant.expiresAt = expiresAt;
    return { runId: start.runId, expiresAt };
  }
  #identify(request: IncomingMessage): Grant {
    const run = request.headers['x-pisa-run-id'], cap = request.headers['x-pisa-capability'];
    const grant = typeof run === 'string' ? this.#grants.get(run) : undefined;
    if (!grant || typeof cap !== 'string' || grant.revoked || this.#clock.now() >= grant.expiresAt ||
      !timingSafeEqual(Buffer.from(sha256Hex(cap)), Buffer.from(grant.hash)))
      throw new AppError('E_UNAUTHENTICATED', 'Invalid run capability');
    return grant;
  }
  #trace(entry: Omit<GatewayTrace, 'at'>) {
    appendFileSync(this.tracePath, JSON.stringify({ at: new Date(this.#clock.now()).toISOString(), ...entry }) + '\n');
  }
  #failResponse(response: ServerResponse, status: number, code: string): void {
    try {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code, message: code } }));
    } catch {
      // Socket teardown must not throw back into the request listener either.
      try { response.destroy(); } catch { /* No remaining response channel. */ }
    }
  }
  async #handle(request: IncomingMessage, response: ServerResponse) {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, service: 'superagentpi-mock' })); return;
    }
    const requestId = randomUUID();
    let grant: Grant | undefined;
    let observed = false, authorized = false;
    try {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') throw new AppError('E_VALIDATION', 'Unsupported route');
      grant = this.#identify(request);
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) throw new AppError('E_VALIDATION', 'Body too large');
        chunks.push(Buffer.from(chunk));
      }
      this.#identify(request); // Expiry / revocation may have happened while reading the body.
      const body = Buffer.concat(chunks);
      this.#authorization.authorize({ requestId, start: structuredClone(grant.start) });
      this.#observer?.start({ requestId, start: structuredClone(grant.start) }); authorized = true;
      this.#registered++;
      const summary = { requestId, runId: grant.start.runId, capabilityHash: grant.hash, requestDigest: sha256Hex(body) };
      this.#trace({ ...summary, phase: 'registered' });
      const upstream = await fetch(`${this.#upstream}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error',
      });
      this.#forwarded++;
      this.#trace({ ...summary, phase: 'forwarded', status: upstream.status });
      response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'x-pisa-request-id': requestId });
      const observation = new SseObservation();
      if (upstream.body) for await (const chunk of upstream.body) { observation.write(chunk); response.write(chunk); }
      this.#observer?.finish(observation.summary(requestId, grant.start.runId, upstream.status)); observed = true;
      response.end();
    } catch (cause) {
      const error = toAppError(cause);
      if (authorized && grant && !observed) {
        try { this.#observer?.finish({ requestId, runId: grant.start.runId, status: 0, complete: false, toolCallIds: [] }); }
        catch { /* A durable start remains on hold; never invent zero usage after accounting failure. */ }
      }
      try {
        this.#trace({ requestId, ...(grant ? { runId: grant.start.runId, capabilityHash: grant.hash } : {}), phase: 'rejected', code: error.code, status: error.http });
      } catch { /* Required success audit already failed closed; do not retry a broken sink. */ }
      this.#failResponse(response, error.http, error.code);
    }
  }
  async close() {
    for (const grant of this.#grants.values()) grant.revoked = true;
    await new Promise<void>((resolve, reject) => this.#server.close(error => error ? reject(error) : resolve()));
  }
}
