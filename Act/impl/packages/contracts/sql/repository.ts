import { types } from 'node:util';
import { sqliteErrorToAppError } from './sqlite-errors.ts';
import { assertSynchronousResult } from './synchronous-result.ts';

/** Infrastructure boundary for versioned repository SQL, never a model/HTTP SQL port. */
export function repositoryOperation<T>(operation: () => T extends PromiseLike<unknown> ? never : T): T {
  try {
    if (types.isAsyncFunction(operation)) throw new TypeError('repository operation must be synchronous');
    const result = operation();
    assertSynchronousResult(result, 'repository operation must not return a Promise or thenable');
    return result;
  } catch (cause) { throw sqliteErrorToAppError(cause); }
}
