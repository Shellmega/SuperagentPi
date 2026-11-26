/**
 * F1b internal delivery envelope.
 *
 * The envelope is produced only by the host. Its identity fields (operation, event, subject,
 * recipient, run key, assignment/lease, attempt, mode) are never read from model output and never
 * accepted from the child; the child receives a copy after the host has persisted it. `deliveryId`
 * is a pure function of that identity so a replayed envelope maps to the same persisted delivery,
 * while the same id with a different digest is refused.
 */
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex, stableJson } from '../contracts/text.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';

export const DELIVERY_SCHEMA = 'pisa.delivery.v1' as const;
export const DELIVERY_MODES = ['append', 'steer', 'next_turn'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

export interface DeliverySubject {
  readonly kind: 'space_router' | 'task';
  readonly taskId?: string;
  readonly taskRevision?: number;
}

export interface DeliveryRecipient {
  readonly kind: 'router' | 'worker';
  readonly id: string;
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly assignmentId?: string;
  readonly leaseEpoch?: number;
  /** Service runs carry their owner epoch; core workers use leaseEpoch. */
  readonly ownerEpoch?: number;
}

export interface DeliveryEnvelope {
  readonly schemaVersion: typeof DELIVERY_SCHEMA;
  readonly operationId: string;
  readonly inputRef: string;
  readonly eventId: string;
  readonly spaceId: string;
  readonly subject: DeliverySubject;
  readonly recipient: DeliveryRecipient;
  /** Digest of the exact payload bytes; the text itself never travels in the identity. */
  readonly payloadDigest: string;
  readonly mode: DeliveryMode;
  readonly attemptNo: number;
  readonly redeliveryOf?: string;
}

export interface DeliveryEvidenceClaim {
  readonly deliveryId: string;
  readonly runKey: RunKey;
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly entryId: string;
  readonly entrySha256: string;
  readonly at: string;
}

const MAX_ID = 128;
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function bad(reason: string, details: Record<string, unknown> = {}): never {
  throw new AppError('E_VALIDATION', 'Delivery envelope is invalid', { details: { reason, ...details } });
}

function text(value: unknown, label: string, max = MAX_ID): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\u0000')) bad('field', { label });
  return value;
}

function integer(value: unknown, label: string, min: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) bad('field', { label });
  return value as number;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const extra = Object.keys(value).filter(key => !allowed.includes(key));
  if (extra.length > 0) bad('extra-field', { label, fields: extra });
}

/** Identity tuple: the only thing that may select an existing delivery. */
export function deliveryIdentity(envelope: DeliveryEnvelope): readonly unknown[] {
  return [
    envelope.operationId, envelope.eventId, envelope.spaceId,
    envelope.subject.kind, envelope.subject.taskId ?? null, envelope.subject.taskRevision ?? null,
    envelope.recipient.kind, envelope.recipient.id, envelope.recipient.runNamespace, envelope.recipient.runId,
    envelope.recipient.assignmentId ?? null, envelope.recipient.leaseEpoch ?? null,
    envelope.recipient.ownerEpoch ?? null,
    envelope.attemptNo, envelope.redeliveryOf ?? null,
  ];
}

export function deliveryIdOf(envelope: DeliveryEnvelope): string {
  return 'dlv-' + sha256Hex(stableJson(deliveryIdentity(envelope)));
}

export function envelopeDigest(envelope: DeliveryEnvelope): string {
  return jsonDigest(envelope);
}

