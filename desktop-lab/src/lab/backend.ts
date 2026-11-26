import { MockSuperAgentBackend } from '../mock/backend'
import { DEMO_TASKS } from '../mock/fixtures'
import type { BackendChange } from '../shared/backend'
import type { ClientOperation, SubmitReviewRequest, TaskDetail } from '../shared/dto'
import { connectionFixtures, consultationFixture, ROLES, WORK_NAMES } from './fixtures'
import { draftKey, MODE_LABELS, SPACE_ID } from './types'
import type { G02Backend, InputTarget, LabMessage, RouterHomeView, TargetOperation, TargetRequest, WorkerView, WorkItemView } from './types'

interface WorkRecord { id: string; taskId: string; title: string; version: number; initialVersion: number; revisions: WorkItemView['requirementHistory']; oldPublication: boolean; runSequence: number }
interface Assignment { workItemId: string; parentWorkId: string; taskId: string; name: string; responsibility: string; assignmentRef: string; version: number; adopted: number; active: boolean }
const copy = <T,>(value: T): T => structuredClone(value)

/** In-process simulator; deliberately has no network, persistence or execution ports. */
export class G02MockBackend extends MockSuperAgentBackend implements G02Backend {
  private works = new Map<string, WorkRecord>()
  private assignments = new Map<string, Assignment[]>()
  private messages: LabMessage[] = []
  private requests = new Map<string, { signature: string; promise: Promise<TargetOperation> }>()
  private labListeners = new Set<(change: BackendChange) => void>()
  private consultationSequence = 0

