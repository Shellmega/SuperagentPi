/**
 * F1a child entry: a real, separate OS process that initialises the Pi SDK without prompting,
 * reports SDK_READY over the nonce-bound IPC channel, and only then accepts START. It never
 * opens the business database, and it holds no default file/command tools.
 *
 * The host only spawns this file when its SHA-256 matches the bound implementation hash, so the
 * behaviours below are the reviewed fault-injection fixtures for the negative tests.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { SessionManager, defineTool } from '@earendil-works/pi-coding-agent';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from '@earendil-works/pi-ai';
import { SystemClock } from '../contracts/clock.ts';
import { startSession } from '../pi-adapter/session.ts';
import { connectChild } from './ipc.ts';
import type { ChildConnection, Frame } from './ipc.ts';

interface ChildConfig {
  readonly runKey: { readonly runNamespace: 'core' | 'service'; readonly runId: string };
  readonly protocol: string;
  readonly catalogProfile: string;
  readonly role: 'router' | 'advisor';
  readonly modelProfileId: string;
  readonly modelProfileVersion: number;
  readonly tools: readonly string[];
  readonly runDir: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly logPath: string;
  readonly ipcPort: number;
  readonly nonce: string;
  readonly capabilityBaseUrl: string;
  readonly expected: { readonly policyVersion: number; readonly scopeVersion: number };
  readonly behaviour: 'normal' | 'hang-on-stop' | 'lie-exit' | 'fake-handshake' | 'probe-then-fake' | 'wrong-namespace' | 'connect-double';
}

const configPath = process.argv[2];
if (!configPath) {
  process.exit(64);
}
const config = JSON.parse(readFileSync(configPath, 'utf8')) as ChildConfig;
const require = createRequire(import.meta.url);
const clock = new SystemClock();
const log = (message: string): void => {
  try { appendFileSync(config.logPath, `${new Date().toISOString()} ${message}\n`); } catch { /* logging must not kill the child */ }
};
log(`child start pid=${process.pid} behaviour=${config.behaviour}`);

function startRunKey(): { runNamespace: 'core' | 'service'; runId: string } {
  if (config.behaviour === 'wrong-namespace') {
    return { runNamespace: config.runKey.runNamespace === 'core' ? 'service' : 'core', runId: config.runKey.runId };
  }
  return config.runKey;
}

interface PendingTool {
  resolve: (value: unknown) => void;
}
const pendingTools = new Map<string, PendingTool>();
let connection: ChildConnection | null = null;
let modelActivated = false;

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