export function parseDeliveryEnvelope(value: unknown): DeliveryEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('shape');
  const record = value as Record<string, unknown>;
  exactKeys(record, ['schemaVersion', 'operationId', 'inputRef', 'eventId', 'spaceId', 'subject', 'recipient', 'payloadDigest', 'mode', 'attemptNo', 'redeliveryOf'], 'envelope');
  if (record.schemaVersion !== DELIVERY_SCHEMA) bad('schema');
  if (!record.subject || typeof record.subject !== 'object' || Array.isArray(record.subject)) bad('subject');
  if (!record.recipient || typeof record.recipient !== 'object' || Array.isArray(record.recipient)) bad('recipient');
  const subject = record.subject as Record<string, unknown>;
  const recipient = record.recipient as Record<string, unknown>;
  exactKeys(subject, ['kind', 'taskId', 'taskRevision'], 'subject');
  exactKeys(recipient, ['kind', 'id', 'runNamespace', 'runId', 'assignmentId', 'leaseEpoch', 'ownerEpoch'], 'recipient');
  if (subject.kind !== 'space_router' && subject.kind !== 'task') bad('subject-kind');
  if (recipient.kind !== 'router' && recipient.kind !== 'worker') bad('recipient-kind');
  const operationId = text(record.operationId, 'operationId');
  const inputRef = text(record.inputRef, 'inputRef', 512);
  const eventId = text(record.eventId, 'eventId');
  const spaceId = text(record.spaceId, 'spaceId');
  const payloadDigest = typeof record.payloadDigest === 'string' && DIGEST.test(record.payloadDigest)
    ? record.payloadDigest : bad('payload-digest');
  const mode = record.mode;
  if (typeof mode !== 'string' || !(DELIVERY_MODES as readonly string[]).includes(mode)) bad('mode');
  const attemptNo = integer(record.attemptNo, 'attemptNo', 1);
  const redeliveryOf = record.redeliveryOf === undefined ? undefined : text(record.redeliveryOf, 'redeliveryOf');
  if (attemptNo === 1 && redeliveryOf !== undefined) bad('redelivery-of');
  if (attemptNo > 1 && redeliveryOf === undefined) bad('redelivery-of');
  const runNamespace = recipient.runNamespace;
  if (runNamespace !== 'core' && runNamespace !== 'service') bad('run-namespace');
  const recipientId = text(recipient.id, 'recipient.id');
  const runId = text(recipient.runId, 'recipient.runId');
  if (recipientId !== `${runNamespace}:${runId}`) bad('recipient-identity');
  const assignmentId = recipient.assignmentId === undefined ? undefined : text(recipient.assignmentId, 'assignmentId');
  const leaseEpoch = recipient.leaseEpoch === undefined ? undefined : integer(recipient.leaseEpoch, 'leaseEpoch', 0);
  const ownerEpoch = recipient.ownerEpoch === undefined ? undefined : integer(recipient.ownerEpoch, 'ownerEpoch', 0);
  if (recipient.kind === 'router' && runNamespace === 'service' && ownerEpoch === undefined) bad('service-epoch');
  if (recipient.kind === 'worker' && ownerEpoch !== undefined) bad('worker-epoch');
  const taskId = subject.taskId === undefined ? undefined : text(subject.taskId, 'taskId');
  const taskRevision = subject.taskRevision === undefined ? undefined : integer(subject.taskRevision, 'taskRevision', 1);
  if ((subject.kind === 'task') !== (taskId !== undefined && taskRevision !== undefined)) bad('subject-task');
  if (subject.kind === 'space_router' && (taskId !== undefined || taskRevision !== undefined)) bad('router-subject-task');
  if (recipient.kind === 'worker' && (assignmentId === undefined || leaseEpoch === undefined)) bad('worker-assignment');
  if (recipient.kind === 'router' && (assignmentId !== undefined || leaseEpoch !== undefined)) bad('router-assignment');
  if (runNamespace !== 'core' && recipient.kind === 'worker') bad('worker-namespace');
  if (recipient.kind === 'worker' && subject.kind !== 'task') bad('worker-subject');
  if (!ID.test(recipientId)) bad('recipient-id');
  return {
    schemaVersion: DELIVERY_SCHEMA,
    operationId, inputRef, eventId, spaceId,
    subject: { kind: subject.kind, ...(taskId === undefined ? {} : { taskId }), ...(taskRevision === undefined ? {} : { taskRevision }) },
    recipient: {
      kind: recipient.kind, id: recipientId, runNamespace, runId,
      ...(assignmentId === undefined ? {} : { assignmentId }), ...(leaseEpoch === undefined ? {} : { leaseEpoch }),
      ...(ownerEpoch === undefined ? {} : { ownerEpoch }),
    },
    payloadDigest, mode: mode as DeliveryMode, attemptNo,
    ...(redeliveryOf === undefined ? {} : { redeliveryOf }),
  };
}

/** Canonical envelope bytes are what the child acknowledges; nothing mutable is included. */
export function canonicalEnvelope(envelope: DeliveryEnvelope): string {
  return stableJson(parseDeliveryEnvelope(envelope));
}
