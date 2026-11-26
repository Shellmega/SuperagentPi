import {
  BackendRejection,
  type BackendChange,
  type SuperAgentBackend,
} from '../shared/backend'
import type {
  AnswerQuestionRequest,
  ClientOperation,
  RuntimeView,
  SendInputRequest,
  SubmitActionRequest,
  SubmitReviewRequest,
  TaskDetail,
  TaskId,
  TimelineEvent,
  WorkspaceSnapshot,
} from '../shared/dto'
import { countFilters } from '../shared/states'
import { DEMO_RUNTIME, DEMO_SPACES, DEMO_TASKS, buildDemoSnapshot } from './fixtures'

export interface MockBackendOptions {
  now?: () => Date
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function newId(prefix: string, seq: number): string {
  return `${prefix}-${String(seq).padStart(4, '0')}`
}

/**
 * In-memory implementation of SuperAgentBackend.
 *
 * It intentionally keeps every delivery at `registered_demo` / `pending` and
 * never claims queued/observed/settled. Those facts require a real control
 * service and are outside G0.
 */
export class MockSuperAgentBackend implements SuperAgentBackend {
  readonly mode = 'mock' as const
  readonly backendName = 'MockSuperAgentBackend'

  private readonly tasks = new Map<TaskId, TaskDetail>()
  private readonly operations = new Map<string, ClientOperation>()
  private readonly listeners = new Set<(change: BackendChange) => void>()
  private readonly now: () => Date
  private seq = 0

  constructor(seed: TaskDetail[] = DEMO_TASKS, options: MockBackendOptions = {}) {
    this.now = options.now ?? (() => new Date())
    for (const task of seed) {
      this.tasks.set(task.id, clone(task))
    }
  }

  async getRuntime(): Promise<RuntimeView> {
    return { ...DEMO_RUNTIME, generatedAt: this.now().toISOString() }
  }

  async getWorkspaceSnapshot(spaceId = 'space-pi-research'): Promise<WorkspaceSnapshot> {
    const space = DEMO_SPACES.find((item) => item.id === spaceId) ?? DEMO_SPACES[0]
    const tasks = [...this.tasks.values()]
      .filter((task) => task.spaceId === space.id)
      .map((task) => ({
        id: task.id,
        spaceId: task.spaceId,
        project: task.project,
        title: task.title,
        goal: task.goal,
        state: task.state,
        revision: task.revision,
        updatedAt: task.updatedAt,
        needsAttention: task.needsAttention,
        attentionLabel: task.attentionLabel,
        candidateVersion: task.candidateVersion,
        runId: task.runId,
        blockingCount: task.blockingCount,
        demo: true as const,
      }))
    const counts = countFilters(tasks)
    return {
      space,
      spaces: clone(DEMO_SPACES),
      tasks,
      counts: {
        total: counts.all,
        attention: counts.attention,
        running: counts.running,
        waiting: counts.waiting,
        blocked: counts.blocked,
        closed: counts.closed,
      },
      watermark: 1042 + this.seq,
      generatedAt: this.now().toISOString(),
      demo: true,
    }
  }

  async getTask(taskId: TaskId): Promise<TaskDetail | null> {
    const task = this.tasks.get(taskId)
    return task ? clone(task) : null
  }

