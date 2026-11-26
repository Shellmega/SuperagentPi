import {
  analyzeInput,
  digest,
  makeTitle,
  parseConstraints,
  parseInput,
  rulesFrom,
  selectFindings,
} from './engine'
import { createDeliverable } from './version'
import { ServiceClient, ServiceRequestError, normalizeServiceUrl } from './service/client'
import { ActClient, ActRequestError, type ActHealth } from './service/act'
import {
  ALGORITHM_ID,
  type ArchivePayload,
  type ArchiveReceipt,
  type GuidanceReceipt,
  type GuidanceRequest,
  type RecoveredArchive,
  type RunRequest,
  type ServiceRunView,
  type ServiceVersionPayload,
} from './service/protocol'
import type {
  ActDispatchFacts,
  ActOperationFacts,
  ActState,
  Analysis,
  AppliedConstraint,
  ArchiveState,
  ChatMessage,
  Counters,
  Deliverable,
  InputReceipt,
  ItemState,
  Question,
  RunKind,
  RunRecord,
  RunStatus,
  RunStepState,
  RunWork,
  SelectionRules,
  SelfCheck,
  SpaceState,
  StorageLike,
  SubmitInput,
  SubmitOutcome,
  TerminalIntent,
  WorkItem,
  WorkerResult,
} from './types'

/** Same key as v2 so old demo data is migrated in place, never cleared. */
export const STORE_KEY = 'superagentpi/superagent/v1'
export const SCHEMA_VERSION = 3
/** Runs created before R1 restart from step 1 instead of trusting a stale step index. */
const RUN_RUNTIME_VERSION = 2
const LOCK_NAME = 'superagentpi.store.v3'
const RAW_LOCK_KEY = 'superagentpi/store-lock/v1'

export const EXAMPLE_FEEDBACK = [
  '反馈：登录后点保存会白屏，每次都要重新打开。',
  '同步太慢，等了快两分钟还没好。',
  '希望账单里写清楚试用到期后会怎么扣费。',
].join('\n')

const COMMENT =
  '演示版只有本地规则引擎，没有接模型。讨论不会新建事项；要成果就把反馈原文贴进来，要改已有结果就直接说要改成什么样。'
const DEFAULT_GOAL = '把贴入的试用反馈整理成可执行的改进清单，问题、顺序和引用都能回查本次输入。'

let fallbackClock = 0
function defaultNow(): string {
  fallbackClock += 1
  return new Date(Date.now() + fallbackClock).toISOString()
}

/** Result of one archive attempt, for the UI and for tests. */
export interface ArchiveOutcome {
  ok: boolean
  phase: ArchiveState['phase'] | 'skipped'
  archivedVersion: number
  codeIssued: boolean
  message: string
}

/**
 * S4b: the browser proposes this code on the first archive write and keeps it in
 * local state until the worker confirms. Same shape the worker used to issue, so
 * an existing archive or old code keeps working.
 */
function newRecoveryCode(): string {
  const bytes = new Uint8Array(4)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  }
  return `S4A-${Array.from(bytes)
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`
}

function randomId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID().replaceAll('-', '').slice(0, 12)
  return Math.random().toString(36).slice(2, 12)
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export type LockFn = <T>(fn: () => Promise<T>) => Promise<T>

function localLock<T>(fn: () => Promise<T>): Promise<T> {
  const token = randomId()
  const deadline = Date.now() + 5000
  return (async () => {
    const storage = globalThis.localStorage
    if (!storage) return fn()
    for (;;) {
      const now = Date.now()
      let held: { token: string; until: number } | null = null
      try {
        held = JSON.parse(storage.getItem(RAW_LOCK_KEY) ?? 'null') as { token: string; until: number } | null
      } catch {
        held = null
      }
      if (!held || held.until < now) {
        storage.setItem(RAW_LOCK_KEY, JSON.stringify({ token, until: now + 3000 }))
        const check = JSON.parse(storage.getItem(RAW_LOCK_KEY) ?? 'null') as { token: string } | null
        if (check?.token === token) {
          try {
            return await fn()
          } finally {
            try {
              const current = JSON.parse(storage.getItem(RAW_LOCK_KEY) ?? 'null') as { token: string } | null
              if (current?.token === token) storage.removeItem(RAW_LOCK_KEY)
            } catch {
              /* ignore */
            }
          }
        }
      }
      if (Date.now() > deadline) return fn()
      await sleep(8 + Math.floor(Math.random() * 12))
    }
  })()
}

function defaultLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (locks?.request) return locks.request(LOCK_NAME, { mode: 'exclusive' }, fn) as Promise<T>
  return localLock(fn)
}

export function createSpace(at: string = defaultNow()): SpaceState {
  return {
    version: 3,
    revision: 0,
    seq: 1,
    createdAt: at,
    updatedAt: at,
    messages: [
      {
        id: 'm-welcome',
        role: 'agent',
        at,
        kind: 'text',
        text:
          '我是 SuperAgent。你直接把试用反馈贴进来，我会接下这活：切分反馈、归类打分、核对原文引用，然后把改进清单交在这里。发送后可以离开，回来接着看。过程中不需要你先建事项或选 Agent；想看细节时再打开看板、分工或某个 Worker。',
      },
    ],
    items: [],
    runs: [],
    requests: {},
    counters: { userMessages: 0, flowClicks: 0, workerOpens: 0 },
  }
}

export function memoryStorage(initial: Record<string, string> = {}): StorageLike {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  }
}

function migrateV2(raw: Record<string, unknown>, at: string): SpaceState {
  const itemList = Array.isArray(raw.items) ? (raw.items as Array<Record<string, unknown>>) : []
  const items: WorkItem[] = itemList.map((item) => {
    const versions = Array.isArray(item.versions) ? (item.versions as Deliverable[]) : []
    const state = item.state === 'delivered' || item.state === 'needs_input' ? (item.state as ItemState) : 'delivered'
    return {
      ...(item as unknown as WorkItem),
      state,
      versions,
      runIds: Array.isArray(item.runIds) ? (item.runIds as string[]) : [],
      workersSnapshot: (item.workersSnapshot as WorkerResult[] | undefined) ?? versions.at(-1)?.workers,
      legacy: true,
    }
  })
  const messages = Array.isArray(raw.messages) ? (raw.messages as ChatMessage[]) : []
  const counters = (raw.counters as Counters | undefined) ?? { userMessages: 0, flowClicks: 0, workerOpens: 0 }
  return {
    version: 3,
    revision: Number.isInteger(raw.revision) ? (raw.revision as number) : 0,
    seq: Number.isInteger(raw.seq) ? (raw.seq as number) : 1,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : at,
    updatedAt: at,
    messages: messages.map((message) => {
      if (message.role === 'agent' && message.kind === 'progress' && 'steps' in message) {
        const steps = (message.steps as unknown as Array<Record<string, unknown>>).map((step) => ({
          id: String(step.id ?? 'step'),
          label: String(step.label ?? ''),
          detail: String(step.detail ?? ''),
          status: 'done' as const,
        }))
        return { ...message, steps, status: 'delivered' as const }
      }
      return message
    }),
    items,
    runs: [],
    requests: {},
    counters,
    migratedFrom: 2,
  }
}

function decode(raw: string, at: string): SpaceState {
  const parsed = JSON.parse(raw) as Record<string, unknown>
  if (parsed.version === 2) return migrateV2(parsed, at)
  const bad = new Error('本地数据格式无法读取。可在「设置」里重置 SuperAgent 数据；旧看板数据不受影响。')
  if (!parsed || parsed.version !== 3) throw bad
  if (!Array.isArray(parsed.messages) || !Array.isArray(parsed.items) || !Array.isArray(parsed.runs)) throw bad
  if (!parsed.requests || typeof parsed.requests !== 'object') throw bad
  if (!parsed.counters || !Number.isInteger(parsed.revision) || !Number.isInteger(parsed.seq)) throw bad
  return parsed as unknown as SpaceState
}

/**
 * R1 snapshots must not trust a step index written by the S1 store: a terminal
 * decided by a step was only kept in memory. Restart old in-flight runs from step 1,
 * keeping item, runId and already delivered versions. Old request records are
 * upgraded so every acknowledged ID still binds to a run.
 */
function normalizeState(state: SpaceState, at: string): { state: SpaceState; changed: boolean } {
  let changed = false
  const restarted = new Set<string>()
  const staleGuidance = new Set<string>()
  const runs = state.runs.map((run) => {
    const terminal = run.status === 'delivered' || run.status === 'question' || run.status === 'failed'
    let next = run
    if (terminal && (run.guidance?.state === 'open' || run.guidance?.state === 'queued')) {
      staleGuidance.add(run.id)
      next = { ...run, guidance: undefined, guidanceRequestId: undefined }
      changed = true
    }
    if (next.runtimeVersion === RUN_RUNTIME_VERSION) return next
    changed = true
    if (next.status === 'queued' || next.status === 'running') {
      restarted.add(next.id)
      return {
        ...next,
        runtimeVersion: RUN_RUNTIME_VERSION,
        status: 'queued' as const,
        steps: next.steps.map((step) => ({ id: step.id, label: step.label, detail: '', status: 'pending' as const })),
        stepIndex: 0,
        work: undefined,
        pendingTerminal: undefined,
        owner: undefined,
        leaseUntil: 0,
        paused: false,
        pausedAt: undefined,
        resumedFrom: undefined,
        restartedFromLegacy: true,
      }
    }
    return { ...next, runtimeVersion: RUN_RUNTIME_VERSION }
  })
  const guidanceRun = new Map<string, RunRecord>()
  for (const run of runs) {
    if (run.guidanceMessageId) guidanceRun.set(run.guidanceMessageId, run)
  }
  const messages = state.messages.map((message) => {
    if (message.role === 'agent' && 'kind' in message && message.kind === 'text' && guidanceRun.has(message.id)) {
      const run = guidanceRun.get(message.id)!
      const text =
        run.guidanceReceipt && !run.guidanceReceipt.accepted
          ? `指导未采用（${run.guidanceReceipt.code ?? 'E_GUIDANCE'}）：${run.guidanceReceipt.message}`
          : staleGuidance.has(run.id)
            ? '本次运行已结束；这条指导没有被采用。'
            : run.guidance?.state === 'applied'
              ? guidanceReceiptText(run, run.terminal?.type === 'delivered' ? run.terminal.version : undefined)
              : null
      if (text && text !== message.text) {
        changed = true
        return { ...message, text }
      }
      return message
    }
    if (message.role !== 'agent' || message.kind !== 'progress' || !message.runId) return message
    if (!restarted.has(message.runId)) return message
    const run = runs.find((entry) => entry.id === message.runId)
    if (!run) return message
    return {
      ...message,
      steps: run.steps,
      status: 'queued' as const,
      note: '旧 S1 在途快照：保留运行与版本，从第 1 步重新执行',
      version: null,
    }
  })
  const items = state.items.map((item) => {
    const restartedItem = runs.some((run) => restarted.has(run.id) && run.itemId === item.id)
      ? { ...item, state: 'queued' as const, updatedAt: at }
      : item
    if (restartedItem.archive?.phase === 'pending') {
      // The page closed while the archive request was in flight: the worker may or
      // may not have written it, and this browser has no receipt either way.
      changed = true
      return {
        ...restartedItem,
        archive: {
          ...restartedItem.archive,
          phase: 'unknown' as const,
          failure: restartedItem.archive.failure ?? {
            code: 'E_ARCHIVE_INTERRUPTED',
            message: '上次保存时页面关闭了，本浏览器没有收到归档回执。',
            hint: '档案可能已写入，也可能没有。补存同一份内容不会新增版本，也不会换码。',
            at,
          },
        },
      }
    }
    if (!restartedItem.archive && restartedItem.recoveryCode && restartedItem.versions.length > 0) {
      // Snapshot from before S4b: a confirmed code exists, but which version the
      // worker last stored was never recorded locally. Re-saving resolves it.
      changed = true
      return { ...restartedItem, archive: { phase: 'unknown' as const, archivedVersion: 0, attempts: 0 } }
    }
    return restartedItem
  })
  const requests: SpaceState['requests'] = {}
  for (const [id, record] of Object.entries(state.requests ?? {})) {
    const raw = record as SpaceState['requests'][string] & { outcome?: string }
    if (raw.outcome !== 'run' && raw.outcome !== 'notice') changed = true
    requests[id] = {
      runId: raw.runId,
      messageId: raw.messageId,
      payloadHash: raw.payloadHash,
      at: raw.at,
      outcome: raw.outcome === 'notice' ? 'notice' : 'run',
    }
  }
  return { state: { ...state, runs, messages, items, requests }, changed }
}

function replaceItem(items: WorkItem[], next: WorkItem): WorkItem[] {
  return items.map((item) => (item.id === next.id ? next : item))
}

function mergeById<T>(current: T[], incoming: T[], key: (entry: T) => unknown): T[] {
  const merged = [...current]
  for (const entry of incoming) {
    const id = key(entry)
    const index = merged.findIndex((existing) => key(existing) === id)
    if (index >= 0) merged[index] = entry
    else merged.push(entry)
  }
  return merged
}

function itemFor(state: SpaceState, itemId: string): WorkItem | undefined {
  return state.items.find((item) => item.id === itemId)
}

