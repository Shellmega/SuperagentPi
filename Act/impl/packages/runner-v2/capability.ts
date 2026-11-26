/**
 * Per-run capability. The child receives a capability URL before its SDK is initialised so
 * models.json can be written, but the capability is not activated until the host has verified
 * OS identity, nonce, RunKey, protocol/profile, tool allowlist and the session header. Until
 * then every model request is refused locally and never reaches the upstream simulator.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { AppError } from '../contracts/errors.ts';

export interface CapabilityStats {
  readonly healthChecks: number;
  readonly refusedSends: number;
  readonly forwardedSends: number;
  readonly lastRefusalPath: string | null;
  readonly active: boolean;
  readonly revoked: boolean;
}

/**
 * The supervisor's view of a per-run capability. The F1a gateway below is one implementation;
 * a v2 accounting gateway is the other. `activate()` keeps its F1a meaning ("the host has
 * accepted this run's handshake") and is deliberately NOT a sending right by itself: an
 * implementation may keep its own stricter gate, which is why `modelHeaders` exists — a gateway
 * that authenticates the child per run can hand the child a token here.
 */
export interface CapabilityPort {
  readonly baseUrl: string;
  /** Extra headers the child must send with every model request. Empty for the F1a gateway. */
  readonly modelHeaders: Readonly<Record<string, string>>;
  activate(): void;
  revoke(): void;
  stats(): CapabilityStats;
  close(): Promise<void>;
}

const EMPTY_HEADERS: Readonly<Record<string, string>> = Object.freeze({});

export class CapabilityGateway implements CapabilityPort {
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #upstreamBaseUrl: string;
  readonly port: number;
  #active = false;
  #revoked = false;
  #healthChecks = 0;
  #refusedSends = 0;
  #forwardedSends = 0;
  #lastRefusalPath: string | null = null;

  private constructor(server: Server, port: number, upstreamBaseUrl: string) {
    this.#server = server;
    this.port = port;
    this.#upstreamBaseUrl = upstreamBaseUrl;
    server.on('connection', socket => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
  }

  static async create(options: { upstreamBaseUrl: string }): Promise<CapabilityGateway> {
    return await new Promise<CapabilityGateway>((resolve, reject) => {
      let gateway: CapabilityGateway | undefined;
      const server = createServer((request, response) => {
        if (gateway === undefined) { response.writeHead(503).end(); return; }
        gateway.#handle(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(500);
          response.end();
        });
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address === null || typeof address === 'string') {
          server.close();
          reject(new Error('capability gateway returned no port'));
          return;
        }
        gateway = new CapabilityGateway(server, address.port, options.upstreamBaseUrl);
        resolve(gateway);
      });
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  /** The loopback URL is the F1a capability; there is no per-run token on this path. */
  get modelHeaders(): Readonly<Record<string, string>> {
    return EMPTY_HEADERS;
  }

  get active(): boolean {
    return this.#active && !this.#revoked;
  }

  get revoked(): boolean {
    return this.#revoked;
  }

  activate(): void {
    if (this.#revoked) throw new AppError('E_CAPABILITY_UNAVAILABLE', 'Capability was revoked and cannot be reactivated');
    this.#active = true;
  }

  revoke(): void {
    this.#revoked = true;
    this.#active = false;
  }

  stats(): CapabilityStats {
    return {
      healthChecks: this.#healthChecks,
      refusedSends: this.#refusedSends,
      forwardedSends: this.#forwardedSends,
      lastRefusalPath: this.#lastRefusalPath,
      active: this.active,
      revoked: this.#revoked,
    };
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    await new Promise<void>(resolve => this.#server.close(() => resolve()));
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = request.url ?? '/';
    if (url === '/health' || url === '/v1/health') {
      this.#healthChecks += 1;
      // Health is explicitly not a model request and produces no ready proof.
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, service: 'superagentpi-mock', capability: this.active ? 'active' : 'inactive' }));
      return;
    }
    const body = await drainBody(request);
    if (!this.active) {
      this.#refusedSends += 1;
      this.#lastRefusalPath = url;
      response.writeHead(409, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        error: { code: 'E_CAPABILITY_UNAVAILABLE', message: 'capability is not activated for this run', path: url, bodyBytes: body.length },
      }));
      return;
    }
    this.#forwardedSends += 1;
    const target = new URL(this.#upstreamBaseUrl + url.replace(/^\/v1/, ''));
    const upstream = await fetch(target, {
      method: request.method ?? 'POST',
      headers: { 'content-type': request.headers['content-type'] ?? 'application/json' },
      ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
    });
    const bytes = await upstream.arrayBuffer();
    response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    response.end(Buffer.from(bytes));
  }
}

async function drainBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    if (bytes > 4 * 1024 * 1024) break;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}
