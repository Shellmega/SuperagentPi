/**
 * F1a runner-v2 start contract. Full Ajv validation of the frozen runner.v2 schema is
 * mandatory; the hand-written v1 interpreter is never reused here. Only the variants this
 * shard actually supervises are executable; everything else is rejected before any spawn.
 */
import { AppError } from '../contracts/errors.ts';
import { createE009Validator } from '../contracts/e009-validator.ts';
import { parseRunKey, runKeyId } from '../contracts/sql/e009-runkey.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';

export type RunnerProtocol = 'pisa.runner.v2';
export const RUNNER_PROTOCOL: RunnerProtocol = 'pisa.runner.v2';
export const CATALOG_PROFILE = 'm0.3.0-v9';

export interface CoreRouterStart {
  readonly protocol: RunnerProtocol;
  readonly runNamespace: 'core';
  readonly runId: string;
  readonly spaceId: string;
  readonly role: 'router';
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly historyMode: 'fresh';
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number };
  readonly binding: { readonly kind: 'router'; readonly batchId: string; readonly attemptId: string; readonly ownerEpoch: number };
  readonly budgetBinding: { readonly kind: 'service'; readonly activityId: string };
  readonly tools: readonly string[];
}

export interface ServiceStart {
  readonly protocol: RunnerProtocol;
  readonly runNamespace: 'service';
  readonly runId: string;
  readonly spaceId: string;
  readonly role: 'router' | 'advisor';
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly historyMode: 'fresh';
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number };
  readonly binding: {
    readonly kind: 'service';
    readonly activityId: string;
    readonly ownerEpoch: number;
    readonly activityKind: 'router_chat' | 'channel_observation' | 'design_consultation';
  };
  readonly budgetBinding: { readonly kind: 'service'; readonly activityId: string };
  readonly tools: readonly string[];
}

export interface CoreWorkerStart {
  readonly protocol: RunnerProtocol;
  readonly runNamespace: 'core';
  readonly runId: string;
  readonly spaceId: string;
  readonly role: 'worker';
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly historyMode: 'fresh';
  readonly taskId: string;
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number; readonly taskRevision: number };
  readonly binding: { readonly kind: 'assignment'; readonly assignmentId: string; readonly leaseEpoch: number };
  readonly budgetBinding: { readonly kind: 'task'; readonly taskId: string };
  readonly tools: readonly string[];
}

export type RunnerStart = CoreRouterStart | ServiceStart | CoreWorkerStart;

/** Role tool sets kept local to the supervisor so a child cannot widen its own allowlist. */
const ROLE_TOOLS_V2: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'core:router': ['router_batch_decide', 'task_get', 'thread_read', 'event_fetch', 'artifact_read'],
  'core:worker': ['task_get', 'task_report', 'thread_read', 'event_fetch', 'artifact_read', 'clarification_request'],
  'service:router': ['task_get', 'thread_read', 'event_fetch', 'artifact_read'],
  'service:advisor': ['task_get', 'thread_read', 'event_fetch', 'artifact_read'],
});

/**
 * F1c explicitly enables the already frozen Job tool subset for the fresh Worker only. The default
 * allowlist above is unchanged, and no other role or namespace may opt in.
 */
const F1C_WORKER_JOB_TOOLS = ['command_run', 'job_start', 'job_status', 'job_cancel'] as const;

let validator: ReturnType<typeof createE009Validator> | undefined;

function runnerValidator(): ReturnType<typeof createE009Validator> {
  validator ??= createE009Validator();
  return validator;
}

export function roleTools(start: RunnerStart, options: { readonly jobTools?: boolean } = {}): readonly string[] {
  const base = ROLE_TOOLS_V2[`${start.runNamespace}:${start.role}`] ?? [];
  if (options.jobTools === true && start.runNamespace === 'core' && start.role === 'worker') {
    return [...base, ...F1C_WORKER_JOB_TOOLS];
  }
  return base;
}

/**
 * Structural + profile gate. Order matters: the protocol/profile checks are separate
 * errors (409) and always run before the SDK is allowed to start.
 */
export function parseRunnerStart(value: unknown, options: { readonly enableWorker?: boolean; readonly jobTools?: boolean } = {}): RunnerStart {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('E_VALIDATION', 'Run start must be an object', { details: { reason: 'start-shape' } });
  }
  const record = value as Record<string, unknown>;
  if (record.protocol !== RUNNER_PROTOCOL) {
    throw new AppError('E_PROTOCOL_UNSUPPORTED', 'Runner protocol is not pisa.runner.v2', {
      details: { protocol: record.protocol ?? null, required: RUNNER_PROTOCOL, sdkStarted: false },
    });
  }
  if (record.runNamespace !== 'core' && record.runNamespace !== 'service') {
    throw new AppError('E_PROTOCOL_UNSUPPORTED', 'Run namespace must be core or service', {
      details: { runNamespace: record.runNamespace ?? null, sdkStarted: false },
    });
  }
  // F1b explicitly enables only the fresh Worker variant. Reviewer, fork and any other runner.v2
  // variant remain outside this supervisor and are refused before a spawn.
  const binding = record.binding as Record<string, unknown> | undefined;
  const coreRouter = record.runNamespace === 'core' && record.role === 'router' && binding?.kind === 'router';
  const coreWorker = options.enableWorker === true && record.runNamespace === 'core' && record.role === 'worker' && binding?.kind === 'assignment';
  const service = record.runNamespace === 'service' && (record.role === 'router' || record.role === 'advisor') && binding?.kind === 'service';
  const supported = (coreRouter || coreWorker || service) && record.historyMode === 'fresh';
  if (!supported) {
    throw new AppError('E_PROFILE_UNAVAILABLE', 'Run profile is not implemented by this supervisor', {
      details: {
        runNamespace: record.runNamespace, role: record.role ?? null, historyMode: record.historyMode ?? null,
        bindingKind: binding?.kind ?? null, sdkStarted: false,
      },
    });
  }
  runnerValidator().validateOrThrow('runner.v2', value);
  const start = structuredClone(value) as RunnerStart;
  if (start.runNamespace === 'core' && start.role === 'worker' && start.budgetBinding.taskId !== start.taskId) {
    throw new AppError('E_VALIDATION', 'Worker budget binding must name its own task', {
      details: { taskId: start.taskId, budgetTaskId: start.budgetBinding.taskId, sdkStarted: false },
    });
  }
  const allowed = roleTools(start, { jobTools: options.jobTools });
  if (start.tools.some(name => !allowed.includes(name))) {
    throw new AppError('E_TOOL_MANIFEST', 'Tool outside the role allowlist', {
      details: { role: start.role, tools: start.tools, allowed, sdkStarted: false },
    });
  }
  if (new Set(start.tools).size !== start.tools.length) {
    throw new AppError('E_TOOL_MANIFEST', 'Duplicate tool in the allowlist', { details: { tools: start.tools, sdkStarted: false } });
  }
  return start;
}

export function startRunKey(start: RunnerStart): RunKey {
  return parseRunKey({ runNamespace: start.runNamespace, runId: start.runId });
}

export function startKeyId(start: RunnerStart): string {
  return runKeyId(startRunKey(start));
}

/** Two runs may share a runId only when the namespace differs; the directory always encodes both. */
export function runDirectory(rootDir: string, key: RunKey): string {
  const parsed = parseRunKey(key);
  return `${rootDir}/runs/${parsed.runNamespace}/${parsed.runId}`;
}

export function assertRunDirectorySegment(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) {
    throw new AppError('E_PATH_INVALID', 'Invalid run directory identity', { details: { value } });
  }
}
