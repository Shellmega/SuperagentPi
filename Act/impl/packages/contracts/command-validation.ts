/** W2-B handwritten strict JSON Schema interpreter. No coercion, defaults or field stripping. */
import { createHash } from 'node:crypto';
import { AppError } from './errors.ts';
import type { Command, TrustedExecutionContext } from './commands.ts';
import { COMMAND_RESUMES_SCHEMA, assertCommandResumes } from './command-resumes-schema.ts';
import { sha256Hex, stableJson } from './text.ts';

export const MAX_REQUEST_BYTES = 256 * 1024;
export interface Schema {
  type?: 'object' | 'array' | 'string' | 'integer';
  const?: string; enum?: readonly string[]; oneOf?: readonly Schema[];
  properties?: Record<string, Schema>; required?: readonly string[]; additionalProperties?: false;
  patternProperties?: Record<string, Schema>; maxProperties?: number;
  items?: Schema; minItems?: number; maxItems?: number; uniqueItems?: boolean;
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number;
}
const str = (maxLength: number, minLength = 0): Schema => ({ type: 'string', minLength, maxLength });
export const ID_SCHEMA = str(128, 1);
const version: Schema = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const literal = (value: string): Schema => ({ const: value });
const values = (...entries: string[]): Schema => ({ type: 'string', enum: entries });
const array = (items: Schema, maxItems: number, minItems = 0, uniqueItems = false): Schema =>
  ({ type: 'array', items, minItems, maxItems, uniqueItems });
export const objectSchema = (properties: Record<string, Schema>, optional: string[] = []): Schema =>
  ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties).filter(k => !optional.includes(k)) });
const actor = objectSchema({ kind: values('human', 'router', 'system'), id: ID_SCHEMA });
const expected = objectSchema({ policyVersion: version, scopeVersion: version });
const proposal = objectSchema({ admissionContextId: ID_SCHEMA, objective: str(8000), requirementIds: array(ID_SCHEMA, 64), inputRefs: array(ID_SCHEMA, 64) });
const itemBase = {
  itemKey: ID_SCHEMA, triggerIds: array(ID_SCHEMA, 16, 1, true),
  expectedDispositionVersions: { type: 'object', additionalProperties: false, maxProperties: 16,
    patternProperties: { '^[\\s\\S]{1,128}$': version } } as Schema,
  reasonCodes: array(ID_SCHEMA, 64), explanation: str(4000),
};
const item: Schema = { oneOf: [
  objectSchema({ ...itemBase, outcome: literal('accept'), proposals: array(proposal, 4, 1) }),
  objectSchema({ ...itemBase, outcome: literal('ignore') }),
  objectSchema({ ...itemBase, outcome: literal('stop'), targetTaskId: ID_SCHEMA, expectedTaskRevision: version }),
  objectSchema({ ...itemBase, outcome: literal('unavailable'), reason: values('insufficient_context', 'cannot_decide') }),
  objectSchema({ ...itemBase, outcome: literal('unavailable'), reason: literal('needs_clarification'),
    clarification: objectSchema({ question: str(4000, 1), options: array(str(4000, 1), 64), relatedTaskId: ID_SCHEMA }, ['options', 'relatedTaskId']) }),
] };
const closeInput: Schema = { oneOf: [
  objectSchema({ closure: literal('succeeded'), acceptanceId: ID_SCHEMA, reasonCode: literal('accepted_current_candidate') }),
  objectSchema({ closure: literal('failed'), reasonCode: values('budget_exhausted', 'deadline_exceeded', 'verification_exhausted', 'unrecoverable_error'), evidenceRefs: array(ID_SCHEMA, 64, 1) }),
  objectSchema({ closure: literal('cancelled'), reasonCode: values('user_cancelled', 'authorized_rule_cancelled') }),
] };
const base = { schemaVersion: literal('w2.command.v1.5'), commandId: ID_SCHEMA, spaceId: ID_SCHEMA, actor, expected };
export const COMMAND_SCHEMA: Schema = { oneOf: [
  objectSchema({ ...base, kind: literal('submit_attempt'), batchId: ID_SCHEMA, attemptId: ID_SCHEMA, items: array(item, 4, 1), resumes: COMMAND_RESUMES_SCHEMA.properties.resumes as Schema }, ['resumes']),
  objectSchema({ ...base, kind: literal('close'), taskId: ID_SCHEMA, expectedTaskRevision: version, input: closeInput }),
  objectSchema({ ...base, kind: literal('archive'), taskId: ID_SCHEMA, expectedTaskRevision: version }),
  objectSchema({ ...base, kind: literal('reopen_trigger'), triggerId: ID_SCHEMA, expectedDispositionVersion: version,
    reasonCode: values('new_evidence', 'dependency_recovered', 'authorized_budget_change'), evidenceRef: ID_SCHEMA }),
] };
const trustedSchema = objectSchema({ authenticatedActor: actor, deliveryId: ID_SCHEMA, callerRunId: ID_SCHEMA,
  routerBinding: objectSchema({ batchId: ID_SCHEMA, attemptId: ID_SCHEMA, ownerEpoch: version }) }, ['deliveryId', 'callerRunId', 'routerBinding']);

