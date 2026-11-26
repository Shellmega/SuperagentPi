import { diffVersions, renderMarkdown } from './engine'
import type {
  AppliedConstraint,
  Counters,
  Deliverable,
  Finding,
  IgnoredEntry,
  InputReceipt,
  PipelineStep,
  SelectionRules,
  SelfCheck,
  WorkerResult,
} from './types'

export interface DeliverableArgs {
  itemId: string
  title: string
  goal: string
  version: number
  at: string
  origin: Deliverable['origin']
  sourceLabel: string
  guidance?: Deliverable['guidance']
  executor?: Deliverable['executor']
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
  ignored: IgnoredEntry[]
  previous: Deliverable | null
  counters: Counters
}

/** Builds a deliverable version from already-computed run work. */
export function createDeliverable(args: DeliverableArgs): Deliverable {
  const orderLabel =
    args.rules.order === 'impact' ? '影响分从高到低' : args.rules.order === 'category' ? '按类别分组' : '原文顺序'
  const steps = args.steps.map((step) =>
    step.id === 'build'
      ? {
          ...step,
          detail: `本次交付 ${args.included.length}/${args.totalFindings} 条 · ${orderLabel}${args.rules.limit ? ` · 上限 ${args.rules.limit} 条` : ''}`,
        }
      : step,
  )
  const base: Deliverable = {
    version: args.version,
    at: args.at,
    origin: args.origin,
    sourceLabel: args.sourceLabel,
    guidance: args.guidance,
    executor: args.executor,
    constraints: args.constraints,
    rules: args.rules,
    included: args.included,
    excluded: args.excluded,
    totalFindings: args.totalFindings,
    totalEntries: args.totalEntries,
    mergedCount: args.mergedCount,
    receipt: args.receipt,
    steps,
    workers: args.workers,
    selfCheck: args.selfCheck,
    markdown: '',
    change: null,
  }
  base.change = diffVersions(args.previous, base)
  base.markdown = renderMarkdown({
    itemId: args.itemId,
    title: args.title,
    goal: args.goal,
    version: args.version,
    origin: args.origin,
    sourceLabel: args.sourceLabel,
    originLabel: args.guidance ? `运行中指导进入 v${args.version}` : undefined,
    executorLabel: args.executor
      ? args.executor.type === 'service'
        ? `本机 Worker（${args.executor.id} ${args.executor.version}${args.executor.algorithm ? ` · ${args.executor.algorithm}` : ''}）`
        : '本地规则（desktop-lab 离线规则引擎）'
      : undefined,
    receipt: args.receipt,
    rules: args.rules,
    constraints: args.constraints,
    included: args.included,
    excluded: args.excluded,
    totalFindings: args.totalFindings,
    totalEntries: args.totalEntries,
    mergedCount: args.mergedCount,
    ignored: args.ignored,
    steps,
    workers: args.workers,
    selfCheck: args.selfCheck,
    change: base.change,
    counters: args.counters,
    at: args.at,
  })
  return base
}