function pendingItem(items: WorkItem[]): WorkItem | undefined {
  return [...items].filter((item) => item.question).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

function activeItem(state: SpaceState): WorkItem | undefined {
  const latestRun = [...state.runs].sort((a, b) => b.order - a.order)[0]
  if (latestRun) {
    const item = itemFor(state, latestRun.itemId)
    if (item) return item
  }
  return [...state.items]
    .filter((item) => item.state !== 'needs_input' && item.versions.length)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

export function itemAudit(state: SpaceState, itemId: string): Counters {
  const item = itemFor(state, itemId)
  return {
    userMessages: state.messages.filter((message) => message.role === 'user' && message.itemId === itemId).length,
    flowClicks: item ? item.audit.filter((event) => event.kind === 'flow-click').length : 0,
    workerOpens: item ? item.audit.filter((event) => event.kind === 'worker-open').length : 0,
  }
}

function workerSnapshot(item: WorkItem): WorkerResult[] {
  return item.workersSnapshot ?? item.versions.at(-1)?.workers ?? []
}

function itemStateFor(item: WorkItem, active: boolean, failed: boolean): ItemState {
  if (failed) return item.versions.length ? 'delivered' : 'failed'
  if (item.question) return 'needs_input'
  if (active) return 'running'
  return item.versions.length ? 'delivered' : 'queued'
}

function wantsList(text: string): boolean {
  return /(整理|汇总|归类|归纳|清单|改进|报告|列出|排序|提炼|分析|汇总成)/.test(text)
}

function looksLikeFeedback(text: string): boolean {
  return /(反馈|试用|用户|客户|访谈|意见|吐槽|抱怨|问题|痛点)/.test(text)
}

function isSuggestion(text: string): boolean {
  return /(缩|精简|压缩|删|去掉|排除|加|补|按|先写|优先|只保留|只看|最多|不超过|以内|排序|调整|改成|换成|合并|拆|重排|再来|修订|表格|短一点|长一点|提炼|[一二两三四五六七八九十\d]\s*条)/.test(text)
}

function nextItemId(items: WorkItem[], at: string): string {
  const day = at.slice(0, 10).replace(/-/g, '')
  const used = items.filter((item) => item.id.includes(day)).length
  return `W-${day}-${String(used + 1).padStart(2, '0')}`
}

function questionFor(
  id: string,
  reason: Question['reason'],
  options: { chars?: number; workerId?: string } = {},
): Question {
  if (reason === 'material_missing') {
    return {
      id,
      reason,
      text: '我还没看到要整理的反馈正文。请把试用反馈原文直接贴在这条对话里，我收到就接着做。',
      why: '没有正文，问题和原文引用都无处可查；这时候生成清单只能是编的。',
      answerHint: '每条反馈一行，或用 1. 2. 3. 编号；至少两条，最好带上出现频率和影响范围。',
      example: EXAMPLE_FEEDBACK,
    }
  }
  if (reason === 'unparsable') {
    return {
      id,
      reason,
      text: `我只读到 ${options.chars ?? 0} 字，没形成能判断的问题。这条我先不生成清单。`,
      why: '本地规则需要「现象 + 影响」的句子才能归类打分，比如「登录后点保存白屏，每次都要重开」。',
      answerHint: '把反馈原文或更具体的那几条再贴一次；也可以直接补一句具体现象和影响。',
      example: EXAMPLE_FEEDBACK,
    }
  }
  return {
    id,
    reason: 'ambiguous_constraint',
    text: '我没能把这条建议转成可执行的修改。你想改数量、排序、范围，还是呈现方式？',
    why: '本地规则只认识：条目上限、排序方式、影响分门槛、按类别过滤或拆分、引用长度、表格。',
    answerHint: '例如：三条以内，按影响排序；或：只保留影响 4 分以上的问题。',
    example: '三条以内，按影响排序',
    ...(options.workerId ? { workerId: options.workerId } : {}),
  }
}

const RUN_STEP_DEFS: Record<RunKind, Array<{ id: string; label: string }>> = {
  start: [
    { id: 'read', label: '读取材料' },
    { id: 'split', label: '切分反馈条目' },
    { id: 'analyze', label: '归类评分与合并' },
    { id: 'select', label: '应用要求并筛选' },
    { id: 'render', label: '生成清单与差异' },
    { id: 'verify', label: '引用与状态校验' },
  ],
  answer: [
    { id: 'read', label: '读取补充材料' },
    { id: 'split', label: '切分反馈条目' },
    { id: 'analyze', label: '归类评分与合并' },
    { id: 'select', label: '应用要求并筛选' },
    { id: 'render', label: '生成清单与差异' },
    { id: 'verify', label: '引用与状态校验' },
  ],
  suggestion: [
    { id: 'apply', label: '解析并应用要求' },
    { id: 'select', label: '筛选条目' },
    { id: 'render', label: '生成清单与差异' },
    { id: 'verify', label: '引用与状态校验' },
  ],
  worker_constraint: [
    { id: 'apply', label: '解析并应用要求' },
    { id: 'select', label: '筛选条目' },
    { id: 'render', label: '生成清单与差异' },
    { id: 'verify', label: '引用与状态校验' },
  ],
}

function newSteps(kind: RunKind, withGuide = false): RunStepState[] {
  const steps: RunStepState[] = []
  for (const step of RUN_STEP_DEFS[kind]) {
    steps.push({ ...step, detail: '', status: 'pending' })
    if (withGuide && (step.id === 'analyze' || step.id === 'apply')) {
      steps.push({ id: 'guide', label: '接收运行中指导', detail: '', status: 'pending' })
    }
  }
  return steps
}

function mergeConstraints(current: AppliedConstraint[], incoming: AppliedConstraint[]): AppliedConstraint[] {
  const merged = [...current]
  for (const constraint of incoming) {
    if (constraint.kind === 'note') continue
    const duplicate = merged.some(
      (existing) =>
        existing.kind === constraint.kind &&
        existing.effect === constraint.effect &&
        existing.text === constraint.text,
    )
    if (!duplicate) merged.push(constraint)
  }
  return merged
}

const sameRules = (a: SelectionRules, b: SelectionRules) => JSON.stringify(a) === JSON.stringify(b)

function analysisFromWork(work: RunWork, receipt: InputReceipt): Analysis {
  return {
    receipt,
    entries: work.entries ?? [],
    ignored: work.ignored ?? [],
    findings: work.findings ?? [],
    rawFindings: work.rawFindings ?? work.findings ?? [],
    mergedCount: work.mergedCount ?? 0,
    steps: work.pipelineSteps ?? [],
    workers: work.workers ?? [],
    selfCheck: work.selfCheck ?? emptySelfCheck(),
    missing: Boolean(work.missing),
    issues: work.issues ?? [],
  }
}

function emptySelfCheck(): SelfCheck {
  return { quotesChecked: 0, quotesOk: 0, ordered: false, coveredLines: 0, totalEntries: 0, notes: [] }
}

function fillStep(steps: RunStepState[], index: number, detail: string, at: string): RunStepState[] {
  return steps.map((step, i) => (i === index ? { ...step, detail, status: 'done', at } : step))
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

interface RunContext {
  run: RunRecord
  item: WorkItem
  counters: Counters
  previous: Deliverable | null
}

type TerminalPlan =
  | { type: 'question'; reason: Question['reason']; workerId?: string }
  | { type: 'failed'; code: string; message: string; hint: string }
  | { type: 'notice'; message: string }
  | { type: 'delivered' }

function intentFromPlan(plan: TerminalPlan): TerminalIntent {
  if (plan.type === 'question') {
    return { type: 'question', reason: plan.reason, ...(plan.workerId ? { workerId: plan.workerId } : {}) }
  }
  if (plan.type === 'failed') return { type: 'failed', code: plan.code, message: plan.message, hint: plan.hint }
  if (plan.type === 'notice') return { type: 'notice', message: plan.message }
  return { type: 'delivered' }
}

function planFromIntent(intent: TerminalIntent): TerminalPlan {
  if (intent.type === 'question') {
    return { type: 'question', reason: intent.reason ?? 'unparsable', ...(intent.workerId ? { workerId: intent.workerId } : {}) }
  }
  if (intent.type === 'failed') {
    return {
      type: 'failed',
      code: intent.code ?? 'E_EXEC_FAILED',
      message: intent.message ?? '执行失败。',
      hint: intent.hint ?? '原始材料仍在事项里，可重试。',
    }
  }
  if (intent.type === 'notice') return { type: 'notice', message: intent.message ?? '' }
  return { type: 'delivered' }
}

interface StepOutcome {
  work: RunWork
  detail: string
  terminal?: TerminalPlan
}

export interface RuntimeOptions {
  tabId?: string
  lock?: LockFn
  now?: () => string
  leaseMs?: number
  /** S2: default service URL; null keeps the offline executor. */
  serviceUrl?: string | null
  /** S5: Act adapter URL; null keeps the local/service executors. */
  actUrl?: string | null
  /** Test-only: wait for releaseGate() after every committed step. */
  manualGate?: boolean
  /** Test-only: throw once at the given step id. */
  faultStep?: string
  /** Test-only: pause between steps for readable progress. */
  paceMs?: number
}

export interface RunProgress {
  runId: string
  stepIndex: number
  step: RunStepState
  kind: RunKind
}

const ACT_STEPS: RunStepState[] = [
  { id: 'act-submit', label: '提交给 Act', detail: 'POST /v1/inputs', status: 'pending' },
  { id: 'act-read', label: '查回处理状态', detail: 'GET /v1/operations/:id', status: 'pending' },
]

/** Map Act's own facts onto the existing run status vocabulary; no local guess about the result. */
function actStatus(act: ActState | undefined): RunStatus {
  if (!act?.operationId) return 'queued'
  const receipt = act.receipt?.state
  if (receipt === 'rejected' || receipt === 'blocked') return 'failed'
  if (act.effect === 'settled') return 'delivered'
  if (act.effect === 'failed') return 'failed'
  if (act.effect === 'running' || act.effect === 'queued' || act.effect === 'unknown') return 'running'
  if (receipt === 'applied') return 'running'
  return 'queued'
}

function actNote(act: ActState | undefined): string {
  if (!act) return 'Act 状态缺失'
  if (act.lastError) {
    return act.lastError.transport
      ? 'Act 回执中断：输入已保留；重试会复用同一 requestId'
      : `Act 查询/受理失败：${act.lastError.code}`
  }
  if (!act.operationId) return '已接单，提交给 Act 本机 API'
  const receipt = act.receipt?.state
  if (receipt === 'rejected') return `Act 拒绝受理${act.receipt?.code ? `（${act.receipt.code}）` : ''}`
  if (receipt === 'blocked') return `Act 需要补充或暂时不能继续${act.receipt?.code ? `（${act.receipt.code}）` : ''}`
  if (receipt === 'pending') return 'Act 已收到，等待受理'
  if (act.effect === 'not_started') return 'Act 已受理，等待执行'
  if (act.effect === 'queued') return 'Act 已排队'
  if (act.effect === 'running') return 'Act 执行中'
  if (act.effect === 'unknown') return 'Act 已受理；执行结果尚未确认'
  if (act.effect === 'settled') {
    if (act.result?.state === 'ready') return 'Act 已出结果，可在事项阅读和下载'
    if (act.result?.state === 'pending') return 'Act 已交付，正在读取结果正文'
    if (act.result?.state === 'missing') return 'Act 已交付，但这个 operation 没有保存正文'
    if (act.result?.state === 'unavailable') return 'Act 已结束，但没有可读取的结果正文'
    return 'Act 已交付，正在读取结果'
  }
  if (act.effect === 'failed') return 'Act 执行失败'
  return 'Act 已受理'
}

function actFailure(act: ActState | undefined, at: string) {
  if (!act) return undefined
  if (act.lastError) {
    return {
      code: act.lastError.code,
      message: act.lastError.message,
      hint: act.lastError.transport ? '输入和 requestId 已保留；点重试会用同一身份重新提交或查询。' : '可点重试重新查询 Act。',
      at,
    }
  }
  if (act.receipt?.state === 'rejected' || act.receipt?.state === 'blocked') {
    return {
      code: act.receipt.code ?? 'E_ACT_REJECTED',
      message: `Act ${act.receipt.state === 'rejected' ? '拒绝受理' : '要求补充'}。`,
      hint: '输入与 requestId 已保留；可按 Act 返回的代码处理后再重试。',
      at,
    }
  }
  if (act.effect === 'failed') {
    return { code: 'E_ACT_FAILED', message: 'Act 执行失败。', hint: '输入与 requestId 已保留；可重试查询。', at }
  }
  return undefined
}

/** The one shape both the item and its run keep for the same submission. */
function actStateOf(previous: ActState, operation: ActOperationFacts, dispatch: ActDispatchFacts | undefined, at: string): ActState {
  return {
    ...previous,
    operationId: operation.operationId,
    spaceId: operation.spaceId,
    receipt: operation.receipt,
    effect: operation.effect,
    effects: operation.effects,
    ...(dispatch === undefined ? {} : { dispatch }),
    ...(operation.question === undefined ? {} : { question: operation.question }),
    lastReadAt: at,
    lastError: undefined,
  }
}

export class Runtime {
  private storage: StorageLike
  private tabId: string
  private lock: LockFn
  private now: () => string
  private leaseMs: number
  private manualGate: boolean
  private faultStep?: string
  private paceMs: number
  private faultRemaining = 1
  private cache: SpaceState | null = null
  private listeners = new Set<(state: SpaceState) => void>()
  private pumping = false
  private halted = false
  private disposed = false
  private gateWaiter: (() => void) | null = null
  private gateInfo: RunProgress | null = null
  private attached = false
  private wakeTimer: ReturnType<typeof setTimeout> | undefined
  private serviceUrl: string | null
  private serviceClient: ServiceClient | null = null
  private actUrl: string | null
  private actClient: ActClient | null = null
  private actPollers = new Map<string, boolean>()
  private actResultPollers = new Map<string, boolean>()
  private remotePollers = new Map<string, boolean>()
  private archiveInFlight = new Map<string, Promise<ArchiveOutcome>>()

  constructor(storage: StorageLike, options: RuntimeOptions = {}) {
    this.storage = storage
    this.tabId = options.tabId ?? `tab-${randomId()}`
    this.lock = options.lock ?? defaultLock
    this.now = options.now ?? defaultNow
    this.leaseMs = options.leaseMs ?? 6000
    this.manualGate = options.manualGate ?? false
    this.faultStep = options.faultStep
    this.paceMs = options.paceMs ?? 0
    this.serviceUrl = normalizeServiceUrl(options.serviceUrl ?? null)
    this.serviceClient = this.serviceUrl ? new ServiceClient(this.serviceUrl) : null
    this.actUrl = normalizeServiceUrl(options.actUrl ?? null)
    this.actClient = this.actUrl ? new ActClient(this.actUrl) : null
  }

  setActUrl(url: string | null): void {
    this.actUrl = normalizeServiceUrl(url)
    this.actClient = this.actUrl ? new ActClient(this.actUrl) : null
  }

  getActUrl(): string | null {
    return this.actUrl
  }

  async checkAct(): Promise<ActHealth> {
    if (!this.actClient) return { ok: false, detail: '未启用 Act 执行', stage: 'off', stageReason: '' }
    return this.actClient.health()
  }

  setServiceUrl(url: string | null): void {
    this.serviceUrl = normalizeServiceUrl(url)
    this.serviceClient = this.serviceUrl ? new ServiceClient(this.serviceUrl) : null
  }

  getServiceUrl(): string | null {
    return this.serviceUrl
  }

  async checkService(): Promise<{ ok: boolean; detail: string }> {
    if (!this.serviceClient) return { ok: false, detail: '未启用服务执行' }
    try {
      const health = await this.serviceClient.health()
      return {
        ok: true,
        detail: `${health.serviceId} ${health.version} · ${health.algorithm} · ${health.runs} runs`,
      }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  getTabId(): string {
    return this.tabId
  }

  snapshot(): SpaceState {
    return this.cache ?? createSpace(this.now())
  }

  subscribe(listener: (state: SpaceState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async init(): Promise<SpaceState> {
    await this.lock(async () => {
      const raw = this.storage.getItem(STORE_KEY)
      if (raw === null) {
        this.cache = createSpace(this.now())
        this.write(this.cache)
        return this.cache
      }
      const decoded = decode(raw, this.now())
      const normalized = normalizeState(decoded, this.now())
      const state = normalized.state
      if (state.migratedFrom === 2 || normalized.changed) {
        const next = { ...state, revision: state.revision + 1, updatedAt: this.now() }
        this.cache = next
        this.write(next)
        return next
      }
      this.cache = state
      return state
    })
    this.attach()
    this.emit()
    this.reconnectServiceRuns()
    this.resumeAct()
    void this.pump()
    return this.cache ?? createSpace(this.now())
  }

  dispose(): void {
    this.disposed = true
    this.remotePollers.clear()
    this.actPollers.clear()
    this.actResultPollers.clear()
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    this.detach()
  }

  /** Called when the page becomes visible again after a bfcache restore. */
  resume(): void {
    if (this.disposed) return
    this.halted = false
    void this.pump()
  }

  /** Best-effort synchronous pause on pagehide; leases cover hard closes. */
  pauseForUnload(): void {
    this.halted = true
    if (this.disposed) return
    try {
      const raw = this.storage.getItem(STORE_KEY)
      if (!raw) return
      const state = decode(raw, this.now())
      const paused = state.runs.filter((run) => run.status === 'running' && run.owner === this.tabId)
      if (!paused.length) return
      const pausedById = new Map(paused.map((run) => [run.id, run.stepIndex]))
      const runs = state.runs.map((run) =>
        pausedById.has(run.id)
          ? { ...run, paused: true, owner: undefined, leaseUntil: 0, pausedAt: this.now() }
          : run,
      )
      const messages = state.messages.map((message) => {
        if (message.role !== 'agent' || message.kind !== 'progress' || !message.runId) return message
        const stepIndex = pausedById.get(message.runId)
        if (stepIndex === undefined) return message
        return { ...message, note: `已暂停在第 ${stepIndex} 步，重新打开后从这里继续` }
      })
      const next = { ...state, runs, messages, revision: state.revision + 1, updatedAt: this.now() }
      this.write(next)
    } catch {
      /* a hard close is covered by the lease expiry */
    }
  }

  async reload(): Promise<void> {
    try {
      const raw = this.storage.getItem(STORE_KEY)
      if (!raw) return
      this.cache = decode(raw, this.now())
      this.emit()
      void this.pump()
    } catch {
      /* keep the last readable snapshot */
    }
  }

  async reset(): Promise<SpaceState> {
    this.halted = false
    this.remotePollers.clear()
    const state = createSpace(this.now())
    await this.lock(async () => {
      this.write(state)
    })
    this.emit()
    return state
  }

  async submit(input: SubmitInput): Promise<SubmitOutcome> {
    return this.submitInternal(input)
  }

  async retry(runId: string): Promise<SubmitOutcome> {
    const run = this.snapshot().runs.find((entry) => entry.id === runId)
    if (!run || run.status !== 'failed') {
      return { ok: false, code: 'E_NOT_RETRYABLE', error: '这条运行不在可重试的失败状态。' }
    }
    return this.submitInternal({
      text: run.text,
      kind: run.kind,
      itemId: run.itemId,
      workerId: run.workerId,
      questionId: run.questionId,
      retryOf: run.id,
    })
  }

  async openWorker(itemId: string, workerId: string): Promise<void> {
    await this.transact((state) => {
      const item = itemFor(state, itemId)
      if (!item) return null
      const worker = workerSnapshot(item).find((entry) => entry.id === workerId)
      const nextItem: WorkItem = {
        ...item,
        audit: [...item.audit, { at: this.now(), kind: 'worker-open', detail: worker?.name ?? workerId }],
      }
      return {
        next: {
          ...state,
          items: replaceItem(state.items, nextItem),
          counters: { ...state.counters, workerOpens: state.counters.workerOpens + 1 },
        },
        result: null,
      }
    })
  }

  async openItem(itemId: string): Promise<void> {
    await this.transact((state) => {
      const item = itemFor(state, itemId)
      if (!item) return null
      return {
        next: {
          ...state,
          items: replaceItem(state.items, {
            ...item,
            audit: [...item.audit, { at: this.now(), kind: 'flow-click', detail: 'open-item' }],
          }),
        },
        result: null,
      }
    })
  }

  releaseGate(): void {
    const waiter = this.gateWaiter
    this.gateWaiter = null
    this.gateInfo = null
    waiter?.()
  }

  gateState(): RunProgress | null {
    return this.gateInfo
  }

  async pump(): Promise<void> {
    if (this.pumping || this.disposed || this.halted) return
    this.pumping = true
    try {
      for (;;) {
        if (this.disposed || this.halted) break
        const context = await this.claim()
        if (!context) break
        await this.execute(context)
      }
    } finally {
      this.pumping = false
      this.scheduleWake()
    }
  }

  /** If another tab owns a live lease, wake up when it could expire. */
  private scheduleWake(): void {
    if (this.disposed || this.halted || this.wakeTimer) return
    const now = Date.now()
    const nextLease = (this.cache?.runs ?? [])
      .filter((run) => run.status === 'running' && run.owner !== this.tabId && (run.leaseUntil ?? 0) > now)
      .map((run) => run.leaseUntil as number)
      .sort((a, b) => a - b)[0]
    if (!nextLease) return
    const delay = Math.max(250, Math.min(2000, nextLease - now + 50))
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined
      void this.pump()
    }, delay)
  }

  // ---------- S2 service executor ----------

  async guideWorker(
    itemId: string,
    workerId: string,
    text: string,
    options: { runId?: string; requestId?: string } = {},
  ): Promise<{ ok: boolean; code?: string; message: string; receipt?: GuidanceReceipt }> {
    const state = this.snapshot()
    const run = options.runId
      ? state.runs.find((entry) => entry.id === options.runId)
      : [...state.runs]
          .reverse()
          .find(
            (entry) =>
              entry.itemId === itemId &&
              entry.executor === 'service' &&
              entry.status === 'running' &&
              Boolean(entry.serviceRunId),
          )
    if (!run || !run.serviceRunId) {
      return {
        ok: false,
        code: 'E_NO_ACTIVE_RUN',
        message: '这次运行已经结束，不能再指导本次筛选；可以在主对话发一条建议，得到下一版。',
      }
    }
    if (!options.requestId && (run.guidance?.state === 'queued' || run.guidance?.state === 'applied')) {
      return {
        ok: false,
        code: 'E_GUIDANCE_ALREADY_RECEIVED',
        message: '这次运行已经接收了一条指导，等它采用后再看结果。',
        receipt: undefined,
      }
    }
    const request: GuidanceRequest = {
      protocol: 'sap-run/1',
      requestId: options.requestId ?? `guide-${randomId()}`,
      itemId,
      workerId,
      text,
      expectedVersion: run.baseVersion,
      at: this.at(),
    }
    const client = new ServiceClient(run.serviceUrl ?? this.serviceUrl ?? '')
    let receipt: GuidanceReceipt
    try {
      receipt = await client.guide(run.serviceRunId, request)
    } catch (error) {
      return {
        ok: false,
        code: error instanceof ServiceRequestError ? error.code : 'E_SERVICE_UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error),
      }
    }
    await this.transact((current) => {
      const target = current.runs.find((entry) => entry.id === run.id)
      if (!target) return null
      if (target.guidanceRequestId === request.requestId) return null
      const at = receipt.receivedAt || this.at()
      const messageId = `m-${(current.seq + 2).toString(36)}`
      const nextRun: RunRecord = {
        ...target,
        guidance: receipt.guidance
          ? {
              state: receipt.guidance.state,
              workerId: receipt.guidance.workerId,
              workerName: receipt.guidance.workerName,
              openedAt: receipt.guidance.openedAt,
              deadline: receipt.guidance.deadline,
              receivedAt: receipt.guidance.receivedAt ?? at,
              appliedAt: receipt.guidance.appliedAt,
              requestId: receipt.guidance.requestId,
              text: receipt.guidance.text,
              effect: receipt.guidance.effect,
            }
          : target.guidance,
        guidanceRequestId: request.requestId,
        guidanceMessageId: messageId,
        guidanceReceipt: {
          accepted: receipt.accepted,
          code: receipt.code,
          message: receipt.message,
          receivedAt: receipt.receivedAt,
          requestId: request.requestId,
          text,
        },
      }
      const messages = current.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === target.id
          ? {
              ...message,
              note: receipt.accepted
                ? '已收到运行中指导，等待筛选前采用'
                : receipt.code === 'E_GUIDANCE_MISSED'
                  ? '指导迟到：本次筛选已开始，未采用'
                  : `指导未采用：${receipt.code ?? 'E_GUIDANCE'}`,
            }
          : message,
      )
      messages.push({
        id: messageId,
        role: 'agent',
        at,
        kind: 'text',
        itemId,
        text: receipt.accepted
          ? `已收到给影响排序 Worker 的指导：「${text}」。收到时间 ${at.slice(11, 19)}，将在本次筛选前采用。`
          : `指导未采用（${receipt.code ?? 'E_GUIDANCE'}）：${receipt.message}`,
      })
      return { next: { ...current, seq: current.seq + 2, runs: current.runs.map((entry) => (entry.id === run.id ? nextRun : entry)), messages }, result: null }
    })
    return { ok: receipt.accepted, code: receipt.code, message: receipt.message, receipt }
  }

  // ---------- S4a/S4b local recovery archive ----------

  /**
   * S4b: write this browser's history to the local worker archive and remember what
   * the worker confirmed. Repeating it is safe: the payload is the same delivered
   * content, the worker merges by version/run/message id, and this browser reuses
   * its own recovery code instead of asking for a second archive.
   */
  async archiveItem(itemId: string): Promise<ArchiveOutcome> {
    const inFlight = this.archiveInFlight.get(itemId)
    if (inFlight) return inFlight
    const attempt = this.runArchive(itemId).finally(() => this.archiveInFlight.delete(itemId))
    this.archiveInFlight.set(itemId, attempt)
    return attempt
  }

  private async runArchive(itemId: string): Promise<ArchiveOutcome> {
    const state = this.snapshot()
    const item = state.items.find((entry) => entry.id === itemId)
    if (!item || item.versions.length === 0) {
      return { ok: false, phase: 'skipped', archivedVersion: 0, codeIssued: false, message: '还没有可归档的交付版本。' }
    }
    if (!this.serviceUrl) {
      return {
        ok: false,
        phase: 'skipped',
        archivedVersion: item.archive?.archivedVersion ?? 0,
        codeIssued: Boolean(item.recoveryCode),
        message: '当前是离线模式，没有本机 Worker 档案。切到「服务 · 本机 Worker」后再补存。',
      }
    }
    const versionMax = item.versions.reduce((max, version) => Math.max(max, version.version), 0)
    // A code proposed before the request leaves the browser: if the receipt is lost
    // the retry reuses it, so the worker updates that same archive instead of
    // creating a second one we could never recover.
    const proposed = item.recoveryCode ?? item.archive?.pendingCode ?? newRecoveryCode()
    const runIds = new Set(item.runIds)
    const safeItem = { ...item }
    delete safeItem.recoveryCode
    delete safeItem.archive
    const payload: ArchivePayload = {
      item: safeItem,
      versions: item.versions,
      runs: state.runs.filter((run) => run.itemId === itemId && runIds.has(run.id)),
      messages: state.messages.filter((message) => message.itemId === itemId),
      requests: Object.fromEntries(
        Object.entries(state.requests).filter(([, record]) => record.runId && runIds.has(record.runId)),
      ),
      seq: state.seq,
      revision: state.revision,
      counters: state.counters,
    }
    const attemptAt = this.at()
    await this.noteArchive(itemId, (previous) => ({
      phase: 'pending',
      archivedVersion: previous?.archivedVersion ?? 0,
      archivedAt: previous?.archivedAt,
      attemptAt,
      attempts: (previous?.attempts ?? 0) + 1,
      pendingCode: proposed,
      failure: undefined,
    }))
    let receipt: ArchiveReceipt | null = null
    let failure: ArchiveState['failure']
    let phase: ArchiveState['phase'] = 'unknown'
    try {
      receipt = await new ServiceClient(this.serviceUrl).archive(itemId, payload, proposed)
    } catch (error) {
      const serviceError = error instanceof ServiceRequestError ? error : null
      const status = serviceError?.status ?? 0
      const refused = status >= 400 && status < 500
      phase = refused ? 'failed' : 'unknown'
      failure = {
        code: serviceError?.code ?? 'E_ARCHIVE',
        message: refused
          ? `本机 Worker 拒绝了这次归档：${serviceError?.message ?? ''}`
          : `没有收到本机 Worker 的归档回执：${error instanceof Error ? error.message : String(error)}`,
        hint: refused
          ? '档案没有写入。检查服务地址后重试；本浏览器里的交付与下载不受影响。'
          : '档案可能已经写入，也可能没有。补存同一份内容不会新增版本，也不会换码。',
        at: this.at(),
      }
    }
    if (!failure && receipt) {
      const confirmed = receipt.recoveryCode ?? proposed
      await this.noteArchive(itemId, (previous) => ({
        phase: 'archived',
        archivedVersion: Math.max(previous?.archivedVersion ?? 0, versionMax),
        archivedAt: receipt!.archivedAt,
        attemptAt,
        attempts: previous?.attempts ?? 1,
        pendingCode: undefined,
        failure: undefined,
      }))
      await this.transact((current) => {
        const target = current.items.find((entry) => entry.id === itemId)
        if (!target || target.recoveryCode === confirmed) return null
        return {
          next: {
            ...current,
            revision: current.revision + 1,
            items: replaceItem(current.items, { ...target, recoveryCode: confirmed }),
          },
          result: null,
        }
      })
      const after = this.snapshot().items.find((entry) => entry.id === itemId)
      const archivedVersion = after?.archive?.archivedVersion ?? versionMax
      return {
        ok: true,
        phase: 'archived',
        archivedVersion,
        codeIssued: Boolean(after?.recoveryCode),
        message: `已保存到本机 Worker 档案：v${archivedVersion}（档案共 ${receipt.versionCount} 个版本）。`,
      }
    }
    await this.noteArchive(itemId, (previous) => ({
      phase,
      archivedVersion: previous?.archivedVersion ?? 0,
      archivedAt: previous?.archivedAt,
      attemptAt,
      attempts: previous?.attempts ?? 1,
      pendingCode: proposed,
      failure,
    }))
    return {
      ok: false,
      phase,
      archivedVersion: item.archive?.archivedVersion ?? 0,
      codeIssued: Boolean(item.recoveryCode),
      message: failure?.message ?? '归档没有完成。',
    }
  }

  /** Update only the archive sub-state of one item, keeping everything else untouched. */
  private async noteArchive(
    itemId: string,
    next: (previous: ArchiveState | undefined) => ArchiveState,
  ): Promise<void> {
    await this.transact((current) => {
      const target = current.items.find((entry) => entry.id === itemId)
      if (!target) return null
      const archive = next(target.archive)
      const same =
        target.archive &&
        target.archive.phase === archive.phase &&
        target.archive.archivedVersion === archive.archivedVersion &&
        target.archive.archivedAt === archive.archivedAt &&
        target.archive.attempts === archive.attempts &&
        target.archive.pendingCode === archive.pendingCode &&
        target.archive.failure?.code === archive.failure?.code
      if (same) return null
      return {
        next: {
          ...current,
          revision: current.revision + 1,
          items: replaceItem(current.items, { ...target, archive }),
        },
        result: null,
      }
    })
  }

  async recoverItem(code: string): Promise<{ ok: boolean; itemId?: string; versions?: number; error?: string }> {
    const baseUrl = this.serviceUrl
    if (!baseUrl) {
      return { ok: false, error: '先在设置里连接本机 Worker，再输入它签发的恢复码。' }
    }
    const trimmed = code.trim()
    if (!trimmed) return { ok: false, error: '请输入本机 Worker 的恢复码。' }
    let recovered: RecoveredArchive
    try {
      recovered = await new ServiceClient(baseUrl).recover(trimmed)
    } catch (error) {
      return {
        ok: false,
        error: error instanceof ServiceRequestError ? `恢复失败：${error.message}` : '恢复失败：本机 Worker 不可用。',
      }
    }
    const archivedItem = recovered.item as WorkItem
    if (!archivedItem || typeof archivedItem.id !== 'string' || !Array.isArray(recovered.versions)) {
      return { ok: false, error: '恢复数据不完整。' }
    }
    const item: WorkItem = {
      ...archivedItem,
      versions: recovered.versions as Deliverable[],
      recoveryCode: trimmed,
      archive: {
        phase: 'archived',
        archivedVersion: (recovered.versions as Deliverable[]).reduce((max, version) => Math.max(max, version.version), 0),
        archivedAt: recovered.archivedAt,
        attempts: 0,
      },
    }
    let conflict: string | null = null
    const applied = await this.transact((current) => {
      const existing = current.items.find((entry) => entry.id === item.id)
      const signature = (versions: Deliverable[]) =>
        versions.map((version) => `${version.version}:${version.markdown}`).sort().join('\n')
      const localMessages = current.messages.filter((message) => message.itemId === item.id)
      if (existing) {
        const sameArchive = existing.recoveryCode === trimmed
        const hasLocalHistory =
          existing.versions.length > 0 ||
          existing.runIds.length > 0 ||
          Boolean(existing.question) ||
          Boolean(existing.input) ||
          localMessages.length > 0
        if (!sameArchive && hasLocalHistory) {
          conflict = `本机已有同号事项 ${item.id} 的未完成对话/运行，未覆盖。可另开空浏览器配置，输入同一恢复码找回档案；两边的历史都会保留。`
          return null
        }
        if (sameArchive && existing.versions.length > 0 && signature(existing.versions) !== signature(item.versions)) {
          conflict = `本机事项 ${item.id} 已改过，和这份档案不一致；没有覆盖本地或档案。可先导出/清理本地事项，或用空浏览器配置找回。`
          return null
        }
      }
      const items = existing
        ? replaceItem(current.items, {
            ...existing,
            ...item,
            versions: mergeById(existing.versions, item.versions, (version) => version.version),
            archive: {
              phase: 'archived',
              archivedVersion: Math.max(
                existing.archive?.archivedVersion ?? 0,
                item.archive?.archivedVersion ?? 0,
              ),
              archivedAt: item.archive?.archivedAt,
              attempts: existing.archive?.attempts ?? 0,
            },
            updatedAt: existing.updatedAt,
          })
        : [...current.items, item]
      const runs = [...current.runs]
      for (const run of recovered.runs as RunRecord[]) {
        if (!runs.some((entry) => entry.id === run.id)) runs.push(run)
      }
      const messages = [...current.messages]
      for (const message of recovered.messages as ChatMessage[]) {
        if (!messages.some((entry) => entry.id === message.id)) messages.push(message)
      }
      const requests = { ...current.requests, ...(recovered.requests as SpaceState['requests']) }
      const maxId = (ids: string[]) =>
        ids.reduce((max, id) => {
          const match = /(?:^|[-])([0-9a-z]+)$/.exec(id)
          if (!match || match[1].length > 4) return max
          const value = Number.parseInt(match[1], 36)
          return Number.isFinite(value) && value < 1_000_000 ? Math.max(max, value) : max
        }, 0)
      const nextSeq = Math.max(
        current.seq,
        recovered.seq ?? 0,
        maxId(messages.map((message) => message.id)) + 1,
        maxId(runs.map((run) => run.id)) + 1,
      )
      return {
        next: {
          ...current,
          seq: nextSeq,
          revision: Math.max(current.revision, recovered.revision ?? 0) + 1,
          items,
          runs,
          messages,
          requests,
          counters: {
            ...current.counters,
            userMessages: Math.max(current.counters.userMessages, messages.filter((message) => message.role === 'user').length),
            flowClicks: Math.max(current.counters.flowClicks, Number((recovered.counters as Counters | undefined)?.flowClicks) || 0),
            workerOpens: Math.max(current.counters.workerOpens, Number((recovered.counters as Counters | undefined)?.workerOpens) || 0),
          },
        },
        result: true,
      }
    })
    if (!applied) return { ok: false, error: conflict ?? '恢复失败：本地状态在写回时已变化。' }
    return { ok: true, itemId: item.id, versions: item.versions.length }
  }

  // ---------- S5 Act operation ----------

  /** Submit this run through the trusted local Act adapter. The browser holds no token. */
  private async dispatchAct(runId: string): Promise<void> {
    if (!this.actUrl || !this.actClient) return
    const state = this.snapshot()
    const run = state.runs.find((entry) => entry.id === runId)
    if (!run || run.executor !== 'act' || !run.act) return
    if (run.status === 'delivered' || run.status === 'failed') return
    const item = state.items.find((entry) => entry.id === run.itemId)
    if (!item) return
    const at = this.at()
    await this.transact((current) => {
      const target = current.runs.find((entry) => entry.id === runId)
      if (!target || !target.act || target.executor !== 'act') return null
      const nextAct: ActState = { ...target.act, attempts: target.act.attempts + 1, lastError: undefined }
      const nextRun: RunRecord = {
        ...target,
        act: nextAct,
        steps: target.steps.map((step) => (step.id === 'act-submit' ? { ...step, detail: '提交中…' } : step)),
      }
      const nextItem = current.items.find((entry) => entry.id === target.itemId)
      return {
        next: {
          ...current,
          revision: current.revision + 1,
          runs: current.runs.map((entry) => (entry.id === runId ? nextRun : entry)),
          items: nextItem ? replaceItem(current.items, { ...nextItem, act: nextAct, updatedAt: at }) : current.items,
          messages: current.messages.map((message) =>
            message.id === target.progressMessageId && message.role === 'agent' && 'kind' in message && message.kind === 'progress'
              ? { ...message, note: '提交给 Act 本机 API…', status: 'queued' as const }
              : message,
          ),
        },
        result: null,
      }
    })
    try {
      const result = await this.actClient.submitInput({ requestId: run.act.requestId, text: run.act.text, itemId: item.id })
      await this.applyActOperation(runId, result.operation, result.dispatch)
      if (!this.actTerminal(this.actOfRun(runId))) this.trackAct(runId)
    } catch (error) {
      await this.noteActError(runId, error)
    }
  }

  /** Read the operation again through the same item/request identity. */
  private async readAct(runId: string): Promise<void> {
    if (!this.actClient) return
    const run = this.snapshot().runs.find((entry) => entry.id === runId)
    if (!run || run.executor !== 'act' || !run.act?.operationId) return
    try {
      const result = await this.actClient.readOperation(run.act.operationId)
      await this.applyActOperation(runId, result.operation, undefined)
    } catch (error) {
      await this.noteActError(runId, error)
    }
  }

  /** Read the user-visible result for the same operation; pending/missing are normal states. */
  private async readActResult(runId: string): Promise<void> {
    if (!this.actClient) return
    const run = this.snapshot().runs.find((entry) => entry.id === runId)
    if (!run || run.executor !== 'act' || !run.act?.operationId) return
    try {
      const read = await this.actClient.readOperationResult(run.act.operationId)
      const fetchedAt = this.at()
      const result = { ...read.result, fetchedAt }
      await this.transact((current) => {
        const target = current.runs.find((entry) => entry.id === runId)
        const item = target ? current.items.find((entry) => entry.id === target.itemId) : undefined
        if (!target || !target.act || !item) return null
        const nextAct: ActState = { ...target.act, result }
        return {
          next: {
            ...current,
            revision: current.revision + 1,
            runs: current.runs.map((entry) => (entry.id === runId ? { ...target, act: nextAct } : entry)),
            items: replaceItem(current.items, { ...item, act: nextAct, updatedAt: fetchedAt }),
            messages: current.messages.map((message) =>
              message.id === target.progressMessageId && message.role === 'agent' && 'kind' in message && message.kind === 'progress'
                ? { ...message, note: actNote(nextAct) }
                : message,
            ),
          },
          result: null,
        }
      })
    } catch (error) {
      const at = this.at()
      const failure = error instanceof ActRequestError ? error : null
      await this.transact((current) => {
        const target = current.runs.find((entry) => entry.id === runId)
        const item = target ? current.items.find((entry) => entry.id === target.itemId) : undefined
        if (!target || !target.act || !item) return null
        const nextAct: ActState = {
          ...target.act,
          result: {
            state: 'unavailable',
            operationId: target.act.operationId ?? '',
            code: failure?.code ?? 'E_ACT_RESULT',
            message: failure?.message ?? '结果读取没有完成。',
            fetchedAt: at,
          },
        }
        return {
          next: {
            ...current,
            revision: current.revision + 1,
            runs: current.runs.map((entry) => (entry.id === runId ? { ...target, act: nextAct } : entry)),
            items: replaceItem(current.items, { ...item, act: nextAct, updatedAt: at }),
          },
          result: null,
        }
      })
    }
  }

  /** Poll a settled operation's result until Act returns ready/missing/unavailable. */
  private trackActResult(runId: string): void {
    if (this.disposed || this.actResultPollers.get(runId)) return
    this.actResultPollers.set(runId, true)
    void (async () => {
      try {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const current = this.snapshot().runs.find((entry) => entry.id === runId)
          if (!current || current.executor !== 'act') return
          if (current.act?.result && current.act.result.state !== 'pending') return
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500))
          if (this.disposed) return
          await this.readActResult(runId)
          const after = this.snapshot().runs.find((entry) => entry.id === runId)
          if (after?.act?.result && after.act.result.state !== 'pending') return
        }
      } finally {
        this.actResultPollers.delete(runId)
      }
    })()
  }

  /** Poll an accepted operation until Act reaches a terminal effect, or the page goes away. */
  private trackAct(runId: string): void {
    if (this.disposed || this.actPollers.get(runId)) return
    this.actPollers.set(runId, true)
    void (async () => {
      try {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1500))
          if (this.disposed) return
          const current = this.snapshot().runs.find((entry) => entry.id === runId)
          if (!current || current.executor !== 'act') return
          if (current.status === 'delivered') {
            this.trackActResult(runId)
            return
          }
          if (current.status === 'failed') return
          await this.readAct(runId)
          const after = this.snapshot().runs.find((entry) => entry.id === runId)
          if (!after) return
          if (after.status === 'delivered') {
            this.trackActResult(runId)
            return
          }
          if (this.actTerminal(after.act)) return
        }
      } finally {
        this.actPollers.delete(runId)
      }
    })()
  }

  /** Resume Act reads after a refresh/reopen; an in-flight submission is re-posted with the same id. */
  private resumeAct(): void {
    if (!this.actClient) return
    const state = this.snapshot()
    for (const item of state.items) {
      if (!item.act) continue
      const run = [...state.runs].reverse().find((entry) => entry.itemId === item.id && entry.executor === 'act')
      if (!run || !run.act) continue
      if (run.act.operationId) {
        void this.readAct(run.id)
        if (run.act.effect === 'settled') void this.trackActResult(run.id)
      } else {
        void this.dispatchAct(run.id)
      }
    }
  }

  private actOfRun(runId: string): ActState | undefined {
    return this.snapshot().runs.find((entry) => entry.id === runId)?.act
  }

  private actTerminal(act: ActState | undefined): boolean {
    if (!act) return false
    if (act.receipt?.state === 'rejected' || act.receipt?.state === 'blocked') return true
    return act.effect === 'settled' || act.effect === 'failed'
  }

  private async applyActOperation(runId: string, operation: ActOperationFacts, dispatch: ActDispatchFacts | undefined): Promise<void> {
    const at = this.at()
    await this.transact((current) => {
      const run = current.runs.find((entry) => entry.id === runId)
      const item = run ? current.items.find((entry) => entry.id === run.itemId) : undefined
      if (!run || !run.act || !item) return null
      const nextAct = actStateOf(run.act, operation, dispatch, at)
      const status = actStatus(nextAct)
      const failure = actFailure(nextAct, at)
      const steps = run.steps.map((step) => {
        if (step.id === 'act-submit') return { ...step, status: 'done' as const, detail: `已受理 ${nextAct.operationId ?? ''}`.trim() }
        if (step.id === 'act-read') return { ...step, status: 'done' as const, detail: `effect=${nextAct.effect ?? 'unknown'}` }
        return step
      })
      const nextRun: RunRecord = {
        ...run,
        status,
        act: nextAct,
        steps,
        stepIndex: steps.filter((step) => step.status === 'done').length,
        ...(failure === undefined ? { failure: undefined } : { failure }),
        ...(status === 'failed' && failure !== undefined
          ? { terminal: { type: 'failed' as const, code: failure.code, message: failure.message } }
          : {}),
      }
      const nextItem: WorkItem = {
        ...item,
        act: nextAct,
        state: status === 'delivered' ? 'delivered' : status === 'failed' ? 'failed' : status === 'running' ? 'running' : 'queued',
        updatedAt: at,
        events: [...item.events, { at, text: actNote(nextAct) }],
      }
      const messages = current.messages.map((message) =>
        message.id === run.progressMessageId && message.role === 'agent' && 'kind' in message && message.kind === 'progress'
          ? { ...message, status, note: actNote(nextAct), steps }
          : message,
      )
      return {
        next: {
          ...current,
          revision: current.revision + 1,
          runs: current.runs.map((entry) => (entry.id === runId ? nextRun : entry)),
          items: replaceItem(current.items, nextItem),
          messages,
        },
        result: null,
      }
    })
    const after = this.snapshot().runs.find((entry) => entry.id === runId)
    if (after?.status === 'delivered') this.trackActResult(runId)
  }

  private async noteActError(runId: string, error: unknown): Promise<void> {
    const at = this.at()
    const failure = error instanceof ActRequestError
      ? error
      : new ActRequestError({ code: 'E_ACT', message: error instanceof Error ? error.message : String(error) })
    await this.transact((current) => {
      const run = current.runs.find((entry) => entry.id === runId)
      const item = run ? current.items.find((entry) => entry.id === run.itemId) : undefined
      if (!run || !run.act || !item) return null
      const nextAct: ActState = {
        ...run.act,
        lastError: {
          code: failure.code,
          message: failure.message,
          at,
          transport: failure.transport,
          status: failure.status,
          retryable: failure.retryable,
        },
      }
      const keepRunning = failure.transport || failure.retryable
      const status: RunStatus = keepRunning ? 'running' : 'failed'
      const nextRun: RunRecord = {
        ...run,
        status,
        act: nextAct,
        ...(keepRunning
          ? { failure: undefined }
          : { failure: { code: failure.code, message: failure.message, hint: '输入和 requestId 已保留；可重试。', at } }),
      }
      return {
        next: {
          ...current,
          revision: current.revision + 1,
          runs: current.runs.map((entry) => (entry.id === runId ? nextRun : entry)),
          items: replaceItem(current.items, { ...item, act: nextAct, updatedAt: at }),
          messages: current.messages.map((message) =>
            message.id === run.progressMessageId && message.role === 'agent' && 'kind' in message && message.kind === 'progress'
              ? { ...message, status, note: actNote(nextAct) }
              : message,
          ),
        },
        result: null,
      }
    })
  }

  /** Retry through the same request identity: read when an operationId is known, otherwise re-post. */
  async retryAct(itemId: string): Promise<{ ok: boolean; message: string; status?: RunStatus }> {
    if (!this.actUrl) return { ok: false, message: '未启用 Act 执行。' }
    const state = this.snapshot()
    const item = state.items.find((entry) => entry.id === itemId)
    if (!item?.act) return { ok: false, message: '这个事项没有 Act 请求身份。' }
    const run = [...state.runs].reverse().find((entry) => entry.itemId === itemId && entry.executor === 'act' && entry.act?.requestId === item.act!.requestId)
    if (!run) return { ok: false, message: '找不到对应的 Act 运行。' }
    if (item.act.operationId) await this.readAct(run.id)
    else await this.dispatchAct(run.id)
    let after = this.snapshot().runs.find((entry) => entry.id === run.id)
    if (after?.status === 'delivered' && after.act?.result?.state !== 'ready') {
      await this.readActResult(run.id)
      after = this.snapshot().runs.find((entry) => entry.id === run.id)
    }
    const status = after?.status
    return {
      ok: status !== undefined && status !== 'failed',
      status,
      message: after ? actNote(after.act) : 'Act 重试没有完成。',
    }
  }

  private reconnectServiceRuns(): void {
    for (const run of this.snapshot().runs) {
      if (run.executor !== 'service') continue
      if (run.status === 'delivered' || run.status === 'question' || run.status === 'failed') continue
      const url = run.serviceUrl ?? this.serviceUrl
      if (!url) {
        void this.failRemote(run.id, 'E_SERVICE_UNAVAILABLE', '本机 Worker 地址不可用。', '检查服务是否启动，或切回离线模式重试。')
        continue
      }
      if (run.serviceRunId) this.trackRemote(run.id, run.serviceRunId, url)
      else void this.dispatchRemote(run.id)
    }
  }

  private async dispatchRemote(localRunId: string): Promise<void> {
    const state = this.snapshot()
    const run = state.runs.find((entry) => entry.id === localRunId)
    if (!run || run.executor !== 'service') return
    if (run.status === 'delivered' || run.status === 'question' || run.status === 'failed') return
    const item = itemFor(state, run.itemId)
    if (!item) return
    const earlier = state.runs.some(
      (other) =>
        other.itemId === run.itemId &&
        other.order < run.order &&
        (other.status === 'queued' || other.status === 'running'),
    )
    if (earlier) {
      await this.noteRemoteQueue(run.id, '排队中，等待同事项前序运行')
      return
    }
    if ((run.kind === 'suggestion' || run.kind === 'worker_constraint') && item.versions.length === 0) {
      await this.noteRemoteQueue(run.id, '等待首版交付后再应用')
      return
    }
    const baseUrl = run.serviceUrl ?? this.serviceUrl
    if (!baseUrl) {
      await this.failRemote(localRunId, 'E_SERVICE_UNAVAILABLE', '没有配置本机 Worker 地址。', '启动服务后重试，或切回离线模式。')
      return
    }
    const materialText =
      run.kind === 'start'
        ? item.input?.text ?? run.text
        : run.kind === 'answer'
          ? run.text
          : item.input?.text
    if (!materialText) {
      await this.failRemote(localRunId, 'E_MATERIAL_MISSING', '这个事项还没有可交给 Worker 的材料。', '先在主对话补充反馈原文，再重试。')
      return
    }
    const client = new ServiceClient(baseUrl)
    const request: RunRequest = {
      protocol: 'sap-run/1',
      requestId: run.requestId,
      itemId: item.id,
      kind: run.kind,
      text: run.text,
      materialText,
      materialDigest: digest(materialText),
      baseVersion: item.versions.length,
      constraints: item.constraints,
      baseRules: item.versions.at(-1)?.rules ?? { order: 'source', table: false },
      at: run.at,
    }
    let accepted
    try {
      accepted = await client.accept(request)
    } catch (error) {
      const code = error instanceof ServiceRequestError ? error.code : 'E_SERVICE_UNAVAILABLE'
      const message = error instanceof Error ? error.message : String(error)
      await this.failRemote(
        localRunId,
        code,
        `本机 Worker 没有接单：${message}`,
        '服务未启动或已中断。材料仍在事项里；启动服务后可重试，离线模式也可继续。',
      )
      return
    }
    const updated = await this.transact((current) => {
      const target = current.runs.find((entry) => entry.id === localRunId)
      if (!target || target.executor !== 'service') return null
      if (target.status === 'delivered' || target.status === 'question' || target.status === 'failed') return null
      const nextRun: RunRecord = {
        ...target,
        status: 'running',
        serviceRunId: accepted.serviceRunId,
        serviceUrl: baseUrl,
        serviceExecutor: accepted.executor,
        remoteStatus: 'queued',
        remoteAcceptedAt: accepted.acceptedAt,
        remoteUpdatedAt: accepted.acceptedAt,
        remoteFailures: 0,
      }
      const messages = current.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === localRunId
          ? {
              ...message,
              status: 'running' as const,
              note: `本机 Worker 已接单 · ${accepted.serviceRunId}`,
            }
          : message,
      )
      return {
        next: { ...current, runs: current.runs.map((entry) => (entry.id === localRunId ? nextRun : entry)), messages },
        result: true,
      }
    })
    if (updated) this.trackRemote(localRunId, accepted.serviceRunId, baseUrl)
    else void this.dispatchRemote(localRunId)
  }

  private async noteRemoteQueue(localRunId: string, note: string): Promise<void> {
    await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === localRunId)
      if (!run || run.status === 'delivered' || run.status === 'question' || run.status === 'failed') return null
      const messages = state.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === localRunId && message.note !== note
          ? { ...message, note }
          : message,
      )
      return {
        next: {
          ...state,
          messages,
          runs: state.runs.map((entry) => (entry.id === localRunId ? { ...entry, status: 'queued' as const } : entry)),
        },
        result: null,
      }
    })
  }

  private dispatchQueuedForItem(itemId: string): void {
    const runs = this.snapshot()
      .runs.filter(
        (run) =>
          run.executor === 'service' &&
          run.itemId === itemId &&
          run.status === 'queued' &&
          !run.serviceRunId,
      )
      .sort((a, b) => a.order - b.order)
    for (const run of runs) void this.dispatchRemote(run.id)
  }

  private trackRemote(localRunId: string, serviceRunId: string, baseUrl: string): void {
    const key = `${localRunId}:${serviceRunId}`
    if (this.remotePollers.has(key)) return
    this.remotePollers.set(key, true)
    void (async () => {
      const client = new ServiceClient(baseUrl)
      let failures = 0
      while (!this.disposed && this.remotePollers.has(key)) {
        await sleep(120)
        const run = this.snapshot().runs.find((entry) => entry.id === localRunId)
        if (!run || run.status === 'delivered' || run.status === 'question' || run.status === 'failed') break
        let view: ServiceRunView
        try {
          view = await client.run(serviceRunId)
          failures = 0
        } catch (error) {
          failures += 1
          if (failures >= 5) {
            await this.transact((state) => {
              const target = state.runs.find((entry) => entry.id === localRunId)
              if (target) {
                return {
                  next: { ...state, runs: state.runs.map((entry) => (entry.id === localRunId ? { ...entry, remoteFailures: failures } : entry)) },
                  result: null,
                }
              }
              return null
            })
            await this.failRemote(
              localRunId,
              error instanceof ServiceRequestError ? error.code : 'E_SERVICE_UNAVAILABLE',
              '本机 Worker 在运行中断开，服务状态未知。',
              '事项、材料和已交付版本保留。服务恢复后可重试；离线模式也可继续。',
            )
            break
          }
          continue
        }
        const terminal = await this.applyRemoteView(localRunId, view)
        if (terminal) break
      }
      this.remotePollers.delete(key)
    })()
  }

  private async applyRemoteView(localRunId: string, view: ServiceRunView): Promise<boolean> {
    const terminal =
      view.status === 'delivered' || view.status === 'question' || view.status === 'failed' || view.status === 'notice'
    const result = await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === localRunId)
      if (!run || run.executor !== 'service') return null
      if (run.status === 'delivered' || run.status === 'question' || run.status === 'failed') return null
      const item = itemFor(state, run.itemId)
      if (!item) return null
      const at = view.updatedAt || this.at()
      const steps = run.steps.map((step) => {
        const remote = view.steps.find((entry) => entry.id === step.id)
        return remote ? { ...step, detail: remote.detail, status: remote.status, at: remote.at } : step
      })
      const baseRun: RunRecord = {
        ...run,
        steps,
        stepIndex: steps.filter((step) => step.status === 'done').length,
        remoteStatus: view.status,
        remoteUpdatedAt: at,
        serviceExecutor: view.executor,
        guidance: view.guidance
          ? {
              state: view.guidance.state,
              workerId: view.guidance.workerId,
              workerName: view.guidance.workerName,
              openedAt: view.guidance.openedAt,
              deadline: view.guidance.deadline,
              receivedAt: view.guidance.receivedAt,
              appliedAt: view.guidance.appliedAt,
              requestId: view.guidance.requestId,
              text: view.guidance.text,
              effect: view.guidance.effect,
            }
          : undefined,
      }
      const guidanceNote =
        view.guidance?.state === 'open'
          ? '运行中 · 可指导：打开影响排序 Worker，在筛选前发一条要求'
          : view.guidance?.state === 'queued'
            ? '已收到运行中指导，等待筛选前采用'
            : view.guidance?.state === 'applied'
              ? `已采用运行中指导${view.guidance.effect ? `：${view.guidance.effect}` : ''}`
              : null
      const progress = (message: ChatMessage): ChatMessage =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === localRunId
          ? {
              ...message,
              steps,
              status:
                view.status === 'delivered'
                  ? ('delivered' as const)
                  : view.status === 'question'
                    ? ('question' as const)
                    : view.status === 'failed'
                      ? ('failed' as const)
                      : ('running' as const),
              note:
                view.status === 'delivered'
                  ? view.guidance?.state === 'applied'
                    ? '本机 Worker 已交付 · 含运行中指导'
                    : '本机 Worker 已交付'
                  : view.status === 'question'
                    ? '等待你补充材料或回答'
                    : view.status === 'failed'
                      ? `本机 Worker 失败：${view.failure?.code ?? 'E_SERVICE'}`
                      : view.status === 'notice'
                        ? '没有生成新版本'
                        : (guidanceNote ??
                          `本机 Worker 执行中 · 第 ${Math.min(steps.filter((step) => step.status === 'done').length, steps.length)}/${steps.length} 步`),
              workers: (view.workers ?? view.version?.workers ?? []).map((worker) => ({
                id: worker.id,
                name: worker.name,
                duty: worker.duty,
                summary: worker.summary,
              })),
            }
          : message

      if (!terminal) {
        return {
          next: {
            ...state,
            runs: state.runs.map((entry) => (entry.id === localRunId ? baseRun : entry)),
            messages: state.messages.map(progress).map((message) =>
              view.guidance?.state === 'applied' &&
              baseRun.guidanceMessageId &&
              message.id === baseRun.guidanceMessageId &&
              'kind' in message &&
              message.kind === 'text'
                ? { ...message, text: guidanceReceiptText(baseRun) }
                : message,
            ),
            items: replaceItem(state.items, {
              ...item,
              state: 'running',
              updatedAt: at,
              workersSnapshot: view.workers ?? view.version?.workers ?? item.workersSnapshot,
            }),
          },
          result: false,
        }
      }

      if (view.status === 'delivered' && view.version) {
        const payload: ServiceVersionPayload = view.version
        if (!payload.included.length) {
          const noticeId = `m-${(state.seq + 1).toString(36)}`
          const message = '本机 Worker 没有留下条目，因此没有生成新版本；上一版仍然保留。'
          const nextRun: RunRecord = {
            ...baseRun,
            status: 'delivered',
            terminal: { type: 'notice', message },
            pendingTerminal: undefined,
            work: undefined,
            owner: undefined,
            leaseUntil: 0,
          }
          return {
            next: {
              ...state,
              seq: state.seq + 2,
              runs: state.runs.map((entry) => (entry.id === localRunId ? nextRun : entry)),
              messages: [...state.messages.map(progress), { id: noticeId, role: 'agent' as const, at, kind: 'text' as const, itemId: item.id, text: message }],
              items: replaceItem(state.items, { ...item, state: itemStateFor(item, false, false), updatedAt: at }),
            },
            result: true,
          }
        }
        const versionNumber = item.versions.length + 1
        const deliverable = createDeliverable({
          itemId: item.id,
          title: item.versions.length ? item.title : remoteTitle(payload),
          goal: item.goal,
          version: versionNumber,
          at,
          origin: payload.origin,
          sourceLabel: payload.sourceLabel,
          guidance:
            view.guidance?.state === 'applied'
              ? {
                  workerName: view.guidance.workerName,
                  receivedAt: view.guidance.receivedAt,
                  appliedAt: view.guidance.appliedAt,
                  effect: view.guidance.effect,
                  requestId: view.guidance.requestId,
                }
              : undefined,
          executor: {
            type: 'service',
            id: view.executor.id,
            version: view.executor.version,
            algorithm: view.executor.algorithm,
          },
          constraints: payload.constraints,
          rules: payload.rules,
          included: payload.included,
          excluded: payload.excluded,
          totalFindings: payload.totalFindings,
          totalEntries: payload.totalEntries,
          mergedCount: payload.mergedCount,
          receipt: payload.receipt,
          steps: payload.steps,
          workers: payload.workers,
          selfCheck: payload.selfCheck,
          ignored: [],
          previous: item.versions.at(-1) ?? null,
          counters: itemAudit(state, item.id),
        })
        const nextItem: WorkItem = {
          ...item,
          title: item.versions.length ? item.title : remoteTitle(payload),
          input: { text: view.request?.materialText ?? item.input?.text ?? run.text, receipt: payload.receipt },
          versions: [...item.versions, deliverable],
          constraints: payload.constraints,
          question: null,
          state: 'delivered',
          workersSnapshot: payload.workers,
          updatedAt: at,
          events: [...item.events, { at, text: `本机 Worker 交付 v${versionNumber} · ${view.serviceRunId}` }],
        }
        const nextRun: RunRecord = {
          ...baseRun,
          status: 'delivered',
          stepIndex: steps.length,
          steps: steps.map((step) => (step.status === 'done' ? step : { ...step, status: 'done' as const })),
          terminal: { type: 'delivered', version: versionNumber },
          pendingTerminal: undefined,
          work: undefined,
          owner: undefined,
          leaseUntil: 0,
        }
        const deliveredGuidanceText =
          nextRun.guidance?.state === 'applied' ? guidanceReceiptText(nextRun, versionNumber) : null
        const messages = state.messages.map(progress).map((message) =>
          deliveredGuidanceText &&
          nextRun.guidanceMessageId &&
          message.id === nextRun.guidanceMessageId &&
          'kind' in message &&
          message.kind === 'text'
            ? { ...message, text: deliveredGuidanceText }
            : message,
        )
        messages.push({
          id: `m-${(state.seq + 1).toString(36)}`,
          role: 'agent',
          at,
          kind: 'delivery',
          itemId: item.id,
          version: versionNumber,
          origin: deliverable.origin,
          executor: deliverable.executor,
          summary: `清单 ${deliverable.included.length} 条 · 合并 ${deliverable.mergedCount} 条重复 · 引用回查 ${deliverable.selfCheck.quotesOk}/${deliverable.selfCheck.quotesChecked} · 本机 Worker`,
          change: deliverable.change,
          constraints: deliverable.constraints.filter((constraint) => constraint.kind !== 'note'),
        })
        return {
          next: {
            ...state,
            seq: state.seq + 2,
            runs: state.runs.map((entry) => (entry.id === localRunId ? nextRun : entry)),
            messages,
            items: replaceItem(state.items, nextItem),
          },
          result: true,
        }
      }

      if (view.status === 'question') {
        const questionId = `q-${(state.seq + 1).toString(36)}`
        const source = view.question ?? {
          reason: 'ambiguous_constraint' as const,
          text: '本机 Worker 需要你补充信息。',
          why: '当前请求不足以继续。',
          hint: '请补充具体现象、影响或可执行的要求。',
        }
        const question: Question = {
          id: questionId,
          reason: source.reason,
          text: source.text,
          why: source.why,
          answerHint: source.hint,
          example: EXAMPLE_FEEDBACK,
        }
        const nextItem: WorkItem = {
          ...item,
          state: 'needs_input',
          question,
          updatedAt: at,
          events: [...item.events, { at, text: `本机 Worker 等待补充：${source.reason}` }],
        }
        const nextRun: RunRecord = {
          ...baseRun,
          status: 'question',
          terminal: { type: 'question', questionId },
          pendingTerminal: undefined,
          work: undefined,
          owner: undefined,
          leaseUntil: 0,
        }
        const messages = state.messages.map(progress)
        messages.push({
          id: `m-${(state.seq + 2).toString(36)}`,
          role: 'agent',
          at,
          kind: 'question',
          itemId: item.id,
          questionId,
          text: question.text,
          why: question.why,
          answerHint: question.answerHint,
          example: question.example,
        })
        return {
          next: {
            ...state,
            seq: state.seq + 3,
            runs: state.runs.map((entry) => (entry.id === localRunId ? nextRun : entry)),
            messages,
            items: replaceItem(state.items, nextItem),
          },
          result: true,
        }
      }

      if (view.status === 'notice') {
        const message = view.notice?.message ?? '本机 Worker 没有生成新版本。'
        const nextRun: RunRecord = {
          ...baseRun,
          status: 'delivered',
          terminal: { type: 'notice', message },
          pendingTerminal: undefined,
          work: undefined,
          owner: undefined,
          leaseUntil: 0,
        }
        const messages = state.messages.map(progress)
        messages.push({ id: `m-${(state.seq + 1).toString(36)}`, role: 'agent', at, kind: 'text', itemId: item.id, text: message })
        return {
          next: {
            ...state,
            seq: state.seq + 2,
            runs: state.runs.map((entry) => (entry.id === localRunId ? nextRun : entry)),
            messages,
            items: replaceItem(state.items, { ...item, state: itemStateFor(item, false, false), question: null, updatedAt: at }),
          },
          result: true,
        }
      }

      const failure = view.failure ?? {
        code: 'E_SERVICE',
        message: '本机 Worker 失败。',
        hint: '材料与已交付版本保留，可重试。',
      }
      const nextRun: RunRecord = {
        ...baseRun,
        status: 'failed',
        failure: { ...failure, at },
        terminal: { type: 'failed', code: failure.code, message: failure.message },
        pendingTerminal: undefined,
        work: undefined,
        owner: undefined,
        leaseUntil: 0,
      }
      const nextItem: WorkItem = {
        ...item,
        state: item.versions.length ? 'delivered' : 'failed',
        updatedAt: at,
        events: [...item.events, { at, text: `本机 Worker 失败：${failure.code}` }],
      }
      const messages = state.messages.map(progress)
      messages.push({
        id: `m-${(state.seq + 2).toString(36)}`,
        role: 'agent',
        at,
        kind: 'failure',
        itemId: item.id,
        runId: localRunId,
        code: failure.code,
        message: failure.message,
        hint: failure.hint,
      })
      return {
        next: {
          ...state,
          seq: state.seq + 3,
          runs: state.runs.map((entry) => (entry.id === localRunId ? nextRun : entry)),
          messages,
          items: replaceItem(state.items, nextItem),
        },
        result: true,
      }
    })
    if (result === true) {
      const run = this.snapshot().runs.find((entry) => entry.id === localRunId)
      if (run) {
        await this.archiveItem(run.itemId)
        this.dispatchQueuedForItem(run.itemId)
      }
    }
    return result === true
  }

  private async failRemote(localRunId: string, code: string, message: string, hint: string): Promise<void> {
    await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === localRunId)
      if (!run || run.executor !== 'service') return null
      if (run.status === 'delivered' || run.status === 'question' || run.status === 'failed') return null
      const item = itemFor(state, run.itemId)
      if (!item) return null
      const at = this.at()
      const nextRun: RunRecord = {
        ...run,
        status: 'failed',
        failure: { code, message, hint, at },
        terminal: { type: 'failed', code, message },
        pendingTerminal: undefined,
        work: undefined,
        owner: undefined,
        leaseUntil: 0,
      }
      const messages = state.messages.map((entry) =>
        entry.role === 'agent' && entry.kind === 'progress' && entry.runId === localRunId
          ? { ...entry, status: 'failed' as const, note: `本机 Worker 失败：${code}` }
          : entry,
      )
      messages.push({
        id: `m-${(state.seq + 2).toString(36)}`,
        role: 'agent',
        at,
        kind: 'failure',
        itemId: item.id,
        runId: localRunId,
        code,
        message,
        hint,
      })
      return {
        next: {
          ...state,
          seq: state.seq + 3,
          runs: state.runs.map((entry) => (entry.id === localRunId ? nextRun : entry)),
          messages,
          items: replaceItem(state.items, {
            ...item,
            state: item.versions.length ? 'delivered' : 'failed',
            updatedAt: at,
            events: [...item.events, { at, text: `本机 Worker 失败：${code}` }],
          }),
        },
        result: null,
      }
    })
    const run = this.snapshot().runs.find((entry) => entry.id === localRunId)
    if (run) this.dispatchQueuedForItem(run.itemId)
  }

  // ---------- internals ----------

  private at(): string {
    return this.now()
  }

  private write(state: SpaceState): void {
    this.storage.setItem(STORE_KEY, JSON.stringify(state))
    this.cache = state
  }

  private emit(): void {
    if (!this.cache) return
    for (const listener of this.listeners) listener(this.cache)
  }

  private setCache(state: SpaceState): void {
    this.cache = state
    this.emit()
  }

  private attach(): void {
    if (this.attached || typeof window === 'undefined') return
    this.attached = true
    window.addEventListener('storage', this.onStorage)
  }

  private detach(): void {
    if (!this.attached || typeof window === 'undefined') return
    this.attached = false
    window.removeEventListener('storage', this.onStorage)
  }

  private onStorage = (event: StorageEvent) => {
    if (event.key !== STORE_KEY && event.key !== null) return
    void this.reload()
  }

  private readLatest(): SpaceState {
    const raw = this.storage.getItem(STORE_KEY)
    if (raw === null) return createSpace(this.at())
    return normalizeState(decode(raw, this.at()), this.at()).state
  }

  private async transact<T>(
    mutate: (state: SpaceState) => { next: SpaceState; result: T } | null,
  ): Promise<T | null> {
    return this.lock(async () => {
      const state = this.readLatest()
      const outcome = mutate(state)
      if (!outcome) {
        this.setCache(state)
        return null
      }
      const next: SpaceState = { ...outcome.next, revision: state.revision + 1, updatedAt: this.at() }
      this.write(next)
      this.emit()
      return outcome.result
    })
  }

  private async submitInternal(input: SubmitInput): Promise<SubmitOutcome> {
    const text = input.text.trim()
    if (!text) return { ok: false, code: 'E_EMPTY', error: '请输入内容。' }
    const at = this.at()
    const explicitId = input.requestId !== undefined
    const requestId = input.requestId ?? `req-${randomId()}`
    const payloadHash = digest(
      JSON.stringify({
        text,
        kind: input.kind ?? null,
        itemId: input.itemId ?? null,
        workerId: input.workerId ?? null,
        questionId: input.questionId ?? null,
        retryOf: input.retryOf ?? null,
      }),
    )
    let outcome: SubmitOutcome = { ok: false, code: 'E_UNKNOWN', error: '提交没有完成。' }
    let shouldPump = false
    await this.transact((state) => {
      const existing = state.requests[requestId]
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          outcome = { ok: false, conflict: true, code: 'E_ID_CONFLICT', error: '同一请求 ID 提交了不同内容。' }
          return null
        }
        if (existing.outcome === 'notice') {
          const message = existing.messageId
            ? state.messages.find((entry) => entry.id === existing.messageId)
            : undefined
          outcome = {
            ok: true,
            duplicate: true,
            notice: true,
            messageId: existing.messageId,
            itemId: message?.itemId,
            terminal: { type: 'notice', message: message && 'text' in message ? message.text : '' },
          }
          return null
        }
        const run = state.runs.find((entry) => entry.id === existing.runId)
        outcome = {
          ok: true,
          duplicate: true,
          runId: existing.runId,
          itemId: run?.itemId,
          status: run?.status,
          terminal: run?.terminal,
        }
        return null
      }
      if (explicitId && !this.actUrl) {
        // Local and worker executors coalesce identical payloads; Act keys admissions by requestId.
        // Independent IDs with the same business payload still refer to the same accepted work:
        // bind the new ID to that run/message instead of acknowledging without a target.
        const samePayload = Object.values(state.requests).find((record) => record.payloadHash === payloadHash)
        if (samePayload) {
          const nextRequests = { ...state.requests, [requestId]: { ...samePayload } }
          if (samePayload.outcome === 'notice') {
            const message = samePayload.messageId
              ? state.messages.find((entry) => entry.id === samePayload.messageId)
              : undefined
            outcome = {
              ok: true,
              duplicate: true,
              notice: true,
              messageId: samePayload.messageId,
              itemId: message?.itemId,
              terminal: { type: 'notice', message: message && 'text' in message ? message.text : '' },
            }
          } else {
            const run = state.runs.find((entry) => entry.id === samePayload.runId)
            outcome = {
              ok: true,
              duplicate: true,
              runId: samePayload.runId,
              itemId: run?.itemId,
              status: run?.status,
              terminal: run?.terminal,
            }
          }
          return { next: { ...state, requests: nextRequests }, result: null }
        }
      }
      if (!explicitId) {
        // A double click or repeated Enter is the same send: bind the second generated ID
        // to the same run, but keep the payload hash so a later changed payload conflicts.
        const submissionTime = Date.parse(at)
        const recent = [...state.runs]
          .reverse()
          .find((run) => run.payloadHash === payloadHash && Math.abs(submissionTime - Date.parse(run.at)) < 900)
        if (recent) {
          outcome = {
            ok: true,
            duplicate: true,
            runId: recent.id,
            itemId: recent.itemId,
            status: recent.status,
            terminal: recent.terminal,
          }
          return {
            next: {
              ...state,
              requests: {
                ...state.requests,
                [requestId]: { runId: recent.id, payloadHash, at, outcome: 'run' as const },
              },
            },
            result: null,
          }
        }
      }
      const built = this.actUrl
        ? this.buildActSubmission(state, input, text, requestId, payloadHash, at)
        : this.buildSubmission(state, input, text, requestId, payloadHash, at)
      if (!built) {
        outcome = { ok: false, code: 'E_ITEM_MISSING', error: '要修改的事项已经不存在，请刷新后重试。' }
        return null
      }
      outcome = built.outcome
      shouldPump = built.pump
      return { next: built.next, result: null }
    })
    if (outcome.ok && outcome.runId) {
      const run = this.snapshot().runs.find((entry) => entry.id === outcome.runId)
      if (run?.executor === 'service') {
        void this.dispatchRemote(run.id)
      } else if (run?.executor === 'act') {
        void this.dispatchAct(run.id)
      }
    }
    if (shouldPump) void this.pump()
    return outcome
  }

  /**
   * S5: every Act submission gets its own item and keeps the raw requestId/text, so the browser
   * can reopen the item and query the same operation. This path never applies the local feedback
   * heuristics: Act decides what the request means.
   */
  private buildActSubmission(
    state: SpaceState,
    _input: SubmitInput,
    text: string,
    requestId: string,
    payloadHash: string,
    at: string,
  ): { next: SpaceState; outcome: SubmitOutcome; pump: boolean } | null {
    let seq = state.seq
    const mk = (prefix: string) => `${prefix}-${(seq++).toString(36)}`
    const messages = [...state.messages]
    const items = [...state.items]
    const runs = [...state.runs]
    const requests = { ...state.requests }
    const counters = { ...state.counters }
    const order = runs.reduce((max, run) => Math.max(max, run.order), 0) + 1
    const item: WorkItem = {
      id: nextItemId(items, at),
      seq,
      title: `Act 需求 · ${text.length > 24 ? `${text.slice(0, 24)}…` : text}`,
      goal: text,
      request: text,
      createdAt: at,
      updatedAt: at,
      state: 'queued',
      input: { text, receipt: parseInput(text, at).receipt },
      versions: [],
      constraints: [],
      question: null,
      audit: [],
      events: [{ at, text: '从主对话交给 Act 本机 API' }],
      runIds: [],
    }
    const runId = `run-${mk('r').slice(2)}`
    const progressMessageId = mk('m')
    const act: ActState = { requestId, text, submittedAt: at, attempts: 0 }
    const steps = ACT_STEPS.map((step) => ({ ...step }))
    const run: RunRecord = {
      id: runId,
      requestId,
      kind: 'start',
      itemId: item.id,
      text,
      at,
      order,
      status: 'queued',
      steps,
      stepIndex: 0,
      baseVersion: 0,
      attempt: 1,
      payloadHash,
      progressMessageId,
      runtimeVersion: RUN_RUNTIME_VERSION,
      executor: 'act',
      act,
    }
    item.runIds = [runId]
    item.act = act
    messages.push({ id: mk('m'), role: 'user', at, text, itemId: item.id, requestId, runId })
    messages.push({
      id: progressMessageId,
      role: 'agent',
      at,
      kind: 'progress',
      itemId: item.id,
      runId,
      title: 'Act 接手需求',
      steps,
      workers: [],
      status: 'queued',
      note: actNote(act),
      version: null,
    })
    runs.push(run)
    items.push(item)
    requests[requestId] = { runId, payloadHash, at, outcome: 'run' }
    counters.userMessages += 1
    return {
      next: { ...state, seq, messages, items, runs, requests, counters },
      outcome: { ok: true, runId, itemId: item.id, status: 'queued' },
      pump: false,
    }
  }

  private buildSubmission(
    state: SpaceState,
    input: SubmitInput,
    text: string,
    requestId: string,
    payloadHash: string,
    at: string,
  ): { next: SpaceState; outcome: SubmitOutcome; pump: boolean } | null {
    let seq = state.seq
    const mk = (prefix: string) => `${prefix}-${(seq++).toString(36)}`
    const messages = [...state.messages]
    const items = [...state.items]
    const runs = [...state.runs]
    const requests = { ...state.requests }
    const counters = { ...state.counters }

    const analysis = analyzeInput(text, at)
    const pending = pendingItem(items)
    const active = activeItem(state)
    let kind = input.kind
    let itemId = input.itemId
    let workerId = input.workerId
    let workerName: string | undefined
    let questionId = input.questionId

    if (!kind) {
      if (pending) {
        if (pending.question?.reason === 'ambiguous_constraint') {
          kind = 'suggestion'
          itemId = pending.id
        } else {
          kind = 'answer'
          itemId = pending.id
          questionId = pending.question?.id
        }
      } else if (active && isSuggestion(text) && analysis.entries.length <= 2 && text.length <= 160 && !looksLikeFeedback(text)) {
        kind = 'suggestion'
        itemId = active.id
      } else if (!analysis.missing && (wantsList(text) || looksLikeFeedback(text) || analysis.entries.length >= 3)) {
        const duplicate = items.find(
          (item) => item.input?.receipt.digest === analysis.receipt.digest && item.versions.length,
        )
        if (duplicate) {
          const userMessage: ChatMessage = { id: mk('m'), role: 'user', at, text, itemId: duplicate.id, requestId }
          messages.push(userMessage)
          const noticeText = `这批反馈我已经整理过：事项 ${duplicate.id}「${duplicate.title}」当前 v${duplicate.versions.length}。没有重复建事项；要改结果直接说要求。`
          const noticeId = mk('m')
          messages.push({
            id: noticeId,
            role: 'agent',
            at,
            kind: 'text',
            itemId: duplicate.id,
            text: noticeText,
          })
          counters.userMessages += 1
          requests[requestId] = { messageId: noticeId, payloadHash, at, outcome: 'notice' }
          return {
            next: { ...state, seq, messages, counters, requests },
            outcome: {
              ok: true,
              notice: true,
              itemId: duplicate.id,
              messageId: noticeId,
              terminal: { type: 'notice', message: noticeText },
            },
            pump: false,
          }
        }
        kind = 'start'
      } else if (analysis.missing && wantsList(text)) {
        kind = 'start'
      } else {
        const userMessage: ChatMessage = { id: mk('m'), role: 'user', at, text, requestId }
        messages.push(userMessage)
        const latest = active
        const reply = `${COMMENT}\n\n${latest ? progressAnswer(state) : '把试用反馈原文贴进来，我就开始整理。'}`
        const replyId = mk('m')
        messages.push({ id: replyId, role: 'agent', at, kind: 'text', text: reply, itemId: latest?.id })
        counters.userMessages += 1
        requests[requestId] = { messageId: replyId, payloadHash, at, outcome: 'notice' }
        return {
          next: { ...state, seq, messages, counters, requests },
          outcome: {
            ok: true,
            notice: true,
            itemId: latest?.id,
            messageId: replyId,
            terminal: { type: 'notice', message: reply },
          },
          pump: false,
        }
      }
    }

    if (input.retryOf) {
      const original = runs.find((run) => run.id === input.retryOf)
      if (!original) return null
      kind = original.kind
      itemId = original.itemId
      workerId = original.workerId
      workerName = original.workerName
      questionId = original.questionId
    }

    if (input.kind === 'worker_constraint') {
      if (!itemId) return null
      const item = items.find((entry) => entry.id === itemId)
      const worker = item ? workerSnapshot(item).find((entry) => entry.id === workerId) : undefined
      workerName = worker?.name
    }

    let item = itemId ? items.find((entry) => entry.id === itemId) : undefined
    if (kind === 'start' && !input.retryOf) {
      const created: WorkItem = {
        id: nextItemId(items, at),
        seq,
        title: '试用反馈改进清单（执行中）',
        goal: analysis.receipt.instruction || DEFAULT_GOAL,
        request: text,
        createdAt: at,
        updatedAt: at,
        state: 'queued',
        input: null,
        versions: [],
        constraints: [],
        question: null,
        audit: [],
        events: [{ at, text: '从主对话接下工作，等待执行' }],
        runIds: [],
      }
      items.push(created)
      item = created
      itemId = created.id
    }
    if (!item || !itemId) return null
    if (kind === 'answer') {
      const openQuestion = item.question
      if (!openQuestion || (questionId && openQuestion.id !== questionId)) {
        const userId = mk('m')
        messages.push({ id: userId, role: 'user', at, text, itemId, requestId })
        const noticeText = '这个问题已经处理过（或已被新的问题替代），这条补充不再生成新版本。'
        const noticeId = mk('m')
        messages.push({ id: noticeId, role: 'agent', at, kind: 'text', itemId, text: noticeText })
        counters.userMessages += 1
        requests[requestId] = { messageId: noticeId, payloadHash, at, outcome: 'notice' }
        return {
          next: { ...state, seq, messages, counters, requests },
          outcome: {
            ok: true,
            notice: true,
            itemId,
            messageId: noticeId,
            terminal: { type: 'notice', message: noticeText },
          },
          pump: false,
        }
      }
    }
    if (kind !== 'start' && kind !== 'answer' && !item.versions.length && !item.question) {
      // A suggestion before any deliverable: keep the item, the run will wait for a version.
    }

    const executor = this.serviceUrl ? ('service' as const) : ('local' as const)
    const steps = newSteps(kind, executor === 'service')
    const order = runs.reduce((max, run) => Math.max(max, run.order), 0) + 1
    const runId = `run-${mk('r').slice(2)}`
    const progressMessageId = mk('m')
    const ahead = runs.filter(
      (run) =>
        run.itemId === itemId &&
        (run.status === 'queued' || run.status === 'running') &&
        run.order < order,
    ).length
    const userMessage: ChatMessage = { id: mk('m'), role: 'user', at, text, itemId, requestId, runId }
    messages.push(userMessage)
    const run: RunRecord = {
      id: runId,
      requestId,
      kind,
      itemId,
      text,
      at,
      order,
      status: 'queued',
      steps,
      stepIndex: 0,
      baseVersion: item.versions.length,
      workerId,
      workerName,
      questionId,
      attempt: input.retryOf ? (runs.find((entry) => entry.id === input.retryOf)?.attempt ?? 1) + 1 : 1,
      retryOf: input.retryOf,
      payloadHash,
      progressMessageId,
      runtimeVersion: RUN_RUNTIME_VERSION,
      executor,
      ...(executor === 'service' && this.serviceUrl ? { serviceUrl: this.serviceUrl } : {}),
    }
    messages.push({
      id: progressMessageId,
      role: 'agent',
      at,
      kind: 'progress',
      itemId,
      runId,
      title: ackTitle(kind, input.retryOf ? run.attempt : 0),
      steps,
      workers: [],
      status: 'queued',
      note:
        executor === 'service'
          ? '已接单，等待本机 Worker'
          : ahead
            ? `已接单，排在同事项第 ${ahead + 1} 位`
            : '已接单，等待执行',
      version: null,
    })
    runs.push(run)
    requests[requestId] = { runId, payloadHash, at, outcome: 'run' }
    counters.userMessages += 1
    const nextItem: WorkItem = {
      ...item,
      runIds: [...item.runIds, runId],
      updatedAt: at,
      state: 'queued',
      ...(executor === 'service' && (kind === 'start' || kind === 'answer')
        ? { input: { text, receipt: parseInput(text, at).receipt } }
        : {}),
      events: [...item.events, { at, text: `接单 ${runId}（${kindLabel(kind)}）` }],
    }
    return {
      next: {
        ...state,
        seq,
        messages,
        items: replaceItem(items, nextItem),
        runs,
        requests,
        counters,
      },
      outcome: { ok: true, runId, itemId, status: 'queued' },
      pump: executor === 'local',
    }
  }

  private async claim(): Promise<RunContext | null> {
    return this.transact((state) => {
      const nowMs = Date.now()
      const ordered = [...state.runs].sort((a, b) => a.order - b.order)
      const resumable = ordered.find(
        (run) =>
          run.executor !== 'service' &&
          run.executor !== 'act' &&
          run.status === 'running' &&
          (run.owner === this.tabId || run.paused || !run.owner || (run.leaseUntil ?? 0) < nowMs),
      )
      const queued = ordered.find((run) => {
        if (run.executor === 'service' || run.executor === 'act') return false
        if (run.status !== 'queued') return false
        const earlier = state.runs.some(
          (other) =>
            other.itemId === run.itemId &&
            other.order < run.order &&
            (other.status === 'queued' || other.status === 'running'),
        )
        if (earlier) return false
        const item = itemFor(state, run.itemId)
        if (!item) return false
        if (run.kind === 'start' || run.kind === 'answer') return true
        return item.versions.length > 0
      })
      const run = resumable ?? queued
      if (!run) return null
      const item = itemFor(state, run.itemId)
      if (!item) return null
      const resumed = run.stepIndex > 0 && (run.paused || (run.owner !== undefined && run.owner !== this.tabId))
      const nextRun: RunRecord = {
        ...run,
        status: 'running',
        owner: this.tabId,
        leaseUntil: nowMs + this.leaseMs,
        paused: false,
        resumedFrom: resumed ? run.stepIndex : run.resumedFrom,
      }
      const runs = state.runs.map((entry) => (entry.id === run.id ? nextRun : entry))
      const messages = state.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === run.id
          ? {
              ...message,
              status: 'running' as const,
              note: resumed ? `已恢复：从第 ${run.stepIndex + 1} 步继续` : undefined,
            }
          : message,
      )
      const items = replaceItem(state.items, {
        ...item,
        state: 'running',
        updatedAt: this.at(),
      })
      return {
        next: { ...state, runs, messages, items },
        result: {
          run: clone(nextRun),
          item: clone(item),
          counters: itemAudit(state, item.id),
          previous: item.versions.at(-1) ?? null,
        },
      }
    })
  }

  private async execute(context: RunContext): Promise<void> {
    const { run } = context
    let work: RunWork = run.work ?? {}
    if (run.pendingTerminal) {
      // The step that decided the terminal already committed; a reload must land on it, not re-run later steps.
      await this.finish(context, work, planFromIntent(run.pendingTerminal))
      return
    }
    let steps = run.steps
    for (let index = run.stepIndex; index < run.steps.length; index += 1) {
      if (this.disposed || this.halted) return
      let outcome: StepOutcome
      try {
        outcome = await this.runStep(context, work, steps[index].id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await this.finishFailure(context, {
          type: 'failed',
          code: 'E_EXEC_FAILED',
          message,
          hint: '这不是材料问题：原始材料仍在事项里。可直接重试，或先补一句更具体的要求。',
        })
        return
      }
      work = outcome.work
      const terminalIntent: TerminalIntent | undefined = outcome.terminal
        ? intentFromPlan(outcome.terminal)
        : index === run.steps.length - 1
          ? { type: 'delivered' }
          : undefined
      const committed = await this.commitStep(context, index, work, outcome.detail, terminalIntent)
      if (!committed) return
      steps = steps.map((step, i) =>
        i === index ? { ...step, detail: outcome.detail, status: 'done', at: this.at() } : step,
      )
      if (this.manualGate) {
        await this.waitGate({ runId: run.id, stepIndex: index, step: steps[index], kind: run.kind })
      } else if (this.paceMs > 0) {
        await sleep(this.paceMs)
      } else {
        await sleep(0)
      }
      if (this.disposed || this.halted) return
      if (terminalIntent) {
        await this.finish(context, work, planFromIntent(terminalIntent))
        return
      }
    }
    if (!run.steps.length) await this.finish(context, work, { type: 'delivered' })
  }

  private waitGate(info: RunProgress): Promise<void> {
    this.gateInfo = info
    return new Promise<void>((resolve) => {
      this.gateWaiter = resolve
    })
  }

  private async runStep(context: RunContext, work: RunWork, stepId: string): Promise<StepOutcome> {
    if (
      this.faultStep &&
      this.faultRemaining > 0 &&
      stepId === this.faultStep
    ) {
      this.faultRemaining -= 1
      throw new Error('测试注入的执行失败（真实步骤边界）')
    }
    const at = this.at()
    const kind = context.run.kind
    if (stepId === 'read') {
      const material = context.run.text
      const parsed = parseInput(material, at)
      const issues: string[] = []
      if (parsed.missing) issues.push('这条消息只有要求，没有可整理的反馈正文。')
      else if (parsed.receipt.chars < 40) issues.push(`反馈正文只有 ${parsed.receipt.chars} 字，不足以判断问题和影响。`)
      const nextWork: RunWork = {
        ...work,
        material,
        receipt: parsed.receipt,
        entries: parsed.entries,
        ignored: parsed.ignored,
        missing: parsed.missing,
        issues,
      }
      return {
        work: nextWork,
        detail: `${parsed.receipt.chars} 字 · ${parsed.receipt.lines} 行 · 摘要 ${parsed.receipt.digest}`,
        terminal: issues.length
          ? { type: 'question', reason: parsed.missing ? 'material_missing' : 'unparsable' }
          : undefined,
      }
    }
    if (stepId === 'split') {
      const entries = work.entries ?? []
      return {
        work: { ...work, entries },
        detail: `${entries.length} 条${work.ignored?.length ? `（忽略 ${work.ignored.length} 条无实质内容）` : ''}`,
      }
    }
    if (stepId === 'analyze') {
      const material = work.material ?? context.item.input?.text ?? ''
      const analysis = analyzeInput(material, at)
      const nextWork: RunWork = {
        ...work,
        findings: analysis.findings,
        rawFindings: analysis.rawFindings,
        mergedCount: analysis.mergedCount,
        workers: analysis.workers,
        selfCheck: analysis.selfCheck,
        issues: analysis.issues,
        missing: analysis.missing,
        pipelineSteps: analysis.steps,
        title: makeTitle(analysis),
      }
      return {
        work: nextWork,
        detail: `${analysis.findings.length} 个问题 · 合并 ${analysis.mergedCount} 条${analysis.issues.length ? ' · 材料不足' : ''}`,
        terminal: analysis.issues.length
          ? { type: 'question', reason: analysis.missing ? 'material_missing' : 'unparsable' }
          : undefined,
      }
    }
    if (stepId === 'apply') {
      const material = context.item.input?.text ?? ''
      const analysis = analyzeInput(material, at)
      const workerName = context.run.workerName
      const incoming = parseConstraints(
        context.run.text,
        at,
        kind === 'worker_constraint' ? 'worker' : 'suggestion',
        workerName,
      )
      const actionable = incoming.filter((constraint) => constraint.kind !== 'note')
      if (kind === 'worker_constraint') {
        const worker = workerSnapshot(context.item).find((entry) => entry.id === context.run.workerId)
        if (!worker) {
          return {
            work,
            detail: '目标 Worker 不在最新快照里',
            terminal: {
              type: 'failed',
              code: 'E_WORKER_MISSING',
              message: '这个 Worker 不在当前事项的最新执行快照里，约束没有应用。',
              hint: '先打开事项确认最新分工，再从对应 Worker 重新补充。',
            },
          }
        }
      }
      if (!actionable.length) {
        return {
          work,
          detail: '没有可执行的要求',
          terminal: { type: 'question', reason: 'ambiguous_constraint', workerId: context.run.workerId },
        }
      }
      const constraints = mergeConstraints(context.item.constraints, incoming)
      const rules = rulesFrom(constraints)
      const nextWork: RunWork = {
        ...work,
        findings: analysis.findings,
        rawFindings: analysis.rawFindings,
        mergedCount: analysis.mergedCount,
        workers: analysis.workers,
        selfCheck: analysis.selfCheck,
        issues: analysis.issues,
        missing: analysis.missing,
        pipelineSteps: analysis.steps,
        receipt: analysis.receipt,
        entries: analysis.entries,
        ignored: analysis.ignored,
        constraints,
        rules,
      }
      const previous = context.item.versions.at(-1)
      if (previous && sameRules(previous.rules, rules) && !sourceIsNewer(incoming, previous)) {
        return {
          work: nextWork,
          detail: '要求已经生效',
          terminal: {
            type: 'notice',
            message: `这条要求上一版（v${previous.version}）已经生效：${incoming.map((constraint) => constraint.effect).join('；')}。没有重复生成新版本。`,
          },
        }
      }
      return {
        work: nextWork,
        detail: `${actionable.length} 条要求 · 累计 ${constraints.length} 条`,
      }
    }
    if (stepId === 'select') {
      const analysis = analysisFromWork(work, work.receipt ?? context.item.input?.receipt ?? emptyReceipt())
      const rules = work.rules ?? rulesFrom(context.item.constraints)
      const selection = selectFindings(analysis, rules)
      if (selection.included.length === 0 && analysis.findings.length > 0) {
        return {
          work: { ...work, rules, included: [], excluded: selection.excluded },
          detail: '没有符合当前要求的问题',
          terminal: {
            type: 'notice',
            message: '当前要求下没有符合条件的问题，因此没有生成新版本；上一版仍然保留。可以换一个更宽的条件，或直接说要改哪一条。',
          },
        }
      }
      return {
        work: { ...work, rules, included: selection.included, excluded: selection.excluded },
        detail: `收录 ${selection.included.length}/${analysis.findings.length} 条 · ${orderLabel(rules)}`,
      }
    }
    if (stepId === 'render') {
      const receipt = work.receipt ?? context.item.input?.receipt ?? emptyReceipt()
      const constraints = work.constraints ?? context.item.constraints
      const rules = work.rules ?? rulesFrom(constraints)
      const included = work.included ?? []
      const excluded = work.excluded ?? []
      const title = work.title ?? context.item.title
      const versionNumber = context.item.versions.length + 1
      const origin = kind === 'worker_constraint' ? 'worker' : kind === 'suggestion' ? 'suggestion' : 'initial'
      const deliverable = createDeliverable({
        itemId: context.item.id,
        title,
        goal: context.item.goal,
        version: versionNumber,
        at,
        origin,
        sourceLabel:
          kind === 'answer' ? '主对话补充的试用反馈' : '主对话粘贴的试用反馈',
        executor: { type: 'local', id: 'browser-rule-engine', version: 'r1', algorithm: ALGORITHM_ID },
        constraints,
        rules,
        included,
        excluded,
        totalFindings: work.findings?.length ?? 0,
        totalEntries: work.entries?.length ?? 0,
        mergedCount: work.mergedCount ?? 0,
        receipt,
        steps: work.pipelineSteps ?? [],
        workers: work.workers ?? [],
        selfCheck: work.selfCheck ?? emptySelfCheck(),
        ignored: work.ignored ?? [],
        previous: context.previous,
        counters: context.counters,
      })
      return {
        work: { ...work, deliverable, title },
        detail: `清单 ${included.length} 条 · 版本 v${versionNumber} · ${orderLabel(rules)}`,
      }
    }
    if (stepId === 'verify') {
      const selfCheck = work.selfCheck
      const deliverable = work.deliverable
      if (!deliverable) {
        return {
          work,
          detail: '没有生成清单',
          terminal: {
            type: 'failed',
            code: 'E_NO_DELIVERABLE',
            message: '执行到校验时没有生成清单。',
            hint: '原始材料仍在事项里，可重试；若重复失败请补一句更具体的要求。',
          },
        }
      }
      if (deliverable.included.length === 0) {
        return {
          work,
          detail: '清单为空，不生成新版本',
          terminal: {
            type: 'notice',
            message: '这次要求没有留下任何条目，因此没有生成新版本；上一版仍然保留。',
          },
        }
      }
      const quotesOk = selfCheck ? selfCheck.quotesOk === selfCheck.quotesChecked : true
      if (!quotesOk) {
        return {
          work,
          detail: '引用回查未通过',
          terminal: {
            type: 'failed',
            code: 'E_QUOTE_CHECK',
            message: `引用回查未通过：${selfCheck?.quotesOk ?? 0}/${selfCheck?.quotesChecked ?? 0}。`,
            hint: '没有把引用对回原文的成果不交付；原始材料保留，可重试。',
          },
        }
      }
      return {
        work,
        detail: `引用 ${selfCheck?.quotesOk ?? 0}/${selfCheck?.quotesChecked ?? 0} · 排序与覆盖通过`,
      }
    }
    return { work, detail: `未知步骤 ${stepId}` }
  }

  private async commitStep(
    context: RunContext,
    index: number,
    work: RunWork,
    detail: string,
    pendingTerminal?: TerminalIntent,
  ): Promise<boolean> {
    const result = await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === context.run.id)
      if (!run || run.status !== 'running' || run.owner !== this.tabId) return null
      const item = itemFor(state, run.itemId)
      if (!item) return null
      const at = this.at()
      const steps = fillStep(run.steps, index, detail, at)
      const nextRun: RunRecord = {
        ...run,
        steps,
        stepIndex: Math.max(run.stepIndex, index + 1),
        work,
        leaseUntil: Date.now() + this.leaseMs,
        paused: false,
        pendingTerminal: pendingTerminal ?? run.pendingTerminal,
      }
      const messages = state.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === run.id
          ? {
              ...message,
              steps,
              status: 'running' as const,
              note: run.resumedFrom !== undefined && run.resumedFrom > 0
                ? `已恢复：从第 ${run.resumedFrom + 1} 步继续`
                : `执行中 · 第 ${index + 1}/${steps.length} 步`,
              workers: (work.workers ?? []).map((worker) => ({
                id: worker.id,
                name: worker.name,
                duty: worker.duty,
                summary: worker.summary,
              })),
            }
          : message,
      )
      const items = replaceItem(state.items, {
        ...item,
        state: 'running',
        workersSnapshot: work.workers ?? item.workersSnapshot,
        updatedAt: at,
      })
      return { next: { ...state, runs: state.runs.map((entry) => (entry.id === run.id ? nextRun : entry)), messages, items }, result: true }
    })
    return result === true
  }

  private async finish(context: RunContext, work: RunWork, plan: TerminalPlan): Promise<void> {
    if (plan.type === 'delivered') {
      await this.finishDelivered(context, work)
      this.dispatchQueuedForItem(context.run.itemId)
      return
    }
    if (plan.type === 'question') {
      await this.finishQuestion(context, work, plan)
      this.dispatchQueuedForItem(context.run.itemId)
      return
    }
    if (plan.type === 'failed') {
      await this.finishFailure(context, plan)
      this.dispatchQueuedForItem(context.run.itemId)
      return
    }
    await this.finishNotice(context, plan.message)
    this.dispatchQueuedForItem(context.run.itemId)
  }

  private async finishDelivered(context: RunContext, work: RunWork): Promise<void> {
    await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === context.run.id)
      if (!run || run.status !== 'running' || run.owner !== this.tabId) return null
      const item = itemFor(state, run.itemId)
      if (!item || !work.deliverable) return null
      const at = this.at()
      const versionNumber = item.versions.length + 1
      const draft = work.deliverable
      // Always rebuild with the current audit counters so the exported file matches delivery time.
      const deliverable = createDeliverable({
        itemId: item.id,
        title: work.title ?? item.title,
        goal: item.goal,
        version: versionNumber,
        at,
        origin: draft.origin,
        sourceLabel: draft.sourceLabel,
        executor: draft.executor ?? { type: 'local', id: 'browser-rule-engine', version: 'r1', algorithm: ALGORITHM_ID },
        constraints: draft.constraints,
        rules: draft.rules,
        included: draft.included,
        excluded: draft.excluded,
        totalFindings: draft.totalFindings,
        totalEntries: draft.totalEntries,
        mergedCount: draft.mergedCount,
        receipt: draft.receipt,
        steps: draft.steps,
        workers: draft.workers,
        selfCheck: draft.selfCheck,
        ignored: work.ignored ?? [],
        previous: item.versions.at(-1) ?? null,
        counters: itemAudit(state, item.id),
      })
      const nextItem: WorkItem = {
        ...item,
        title: item.versions.length ? item.title : work.title ?? item.title,
        input: work.material ? { text: work.material, receipt: work.receipt ?? deliverable.receipt } : item.input,
        versions: [...item.versions, deliverable],
        constraints: deliverable.constraints,
        question: null,
        state: 'delivered',
        workersSnapshot: deliverable.workers,
        updatedAt: at,
        events: [
          ...item.events,
          {
            at,
            text:
              run.kind === 'suggestion'
                ? `按主对话建议重跑同一事项，交付 v${versionNumber}`
                : run.kind === 'worker_constraint'
                  ? `按 Worker 约束重跑同一事项，交付 v${versionNumber}`
                  : `本地规则完成 ${deliverable.steps.length} 个步骤，交付 v${versionNumber}`,
          },
        ],
      }
      const nextRun: RunRecord = {
        ...run,
        status: 'delivered',
        stepIndex: run.steps.length,
        steps: run.steps.map((step) => ({ ...step, status: 'done' as const })),
        terminal: { type: 'delivered', version: versionNumber },
        pendingTerminal: undefined,
        work: undefined,
        owner: undefined,
        leaseUntil: 0,
        paused: false,
        failure: undefined,
      }
      const messages = state.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === run.id
          ? {
              ...message,
              steps: nextRun.steps,
              status: 'delivered' as const,
              note: `已交付 v${versionNumber}`,
              version: versionNumber,
            }
          : message,
      )
      const deliveryId = `m-${(state.seq + 1).toString(36)}`
      messages.push({
        id: deliveryId,
        role: 'agent',
        at,
        kind: 'delivery',
        itemId: item.id,
        version: versionNumber,
        origin: deliverable.origin,
        executor: deliverable.executor,
        summary: `清单 ${deliverable.included.length} 条 · 合并 ${deliverable.mergedCount} 条重复 · 引用回查 ${deliverable.selfCheck.quotesOk}/${deliverable.selfCheck.quotesChecked}`,
        change: deliverable.change,
        constraints: deliverable.constraints.filter((constraint) => constraint.kind !== 'note'),
      })
      return {
        next: {
          ...state,
          seq: state.seq + 2,
          items: replaceItem(state.items, nextItem),
          runs: state.runs.map((entry) => (entry.id === run.id ? nextRun : entry)),
          messages,
        },
        result: null,
      }
    })
  }

  private async finishQuestion(
    context: RunContext,
    work: RunWork,
    plan: Extract<TerminalPlan, { type: 'question' }>,
  ): Promise<void> {
    await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === context.run.id)
      if (!run || run.status !== 'running' || run.owner !== this.tabId) return null
      const item = itemFor(state, run.itemId)
      if (!item) return null
      const at = this.at()
      const questionId = `q-${(state.seq + 1).toString(36)}`
      const question = questionFor(questionId, plan.reason, {
        chars: work.receipt?.chars,
        workerId: plan.workerId,
      })
      const nextItem: WorkItem = {
        ...item,
        state: 'needs_input',
        question,
        input:
          work.material &&
          work.receipt &&
          !work.missing &&
          (work.receipt.entries ?? 0) > 0
            ? { text: work.material, receipt: work.receipt }
            : item.input,
        updatedAt: at,
        events: [...item.events, { at, text: `等待补充：${plan.reason}` }],
      }
      const nextRun: RunRecord = {
        ...run,
        status: 'question',
        terminal: { type: 'question', questionId },
        pendingTerminal: undefined,
        work: undefined,
        owner: undefined,
        leaseUntil: 0,
        paused: false,
      }
      const messages = state.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === run.id
          ? {
              ...message,
              status: 'question' as const,
              note: '等待你补充材料或回答',
              steps: run.steps,
            }
          : message,
      )
      messages.push({
        id: `m-${(state.seq + 2).toString(36)}`,
        role: 'agent',
        at,
        kind: 'question',
        itemId: item.id,
        questionId,
        text: question.text,
        why: question.why,
        answerHint: question.answerHint,
        example: question.example,
      })
      return {
        next: {
          ...state,
          seq: state.seq + 3,
          items: replaceItem(state.items, nextItem),
          runs: state.runs.map((entry) => (entry.id === run.id ? nextRun : entry)),
          messages,
        },
        result: null,
      }
    })
  }

  private async finishFailure(context: RunContext, plan: Extract<TerminalPlan, { type: 'failed' }>): Promise<void> {
    await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === context.run.id)
      if (!run || run.status !== 'running' || run.owner !== this.tabId) return null
      const item = itemFor(state, run.itemId)
      if (!item) return null
      const at = this.at()
      const failure = { code: plan.code, message: plan.message, hint: plan.hint, at }
      const nextRun: RunRecord = {
        ...run,
        status: 'failed',
        failure,
        terminal: { type: 'failed', code: plan.code, message: plan.message },
        pendingTerminal: undefined,
        work: undefined,
        owner: undefined,
        leaseUntil: 0,
        paused: false,
      }
      const nextItem: WorkItem = {
        ...item,
        state: item.versions.length ? 'delivered' : 'failed',
        updatedAt: at,
        events: [...item.events, { at, text: `运行失败：${plan.code}` }],
      }
      const messages = state.messages.map((message) =>
        message.role === 'agent' && message.kind === 'progress' && message.runId === run.id
          ? { ...message, status: 'failed' as const, note: `失败：${plan.code}`, steps: run.steps }
          : message,
      )
      messages.push({
        id: `m-${(state.seq + 2).toString(36)}`,
        role: 'agent',
        at,
        kind: 'failure',
        itemId: item.id,
        runId: run.id,
        code: plan.code,
        message: plan.message,
        hint: plan.hint,
      })
      return {
        next: {
          ...state,
          seq: state.seq + 3,
          items: replaceItem(state.items, nextItem),
          runs: state.runs.map((entry) => (entry.id === run.id ? nextRun : entry)),
          messages,
        },
        result: null,
      }
    })
  }

  private async finishNotice(context: RunContext, message: string): Promise<void> {
    await this.transact((state) => {
      const run = state.runs.find((entry) => entry.id === context.run.id)
      if (!run || run.status !== 'running' || run.owner !== this.tabId) return null
      const item = itemFor(state, run.itemId)
      if (!item) return null
      const at = this.at()
      const nextRun: RunRecord = {
        ...run,
        status: 'delivered',
        stepIndex: run.stepIndex,
        steps: run.steps,
        terminal: { type: 'notice', message },
        pendingTerminal: undefined,
        work: undefined,
        owner: undefined,
        leaseUntil: 0,
        paused: false,
      }
      const messages = state.messages.map((entry) =>
        entry.role === 'agent' && entry.kind === 'progress' && entry.runId === run.id
          ? { ...entry, status: 'delivered' as const, note: '没有生成新版本', steps: nextRun.steps }
          : entry,
      )
      messages.push({
        id: `m-${(state.seq + 1).toString(36)}`,
        role: 'agent',
        at,
        kind: 'text',
        itemId: run.itemId,
        text: message,
      })
      return {
        next: {
          ...state,
          seq: state.seq + 2,
          items: replaceItem(state.items, { ...item, state: itemStateFor(item, false, false), question: null, updatedAt: at }),
          runs: state.runs.map((entry) => (entry.id === run.id ? nextRun : entry)),
          messages,
        },
        result: null,
      }
    })
  }
}

