import { AppError } from '../errors.ts';
import type { ErrorCode } from '../errors.ts';

// Exact code/reason pairs from the frozen 003–006 contracts. Never parse arbitrary prefixes.
export const frozenTriggerErrors: Readonly<Record<string, ErrorCode>> = Object.freeze({
  'E_ADMISSION_LIMIT:space-open-cap': 'E_ADMISSION_LIMIT',
  'E_ADMISSION_LIMIT:capacity-below-usage': 'E_ADMISSION_LIMIT',
  'E_ADMISSION_LIMIT:family-cap': 'E_ADMISSION_LIMIT',
  'E_BUDGET_EXHAUSTED:hold-exceeds-available': 'E_BUDGET_EXHAUSTED',
  'E_BUDGET_EXHAUSTED:account-overcommit': 'E_BUDGET_EXHAUSTED',
  'E_CLOSE_NOT_JUSTIFIED:success-insert': 'E_CLOSE_NOT_JUSTIFIED',
  'E_CLOSE_NOT_JUSTIFIED:acceptance-missing': 'E_CLOSE_NOT_JUSTIFIED',
  // L2 invariant failures share E_VALIDATION; explicit L3 conflicts keep their business code.
  'E_DECISION_CONFLICT:trigger-transition': 'E_VALIDATION',
  ...Object.fromEntries([
    'capacity-identity', 'capacity-no-delete', 'task-identity', 'task-no-delete',
    'closure-shape', 'closed-task-frozen', 'acceptance-append-only',
    'reservation-initial-state-or-amount', 'reservation-identity', 'reservation-terminal',
    'reservation-no-delete', 'account-identity', 'spent-cannot-reset', 'account-no-delete',
    'command-immutable', 'receipt-immutable', 'trigger-initial-state',
    'trigger-identity', 'trigger-counter-reset', 'trigger-no-delete',
  ].map(reason => [`E_VALIDATION:${reason}`, 'E_VALIDATION' as const])),
});

/**
 * W2-F0 增量事实层（migration 007）的精确 message→code。
 * 与 007-f0-facts.sql 中的 RAISE(ABORT,'…') 一一对应；新增/改名必须同步两侧，
 * tests/run-w2f0.ts 会从 SQL 重新提取消息并断言这里恰好覆盖。
 */
