/**
 * 错误码封闭枚举（Work_plan_v1.1 §6.2 + v1.2 §6.2 补充）。
 *
 * 约定：任何对外错误都必须携带这里的 code；不得抛裸 Error 越出模块边界。
 * 表里的 http/retryable/countsTowardAttempt/visibleToModel 是测试断言的对象，
 * W2-A 新增码依据只读 outputs/W2_plan_v1.6.md §7；实施补充见 Act/impl/README.md §7。
 */

export type ErrorCode =
  | "E_VALIDATION"
  | "E_UNAUTHENTICATED"
  | "E_FORBIDDEN"
  | "E_NOT_FOUND"
  | "E_STALE_ATTEMPT"
  | "E_STALE_REVISION"
  | "E_STALE_EPOCH"
  | "E_IDEMPOTENCY_CONFLICT"
  | "E_DECISION_CONFLICT"
  | "E_CLOSE_NOT_JUSTIFIED"
  | "E_PROJECTION_FACTS"
  | "E_NOT_TERMINAL"
  | "E_ADMISSION_LIMIT"
  | "E_BUDGET_EXHAUSTED"
  | "E_QUOTA_EXCEEDED"
  | "E_UNKNOWN_RESULT"
  | "E_PROFILE_UNAVAILABLE"
  | "E_TOOL_MANIFEST"
  | "E_MODEL_CONFIG"
  | "E_COVERAGE_INCOMPLETE"
  | "E_EVIDENCE_INVALID"
  | "E_CRITERIA_UNAUTHORIZED"
  | "E_IDEMPOTENT_REPLAY"
  | "E_PATH_INVALID"
  | "E_ENCODING_INVALID"
  | "E_IO_TRANSIENT"
  | "E_ENV_UNSUPPORTED"
  | "E_PROTOCOL_UNSUPPORTED"
  | "E_CAPABILITY_UNAVAILABLE"
  | "E_PORTAL_FACTS"
  | "E_STALE_CONTEXT"
  | "E_CHANNEL_TRANSPORT"
  | "E_INTERNAL";

export interface ErrorCodeSpec {
  readonly http: number;
  readonly retryable: boolean;
  readonly countsTowardAttempt: boolean;
  readonly visibleToModel: boolean;
  /** 中文含义，直接抄自设计文档，便于证据文件自解释。 */
  readonly description: string;
}

