/**
 * F1b child entry: the same SDK/IPC supervision contract as the F1d entry, plus delivery.
 *
 * Delivery is deliberately not a raw prompt call:
 *  1. persist a non-context inbox marker (`pisa.delivery.inbox`) and prove the JSONL line by
 *     re-reading the file; only then send DELIVERY_ACK;
 *  2. persist a context marker (`pisa.delivery.context`) immediately before the user message;
 *  3. enter the text exactly once through prompt() when idle, or steer()/followUp() when the real
 *     session is streaming, then report the actual user entry id and line digest as observed.
 *
 * The inbox marker carries metadata only, so the same delivery cannot be consumed twice as both a
 * custom message and a user turn. No database handle and no run identity are accepted from here.
 */
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { SessionManager, defineTool } from '@earendil-works/pi-coding-agent';
import type { AgentSession, SessionEntry, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { SystemClock } from '../contracts/clock.ts';
import { startSession } from '../pi-adapter/session.ts';
import { connectChild } from '../runner-v2/ipc.ts';
import type { ChildConnection, Frame } from '../runner-v2/ipc.ts';

const MAX_PROMPT_CHARS = 2000;
const MAX_PROMPTS = 32;

interface ChildConfig {
  readonly runKey: { readonly runNamespace: 'core' | 'service'; readonly runId: string };
  readonly protocol: string;
  readonly catalogProfile: string;
  readonly role: 'router' | 'worker';
  readonly taskId?: string;
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly tools: readonly string[];
  readonly modelHeaders?: Readonly<Record<string, string>>;
  readonly runDir: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly evidenceDir: string;
  readonly logPath: string;
  readonly ipcPort: number;
  readonly nonce: string;
  readonly capabilityBaseUrl: string;
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number; readonly taskRevision?: number };
  readonly behaviour: string;
}

const configPath = process.argv[2];
if (!configPath) process.exit(64);
const config = JSON.parse(readFileSync(configPath, 'utf8')) as ChildConfig;
const require = createRequire(import.meta.url);
const clock = new SystemClock();
const log = (message: string): void => {
  try { appendFileSync(config.logPath, `${new Date().toISOString()} ${message}\n`); } catch { /* logging must not kill the child */ }
};
log(`f1b child start pid=${process.pid} role=${config.role} profile=${config.catalogProfile}`);
if (config.behaviour !== 'normal') {
  log('f1b child entry only implements the normal behaviour');
  process.exit(65);
}

interface PendingTool { resolve: (value: unknown) => void }
const pendingTools = new Map<string, PendingTool>();
let connection: ChildConnection | null = null;
let session: AgentSession | null = null;
let manager: SessionManager | null = null;
let startedAt: string | null = null;
let prompts = 0;
const delivered = new Map<string, { inboxDigest: string; observed: boolean }>();

function send(frame: Frame): void {
  connection?.send(frame);
}

function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }

const INBOX_FILE = 'delivery-inbox.jsonl';
function ledgerFile(): string { return join(config.sessionDir, INBOX_FILE); }

function readLedger(): Array<{ record: Record<string, unknown>; line: string; sha256: string }> {
  let text: string;
  try { text = readFileSync(ledgerFile(), 'utf8'); } catch { return []; }
  const out: Array<{ record: Record<string, unknown>; line: string; sha256: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push({ record: JSON.parse(line) as Record<string, unknown>, line, sha256: sha256(line) }); } catch { /* torn line is not evidence */ }
  }
  return out;
}

function findInbox(deliveryId: string): { record: Record<string, unknown>; sha256: string } | null {
  const found = readLedger().filter(item => item.record.deliveryId === deliveryId);
  return found.length === 1 ? found[0] : null;
}

/** The trusted adapter writes the durable receive record itself; Pi's session is the turn proof. */
function writeInbox(deliveryId: string, envelopeDigest: string, mode: string): { repo: Record<string, unknown>; sha256: string } {
  const record = {
    schemaVersion: 'pisa.delivery-inbox.v1', deliveryId, envelopeDigest,
    runNamespace: config.runKey.runNamespace, runId: config.runKey.runId,
    sessionId: session?.sessionId ?? '', acceptedBy: mode, at: new Date().toISOString(),
  };
  const line = JSON.stringify(record);
  // fsync the receive record: this is process-crash durability, not a claim about power loss.
  const fd = openSync(ledgerFile(), 'a');
  try { writeSync(fd, line + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  // Re-read the exact bytes: a write that cannot be observed is not an acknowledgement.
  const found = readLedger().find(item => item.line === line);
  if (!found) throw new Error('inbox record was not durably readable');
  return { repo: record, sha256: found.sha256 };
}

/** Read the exact JSONL line for an entry id; a claim without a disk line is worthless. */
function entryLine(entryId: string): { line: string; sha256: string } | null {
  const file = manager?.getSessionFile();
  if (!file) return null;
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { id?: unknown };
      if (String(parsed.id) === entryId) return { line, sha256: sha256(line) };
    } catch { /* ignore a torn line; the host will reject an unprovable entry */ }
  }
  return null;
}

