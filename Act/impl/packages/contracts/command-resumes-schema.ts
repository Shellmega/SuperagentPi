import { AppError } from './errors.ts';

/** W2-A supplemental runtime schema. Full command payload validation belongs to W2-B. */
export const COMMAND_RESUMES_SCHEMA = Object.freeze({
  type: 'object',
  if: { required: ['resumes'] },
  then: { required: ['kind'], properties: { kind: { const: 'submit_attempt' } } },
  properties: {
    resumes: {
      type: 'object', additionalProperties: false,
      required: ['commandId', 'itemKey', 'reconciliationRef'] as const,
      properties: {
        commandId: { type: 'string', minLength: 1, maxLength: 128 },
        itemKey: { type: 'string', minLength: 1, maxLength: 128 },
        reconciliationRef: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
  },
});

export function assertCommandResumes(command: unknown): void {
  const invalid = (): never => { throw new AppError('E_VALIDATION', 'resumes 仅允许 submit_attempt 使用有效的续办引用'); };
  if (!command || typeof command !== 'object' || Array.isArray(command)) invalid();
  const input = command as Record<string, unknown>;
  if (!Object.hasOwn(input, 'resumes')) return;
  const schema = COMMAND_RESUMES_SCHEMA.properties.resumes;
  if (input.kind !== COMMAND_RESUMES_SCHEMA.then.properties.kind.const) invalid();
  const resumes = input.resumes;
  if (!resumes || typeof resumes !== 'object' || Array.isArray(resumes)) invalid();
  const keys = Object.keys(resumes as object);
  if (keys.length !== schema.required.length || keys.some(k => !schema.required.includes(k as typeof schema.required[number]))) invalid();
  for (const key of schema.required) {
    const value = (resumes as Record<string, unknown>)[key];
    const limits = schema.properties[key];
    if (typeof value !== 'string' || Array.from(value).length < limits.minLength || Array.from(value).length > limits.maxLength) invalid();
  }
}
