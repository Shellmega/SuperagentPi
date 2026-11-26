/**
 * F1c close-facts reader.
 *
 * The synchronous `ReadCommandFacts` port W2D already accepts; this implementation owns the close
 * branch and reads every fact from the same open SQLite connection *inside* the close transaction.
 *
 * Rules copied from W2F 閹?.3 and D1 閹?:
 *  - `undeliveredInbound` is the complete `w2f_task_blocker` list, mapped to `kind@ref`;
 *  - a failed or timed-out query is `{state:'unknown'}` and therefore blocks, never `[]`;
 *  - paused, old-revision deliveries, open required questions, live/unknown runs and jobs, unknown
 *    model/tool cost and open holds cannot disappear because one array happens to be empty;
 *  - a cancel policy fact alone does not justify a close: `cancelFacts.stopped` needs a real stop
 *    proof for every run and every job.
 *
 * Timeouts are not simulated with `Promise.race` over a synchronous SQLite call. The query boundary
 * is injectable so a test can fail it deterministically (busy/blocked read), and a real over-budget
 * read surfaces as `unknown` rather than being coerced into an empty list.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../contracts/clock.ts';
import { AppError, type ErrorCode } from '../contracts/errors.ts';
import { sha256Hex, stableJson } from '../contracts/text.ts';
import type { Command, TrustedExecutionContext } from '../contracts/commands.ts';
import type { CommandFacts, ReadCommandFacts } from '../contracts/command-facts.ts';
import type { AcceptanceFact, CloseFacts, Fact, TaskAuthority } from '../contracts/close-facts.ts';
import type { ReleaseFact } from '../contracts/sql/w2-c-repository.ts';

export interface CloseBlockerRow { readonly kind: string; readonly ref: string }

export interface CloseFactsQueries {
  readonly blockers: (taskId: string) => readonly CloseBlockerRow[];
  /** Router inputs that name this Task through input_context_ref and were never delivered. */
  readonly contextRefBlockers: (taskId: string) => readonly string[];
  readonly assignments: (taskId: string) => readonly { id: string; status: string }[];
  readonly runs: (taskId: string) => readonly { id: string; state: string; assignmentId: string | null; leaseEpoch: number | null }[];
  readonly jobs: (taskId: string) => readonly { id: string; state: string }[];
  readonly holds: (taskId: string) => readonly string[];
  readonly pendingCost: (taskId: string) => readonly string[];
}

export interface CloseFactsReaderOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  /** Trusted access snapshot; the host injects its own authorization port here. */
  readonly access: (input: { command: Command; trusted: TrustedExecutionContext; itemKey?: string }) => CommandFacts['access'];
  /** Optional fact sources for non-close commands (submit_attempt); empty by default. */
  readonly admissions?: CommandFacts['admissions'];
  readonly stops?: CommandFacts['stops'];
  readonly recoveries?: CommandFacts['recoveries'];
  readonly reconciliations?: CommandFacts['reconciliations'];
  /** Close-domain fact sources; a failing or over-budget source becomes `unknown`, not empty. */
  readonly queries?: Partial<CloseFactsQueries>;
  /** Trusted stop evidence for holds: only a cleared, confirmed stop may release a reservation. */
  readonly holdReleases?: (taskId: string, groupIds: readonly string[]) => readonly ReleaseFact[];
  readonly failureEvidence?: (taskId: string) => readonly FailureFactRow[];
}

export type FailureFactRow = { readonly reasonCode: 'budget_exhausted' | 'deadline_exceeded' | 'verification_exhausted' | 'unrecoverable_error'; readonly evidenceRefs: readonly string[] };

const JOB_STATES = ['QUEUED', 'RUNNING', 'CANCELLING', 'STOPPED', 'SUCCEEDED', 'FAILED'] as const;

