/**
 * F1d child entry: the same SDK/IPC supervision contract as the F1a entry, plus one bounded
 * internal command that starts a single model turn after START.
 *
 * It is a separate file with its own bound SHA because the F1a child entry's bytes and hash are
 * pinned by the F1a manifest. It reuses the shipped session starter, the IPC client and the
 * proxy-tool shape; it does not open the business database and it never selects its own run
 * identity — that arrives in the host-written config and in the capability header.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { SessionManager, defineTool } from '@earendil-works/pi-coding-agent';
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { SystemClock } from '../contracts/clock.ts';
import { startSession } from '../pi-adapter/session.ts';
import { connectChild } from '../runner-v2/ipc.ts';
import type { ChildConnection, Frame } from '../runner-v2/ipc.ts';

/** One prompt is a bounded instruction, never a transcript and never a manifest. */
const MAX_PROMPT_CHARS = 2000;
/** Bounded number of model turns one child may be asked to run. */
const MAX_PROMPTS = 32;

interface ChildConfig {
  readonly runKey: { readonly runNamespace: 'core' | 'service'; readonly runId: string };
  readonly protocol: string;
  readonly catalogProfile: string;
  readonly role: 'router' | 'advisor';
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly tools: readonly string[];
  readonly modelHeaders?: Readonly<Record<string, string>>;
  readonly runDir: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly logPath: string;
  readonly ipcPort: number;
  readonly nonce: string;
  readonly capabilityBaseUrl: string;
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number };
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
log(`f1d child start pid=${process.pid} behaviour=${config.behaviour}`);
if (config.behaviour !== 'normal') {
  log('f1d child entry only implements the normal behaviour');
  process.exit(65);
}

interface PendingTool { resolve: (value: unknown) => void }
const pendingTools = new Map<string, PendingTool>();
let connection: ChildConnection | null = null;
let session: AgentSession | null = null;
let startedAt: string | null = null;
let prompts = 0;

function send(frame: Frame): void {
  connection?.send(frame);
}

function sdkPackageVersion(): string {
  try {
    return String(require('@earendil-works/pi-coding-agent/package.json').version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

/** Business tools are proxies: the model never selects actor, epoch, namespace or account. */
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
      // The SDK's own tool-call id is forwarded verbatim: the host bills and de-duplicates on the
      // real id, not on a value this proxy invented.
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
        }, 10_000);
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify(reply) }], details: { proxied: true } };
    },
  });
}

async function main(): Promise<void> {
  connection = await connectChild(config.ipcPort, 20_000);
  log('ipc connected');
  connection.onClose(() => {
    log('ipc closed');
    setTimeout(() => process.exit(0), 250);
  });
  connection.onFrame(async frame => {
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
    if (frame.type === 'PROMPT') {
      const promptId = String(frame.promptId ?? '');
      const text = typeof frame.text === 'string' ? frame.text : '';
      if (startedAt === null) { send({ type: 'PROMPT_RESULT', promptId, ok: false, reason: 'start-not-confirmed' }); return; }
      if (text.length === 0 || text.length > MAX_PROMPT_CHARS || text.includes('\u0000')) {
        send({ type: 'PROMPT_RESULT', promptId, ok: false, reason: 'prompt-bounds' });
        return;
      }
      if (prompts >= MAX_PROMPTS) { send({ type: 'PROMPT_RESULT', promptId, ok: false, reason: 'prompt-budget' }); return; }
      prompts += 1;
      try {
        if (session === null) throw new Error('SDK session is not initialised');
        await session.prompt(text);
        log('prompt completed');
        send({ type: 'PROMPT_RESULT', promptId, ok: true, at: new Date().toISOString() });
      } catch (error) {
        log('prompt failed: ' + String((error as Error)?.message ?? error));
        send({ type: 'PROMPT_RESULT', promptId, ok: false, error: String((error as Error)?.message ?? error) });
      }
      return;
    }
    if (frame.type === 'STOP') {
      log('STOP received');
      await shutdown();
      return;
    }
  });

  const manager = SessionManager.create(config.cwd, config.sessionDir);
  send({ type: 'HELLO', nonce: config.nonce, runKey: config.runKey, protocol: config.protocol, childPid: process.pid });
  const tools = config.tools.map(name => proxyTool(name));
  const sdkRole = config.role === 'advisor' ? 'router' : config.role;
  const started = await startSession({
    role: sdkRole,
    cwd: config.cwd,
    agentDir: config.agentDir,
    clock,
    runId: config.runKey.runId,
    mockBaseUrl: config.capabilityBaseUrl,
    modelId: config.modelProfileId,
    sessionManager: manager,
    enabledTools: [...config.tools],
    toolDefinitionsOverride: tools,
    ...(config.modelHeaders ? { modelHeaders: config.modelHeaders } : {}),
  });
  const session_ = started.session;
  session = session_;
  log(`sdk ready session=${started.sessionId}`);
  const header = manager.getHeader();
  send({
    type: 'SDK_READY',
    nonce: config.nonce,
    protocol: config.protocol,
    runKey: config.runKey,
    runNamespace: config.runKey.runNamespace,
    runId: config.runKey.runId,
    role: config.role,
    modelProfileId: config.modelProfileId,
    modelProfileVersion: config.modelProfileVersion,
    catalogProfile: config.catalogProfile,
    toolNames: config.tools,
    activeToolNames: [...started.activeToolNames],
    callableToolNames: [...started.callableToolNames],
    sessionId: started.sessionId,
    sessionHeader: header ?? { type: 'session', id: started.sessionId, timestamp: new Date().toISOString(), cwd: config.cwd },
    sessionFile: started.session.sessionFile ?? manager.getSessionFile() ?? null,
    sdkVersion: sdkPackageVersion(),
    sdk: { initialized: true, packageVersion: sdkPackageVersion() },
    childPid: process.pid,
    servedModelRequests: 0,
  });

  let stopped = false;
  async function shutdown(): Promise<void> {
    if (stopped) return;
    stopped = true;
    try { await session_.abort(); } catch { /* already idle */ }
    try { session_.dispose(); } catch { /* already disposed */ }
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
