/**
 * Loopback IPC for supervised runners. A pipe-based stdio channel is unavailable in this
 * sandbox (spawn with stdio 'pipe'/'ipc' is denied), so the host listens on 127.0.0.1 and the
 * child connects back with the per-start nonce. Frames are newline-delimited JSON.
 */
import { createServer, connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { AppError } from '../contracts/errors.ts';

export interface Frame {
  readonly type: string;
  readonly [key: string]: unknown;
}

const MAX_FRAME_BYTES = 2 * 1024 * 1024;

class FrameReader {
  #buffer = '';
  readonly #listeners: Array<(frame: Frame) => void> = [];
  #failure: string | null = null;
  readonly #failureListeners: Array<(reason: string) => void> = [];

  onFailure(listener: (reason: string) => void): void {
    this.#failureListeners.push(listener);
  }

  onFrame(listener: (frame: Frame) => void): void {
    this.#listeners.push(listener);
  }

  get failure(): string | null {
    return this.#failure;
  }

  /** A frame failure is terminal: the connection is unusable from that point on. */
  #fail(reason: string): void {
    if (this.#failure !== null) return;
    this.#failure = reason;
    this.#buffer = '';
    for (const listener of this.#failureListeners) listener(reason);
  }

  push(chunk: string): void {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_FRAME_BYTES) {
      this.#fail('frame-too-large');
      return;
    }
    for (;;) {
      const index = this.#buffer.indexOf('\n');
      if (index < 0) break;
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.#fail('frame-not-json');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
        this.#fail('frame-shape');
        return;
      }
      for (const listener of this.#listeners) listener(parsed as Frame);
    }
  }
}

export class HostConnection {
  readonly #socket: Socket;
  readonly #reader = new FrameReader();
  readonly #closeListeners: Array<() => void> = [];
  #closed = false;
  readonly remote: string;
  meta: Record<string, unknown> = {};

  constructor(socket: Socket) {
    this.#socket = socket;
    this.remote = `${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? 0}`;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.#reader.push(chunk));
    socket.on('error', () => this.close());
    socket.on('close', () => {
      if (!this.#closed) this.#closed = true;
      for (const listener of this.#closeListeners) listener();
    });
  }

  onFrame(listener: (frame: Frame) => void): void {
    this.#reader.onFrame(listener);
  }

  /** A malformed or oversized frame is terminal for this connection. */
  onFailure(listener: (reason: string) => void): void {
    this.#reader.onFailure(reason => {
      listener(reason);
      this.close();
    });
  }

  onClose(listener: () => void): void {
    this.#closeListeners.push(listener);
  }

  get closed(): boolean {
    return this.#closed || this.#socket.destroyed;
  }

  get failure(): string | null {
    return this.#reader.failure;
  }

  send(frame: Frame): void {
    if (this.closed) throw new AppError('E_CAPABILITY_UNAVAILABLE', 'IPC connection is closed', { details: { remote: this.remote } });
    this.#socket.write(JSON.stringify(frame) + '\n');
  }

  close(): void {
    this.#closed = true;
    this.#socket.destroy();
  }
}

export class HostIpc {
  readonly #server: Server;
  readonly #connections = new Set<HostConnection>();
  readonly #listeners: Array<(connection: HostConnection) => void> = [];
  readonly port: number;

  private constructor(server: Server, port: number) {
    this.#server = server;
    this.port = port;
    server.on('connection', socket => {
      const connection = new HostConnection(socket);
      this.#connections.add(connection);
      connection.onClose(() => this.#connections.delete(connection));
      for (const listener of this.#listeners) listener(connection);
    });
  }

  static async listen(): Promise<HostIpc> {
    return await new Promise<HostIpc>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address === null || typeof address === 'string') {
          server.close();
          reject(new Error('loopback listen returned no port'));
          return;
        }
        resolve(new HostIpc(server, address.port));
      });
    });
  }

  onConnection(listener: (connection: HostConnection) => void): void {
    this.#listeners.push(listener);
  }

  async close(): Promise<void> {
    for (const connection of this.#connections) connection.close();
    this.#connections.clear();
    await new Promise<void>(resolve => this.#server.close(() => resolve()));
  }
}

export class ChildConnection {
  readonly #socket: Socket;
  readonly #reader = new FrameReader();
  readonly #closeListeners: Array<() => void> = [];
  #closed = false;

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.#reader.push(chunk));
    socket.on('error', () => this.close());
    socket.on('close', () => {
      if (!this.#closed) this.#closed = true;
      for (const listener of this.#closeListeners) listener();
    });
  }

  onFrame(listener: (frame: Frame) => void): void {
    this.#reader.onFrame(listener);
  }

  /** A malformed or oversized frame is terminal for this connection. */
  onFailure(listener: (reason: string) => void): void {
    this.#reader.onFailure(reason => {
      listener(reason);
      this.close();
    });
  }

  onClose(listener: () => void): void {
    this.#closeListeners.push(listener);
  }

  get closed(): boolean {
    return this.#closed || this.#socket.destroyed;
  }

  send(frame: Frame): void {
    if (this.closed) return;
    this.#socket.write(JSON.stringify(frame) + '\n');
  }

  close(): void {
    this.#closed = true;
    this.#socket.destroy();
  }
}

export async function connectChild(port: number, timeoutMs = 15_000): Promise<ChildConnection> {
  return await new Promise<ChildConnection>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new AppError('E_IO_TRANSIENT', 'Child IPC connect timed out', { details: { port, timeoutMs } }));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(new ChildConnection(socket));
    });
    socket.once('error', error => {
      clearTimeout(timer);
      reject(new AppError('E_IO_TRANSIENT', 'Child IPC connect failed', { details: { port }, cause: error }));
    });
  });
}
