/**
 * Trusted evidence verification for F1b.
 *
 * A child process can only prove something by producing a durable record the host can re-read and
 * re-hash. Claims arriving over IPC are never evidence by themselves: every figure below is
 * recomputed from the bytes on disk, and the entry must be bound to this delivery, run, session,
 * turn and revision.
 *
 * Two different records are used on purpose:
 *  - a run-local `delivery-inbox.jsonl` ledger proves the persistent receive (queued);
 *  - the Pi session JSONL proves the user turn actually entered the model context (observed).
 * `queued` is therefore never confused with "the model has seen it".
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AppError } from '../contracts/errors.ts';
import { jsonDigest, sha256Hex } from '../contracts/text.ts';
import type { RunKey } from '../contracts/sql/e009-runkey.ts';
import { deliveryIdOf, envelopeDigest } from './envelope.ts';
import type { DeliveryEnvelope } from './envelope.ts';

const DIGEST = /^[a-f0-9]{64}$/;
export const INBOX_LEDGER = 'delivery-inbox.jsonl';

export interface SessionRecord {
  readonly entry: Record<string, unknown>;
  readonly line: string;
  readonly lineSha256: string;
  readonly index: number;
}

export interface SessionDocument {
  readonly file: string;
  readonly header: Record<string, unknown>;
  readonly records: readonly SessionRecord[];
}

export function sha256Bytes(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A session file must be a real JSONL file inside this run's own session directory. */
export function assertSessionFile(sessionDir: string, sessionFile: string): string {
  const dir = realpathSync(resolve(sessionDir));
  if (!existsSync(sessionFile)) throw new AppError('E_EVIDENCE_INVALID', 'Session file does not exist', { details: { reason: 'session-missing' } });
  const file = realpathSync(resolve(sessionFile));
  const rel = relative(dir, file);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new AppError('E_EVIDENCE_INVALID', 'Session file escapes the run session directory', { details: { reason: 'session-path' } });
  }
  if (!file.endsWith('.jsonl')) throw new AppError('E_EVIDENCE_INVALID', 'Session evidence is not JSONL', { details: { reason: 'session-extension' } });
  if (!statSync(file).isFile()) throw new AppError('E_EVIDENCE_INVALID', 'Session evidence is not a file', { details: { reason: 'session-file' } });
  return file;
}

export function readSession(sessionDir: string, sessionFile: string): SessionDocument {
  const file = assertSessionFile(sessionDir, sessionFile);
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length === 0) throw new AppError('E_EVIDENCE_INVALID', 'Session file is empty', { details: { reason: 'session-empty' } });
  let header: Record<string, unknown>;
  try { header = JSON.parse(lines[0]) as Record<string, unknown>; } catch {
    throw new AppError('E_EVIDENCE_INVALID', 'Session header is not complete JSON', { details: { reason: 'session-header' } });
  }
  if (header.type !== 'session' || typeof header.id !== 'string') {
    throw new AppError('E_EVIDENCE_INVALID', 'Session header lacks its identity', { details: { reason: 'session-header-shape' } });
  }
  const records: SessionRecord[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(line) as Record<string, unknown>; } catch {
      throw new AppError('E_EVIDENCE_INVALID', 'Session contains an unreadable record', { details: { reason: 'session-record-json', index } });
    }
    if (typeof parsed.id !== 'string') {
      throw new AppError('E_EVIDENCE_INVALID', 'Session record lacks an entry id', { details: { reason: 'session-record-id', index } });
    }
    records.push({ entry: parsed, line, lineSha256: sha256Bytes(line), index: records.length });
  }
  return { file, header, records };
}

export function findRecord(document: SessionDocument, entryId: unknown): SessionRecord {
  if (typeof entryId !== 'string' || entryId.length === 0 || entryId.length > 256) {
    throw new AppError('E_EVIDENCE_INVALID', 'Evidence entry id is invalid', { details: { reason: 'entry-id' } });
  }
  const record = document.records.find(item => String(item.entry.id) === entryId);
  if (!record) throw new AppError('E_EVIDENCE_INVALID', 'Claimed session record is absent', { details: { reason: 'entry-missing', entryId } });
  return record;
}

