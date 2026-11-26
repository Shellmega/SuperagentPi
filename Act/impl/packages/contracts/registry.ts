/**
 * 角色工具注册表（D4 / §6.4）。单一来源：同一份名单同时生成 customTools 与 tools。
 * 逐项名称，不用通配符、不用 `+name` 增量——名单之外的工具一律不得出现。
 */

export const ROLE_TOOLS = {
  router: ["router_batch_decide", "task_get", "thread_read", "event_fetch", "artifact_read"],
  worker: [
    "task_get",
    "task_propose",
    "task_report",
    "task_message",
    "thread_read",
    "event_fetch",
    "artifact_read",
    "workspace_read",
    "workspace_write",
    "command_run",
    "job_start",
    "job_status",
    "job_cancel",
    "artifact_publish_candidate",
    "clarification_request",
  ],
  reviewer: ["task_get", "thread_read", "event_fetch", "artifact_read", "review_submit", "task_report"],
} as const;

export type Role = keyof typeof ROLE_TOOLS;
export type ToolName = (typeof ROLE_TOOLS)[Role][number];

export const ROLES: readonly Role[] = ["router", "worker", "reviewer"];

/** 三个角色名单的并集（17 项），用于校验定义表完整、且无多余项。 */
export const ALL_TOOL_NAMES: readonly ToolName[] = Object.freeze(
  [...new Set(ROLES.flatMap((role) => ROLE_TOOLS[role]))].sort(),
) as readonly ToolName[];

export const TOOL_COUNT = ALL_TOOL_NAMES.length;

export function toolsForRole(role: Role): readonly ToolName[] {
  return ROLE_TOOLS[role];
}

/** 集合相等（顺序无关）。 */
export function sameNameSet(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  const left = [...actual].sort();
  const right = [...expected].sort();
  return left.every((name, index) => name === right[index]);
}

export function duplicateNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates];
}
