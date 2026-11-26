/** G0.2 lab-only proposals. Not a W3/W5 schema; no production adapter exists. */
import type { SuperAgentBackend } from '../shared/backend'
import type { TaskDetail, TaskState } from '../shared/dto'

export const LAB_PLAN_ID = 'gui-g0-2'
export const SPACE_ID = 'space-pi-research'
export type RouterTarget = { kind: 'router'; spaceId: string; threadId?: string; taskId?: string; workItemId?: string }
export type WorkerTarget = { kind: 'worker'; spaceId: string; taskId: string; workItemId: string; assignmentRef: string }
export type InputTarget = RouterTarget | WorkerTarget
export type InputMode = 'supplement' | 'next_turn' | 'steer' | 'pause_worker'
export const MODE_LABELS: Record<InputMode, string> = { supplement: '补充材料', next_turn: '下轮指导', steer: '立即调整', pause_worker: '暂停该 Worker' }
export interface TargetRequest {
  target: InputTarget
  mode: InputMode
  payload: { text: string; attachmentRefs?: string[] }
  expected: { taskRevision?: number; assignmentVersion?: number }
  clientRequestId: string
}
export interface TargetOperation {
  clientRequestId: string
  target: InputTarget
  targetLabel: string
  mode: InputMode | 'pause_task' | 'resume_task' | 'cancel_task'
  expected: TargetRequest['expected']
  state: 'pending'
  registration?: 'registered_demo'
  result: { ok: boolean; code: string; message: string; currentAssignmentRef?: string; currentAssignmentVersion?: number }
  simulated: true
}
export interface LabMessage { id: string; text: string; target: InputTarget; targetLabel: string; mode: InputMode; clientRequestId: string }
export interface WorkSummary { id: string; taskId: string; title: string; goal: string; state: TaskState; requiresAdoption?: boolean; reviewSubmitted?: boolean }
export interface AttentionItem { id: string; label: string; detail: string; workId: string; workerId?: string; source?: boolean }
export interface RouterHomeView {
  spaceId: string
  threadId: string
  focus: string
  works: WorkSummary[]
  attention: AttentionItem[]
  messages: LabMessage[]
  results: Array<{ title: string; workId: string; note: string }>
  coverage: string[]
  unknowns: string[]
}
export interface WorkerView {
  workItemId: string
  parentWorkId: string
  taskId: string
  spaceId: string
  name: string
  responsibility: string
  assignmentRef: string
  assignmentVersion: number
  currentAssignmentRef: string
  active: boolean
  state: TaskState
  adoptedRequirementVersion: number
  requiredVersion: number
  progress: string
  tools: Array<{ label: string; detail: string }>
  artifacts: string[]
  history: Array<{ runId: string; sessionId: string; event: string }>
  messages: LabMessage[]
  task: TaskDetail
}
export interface WorkItemView extends WorkSummary {
  task: TaskDetail
  requirementVersion: number
  requirementHistory: Array<{ version: number; summary: string }>
  workers: WorkerView[]
  decisions: string[]
  candidateGate: { stale: boolean; attemptedOldPublication: boolean; message: string }
  messages: LabMessage[]
}
export type Capability = 'mention' | 'full_verified' | 'claimed' | 'disconnected'
export interface ConnectionView {
  id: string; name: string; botId: string; spaceId: string; bindings: string[]
  capability: Capability; label: string; coverage: string; lastEvent: string; gap: string
  speechRule: string; budget: string
  events: Array<{ eventId: string; kind: 'mention' | 'full'; text: string; duplicates: number; suggestion: string; workId: string }>
}
export interface ConsultationView {
  consultationId: string; decisionRef: string; sessionLabel: string; simulated: true
  independent: Array<{ id: string; finding: string; evidence: string; response: '采纳' | '反驳' | '待实验' | '需用户选择'; reason: string }>
  compare: string; unresolved: string[]; prohibited: string[]
}
export interface G02Backend extends SuperAgentBackend {
  readRouterHome(spaceId: string): Promise<RouterHomeView>
  readWork(workItemId: string): Promise<WorkItemView>
  readWorker(workItemId: string, assignmentRef?: string): Promise<WorkerView>
  submitTargetInput(request: TargetRequest): Promise<TargetOperation>
  submitTaskControl(request: { workId: string; kind: 'pause' | 'resume' | 'cancel'; expectedTaskRevision: number; clientRequestId: string }): Promise<TargetOperation>
  readConnections(spaceId: string): Promise<ConnectionView[]>
  requestDesignConsultation(decisionRef: string): Promise<ConsultationView>
  /** Explicit fixture controls; never exposed as production operations. */
  demoReplaceWorker(workItemId: string): Promise<void>
  demoAdvanceRun(workId: string): Promise<void>
  demoPublishOldCandidate(workId: string): Promise<void>
}

export function draftKey(target: InputTarget): string {
  return JSON.stringify([target.kind, target.spaceId, target.taskId ?? null, target.workItemId ?? null,
    target.kind === 'worker' ? target.assignmentRef : null, target.kind === 'router' ? target.threadId ?? null : null])
}
export class DraftStore {
  private drafts = new Map<string, { text: string; mode: InputMode }>()
  read(target: InputTarget) { return this.drafts.get(draftKey(target)) ?? { text: '', mode: 'supplement' as const } }
  write(target: InputTarget, value: { text: string; mode: InputMode }) { this.drafts.set(draftKey(target), value) }
  clear(target: InputTarget) { this.drafts.delete(draftKey(target)) }
  previousWorkerDrafts(target: WorkerTarget) {
    return [...this.drafts.entries()].flatMap(([key, value]) => {
      const [kind, spaceId, taskId, workItemId, assignmentRef] = JSON.parse(key)
      if (kind !== 'worker' || spaceId !== target.spaceId || taskId !== target.taskId || workItemId !== target.workItemId || assignmentRef === target.assignmentRef || !value.text.length) return []
      return [{ target: { kind, spaceId, taskId, workItemId, assignmentRef } as WorkerTarget, value: { ...value } }]
    })
  }
  copyToEmpty(source: WorkerTarget, destination: WorkerTarget): boolean {
    if (source.spaceId !== destination.spaceId || source.taskId !== destination.taskId || source.workItemId !== destination.workItemId || draftKey(source) === draftKey(destination)) return false
    const original = this.read(source)
    if (this.read(destination).text.length || !original.text.length) return false
    this.write(destination, { ...original })
    return true
  }
}