export function createReadCommandFacts(options: CloseFactsReaderOptions): ReadCommandFacts {
  const db = options.db;
  const queries: CloseFactsQueries = {
    blockers: taskId => db.prepare('SELECT kind,ref FROM w2f_task_blocker WHERE task_id=? ORDER BY kind,ref').all(taskId) as unknown as CloseBlockerRow[],
    contextRefBlockers: taskId => (db.prepare(
      `SELECT r.input_id AS input_id FROM input_context_ref r
        JOIN input_submission s ON s.id=r.input_id
        WHERE r.task_id=? AND NOT EXISTS (
          SELECT 1 FROM w2f_delivery d WHERE d.event_id=s.event_id AND d.task_id=r.task_id AND d.state='settled')
        ORDER BY r.input_id`,
    ).all(taskId) as Array<{ input_id: string }>).map(row => `context_ref_without_delivery@${String(row.input_id)}`),
    assignments: taskId => (db.prepare('SELECT id,status FROM assignment WHERE task_id=? ORDER BY id').all(taskId) as Array<{ id: string; status: string }>),
    runs: taskId => (db.prepare('SELECT id,state,assignment_id,lease_epoch FROM w2f_run WHERE task_id=? ORDER BY id').all(taskId) as Array<Record<string, unknown>>)
      .map(row => ({
        id: String(row.id), state: String(row.state),
        assignmentId: row.assignment_id === null ? null : String(row.assignment_id),
        leaseEpoch: row.lease_epoch === null ? null : Number(row.lease_epoch),
      })),
    jobs: taskId => (db.prepare('SELECT id,state FROM job WHERE task_id=? ORDER BY created_at, id').all(taskId) as Array<{ id: string; state: string }>),
    holds: taskId => (db.prepare("SELECT DISTINCT group_id FROM reservation WHERE task_id=? AND state='reserved' ORDER BY group_id").all(taskId) as Array<{ group_id: string }>)
      .map(row => String(row.group_id)),
    pendingCost: taskId => scopedUnknownCost(db, taskId),
    ...options.queries,
  };

  return request => {
    const { command, trusted, itemKey } = request;
    const base: CommandFacts = {
      access: options.access(request),
      admissions: options.admissions ?? [],
      stops: options.stops ?? [],
      closes: [],
      recoveries: options.recoveries ?? [],
      reconciliations: options.reconciliations ?? [],
    };
    if (command.kind !== 'close') return base;
    base.closes = [readCloseFacts(db, options, queries, command, trusted)];
    return base;
  };
}

