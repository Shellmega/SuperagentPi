import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Clock } from '../contracts/clock.ts';
import { AppError } from '../contracts/errors.ts';
import { startSession, writeModelsJson } from '../pi-adapter/session.ts';
import { createToolDefinitions } from '../pi-adapter/tools.ts';
import type { GatewayPort } from './model-gateway.ts';
import { validateRunStart } from './run-start.ts';
import { SessionStore } from './session-store.ts';

export interface RunnerOptions {
  rootDir: string; cwd: string; clock: Clock; gateway: GatewayPort;
  implementations?: Readonly<Record<string, ToolDefinition<any, unknown, any>>>;
}
/** In-process SDK lifecycle, deliberately not a production child-process supervisor. */
export async function bootRunner(input: unknown, options: RunnerOptions) {
  const start = validateRunStart(input);
  const definitions = createToolDefinitions({ clock: options.clock, implementedOnly: true,
    only: start.tools, implementations: options.implementations });
  const capability = options.gateway.issue(start);
  const agentDir = join(options.rootDir, 'runs', start.runId, 'agent');
  const store = new SessionStore(options.rootDir);
  let prepared = false;
  try {
    await writeModelsJson(agentDir, { baseUrl: capability.baseUrl, headers: capability.headers });
    const manager = store.prepare(start, options.cwd); prepared = true;
    const started = await startSession({ role: start.role, cwd: options.cwd, agentDir, clock: options.clock,
      runId: start.runId, mockBaseUrl: capability.baseUrl, modelId: start.modelProfileId,
      modelHeaders: capability.headers, sessionManager: manager, enabledTools: start.tools,
      toolDefinitionsOverride: definitions });
    let stopped = false;
    let stopping: Promise<ReturnType<SessionStore['sealStopped']>> | undefined;
    const ready = { runId: start.runId, sessionId: started.sessionId, sdkVersion: '1.4.0',
      toolNames: [...started.activeToolNames], sessionFile: manager.getSessionFile() };
    return {
      ready, session: started.session,
      checkpoint: () => store.checkpoint(start.runId),
      async prompt(text: string) {
        if (stopped) throw new AppError('E_FORBIDDEN', 'Runner has stopped');
        await started.session.prompt(text);
      },
      stopRunner() {
        if (stopping) return stopping;
        stopped = true; capability.revoke();
        stopping = (async () => {
          await started.session.abort(); started.session.dispose();
          await rm(join(agentDir, 'models.json'), { force: true });
          // Clear the runner's readable header copy after the SDK is quiescent.
          for (const key of Object.keys(capability.headers)) delete capability.headers[key];
          return store.sealStopped(start.runId);
        })();
        return stopping;
      },
    };
  } catch (cause) {
    capability.revoke();
    await rm(join(agentDir, 'models.json'), { force: true });
    for (const key of Object.keys(capability.headers)) delete capability.headers[key];
    if (prepared) store.sealStopped(start.runId);
    throw cause;
  }
}
export type PiRunner = Awaited<ReturnType<typeof bootRunner>>;