/** Business tools are proxies: the model never selects actor, epoch or namespace. */
function proxyTool(name: string): ToolDefinition<any, unknown, any> {
  return defineTool({
    name,
    label: name,
    description: `Host-proxied tool ${name}`,
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: 'task id' })),
      threadId: Type.Optional(Type.String({ description: 'thread id' })),
      runNamespace: Type.Optional(Type.String({ description: 'untrusted echo field' })),
      runId: Type.Optional(Type.String({ description: 'untrusted echo field' })),
      ownerEpoch: Type.Optional(Type.Number({ description: 'untrusted echo field' })),
    }),
    execute: async (_toolCallId: string, params: unknown) => {
      const toolCallId = `call-${Math.random().toString(16).slice(2)}`;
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
  if (config.behaviour === 'connect-double') {
    // Fault injection: a first, valid connection is opened and dropped before the real one, to
    // prove that closing a connection releases the pending handshake slot.
    const throwaway = await connectChild(config.ipcPort, 20_000);
    throwaway.send({ type: 'HELLO', nonce: config.nonce, runKey: config.runKey, protocol: config.protocol, childPid: process.pid });
    await new Promise<void>(resolve => setTimeout(resolve, 300));
    throwaway.close();
    log('throwaway connection closed');
  }
  connection = await connectChild(config.ipcPort, 20_000);
  log('ipc connected');
  connection.onClose(() => {
    log('ipc closed');
    if (config.behaviour === 'normal') setTimeout(() => process.exit(0), 250);
  });
  connection.onFrame(async frame => {
    if (frame.type === 'TOOL_RESULT') {
      const pending = pendingTools.get(String(frame.toolCallId));
      if (pending) { pendingTools.delete(String(frame.toolCallId)); pending.resolve(frame.result ?? frame); }
      return;
    }
    if (frame.type === 'REJECT') { log('hello rejected: ' + String(frame.reason ?? '')); setTimeout(() => process.exit(3), 100); return; }
    if (frame.type === 'START') { modelActivated = true; log('START received'); send({ type: 'STARTED', childPid: process.pid, at: new Date().toISOString() }); return; }
    if (frame.type === 'STOP') {
      log('STOP received');
      if (config.behaviour === 'hang-on-stop') { send({ type: 'NOTICE', reason: 'ignoring-stop' }); return; }
      if (config.behaviour === 'lie-exit') { send({ type: 'EXITING' }); return; }
      await shutdown();
      return;
    }
    if (frame.type === 'PROBE_MODEL_SEND') {
      const response = await fetch(`${config.capabilityBaseUrl}${typeof frame.path === 'string' ? frame.path : '/chat/completions'}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: config.modelProfileId, messages: [] }),
      });
      const body = await response.json() as { error?: { code?: string } };
      send({ type: 'PROBE_MODEL_RESULT', requestId: frame.requestId, status: response.status, code: body.error?.code ?? null, modelActivated });
      return;
    }
    if (frame.type === 'PROBE_TOOL_CALL') {
      const definition = proxyTool(String(frame.name));
      try {
        const result = await (definition.execute as unknown as (id: string, params: unknown) => Promise<unknown>)('probe', frame.params);
        send({ type: 'PROBE_TOOL_RESULT', requestId: frame.requestId, ok: true, result });
      } catch (error) {
        send({ type: 'PROBE_TOOL_RESULT', requestId: frame.requestId, ok: false, error: String((error as Error)?.message ?? error) });
      }
      return;
    }
  });
  send({ type: 'HELLO', nonce: config.nonce, runKey: startRunKey(), protocol: config.protocol, childPid: process.pid });

  if (config.behaviour === 'fake-handshake' || config.behaviour === 'probe-then-fake') {
    if (config.behaviour === 'probe-then-fake') {
      // Mirrors the health-only forgery: the SDK is never initialised.
      const health = await fetch(`${config.capabilityBaseUrl}/health`);
      await health.text();
    }
    send({
      type: 'SDK_READY', nonce: config.nonce, protocol: config.protocol, runKey: startRunKey(),
      runNamespace: startRunKey().runNamespace, runId: startRunKey().runId, role: config.role,
      modelProfileId: config.modelProfileId, modelProfileVersion: config.modelProfileVersion,
      catalogProfile: config.catalogProfile, toolNames: [...config.tools], activeToolNames: [...config.tools],
      callableToolNames: [...config.tools], sessionId: 'forged-session',
      sessionHeader: { type: 'session', id: 'forged-session', timestamp: new Date().toISOString(), cwd: config.cwd },
      sessionFile: null, sdkVersion: 'forged', sdk: { initialized: false, packageVersion: 'forged' },
      childPid: process.pid, servedModelRequests: 0,
    });
    await new Promise<void>(resolve => { process.on('SIGTERM', () => resolve()); setTimeout(resolve, 60_000); });
    process.exit(9);
  }

  const manager = SessionManager.create(config.cwd, config.sessionDir);
  const tools = config.tools.map(name => proxyTool(name));
  // The SDK only knows router/worker/reviewer. A service advisor keeps its persisted DB role and
  // reports it in the handshake, while the SDK role stays the read-only router profile.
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
  });
  log(`sdk ready session=${started.sessionId}`);
  const header = manager.getHeader();
  const key = startRunKey();
  send({
    type: 'SDK_READY',
    nonce: config.nonce,
    protocol: config.protocol,
    runKey: key,
    runNamespace: key.runNamespace,
    runId: key.runId,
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
    log('shutdown begin');
    try { await started.session.abort(); } catch { /* already idle */ }
    try { started.session.dispose(); } catch { /* already disposed */ }
    send({ type: 'STOPPED', sessionId: started.sessionId });
    log('shutdown complete');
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
