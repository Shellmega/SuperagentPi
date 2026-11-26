/**
 * Presentation DTOs for the G0 offline desktop lab.
 *
 * These are LAB-ONLY shapes: they are not the shared W2/W3/W5 contract and must
 * not be copied into Act/ or treated as a frozen domain schema. See
 * docs/INTERFACE_QUESTIONS.md for the mapping questions that remain open.
 */

export const PLAN_ID = 'gui-g0' as const

export type DemoFlag = true

export type SpaceId = string
export type TaskId = string
export type TaskState =
  | 'running'
  | 'waiting_answer'
  | 'unknown'
  | 'candidate_check_failed'
  | 'pending_review'
  | 'adopted_finalizing'

export type CandidateCheckState = 'passed' | 'failed' | 'pending' | 'skipped'
export type RubricResult = 'pass' | 'fail' | 'unknown'
export type ReviewStatus = 'not_started' | 'in_progress' | 'submitted'
export type EvidenceStatus = 'supported' | 'partial' | 'missing'
export type DeliveryState =
  | 'registered_demo'
  | 'pending'
  | 'dispatching'
  | 'queued'
  | 'observed'
  | 'settled'
  | 'failed'
  | 'ambiguous'
export type ActionKind =
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'revise'
  | 'archive'
  | 'review'
  | 'adopt'
  | 'reconcile'
export type ComposerIntent = 'follow_up' | 'steer'

export interface RuntimeView {
  planId: typeof PLAN_ID
  mode: 'mock'
  demo: DemoFlag
  backendName: string
  serviceConnected: false
  piStarted: false
  databaseRead: false
  generatedAt: string
  note: string
}

export interface ShellInfo {
  platform: string
  electron: string
  chrome: string
  appProtocol: string
}

export interface SpaceSummary {
  id: SpaceId
  name: string
  project: string
}

export interface Requirement {
  id: string
  label: string
  detail: string
  required: boolean
  status: 'met' | 'partial' | 'unknown'
}

export interface Blocker {
  code: string
  label: string
  detail: string
  severity: 'blocking' | 'warning'
}

export interface BudgetView {
  modelTokensUsed: number
  modelTokensLimit: number
  toolCalls: number
  jobsAlive: number
  holdTokens: number
}

export interface TaskSummary {
  id: TaskId
  spaceId: SpaceId
  project: string
  title: string
  goal: string
  state: TaskState
  revision: number
  updatedAt: string
  needsAttention: boolean
  attentionLabel?: string
  candidateVersion?: number
  runId?: string
  blockingCount: number
  demo: DemoFlag
}

export interface DeliveryView {
  state: DeliveryState
  note: string
  clientRequestId?: string
}

export interface TimelineBase {
  id: string
  at: string
  actor: 'user' | 'router' | 'worker' | 'reviewer' | 'system'
  demo: DemoFlag
}

export interface UserMessageEvent extends TimelineBase {
  kind: 'user_message'
  text: string
  intent: ComposerIntent
  delivery: DeliveryView
}

export interface AssistantMessageEvent extends TimelineBase {
  kind: 'assistant_message'
  text: string
  streaming?: boolean
}

export interface RouterDecisionEvent extends TimelineBase {
  kind: 'router_decision'
  text: string
  detail: string
}

export interface ToolCallEvent extends TimelineBase {
  kind: 'tool_call'
  toolCallId: string
  name: string
  status: 'running' | 'done' | 'failed'
  summary: string
  detail?: string
  parentToolCallId?: string
}

export interface JobEvent extends TimelineBase {
  kind: 'job'
  jobId: string
  state: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'UNKNOWN'
  summary: string
  startedAt: string
  note: string
}

export interface StateEvent extends TimelineBase {
  kind: 'state'
  state: TaskState
  title: string
  text: string
}

export interface QuestionEvent extends TimelineBase {
  kind: 'question'
  questionId: string
  text: string
  required: boolean
  answered: boolean
}

export interface ValidationEvent extends TimelineBase {
  kind: 'validation'
  candidateVersion: number
  result: 'passed' | 'failed'
  summary: string
  failedCount: number
}