function emptyReceipt(): InputReceipt {
  return { digest: 'unknown', chars: 0, lines: 0, entries: 0, instruction: '', excerpt: '', at: '' }
}

function remoteTitle(payload: ServiceVersionPayload): string {
  const first = payload.included[0]
  if (!first) return '试用反馈改进清单'
  const text = first.problem.length > 16 ? `${first.problem.slice(0, 15)}…` : first.problem
  return `试用反馈改进清单 · ${first.category} · ${text}`
}

function guidanceReceiptText(run: RunRecord, version?: number): string {
  const guidance = run.guidance
  if (!guidance) return ''
  const received = guidance.receivedAt?.slice(11, 19) ?? '—'
  const applied = guidance.appliedAt?.slice(11, 19) ?? '—'
  const effect = guidance.effect ?? '已采用'
  if (version) return `运行中指导：收到 ${received} · 已采用 ${applied} · ${effect}；已进入 v${version}`
  if (run.terminal) return `运行中指导：收到 ${received} · 已采用 ${applied} · ${effect}；本次运行已结束，未生成新版本`
  return `运行中指导：收到 ${received} · 已采用 ${applied} · ${effect}；正在生成本次交付`
}

function orderLabel(rules: SelectionRules): string {
  return rules.order === 'impact' ? '影响分从高到低' : rules.order === 'category' ? '按类别分组' : '原文顺序'
}

