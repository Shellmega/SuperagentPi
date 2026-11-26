/**
 * Pi 启动接线（D4/D5/D6）。
 *
 * 顺序是硬约束：模型守卫 → createAgentSession → bindExtensions →
 * getActiveToolNames()/getCallableToolNames() 双集合断言 → 第一次 prompt。
 * 任一步失败都必须在模型请求数为 0 的状态下抛 E_MODEL_CONFIG / E_TOOL_MANIFEST。
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
type Model = NonNullable<AgentSession["model"]>;
import type { Clock } from "../contracts/clock.ts";
import { SystemClock } from "../contracts/clock.ts";
import { AppError } from "../contracts/errors.ts";
import { newUlid } from "../contracts/ids.ts";
import { MOCK_API_KEY, MOCK_MODEL_IDS, MOCK_PROVIDER_ID } from "../contracts/schema.ts";
import { ROLE_TOOLS, sameNameSet } from "../contracts/registry.ts";
import type { Role } from "../contracts/registry.ts";
import { normalizeText, sha256Hex, writeTextFile } from "../contracts/text.ts";
import type { MockModelServer } from "./mock-model/server.ts";
import { createToolDefinitions } from "./tools.ts";
import type { ToolAuditLog } from "./tool-audit.ts";

/** 必须清空的供应商变量（D6）。只清 API key 类，不动 AWS/代理等基础设施变量。 */
export const PROVIDER_ENV_VARS: readonly string[] = Object.freeze([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_ORG_ID",
  "AZURE_OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "CEREBRAS_API_KEY",
  "MOONSHOT_API_KEY",
  "MINIMAX_API_KEY",
  "ZAI_API_KEY",
  "HF_TOKEN",
]);

export interface ModelsJsonInput {
  readonly baseUrl: string;
  readonly models?: readonly string[];
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
}

/** 按 §6.6 写 runner 的 models.json（UTF-8 无 BOM + LF）。 */
export function buildModelsJson(input: ModelsJsonInput): Record<string, unknown> {
  const models = input.models ?? MOCK_MODEL_IDS;
  return {
    providers: {
      [MOCK_PROVIDER_ID]: {
        baseUrl: input.baseUrl,
        api: "openai-completions",
        apiKey: input.apiKey ?? MOCK_API_KEY,
        ...(input.headers ? { headers: input.headers } : {}),
        models: models.map((id) => ({ id })),
      },
    },
  };
}

export async function writeModelsJson(agentDir: string, input: ModelsJsonInput): Promise<string> {
  await mkdir(agentDir, { recursive: true });
  const path = join(agentDir, "models.json");
  await writeTextFile(path, JSON.stringify(buildModelsJson(input), null, 2) + "\n");
  return path;
}

export function clearProviderEnv(extra: Record<string, string | undefined> = {}): string[] {
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const cleared: string[] = [];
  for (const name of PROVIDER_ENV_VARS) {
    if (process.env[name] !== undefined) {
      delete process.env[name];
      cleared.push(name);
    }
  }
  return cleared;
}

export function assertProviderEnvCleared(): void {
  const leaked = PROVIDER_ENV_VARS.filter((name) => process.env[name] !== undefined);
  if (leaked.length > 0) {
    throw new AppError("E_MODEL_CONFIG", `provider env vars must be cleared: ${leaked.join(", ")}`, {
      details: { leaked },
    });
  }
}

/** 只认真正的回环字面量；localhost 因解析不确定被拒绝（D6 取更严口径）。 */
export function isLoopbackBaseUrl(baseUrl: string): { ok: boolean; host: string; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, host: "", reason: "unparseable" };
  }
  const host = parsed.hostname.toLowerCase();
  if (!["http:", "https:"].includes(parsed.protocol)) return { ok: false, host, reason: "unsupported-protocol" };
  if (host === "localhost") return { ok: false, host, reason: "localhost-is-dns" };
  if (host === "::1" || host === "[::1]") return { ok: true, host };
  if (/^127(\.\d{1,3}){3}$/.test(host)) return { ok: true, host };
  return { ok: false, host, reason: "not-loopback" };
}

export interface ModelGuardResult {
  readonly provider: string;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly host: string;
}

export function guardModel(model: Model): ModelGuardResult {
  if (model.provider !== MOCK_PROVIDER_ID) {
    throw new AppError("E_MODEL_CONFIG", `provider must be ${MOCK_PROVIDER_ID}, got ${model.provider}`, {
      details: { provider: model.provider, expectedProvider: MOCK_PROVIDER_ID },
    });
  }
  if (!MOCK_MODEL_IDS.includes(model.id)) {
    throw new AppError("E_MODEL_CONFIG", `model must be one of ${MOCK_MODEL_IDS.join(", ")}, got ${model.id}`, {
      details: { modelId: model.id, allowed: MOCK_MODEL_IDS },
    });
  }
  const loopback = isLoopbackBaseUrl(model.baseUrl);
  if (!loopback.ok) {
    throw new AppError("E_MODEL_CONFIG", `baseUrl must be loopback, got ${model.baseUrl} (${loopback.reason})`, {
      details: { baseUrl: model.baseUrl, host: loopback.host, reason: loopback.reason },
    });
  }
  return { provider: model.provider, modelId: model.id, baseUrl: model.baseUrl, host: loopback.host };
}

