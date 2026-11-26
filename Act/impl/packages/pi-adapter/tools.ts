/**
 * 工具定义表（D4）：名称集合必须与 contracts/registry.ts 的 ROLE_TOOLS 完全一致。
 * W1 只做“注册 + 断言 + 审计”，execute 是桩，不执行任何真实副作用（不做真实执行器）。
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
// pi-coding-agent 的根入口没有 Type；从显式声明并固定版本的 pi-ai 导入。
import { Type } from "@earendil-works/pi-ai";
import type { Clock } from "../contracts/clock.ts";
import { AppError } from "../contracts/errors.ts";
import { ALL_TOOL_NAMES, duplicateNames, sameNameSet, TOOL_COUNT } from "../contracts/registry.ts";
import type { ToolAuditLog } from "./tool-audit.ts";

type ToolMap = Record<string, ToolDefinition<any, unknown, any>>;

const str = (description: string) => Type.String({ description });
const optStr = (description: string) => Type.Optional(Type.String({ description }));

/**
 * 17 个工具的最小参数 schema。字段只求“形状可校验”，业务校验属于 W2+。
 * 这里刻意保持 direct exposure（默认值），不启用 codemode / deferred。
 */
function buildToolMap(): ToolMap {
  return {
    router_batch_decide: defineTool({
      name: "router_batch_decide",
      label: "Router batch decide",
      description: "Submit decisions for one router batch attempt.",
      parameters: Type.Object({
        batchId: str("router batch id"),
        attemptId: str("batch attempt id"),
        decisions: Type.Array(
          Type.Object({
            triggerId: str("trigger id"),
            outcome: str("accepted | rejected | deferred"),
            reasons: Type.Optional(Type.Array(Type.String())),
          }),
        ),
      }),
      execute: async () => stub("router_batch_decide"),
    }),
    task_get: defineTool({
      name: "task_get",
      label: "Task get",
      description: "Read one task projection.",
      parameters: Type.Object({ taskId: str("task id") }),
      execute: async () => stub("task_get"),
    }),
    thread_read: defineTool({
      name: "thread_read",
      label: "Thread read",
      description: "Read a thread transcript.",
      parameters: Type.Object({ threadId: str("thread id") }),
      execute: async () => stub("thread_read"),
    }),
    event_fetch: defineTool({
      name: "event_fetch",
      label: "Event fetch",
      description: "Fetch events for a thread after a sequence.",
      parameters: Type.Object({ threadId: str("thread id"), afterSequence: Type.Optional(Type.Number()) }),
      execute: async () => stub("event_fetch"),
    }),
    artifact_read: defineTool({
      name: "artifact_read",
      label: "Artifact read",
      description: "Read an artifact version (token-budgeted).",
      parameters: Type.Object({ artifactId: str("artifact id"), version: Type.Optional(Type.Number()) }),
      execute: async () => stub("artifact_read"),
    }),
    task_propose: defineTool({
      name: "task_propose",
      label: "Task propose",
      description: "Propose one task bound to an admission context.",
      parameters: Type.Object({
        admissionContextId: str("admission context id"),
        objective: str("objective"),
        requirementIds: Type.Array(Type.String()),
        inputRefs: Type.Array(Type.String()),
      }),
      execute: async () => stub("task_propose"),
    }),
    task_report: defineTool({
      name: "task_report",
      label: "Task report",
      description: "Report progress or completion for a task.",
      parameters: Type.Object({ taskId: str("task id"), report: str("report text") }),
      execute: async () => stub("task_report"),
    }),
    task_message: defineTool({
      name: "task_message",
      label: "Task message",
      description: "Send a message on a task thread.",
      parameters: Type.Object({ taskId: str("task id"), message: str("message text") }),
      execute: async () => stub("task_message"),
    }),
    workspace_read: defineTool({
      name: "workspace_read",
      label: "Workspace read",
      description: "Read a file from the run workspace. Full-text mode for own drafts.",
      parameters: Type.Object({ path: str("workspace-relative path"), fullText: Type.Optional(Type.Boolean()) }),
      execute: async () => stub("workspace_read"),
    }),
    workspace_write: defineTool({
      name: "workspace_write",
      label: "Workspace write",
      description: "Write a file inside the run workspace.",
      parameters: Type.Object({ path: str("workspace-relative path"), content: str("content") }),
      execute: async () => stub("workspace_write"),
    }),
    command_run: defineTool({
      name: "command_run",
      label: "Command run",
      description: "Run a command through the (future) executor. Stubbed in M0.",
      parameters: Type.Object({ command: str("command line"), cwd: optStr("working directory") }),
      execute: async () => stub("command_run"),
    }),
    job_start: defineTool({
      name: "job_start",
      label: "Job start",
      description: "Start a long-running job through the executor.",
      parameters: Type.Object({ command: str("command line") }),
      execute: async () => stub("job_start"),
    }),
    job_status: defineTool({
      name: "job_status",
      label: "Job status",
      description: "Read job status.",
      parameters: Type.Object({ jobId: str("job id") }),
      execute: async () => stub("job_status"),
    }),
    job_cancel: defineTool({
      name: "job_cancel",
      label: "Job cancel",
      description: "Request cancellation of a job.",
      parameters: Type.Object({ jobId: str("job id") }),
      execute: async () => stub("job_cancel"),
    }),
    artifact_publish_candidate: defineTool({
      name: "artifact_publish_candidate",
      label: "Artifact publish candidate",
      description: "Publish a candidate artifact version.",
      parameters: Type.Object({ name: str("artifact name"), digest: str("sha256 digest") }),
      execute: async () => stub("artifact_publish_candidate"),
    }),
    clarification_request: defineTool({
      name: "clarification_request",
      label: "Clarification request",
      description: "Ask the user a clarification question.",
      parameters: Type.Object({ question: str("question"), threadId: optStr("thread id") }),
      execute: async () => stub("clarification_request"),
    }),
    review_submit: defineTool({
      name: "review_submit",
      label: "Review submit",
      description: "Submit an independent review record.",
      parameters: Type.Object({
        taskId: str("task id"),
        verdict: str("accept | reject"),
        reasons: Type.Array(Type.String()),
      }),
      execute: async () => stub("review_submit"),
    }),
  };
}