export interface ReviewEvent extends TimelineBase {
  kind: 'review'
  candidateVersion: number
  status: 'requested' | 'submitted'
  summary: string
}

export interface AcceptanceEvent extends TimelineBase {
  kind: 'acceptance'
  candidateVersion: number
  summary: string
  canClose: boolean
}

export type TimelineEvent =
  | UserMessageEvent
  | AssistantMessageEvent
  | RouterDecisionEvent
  | ToolCallEvent
  | JobEvent
  | StateEvent
  | QuestionEvent
  | ValidationEvent
  | ReviewEvent
  | AcceptanceEvent

export interface CandidateCheck {
  id: string
  label: string
  state: CandidateCheckState
  detail: string
  evidenceRef?: string
}

export interface RubricItem {
  id: string
  criterion: string
  guidance: string
  required: boolean
  result: RubricResult | null
  note: string
}

export interface ReviewView {
  status: ReviewStatus
  submittedAt?: string
  reviewer?: string
  rubric: RubricItem[]
}

export interface AcceptanceView {
  state: 'not_started' | 'recorded' | 'blocked'
  recordedAt?: string
  recordedBy?: string
  blockers: Blocker[]
}

export interface EvidenceClaim {
  id: string
  claim: string
  status: EvidenceStatus
  locator: string
  sourceTitle: string
  sourceVersion: string
  excerpt: string
}

export interface CandidateView {
  id: string
  taskId: TaskId
  version: number
  digest: string
  createdAt: string
  summary: string
  checks: CandidateCheck[]
  review: ReviewView
  acceptance: AcceptanceView
  evidence: EvidenceClaim[]
}

export interface QuestionView {
  id: string
  taskId: TaskId
  askedBy: string
  text: string
  required: boolean
  createdAt: string
  options: Array<{ id: string; label: string; detail: string }>
  answered: boolean
  answer?: { optionId?: string; text: string; at: string; demo: DemoFlag }
}

export interface ActionAvailability {
  kind: ActionKind
  label: string
  enabled: boolean
  reason?: string
  demoOnly: DemoFlag
}

export interface ProjectionView {
  state: 'complete' | 'incomplete'
  code?: 'E_PROJECTION_FACTS'
  note: string
}

export interface TaskDetail extends TaskSummary {
  goalDetail: string
  requirements: Requirement[]
  inputRevision: number
  runStatus: string
  blockers: Blocker[]
  budget: BudgetView
  timeline: TimelineEvent[]
  candidate?: CandidateView
  question?: QuestionView
  acceptance?: AcceptanceView
  projection: ProjectionView
  actions: ActionAvailability[]
  updatedLabel: string
}

export interface WorkspaceSnapshot {
  space: SpaceSummary
  spaces: SpaceSummary[]
  tasks: TaskSummary[]
  counts: {
    total: number
    attention: number
    running: number
    waiting: number
    blocked: number
    closed: number
  }
  watermark: number
  generatedAt: string
  demo: DemoFlag
}

export interface ClientOperation {
  id: string
  kind: 'send_input' | 'submit_action' | 'answer_question' | 'submit_review'
  target: { spaceId?: string; taskId: TaskId; candidateId?: string }
  state: 'pending' | 'completed' | 'rejected'
  createdAt: string
  expectedTaskRevision: number
  demo: DemoFlag
  result: {
    applied: boolean
    simulated: DemoFlag
    code?: string
    message: string
    deliveryState?: DeliveryState
  }
}

export interface SendInputRequest {
  spaceId: SpaceId
  taskId: TaskId
  text: string
  intent: ComposerIntent
  clientRequestId?: string
  attachmentRefs?: string[]
  expectedTaskRevision: number
}

export interface SubmitActionRequest {
  taskId: TaskId
  kind: ActionKind
  expectedTaskRevision: number
  note?: string
}

export interface AnswerQuestionRequest {
  taskId: TaskId
  questionId: string
  optionId?: string
  text: string
  expectedTaskRevision: number
}

export interface SubmitReviewRequest {
  taskId: TaskId
  candidateId: string
  candidateDigest: string
  rubric: Record<string, RubricResult>
  note?: string
  expectedTaskRevision: number
}
