/**
 * Demo-only data shapes for the SuperAgent-first workbench.
 * These are local browser structures, not a frozen W3/W5 schema.
 */

export interface FeedbackEntry {
  index: number
  /** 1-based line number in the text the user pasted. */
  line: number
  text: string
}

export interface Evidence {
  line: number
  quote: string
}

export type CategoryId =
  | '稳定性'
  | '数据'
  | '部署'
  | '性能'
  | '移动端'
  | '计费'
  | '易用性'
  | '协作'
  | '搜索'
  | '通知'
  | '文档'
  | '其他'

export interface Finding {
  id: string
  category: CategoryId
  problem: string
  action: string
  impact: number
  impactReason: string
  evidence: Evidence[]
  /** Category keywords matched in the source text, used for deduplication. */
  keywords: string[]
  /** First source line, used for stable ordering. */
  order: number
  mergedLines: number[]
}

export interface PipelineStep {
  id: string
  label: string
  detail: string
}

export interface WorkerResult {
  id: string
  name: string
  duty: string
  /** local-rule: executed by the in-page rule engine; dispatch is simulated. */
  mode: 'local-rule'
  status: 'done'
  summary: string
  details: string[]
  handledLines: number[]
  outputLabel: string
}

export interface SelfCheck {
  quotesChecked: number
  quotesOk: number
  ordered: boolean
  coveredLines: number
  totalEntries: number
  notes: string[]
}

export interface InputReceipt {
  digest: string
  chars: number
  lines: number
  entries: number
  instruction: string
  excerpt: string
  at: string
}

export interface IgnoredEntry {
  line: number
  text: string
  reason: string
}

export interface Analysis {
  receipt: InputReceipt
  entries: FeedbackEntry[]
  ignored: IgnoredEntry[]
  findings: Finding[]
  rawFindings: Finding[]
  mergedCount: number
  steps: PipelineStep[]
  workers: WorkerResult[]
  selfCheck: SelfCheck
  /** True when the message carries no feedback body. */
  missing: boolean
  /** Blocking reasons; when non-empty the run cannot produce a deliverable. */
  issues: string[]
}

export type ConstraintKind =
  | 'limit'
  | 'order'
  | 'minImpact'
  | 'focus'
  | 'exclude'
  | 'split'
  | 'quote'
  | 'format'
  | 'note'

export type ConstraintSource = 'suggestion' | 'worker'

export interface AppliedConstraint {
  kind: ConstraintKind
  /** The user's own phrase, kept verbatim for traceability. */
  text: string
  /** What the local rule engine actually changed. */
  effect: string
  source: ConstraintSource
  workerName?: string
  at: string
}

export type OrderMode = 'impact' | 'source' | 'category'

export interface SelectionRules {
  limit?: number
  order: OrderMode
  minImpact?: number
  focus?: string
  exclude?: string
  split?: string
  quoteLimit?: number
  table: boolean
}

export interface VersionChange {
  headline: string
  bullets: string[]
  removed: number
  added: number
  reordered: boolean
  fromCount: number
  toCount: number
}

export interface Deliverable {
  version: number
  at: string
  origin: 'initial' | 'suggestion' | 'worker'
  sourceLabel: string
  /** S3: the in-flight guidance that changed this version, if any. */
  guidance?: {
    workerName: string
    receivedAt?: string
    appliedAt?: string
    effect?: string
    requestId?: string
  }
  /** Which executor produced this version. Older versions omit it (local). */
  executor?: {
    type: 'local' | 'service'
    id: string
    version: string
    algorithm?: string
  }
  constraints: AppliedConstraint[]
  rules: SelectionRules
  included: Finding[]
  excluded: Finding[]
  totalFindings: number
  totalEntries: number
  mergedCount: number
  receipt: InputReceipt
  steps: PipelineStep[]
  workers: WorkerResult[]
  selfCheck: SelfCheck
  markdown: string
  change: VersionChange | null
}

export interface AuditEvent {
  at: string
  kind: 'worker-open' | 'flow-click'
  detail: string
}

