/**
 * Read-only operation result store (S6) — the user-visible final body for one completed operation.
 *
 * The body is written once, after the service Router's assistant turn finishes, and is bound to the
 * exact operation, delivery, run and assistant entry that produced it. This is deliberately a file
 * store next to the host root, not a new mutable SQL projection: historical operations without a
 * file keep their old operation.v2 readability and report a missing/unknown result instead.
 *
 * The file contains the body as a UTF-8 string plus the SHA-256 of its exact UTF-8 bytes. The read
 * route returns the same bytes; no session log, tool record or other turn is copied here.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const OPERATION_RESULT_SCHEMA = 'pisa.operation-result.v1';
export const OPERATION_RESULT_DIR = 'operation-results';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const OPERATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface OperationResultSource {
  readonly kind: 'service-router';
  readonly runNamespace: 'service';
  readonly runId: string;
  readonly sessionId: string;
  readonly assistantEntryId: string;
  readonly modelProfileId?: string;
  readonly modelProfileVersion?: number;
}

export interface OperationResultRecord {
  readonly schemaVersion: typeof OPERATION_RESULT_SCHEMA;
  readonly operationId: string;
  readonly deliveryId: string;
  readonly source: OperationResultSource;
  readonly mediaType: 'text/markdown';
  readonly encoding: 'utf-8';
  readonly body: string;
  readonly digest: string;
  readonly bytes: number;
  readonly createdAt: string;
}

export interface SaveOperationResultInput {
  readonly operationId: string;
  readonly deliveryId: string;
  readonly source: OperationResultSource;
  readonly body: string;
  readonly createdAt?: string;
}

export type OperationResultRead =
  | { readonly ok: true; readonly record: OperationResultRecord }
  | { readonly ok: false; readonly reason: 'missing' | 'invalid' };

export function digestUtf8(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function resultPath(rootDir: string, operationId: string): string {
  if (!OPERATION_ID_RE.test(operationId)) throw new Error('invalid operation id for result path');
  return join(rootDir, OPERATION_RESULT_DIR, `${encodeURIComponent(operationId)}.json`);
}

function validRecord(value: unknown): OperationResultRecord | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Partial<OperationResultRecord>;
  if (record.schemaVersion !== OPERATION_RESULT_SCHEMA) return null;
  if (typeof record.operationId !== 'string' || !OPERATION_ID_RE.test(record.operationId)) return null;
  if (typeof record.deliveryId !== 'string' || record.deliveryId.length === 0) return null;
  if (typeof record.body !== 'string' || typeof record.digest !== 'string' || typeof record.bytes !== 'number') return null;
  if (record.mediaType !== 'text/markdown' || record.encoding !== 'utf-8') return null;
  if (record.source === null || typeof record.source !== 'object') return null;
  if (record.source.kind !== 'service-router' || record.source.runNamespace !== 'service') return null;
  if (typeof record.source.runId !== 'string' || record.source.runId.length === 0) return null;
  const bytes = Buffer.byteLength(record.body, 'utf8');
  if (record.bytes !== bytes) return null;
  if (record.digest !== digestUtf8(record.body)) return null;
  if (typeof record.createdAt !== 'string') return null;
  return record as OperationResultRecord;
}

/**
 * First write wins. A duplicate frame for the same delivery/body is a no-op; a different body never
 * replaces the first one, so repeated reads keep returning the same bytes.
 */
export function saveOperationResult(rootDir: string, input: SaveOperationResultInput): {
  readonly written: boolean;
  readonly record: OperationResultRecord;
  readonly conflict: boolean;
} {
  const bodyBytes = Buffer.byteLength(input.body, 'utf8');
  if (bodyBytes === 0 || bodyBytes > MAX_BODY_BYTES) throw new Error('result body is outside its bounds');
  const record: OperationResultRecord = {
    schemaVersion: OPERATION_RESULT_SCHEMA,
    operationId: input.operationId,
    deliveryId: input.deliveryId,
    source: input.source,
    mediaType: 'text/markdown',
    encoding: 'utf-8',
    body: input.body,
    digest: digestUtf8(input.body),
    bytes: bodyBytes,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  const path = resultPath(rootDir, input.operationId);
  if (existsSync(path)) {
    const existing = readOperationResult(rootDir, input.operationId);
    if (existing.ok) {
      const same = existing.record.digest === record.digest && existing.record.deliveryId === record.deliveryId;
      return { written: false, record: existing.record, conflict: !same };
    }
    // An unreadable file is not silently overwritten: leave it for diagnosis.
    return { written: false, record, conflict: true };
  }
  mkdirSync(join(rootDir, OPERATION_RESULT_DIR), { recursive: true });
  const temp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', 'utf8');
  renameSync(temp, path);
  return { written: true, record, conflict: false };
}

export function readOperationResult(rootDir: string, operationId: string): OperationResultRead {
  let path: string;
  try { path = resultPath(rootDir, operationId); } catch { return { ok: false, reason: 'invalid' }; }
  if (!existsSync(path)) return { ok: false, reason: 'missing' };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const record = validRecord(parsed);
    if (!record || record.operationId !== operationId) return { ok: false, reason: 'invalid' };
    return { ok: true, record };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

/** Payload for GET /v1/operations/:id/result; the operation view already passed auth/space checks. */
export function operationResultPayload(
  operation: { readonly operationId: string; readonly requestId: string; readonly receipt: { readonly state: string; readonly code?: string }; readonly effect: string; readonly effects?: Record<string, unknown> },
  read: OperationResultRead,
): Record<string, unknown> {
  const delivery = (operation.effects?.delivery ?? {}) as { readonly items?: ReadonlyArray<{ readonly state?: string }> };
  const summary = {
    operationId: operation.operationId,
    requestId: operation.requestId,
    receipt: operation.receipt,
    effect: operation.effect,
    deliveryState: delivery.items?.[0]?.state ?? null,
  };
  if (read.ok) {
    return {
      ...read.record,
      state: 'ready',
      operation: summary,
    };
  }
  const receipt = operation.receipt.state;
  if (receipt === 'rejected' || receipt === 'blocked') {
    return {
      schemaVersion: OPERATION_RESULT_SCHEMA,
      state: 'unavailable',
      code: operation.receipt.code ?? 'E_RESULT_UNAVAILABLE',
      message: 'Act 拒绝或阻塞了这次请求，没有可读取的结果正文。',
      operation: summary,
    };
  }
  if (operation.effect === 'settled') {
    return {
      schemaVersion: OPERATION_RESULT_SCHEMA,
      state: 'missing',
      code: 'E_RESULT_MISSING',
      message: '该 operation 已结算，但未保存用户可见正文（历史 operation 或执行器未提供）。',
      operation: summary,
    };
  }
  return {
    schemaVersion: OPERATION_RESULT_SCHEMA,
    state: 'pending',
    code: 'E_RESULT_PENDING',
    message: 'Act 尚未产生最终正文；请等执行完成后再读。',
    operation: summary,
  };
}