function assertClaimDigest(record: SessionRecord, claimed: unknown): void {
  if (typeof claimed !== 'string' || !DIGEST.test(claimed) || record.lineSha256 !== claimed) {
    throw new AppError('E_EVIDENCE_INVALID', 'Claimed session record digest does not match the bytes', {
      details: { reason: 'entry-digest', entryId: record.entry.id },
    });
  }
}

function payloadTextDigest(content: unknown): string {
  if (typeof content === 'string') return sha256Bytes(Buffer.from(content, 'utf8'));
  if (Array.isArray(content)) {
    const text = content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') ? String((part as { text: string }).text) : '').join('');
    return sha256Bytes(Buffer.from(text, 'utf8'));
  }
  return '';
}

function detailsOf(record: SessionRecord): Record<string, unknown> {  const details = record.entry.details ?? record.entry.data;
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    throw new AppError('E_EVIDENCE_INVALID', 'Delivery record lacks trusted details', { details: { reason: 'entry-details' } });
  }
  return details as Record<string, unknown>;
}

/* ------------------------------------------------------------------ inbox ---- */

export interface InboxClaim {
  readonly sessionDir: string;
  readonly ledgerSha256: string;
  readonly inboxRef: string;
  readonly at: string;
  readonly mode: string;
  /** Optional on a caller claim; the host re-reads it from the ledger record. */
  readonly sessionId?: string;
  /** Exact ledger line length; optional on a claim because the host recomputes it. */
  readonly bytes?: number;
}

interface LedgerRecord {
  readonly record: Record<string, unknown>;
  readonly lineSha256: string;
  readonly bytes: number;
}

function ledgerPath(sessionDir: string): string {
  const dir = realpathSync(resolve(sessionDir));
  const file = join(dir, INBOX_LEDGER);
  if (!existsSync(file)) throw new AppError('E_EVIDENCE_INVALID', 'Inbox ledger does not exist', { details: { reason: 'inbox-missing' } });
  const real = realpathSync(file);
  if (relative(dir, real) !== INBOX_LEDGER) throw new AppError('E_EVIDENCE_INVALID', 'Inbox ledger escapes the session directory', { details: { reason: 'inbox-path' } });
  return real;
}

function readLedger(sessionDir: string): LedgerRecord[] {
  const file = ledgerPath(sessionDir);
  const out: LedgerRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push({ record: JSON.parse(line) as Record<string, unknown>, lineSha256: sha256Bytes(line), bytes: Buffer.byteLength(line, 'utf8') }); } catch {
      throw new AppError('E_EVIDENCE_INVALID', 'Inbox ledger contains an unreadable record', { details: { reason: 'inbox-json' } });
    }
  }
  return out;
}

function assertInboxRecord(record: Record<string, unknown>, envelope: DeliveryEnvelope): void {
  if (record.schemaVersion !== 'pisa.delivery-inbox.v1') {
    throw new AppError('E_EVIDENCE_INVALID', 'Inbox record schema is unknown', { details: { reason: 'inbox-schema' } });
  }
  if (record.deliveryId !== deliveryIdOf(envelope)) {
    throw new AppError('E_EVIDENCE_INVALID', 'Inbox record names another delivery', { details: { reason: 'inbox-delivery' } });
  }
  if (record.envelopeDigest !== envelopeDigest(envelope)) {
    throw new AppError('E_EVIDENCE_INVALID', 'Inbox record names another envelope', { details: { reason: 'inbox-digest' } });
  }
  if (record.runNamespace !== envelope.recipient.runNamespace || record.runId !== envelope.recipient.runId) {
    throw new AppError('E_EVIDENCE_INVALID', 'Inbox record belongs to another run', { details: { reason: 'inbox-run' } });
  }
  if (typeof record.acceptedBy !== 'string' || !['prompt', 'steer', 'followUp', 'replay'].includes(record.acceptedBy)) {
    throw new AppError('E_EVIDENCE_INVALID', 'Inbox record lacks an accepted delivery mode', { details: { reason: 'inbox-mode' } });
  }
}