  async sendInput(request: SendInputRequest): Promise<ClientOperation> {
    const task = this.tasks.get(request.taskId)
    if (!task) return this.rejected('send_input', request.taskId, 0, 'E_TASK_NOT_FOUND', '任务不存在')
    const text = request.text.trim()
    if (!text) {
      return this.rejected('send_input', request.taskId, task.revision, 'E_EMPTY_INPUT', '输入为空')
    }
    if (text.length > 4000) {
      return this.rejected(
        'send_input',
        request.taskId,
        task.revision,
        'E_INPUT_TOO_LONG',
        '演示输入上限为 4000 字符',
      )
    }
    if (request.expectedTaskRevision !== task.revision) {
      return this.rejected(
        'send_input',
        request.taskId,
        task.revision,
        'E_TASK_REVISION_CONFLICT',
        `预期任务版本 ${request.expectedTaskRevision} 已过期，当前为 ${task.revision}`,
      )
    }

    const at = this.now().toISOString()
    const operationId = newId('op', ++this.seq)
    const clientRequestId = request.clientRequestId ?? newId('req', this.seq)
    const event: TimelineEvent = {
      id: newId('evt', this.seq),
      at,
      actor: 'user',
      demo: true,
      kind: 'user_message',
      text,
      intent: request.intent,
      delivery: {
        state: 'registered_demo',
        note: '演示：仅登记到进程内夹具；未连接控制服务，也未投递到 Pi。',
        clientRequestId,
      },
    }
    task.timeline.push(event)
    task.revision += 1
    task.updatedAt = at
    task.updatedLabel = '刚刚'
    if (request.intent === 'steer') {
      task.runStatus = task.state === 'running' ? 'RUNNING · 修订已登记（演示）' : task.runStatus
    }

    const operation: ClientOperation = {
      id: operationId,
      kind: 'send_input',
      target: { spaceId: request.spaceId, taskId: request.taskId },
      state: 'pending',
      createdAt: at,
      expectedTaskRevision: task.revision,
      demo: true,
      result: {
        applied: true,
        simulated: true,
        code: 'DEMO_INPUT_REGISTERED',
        message:
          request.intent === 'steer'
            ? '演示：立即调整已登记为待处理意图；真实服务会先持久修订，再决定是否 steer。'
            : '演示：入站事件已登记为 pending；真实服务会返回 deliveryId，并在投递后推进状态。',
        deliveryState: 'registered_demo',
      },
    }
    this.operations.set(operationId, operation)
    this.emit({ type: 'task_changed', taskId: task.id, at, demo: true })
    return clone(operation)
  }

  async answerQuestion(request: AnswerQuestionRequest): Promise<ClientOperation> {
    const task = this.tasks.get(request.taskId)
    if (!task || !task.question) {
      return this.rejected(
        'answer_question',
        request.taskId,
        0,
        'E_QUESTION_NOT_FOUND',
        '当前任务没有待回答问题',
      )
    }
    if (task.question.id !== request.questionId) {
      return this.rejected(
        'answer_question',
        request.taskId,
        task.revision,
        'E_QUESTION_MISMATCH',
        '问题已变化，请重新读取任务',
      )
    }
    if (task.question.answered) {
      return this.rejected(
        'answer_question',
        request.taskId,
        task.revision,
        'E_ALREADY_ANSWERED',
        '该问题已经回答',
      )
    }
    if (request.expectedTaskRevision !== task.revision) {
      return this.rejected(
        'answer_question',
        request.taskId,
        task.revision,
        'E_TASK_REVISION_CONFLICT',
        `预期任务版本 ${request.expectedTaskRevision} 已过期，当前为 ${task.revision}`,
      )
    }
    const text = request.text.trim()
    if (!text && !request.optionId) {
      return this.rejected(
        'answer_question',
        request.taskId,
        task.revision,
        'E_EMPTY_ANSWER',
        '请选择选项或填写回答',
      )
    }

    const at = this.now().toISOString()
    const operationId = newId('op', ++this.seq)
    task.question.answered = true
    task.question.answer = { optionId: request.optionId, text, at, demo: true }
    for (const event of task.timeline) {
      if (event.kind === 'question' && event.questionId === task.question.id) {
        event.answered = true
      }
    }
    task.timeline.push({
      id: newId('evt', this.seq),
      at,
      actor: 'user',
      demo: true,
      kind: 'user_message',
      text: text || '（已选项）',
      intent: 'follow_up',
      delivery: {
        state: 'registered_demo',
        note: '演示：澄清回答只写入内存夹具，未投递到控制服务。',
        clientRequestId: newId('req', this.seq),
      },
    })
    task.state = 'running'
    task.needsAttention = false
    task.attentionLabel = undefined
    task.blockingCount = 0
    task.blockers = []
    task.runStatus = 'RUNNING · 回答已登记（演示）'
    task.revision += 1
    task.updatedAt = at
    task.updatedLabel = '刚刚'
    task.timeline.push({
      id: newId('evt', ++this.seq),
      at,
      actor: 'system',
      demo: true,
      kind: 'state',
      state: 'running',
      title: '回答已登记（演示）',
      text: '演示夹具把任务切回运行中；真实服务会先持久化答案，再由宿主决定是否唤醒模型。',
    })

    const operation: ClientOperation = {
      id: operationId,
      kind: 'answer_question',
      target: { spaceId: task.spaceId, taskId: task.id },
      state: 'pending',
      createdAt: at,
      expectedTaskRevision: task.revision,
      demo: true,
      result: {
        applied: true,
        simulated: true,
        code: 'DEMO_ANSWER_REGISTERED',
        message: '演示：答案已登记到内存夹具；未唤醒 Pi，也未产生 observed/settled 事实。',
        deliveryState: 'registered_demo',
      },
    }
    this.operations.set(operationId, operation)
    this.emit({ type: 'task_changed', taskId: task.id, at, demo: true })
    return clone(operation)
  }