  constructor() {
    super()
    DEMO_TASKS.forEach((task, index) => {
      const id = `W-${101 + index}`
      this.works.set(id, { id, taskId: task.id, title: WORK_NAMES[index], version: task.inputRevision, initialVersion: task.inputRevision,
        revisions: [{ version: Math.max(1, task.inputRevision - 1), summary: '明确目标与必需需求（历史模拟记录）' }, { version: task.inputRevision, summary: '固定来源版本，保留验收与收尾约束' }], oldPublication: false, runSequence: 1 })
      const roles = index === 0 ? ROLES.slice(0, 2) : [ROLES[index === 5 ? 2 : index === 4 ? 1 : 0]]
      roles.forEach(role => {
        const workerId = `${id}-${role.key}`
        this.assignments.set(workerId, [{ workItemId: workerId, parentWorkId: id, taskId: task.id, name: role.name,
          responsibility: role.responsibility, assignmentRef: `asg-${workerId}-1`, version: 1, adopted: task.inputRevision, active: true }])
      })
    })
  }
  override subscribe(listener: (change: BackendChange) => void): () => void {
    this.labListeners.add(listener)
    const unsub = super.subscribe(listener)
    return () => { unsub(); this.labListeners.delete(listener) }
  }
  private changed(taskId?: string) {
    this.labListeners.forEach(listener => listener({ type: 'task_changed', taskId, at: new Date().toISOString(), demo: true }))
  }
  private work(id: string) {
    const work = this.works.get(id)
    if (!work) throw new Error(`E_WORK_NOT_FOUND: ${id}`)
    return work
  }
  override async getTask(taskId: string): Promise<TaskDetail | null> {
    const task = await super.getTask(taskId)
    if (!task) return null
    const work = [...this.works.values()].find(w => w.taskId === taskId)
    if (!work) return task
    task.title = work.title
    task.inputRevision = work.version
    if (work.version !== work.initialVersion) {
      task.blockers.push({ code: 'LAB_REQUIREMENTS_NOT_ADOPTED', label: '新要求尚未采用', detail: '模拟修订已登记；旧候选不能沿用旧验收。没有真实采用事实。', severity: 'blocking' })
      task.blockingCount = task.blockers.length
      if (task.candidate) {
        task.candidate.summary = '旧候选已失效；新要求尚未采用，旧验收不能沿用。'
        task.candidate.acceptance = { state: 'blocked', blockers: task.blockers }
        task.candidate.review.status = 'not_started'
      }
      task.actions = task.actions.map(a => ['review', 'adopt', 'archive'].includes(a.kind) ? { ...a, enabled: false, reason: '新要求尚未采用，旧候选失效' } : a)
    }
    return task
  }
  override async submitReview(request: SubmitReviewRequest): Promise<ClientOperation> {
    const work = [...this.works.values()].find(w => w.taskId === request.taskId)
    if (work && work.version !== work.initialVersion) {
      return { id: 'lab-rejected-review', kind: 'submit_review', target: { taskId: request.taskId }, state: 'rejected', createdAt: new Date().toISOString(), expectedTaskRevision: request.expectedTaskRevision, demo: true,
        result: { applied: false, simulated: true, code: 'E_CANDIDATE_STALE', message: '模拟拒绝：旧候选不能沿用旧验收；新要求尚未采用。' } }
    }
    return super.submitReview(request)
  }
  async readRouterHome(spaceId: string): Promise<RouterHomeView> {
    if (spaceId !== SPACE_ID) throw new Error('E_SPACE_NOT_FOUND')
    const works = await Promise.all([...this.works.values()].map(async w => {
      const task = (await this.getTask(w.taskId))!
      return { id: w.id, taskId: w.taskId, title: w.title, goal: task.goal, state: task.state, requiresAdoption: w.version !== w.initialVersion, reviewSubmitted: task.candidate?.review.status === 'submitted' }
    }))
    const reviewWork = this.work('W-105')
    const reviewTask = await this.getTask(reviewWork.taskId)
    const reviewAttention = reviewWork.version !== reviewWork.initialVersion
      ? [{ id: 'requirements', label: '要求待采用', detail: '新要求尚未采用；旧候选失效，需重新检查后审阅', workId: reviewWork.id }]
      : reviewTask?.candidate?.review.status !== 'submitted' && reviewTask?.actions.some(a => a.kind === 'review' && a.enabled)
        ? [{ id: 'review', label: '人工审阅', detail: '方案的三项必需标准待复核', workId: reviewWork.id }]
        : []
    return copy({ spaceId, threadId: 'router-main', focus: '继续研究方案，先解决来源范围与证据版本。', works,
      attention: [
        ...((await this.getTask('T-102'))?.question?.answered ? [] : [{ id: 'answer', label: '等待回答', detail: '来源应固定到哪一版？', workId: 'W-102', workerId: 'W-102-source' }]),
        ...reviewAttention,
        { id: 'unknown', label: 'UNKNOWN 对账', detail: '旧写者状态未知；恢复仍受阻', workId: 'W-103', workerId: 'W-103-source' },
        { id: 'qq', label: 'QQ 来源待确认', detail: '群内提出延期，是否影响研究方案？', workId: 'W-101', source: true },
      ],
      messages: this.messages.filter(m => m.target.kind === 'router' && !m.target.workItemId),
      results: [{ title: '研究方案 · 草案 v3', workId: 'W-101', note: '检查中 · 未采纳' }, { title: '事实边界说明 · v4', workId: 'W-106', note: '历史模拟采纳 · 仍有收尾阻塞' }],
      coverage: ['项目群：仅 @，未观察全群', '资料群：全量样本已验证（模拟）', '另有 2 个连接未验证或断开'],
      unknowns: ['全群历史覆盖未知；断线缺口未补齐', '真实执行、投递与顾问效果均未验证'],
    })
  }
  async readWork(id: string): Promise<WorkItemView> {
    const work = this.work(id)
    const task = (await this.getTask(work.taskId))!
    const workers = await Promise.all([...this.assignments.keys()].filter(k => this.assignments.get(k)![0].parentWorkId === id).map(k => this.readWorker(k)))
    return copy({ id, taskId: task.id, title: work.title, goal: task.goal, state: task.state, reviewSubmitted: task.candidate?.review.status === 'submitted', task, requirementVersion: work.version,
      requirementHistory: work.revisions, workers, decisions: ['保留必需需求与固定来源；不把运行更替当新事项。', '审阅、采纳和关闭分别判断；来源提议尚未授权。'],
      candidateGate: { stale: work.version !== work.initialVersion, attemptedOldPublication: work.oldPublication,
        message: work.oldPublication ? '模拟拒绝旧候选发布 · E_CANDIDATE_STALE；不能沿用旧验收。' : work.version !== work.initialVersion ? '新要求尚未采用；旧候选不能沿用旧验收。' : '候选检查、审阅、采纳与关闭继续使用各自门禁。' },
      messages: this.messages.filter(m => m.target.kind === 'router' && m.target.workItemId === id),
    })
  }
  async readWorker(id: string, ref?: string): Promise<WorkerView> {
    const history = this.assignments.get(id)
    const assignment = ref ? history?.find(a => a.assignmentRef === ref) : history?.at(-1)
    if (!assignment || !history) throw new Error('E_ASSIGNMENT_NOT_FOUND')
    const work = this.work(assignment.parentWorkId)
    const task = (await this.getTask(assignment.taskId))!
    return copy({ ...assignment, assignmentVersion: assignment.version, currentAssignmentRef: history.at(-1)!.assignmentRef,
      spaceId: SPACE_ID, state: task.state, adoptedRequirementVersion: assignment.adopted, requiredVersion: work.version,
      progress: !assignment.active ? '历史分配已结束 · 只读' : work.version !== assignment.adopted ? '新要求尚未采用；模拟输入仍待处理' : task.goalDetail,
      tools: task.timeline.filter(e => e.kind === 'tool_call' || e.kind === 'job').map(e => ({ label: e.summary, detail: e.kind === 'tool_call' ? e.detail ?? '仅模拟记录' : e.note })),
      artifacts: task.candidate ? [`候选 v${task.candidate.version} · ${task.candidate.summary}`] : ['候选资料缺失，不能推断为无产物'],
      history: Array.from({ length: work.runSequence }, (_, i) => ({ runId: `mock-run-${id}-${i + 1}`, sessionId: `mock-session-${id}-${i + 1}`, event: i === 0 ? '初始执行' : i % 2 ? 'compact 后恢复；事项与要求连续' : '新 run 恢复；保留要求与决策' })),
      messages: this.messages.filter(m => m.target.kind === 'worker' && m.target.workItemId === id && m.target.assignmentRef === assignment.assignmentRef), task,
    })
  }
  private label(target: InputTarget) {
    if (target.kind === 'router') return target.workItemId ? `协调者 · 关于：${this.works.get(target.workItemId)?.title ?? '未知事项'}` : '协调者'
    const a = this.assignments.get(target.workItemId)?.find(a => a.assignmentRef === target.assignmentRef)
    return `${a?.name ?? '未知 Worker'} · ${target.assignmentRef}`
  }
  /** Reserve the ID before any await; overlapping callers share the same settled result. */
  private once(id: string, signature: string, op: TargetOperation, run: () => Promise<TargetOperation>): Promise<TargetOperation> {
    const reject = (code: string, message: string) => Promise.resolve(copy({ ...op, result: { ok: false, code, message: `模拟拒绝：${message}` } }))
    if (!id.trim()) return reject('E_REQUEST_ID_REQUIRED', '缺少请求标识')
    const prior = this.requests.get(id)
    if (prior) return prior.signature === signature ? prior.promise.then(copy) : reject('E_REQUEST_ID_CONFLICT', '相同 clientRequestId 的内容或目标不同')
    const promise = Promise.resolve().then(run)
    this.requests.set(id, { signature, promise })
    return promise.then(copy)
  }
  async submitTargetInput(request: TargetRequest): Promise<TargetOperation> {
    const r = copy(request)
    const op: TargetOperation = { clientRequestId: r.clientRequestId, target: r.target, targetLabel: this.label(r.target), mode: r.mode, expected: r.expected, state: 'pending', simulated: true,
      result: { ok: false, code: '', message: '' } }
    return this.once(r.clientRequestId, JSON.stringify(r), op, () => this.applyTargetInput(r, op))
  }
  private async applyTargetInput(r: TargetRequest, op: TargetOperation): Promise<TargetOperation> {
    const reject = (code: string, message: string) => { op.result = { ...op.result, ok: false, code, message: `模拟拒绝：${message}` }; return copy(op) }
    if (r.target.spaceId !== SPACE_ID) return reject('E_SPACE_MISMATCH', '空间不匹配')
    if (!r.payload.text.trim() || r.payload.text.length > 4000) return reject('E_INPUT_INVALID', '输入须为 1–4000 字符')
    const worker = r.target.kind === 'worker' ? this.assignments.get(r.target.workItemId)?.at(-1) : undefined
    const workId = worker?.parentWorkId ?? (r.target.kind === 'router' ? r.target.workItemId : undefined)
    const work = workId ? this.works.get(workId) : undefined
    if (r.target.kind === 'worker') {
      if (!worker || !worker.active || worker.assignmentRef !== r.target.assignmentRef || worker.version !== r.expected.assignmentVersion || worker.taskId !== r.target.taskId) {
        op.result.currentAssignmentRef = worker?.assignmentRef
        op.result.currentAssignmentVersion = worker?.version
        return reject('E_TARGET_STALE', `目标过期/冲突；当前分配 ${worker?.assignmentRef ?? '未知'}。保留原目标与草稿，刷新后手动重发。`)
      }
    } else if (r.target.taskId || r.target.workItemId) {
      if (!work || work.taskId !== r.target.taskId) return reject('E_TARGET_MISMATCH', '事项归属不匹配')
    } else if (r.mode === 'steer' || r.mode === 'pause_worker') return reject('E_MODE_SCOPE', '此操作需要明确的工作目标')
    if (r.mode === 'pause_worker' && r.target.kind !== 'worker') return reject('E_MODE_SCOPE', '暂停 Worker 必须绑定 Worker')
    const task = work ? await super.getTask(work.taskId) : null
    if (task && task.revision !== r.expected.taskRevision) return reject('E_TASK_REVISION_CONFLICT', `事项版本已变化，当前 ${task.revision}；刷新后手动重发`)
    // Recheck after the async read; a replacement cannot sneak between validation and append.
    if (worker && (!worker.active || this.assignments.get(worker.workItemId)?.at(-1) !== worker)) return reject('E_TARGET_STALE', '分配在提交期间被替换')
    if (task) {
      const registered = await super.sendInput({ spaceId: SPACE_ID, taskId: task.id, text: r.payload.text,
        intent: r.mode === 'steer' ? 'steer' : 'follow_up', expectedTaskRevision: r.expected.taskRevision!, clientRequestId: r.clientRequestId })
      if (!registered.result.applied) return reject(registered.result.code ?? 'E_REGISTER', registered.result.message)
    }
    if (r.mode === 'steer' && work) {
      work.version++
      work.revisions.push({ version: work.version, summary: `模拟修订：${r.payload.text.trim()}` })
    }
    this.messages.push({ id: r.clientRequestId, text: r.payload.text.trim(), target: r.target, targetLabel: op.targetLabel, mode: r.mode, clientRequestId: r.clientRequestId })
    op.registration = 'registered_demo'
    op.result = { ok: true, code: 'DEMO_TARGET_REGISTERED', message: `模拟受理 · ${MODE_LABELS[r.mode]}；仅内存登记，未投递、未采用、未执行。` }
    this.changed(work?.taskId)
    return copy(op)
  }
  async submitTaskControl(request: { workId: string; kind: 'pause' | 'resume' | 'cancel'; expectedTaskRevision: number; clientRequestId: string }): Promise<TargetOperation> {
    const r = copy(request)
    const work = this.work(r.workId)
    const target: InputTarget = { kind: 'router', spaceId: SPACE_ID, threadId: `router-work-${work.id}`, taskId: work.taskId, workItemId: work.id }
    const op: TargetOperation = { target, targetLabel: `Task · ${work.title}`, clientRequestId: r.clientRequestId, mode: `${r.kind}_task`, expected: { taskRevision: r.expectedTaskRevision }, state: 'pending', simulated: true, result: { ok: false, code: 'E_REQUEST_ID_CONFLICT', message: '模拟拒绝：请求标识冲突' } }
    return this.once(r.clientRequestId, JSON.stringify(r), op, async () => {
      const legacy = await super.submitAction({ taskId: work.taskId, kind: r.kind, expectedTaskRevision: r.expectedTaskRevision })
      op.result = { ok: legacy.result.applied, code: legacy.result.code ?? 'DEMO_TASK_CONTROL', message: `${legacy.result.applied ? '模拟受理' : '模拟拒绝'} · ${r.kind === 'pause' ? '暂停 Task' : r.kind === 'cancel' ? '取消 Task' : '恢复 Task'}；${legacy.result.message} 未执行。` }
      if (legacy.result.applied) op.registration = 'registered_demo'
      return copy(op)
    })
  }
  async readConnections(spaceId: string) { if (spaceId !== SPACE_ID) throw new Error('E_SPACE_NOT_FOUND'); return connectionFixtures() }
  async requestDesignConsultation(decisionRef: string) { return consultationFixture(`consult-demo-${++this.consultationSequence}`, decisionRef) }
  async demoReplaceWorker(id: string) {
    const history = this.assignments.get(id)
    const old = history?.at(-1)
    if (!old || !history) throw new Error('E_ASSIGNMENT_NOT_FOUND')
    old.active = false
    history.push({ ...old, active: true, version: old.version + 1, assignmentRef: `asg-${id}-${old.version + 1}` })
    this.changed(old.taskId)
  }
  async demoAdvanceRun(id: string) { const w = this.work(id); w.runSequence++; this.changed(w.taskId) }
  async demoPublishOldCandidate(id: string) { const w = this.work(id); w.oldPublication = true; this.changed(w.taskId) }
}

export function messagesForTarget(messages: LabMessage[], target: InputTarget) { return messages.filter(m => draftKey(m.target) === draftKey(target)) }