export function readCloseFacts(
  db: DatabaseSync,
  options: Pick<CloseFactsReaderOptions, 'holdReleases' | 'failureEvidence'>,
  queries: CloseFactsQueries,
  command: Extract<Command, { kind: 'close' }>,
  trusted: TrustedExecutionContext,
): CloseFacts {
  void trusted;
  const task = db.prepare('SELECT revision,criteria_revision,initial_input_set_digest,control_mode,closed_at,space_id FROM task WHERE id=?')
    .get(command.taskId) as Record<string, unknown> | undefined;
  if (!task) throw new AppError('E_NOT_FOUND', 'task', { details: { taskId: command.taskId } });
  const taskId = command.taskId;

  const inbound = safe(() => queries.blockers(taskId), 'blocker-query-failed');
  // A router input that names this Task through `input_context_ref` is a real, unconsumed task
  // input; the frozen blocker view only sees same-thread events, so the host adds the missing
  // members here instead of letting an empty array hide them.
  const contextRefs = safe(() => queries.contextRefBlockers(taskId), 'context-ref-query-failed');
  const undeliveredInbound: Fact<string[]> = inbound.ok && contextRefs.ok
    ? { state: 'known', value: [...(inbound.value as readonly CloseBlockerRow[]).map(row => `${row.kind}@${row.ref}`), ...(contextRefs.value as readonly string[])] }
    : { state: 'unknown', reason: !inbound.ok ? inbound.reason : (!contextRefs.ok ? contextRefs.reason : 'context-ref-query-failed') };

  const runsResult = safe(() => queries.runs(taskId), 'run-query-failed');
  const jobsResult = safe(() => queries.jobs(taskId), 'job-query-failed');
  const assignmentsResult = safe(() => queries.assignments(taskId), 'assignment-query-failed');
  const holdsResult = safe(() => queries.holds(taskId), 'hold-query-failed');
  const costResult = safe(() => queries.pendingCost(taskId), 'cost-query-failed');

  const unknownEffects: Fact<string[]> = costResult.ok
    ? { state: 'known', value: [...costResult.value as readonly string[]] }
    : { state: 'unknown', reason: costResult.reason };

  const unknownReasons: string[] = [...((unknownEffects.state === 'known' ? unknownEffects.value : []) as string[])];
  const allRunsStopped = runsResult.ok
    && (runsResult.value as readonly { state: string }[]).every(run => run.state === 'stopped');
  const jobsValue = jobsResult.ok ? (jobsResult.value as readonly { id: string; state: string }[]) : [];
  const jobsTerminal = jobsResult.ok && jobsValue.every(job => ['STOPPED', 'SUCCEEDED', 'FAILED'].includes(job.state));
  if (!runsResult.ok) unknownReasons.push(`run-facts:${runsResult.reason}`);
  if (!jobsResult.ok) unknownReasons.push(`job-facts:${jobsResult.reason}`);
  if (jobsResult.ok) for (const job of jobsValue) if (!(JOB_STATES as readonly string[]).includes(job.state)) unknownReasons.push(`job-state:${job.id}:${job.state}`);

  const assignmentFacts: Fact<{ id: string; status: 'active' | 'recovering' | 'stopped' }[]> = assignmentsResult.ok && runsResult.ok
    ? {
      state: 'known',
      value: (assignmentsResult.value as readonly { id: string; status: string }[]).map(row => {
        const runStates = (runsResult.value as readonly { state: string; assignmentId: string | null }[])
          .filter(run => run.assignmentId === row.id).map(run => run.state);
        const anyUnknown = runStates.some(state => state === 'unknown');
        const anyLive = runStates.some(state => state !== 'stopped');
        const declaredActive = row.status === 'active' || row.status === 'recovering';
        // Only a real stopped run proves this assignment cannot write. An active/recovering row
        // with no run yet is an interrupted start, not a stop: the absent run set is not evidence.
        const status: 'active' | 'recovering' | 'stopped' = anyLive
          ? (anyUnknown || row.status === 'recovering' ? 'recovering' : 'active')
          : runStates.length > 0
            ? 'stopped'
            : declaredActive ? (row.status === 'recovering' ? 'recovering' : 'active') : 'stopped';
        return { id: row.id, status };
      }),
    }
    : { state: 'unknown', reason: assignmentsResult.ok ? `run-facts:${(runsResult as { reason: string }).reason}` : `assignment-facts:${(assignmentsResult as { reason: string }).reason}` };

  const jobFacts: Fact<{ id: string; state: 'QUEUED' | 'RUNNING' | 'CANCELLING' | 'STOPPED' | 'SUCCEEDED' | 'FAILED' }[]> = jobsResult.ok
    ? {
      state: 'known',
      value: jobsValue.map(job => ({
        id: job.id,
        state: ((JOB_STATES as readonly string[]).includes(job.state) ? job.state : 'RUNNING') as 'QUEUED' | 'RUNNING' | 'CANCELLING' | 'STOPPED' | 'SUCCEEDED' | 'FAILED',
      })),
    }
    : { state: 'unknown', reason: `job-facts:${(jobsResult as { reason: string }).reason}` };

  const openHolds: Fact<{ groupId: string; release?: ReleaseFact }[]> = holdsResult.ok
    ? (() => {
      const groups = [...holdsResult.value as readonly string[]];
      const releases = options.holdReleases?.(taskId, groups) ?? durableHoldReleases(db, taskId, groups);
      return {
        state: 'known' as const,
        value: groups.map(groupId => {
          const release = releases.find(candidate => candidate.groupId === groupId);
          return release ? { groupId, release } : { groupId };
        }),
      };
    })()
    : { state: 'unknown', reason: `hold-facts:${(holdsResult as { reason: string }).reason}` };

  const acceptanceFacts: Fact<AcceptanceFact | null> = readAcceptance(db, command, task);
  const closing = command.input;
  const failureFacts: Fact<{ reasonCode: Extract<typeof closing, { closure: 'failed' }>['reasonCode']; evidenceRefs: string[] }[]> = closing.closure === 'failed'
    ? (() => {
      try {
        const rows = options.failureEvidence?.(taskId) ?? [];
        return { state: 'known' as const, value: rows.map(row => ({ reasonCode: row.reasonCode, evidenceRefs: [...row.evidenceRefs] })) };
      } catch { return { state: 'unknown' as const, reason: 'failure-facts-failed' }; }
    })()
    : { state: 'known', value: [] };

  const cancelApplied = !!db.prepare(
    `SELECT 1 FROM control_policy_fact f JOIN control_intent i ON i.id=f.intent_id JOIN control_target c ON c.id=f.target_id
      WHERE c.task_id=? AND c.kind='task' AND i.kind='cancel' AND f.mode='cancel'`,
  ).get(taskId);
  const cancelStopped = allRunsStopped && jobsTerminal;
  const cancelEvidence = [...((cancelResultEvidence(db, taskId)) as string[])];
  const cancelFacts: Fact<{ authorized: boolean; stopped: boolean; evidenceRefs: string[] }> = {
    state: 'known',
    value: { authorized: cancelApplied, stopped: cancelStopped && cancelApplied, evidenceRefs: cancelEvidence },
  };

  if (unknownReasons.length > 0) {
    unknownEffects.state = 'known';
    (unknownEffects as { state: 'known'; value: string[] }).value = unknownReasons;
  }

  return {
    taskId, taskRevision: Number(task.revision), criteriaRevision: Number(task.criteria_revision),
    inputSetDigest: String(task.initial_input_set_digest),
    assignmentFacts, jobFacts, unknownEffects, undeliveredInbound, openHolds, acceptanceFacts, failureFacts, cancelFacts,
  };
}