  async submitReview(request: SubmitReviewRequest): Promise<ClientOperation> {
    const task = this.tasks.get(request.taskId)
    if (!task) {
      return this.rejected('submit_review', request.taskId, 0, 'E_TASK_NOT_FOUND', '任务不存在')
    }
    if (!task.candidate) {
      return this.rejected(
        'submit_review',
        request.taskId,
        task.revision,
        'E_CANDIDATE_NOT_FOUND',
        '当前任务没有候选',
      )
    }
    if (task.candidate.id !== request.candidateId || task.candidate.digest !== request.candidateDigest) {
      return this.rejected(
        'submit_review',
        request.taskId,
        task.revision,
        'E_CANDIDATE_DIGEST_MISMATCH',
        '候选已变化；审阅意见不能自动套用到新版本',
      )
    }
    if (task.revision !== request.expectedTaskRevision) {
      return this.rejected(
        'submit_review',
        request.taskId,
        task.revision,
        'E_TASK_REVISION_CONFLICT',
        `预期任务版本 ${request.expectedTaskRevision} 已过期，当前为 ${task.revision}`,
      )
    }
    const failedCheck = task.candidate.checks.find((item) => item.state === 'failed')
    if (failedCheck) {
      return this.rejected(
        'submit_review',
        request.taskId,
        task.revision,
        'E_MECHANICAL_CHECK_FAILED',
        '机械检查未通过，候选不可审阅',
      )
    }
    const missing = task.candidate.review.rubric.filter(
      (item) => item.required && !request.rubric[item.id],
    )
    if (missing.length > 0) {
      return this.rejected(
        'submit_review',
        request.taskId,
        task.revision,
        'E_RUBRIC_INCOMPLETE',
        `还有 ${missing.length} 项必答 rubric 未填写`,
      )
    }

    const at = this.now().toISOString()
    const operationId = newId('op', ++this.seq)
    task.candidate.review.status = 'submitted'
    task.candidate.review.submittedAt = at
    task.candidate.review.reviewer = '本地演示审阅人'
    for (const item of task.candidate.review.rubric) {
      const result = request.rubric[item.id]
      if (result) item.result = result
    }
    task.attentionLabel = '审阅已提交 · 等待门禁'
    task.revision += 1
    task.updatedAt = at
    task.updatedLabel = '刚刚'
    task.timeline.push({
      id: newId('evt', this.seq),
      at,
      actor: 'reviewer',
      demo: true,
      kind: 'review',
      candidateVersion: task.candidate.version,
      status: 'submitted',
      summary: '人工审阅已提交（演示）；采纳仍需服务端门禁',
    })
    task.actions = task.actions.map((action) =>
      action.kind === 'review'
        ? { ...action, enabled: false, reason: '审阅已提交（演示）' }
        : action,
    )

    const operation: ClientOperation = {
      id: operationId,
      kind: 'submit_review',
      target: { spaceId: task.spaceId, taskId: task.id, candidateId: task.candidate.id },
      state: 'pending',
      createdAt: at,
      expectedTaskRevision: task.revision,
      demo: true,
      result: {
        applied: true,
        simulated: true,
        code: 'DEMO_REVIEW_REGISTERED',
        message: '演示：审阅记录只写入内存夹具；未生成 ReviewRecord，也未进入采纳门禁。',
      },
    }
    this.operations.set(operationId, operation)
    this.emit({ type: 'task_changed', taskId: task.id, at, demo: true })
    return clone(operation)
  }

