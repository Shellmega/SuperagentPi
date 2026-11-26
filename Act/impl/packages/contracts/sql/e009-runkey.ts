/** E009 RunKey: core and service namespaces are distinct even when runId strings match. */
import { AppError } from '../errors.ts';

export type RunNamespace = 'core' | 'service';
export interface RunKey {
  readonly runNamespace: RunNamespace;
  readonly runId: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function parseRunKey(value: unknown): RunKey {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('E_VALIDATION', 'RunKey must be an object', { details: { reason: 'run-key-shape' } });
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || !Object.hasOwn(record, 'runNamespace') || !Object.hasOwn(record, 'runId')) {
    throw new AppError('E_VALIDATION', 'RunKey requires exactly runNamespace and runId', { details: { reason: 'run-key-fields' } });
  }
  if (record.runNamespace !== 'core' && record.runNamespace !== 'service') {
    throw new AppError('E_VALIDATION', 'RunKey namespace must be core or service', { details: { reason: 'run-namespace' } });
  }
  if (typeof record.runId !== 'string' || !ID.test(record.runId)) {
    throw new AppError('E_VALIDATION', 'RunKey runId is invalid', { details: { reason: 'run-id' } });
  }
  return Object.freeze({ runNamespace: record.runNamespace, runId: record.runId });
}

/** Canonical storage/audit key. Never use bare runId for lookup. */
export function runKeyId(key: RunKey): string {
  const parsed = parseRunKey(key);
  return `${parsed.runNamespace}:${parsed.runId}`;
}

export function sameRunKey(a: RunKey, b: RunKey): boolean {
  return runKeyId(a) === runKeyId(b);
}
