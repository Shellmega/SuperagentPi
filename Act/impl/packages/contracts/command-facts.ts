/** Synchronous trusted host evidence, never decoded from a command/model payload.
 * Implementations/fixtures live in tests/helpers for W2; W3/W4/W5 own real sources.
 * No mutation/seeding capability is exposed by the command repository.
 */
import type { Actor, Command, TrustedExecutionContext } from './commands.ts';
import type { CloseFacts } from './close-facts.ts';
import type { ByUnit } from './sql/w2-c-repository.ts';
export interface CommandFacts {
  access: { actor: Actor; spaceId: string; allowed: boolean; triggerIds: string[]; taskIds: string[]; reopenAllowed: boolean };
  admissions: { contextId: string; budgetPolicyRef: string; purpose: 'ordinary' | 'completion'; ownerId: string; byUnit: ByUnit }[];
  stops: { taskId: string; taskRevision: number; triggerIds: string[]; authorizedIntent: boolean; evidenceRef: string }[];
  closes: CloseFacts[];
  recoveries: { triggerId: string; dispositionVersion: number; reasonCode: string; evidenceRef: string; readable: boolean; relevant: boolean; confirmed: boolean }[];
  reconciliations: { commandId: string; itemKey: string; spaceId: string; targetDigest: string; ref: string; confirmed: boolean; readable: boolean }[];
}
export type ReadCommandFacts = (request: { command: Command; trusted: TrustedExecutionContext; itemKey?: string }) => CommandFacts;