const factTriggerErrors: Readonly<Record<string, ErrorCode>> = Object.freeze({
  'E_STALE_REVISION:task-revision-rollback': 'E_STALE_REVISION',
  'E_EVIDENCE_INVALID:delivery-evidence-artifact': 'E_EVIDENCE_INVALID',
  'E_VALIDATION:fact-profile-update': 'E_VALIDATION',
  'E_VALIDATION:fact-profile-no-delete': 'E_VALIDATION',
  'E_VALIDATION:fact-watermark-jump': 'E_VALIDATION',
  'E_EVIDENCE_INVALID:acceptance-evidence-binding': 'E_EVIDENCE_INVALID',
  'E_CLOSE_NOT_JUSTIFIED:acceptance-candidate-binding': 'E_CLOSE_NOT_JUSTIFIED',
  'E_CLOSE_NOT_JUSTIFIED:acceptance-review': 'E_CLOSE_NOT_JUSTIFIED',
  'E_CLOSE_NOT_JUSTIFIED:acceptance-validation': 'E_CLOSE_NOT_JUSTIFIED',
  'E_CLOSE_NOT_JUSTIFIED:candidate-head-binding': 'E_CLOSE_NOT_JUSTIFIED',
  'E_DECISION_CONFLICT:candidate-head-cas': 'E_DECISION_CONFLICT',
  'E_DECISION_CONFLICT:delivery-fact-from-state': 'E_DECISION_CONFLICT',
  'E_DECISION_CONFLICT:delivery-fact-transition': 'E_DECISION_CONFLICT',
  'E_DECISION_CONFLICT:delivery-fact-version': 'E_DECISION_CONFLICT',
  'E_DECISION_CONFLICT:delivery-redelivery': 'E_DECISION_CONFLICT',
  'E_DECISION_CONFLICT:run-fact-from-state': 'E_DECISION_CONFLICT',
  'E_DECISION_CONFLICT:run-fact-transition': 'E_DECISION_CONFLICT',
  'E_DECISION_CONFLICT:run-fact-version': 'E_DECISION_CONFLICT',
  'E_EVIDENCE_INVALID:candidate-artifact-digest': 'E_EVIDENCE_INVALID',
  'E_PROJECTION_FACTS:snapshot-incomplete': 'E_PROJECTION_FACTS',
  'E_PROJECTION_FACTS:snapshot-profile': 'E_PROJECTION_FACTS',
  'E_PROJECTION_FACTS:snapshot-sequence': 'E_PROJECTION_FACTS',
  'E_STALE_REVISION:answer-question-binding': 'E_STALE_REVISION',
  'E_STALE_REVISION:candidate-task-binding': 'E_STALE_REVISION',
  'E_STALE_REVISION:delivery-inbound-attribution': 'E_STALE_REVISION',
  'E_STALE_REVISION:delivery-settled-revision': 'E_STALE_REVISION',
  'E_STALE_REVISION:review-candidate-binding': 'E_STALE_REVISION',
  'E_STALE_REVISION:snapshot-binding': 'E_STALE_REVISION',
  'E_STALE_REVISION:snapshot-candidate': 'E_STALE_REVISION',
  'E_STALE_REVISION:validation-candidate-binding': 'E_STALE_REVISION',
  'E_VALIDATION:acceptance-binding-immutable': 'E_VALIDATION',
  'E_VALIDATION:answer-immutable': 'E_VALIDATION',
  'E_VALIDATION:candidate-head-no-delete': 'E_VALIDATION',
  'E_VALIDATION:candidate-immutable': 'E_VALIDATION',
  'E_VALIDATION:delivery-fact-immutable': 'E_VALIDATION',
  'E_VALIDATION:delivery-identity-or-terminal': 'E_VALIDATION',
  'E_VALIDATION:delivery-initial': 'E_VALIDATION',
  'E_VALIDATION:delivery-no-delete': 'E_VALIDATION',
  'E_VALIDATION:delivery-run-turn-evidence': 'E_VALIDATION',
  'E_VALIDATION:delivery-state-unbacked': 'E_VALIDATION',
  'E_VALIDATION:delivery-terminal': 'E_VALIDATION',
  'E_VALIDATION:dependency-immutable': 'E_VALIDATION',
  'E_VALIDATION:dependency-transition': 'E_VALIDATION',
  'E_VALIDATION:fact-state-mode': 'E_VALIDATION',
  'E_VALIDATION:fact-state-no-delete': 'E_VALIDATION',
  'E_VALIDATION:fact-watermark-rewind': 'E_VALIDATION',
  'E_VALIDATION:inbound-attribution': 'E_VALIDATION',
  'E_VALIDATION:inbound-initial': 'E_VALIDATION',
  'E_VALIDATION:inbound-no-delete': 'E_VALIDATION',
  'E_VALIDATION:question-identity': 'E_VALIDATION',
  'E_VALIDATION:question-initial': 'E_VALIDATION',
  'E_VALIDATION:question-no-delete': 'E_VALIDATION',
  'E_VALIDATION:question-status': 'E_VALIDATION',
  'E_VALIDATION:review-immutable': 'E_VALIDATION',
  'E_VALIDATION:run-fact-immutable': 'E_VALIDATION',
  'E_VALIDATION:run-identity-or-terminal': 'E_VALIDATION',
  'E_VALIDATION:run-initial': 'E_VALIDATION',
  'E_VALIDATION:run-no-delete': 'E_VALIDATION',
  'E_VALIDATION:run-process-identity': 'E_VALIDATION',
  'E_VALIDATION:run-ready-evidence': 'E_VALIDATION',
  'E_VALIDATION:run-state-unbacked': 'E_VALIDATION',
  'E_VALIDATION:snapshot-immutable': 'E_VALIDATION',
  'E_VALIDATION:validation-immutable': 'E_VALIDATION',
  'E_VALIDATION:work-item-immutable': 'E_VALIDATION',
  'E_VALIDATION:work-item-transition': 'E_VALIDATION',
});

export const triggerErrors: Readonly<Record<string, ErrorCode>> = Object.freeze({
  ...frozenTriggerErrors,
  ...factTriggerErrors,
});

/** Only repository calls this mapper; API fallback remains toAppError. */
export function sqliteErrorToAppError(cause: unknown): AppError {
  if (cause instanceof AppError) return cause;
  const raw = cause as { errcode?: unknown; message?: unknown } | null;
  const code = Number.isInteger(raw?.errcode) ? raw!.errcode as number : undefined;
  if (code !== undefined && [5, 6].includes(code & 255)) {
    return new AppError('E_IO_TRANSIENT', '数据库暂时被占用', { cause, details: { reason: 'sqlite-lock', sqliteCode: code } });
  }
  if (code === 1811 && typeof raw?.message === 'string' && Object.hasOwn(triggerErrors, raw.message)) {
    return new AppError(triggerErrors[raw.message], '数据库约束拒绝写入', {
      cause, details: { reason: raw.message.slice(raw.message.indexOf(':') + 1), sqliteCode: code },
    });
  }
  const constraint = code === 1555 ? 'primary-key' : code === 2067 ? 'unique' :
    code === 275 ? 'check' : code === 787 ? 'foreign-key' : code === 1299 ? 'not-null' : undefined;
  // A repository with a known conflict target must explicitly query the precise identity.
  // Without that context neither PK nor UNIQUE is an idempotent success.
  return new AppError('E_INTERNAL', '数据库操作失败，请检查服务端日志', {
    cause, details: { ...(code === undefined ? {} : { sqliteCode: code }), ...(constraint ? { constraint } : {}) },
  });
}