  async submitAction(request: SubmitActionRequest): Promise<ClientOperation> {
    const task = this.tasks.get(request.taskId)
    if (!task) {
      return this.rejected('submit_action', request.taskId, 0, 'E_TASK_NOT_FOUND', '任务不存在')
    }
    if (task.revision !== request.expectedTaskRevision) {
      return this.rejected(
        'submit_action',
        request.taskId,
        task.revision,
        'E_TASK_REVISION_CONFLICT',
        `预期任务版本 ${request.expectedTaskRevision} 已过期，当前为 ${task.revision}`,
      )
    }
    const available = task.actions.find((action) => action.kind === request.kind)
    if (!available) {
      return this.rejected(
        'submit_action',
        request.taskId,
        task.revision,
        'E_ACTION_UNAVAILABLE',
        '当前任务不提供该动作',
      )
    }
    if (!available.enabled) {
      return this.rejected(
        'submit_action',
        request.taskId,
        task.revision,
        'E_ACTION_DISABLED',
        available.reason ?? '动作当前不可用',
      )
    }
    if (request.kind === 'adopt') {
      return this.rejected(
        'submit_action',
        request.taskId,
        task.revision,
        'E_NOT_IMPLEMENTED_IN_G0',
        'G0 只展示采纳状态，不实现 candidateDigest + 版本 + 幂等键的服务端门禁',
      )
    }

    const at = this.now().toISOString()
    const operationId = newId('op', ++this.seq)
    task.timeline.push({
      id: newId('evt', this.seq),
      at,
      actor: 'system',
      demo: true,
      kind: 'state',
      state: task.state,
      title: `已登记演示操作：${available.label}`,
      text: `演示：只生成操作回执样式，未调用控制服务。${
        request.note ? `备注：${request.note}` : ''
      }`,
    })
    task.revision += 1
    task.updatedAt = at
    task.updatedLabel = '刚刚'

    const operation: ClientOperation = {
      id: operationId,
      kind: 'submit_action',
      target: { spaceId: task.spaceId, taskId: task.id },
      state: 'pending',
      createdAt: at,
      expectedTaskRevision: task.revision,
      demo: true,
      result: {
        applied: true,
        simulated: true,
        code: 'DEMO_ACTION_REGISTERED',
        message: `演示：${available.label} 仅登记为本地回执；真实服务会校验权限、版本与幂等键。`,
      },
    }
    this.operations.set(operationId, operation)
    this.emit({ type: 'task_changed', taskId: task.id, at, demo: true })
    return clone(operation)
  }

  subscribe(listener: (change: BackendChange) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(change: BackendChange): void {
    for (const listener of this.listeners) listener(change)
  }

  private rejected(
    kind: ClientOperation['kind'],
    taskId: string,
    revision: number,
    code: string,
    message: string,
  ): ClientOperation {
    const at = this.now().toISOString()
    const operation: ClientOperation = {
      id: newId('op', ++this.seq),
      kind,
      target: { taskId },
      state: 'rejected',
      createdAt: at,
      expectedTaskRevision: revision,
      demo: true,
      result: { applied: false, simulated: true, code, message },
    }
    this.operations.set(operation.id, operation)
    return clone(operation)
  }
}

/** Convenience for docs/tests: assert the mock never claims a live service. */
export function assertOfflineRuntime(runtime: RuntimeView): void {
  if (runtime.serviceConnected || runtime.piStarted || runtime.databaseRead) {
    throw new BackendRejection('E_NOT_OFFLINE', 'G0 夹具不得声明已连接服务、Pi 或数据库')
  }
}

/** Exported for tests that want the unfiltered seed, independent of the mock. */
export function demoSnapshot() {
  return buildDemoSnapshot('space-pi-research')
}
