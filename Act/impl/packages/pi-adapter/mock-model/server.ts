/**
 * 本机 mock 模型端点（§6.6 / W1 最小实现）。
 *
 * 严格性：
 * - 只绑 127.0.0.1，端口 0 由系统分配；
 * - 只接受 `POST /v1/chat/completions` 且 `stream: true`；
 * - 脚本匹配键 = (systemPromptDigest, lastUserDigest, lastToolResultDigest)，全部按归一化文本求 sha256；
 * - 没有匹配脚本 → 400 E_VALIDATION，并写 mock-unmatched.jsonl；三个匹配键必须完整，禁止通配；
 * - 每次请求写 trace.jsonl：时间、路径、请求摘要、脚本键、命中项、分片数。
 */

import { appendFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Clock } from "../../contracts/clock.ts";
import { AppError, toAppError } from "../../contracts/errors.ts";
import { newUlid } from "../../contracts/ids.ts";
import { normalizeText, sha256Hex } from "../../contracts/text.ts";

export interface ScriptMatchKey {
  readonly systemPromptDigest: string;
  readonly lastUserDigest: string | null;
  readonly lastToolResultDigest: string | null;
}

export interface MockToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface MockScript {
  readonly id: string;
  readonly match: ScriptMatchKey;
  readonly text?: string;
  readonly toolCalls?: readonly MockToolCall[];
  /** 参数 JSON 的分片数量，默认 3；只有首片含 id/type/name，后续仅追加 arguments。 */
  readonly argumentChunks?: number;
  readonly finishReason?: "stop" | "tool_calls" | "length";
  readonly usage?: { readonly promptTokens: number; readonly completionTokens: number };
}

export interface TraceEntry {
  readonly requestId: string;
  readonly at: string;
  readonly method: string;
  readonly path: string;
  readonly model: string | null;
  readonly stream: boolean;
  readonly requestDigest: string;
  readonly keys: {
    readonly systemPromptDigest: string;
    readonly lastUserDigest: string | null;
    readonly lastToolResultDigest: string | null;
  };
  readonly matched: boolean;
  readonly scriptId: string | null;
  readonly chunks: number;
}

export interface MockServerOptions {
  readonly rootDir: string;
  readonly clock: Clock;
  readonly models?: readonly string[];
}

interface CompletionRequest {
  readonly model?: unknown;
  readonly stream?: unknown;
  readonly messages?: unknown;
  readonly stream_options?: { readonly include_usage?: unknown };
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function sameMatch(a: ScriptMatchKey, b: ScriptMatchKey): boolean {
  return a.systemPromptDigest === b.systemPromptDigest && a.lastUserDigest === b.lastUserDigest &&
    a.lastToolResultDigest === b.lastToolResultDigest;
}

export class MockModelServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly rootDir: string;
  readonly tracePath: string;
  readonly unmatchedPath: string;

  #server: Server;
  #clock: Clock;
  #scripts: MockScript[] = [];
  #models: readonly string[];
  #servedRequests = 0;
  #requestCount = 0;
  #closed = false;

  private constructor(server: Server, port: number, rootDir: string, clock: Clock, models: readonly string[]) {
    this.#server = server;
    this.port = port;
    this.#clock = clock;
    this.#models = models;
    this.rootDir = rootDir;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
    this.tracePath = join(rootDir, "trace.jsonl");
    this.unmatchedPath = join(rootDir, "mock-unmatched.jsonl");
  }

