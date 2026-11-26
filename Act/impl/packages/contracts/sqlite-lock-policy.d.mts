import type { Clock } from './clock.ts';
export const LOCK_RETRY_DELAYS_MS: readonly number[];
export function isRetryableSqliteLock(error: unknown): boolean;
/** Caller releases statements and exits/rolls back its transaction before throwing. */
export function retrySqliteLock<T>(operation: () => T extends PromiseLike<unknown> ? never : T, clock: Pick<Clock, 'sleep'>): Promise<T>;