/**
 * S4b: what this browser knows about its own local archive attempt.
 * `archivedVersion` is the highest version the worker confirmed in the archive;
 * 0 means nothing was confirmed from this browser yet.
 */
export type ArchivePhase = 'pending' | 'archived' | 'failed' | 'unknown'

export interface ArchiveState {
  phase: ArchivePhase
  archivedVersion: number
  /** Time of the last confirmed archive write (worker clock, ISO). */
  archivedAt?: string
  /** Time this browser last started an archive request. */
  attemptAt?: string
  /** How many archive requests this browser made for the item. */
  attempts: number
  /** Code this browser proposes on the next attempt, before the worker confirms it. */
  pendingCode?: string
  failure?: {
    code: string
    message: string
    hint: string
    at: string
  }
}

export type ItemState = 'queued' | 'running' | 'needs_input' | 'delivered' | 'failed'

/** Act API v2 facts the workbench keeps for one submission (no token or credential). */
export interface ActReceipt {
  state: 'pending' | 'applied' | 'rejected' | 'blocked'
  code?: string
  completedAt?: string
}

export interface ActEvidence {
  sequence: number
  producer: string
  kind: string
  artifactRef: string
  digest: string
  observedAt: string
  adoptedRevision?: number
}

export interface ActEffectItem {
  id: string
  goal: 'delivered' | 'stopped' | 'ready' | 'adopted'
  target: Record<string, unknown>
  state: string
  evidence?: ActEvidence
}

export interface ActEffectSet {
  disposition: string
  complete: boolean
  version: number
  inventoryRef?: string
  items: ActEffectItem[]
}

export interface ActOperationFacts {
  operationId: string
  requestId: string
  spaceId: string
  kind: string
  target: unknown
  expected: unknown
  receipt: ActReceipt
  effect: string
  effects: Record<string, ActEffectSet>
  /** Forward-compatible extension slots; absent in the frozen operation.v2. */
  result?: unknown
  question?: unknown
}

export interface ActDispatchFacts {
  ran: boolean
  blocked: boolean
  timedOut: boolean
  steps: string[]
  code?: string
  message?: string
}

export interface ActResultSource {
  kind: 'service-router'
  runNamespace: 'service'
  runId: string
  sessionId?: string
  assistantEntryId?: string
  modelProfileId?: string
  modelProfileVersion?: number
}

export interface ActDeliveryFragment {
  line: number
  quote: string
  start: number
  end: number
}

export interface ActDeliveryCitation {
  startLine: number
  endLine: number
  quote: string
  occurrence: number
  fragments: ActDeliveryFragment[]
}

export interface ActDeliveryFinding {
  id: string
  summary: string
  citations: ActDeliveryCitation[]
}

export interface ActDeliveryMaterialLine {
  number: number
  text: string
}

/** The host-sealed semantic delivery for one operation (adapter extension, not Act's contract). */
export interface ActDelivery {
  schemaVersion: string
  deliveryId: string
  operationId: string
  requestId?: string | null
  itemId?: string | null
  material: {
    submitted: string
    normalized: string
    textHash: string
    bytes: number
    lineCount: number
    lines: ActDeliveryMaterialLine[]
  }
  agent: {
    provider: string
    model: string
    baseUrl: string
    label: string
    promptVersion: string
    external: boolean
  }
  findings: ActDeliveryFinding[]
  ignored: Array<{ startLine: number; endLine: number; reason?: string }>
  verification: {
    ok: boolean
    citationsTotal: number
    citationsVerified: number
    fragmentsTotal: number
    fragmentsVerified: number
    failures: Array<{
      code: string
      findingIndex: number
      citationIndex: number
      citation: { startLine: number; endLine: number; quote: string }
      span: string
      detail: string
    }>
    uncoveredLines: number[]
    duplicateFindings: number[]
    conflictingLines: number[]
    bodyMatchesDraft?: boolean
    bodyDigestMatches?: boolean | null
  }
  body: { markdown: string; bytes: number; sha256: string }
  source?: ActResultSource
  act?: {
    bodyDigest?: string | null
    bodyBytes?: number | null
    deliveryId?: string | null
    source?: ActResultSource
  }
  sealedAt: string
  matchedBy?: string
}