  static async start(options: MockServerOptions): Promise<MockModelServer> {
    const models = options.models ?? ["mock-router", "mock-worker"];
    await mkdir(options.rootDir, { recursive: true });
    // 先建空文件：即使零请求，证据路径也真实存在且内容为空（“0 次请求”本身是证据）。
    await appendFile(join(options.rootDir, "trace.jsonl"), Buffer.alloc(0));
    await appendFile(join(options.rootDir, "mock-unmatched.jsonl"), Buffer.alloc(0));
    let instance: MockModelServer | undefined;
    const server = createServer((request, response) => {
      if (instance === undefined) {
        response.writeHead(503).end();
        return;
      }
      instance.#handle(request, response).catch((error: unknown) => {
        if (!response.headersSent) {
          const failure = toAppError(error);
          response.writeHead(failure.http, { "content-type": "application/json; charset=utf-8" });
          response.end(JSON.stringify({ error: { type: "server_error", ...failure.toJSON() } }));
        } else {
          response.end();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("mock server did not bind a TCP port");
    instance = new MockModelServer(server, address.port, options.rootDir, options.clock, models);
    return instance;
  }

  get servedRequests(): number {
    return this.#servedRequests;
  }

  get requestCount(): number {
    return this.#requestCount;
  }

  get scripts(): readonly MockScript[] {
    return this.#scripts;
  }

  get portNumber(): number {
    return this.port;
  }

  /** 注册精确三元组；缺键、重复 id 或重复匹配条件一律拒绝。 */
  registerScript(script: MockScript): void {
    if (script.argumentChunks !== undefined && (!Number.isSafeInteger(script.argumentChunks) || script.argumentChunks < 2 || script.argumentChunks > 32)) {
      throw new AppError("E_VALIDATION", "argumentChunks must be an integer between 2 and 32");
    }
    const digest = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
    const nullableDigest = (value: unknown): boolean => value === null || digest(value);
    if (!script.match || !digest(script.match.systemPromptDigest) ||
        !nullableDigest(script.match.lastUserDigest) || !nullableDigest(script.match.lastToolResultDigest)) {
      throw new AppError("E_VALIDATION", `mock script ${script.id} would be a catch-all`, {
        details: { scriptId: script.id, reason: "catch-all-forbidden" },
      });
    }
    if (this.#scripts.some((existing) => existing.id === script.id)) {
      throw new AppError("E_VALIDATION", `duplicate mock script id: ${script.id}`, {
        details: { scriptId: script.id },
      });
    }
    if (this.#scripts.some((existing) => sameMatch(existing.match, script.match))) {
      throw new AppError("E_VALIDATION", `ambiguous mock match for script ${script.id}`);
    }
    this.#scripts.push({ ...script, match: Object.freeze({ ...script.match }) });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = request.url ?? "/";
    const path = url.split("?")[0] ?? "/";

    if (request.method === "GET" && path === "/health") {
      respondJson(response, 200, { ok: true, service: "superagentpi-mock", servedRequests: this.#servedRequests, requestCount: this.#requestCount });
      return;
    }

    if (request.method !== "POST" || path !== "/v1/chat/completions") {
      await this.#reject(response, 400, `unsupported route: ${request.method ?? "?"} ${path}`, {
        method: request.method ?? null,
        path,
        reason: "route",
      });
      return;
    }

    this.#requestCount += 1;
    const rawBody = await readBody(request);
    if (rawBody === null) {
      await this.#reject(response, 400, "request body too large", { reason: "body-too-large" });
      return;
    }

    let body: CompletionRequest;
    try {
      body = JSON.parse(rawBody.toString("utf8")) as CompletionRequest;
    } catch {
      await this.#reject(response, 400, "invalid JSON body", { reason: "json" });
      return;
    }

    if (body.stream !== true) {
      await this.#reject(response, 400, "only stream=true is supported", { reason: "stream" });
      return;
    }
    const model = typeof body.model === "string" ? body.model : null;
    if (model === null || !this.#models.includes(model)) {
      await this.#reject(response, 400, `unknown model: ${String(body.model)}`, { reason: "model", model });
      return;
    }

    const keys = extractKeys(body.messages);
    const requestDigest = sha256Hex(rawBody);
    const requestId = newUlid(this.#clock);
    const script = this.#match(keys);

    if (script === undefined) {
      const entry: TraceEntry = {
        requestId,
        at: new Date(this.#clock.now()).toISOString(),
        method: "POST",
        path,
        model,
        stream: true,
        requestDigest,
        keys,
        matched: false,
        scriptId: null,
        chunks: 0,
      };
      await appendJsonLine(this.tracePath, entry);
      await appendJsonLine(this.unmatchedPath, { ...entry, reason: "no-script" });
      await this.#reject(response, 400, "no mock script matched this request", { reason: "unmatched", keys });
      return;
    }

    const chunks = buildChunks({
      requestId,
      model,
      script,
      includeUsage: body.stream_options?.include_usage === true,
      nowMs: this.#clock.now(),
    });

    this.#servedRequests += 1;
    const entry: TraceEntry = {
      requestId,
      at: new Date(this.#clock.now()).toISOString(),
      method: "POST",
      path,
      model,
      stream: true,
      requestDigest,
      keys,
      matched: true,
      scriptId: script.id,
      chunks: chunks.length,
    };
    await appendJsonLine(this.tracePath, entry);

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    response.write("data: [DONE]\n\n");
    response.end();
  }

  #match(keys: TraceEntry["keys"]): MockScript | undefined {
    return this.#scripts.find((script) => sameMatch(script.match, keys));
  }

  async #reject(
    response: ServerResponse,
    status: number,
    message: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    if (response.headersSent) {
      response.end();
      return;
    }
    respondJson(response, status, {
      error: { type: "invalid_request_error", code: "E_VALIDATION", message, details },
    });
  }
}

function respondJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
  });
  response.end(body);
}

function readBody(request: IncomingMessage): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

async function appendJsonLine(path: string, value: unknown): Promise<void> {
  const line = JSON.stringify(value).replace(/\r/g, "") + "\n";
  await appendFile(path, Buffer.from(line, "utf8"));
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (part !== null && typeof part === "object") {
        const record = part as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

interface ChatMessageLike {
  readonly role?: unknown;
  readonly content?: unknown;
}

export function extractKeys(messages: unknown): TraceEntry["keys"] {
  const list = Array.isArray(messages) ? (messages as ChatMessageLike[]) : [];
  const systemParts: string[] = [];
  let lastUser: string | null = null;
  let lastTool: string | null = null;
  for (const message of list) {
    const role = typeof message.role === "string" ? message.role : "";
    if (role === "system" || role === "developer") systemParts.push(textOfContent(message.content));
    else if (role === "user") lastUser = normalizeText(textOfContent(message.content));
    else if (role === "tool") lastTool = normalizeText(textOfContent(message.content));
  }
  return {
    systemPromptDigest: sha256Hex(Buffer.from(normalizeText(systemParts.join("\n")), "utf8")),
    lastUserDigest: lastUser === null ? null : sha256Hex(Buffer.from(lastUser, "utf8")),
    lastToolResultDigest: lastTool === null ? null : sha256Hex(Buffer.from(lastTool, "utf8")),
  };
}

interface ChunkContext {
  readonly requestId: string;
  readonly model: string;
  readonly script: MockScript;
  readonly includeUsage: boolean;
  readonly nowMs: number;
}

function buildChunks(context: ChunkContext): Array<Record<string, unknown>> {
  const { requestId, model, script } = context;
  const id = `chatcmpl-${requestId}`;
  const created = Math.floor(context.nowMs / 1000);
  const chunks: Array<Record<string, unknown>> = [
    {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    },
  ];

  if (script.text !== undefined && script.text.length > 0) {
    const text = normalizeText(script.text);
    // 分两片发送，确保 Pi 的流式拼接路径被真实走过。
    const head = text.slice(0, Math.max(1, Math.ceil(text.length / 2)));
    const tail = text.slice(head.length);
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { content: head }, finish_reason: null }],
    });
    if (tail.length > 0) {
      chunks.push({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { content: tail }, finish_reason: null }],
      });
    }
  }

  if (script.toolCalls !== undefined && script.toolCalls.length > 0) {
    script.toolCalls.forEach((call, index) => {
      const json = JSON.stringify(call.arguments);
      const count = Math.min(script.argumentChunks ?? 3, json.length);
      for (let part = 0; part < count; part += 1) {
        const argumentsPart = json.slice(Math.floor(part * json.length / count), Math.floor((part + 1) * json.length / count));
        const toolDelta = part === 0 ?
          { index, id: `call_${requestId}_${index}`, type: "function", function: { name: call.name, arguments: argumentsPart } } :
          { index, function: { arguments: argumentsPart } };
        chunks.push({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                toolDelta,
              ],
            },
            finish_reason: null,
          },
        ],
      });
      }
    });
  }

  const finishReason = script.finishReason ?? (script.toolCalls && script.toolCalls.length > 0 ? "tool_calls" : "stop");
  chunks.push({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  });

  if (context.includeUsage) {
    const promptTokens = script.usage?.promptTokens ?? 1;
    const completionTokens = script.usage?.completionTokens ?? 1;
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    });
  }
  return chunks;
}

export function scriptKeyDigest(key: ScriptMatchKey): string {
  return sha256Hex(
    Buffer.from(
      JSON.stringify({
        systemPromptDigest: key.systemPromptDigest ?? null,
        lastUserDigest: key.lastUserDigest ?? null,
        lastToolResultDigest: key.lastToolResultDigest ?? null,
      }),
      "utf8",
    ),
  );
}
