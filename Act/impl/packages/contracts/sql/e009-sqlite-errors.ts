/** E009 exact RAISE mapper: 1811 + complete message only; all other cases delegate to the frozen mapper. */
import { readFileSync } from 'node:fs';
import { AppError } from '../errors.ts';
import type { ErrorCode } from '../errors.ts';
import { sqliteErrorToAppError } from './sqlite-errors.ts';

export const exactRaiseMessagesV9: Readonly<Record<string, ErrorCode>> = Object.freeze(
  JSON.parse(readFileSync(new URL('./sqlite-errors-v9.json', import.meta.url), 'utf8')).exactRaiseMessages as Record<string, ErrorCode>,
);

/** No prefix parsing, no startsWith, no UNIQUE-as-success. */
export function mapSqliteErrorV9(cause: unknown): AppError {
  if (cause instanceof AppError) return cause;
  const raw = cause as { errcode?: unknown; message?: unknown } | null;
  const code = Number.isInteger(raw?.errcode) ? raw!.errcode as number : undefined;
  if (code === 1811 && typeof raw?.message === 'string' && Object.hasOwn(exactRaiseMessagesV9, raw.message)) {
    return new AppError(exactRaiseMessagesV9[raw.message], '数据库约束拒绝写入', {
      cause,
      details: { reason: raw.message.slice(raw.message.indexOf(':') + 1), sqliteCode: 1811 },
    });
  }
  return sqliteErrorToAppError(cause);
}

/** Re-exported for tests that prove legacy behavior is unchanged. */
export { sqliteErrorToAppError };