/** `queued` is backed only by the complete persisted inbox ledger record. */
export function verifyInboxRecord(input: {
  readonly sessionDir: string;
  readonly ledgerSha256: string;
  readonly envelope: DeliveryEnvelope;
}): InboxClaim {
  const matches = scanInboxRecords(input.sessionDir, input.envelope);
  if (matches.length !== 1) {
    throw new AppError('E_EVIDENCE_INVALID', 'Inbox ledger does not hold exactly one record for this delivery', {
      details: { reason: 'inbox-cardinality', count: matches.length },
    });
  }
  const claim = matches[0];
  if (claim.ledgerSha256 !== input.ledgerSha256) {
    throw new AppError('E_EVIDENCE_INVALID', 'Claimed inbox ledger digest does not match the bytes', { details: { reason: 'inbox-digest-claim' } });
  }
  return claim;
}

/**
 * Recovery lookup: scan this run's own inbox ledger for the delivery. More than one record is
 * ambiguous evidence, never a choice; zero records cannot prove acceptance.
 */
export function scanInboxRecords(sessionDir: string, envelope: DeliveryEnvelope): InboxClaim[] {
  let records: LedgerRecord[];
  try { records = readLedger(sessionDir); } catch { return []; }
  const claims: InboxClaim[] = [];
  for (const { record, lineSha256, bytes } of records) {
    if (record.deliveryId !== deliveryIdOf(envelope)) continue;
    try { assertInboxRecord(record, envelope); } catch { continue; }
    claims.push({
      sessionDir: realpathSync(resolve(sessionDir)), ledgerSha256: lineSha256,
      inboxRef: `inbox:${lineSha256}`, at: String(record.at ?? ''), mode: String(record.acceptedBy ?? ''),
      sessionId: String(record.sessionId ?? ''), bytes,
    });
  }
  return claims;
}

/** Evidence must come from the supervised run's own directory, not a caller-supplied lookalike. */
export function assertSupervisedSessionDir(expected: string, actual: string): string {
  const left = realpathSync(resolve(expected));
  if (!existsSync(actual)) throw new AppError('E_EVIDENCE_INVALID', 'Evidence directory does not exist', { details: { reason: 'session-dir-missing' } });
  const right = realpathSync(resolve(actual));
  if (left !== right) {
    throw new AppError('E_EVIDENCE_INVALID', 'Evidence directory is not the supervised run directory', {
      details: { reason: 'session-dir-binding' },
    });
  }
  return right;
}

/* --------------------------------------------------------------- observed ---- */

export interface ObservedClaim {
  readonly sessionFile: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly userEntryId: string;
  readonly userEntrySha256: string;
  readonly userBytes: number;
  readonly inboxDigest: string;
  readonly assistantEntryId: string | null;
}

/**
 * `observed` needs the actual user message that participates in the model context, immediately
 * after this delivery's context marker. The inbox marker alone is not inclusion.
 */
