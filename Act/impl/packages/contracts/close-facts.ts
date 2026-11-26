/** Trusted host fact VALUES, not injection or query ports. W3/W4 own real fact acquisition. */
import type { Actor, CloseInput } from './commands.ts';
import type { ReleaseFact } from './sql/w2-c-repository.ts';
export type Fact<T> = { state: 'known'; value: T } | { state: 'unknown'; reason: string };
export interface TaskAuthority { taskId: string; spaceId: string; taskRevision: number; actor: Actor; authorized: boolean | 'unknown' }
export interface AcceptanceFact {
  id: string; taskId: string; taskRevision: number; criteriaRevision: number; inputSetDigest: string;
  validatorId: string; sourceRef: string;
}
export interface CloseFacts {
  taskId: string; taskRevision: number; criteriaRevision: number; inputSetDigest: string;
  assignmentFacts: Fact<{ id: string; status: 'active' | 'recovering' | 'stopped' }[]>;
  jobFacts: Fact<{ id: string; state: 'QUEUED' | 'RUNNING' | 'CANCELLING' | 'STOPPED' | 'SUCCEEDED' | 'FAILED' }[]>;
  unknownEffects: Fact<string[]>;
  undeliveredInbound: Fact<string[]>;
  openHolds: Fact<{ groupId: string; release?: ReleaseFact }[]>;
  acceptanceFacts: Fact<AcceptanceFact | null>;
  failureFacts: Fact<{ reasonCode: Extract<CloseInput, { closure: 'failed' }>['reasonCode']; evidenceRefs: string[] }[]>;
  cancelFacts: Fact<{ authorized: boolean; stopped: boolean; evidenceRefs: string[] }>;
}