function waitForLine(entryId: string, timeoutMs = 5_000): Promise<{ line: string; sha256: string }> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const found = entryLine(entryId);
      if (found) { resolve(found); return; }
      if (Date.now() >= deadline) { reject(new Error(`session record ${entryId} was not durably readable`)); return; }
      setTimeout(attempt, 25);
    };
    attempt();
  });
}

function sdkPackageVersion(): string {
  try { return String(require('@earendil-works/pi-coding-agent/package.json').version ?? 'unknown'); } catch { return 'unknown'; }
}

/** Business tools are host proxies; the model cannot choose actor, epoch or namespace. */
function proxyTool(name: string): ToolDefinition<any, unknown, any> {
  return defineTool({
    name,
    label: name,
    description: `Host-proxied tool ${name}`,
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: 'task id' })),
      threadId: Type.Optional(Type.String({ description: 'thread id' })),
    }),
    execute: async (toolCallId: string, params: unknown) => {
      const reply = await new Promise<unknown>((resolve, reject) => {
        pendingTools.set(toolCallId, { resolve });
        try {
          send({ type: 'TOOL_CALL', toolCallId, name, params });
        } catch (error) {
          pendingTools.delete(toolCallId);
          reject(error);
          return;
        }
        setTimeout(() => {
          if (pendingTools.delete(toolCallId)) reject(new Error('tool proxy timeout'));
        }, 15_000);
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify(reply) }], details: { proxied: true } };
    },
  });
}

function sessionEntries(): readonly SessionEntry[] {
  return manager?.getEntries() ?? [];
}

function userText(entry: SessionEntry): string {
  if (entry.type !== 'message') return '';
  const content = (entry as { message?: { content?: unknown } }).message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') ? String((part as { text: string }).text) : '').join('');
  return '';
}

function userEntryAfter(markerId: string, textDigest: string): SessionEntry | undefined {
  const entries = sessionEntries();
  const index = entries.findIndex(entry => entry.id === markerId);
  if (index < 0) return undefined;
  for (let cursor = index + 1; cursor < entries.length; cursor += 1) {
    const entry = entries[cursor];
    if (entry.type !== 'message') continue;
    const message = (entry as { message?: { role?: string } }).message;
    if (message?.role === 'user' && sha256(userText(entry)) === textDigest) return entry;
  }
  return undefined;
}

function waitForUserEntry(markerId: string, textDigest: string, timeoutMs = 30_000): Promise<SessionEntry> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const found = userEntryAfter(markerId, textDigest);
      if (found) { resolve(found); return; }
      if (Date.now() >= deadline) { reject(new Error('the delivered text never entered the session as a user turn')); return; }
      setTimeout(attempt, 25);
    };
    attempt();
  });
}

async function reportObserved(deliveryId: string, inboxDigest: string, markerId: string, userEntry: SessionEntry): Promise<void> {
  const found = await waitForLine(userEntry.id);
  if (delivered.get(deliveryId)?.observed) return;
  delivered.set(deliveryId, { inboxDigest, observed: true });
  send({
    type: 'DELIVERY_OBSERVED', deliveryId, sessionId: session?.sessionId ?? '',
    sessionFile: manager?.getSessionFile() ?? null,
    turnId: userEntry.id, userEntryId: userEntry.id, userEntrySha256: found.sha256,
    inboxDigest, at: new Date().toISOString(),
  });
  log(`delivery observed ${deliveryId} turn=${userEntry.id}`);
}

function matchingUsersInText(text: string, textDigest: string): number {
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
      if (parsed.type !== 'message' || parsed.message?.role !== 'user') continue;
      const content = parsed.message.content;
      const value = typeof content === 'string' ? content
        : Array.isArray(content) ? content.map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') ? String((part as { text: string }).text) : '').join('') : '';
      if (sha256(value) === textDigest) count += 1;
    } catch { /* ignore a torn line while the session is being written */ }
  }
  return count;
}

