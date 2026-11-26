/**
 * 版本与固定表（§6.7 预算、§8 证据字段）。这里只放合约常量，不放业务逻辑。
 */

export const APP_VERSION = "0.1.0";
export const SCHEMA_VERSION = "m0.1.2";
export const PI_PACKAGE = "@earendil-works/pi-coding-agent";
export const PI_VERSION = "1.4.0";

export type BudgetPolicyId = "research.default" | "router.decision" | "review.default";

export interface BudgetPolicy {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly toolCalls: number;
  /** 墙钟 deadline（毫秒）；不进账户。 */
  readonly wallMs: number;
  /** 存储上限（字节）；null 表示该策略不计量存储。 */
  readonly storageBytes: number | null;
}

export const BUDGETS: Readonly<Record<BudgetPolicyId, BudgetPolicy>> = Object.freeze({
  "research.default": {
    inputTokens: 200_000,
    outputTokens: 40_000,
    toolCalls: 200,
    wallMs: 45 * 60 * 1000,
    storageBytes: 1024 * 1024 * 1024,
  },
  "router.decision": {
    inputTokens: 8_000,
    outputTokens: 1_000,
    toolCalls: 8,
    wallMs: 2 * 60 * 1000,
    storageBytes: null,
  },
  "review.default": {
    inputTokens: 60_000,
    outputTokens: 8_000,
    toolCalls: 40,
    wallMs: 15 * 60 * 1000,
    storageBytes: 256 * 1024 * 1024,
  },
});

export const MOCK_PROVIDER_ID = "mock";
export const MOCK_MODEL_IDS = Object.freeze(["mock-router", "mock-worker"]);
export const MOCK_API_KEY = "mock-local-only";
