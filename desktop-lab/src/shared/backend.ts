import type {
  AnswerQuestionRequest,
  ClientOperation,
  RuntimeView,
  SendInputRequest,
  SubmitActionRequest,
  SubmitReviewRequest,
  TaskDetail,
  TaskId,
  WorkspaceSnapshot,
} from './dto'

/**
 * The single seam between the UI and any SuperAgentPi control service.
 *
 * G0 ships exactly one implementation: the in-memory MockBackend. A future
 * W5 adapter would implement the same methods over authenticated HTTP/SSE.
 * The renderer must not import Electron, Node, SQLite or Pi APIs directly.
 */
export interface SuperAgentBackend {
  readonly mode: 'mock'
  readonly backendName: string

  getRuntime(): Promise<RuntimeView>
  getWorkspaceSnapshot(spaceId?: string): Promise<WorkspaceSnapshot>
  getTask(taskId: TaskId): Promise<TaskDetail | null>

  sendInput(request: SendInputRequest): Promise<ClientOperation>
  submitAction(request: SubmitActionRequest): Promise<ClientOperation>
  answerQuestion(request: AnswerQuestionRequest): Promise<ClientOperation>
  submitReview(request: SubmitReviewRequest): Promise<ClientOperation>

  /**
   * Demo-only change feed standing in for W5 SSE. Implementations must return
   * an unsubscribe function; the G0 mock emits in-process notifications only.
   */
  subscribe(listener: (change: BackendChange) => void): () => void
}

export interface BackendChange {
  type: 'task_changed' | 'operation_changed'
  taskId?: TaskId
  operationId?: string
  at: string
  demo: true
}

export class BackendRejection extends Error {
  readonly code: string
  readonly demo = true

  constructor(code: string, message: string) {
    super(message)
    this.name = 'BackendRejection'
    this.code = code
  }
}