export function verifyObservedRecord(input: {
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly sessionId: string;
  readonly envelope: DeliveryEnvelope;
  readonly inboxDigest: string;
  readonly turnId: string;
  readonly userEntryId: string;
  readonly userEntrySha256: string;
}): ObservedClaim {
  const document = readSession(input.sessionDir, input.sessionFile);
  if (String(document.header.id) !== input.sessionId) {
    throw new AppError('E_EVIDENCE_INVALID', 'Session header does not match the claimed session', { details: { reason: 'session-id' } });
  }
  const user = findRecord(document, input.userEntryId);
  assertClaimDigest(user, input.userEntrySha256);
  if (user.entry.type !== 'message') throw new AppError('E_EVIDENCE_INVALID', 'Observed evidence is not a session message', { details: { reason: 'observed-type' } });
  const message = user.entry.message as Record<string, unknown> | undefined;
  if (!message || message.role !== 'user') throw new AppError('E_EVIDENCE_INVALID', 'Observed evidence is not a user turn', { details: { reason: 'observed-role' } });
  // The context marker must be the nearest delivery marker before this user turn, and no other
  // user turn may sit between them. Non-message metadata entries are allowed in between.
  let markerIndex = -1;
  for (let index = user.index - 1; index >= 0; index -= 1) {
    const entry = document.records[index].entry;
    if (entry.type !== 'custom' || entry.customType !== 'pisa.delivery.context') continue;
    const candidate = entry.data as Record<string, unknown> | undefined;
    if (candidate?.deliveryId === deliveryIdOf(input.envelope)) { markerIndex = index; break; }
  }
  if (markerIndex < 0) throw new AppError('E_EVIDENCE_INVALID', 'No delivery context marker precedes the observed turn', { details: { reason: 'context-marker-missing' } });
  for (let index = markerIndex + 1; index < user.index; index += 1) {
    const entry = document.records[index].entry;
    if (entry.type === 'message') {
      const body = entry.message as { role?: unknown; content?: unknown } | undefined;
      if (body?.role === 'user' && payloadTextDigest(body.content) === input.envelope.payloadDigest && String(entry.id) !== String(user.entry.id)) {
        throw new AppError('E_EVIDENCE_INVALID', 'The same delivered text appears twice before the observed turn', { details: { reason: 'context-marker-duplicate', ids: [String(entry.id), String(user.entry.id)], indexes: [index, user.index] } });
      }
    }
  }
  const marker = document.records[markerIndex];
  const details = detailsOf(marker);
  if (details.deliveryId !== deliveryIdOf(input.envelope) || details.inboxDigest !== input.inboxDigest) {
    throw new AppError('E_EVIDENCE_INVALID', 'Context marker belongs to another delivery or inbox record', { details: { reason: 'context-marker-binding' } });
  }
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') ? String((part as { text: string }).text) : '').join('')
      : '';
  if (sha256Bytes(Buffer.from(content, 'utf8')) !== input.envelope.payloadDigest) {
    throw new AppError('E_EVIDENCE_INVALID', 'Observed turn text differs from the delivered payload', { details: { reason: 'observed-payload' } });
  }
  let assistantEntryId: string | null = null;
  for (let index = user.index + 1; index < document.records.length; index += 1) {
    const candidate = document.records[index].entry;
    if (candidate.type === 'message') {
      const body = candidate.message as { role?: unknown } | undefined;
      if (body?.role === 'assistant') { assistantEntryId = String(candidate.id); break; }
    }
  }
  return {
    sessionFile: document.file, sessionId: input.sessionId, turnId: input.turnId,
    userEntryId: input.userEntryId, userEntrySha256: input.userEntrySha256,
    userBytes: Buffer.byteLength(user.line, 'utf8'), inboxDigest: input.inboxDigest, assistantEntryId,
  };
}

export function scanObservedRecord(sessionDir: string, envelope: DeliveryEnvelope): ObservedClaim | null {
  let names: string[];
  try { names = readdirSync(realpathSync(resolve(sessionDir))); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.jsonl') || name === INBOX_LEDGER) continue;
    const file = join(realpathSync(resolve(sessionDir)), name);
    let document: SessionDocument;
    try { document = readSession(sessionDir, file); } catch { continue; }
    const payload = envelope.payloadDigest;
    for (const record of document.records) {
      const entry = record.entry;
      if (entry.type !== 'custom' || entry.customType !== 'pisa.delivery.context') continue;
      const details = entry.data as Record<string, unknown> | undefined;
      if (details?.deliveryId !== deliveryIdOf(envelope) || typeof details?.inboxDigest !== 'string') continue;
      for (let index = record.index + 1; index < document.records.length; index += 1) {
        const candidate = document.records[index].entry;
        if (candidate.type !== 'message') continue;
        const body = candidate.message as { role?: unknown; content?: unknown } | undefined;
        if (body?.role !== 'user') continue;
        if (payloadTextDigest(body.content) !== payload) continue;
        let assistantEntryId: string | null = null;
        for (let next = index + 1; next < document.records.length; next += 1) {
          const after = document.records[next].entry;
          if (after.type === 'message' && (after.message as { role?: unknown } | undefined)?.role === 'assistant') {
            assistantEntryId = String(after.id); break;
          }
        }
        return {
          sessionFile: document.file, sessionId: String(document.header.id), turnId: String(candidate.id),
          userEntryId: String(candidate.id), userEntrySha256: document.records[index].lineSha256,
          userBytes: Buffer.byteLength(document.records[index].line, 'utf8'),
          inboxDigest: String(details.inboxDigest), assistantEntryId,
        };
      }
    }
  }
  return null;
}