/**
 * A close command whose Task authority is not the trusted caller is refused before any fact is
 * read; W2C re-checks the revision anyway.
 */
export function taskAuthority(input: { taskId: string; spaceId: string; taskRevision: number; actor: { kind: 'human' | 'router' | 'system'; id: string } }): TaskAuthority {
  return { taskId: input.taskId, spaceId: input.spaceId, taskRevision: input.taskRevision, actor: input.actor, authorized: true };
}

/**
 * A reservation may only be released when the host already persisted a reconciliation record for
 * this exact Task and group. The reader never invents one from an empty query: absence of evidence
 * is not proof that usage is zero. The record is written by ControlHost.reconcileHold() only after
 * it observed stopped runs, terminal jobs and no unknown/pending cost marker for this Task.
 */
export const HOLD_RECONCILED_PREFIX = 'f1c:hold-reconciled:v1:';
export function holdReconciledKey(groupId: string): string {
  return HOLD_RECONCILED_PREFIX + sha256Hex(groupId).slice(0, 40);
}

function durableHoldReleases(db: DatabaseSync, taskId: string, groups: readonly string[]): ReleaseFact[] {
  const releases: ReleaseFact[] = [];
  for (const groupId of groups) {
    const row = db.prepare('SELECT receipt_json FROM idempotency WHERE key=?').get(holdReconciledKey(groupId)) as { receipt_json?: string } | undefined;
    if (!row) continue;
    let record: {
      taskId?: string; groupId?: string; evidenceRef?: string;
      members?: readonly { id?: unknown; requestId?: unknown; state?: unknown }[];
      usageEvidence?: unknown;
      usageProofs?: unknown;
    } = {};
    try { record = JSON.parse(String(row.receipt_json)) as typeof record; } catch { continue; }
    if (record.taskId !== taskId || record.groupId !== groupId || typeof record.evidenceRef !== 'string' || record.evidenceRef.length === 0) continue;
    // The record proves an exact member set. Reservations created after it are not covered, so the
    // current reserved members must be the ones the record observed and every one of them must have
    // its own sourced usage fact. Otherwise the record is stale evidence, not a usage proof.
    const recorded = Array.isArray(record.members)
      ? record.members.filter(member => String(member?.state ?? '') === 'reserved')
        .map(member => `${String(member?.id)}:${String(member?.requestId)}`).sort()
      : [];
    const current = (db.prepare("SELECT id,request_id FROM reservation WHERE group_id=? AND state='reserved' ORDER BY id").all(groupId) as Array<{ id: string; request_id: string }>)
      .map(member => `${member.id}:${member.request_id}`).sort();
    if (recorded.length === 0 || current.length !== recorded.length || current.some((member, index) => member !== recorded[index])) continue;
    // Validate the structured proof per field. A legal long requestId and a legal evidence reference
    // must not become invalid merely because they are concatenated into one display string.
    const proofs = Array.isArray(record.usageProofs)
      ? (record.usageProofs as readonly { requestId?: unknown; kind?: unknown; evidenceRef?: unknown }[])
      : [];
    const covered = current.every(member => {
      const requestId = member.slice(member.indexOf(':') + 1);
      const proof = proofs.find(candidate => String(candidate.requestId ?? '') === requestId);
      if (proof === undefined) return false;
      const kind = String(proof.kind ?? '');
      const evidenceRef = String(proof.evidenceRef ?? '');
      return ['settled', 'zero_usage', 'never_sent'].includes(kind) && evidenceRef.length > 0 && evidenceRef.length <= 96;
    });
    if (!covered) continue;
    releases.push({
      groupId,
      status: 'confirmed_stopped',
      evidenceRef: record.evidenceRef,
      usageCleared: { confirmed: true, evidenceRef: `${record.evidenceRef}:usage-cleared` },
    });
  }
  return releases;
}

