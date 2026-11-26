/** Frozen S2 wire contract. Keep in sync with docs/SUPERAGENT_RUN_CONTRACT_v1.md. */
import type {
  AppliedConstraint,
  Finding,
  InputReceipt,
  PipelineStep,
  Question,
  SelectionRules,
  SelfCheck,
  WorkerResult,
} from '../types'
export const PROTOCOL = 'sap-run/1'
export const SERVICE_ID = 'superagent-local-worker'
export const SERVICE_VERSION = 's2.0'
export const ALGORITHM_ID = 'rule-table-v1'
export const DEFAULT_SERVICE_PORT = 8791
export const DEFAULT_SERVICE_URL = `http://127.0.0.1:${DEFAULT_SERVICE_PORT}`

export type RunKindWire = 'start' | 'suggestion' | 'worker_constraint' | 'answer'

export interface RunRequest {
  protocol: typeof PROTOCOL
  requestId: string
  itemId: string
  kind: RunKindWire
  text: string
  materialText: string
  materialDigest: string
  baseVersion: number
  constraints: AppliedConstraint[]
  baseRules: SelectionRules
  at: string
}

export interface ExecutorInfo {
  id: typeof SERVICE_ID
  version: typeof SERVICE_VERSION
  algorithm: typeof ALGORITHM_ID
}

export interface RunAccepted {
  protocol: typeof PROTOCOL
  serviceRunId: string
  requestId: string
  acceptedAt: string
  executor: ExecutorInfo
}

export type ServiceStatus = 'queued' | 'running' | 'delivered' | 'question' | 'notice' | 'failed'

export interface ServiceStep {
  id: string
  label: string
  detail: string
  status: 'pending' | 'done'
  at?: string
}

export interface ServiceVersionPayload {
  origin: 'initial' | 'suggestion' | 'worker'
  sourceLabel: string
  receipt: InputReceipt
  constraints: AppliedConstraint[]
  rules: SelectionRules
  included: Finding[]
  excluded: Finding[]
  totalFindings: number
  totalEntries: number
  mergedCount: number
  steps: PipelineStep[]
  workers: WorkerResult[]
  selfCheck: SelfCheck
}

export interface ServiceQuestion {
  reason: Question['reason']
  text: string
  why: string
  hint: string
}

/** S3 addendum: one in-flight guidance per service run. */
export type GuidanceStateName = 'open' | 'queued' | 'applied' | 'missed'

export interface GuidanceState {
  state: GuidanceStateName
  workerId: 'w-rank'
  workerName: string
  openedAt?: string
  deadline?: string
  receivedAt?: string
  appliedAt?: string
  requestId?: string
  text?: string
  effect?: string
  constraints?: AppliedConstraint[]
}

export interface GuidanceRequest {
  protocol: typeof PROTOCOL
  requestId: string
  itemId: string
  workerId: string
  text: string
  expectedVersion?: number
  at: string
}

export interface GuidanceReceipt {
  protocol: typeof PROTOCOL
  serviceRunId: string
  requestId: string
  accepted: boolean
  applied: boolean
  code?: 'E_GUIDANCE_MISSED' | 'E_RUN_FINISHED' | 'E_TARGET_STALE' | 'E_GUIDANCE_NOOP' | 'E_ID_CONFLICT'
  message: string
  receivedAt: string
  appliedAt?: string
  effect?: string
  state?: GuidanceStateName
  guidance?: GuidanceState
}

export interface ServiceFailure {
  code: string
  message: string
  hint: string
}

export interface ServiceRunView {
  protocol: typeof PROTOCOL
  serviceRunId: string
  requestId: string
  itemId: string
  status: ServiceStatus
  steps: ServiceStep[]
  acceptedAt: string
  updatedAt: string
  executor: ExecutorInfo
  terminal?: { type: 'delivered' | 'question' | 'notice' | 'failed' }
  receipt?: InputReceipt
  version?: ServiceVersionPayload
  workers?: WorkerResult[]
  guidance?: GuidanceState
  guidanceRequests?: Record<string, { hash: string; receipt: GuidanceReceipt }>
  question?: ServiceQuestion
  notice?: { message: string }
  failure?: ServiceFailure
  request?: RunRequest
}

export interface ServiceError {
  protocol: typeof PROTOCOL
  code: string
  error: string
}

export interface HealthView {
  protocol: typeof PROTOCOL
  ok: boolean
  serviceId: string
  version: string
  algorithm: string
  runs: number
  testMode: boolean
  startedAt: string
  archives?: number
}

/** S4a local recovery archive. The code itself is returned once and never stored in clear. */
export interface ArchivePayload {
  item: unknown
  versions: unknown[]
  runs: unknown[]
  messages: unknown[]
  requests: Record<string, unknown>
  seq?: number
  revision?: number
  counters?: unknown
}

/**
 * S4b: the client proposes the recovery code on the very first write, so a retry
 * after a lost receipt reuses the same code instead of creating a second archive.
 * The worker still stores only `digest(code)` and echoes the confirmed code back.
 */
export interface ArchiveWrite extends ArchivePayload {
  code?: string
}

export interface ArchiveReceipt {
  protocol: typeof PROTOCOL
  itemId: string
  archiveId?: string
  recoveryCode?: string
  archivedAt: string
  versionCount: number
}

export interface RecoveredArchive extends ArchivePayload {
  protocol: typeof PROTOCOL
  itemId: string
  archiveId?: string
  archivedAt: string
}