function sourceIsNewer(incoming: AppliedConstraint[], previous: Deliverable): boolean {
  return incoming.some(
    (constraint) =>
      constraint.kind !== 'note' &&
      !previous.constraints.some(
        (old) => old.kind === constraint.kind && old.effect === constraint.effect && old.text === constraint.text,
      ),
  )
}

function kindLabel(kind: RunKind): string {
  return kind === 'start'
    ? '整理试用反馈'
    : kind === 'answer'
      ? '补充材料'
      : kind === 'worker_constraint'
        ? 'Worker 约束'
        : '主对话建议'
}

function ackTitle(kind: RunKind, attempt: number): string {
  const base =
    kind === 'start'
      ? '已接单：把反馈整理成改进清单'
      : kind === 'answer'
        ? '已接单：补充材料，继续同一事项'
        : kind === 'worker_constraint'
          ? '已接单：把约束交给 Worker，重跑同一事项'
          : '已接单：把建议应用到同一事项'
  return attempt > 1 ? `${base}（第 ${attempt} 次尝试）` : base
}

export function progressAnswer(state: SpaceState): string {
  const latestRun = [...state.runs].sort((a, b) => b.order - a.order)[0]
  const item = latestRun
    ? itemFor(state, latestRun.itemId)
    : [...state.items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  if (!item) return '现在还没有进行中的事项。把试用反馈原文贴进来，我就能开始。'
  const run = latestRun
  if (run && (run.status === 'queued' || run.status === 'running')) {
    const step = run.steps[Math.min(run.stepIndex, run.steps.length - 1)]
    return `事项 ${item.id}「${item.title}」正在执行「${kindLabel(run.kind)}」：${run.status === 'queued' ? '已接单，排队中' : `第 ${run.stepIndex + 1}/${run.steps.length} 步 · ${step?.label ?? ''}`}。可以离开，回来会接着看。`
  }
  const current = item.versions.at(-1)
  if (!current) {
    return `事项 ${item.id} 还在等材料：${item.question?.text ?? '没有可执行的内容。'}`
  }
  const constraints = current.constraints.length ? `本次采用 ${current.constraints.length} 条要求` : '没有额外要求'
  return `事项 ${item.id}「${item.title}」已完成 v${current.version}：清单 ${current.included.length} 条，${constraints}；上一版保留在成果里。${item.question ? `还有一件事需要你回：${item.question.text}` : '没有需要你决定的问题。'}`
}

export function itemStateLabel(state: ItemState): string {
  switch (state) {
    case 'queued':
      return '已接单'
    case 'running':
      return '执行中'
    case 'needs_input':
      return '等待补充'
    case 'delivered':
      return '已交付'
    case 'failed':
      return '失败'
  }
}

export function latestRunFor(state: SpaceState, itemId: string): RunRecord | undefined {
  return [...state.runs].filter((run) => run.itemId === itemId).sort((a, b) => b.order - a.order)[0]
}

export function workersForItem(item: WorkItem): WorkerResult[] {
  return workerSnapshot(item)
}

export function runStepProgress(run: RunRecord): string {
  return `${Math.min(run.stepIndex, run.steps.length)}/${run.steps.length}`
}