async function waitStableUserEntry(markerId: string, textDigest: string): Promise<SessionEntry> {
  let last = '';
  let stableSince = 0;
  const deadline = Date.now() + 30_000;
  for (;;) {
    const file = manager?.getSessionFile();
    let text = '';
    try { text = file ? readFileSync(file, 'utf8') : ''; } catch { text = ''; }
    if (text !== '' && text === last) {
      if (stableSince === 0) stableSince = Date.now();
      if (Date.now() - stableSince >= 150 && matchingUsersInText(text, textDigest) === 1) {
        const afterMarker = userEntryAfter(markerId, textDigest);
        if (afterMarker) return afterMarker;
      }
    } else {
      last = text;
      stableSince = 0;
    }
    if (Date.now() >= deadline) throw new Error('session never stabilised around the delivered turn');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function handleDeliver(frame: Frame): Promise<void> {
  const deliveryId = String(frame.deliveryId ?? '');
  log(`deliver frame ${deliveryId} mode=${String(frame.mode ?? '')}`);
  const text = typeof frame.text === 'string' ? frame.text : '';
  if (!deliveryId || deliveryId.length > 200) { send({ type: 'DELIVERY_FAILED', deliveryId, reason: 'delivery-id' }); return; }
  if (startedAt === null) { send({ type: 'DELIVERY_FAILED', deliveryId, reason: 'start-not-confirmed' }); return; }
  if (!session || !manager) { send({ type: 'DELIVERY_FAILED', deliveryId, reason: 'session-missing' }); return; }
  if (text.length === 0 || text.length > MAX_PROMPT_CHARS || text.includes('\u0000')) {
    send({ type: 'DELIVERY_FAILED', deliveryId, reason: 'payload-bounds' }); return;
  }
  if (prompts >= MAX_PROMPTS) { send({ type: 'DELIVERY_FAILED', deliveryId, reason: 'prompt-budget' }); return; }
  const envelopeDigest = typeof frame.envelopeDigest === 'string' ? frame.envelopeDigest : '';
  const existing = findInbox(deliveryId);
  if (existing) {
    // A replay returns the original mapping and never starts a second turn.
    const stored = delivered.get(deliveryId);
    send({
      type: 'DELIVERY_ACK', deliveryId, sessionId: session.sessionId, mode: 'replay',
      sessionFile: manager?.getSessionFile() ?? null,
      inboxDigest: existing.sha256, entrySha256: existing.sha256, at: new Date().toISOString(),
    });
    // Re-emit the observation only when we already know it; no new prompt is created.
    if (stored?.observed) {
      const marker = sessionEntries().find(entry => entry.type === 'custom'
        && (entry as { customType?: string }).customType === 'pisa.delivery.context'
        && String((entry as { data?: { deliveryId?: unknown } }).data?.deliveryId ?? '') === deliveryId);
      if (marker) {
        const user = userEntryAfter(marker.id, sha256(text));
        if (user) await reportObserved(deliveryId, existing.sha256, marker.id, user).catch(() => undefined);
      }
    }
    return;
  }
  const mode = session.isIdle ? 'prompt' : (frame.mode === 'steer' ? 'steer' : 'followUp');
  const inbox = writeInbox(deliveryId, envelopeDigest, mode);
  send({
    type: 'DELIVERY_ACK', deliveryId, sessionId: session.sessionId, mode,
    sessionFile: manager?.getSessionFile() ?? null,
    inboxDigest: inbox.sha256, entrySha256: inbox.sha256, at: new Date().toISOString(),
  });
  log(`delivery acked ${deliveryId} inbox=${inbox.sha256.slice(0, 16)} idle=${session.isIdle}`);

  const markerId = manager.appendCustomEntry('pisa.delivery.context', {
    schemaVersion: 'pisa.delivery-context.v1', deliveryId, inboxDigest: inbox.sha256,
    sessionId: session.sessionId, at: new Date().toISOString(),
  });
  prompts += 1;
  const live = session;
  if (live.isIdle) {
    // Start the turn without blocking this IPC frame; observation follows the real user entry.
    void live.prompt(text).catch(error => {
      log(`prompt failed: ${String((error as Error)?.message ?? error)}`);
      send({ type: 'DELIVERY_FAILED', deliveryId, reason: 'prompt-failed' });
    });
  } else if (frame.mode === 'steer') {
    await live.steer(text);
  } else {
    await live.followUp(text);
  }
  delivered.set(deliveryId, { inboxDigest: inbox.sha256, observed: false });
  try {
    const userEntry = await waitStableUserEntry(markerId, sha256(text));
    await reportObserved(deliveryId, inbox.sha256, markerId, userEntry);
  } catch (error) {
    send({ type: 'DELIVERY_FAILED', deliveryId, reason: String((error as Error)?.message ?? 'observe-failed') });
  }
}

async function main(): Promise<void> {
  connection = await connectChild(config.ipcPort, 20_000);
  log('ipc connected');
  connection.onClose(() => { log('ipc closed'); setTimeout(() => process.exit(0), 250); });
  connection.onFrame(frame => {
    if (frame.type === 'TOOL_RESULT') {
      const pending = pendingTools.get(String(frame.toolCallId));
      if (pending) { pendingTools.delete(String(frame.toolCallId)); pending.resolve(frame.result ?? frame); }
      return;
    }
    if (frame.type === 'REJECT') { log('hello rejected: ' + String(frame.reason ?? '')); setTimeout(() => process.exit(3), 100); return; }
    if (frame.type === 'START') {
      startedAt = typeof frame.activatedAt === 'string' ? frame.activatedAt : new Date().toISOString();
      log('START received');
      send({ type: 'STARTED', nonce: config.nonce, childPid: process.pid, at: new Date().toISOString() });
      return;
    }
    if (frame.type === 'DELIVER') { void handleDeliver(frame).catch(error => { log('deliver failed: ' + String((error as Error)?.stack ?? error)); }); return; }
    if (frame.type === 'PROMPT') {
      // The minimal service-Router slice still needs one bounded direct turn (no delivery row).
      const promptId = String(frame.promptId ?? '');
      const text = typeof frame.text === 'string' ? frame.text : '';
      if (startedAt === null) { send({ type: 'PROMPT_RESULT', promptId, ok: false, reason: 'start-not-confirmed' }); return; }
      if (!session || text.length === 0 || text.length > MAX_PROMPT_CHARS || text.includes('\u0000')) {
        send({ type: 'PROMPT_RESULT', promptId, ok: false, reason: 'prompt-bounds' }); return;
      }
      if (prompts >= MAX_PROMPTS) { send({ type: 'PROMPT_RESULT', promptId, ok: false, reason: 'prompt-budget' }); return; }
      prompts += 1;
      void session.prompt(text).then(() => send({ type: 'PROMPT_RESULT', promptId, ok: true, at: new Date().toISOString() }))
        .catch(error => send({ type: 'PROMPT_RESULT', promptId, ok: false, error: String((error as Error)?.message ?? error) }));
      return;
    }
    if (frame.type === 'STOP') { void shutdown(); return; }
  });

  const sessionManager = SessionManager.create(config.cwd, config.sessionDir);
  manager = sessionManager;
  send({ type: 'HELLO', nonce: config.nonce, runKey: config.runKey, protocol: config.protocol, childPid: process.pid });
  const sdkRole = config.role === 'router' ? 'router' : 'worker';
  const started = await startSession({
    role: sdkRole,
    cwd: config.cwd,
    agentDir: config.agentDir,
    clock,
    runId: config.runKey.runId,
    mockBaseUrl: config.capabilityBaseUrl,
    modelId: config.modelProfileId,
    sessionManager,
    enabledTools: [...config.tools],
    toolDefinitionsOverride: config.tools.map(name => proxyTool(name)),
    ...(config.modelHeaders ? { modelHeaders: config.modelHeaders } : {}),
  });
  session = started.session;
  log(`sdk ready session=${started.sessionId}`);
  const header = sessionManager.getHeader();
  send({
    type: 'SDK_READY', nonce: config.nonce, protocol: config.protocol, runKey: config.runKey,
    runNamespace: config.runKey.runNamespace, runId: config.runKey.runId, role: config.role,
    modelProfileId: config.modelProfileId, modelProfileVersion: config.modelProfileVersion,
    catalogProfile: config.catalogProfile, toolNames: config.tools,
    activeToolNames: [...started.activeToolNames], callableToolNames: [...started.callableToolNames],
    sessionId: started.sessionId,
    sessionHeader: header ?? { type: 'session', id: started.sessionId, timestamp: new Date().toISOString(), cwd: config.cwd },
    sessionFile: started.session.sessionFile ?? sessionManager.getSessionFile() ?? null,
    sdkVersion: sdkPackageVersion(), sdk: { initialized: true, packageVersion: sdkPackageVersion() },
    childPid: process.pid, servedModelRequests: 0,
  });

  let stopped = false;
  async function shutdown(): Promise<void> {
    if (stopped) return;
    stopped = true;
    try { await session?.abort(); } catch { /* already idle */ }
    try { session?.dispose(); } catch { /* already disposed */ }
    send({ type: 'STOPPED', sessionId: started.sessionId });
    setTimeout(() => process.exit(0), 100);
  }
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
}

main().catch(error => {
  log('child failed: ' + String((error as Error)?.stack ?? error));
  try { send({ type: 'CHILD_ERROR', error: String((error as Error)?.message ?? error) }); } catch { /* connection may be gone */ }
  setTimeout(() => process.exit(2), 200);
});