/** GET /v1/operations/:id/result — one of ready/pending/missing/unavailable. */
export interface ActResultState {
  state: 'ready' | 'pending' | 'missing' | 'unavailable'
  operationId: string
  deliveryId?: string
  source?: ActResultSource
  mediaType?: string
  encoding?: string
  body?: string
  digest?: string
  bytes?: number
  createdAt?: string
  code?: string
  message?: string
  /** Present when the local Act host sealed a verified semantic delivery for this operation. */
  delivery?: ActDelivery
  fetchedAt: string
}

/** One browser-side Act submission. The raw text and requestId are the retry identity. */
export interface ActState {
  requestId: string
  text: string
  submittedAt: string
  spaceId?: string
  operationId?: string
  receipt?: ActReceipt
  effect?: string
  effects?: Record<string, ActEffectSet>
  dispatch?: ActDispatchFacts
  /** User-visible final body for this operation, when Act has one. */
  result?: ActResultState
  question?: unknown
  lastReadAt?: string
  lastError?: { code: string; message: string; at: string; transport: boolean; status?: number; retryable?: boolean }
  attempts: number
}

export interface WorkItem {
  id: string
  seq: number
  title: string
  goal: string
  request: string
  createdAt: string
  updatedAt: string
  state: ItemState
  input: { text: string; receipt: InputReceipt } | null
  versions: Deliverable[]
  constraints: AppliedConstraint[]
  question: Question | null
  audit: AuditEvent[]
  events: Array<{ at: string; text: string }>
  /** Ordered run ids, oldest first. */
  runIds: string[]
  /** Read-only worker snapshot; the UI never recomputes execution. */
  workersSnapshot?: WorkerResult[]
  legacy?: boolean
  /** S4a bearer code for recovering this item from the local worker archive. Never put it in evidence. */
  recoveryCode?: string
  /** S4b: last known local archive state for this browser. */
  archive?: ArchiveState
  /** S5: Act operation bound to this item, if it was submitted through Act. */
  act?: ActState
}

export interface Question {
  id: string
  reason: 'material_missing' | 'unparsable' | 'ambiguous_constraint'
  text: string
  why: string
  answerHint: string
  example: string
  workerId?: string
}

export type RunKind = 'start' | 'suggestion' | 'worker_constraint' | 'answer'
export type RunStatus = 'queued' | 'running' | 'delivered' | 'question' | 'failed'

export interface RunStepState {
  id: string
  label: string
  detail: string
  status: 'pending' | 'done'
  at?: string
}

export interface RunFailure {
  code: string
  message: string
  hint: string
  at: string
}

export interface RunTerminal {
  type: 'delivered' | 'question' | 'failed' | 'notice'
  version?: number
  questionId?: string
  code?: string
  message?: string
}

/** A terminal decided by a completed step but not yet committed to the item. */
export interface TerminalIntent {
  type: 'delivered' | 'question' | 'failed' | 'notice'
  reason?: Question['reason']
  workerId?: string
  code?: string
  message?: string
  hint?: string
}

export interface RunWork {
  material?: string
  receipt?: InputReceipt
  entries?: FeedbackEntry[]
  ignored?: IgnoredEntry[]
  findings?: Finding[]
  rawFindings?: Finding[]
  mergedCount?: number
  workers?: WorkerResult[]
  selfCheck?: SelfCheck
  pipelineSteps?: PipelineStep[]
  issues?: string[]
  missing?: boolean
  constraints?: AppliedConstraint[]
  rules?: SelectionRules
  included?: Finding[]
  excluded?: Finding[]
  deliverable?: Deliverable
  title?: string
}