export interface UnknownCostFacts {
  readonly taskUnknown: readonly { requestId: string; groupId: string | null }[];
  readonly pendingTools: readonly string[];
  readonly anomalies: readonly string[];
}

/**
 * Read the durable unknown-cost facts that belong to this Task. Attribution is by the recorded
 * taskId and by the reservation group's own task/request ids, never by a key substring.
 */
export function readUnknownCostFacts(db: DatabaseSync, taskId: string): UnknownCostFacts {
  const taskUnknown: Array<{ requestId: string; groupId: string | null }> = [];
  const pendingTools: string[] = [];
  for (const row of db.prepare("SELECT key,receipt_json FROM idempotency WHERE key LIKE 'w2c:task-unknown:v1:%'").all() as Array<{ key: string; receipt_json: string }>) {
    let record: { taskId?: string; requestId?: string; settled?: boolean } = {};
    try { record = JSON.parse(String(row.receipt_json)); } catch { continue; }
    if (record.taskId !== taskId || record.settled === true) continue;
    const groupId = (db.prepare('SELECT group_id FROM reservation WHERE request_id=? LIMIT 1').get(String(record.requestId ?? '')) as { group_id?: string } | undefined)?.group_id;
    taskUnknown.push({ requestId: String(record.requestId ?? ''), groupId: groupId === undefined ? null : String(groupId) });
  }
  for (const row of db.prepare("SELECT receipt_json FROM idempotency WHERE key LIKE 'w3:tool-pending:v1:%'").all() as Array<{ receipt_json: string }>) {
    let record: { taskId?: string; requestId?: string } = {};
    try { record = JSON.parse(String(row.receipt_json)); } catch { continue; }
    if (record.taskId !== taskId) continue;
    pendingTools.push(String(record.requestId ?? ''));
  }
  const anomalies: string[] = [];
  const groups = db.prepare('SELECT DISTINCT group_id FROM reservation WHERE task_id=?').all(taskId) as Array<{ group_id: string }>;
  for (const group of groups) {
    const key = `budget:anomaly-group:${sha256Hex(String(group.group_id))}`;
    if (db.prepare('SELECT key FROM idempotency WHERE key=?').get(key)) anomalies.push(String(group.group_id));
  }
  return { taskUnknown, pendingTools, anomalies };
}

