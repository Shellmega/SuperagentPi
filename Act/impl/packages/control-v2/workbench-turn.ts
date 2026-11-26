import { readSession } from '../delivery-v2/evidence.ts';
import { createHash } from 'node:crypto';

interface Entry {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly customType?: unknown;
  readonly message?: unknown;
}

export function roleOf(entry: Entry): unknown {
  return entry.type === 'message' ? (entry.message as { role?: unknown } | undefined)?.role : undefined;
}

export function messageText(entry: Entry): string {
  const value = (entry.message as { content?: unknown } | undefined)?.content;
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => typeof part?.text === 'string' ? part.text : '').join('');
}

export function isDeliveryMarker(entry: Entry): boolean {
  return entry.type === 'custom' && entry.customType === 'pisa.delivery.context';
}

/** A delivery owns its marked segment. A repeated payload in an earlier segment is independent. */
export function deliveryUser<T extends Entry>(entries: readonly T[], markerId: unknown, digest: string): T | undefined {
  const marker = entries.findIndex(entry => entry.id === markerId && isDeliveryMarker(entry));
  if (marker < 0) return undefined;
  let user: T | undefined;
  for (let i = marker + 1; i < entries.length && !isDeliveryMarker(entries[i]); i += 1) {
    const entry = entries[i];
    if (roleOf(entry) !== 'user') continue;
    const matches = createHash('sha256').update(messageText(entry)).digest('hex') === digest;
    if (user && matches) return undefined;
    if (!user && !matches) return undefined;
    if (!user) user = entry;
  }
  return user;
}

/** Tool-only assistants may precede the body; a later user starts a different turn. */
export function turnAssistant<T extends Entry>(entries: readonly T[], userId: unknown, requireText = false): T | undefined {
  const user = entries.findIndex(entry => entry.id === userId && roleOf(entry) === 'user');
  if (user < 0) return undefined;
  for (let i = user + 1; i < entries.length; i += 1) {
    if (isDeliveryMarker(entries[i])) return undefined;
    const role = roleOf(entries[i]);
    if (role === 'user') return undefined;
    if (role === 'assistant' && (!requireText || messageText(entries[i]).trim())) return entries[i];
  }
  return undefined;
}

/** The observed fact names the durable user line by SHA. Read it from the supervised run. */
export function workbenchTurn(sessionDir: string, deliveryId: string, file: string, sessionId: string, userLineDigest: string, inboxDigest: string) {
  const doc = readSession(sessionDir, file);
  if (doc.header.id !== sessionId) return null;
  const entries = doc.records.map(r => r.entry);
  const user = doc.records.find(r => r.lineSha256 === userLineDigest)?.entry;
  if (!user || roleOf(user) !== 'user') return null;
  const marked = entries.filter(e => isDeliveryMarker(e) && (e.data as { deliveryId?: unknown } | undefined)?.deliveryId === deliveryId);
  if (marked.length !== 1 || (marked[0].data as { inboxDigest?: unknown } | undefined)?.inboxDigest !== inboxDigest) return null;
  const digest = createHash('sha256').update(messageText(user)).digest('hex');
  if (deliveryUser(entries, marked[0].id, digest) !== user) return null;
  return { user, assistant:turnAssistant(entries, user.id, true) };
}