export function invalid(reason: string, path: string): never {
  throw new AppError('E_VALIDATION', '命令字段无效', { details: { reason, path } });
}
const pointer = (path: string, key: string | number) => `${path}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
export function checkSchema(schema: Schema, value: unknown, path = ''): void {
  if (schema.oneOf) {
    // Discriminants select branches without accepting any extra properties.
    let candidates = schema.oneOf;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const key of ['kind', 'outcome', 'closure', 'reason']) {
        if (!candidates.some(s => s.properties?.[key])) continue;
        const filtered = candidates.filter(s => {
          const field = s.properties?.[key];
          return !field || (field.const === undefined || field.const === record[key]) && (!field.enum || field.enum.includes(record[key] as string));
        });
        if (!filtered.length) invalid(Object.hasOwn(record, key) ? 'invalid_enum' : 'required', pointer(path, key));
        candidates = filtered;
      }
    }
    let failure: unknown;
    for (const option of candidates) {
      try { checkSchema(option, value, path); return; } catch (error) { failure ??= error; }
    }
    throw failure;
  }
  if (schema.const !== undefined && value !== schema.const) invalid('invalid_enum', path);
  if (schema.enum && !schema.enum.includes(value as string)) invalid('invalid_enum', path);
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') invalid('expected_string', path);
      // JSON Schema counts Unicode code points, not UTF-16 code units.
      if (Array.from(value).length < (schema.minLength ?? 0) || Array.from(value).length > (schema.maxLength ?? Infinity)) invalid('string_length', path);
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) invalid('safe_integer', path);
      break;
    case 'array':
      if (!Array.isArray(value)) invalid('expected_array', path);
      if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) invalid('array_length', path);
      if (schema.uniqueItems && new Set(value.map(v => stableJson(v))).size !== value.length) invalid('duplicate', path);
      value.forEach((v, i) => checkSchema(schema.items!, v, pointer(path, i)));
      break;
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('expected_object', path);
      const record = value as Record<string, unknown>, keys = Object.keys(record);
      if (keys.length > (schema.maxProperties ?? Infinity)) invalid('object_size', path);
      for (const key of schema.required ?? []) if (!Object.hasOwn(record, key)) invalid('required', pointer(path, key));
      for (const key of keys) {
        const field = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties![key] :
          Object.entries(schema.patternProperties ?? {}).find(([pattern]) => new RegExp(pattern, 'u').test(key))?.[1];
        if (!field) invalid('unknown_field', pointer(path, key));
        checkSchema(field, record[key], pointer(path, key));
      }
      break;
    }
  }
}

/** Reject JS-only values before JSON serialization can erase/convert them. Never invoke getters/toJSON. */
function assertJson(value: unknown, path = '', seen = new Set<object>(), depth = 0): void {
  if (depth > 64) invalid('nesting_limit', path);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') { if (!Number.isFinite(value)) invalid('non_finite', path); return; }
  if (!value || typeof value !== 'object') invalid('non_json', path);
  if (seen.has(value)) invalid('cyclic', path);
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid('non_json_object', path);
  if (Object.getOwnPropertySymbols(value).length) invalid('non_json_key', path);
  seen.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value) && (Object.keys(value).length !== value.length ||
    Object.keys(value).some((key, index) => key !== String(index)))) invalid('non_json_array', path);
  for (const [key, d] of Object.entries(descriptors)) {
    if (Array.isArray(value) && key === 'length') continue;
    if (!Object.hasOwn(d, 'value') || !d.enumerable) invalid('non_json_property', pointer(path, key));
    assertJson(d.value, pointer(path, key), seen, depth + 1);
  }
  seen.delete(value);
}

export function validateTrustedContext(context: unknown): asserts context is TrustedExecutionContext {
  assertJson(context, '/trustedContext'); checkSchema(trustedSchema, context, '/trustedContext');
}
export interface ValidatedCommand { command: Command; requestDigest: string; payloadJson: string; items: { itemKey: string; itemIndex: number }[] }
export function validateCommand(value: unknown, trusted: TrustedExecutionContext): ValidatedCommand {
  validateTrustedContext(trusted);
  assertJson(value);
  const payloadJson = stableJson(value);
  if (Buffer.byteLength(payloadJson, 'utf8') > MAX_REQUEST_BYTES) invalid('request_bytes', '');
  checkSchema(COMMAND_SCHEMA, value);
  // Reuse the existing W2-A supplement; its errors acquire the unified reason/path envelope.
  try { assertCommandResumes(value); } catch { invalid('resumes_shape', '/resumes'); }
  const command = JSON.parse(payloadJson) as Command;
  if (stableJson(command.actor) !== stableJson(trusted.authenticatedActor)) {
    throw new AppError('E_FORBIDDEN', '命令 actor 与可信身份不一致', { details: { reason: 'actor_mismatch', path: '/actor' } });
  }
  if (command.kind === 'submit_attempt') {
    const keys = new Set<string>(), triggers = new Set<string>();
    command.items.forEach((entry, index) => {
      const path = `/items/${index}`;
      if (keys.has(entry.itemKey)) invalid('duplicate_item_key', `${path}/itemKey`);
      keys.add(entry.itemKey);
      if (entry.triggerIds.some(id => triggers.has(id))) invalid('overlapping_triggers', `${path}/triggerIds`);
      entry.triggerIds.forEach(id => triggers.add(id));
      const versions = Object.keys(entry.expectedDispositionVersions);
      if (versions.length !== entry.triggerIds.length || versions.some(id => !entry.triggerIds.includes(id))) invalid('version_keys', `${path}/expectedDispositionVersions`);
    });
    if (command.resumes) {
      if (command.items.length !== 1) invalid('resumes_one_item', '/items');
      if (command.resumes.commandId === command.commandId) invalid('resumes_self', '/resumes/commandId');
    }
  }
  return { command, requestDigest: sha256Hex(payloadJson), payloadJson,
    items: command.kind === 'submit_attempt' ? command.items.map((i, itemIndex) => ({ itemKey: i.itemKey, itemIndex })) : [{ itemKey: '$control', itemIndex: 0 }] };
}

/** Raw ingress size is checked BEFORE parsing/canonicalization (including whitespace). */
export function parseCommand(raw: string | Uint8Array): unknown {
  if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) invalid('request_bytes', '');
  let text: string;
  try { text = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw); }
  catch { return invalid('invalid_utf8', ''); }
  try { return JSON.parse(text); } catch { return invalid('invalid_json', ''); }
}

/** Exact malformed bytes, or tagged JS values, so NaN/null/undefined cannot share a delivery digest. */
export function submissionDigest(value: unknown, raw = false): string {
  if (raw && (typeof value === 'string' || value instanceof Uint8Array)) return sha256Hex(value);
  // Iterative, complete fingerprint: even rejected deeply nested values must not collide
  // merely because validation stops at its nesting limit.
  const hash = createHash('sha256');
  const seen = new Map<object, number>();
  const stack: { value?: unknown; token?: string }[] = [{ value }];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.token !== undefined) { hash.update(current.token); continue; }
    const v = current.value;
    if (v === null) { hash.update('[null]'); continue; }
    if (typeof v !== 'object') { hash.update(stableJson([typeof v, String(v)])); continue; }
    if (seen.has(v)) { hash.update(stableJson(['cycle', seen.get(v)])); continue; }
    seen.set(v, seen.size);
    hash.update(Array.isArray(v) ? '[array' : '[object');
    stack.push({ token: ']' });
    const descriptors = Object.getOwnPropertyDescriptors(v);
    for (const key of Object.keys(descriptors).sort().reverse()) {
      const d = descriptors[key];
      stack.push(Object.hasOwn(d, 'value') ? { value: d.value } : { token: stableJson(['accessor', String(d.get), String(d.set)]) });
      stack.push({ token: JSON.stringify(key) });
    }
  }
  return hash.digest('hex');
}