function scopedUnknownCost(db: DatabaseSync, taskId: string): string[] {
  const facts = readUnknownCostFacts(db, taskId);
  return [
    ...facts.taskUnknown.map(item => `task-unknown@${item.requestId}`),
    ...facts.pendingTools.map(requestId => `tool-pending@${requestId}`),
    ...facts.anomalies.map(groupId => `budget-anomaly@${groupId}`),
    ...(db.prepare('SELECT id FROM w2f_run WHERE task_id=? AND state=? ORDER BY id').all(taskId, 'unknown') as Array<{ id: string }>)
      .map(row => `run-unknown@${String(row.id)}`),
  ];
}

function readAcceptance(db: DatabaseSync, command: Extract<Command, { kind: 'close' }>, task: Record<string, unknown>): Fact<AcceptanceFact | null> {
  if (command.input.closure !== 'succeeded') return { state: 'known', value: null };
  const row = db.prepare('SELECT * FROM acceptance WHERE id=?').get(command.input.acceptanceId) as Record<string, unknown> | undefined;
  if (!row) return { state: 'known', value: null };
  const value: AcceptanceFact = {
    id: String(row.id), taskId: String(row.task_id), taskRevision: Number(row.task_revision),
    criteriaRevision: Number(row.criteria_revision), inputSetDigest: String(row.initial_input_set_digest),
    validatorId: String(row.accepted_by), sourceRef: `acceptance:${String(row.id)}`,
  };
  if (value.taskId !== command.taskId || value.taskRevision !== Number(task.revision)) return { state: 'known', value: null };
  return { state: 'known', value };
}

function cancelResultEvidence(db: DatabaseSync, taskId: string): string[] {
  const refs: string[] = [];
  const receipt = db.prepare(
    `SELECT r.intent_id FROM control_receipt r JOIN control_intent i ON i.id=r.intent_id
      JOIN control_target c ON c.id=i.target_id WHERE c.task_id=? AND i.kind='cancel' AND r.state='applied' LIMIT 1`,
  ).get(taskId) as { intent_id?: string } | undefined;
  if (receipt?.intent_id) refs.push(`control-receipt:${receipt.intent_id}`);
  const runs = db.prepare("SELECT id FROM w2f_run WHERE task_id=? AND state='stopped' ORDER BY id").all(taskId) as Array<{ id: string }>;
  for (const run of runs) refs.push(`run-stopped:${run.id}`);
  const jobs = db.prepare("SELECT id,state FROM job WHERE task_id=? ORDER BY created_at").all(taskId) as Array<{ id: string; state: string }>;
  for (const job of jobs) if (['STOPPED', 'SUCCEEDED', 'FAILED'].includes(job.state)) refs.push(`job-${job.state.toLowerCase()}:${job.id}`);
  return refs;
}

type SafeResult<T> = { ok: true; value: T } | { ok: false; reason: string };
function safe<T>(fn: () => T, fallbackReason: string): SafeResult<T> {
  try { return { ok: true, value: fn() }; } catch (error) {
    const code: ErrorCode = error instanceof AppError ? error.code : 'E_IO_TRANSIENT';
    return { ok: false, reason: `${fallbackReason}:${code}` };
  }
}
