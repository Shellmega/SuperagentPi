/**
 * 测试路径与环境常量。运行根固定为 Act/run（D1 开发期 PI_SA_ROOT），
 * 证据文件写 Act/run/evidence，步骤汇总写 Act/step-<id>.json。
 */

import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tempDirs = new Set<string>();
/** 注册本进程创建的临时目录；进程退出时统一删除，避免 run/tmp 无界增长。 */
export function registerTempDir(dir: string): string {
  tempDirs.add(dir);
  return dir;
}
process.once("exit", () => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  }
});

const HERE = dirname(fileURLToPath(import.meta.url));

/** Act/impl */
export const IMPL_ROOT = resolve(HERE, "..", "..");
/** Act */
export const ACT_ROOT = resolve(IMPL_ROOT, "..");
/** Act/run —— 开发期运行根 */
export const BASE_RUN_ROOT = resolve(ACT_ROOT, "run");
const suiteId = process.env.PI_SA_SUITE_ID;
if (suiteId && !/^[0-9a-f-]{36}$/.test(suiteId)) throw new Error("invalid suite id");
export const RUN_ROOT = suiteId ? join(BASE_RUN_ROOT, "suites", suiteId) : BASE_RUN_ROOT;
export const EVIDENCE_DIR = join(RUN_ROOT, "evidence");
export const TMP_DIR = join(RUN_ROOT, "tmp");
export const AGENT_DIR = join(RUN_ROOT, "agent");
export const MOCK_DIR = join(RUN_ROOT, "mock");

export function stepPath(stepId: string): string {
  return join(suiteId ? RUN_ROOT : ACT_ROOT, `step-${stepId}.json`);
}

export function evidencePath(name: string): string {
  return join(EVIDENCE_DIR, name);
}

export function runRef(...parts: string[]): string {
  return relative(ACT_ROOT, join(RUN_ROOT, ...parts)).replaceAll("\\", "/");
}

export async function ensureRunDirs(): Promise<void> {
  await Promise.all([
    mkdir(EVIDENCE_DIR, { recursive: true }),
    mkdir(TMP_DIR, { recursive: true }),
    mkdir(AGENT_DIR, { recursive: true }),
    mkdir(MOCK_DIR, { recursive: true }),
  ]);
}

export const PI_PACKAGE_JSON_PATH = join(
  IMPL_ROOT,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "package.json",
);
export const PI_AI_PACKAGE_JSON_PATH = join(IMPL_ROOT, "node_modules", "@earendil-works", "pi-ai", "package.json");