export const ERROR_CODES: Readonly<Record<ErrorCode, ErrorCodeSpec>> = Object.freeze({
  E_PROTOCOL_UNSUPPORTED: {
    http: 409, retryable: false, countsTowardAttempt: false, visibleToModel: false,
    description: "不支持的运行协议",
  },
  E_CAPABILITY_UNAVAILABLE: {
    http: 409, retryable: false, countsTowardAttempt: false, visibleToModel: true,
    description: "所需能力不可用",
  },
  E_PORTAL_FACTS: {
    http: 503, retryable: true, countsTowardAttempt: false, visibleToModel: false,
    description: "门户所需事实不可用或授权快照不一致",
  },
  E_STALE_CONTEXT: {
    http: 409, retryable: true, countsTowardAttempt: false, visibleToModel: true,
    description: "上下文或分页快照已失效，需重新加载",
  },
  E_CHANNEL_TRANSPORT: {
    http: 503, retryable: true, countsTowardAttempt: false, visibleToModel: false,
    description: "外部通道传输暂不可用",
  },
  E_DECISION_CONFLICT: {
    http: 409, retryable: false, countsTowardAttempt: true, visibleToModel: true,
    description: "决定与当前处置冲突",
  },
  E_CLOSE_NOT_JUSTIFIED: {
    http: 409, retryable: false, countsTowardAttempt: false, visibleToModel: true,
    description: "关闭依据不成立",
  },
  E_PROJECTION_FACTS: {
    http: 503, retryable: true, countsTowardAttempt: false, visibleToModel: false,
    description: "任务投影所需事实不完整或快照已失效（W2-F0）；不得回落到 QUEUED/READY",
  },
  E_INTERNAL: {
    http: 500, retryable: false, countsTowardAttempt: false, visibleToModel: false,
    description: "内部错误，需检查服务端日志",
  },
  E_IO_TRANSIENT: {
    http: 503, retryable: true, countsTowardAttempt: false, visibleToModel: true,
    description: "暂时无法发布，文件被占用或 I/O 暂不可用",
  },
  E_ENV_UNSUPPORTED: {
    http: 500, retryable: false, countsTowardAttempt: false, visibleToModel: false,
    description: "运行环境不满足要求，需修复配置后重启",
  },
  E_VALIDATION: {
    http: 400,
    retryable: false,
    countsTowardAttempt: true,
    visibleToModel: true,
    description: "schema/shape 无效，整次调用拒绝",
  },
  E_UNAUTHENTICATED: {
    http: 401,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: false,
    description: "无/过期凭据",
  },
  E_FORBIDDEN: {
    http: 403,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "身份有效但无该资源权限",
  },
  E_NOT_FOUND: {
    http: 404,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "对象不存在或不可见",
  },
  E_STALE_ATTEMPT: {
    http: 409,
    retryable: true,
    countsTowardAttempt: true,
    visibleToModel: true,
    description: "batch/attempt 与当前 run 不符",
  },
  E_STALE_REVISION: {
    http: 409,
    retryable: true,
    countsTowardAttempt: true,
    visibleToModel: true,
    description: "task revision / criteria / input set 已变",
  },
  E_STALE_EPOCH: {
    http: 409,
    retryable: true,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "旧 owner 提交",
  },
  E_IDEMPOTENCY_CONFLICT: {
    http: 409,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "同 requestId、不同请求摘要",
  },
  E_NOT_TERMINAL: {
    http: 409,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "对非终态对象执行 archive 等仅限终态的操作",
  },
  E_ADMISSION_LIMIT: {
    http: 429,
    retryable: true,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "credit/Space/任务族超限",
  },
  E_BUDGET_EXHAUSTED: {
    http: 402,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "任一维度余额不足，不得自动扩额",
  },
  E_QUOTA_EXCEEDED: {
    http: 507,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "存储额度",
  },
  E_UNKNOWN_RESULT: {
    http: 202,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "结果不明，进入对账；不是失败",
  },
  E_PROFILE_UNAVAILABLE: {
    http: 503,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "隔离 profile 未通过检查，禁止派发",
  },
  E_TOOL_MANIFEST: {
    http: 500,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: false,
    description: "启动断言失败（工具集合不符）",
  },
  E_MODEL_CONFIG: {
    http: 500,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: false,
    description: "启动断言失败（模型未指向 mock/回环）",
  },
  E_COVERAGE_INCOMPLETE: {
    http: 422,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "覆盖率 < 1 或锚点无效",
  },
  E_EVIDENCE_INVALID: {
    http: 422,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "定位失效/source 未登记/引文不匹配",
  },
  E_CRITERIA_UNAUTHORIZED: {
    http: 403,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "criteria/waiver 非本 context 授权",
  },
  E_IDEMPOTENT_REPLAY: {
    http: 200,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "同参重复 requestId，返回原回执（非错误）",
  },
  E_PATH_INVALID: {
    http: 400,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "路径越界、保留名、非法字符、未登记的 reparse point",
  },
  E_ENCODING_INVALID: {
    http: 422,
    retryable: false,
    countsTowardAttempt: false,
    visibleToModel: true,
    description: "非 UTF-8、含 BOM（未归一化时）、含 NUL 字节",
  },
});

export interface AppErrorOptions {
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly http: number;
  readonly retryable: boolean;
  readonly countsTowardAttempt: boolean;
  readonly visibleToModel: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    const spec = ERROR_CODES[code];
    this.http = spec.http;
    this.retryable = spec.retryable;
    this.countsTowardAttempt = spec.countsTowardAttempt;
    this.visibleToModel = spec.visibleToModel;
    this.details = options.details;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      http: this.http,
      retryable: this.retryable,
      countsTowardAttempt: this.countsTowardAttempt,
      visibleToModel: this.visibleToModel,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

export function errorCodeOf(value: unknown): ErrorCode | undefined {
  return value instanceof AppError ? value.code : undefined;
}

/** API/进程边界使用：保留业务错误；未知异常只在 cause 中保留，不对外泄露原始文本。 */
export function toAppError(cause: unknown): AppError {
  return cause instanceof AppError ? cause : new AppError("E_INTERNAL", "内部错误，请检查服务端日志", { cause });
}

export const ERROR_CODE_COUNT = Object.keys(ERROR_CODES).length;