/* --------------------------------------------------------------- adoption ---- */

export interface AdoptionArtifact {
  readonly schemaVersion: 'pisa.delivery-adoption.v1';
  readonly deliveryId: string;
  readonly runNamespace: 'core' | 'service';
  readonly runId: string;
  readonly sessionId: string;
  readonly inboxDigest: string;
  readonly userEntryId: string;
  readonly assistantEntryId: string | null;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly adoptedRevision: number;
  readonly assignmentId: string;
  readonly leaseEpoch: number;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly toolCalls: number };
  readonly toolResultDigests: readonly string[];
  readonly createdAt: string;
}

/**
 * The adoption record is a host-written artifact, not a model assertion. It must link the exact
 * observed turn and the original assignment, and its revision must cover the delivery revision.
 */
export function verifyAdoptionBytes(bytes: Uint8Array, expected: {
  readonly digest: string;
  readonly deliveryId: string;
  readonly runKey: RunKey;
  readonly sessionId: string;
  readonly inboxDigest: string;
  readonly userEntryId: string;
  readonly assistantEntryId: string | null;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly adoptedRevision: number;
  readonly assignmentId: string;
  readonly leaseEpoch: number;
}): AdoptionArtifact {
  if (sha256Bytes(bytes) !== expected.digest) {
    throw new AppError('E_EVIDENCE_INVALID', 'Adoption artifact bytes do not match the claimed digest', { details: { reason: 'adoption-digest' } });
  }
  let parsed: AdoptionArtifact;
  try { parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as AdoptionArtifact; } catch {
    throw new AppError('E_EVIDENCE_INVALID', 'Adoption artifact is not JSON', { details: { reason: 'adoption-json' } });
  }
  if (!parsed || parsed.schemaVersion !== 'pisa.delivery-adoption.v1') {
    throw new AppError('E_EVIDENCE_INVALID', 'Adoption artifact schema is unknown', { details: { reason: 'adoption-schema' } });
  }
  const problems: string[] = [];
  if (parsed.deliveryId !== expected.deliveryId) problems.push('delivery');
  if (parsed.runNamespace !== expected.runKey.runNamespace || parsed.runId !== expected.runKey.runId) problems.push('run');
  if (parsed.sessionId !== expected.sessionId) problems.push('session');
  if (parsed.inboxDigest !== expected.inboxDigest) problems.push('inbox');
  if (parsed.userEntryId !== expected.userEntryId) problems.push('user-entry');
  if (parsed.assistantEntryId !== expected.assistantEntryId) problems.push('assistant-entry');
  if (parsed.taskId !== expected.taskId) problems.push('task');
  if (!Number.isSafeInteger(parsed.taskRevision) || parsed.taskRevision !== expected.taskRevision) problems.push('task-revision');
  // Adoption is exactly the requested revision: a higher number needs its own trusted transition,
  // not a model- or helper-supplied number.
  if (!Number.isSafeInteger(parsed.adoptedRevision) || parsed.adoptedRevision !== expected.adoptedRevision) problems.push('adopted-revision');
  if (parsed.assignmentId !== expected.assignmentId) problems.push('assignment');
  if (parsed.leaseEpoch !== expected.leaseEpoch) problems.push('lease');
  for (const key of ['inputTokens', 'outputTokens', 'toolCalls'] as const) {
    if (!Number.isSafeInteger(parsed.usage?.[key]) || parsed.usage[key] < 0) problems.push('usage-' + key);
  }
  if (!Array.isArray(parsed.toolResultDigests) || parsed.toolResultDigests.some(item => typeof item !== 'string' || !DIGEST.test(item))) problems.push('tool-results');
  if (typeof parsed.createdAt !== 'string' || Number.isNaN(Date.parse(parsed.createdAt))) problems.push('created-at');
  if (problems.length > 0) {
    throw new AppError('E_EVIDENCE_INVALID', 'Adoption artifact is not bound to the observed delivery', { details: { reason: 'adoption-binding', problems } });
  }
  return parsed;
}

/** Kept for callers that need a canonical digest of arbitrary evidence bytes. */
export function evidenceDigest(value: unknown): string {
  return sha256Hex(typeof value === 'string' ? value : jsonDigest(value));
}
