import { checkSchema, ID_SCHEMA, objectSchema } from '../contracts/command-validation.ts';
import type { TrustedExecutionContext } from '../contracts/commands.ts';
import { AppError } from '../contracts/errors.ts';
import { ROLE_TOOLS } from '../contracts/registry.ts';

export interface RunStart {
  protocol: 'pisa.runner.v1'; runId: string; role: 'router' | 'worker' | 'reviewer';
  spaceId: string; taskId?: string;
  binding: { kind: 'router'; batchId: string; attemptId: string; ownerEpoch: number }
    | { kind: 'assignment'; assignmentId: string; leaseEpoch: number };
  expected: { policyVersion: number; scopeVersion: number; taskRevision?: number };
  tools: string[]; sourceSessionRef?: string; modelProfileId: string;
}
const version = { type: 'integer' as const, minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const schema = objectSchema({
  protocol: { const: 'pisa.runner.v1' }, runId: ID_SCHEMA, role: { enum: ['router', 'worker', 'reviewer'] },
  spaceId: ID_SCHEMA, taskId: ID_SCHEMA,
  binding: { oneOf: [
    objectSchema({ kind: { const: 'router' }, batchId: ID_SCHEMA, attemptId: ID_SCHEMA, ownerEpoch: version }),
    objectSchema({ kind: { const: 'assignment' }, assignmentId: ID_SCHEMA, leaseEpoch: version }),
  ] },
  expected: objectSchema({ policyVersion: version, scopeVersion: version, taskRevision: version }, ['taskRevision']),
  tools: { type: 'array', items: ID_SCHEMA, uniqueItems: true, maxItems: 17 },
  sourceSessionRef: ID_SCHEMA, modelProfileId: { enum: ['mock-router', 'mock-worker'] },
}, ['taskId', 'sourceSessionRef']);

export function validateRunStart(value: unknown): RunStart {
  checkSchema(schema, value);
  const start = structuredClone(value) as RunStart;
  // IDs used as directories are a single safe Windows segment, never arbitrary business paths.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(start.runId) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(start.runId))
    throw new AppError('E_PATH_INVALID', 'Invalid run directory identity');
  if ((start.role === 'router') !== (start.binding.kind === 'router') ||
      (start.binding.kind === 'assignment' && (!start.taskId || start.expected.taskRevision === undefined)))
    throw new AppError('E_VALIDATION', 'Role and binding do not match');
  if (start.tools.some(name => !(ROLE_TOOLS[start.role] as readonly string[]).includes(name)))
    throw new AppError('E_TOOL_MANIFEST', 'Tool outside role');
  return start;
}

export function routerIdentity(start: RunStart): TrustedExecutionContext {
  if (start.binding.kind !== 'router') throw new AppError('E_PROFILE_UNAVAILABLE', 'Assignment host belongs to F1');
  const { batchId, attemptId, ownerEpoch } = start.binding;
  return { authenticatedActor: { kind: 'router', id: `router:${start.spaceId}` }, callerRunId: start.runId,
    routerBinding: { batchId, attemptId, ownerEpoch } };
}
