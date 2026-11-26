/**
 * 工具审计（W1 最小）：每次工具调用记一行，verdict 区分 ok / rejected / stub。
 * 只允许经 Clock 取时间；写盘用 UTF-8 无 BOM + LF。
 */

import { appendFileSync } from "node:fs";
import type { Clock } from "../contracts/clock.ts";
import { newUlid } from "../contracts/ids.ts";
import { shasum } from "./hash.ts";

export type ToolVerdict = "ok" | "rejected" | "stub" | "error";

export interface ToolAuditEntry {
  readonly id: string;
  readonly runId: string;
  readonly tool: string;
  readonly argsDigest: string;
  readonly verdict: ToolVerdict;
  readonly code: string | null;
  readonly at: string;
}

export interface ToolAuditOptions {
  readonly runId: string;
  readonly clock: Clock;
  /** 省略则只留内存（测试用）。 */
  readonly path?: string;
}

export class ToolAuditLog {
  readonly #entries: ToolAuditEntry[] = [];
  readonly #runId: string;
  readonly #clock: Clock;
  readonly #path: string | undefined;

  constructor(options: ToolAuditOptions) {
    this.#runId = options.runId;
    this.#clock = options.clock;
    this.#path = options.path;
  }

  get entries(): readonly ToolAuditEntry[] {
    return this.#entries;
  }

  record(tool: string, args: unknown, verdict: ToolVerdict, code: string | null = null): ToolAuditEntry {
    const entry: ToolAuditEntry = {
      id: newUlid(this.#clock),
      runId: this.#runId,
      tool,
      argsDigest: shasum(JSON.stringify(args ?? null)),
      verdict,
      code,
      at: new Date(this.#clock.now()).toISOString(),
    };
    this.#entries.push(entry);
    if (this.#path !== undefined) {
      appendFileSync(this.#path, JSON.stringify(entry) + "\n", { encoding: "utf8" });
    }
    return entry;
  }
}
