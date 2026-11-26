import { types } from 'node:util';

// Capture the intrinsic so an own `then` override cannot run as part of rejection.
const promiseThen = Promise.prototype.then;
const discard = () => undefined;

/** Reject asynchronous results without activating an arbitrary lazy thenable. */
export function assertSynchronousResult(result: unknown, message: string): void {
  if (types.isPromise(result)) {
    // A genuine Promise may already be rejected. Observe it without Promise.resolve
    // (thenable assimilation) or an overridable result.then/result.catch call.
    // Discard both outcomes so the observation never propagates/adopts its value.
    void Reflect.apply(promiseThen, result, [discard, discard]);
    throw new TypeError(message);
  }
  if (result != null && (typeof result === 'object' || typeof result === 'function') &&
      typeof (result as { then?: unknown }).then === 'function') {
    // Calling/assimilating this then could schedule user work after SQL rollback.
    throw new TypeError(message);
  }
}
