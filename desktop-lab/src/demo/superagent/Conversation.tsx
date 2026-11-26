import { useMemo } from 'react'
import {
  ArrowRightIcon,
  CheckIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  LightningIcon,
  WarningCircleIcon,
  WrenchIcon,
} from '@phosphor-icons/react'
import type { ChatMessage, Deliverable, RunStatus, SpaceState, WorkItem } from './types'
import { ArchiveStatus } from './ArchiveStatus'
import { ActStatus } from './ActStatus'

export function downloadMarkdown(item: WorkItem, version: Deliverable): void {
  const blob = new Blob([version.markdown], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `SuperAgentPi-${item.id}-v${version.version}.md`
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

function AgentLine({ children }: { children: React.ReactNode }) {
  return (
    <div className="sa-agent">
      <span className="sa-avatar" aria-hidden="true">
        S
      </span>
      <div className="sa-agent-body">{children}</div>
    </div>
  )
}

const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  queued: '已接单 · 排队中',
  running: '执行中',
  delivered: '已完成',
  question: '等待补充',
  failed: '失败',
}

export function FindingList({ version }: { version: Deliverable }) {
  return (
    <>
      {version.included.map((finding, index) => (
        <article key={finding.id} className="sa-finding">
          <header>
            <span className="sa-rank">{index + 1}</span>
            <strong>{finding.category}</strong>
            <span className="sa-impact">影响 {finding.impact.toFixed(1)}</span>
            <span className="sa-line">原文第 {finding.evidence.map((evidence) => evidence.line).join('、')} 行</span>
          </header>
          <p className="sa-problem">{finding.problem}</p>
          <blockquote>{finding.evidence[0].quote}</blockquote>
          <p className="sa-action">
            <LightningIcon size={13} /> {finding.action}
          </p>
        </article>
      ))}
    </>
  )
}

export function DeliveryCard({
  item,
  version,
  userMessages,
  serviceMode,
  onOpenItem,
  onRetryArchive,
  retryingArchive,
  archiveError,
}: {
  item: WorkItem
  version: Deliverable
  userMessages: number
  serviceMode: boolean
  onOpenItem: () => void
  onRetryArchive: () => void
  retryingArchive: boolean
  archiveError?: string
}) {
  const flowClicks = item.audit.filter((event) => event.kind === 'flow-click').length
  const workerOpens = item.audit.filter((event) => event.kind === 'worker-open').length
  const orderLabel =
    version.rules.order === 'impact' ? '影响分从高到低' : version.rules.order === 'category' ? '按类别分组' : '按原文顺序'
  return (
    <section className="sa-delivery" data-testid="delivery-card" aria-label={`交付 v${version.version}`}>
      <header>
        <span className="sa-chip sa-chip-solid">
          <FileTextIcon size={13} /> 交付 · v{version.version}
        </span>
        <span className="sa-chip">
          {version.guidance
            ? `运行中指导进入 v${version.version}`
            : version.origin === 'initial'
              ? '首次交付'
              : version.origin === 'worker'
                ? 'Worker 约束修订'
                : '建议修订'}
        </span>
        {version.executor && (
          <span className={`sa-chip ${version.executor.type === 'service' ? 'sa-chip-service' : ''}`} data-testid="delivery-executor">
            {version.executor.type === 'service'
              ? `本机 Worker ${version.executor.version}`
              : '本地规则'}
          </span>
        )}
        <span className="sa-muted">{time(version.at)}</span>
      </header>
      <p className="sa-delivery-summary">
        清单 {version.included.length} 条 · 原文条目 {version.totalEntries} 条 · 合并 {version.mergedCount} 条重复 · 引用回查{' '}
        {version.selfCheck.quotesOk}/{version.selfCheck.quotesChecked} 通过 · 排序：{orderLabel}
      </p>
      <p className="sa-receipt-line">
        输入摘要 <code>{version.receipt.digest}</code> · 首条「{version.receipt.excerpt}」
      </p>
      {version.constraints.filter((constraint) => constraint.kind !== 'note').length > 0 && (
        <ul className="sa-constraints">
          {version.constraints
            .filter((constraint) => constraint.kind !== 'note')
            .map((constraint, index) => (
              <li key={`${constraint.kind}-${index}`}>
                <strong>{constraint.source === 'worker' ? 'Worker 约束' : '你的建议'}</strong>
                <span>
                  「{constraint.text}」→ {constraint.effect}
                </span>
              </li>
            ))}
        </ul>
      )}
      {version.change && (
        <div className="sa-change" data-testid="delivery-change">
          <strong>
            相对 v{version.version - 1}：{version.change.headline}
          </strong>
          <ul>
            {version.change.bullets.map((bullet, index) => (
              <li key={index}>{bullet}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="sa-list" data-testid="delivery-items">
        <FindingList version={version} />
      </div>
      <footer className="sa-actions">
        <button className="sa-primary" onClick={() => downloadMarkdown(item, version)} data-testid="export-markdown">
          <DownloadSimpleIcon size={15} /> 导出 Markdown
        </button>
        <button className="sa-btn" onClick={onOpenItem}>
          打开事项与全部版本 <ArrowRightIcon size={14} />
        </button>
      </footer>
      <p className="sa-audit" data-testid="delivery-audit">
        本事项当前累计：用户消息 {userMessages} · 流程按钮点击 {flowClicks} · Worker 页面打开 {workerOpens}
      </p>
      {version.version === item.versions.at(-1)?.version && (serviceMode || item.archive) && (
        <ArchiveStatus
          item={item}
          serviceMode={serviceMode}
          onRetry={onRetryArchive}
          retrying={retryingArchive}
          failing={archiveError}
        />
      )}
      {item.recoveryCode && (
        <details className="sa-recovery-code" data-testid="recovery-code-details">
          <summary>本机恢复码（空浏览器找回用）</summary>
          <code data-testid="recovery-code-value">{item.recoveryCode}</code>
          <span className="sa-muted">只在本机使用；不要放进截图或交接材料。</span>
        </details>
      )}
    </section>
  )
}

export function ProgressCard({
  message,
  onOpenWorker,
}: {
  message: Extract<ChatMessage, { kind: 'progress' }>
  onOpenWorker: (workerId: string) => void
}) {
  const status = message.status ?? 'delivered'
  const done = message.steps.filter((step) => step.status === 'done').length
  const activeStep = status === 'running' ? message.steps.find((step) => step.status !== 'done') : undefined
  return (
    <section className="sa-progress" data-testid="progress-card" data-run-id={message.runId ?? ''}>
      <div className="sa-progress-head">
        <p className="sa-progress-title">{message.title}</p>
        <span className={`sa-run sa-run-${status}`} data-testid="run-status">
          {RUN_STATUS_LABEL[status]}
          {status === 'running' ? ` · ${done}/${message.steps.length}` : ''}
        </span>
      </div>
      {message.note && <p className="sa-run-note">{message.note}</p>}
      <ol className="sa-steps">
        {message.steps.map((step, index) => (
          <li key={step.id} className={step.status === 'done' ? 'is-done' : step === activeStep ? 'is-active' : ''}>
            <span>{step.status === 'done' ? <CheckIcon size={11} /> : index + 1}</span>
            <strong>{step.label}</strong>
            <em>{step.detail || (step === activeStep ? '正在执行…' : '等待')}</em>
          </li>
        ))}
      </ol>
      {(message.workers ?? []).length > 0 && (
        <div className="sa-workers">
          <span className="sa-muted">执行角色（模拟协作）</span>
          {(message.workers ?? []).map((worker) => (
            <button key={worker.id} className="sa-worker-chip" onClick={() => onOpenWorker(worker.id)}>
              {worker.name} <ArrowRightIcon size={12} />
            </button>
          ))}
        </div>
      )}
      {message.runId && (
        <p className="sa-run-id" title="同一次提交的运行身份">
          run {message.runId}
        </p>
      )}
    </section>
  )
}

export function FailureCard({
  message,
  onRetry,
  retrying,
}: {
  message: Extract<ChatMessage, { kind: 'failure' }>
  onRetry: (runId: string) => void
  retrying: boolean
}) {
  return (
    <section className="sa-failure" data-testid="failure-card" role="alert">
      <header>
        <WarningCircleIcon size={16} />
        <strong>这次执行失败了（{message.code}）</strong>
      </header>
      <p className="sa-failure-message">{message.message}</p>
      <p className="sa-why">{message.hint}</p>
      <div className="sa-actions">
        <button className="sa-btn sa-retry" disabled={retrying} onClick={() => onRetry(message.runId)}>
          <WrenchIcon size={14} /> {retrying ? '正在重试…' : '显式重试'}
        </button>
        <span className="sa-muted">原始材料仍在事项里；重试会记为新运行，原失败保留。</span>
      </div>
    </section>
  )
}

export function QuestionCard({
  message,
  onFill,
}: {
  message: Extract<ChatMessage, { kind: 'question' }>
  onFill: (text: string) => void
}) {
  return (
    <section className="sa-question" data-testid="question-card" role="status">
      <header>
        <WarningCircleIcon size={16} />
        <strong>需要你补一句话</strong>
      </header>
      <p className="sa-question-text">{message.text}</p>
      <p className="sa-why">{message.why}</p>
      <p className="sa-hint">{message.answerHint}</p>
      <button className="sa-btn" onClick={() => onFill(message.example)}>
        填入示例
      </button>
    </section>
  )
}

export function Conversation({
  space,
  serviceMode,
  onOpenItem,
  onOpenWorker,
  onFill,
  onRetry,
  retryingRunId,
  onRetryArchive,
  retryingItemId,
  archiveError,
  onRetryAct,
  retryingActItemId,
  actError,
}: {
  space: SpaceState
  serviceMode: boolean
  onOpenItem: (itemId: string) => void
  onOpenWorker: (itemId: string, workerId: string) => void
  onFill: (text: string) => void
  onRetry: (runId: string) => void
  retryingRunId: string | null
  onRetryArchive: (itemId: string) => void
  retryingItemId: string | null
  archiveError: { itemId: string; message: string } | null
  onRetryAct: (itemId: string) => void
  retryingActItemId: string | null
  actError: { itemId: string; message: string } | null
}) {
  const items = useMemo(() => new Map(space.items.map((item) => [item.id, item])), [space.items])
  const runsById = useMemo(() => new Map(space.runs.map((run) => [run.id, run])), [space.runs])
  const userCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const message of space.messages) {
      if (message.role === 'user' && message.itemId) {
        counts.set(message.itemId, (counts.get(message.itemId) ?? 0) + 1)
      }
    }
    return counts
  }, [space.messages])
  return (
    <div className="sa-thread" data-testid="conversation">
      {space.messages.map((message) =>
        message.role === 'user' ? (
          <div key={message.id} className="sa-user" data-testid="user-message">
            <span>{message.text}</span>
          </div>
        ) : message.kind === 'text' ? (
          <AgentLine key={message.id}>
            <p className="sa-text">{message.text}</p>
          </AgentLine>
        ) : message.kind === 'progress' ? (
          <AgentLine key={message.id}>
            <ProgressCard message={message} onOpenWorker={(workerId) => onOpenWorker(message.itemId, workerId)} />
            {message.runId && runsById.get(message.runId)?.executor === 'act' && (
              <ActStatus
                item={items.get(message.itemId)}
                run={runsById.get(message.runId)}
                onRetry={() => onRetryAct(message.itemId)}
                retrying={retryingActItemId === message.itemId}
                failing={actError?.itemId === message.itemId ? actError.message : undefined}
              />
            )}
          </AgentLine>
        ) : message.kind === 'delivery' ? (
          <AgentLine key={message.id}>
            <DeliveryWithAudit
              item={items.get(message.itemId)}
              version={message.version}
              onOpenItem={() => onOpenItem(message.itemId)}
              userMessages={userCounts.get(message.itemId) ?? 1}
              serviceMode={serviceMode}
              onRetryArchive={() => onRetryArchive(message.itemId)}
              retryingArchive={retryingItemId === message.itemId}
              archiveError={archiveError?.itemId === message.itemId ? archiveError.message : undefined}
            />
          </AgentLine>
        ) : message.kind === 'failure' ? (
          <AgentLine key={message.id}>
            <FailureCard message={message} onRetry={onRetry} retrying={retryingRunId === message.runId} />
          </AgentLine>
        ) : (
          <AgentLine key={message.id}>
            <QuestionCard message={message} onFill={onFill} />
          </AgentLine>
        ),
      )}
    </div>
  )
}

function DeliveryWithAudit({
  item,
  version,
  onOpenItem,
  userMessages,
  serviceMode,
  onRetryArchive,
  retryingArchive,
  archiveError,
}: {
  item: WorkItem | undefined
  version: number
  onOpenItem: () => void
  userMessages: number
  serviceMode: boolean
  onRetryArchive: () => void
  retryingArchive: boolean
  archiveError?: string
}) {
  if (!item) {
    return <p className="sa-error">交付的事项数据缺失。可刷新页面从本地存储重新读取。</p>
  }
  const deliverable = item.versions.find((entry) => entry.version === version)
  if (!deliverable) {
    return <p className="sa-error">找不到 v{version}。可用「看板」打开事项的版本记录。</p>
  }
  return (
    <DeliveryCard
      item={item}
      version={deliverable}
      userMessages={userMessages}
      serviceMode={serviceMode}
      onOpenItem={onOpenItem}
      onRetryArchive={onRetryArchive}
      retryingArchive={retryingArchive}
      archiveError={archiveError}
    />
  )
}

export function Composer({
  value,
  onChange,
  onSend,
  sending,
  hint,
}: {
  value: string
  onChange: (next: string) => void
  onSend: () => void
  sending: boolean
  hint?: string
}) {
  return (
    <div className="sa-composer" data-testid="composer">
      <textarea
        id="sa-input"
        data-testid="composer-input"
        aria-label="给 SuperAgent 提需求、贴材料或补建议"
        placeholder="把试用反馈贴进来，或直接说要改哪里…"
        rows={3}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            onSend()
          }
        }}
      />
      <div className="sa-composer-bar">
        <span className="sa-kbd">{hint ?? 'Enter 发送 · Shift+Enter 换行 · 可连续发送建议'}</span>
        <button
          id="sa-send"
          data-testid="composer-send"
          className="sa-primary"
          disabled={!value.trim() || sending}
          onClick={onSend}
        >
          发送 <ArrowRightIcon size={15} />
        </button>
      </div>
    </div>
  )
}
