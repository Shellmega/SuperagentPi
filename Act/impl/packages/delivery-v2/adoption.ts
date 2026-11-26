/**
 * Runtime F1.adoption producer.
 *
 * Reads the already-observed turn from disk, derives the structured receipt (assistant entry and
 * usage) and writes an immutable artifact + artifact_version. This is host code: no model output or
 * caller-supplied "adopted" string is accepted. `coordinator.adopt` still re-reads and verifies the
 * bytes before settling.
 */
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { stableJson } from '../contracts/text.ts';
import { readSession, findRecord } from './evidence.ts';
import type { DeliveryEnvelope } from './envelope.ts';
import type { DeliveryRow } from './coordinator.ts';

export interface AdoptionProducerInput {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly envelope: DeliveryEnvelope;
  readonly row: DeliveryRow;
  readonly observed: {
    readonly sessionDir: string; readonly sessionFile: string; readonly sessionId: string;
    readonly userEntryId: string; readonly assistantEntryId: string | null; readonly inboxDigest: string;
  };
  readonly evidenceDir: string;
}

export interface ProducedAdoption {
  readonly artifactId: string;
  readonly digest: string;
  readonly bytes: Uint8Array;
  readonly path: string;
  readonly document: Record<string, unknown>;
}

export async function produceAdoptionArtifact(input: AdoptionProducerInput): Promise<ProducedAdoption> {
  if (input.row.turnId === null) throw new AppError('E_EVIDENCE_INVALID', 'Adoption requires an observed turn', { details: { deliveryId: input.row.id } });
  // The session file is rewritten when a turn settles; wait until the assistant record is stably
  // readable rather than treating a transient partial file as "no adoption".
  const deadline = Date.now() + 5_000;
  let document = readSession(input.observed.sessionDir, input.observed.sessionFile);
  let user = findRecord(document, input.observed.userEntryId);
  for (;;) {
    const found = scanAssistant(document, user.index);
    if (found !== null) break;
    if (Date.now() >= deadline) throw new AppError('E_EVIDENCE_INVALID', 'Adoption producer could not find the observed assistant entry', { details: { reason: 'assistant-entry' } });
    await new Promise(resolve => setTimeout(resolve, 50));
    try {
      document = readSession(input.observed.sessionDir, input.observed.sessionFile);
      user = findRecord(document, input.observed.userEntryId);
    } catch { /* a rewrite can expose a transient partial file; retry within the deadline */ }
  }
  let assistantEntryId = input.observed.assistantEntryId;
  const usage = { inputTokens: 0, outputTokens: 0, toolCalls: 0 };
  const toolResultDigests: string[] = [];
  let assistantUsage: Record<string, unknown> | undefined;
  for (let index = user.index + 1; index < document.records.length; index += 1) {
    const entry = document.records[index].entry;
    if (entry.type !== 'message') continue;
    const message = entry.message as Record<string, unknown> | undefined;
    if (message?.role === 'assistant') {
      assistantEntryId ??= String(entry.id);
      assistantUsage = message.usage as Record<string, unknown> | undefined;
      break;
    }
  }
  if (assistantUsage) {
    const read = (key: string): number => {
      const value = assistantUsage?.[key];
      return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
    };
    usage.inputTokens = read('input') || read('inputTokens') || read('prompt_tokens');
    usage.outputTokens = read('output') || read('outputTokens') || read('completion_tokens');
  }
  if (assistantEntryId === null) {
    throw new AppError('E_EVIDENCE_INVALID', 'Adoption producer could not find the observed assistant entry', {
      details: { reason: 'assistant-entry' },
    });
  }
  if (typeof input.observed.assistantEntryId === 'string' && assistantEntryId !== input.observed.assistantEntryId) {
    throw new AppError('E_EVIDENCE_INVALID', 'Adoption producer re-read a different assistant entry', {
      details: { reason: 'assistant-entry-drift' },
    });
  }
  const adoption = {
    schemaVersion: 'pisa.delivery-adoption.v1',
    deliveryId: input.row.id,
    runNamespace: input.envelope.recipient.runNamespace,
    runId: input.envelope.recipient.runId,
    sessionId: input.observed.sessionId,
    inboxDigest: input.observed.inboxDigest,
    userEntryId: input.row.turnId,
    assistantEntryId,
    taskId: input.row.taskId,
    taskRevision: input.row.taskRevision,
    adoptedRevision: input.row.taskRevision,
    assignmentId: input.envelope.recipient.assignmentId,
    leaseEpoch: input.envelope.recipient.leaseEpoch,
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      toolCalls: toolResultDigests.length,
    },
    toolResultDigests,
    createdAt: new Date(input.clock.now()).toISOString(),
  };
  const bytes = Buffer.from(stableJson(adoption), 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const artifactId = 'adopt-' + digest.slice(0, 32);
  mkdirSync(input.evidenceDir, { recursive: true });
  const path = join(input.evidenceDir, `adoption-${input.row.id}.json`);
  writeFileSync(path, bytes);
  input.db.prepare('INSERT OR IGNORE INTO artifact(id,digest,media_type,size,created_at) VALUES(?,?,?,?,?)')
    .run(artifactId, digest, 'application/json', bytes.length, adoption.createdAt);
  input.db.prepare('INSERT OR IGNORE INTO artifact_version(id,artifact_id,version,manifest_json,producer_run_id,parents_json,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(`${artifactId}-v1`, artifactId, 1, '{}', input.envelope.recipient.runId, '[]', adoption.createdAt);
  return { artifactId, digest, bytes, path, document: adoption };
}

function scanAssistant(document: ReturnType<typeof readSession>, userIndex: number): string | null {
  for (let index = userIndex + 1; index < document.records.length; index += 1) {
    const entry = document.records[index].entry;
    if (entry.type === 'message' && (entry.message as { role?: unknown } | undefined)?.role === 'assistant') return String(entry.id);
  }
  return null;
}