export interface StartSessionOptions {
  readonly role: Role;
  readonly cwd: string;
  readonly agentDir: string;
  readonly clock: Clock;
  readonly runId: string;
  readonly mockBaseUrl: string;
  readonly modelId?: string;
  /** 合法的任务级裁剪，必须是角色注册表的子集。 */
  readonly allowedToolNames?: readonly string[];
  /** 故障注入：先注入再清空供应商 env，用于 T03。 */
  readonly seedProviderEnv?: Record<string, string>;
  /** 故障注入：绕过 models.json 直接用这个 model 过守卫，用于 T03 provider/baseUrl 反例。 */
  readonly modelOverride?: Model;
  readonly audit?: ToolAuditLog;
  readonly toolDefinitionsOverride?: ReturnType<typeof createToolDefinitions>;
  readonly sessionManager?: SessionManager;
  readonly modelHeaders?: Record<string, string>;
  readonly enabledTools?: readonly string[];
}

export interface StartedSession {
  readonly session: AgentSession;
  readonly activeToolNames: readonly string[];
  readonly callableToolNames: readonly string[];
  readonly expectedToolNames: readonly string[];
  readonly guard: ModelGuardResult;
  readonly clearedEnv: readonly string[];
  readonly modelsJsonPath: string;
  readonly sessionId: string;
}

export async function startSession(options: StartSessionOptions): Promise<StartedSession> {
  const clearedEnv = clearProviderEnv(options.seedProviderEnv);
  assertProviderEnvCleared();

  const modelsJsonPath = await writeModelsJson(options.agentDir, { baseUrl: options.mockBaseUrl, headers: options.modelHeaders });
  const runtime = await ModelRuntime.create({
    modelsPath: modelsJsonPath,
    credentials: {
      async read() { return undefined; },
      async list() { return []; },
      async modify() { throw new Error("W1 mock credentials are read-only"); },
      async delete() { throw new Error("W1 mock credentials are read-only"); },
    },
    allowModelNetwork: false,
  });
  const configuredError = runtime.getError();
  if (configuredError !== undefined) {
    throw new AppError("E_MODEL_CONFIG", `models.json rejected: ${configuredError}`, {
      details: { modelsJsonPath },
    });
  }

  const resolved = runtime.getModel(MOCK_PROVIDER_ID, options.modelId ?? "mock-router") as Model | undefined;
  const model = options.modelOverride ?? resolved;
  if (model === undefined) {
    throw new AppError("E_MODEL_CONFIG", "no model resolved from models.json", {
      details: { provider: MOCK_PROVIDER_ID, modelId: options.modelId ?? "mock-router" },
    });
  }
  const guard = guardModel(model);

  const roleToolNames: readonly string[] = ROLE_TOOLS[options.role];
  const expectedToolNames: string[] = [...(options.enabledTools ?? options.allowedToolNames ?? roleToolNames)];
  const outsideRole = expectedToolNames.filter((name) => !roleToolNames.includes(name));
  if (outsideRole.length || new Set(expectedToolNames).size !== expectedToolNames.length) {
    throw new AppError("E_TOOL_MANIFEST", "allowlist must be a unique subset of role tools", {
      details: { reason: outsideRole.length ? "allowlist_outside_role" : "allowlist_duplicate", outsideRole, promptSent: false },
    });
  }
  const allowedToolNames = expectedToolNames;
  const customTools = options.toolDefinitionsOverride ?? createToolDefinitions({ clock: options.clock, audit: options.audit });
  // W1 只加载本进程显式注册的工具，不执行用户/项目目录中的扩展或设置。
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "You are a SuperAgentPi worker. Use only the tools supplied for your role.",
    appendSystemPrompt: [],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: options.agentDir,
    model,
    modelRuntime: runtime,
    resourceLoader,
    noTools: "all",
    tools: allowedToolNames,
    customTools,
    sessionManager: options.sessionManager ?? SessionManager.inMemory(options.cwd),
    settingsManager,
  });

  try {
    await session.bindExtensions({});
    if (!session.model) throw new AppError("E_MODEL_CONFIG", "no model after binding extensions");
    const boundGuard = guardModel(session.model);
    if (session.modelRuntime !== runtime || JSON.stringify(boundGuard) !== JSON.stringify(guard)) {
      throw new AppError("E_MODEL_CONFIG", "session model/runtime changed during startup");
    }
  } catch (error) {
    session.dispose();
    throw error;
  }

  const activeToolNames = session.getActiveToolNames();
  const callableToolNames = session.getCallableToolNames();
  const activeOk = sameNameSet(activeToolNames, expectedToolNames);
  const callableOk = sameNameSet(callableToolNames, expectedToolNames);
  if (!activeOk || !callableOk) {
    session.dispose();
    throw new AppError("E_TOOL_MANIFEST", "tool manifest assertion failed before first prompt", {
      details: {
        reason: [...activeToolNames, ...callableToolNames].some((name) => !roleToolNames.includes(name)) ?
          "unexpected_tool" : "runtime_set_mismatch",
        role: options.role,
        expected: expectedToolNames,
        active: activeToolNames,
        callable: callableToolNames,
        allowed: allowedToolNames,
        missingActive: expectedToolNames.filter((name) => !activeToolNames.includes(name)),
        extraActive: activeToolNames.filter((name) => !expectedToolNames.includes(name)),
        missingCallable: expectedToolNames.filter((name) => !callableToolNames.includes(name)),
        extraCallable: callableToolNames.filter((name) => !expectedToolNames.includes(name)),
        promptSent: false,
      },
    });
  }

  try {
    await probeMockHealth(guard.baseUrl, 2_000, options.clock);
  } catch (error) {
    session.dispose();
    throw error;
  }
  return {
    session,
    activeToolNames,
    callableToolNames,
    expectedToolNames,
    guard,
    clearedEnv,
    modelsJsonPath,
    sessionId: session.sessionId,
  };
}