function stub(name: string): { content: Array<{ type: "text"; text: string }>; details: { stub: true } } {
  return { content: [{ type: "text", text: `stub:${name}` }], details: { stub: true } };
}

const BASE_TOOL_MAP = buildToolMap();

export interface ToolFactoryOptions {
  readonly clock: Clock;
  readonly audit?: ToolAuditLog;
  /** 只注册名单内的这些工具；默认全量 17 项。 */
  readonly only?: readonly string[];
  /** W3: host implementations only; missing entries can never fall back to W1 stubs. */
  readonly implementedOnly?: boolean;
  readonly implementations?: Readonly<ToolMap>;
}

/**
 * 生成 customTools。定义表必须与注册表逐一对应：
 * - 多一项（名单外的工具）→ E_TOOL_MANIFEST；
 * - 少一项（定义缺失）→ E_TOOL_MANIFEST。
 */
export function createToolDefinitions(options: ToolFactoryOptions): ToolDefinition<any, unknown, any>[] {
  const defined = Object.keys(BASE_TOOL_MAP);
  const duplicates = duplicateNames(defined);
  if (duplicates.length > 0) {
    throw new AppError("E_TOOL_MANIFEST", `duplicate tool definitions: ${duplicates.join(", ")}`, {
      details: { duplicates },
    });
  }
  if (!sameNameSet(defined, ALL_TOOL_NAMES) || defined.length !== TOOL_COUNT) {
    throw new AppError("E_TOOL_MANIFEST", "tool definition table does not match ROLE_TOOLS", {
      details: {
        missing: ALL_TOOL_NAMES.filter((name) => !defined.includes(name)),
        extra: defined.filter((name) => !(ALL_TOOL_NAMES as string[]).includes(name)),
      },
    });
  }
  const selected = options.only ?? (options.implementedOnly ? Object.keys(options.implementations ?? {}) : [...ALL_TOOL_NAMES]);
  const definitions: ToolDefinition<any, unknown, any>[] = [];
  for (const name of selected) {
    const definition = options.implementedOnly ? options.implementations?.[name] : BASE_TOOL_MAP[name];
    if (definition === undefined || definition.name !== name || !(ALL_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new AppError("E_TOOL_MANIFEST", `no definition for registered tool: ${name}`, { details: { name } });
    }
    // Real implementations own their outcome audit; W1's stub verdict remains unchanged.
    definitions.push(options.implementedOnly ? definition : withAudit(definition, name, options));
  }
  return definitions;
}

function withAudit(
  definition: ToolDefinition<any, unknown, any>,
  name: string,
  options: ToolFactoryOptions,
): ToolDefinition<any, unknown, any> {
  const original = definition.execute;
  return {
    ...definition,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      options.audit?.record(name, params, "stub");
      return original(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}

export function toolDefinitionNames(definitions: readonly ToolDefinition<any, unknown, any>[]): string[] {
  return definitions.map((definition) => definition.name);
}