export interface RunRecord {
  id: string
  requestId: string
  kind: RunKind
  itemId: string
  text: string
  at: string
  /** Global submission order; per-item ordering also uses it. */
  order: number
  status: RunStatus
  steps: RunStepState[]
  stepIndex: number
  baseVersion: number
  workerId?: string
  workerName?: string
  questionId?: string
  owner?: string
  leaseUntil?: number
  paused?: boolean
  pausedAt?: string
  resumedFrom?: number
  attempt: number
  retryOf?: string
  payloadHash: string
  progressMessageId: string
  terminal?: RunTerminal
  /** Persisted atomically with the last step so a reload cannot skip a question/failure/notice. */
  pendingTerminal?: TerminalIntent
  /** Bumped when the run schema changes; old in-flight S1 runs are restarted from step 1. */
  runtimeVersion?: number
  restartedFromLegacy?: boolean
  /** S2: local (default) or a separate worker process reached over HTTP. S5 adds the Act API. */
  executor?: 'local' | 'service' | 'act'
  /** S5: Act operation facts for this run (same submission identity as item.act). */
  act?: ActState
  serviceRunId?: string
  serviceUrl?: string
  serviceExecutor?: { id: string; version: string; algorithm?: string }
  remoteStatus?: string
  remoteAcceptedAt?: string
  remoteUpdatedAt?: string
  remoteFailures?: number
  guidance?: {
    state: 'open' | 'queued' | 'applied' | 'missed'
    workerId: string
    workerName: string
    openedAt?: string
    deadline?: string
    receivedAt?: string
    appliedAt?: string
    requestId?: string
    text?: string
    effect?: string
  }
  guidanceRequestId?: string
  guidanceMessageId?: string
  guidanceReceipt?: {
    accepted: boolean
    code?: string
    message: string
    receivedAt: string
    requestId: string
    text: string
  }
  failure?: RunFailure
  work?: RunWork
}

export type ChatMessage =
  | {
      id: string
      role: 'user'
      at: string
      text: string
      itemId?: string
      requestId?: string
      runId?: string
    }
  | {
      id: string
      role: 'agent'
      at: string
      kind: 'text'
      text: string
      itemId?: string
    }
  | {
      id: string
      role: 'agent'
      at: string
      kind: 'progress'
      itemId: string
      runId?: string
      title: string
      steps: RunStepState[]
      workers?: Array<{ id: string; name: string; duty: string; summary: string }>
      status?: RunStatus
      note?: string
      version: number | null
    }
  | {
      id: string
      role: 'agent'
      at: string
      kind: 'delivery'
      itemId: string
      version: number
      origin: Deliverable['origin']
      executor?: Deliverable['executor']
      summary: string
      change: VersionChange | null
      constraints: AppliedConstraint[]
    }
  | {
      id: string
      role: 'agent'
      at: string
      kind: 'question'
      itemId: string
      questionId: string
      text: string
      why: string
      answerHint: string
      example: string
    }
  | {
      id: string
      role: 'agent'
      at: string
      kind: 'failure'
      itemId: string
      runId: string
      code: string
      message: string
      hint: string
    }

export interface Counters {
  userMessages: number
  flowClicks: number
  workerOpens: number
}

export interface RequestRecord {
  runId?: string
  messageId?: string
  payloadHash: string
  at: string
  /** run: bound to a RunRecord; notice: bound to an agent message that needed no execution. */
  outcome: 'run' | 'notice'
}

export interface SpaceState {
  /** Local demo schema version. v2 data is migrated in place on load. */
  version: 3
  revision: number
  seq: number
  createdAt: string
  updatedAt: string
  messages: ChatMessage[]
  items: WorkItem[]
  runs: RunRecord[]
  requests: Record<string, RequestRecord>
  counters: Counters
  migratedFrom?: number
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface SubmitInput {
  text: string
  kind?: RunKind
  itemId?: string
  workerId?: string
  questionId?: string
  requestId?: string
  retryOf?: string
}

export interface SubmitOutcome {
  ok: boolean
  duplicate?: boolean
  conflict?: boolean
  notice?: boolean
  runId?: string
  itemId?: string
  messageId?: string
  status?: RunStatus
  terminal?: RunTerminal
  code?: string
  error?: string
}
