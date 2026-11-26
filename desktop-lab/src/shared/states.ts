import type { DeliveryState, TaskState, TaskSummary } from './dto'

export interface TaskStateMeta {
  label: string
  shortLabel: string
  icon: string
  tone: 'active' | 'waiting' | 'danger' | 'warning' | 'review' | 'adopted'
  description: string
}

export const TASK_STATE_META: Record<TaskState, TaskStateMeta> = {
  running: {
    label: '运行中',
    shortLabel: '运行',
    icon: '●',
    tone: 'active',
    description: 'Worker 正在执行当前轮次；界面断开不会停止已启动任务。',
  },
  waiting_answer: {
    label: '等待回答',
    shortLabel: '等待人',
    icon: '?',
    tone: 'waiting',
    description: '有一个必答问题阻塞当前任务；回答会先登记为入站事件。',
  },
  unknown: {
    label: 'UNKNOWN · 待对账',
    shortLabel: '未知',
    icon: '!',
    tone: 'danger',
    description: '运行状态无法确认，不推断成功或失败，必须由新对账事实转移。',
  },
  candidate_check_failed: {
    label: '候选检查失败',
    shortLabel: '检查失败',
    icon: '×',
    tone: 'danger',
    description: '机械检查未通过；候选不可进入人工审阅，也不能被采纳。',
  },
  pending_review: {
    label: '待人工审阅',
    shortLabel: '待审阅',
    icon: '◐',
    tone: 'review',
    description: '机械检查已通过，等待按冻结 rubric 填写人工审阅意见。',
  },
  adopted_finalizing: {
    label: '已采纳 · 收尾中',
    shortLabel: '收尾',
    icon: '✓',
    tone: 'adopted',
    description: '已记录采纳，但仍有在途 Job、未归属输入或投影缺口，因此不能关闭。',
  },
}

export const TASK_STATE_ORDER: TaskState[] = [
  'running',
  'waiting_answer',
  'unknown',
  'candidate_check_failed',
  'pending_review',
  'adopted_finalizing',
]

export type TaskFilterId = 'all' | 'attention' | 'running' | 'waiting' | 'blocked' | 'closed'

export interface TaskFilterDef {
  id: TaskFilterId
  label: string
  title: string
}

export const TASK_FILTERS: TaskFilterDef[] = [
  { id: 'all', label: '全部任务', title: '显示全部演示任务' },
  { id: 'attention', label: '需要我处理', title: '等待回答、待审阅、UNKNOWN 或阻塞收尾' },
  { id: 'running', label: '运行中', title: 'Worker 正在执行的演示任务' },
  { id: 'waiting', label: '等待人', title: '等待回答或人工审阅' },
  { id: 'blocked', label: '阻塞', title: 'UNKNOWN、检查失败或关闭被阻塞' },
  { id: 'closed', label: '已关闭', title: 'G0 夹具没有已关闭任务' },
]

export function isBlockedTask(task: Pick<TaskSummary, 'state' | 'blockingCount'>): boolean {
  return (
    task.blockingCount > 0 ||
    task.state === 'unknown' ||
    task.state === 'candidate_check_failed' ||
    task.state === 'adopted_finalizing'
  )
}

export function isWaitingTask(task: Pick<TaskSummary, 'state'>): boolean {
  return task.state === 'waiting_answer' || task.state === 'pending_review'
}

export function matchesFilter(task: TaskSummary, filter: TaskFilterId): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'attention':
      return task.needsAttention
    case 'running':
      return task.state === 'running'
    case 'waiting':
      return isWaitingTask(task)
    case 'blocked':
      return isBlockedTask(task)
    case 'closed':
      return false
    default:
      return true
  }
}

export function matchesSearch(task: TaskSummary, query: string): boolean {
  const q = query.trim().toLocaleLowerCase('zh-CN')
  if (!q) return true
  return [task.title, task.goal, task.project, task.id, task.attentionLabel ?? '']
    .join(' ')
    .toLocaleLowerCase('zh-CN')
    .includes(q)
}

export function countFilters(tasks: TaskSummary[]): Record<TaskFilterId, number> {
  return {
    all: tasks.length,
    attention: tasks.filter((task) => matchesFilter(task, 'attention')).length,
    running: tasks.filter((task) => matchesFilter(task, 'running')).length,
    waiting: tasks.filter((task) => matchesFilter(task, 'waiting')).length,
    blocked: tasks.filter((task) => matchesFilter(task, 'blocked')).length,
    closed: 0,
  }
}

const DELIVERY_LABELS: Record<DeliveryState, string> = {
  registered_demo: '已登记（演示）',
  pending: '待投递',
  dispatching: '投递中',
  queued: 'Pi 队列已接受',
  observed: '已纳入本轮',
  settled: '已采纳',
  failed: '投递失败',
  ambiguous: '投递不确定',
}

export function deliveryLabel(state: DeliveryState): string {
  return DELIVERY_LABELS[state]
}

export function stateMeta(state: TaskState): TaskStateMeta {
  return TASK_STATE_META[state]
}

export function formatTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Shanghai',
    }).format(new Date(iso))
  } catch {
    return '--:--'
  }
}

export function formatDateTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Shanghai',
    }).format(new Date(iso))
  } catch {
    return iso
  }
}

export function formatTokens(value: number): string {
  if (value >= 1000) {
    const k = value / 1000
    return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`
  }
  return String(value)
}

export function shortDigest(digest: string): string {
  if (digest.length <= 18) return digest
  return `${digest.slice(0, 10)}…${digest.slice(-4)}`
}

export function actorLabel(actor: string): string {
  switch (actor) {
    case 'user':
      return '你'
    case 'router':
      return 'Router'
    case 'worker':
      return 'Worker'
    case 'reviewer':
      return 'Reviewer'
    default:
      return '系统'
  }
}