/** 在我们自己的墙钟期限内完成探活，不依赖 Pi 的模型重试。 */
export async function probeMockHealth(baseUrl: string, timeoutMs = 2_000, clock: Clock = new SystemClock()): Promise<void> {
  if (!isLoopbackBaseUrl(baseUrl).ok || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new AppError("E_MODEL_CONFIG", "invalid mock health endpoint/deadline");
  }
  const requestAbort = new AbortController();
  const timerAbort = new AbortController();
  const healthUrl = new URL("/health", baseUrl).href;
  const timeout = clock.sleep(timeoutMs, timerAbort.signal).then(() => {
    requestAbort.abort();
    throw new AppError("E_MODEL_CONFIG", "mock health deadline exceeded", {
      details: { reason: "health_timeout", timeoutMs, healthUrl },
    });
  });
  try {
    await Promise.race([timeout, (async () => {
      const response = await fetch(healthUrl, { signal: requestAbort.signal, redirect: "error" });
      const body = await response.json() as { ok?: boolean; service?: string };
      if (!response.ok || body.ok !== true || body.service !== "superagentpi-mock") {
        throw new AppError("E_MODEL_CONFIG", "unexpected mock health response", {
          details: { reason: "health_response", healthUrl, status: response.status },
        });
      }
    })()]);
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw new AppError("E_MODEL_CONFIG", "mock health endpoint unreachable", {
      details: { reason: "health_unreachable", healthUrl, timeoutMs }, cause,
    });
  } finally {
    timerAbort.abort();
    requestAbort.abort();
  }
}

export interface PingResult {
  readonly text: string;
  readonly reply: string;
  readonly servedBefore: number;
  readonly servedAfter: number;
  readonly scriptId: string;
  readonly systemPromptDigest: string;
  readonly userDigest: string;
}

/**
 * D6 的启动 ping：脚本键由 session 的真实 system prompt + 固定文本算出，
 * 请求必须命中 mock，且 servedRequests 至少 +1；否则 E_MODEL_CONFIG。
 */
export async function pingThroughMock(
  session: AgentSession,
  mock: MockModelServer,
  clock: Clock,
  text = "ping",
  reply = "pong",
): Promise<PingResult> {
  const systemPromptDigest = sha256Hex(Buffer.from(normalizeText(session.systemPrompt), "utf8"));
  const userDigest = sha256Hex(Buffer.from(normalizeText(text), "utf8"));
  const scriptId = `ping-${newUlid(clock)}`;
  mock.registerScript({
    id: scriptId,
    match: { systemPromptDigest, lastUserDigest: userDigest, lastToolResultDigest: null },
    text: reply,
    usage: { promptTokens: 7, completionTokens: 2 },
  });
  const servedBefore = mock.servedRequests;
  await session.prompt(text);
  const servedAfter = mock.servedRequests;
  if (servedAfter <= servedBefore) {
    throw new AppError("E_MODEL_CONFIG", "startup ping did not reach the mock endpoint", {
      details: { servedBefore, servedAfter, scriptId },
    });
  }
  return { text, reply, servedBefore, servedAfter, scriptId, systemPromptDigest, userDigest };
}
