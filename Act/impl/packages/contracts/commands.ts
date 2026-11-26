/** Normative W2 types, not a control-kernel implementation. Runtime validation is required. */
export type Actor = { kind: "human" | "router" | "system"; id: string };
export type Expected = { policyVersion: number; scopeVersion: number };
export type Proposal = { admissionContextId: string; objective: string; requirementIds: string[]; inputRefs: string[] };
type ItemBase = {
  itemKey: string; triggerIds: string[];
  expectedDispositionVersions: Record<string, number>;
  reasonCodes: string[]; explanation: string;
};
export type RouterItem = ItemBase & (
  | { outcome: "accept"; proposals: Proposal[] }
  | { outcome: "ignore" }
  | { outcome: "stop"; targetTaskId: string; expectedTaskRevision: number }
  | { outcome: "unavailable"; reason: "insufficient_context" | "cannot_decide" }
  | { outcome: "unavailable"; reason: "needs_clarification";
      clarification: { question: string; options?: string[]; relatedTaskId?: string } }
);
type Base = {
  schemaVersion: "w2.command.v1.5"; commandId: string; spaceId: string; actor: Actor; expected: Expected;
  resumes?: { commandId: string; itemKey: string; reconciliationRef: string };
};
export type CloseInput =
  | { closure: "succeeded"; acceptanceId: string; reasonCode: "accepted_current_candidate" }
  | { closure: "failed"; reasonCode: "budget_exhausted" | "deadline_exceeded" | "verification_exhausted" | "unrecoverable_error"; evidenceRefs: string[] }
  | { closure: "cancelled"; reasonCode: "user_cancelled" | "authorized_rule_cancelled" };
export type Command = Base & (
  | { kind: "submit_attempt"; batchId: string; attemptId: string; items: RouterItem[] }
  | { kind: "close"; taskId: string; expectedTaskRevision: number; input: CloseInput }
  | { kind: "archive"; taskId: string; expectedTaskRevision: number }
  | { kind: "reopen_trigger"; triggerId: string; expectedDispositionVersion: number; reasonCode: "new_evidence" | "dependency_recovered" | "authorized_budget_change"; evidenceRef: string }
);
/** Created by the host, never parsed from model arguments, and never part of requestDigest. */
export type TrustedExecutionContext = {
  authenticatedActor: Actor;
  deliveryId?: string; // Host-owned deduplication key for identifiable malformed submissions.
  callerRunId?: string;
  routerBinding?: { batchId: string; attemptId: string; ownerEpoch: number };
};
export type BusinessRejectCode = "E_VALIDATION" | "E_ADMISSION_LIMIT" | "E_BUDGET_EXHAUSTED"
  | "E_STALE_ATTEMPT" | "E_STALE_REVISION" | "E_STALE_EPOCH" | "E_DECISION_CONFLICT"
  | "E_CLOSE_NOT_JUSTIFIED" | "E_NOT_TERMINAL" | "E_NOT_FOUND" | "E_FORBIDDEN" | "E_CRITERIA_UNAUTHORIZED";
export type Receipt = { itemKey: string } & (
  | { state: "applied"; decisionId?: string; taskIds?: string[] }
  | { state: "rejected"; code: BusinessRejectCode; reason?: string; retryOn?: string }
  | { state: "blocked"; code: "E_UNKNOWN_RESULT"; reason: "unknown_effect";
      reconciliationRequired: true; evidenceRefs?: string[] }
);

// Complete runtime schema requirements (including additionalProperties:false) are Plan §3.
// submitCommand(command, trustedContext): all business values enter the digest; ctx does not.
// Actor is a stable logical identity, e.g. router:space-a, not a process/run ID.
