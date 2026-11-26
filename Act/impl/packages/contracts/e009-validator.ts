/**
 * E009 strict Node validator. Loads only local schemas, never downloads remote refs.
 * Every E0 profile (v1 or v2) uses the complete Ajv validator; the old handwritten
 * command interpreter stays in command-validation.ts for the legacy command path.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.ts';

const require = createRequire(import.meta.url);
type ValidateFn = ((value: unknown) => boolean) & { errors?: readonly unknown[] | null };
const Ajv2020 = require('ajv/dist/2020.js').default as new (options: Record<string, unknown>) => {
  compile(schema: unknown): ValidateFn;
};
const addFormats = require('ajv-formats') as (ajv: unknown, formats: readonly string[]) => void;

export const E009_VALIDATOR_OPTIONS = Object.freeze({
  strict: true,
  strictRequired: false,
  allErrors: true,
  validateFormats: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
});
export const E009_VALIDATOR_FORMATS = Object.freeze(['date-time'] as const);

export interface E009Validation {
  readonly valid: boolean;
  readonly errors: readonly unknown[];
}
export interface E009Validator {
  readonly names: readonly string[];
  validate(name: string, value: unknown): E009Validation;
  validateOrThrow(name: string, value: unknown): void;
  validateVersioned(baseName: string, version: number, value: unknown): void;
}

const SCHEMA_DIR = fileURLToPath(new URL('./schema/', import.meta.url));

export function createE009Validator(options: { readonly schemaDir?: string } = {}): E009Validator {
  const dir = options.schemaDir ?? SCHEMA_DIR;
  const files = readdirSync(dir).filter(name => name.endsWith('.json')).sort();
  if (files.length !== 13) throw new AppError('E_ENV_UNSUPPORTED', 'E009 validator requires the 13 local schemas', { details: { count: files.length } });
  const ajv = new Ajv2020({ ...E009_VALIDATOR_OPTIONS });
  addFormats(ajv, E009_VALIDATOR_FORMATS);
  const compiled = new Map<string, ValidateFn>();
  for (const file of files) {
    const name = file.slice(0, -5);
    const schema = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    compiled.set(name, ajv.compile(schema));
  }
  const validate = (name: string, value: unknown): E009Validation => {
    const validator = compiled.get(name);
    if (!validator) throw new AppError('E_PROTOCOL_UNSUPPORTED', 'Unknown schema profile', { details: { schema: name } });
    const before = JSON.stringify(value);
    const valid = validator(value);
    if (JSON.stringify(value) !== before) throw new AppError('E_INTERNAL', 'validator mutated the input', { details: { schema: name } });
    return { valid, errors: valid ? [] : [...(validator.errors ?? [])] };
  };
  const validateOrThrow = (name: string, value: unknown): void => {
    const result = validate(name, value);
    if (!result.valid) throw new AppError('E_VALIDATION', 'Schema validation failed', { details: { schema: name, errors: result.errors } });
  };
  const validateVersioned = (baseName: string, version: number, value: unknown): void => {
    // Version selects the local profile file, not a weaker validator. Unknown versions fail closed.
    if (version !== 1 && version !== 2) {
      throw new AppError('E_PROTOCOL_UNSUPPORTED', 'Unsupported schema version', { details: { profile: baseName, version } });
    }
    const name = `${baseName}.v${version}`;
    if (!compiled.has(name)) throw new AppError('E_PROTOCOL_UNSUPPORTED', 'No schema for profile/version', { details: { profile: baseName, version } });
    validateOrThrow(name, value);
  };
  return Object.freeze({ names: [...compiled.keys()].sort(), validate, validateOrThrow, validateVersioned });
}
