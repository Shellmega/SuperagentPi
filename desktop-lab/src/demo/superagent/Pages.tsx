import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  InfoIcon,
  UsersThreeIcon,
  WarningCircleIcon,
  WrenchIcon,
} from '@phosphor-icons/react'
import type { Deliverable, SpaceState, WorkItem } from './types'

const GUIDANCE_DRAFT_PREFIX = 'superagentpi/guidance-draft/v1/'

interface GuidanceDraft {
  text: string
  itemId: string
  workerId: string
  savedAt: string
}

function guidanceDraftKey(itemId: string, workerId: string): string {
  return `${GUIDANCE_DRAFT_PREFIX}${encodeURIComponent(itemId)}/${encodeURIComponent(workerId)}`
}

function readGuidanceDraft(itemId: string, workerId: string): GuidanceDraft | null {
  try {
    const raw = localStorage.getItem(guidanceDraftKey(itemId, workerId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as GuidanceDraft
    return parsed.itemId === itemId && parsed.workerId === workerId && parsed.text.trim() ? parsed : null
  } catch {
    return null
  }
}

function writeGuidanceDraft(itemId: string, workerId: string, text: string): void {
  try {
    if (!text.trim()) {
      localStorage.removeItem(guidanceDraftKey(itemId, workerId))
      return
    }
    const draft: GuidanceDraft = { text, itemId, workerId, savedAt: new Date().toISOString() }
    localStorage.setItem(guidanceDraftKey(itemId, workerId), JSON.stringify(draft))
  } catch {
    /* drafts are best effort */
  }
}

function clearGuidanceDraft(itemId: string, workerId: string): void {
  try {
    localStorage.removeItem(guidanceDraftKey(itemId, workerId))
  } catch {
    /* ignore */
  }
}
import { FindingList, downloadMarkdown } from './Conversation'
import { ArchiveStatus } from './ArchiveStatus'
import { ActStatus } from './ActStatus'
import { AuditLine, StateBadge } from './Panels'
import { itemAudit, itemStateLabel, latestRunFor, workersForItem } from './store'

const fmt = (iso: string) =>
  new Date(iso).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })

const RUN_LABEL: Record<string, string> = {
  start: '首交',
  answer: '补材料',
  suggestion: '建议修订',
  worker_constraint: 'Worker 约束',
}

const RUN_STATUS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  delivered: '已完成',
  question: '等待补充',
  failed: '失败',
}

export function PageHead({
  title,
  sub,
  children,
}: {
  title: string
  sub: string
  children?: React.ReactNode
}) {
  return (
    <header className="sa-page-head">
      <div>
        <h1>{title}</h1>
        <p>{sub}</p>
      </div>
      <div className="sa-page-actions">{children}</div>
    </header>
  )
}

export function BoardPage({
  space,
  onOpenItem,
  onHome,
  onLegacy,
}: {
  space: SpaceState
  onOpenItem: (itemId: string) => void
  onHome: () => void
  onLegacy: () => void
}) {
  return (
    <>
      <PageHead title="看板" sub="这里只在你需要查看过程时打开；日常操作都在主对话完成。">
        <button className="sa-btn" onClick={onHome}>
          <ArrowLeftIcon size={14} /> 回到主对话
        </button>
      </PageHead>
      {space.items.length === 0 ? (
        <div className="sa-empty-state">
          <FileTextIcon size={30} />
          <h2>还没有工作事项</h2>
          <p>在主对话贴一组试用反馈，SuperAgent 会自己建事项、执行并交付；不需要先来这里。</p>
          <button className="sa-primary" onClick={onHome}>
            去主对话提需求 <ArrowRightIcon size={14} />
          </button>
        </div>
      ) : (
        <div className="sa-board">
          {[...space.items].reverse().map((item) => {
            const latest = item.versions.at(-1)
            const audit = itemAudit(space, item.id)
            return (
              <button key={item.id} className="sa-board-row" data-testid={`board-item-${item.id}`} onClick={() => onOpenItem(item.id)}>
                <span className="sa-board-main">
                  <span className="sa-board-title">
                    <strong>{item.title}</strong>
                    <StateBadge item={item} space={space} />
                  </span>
                  <span className="sa-board-meta">
                    {item.id} · 输入 {item.input ? `${item.input.receipt.entries} 条 / ${item.input.receipt.chars} 字` : '待补材料'} · 摘要{' '}
                    <code>{item.input?.receipt.digest ?? '—'}</code>
                  </span>
                  <span className="sa-board-meta">
                    {latest
                      ? `最新 v${latest.version} · ${latest.included.length} 条清单 · ${latest.workers.length} 个 Worker · ${fmt(latest.at)}`
                      : `等待材料 · ${fmt(item.updatedAt)}`}
                  </span>
                </span>
                <span className="sa-board-side">
                  <small>
                    消息 {audit.userMessages} · 流程按钮 {audit.flowClicks} · Worker 打开 {audit.workerOpens}
                  </small>
                  <ArrowRightIcon size={15} />
                </span>
              </button>
            )
          })}
        </div>
      )}
      <footer className="sa-page-foot">
        上一版的看板事项仍保存在同一浏览器里：
        <button className="sa-link" onClick={onLegacy}>
          打开旧看板（v1）
        </button>
      </footer>
    </>
  )
}

export function ItemDetailPage({
  item,
  space,
  serviceMode,
  onBack,
  onHome,
  onOpenWorker,
  onRetry,
  retryingRunId,
  onRetryArchive,
  retryingArchive,
  archiveError,
  onRetryAct,
  retryingAct,
  actError,
}: {
  item: WorkItem
  space: SpaceState
  serviceMode: boolean
  onBack: () => void
  onHome: () => void
  onOpenWorker: (itemId: string, workerId: string) => void
  onRetry: (runId: string) => void
  retryingRunId: string | null
  onRetryArchive: (itemId: string) => void
  retryingArchive: boolean
  archiveError?: string
  onRetryAct: (itemId: string) => void
  retryingAct: boolean
  actError?: string
}) {
  const latest = item.versions.at(-1)
  const runs = space.runs.filter((run) => run.itemId === item.id).sort((a, b) => b.order - a.order)
  const audit = itemAudit(space, item.id)
  return (
    <>
      <PageHead title={item.title} sub={`${item.id} · 目标与全部版本都在这里，主对话和看板看到的是同一事项。`}>
        <button className="sa-btn" onClick={onBack}>
          <ArrowLeftIcon size={14} /> 返回
        </button>
        <button className="sa-primary" onClick={onHome}>
          在主对话继续 <ArrowRightIcon size={14} />
        </button>
      </PageHead>
      <div className="sa-detail-grid">
        <section className="sa-card">
          <h2>目标与输入</h2>
          <p className="sa-goal">{item.goal}</p>
          {item.input ? (
            <>
              <dl className="sa-receipt">
                <div>
                  <dt>本地摘要</dt>
                  <dd>
                    <code>{item.input.receipt.digest}</code>
                  </dd>
                </div>
                <div>
                  <dt>规模</dt>
                  <dd>
                    {item.input.receipt.entries} 条反馈 · {item.input.receipt.chars} 字 · {item.input.receipt.lines} 行
                  </dd>
                </div>
                <div>
                  <dt>首条摘录</dt>
                  <dd>{item.input.receipt.excerpt}</dd>
                </div>
                {item.input.receipt.instruction && (
                  <div>
                    <dt>用户要求</dt>
                    <dd>{item.input.receipt.instruction}</dd>
                  </div>
                )}
              </dl>
              <details className="sa-source">
                <summary>查看这次贴入的原文</summary>
                <pre>{item.input.text}</pre>
              </details>
            </>
          ) : (
            <p className="sa-muted">材料还没补齐。回到主对话贴入反馈原文即可继续，不会新建事项。</p>
          )}
          <div className="sa-audit-block">
            <span>验收记录</span>
            <AuditLine item={item} userMessages={audit.userMessages} />
          </div>
          {item.question && (
            <div className="sa-panel-question">
              <p>
                <WarningCircleIcon size={14} /> 待回答：{item.question.text}
              </p>
              <button className="sa-btn" onClick={onHome}>
                回到主对话回答
              </button>
            </div>
          )}
          <h2>运行记录 · {runs.length}</h2>
          <ol className="sa-runs" data-testid="runs-list">
            {runs.map((run) => (
              <li key={run.id} className={`sa-run-row is-${run.status}`}>
                <div>
                  <strong>
                    {RUN_LABEL[run.kind] ?? run.kind} · {RUN_STATUS[run.status] ?? run.status}
                  </strong>
                  <small>
                    <code>{run.id}</code> · 第 {Math.min(run.stepIndex, run.steps.length)}/{run.steps.length} 步 · 第 {run.attempt} 次
                    {run.retryOf ? ` · 重试自 ${run.retryOf}` : ''}
                    {run.paused ? ' · 已暂停' : ''}
                    {(run.resumedFrom ?? 0) > 0 ? ` · 从第 ${(run.resumedFrom ?? 0) + 1} 步恢复` : ''}
                    {run.restartedFromLegacy ? ' · 旧 S1 在途快照已重启' : ''}
                    {run.executor === 'service' ? ` · 本机 Worker ${run.serviceRunId ?? ''}` : ''}
                  </small>
                  {run.failure && (
                    <small className="sa-error">
                      {run.failure.code} · {run.failure.message}
                    </small>
                  )}
                </div>
                {run.status === 'failed' && (
                  <button className="sa-btn" disabled={retryingRunId === run.id} onClick={() => onRetry(run.id)}>
                    <WrenchIcon size={13} /> {retryingRunId === run.id ? '重试中…' : '重试'}
                  </button>
                )}
              </li>
            ))}
          </ol>
          <h2>事项记录</h2>
          <ol className="sa-events">
            {item.events.map((event, index) => (
              <li key={index}>
                <time>{fmt(event.at)}</time>
                <span>{event.text}</span>
              </li>
            ))}
          </ol>
        </section>

        <section className="sa-versions-column">
          {item.act && (
            <ActStatus
              item={item}
              run={[...space.runs].reverse().find((run) => run.itemId === item.id && run.executor === 'act')}
              onRetry={() => onRetryAct(item.id)}
              retrying={retryingAct}
              failing={actError}
              testId="item-act"
            />
          )}
          {latest && (serviceMode || item.archive) && (
            <ArchiveStatus
              item={item}
              serviceMode={serviceMode}
              onRetry={() => onRetryArchive(item.id)}
              retrying={retryingArchive}
              failing={archiveError}
              testId="item-archive"
            />
          )}
          <h2>交付版本 · {item.versions.length}</h2>
          {!latest && <p className="sa-muted">还没有交付版本。</p>}
          {[...item.versions].reverse().map((version) => (
            <VersionCard key={version.version} item={item} version={version} onOpenWorker={onOpenWorker} />
          ))}
        </section>
      </div>
    </>
  )
}

function VersionCard({
  item,
  version,
  onOpenWorker,
}: {
  item: WorkItem
  version: Deliverable
  onOpenWorker: (itemId: string, workerId: string) => void
}) {
  return (
    <article className="sa-card sa-version" data-testid={`version-${version.version}`}>
      <header>
        <strong>v{version.version}</strong>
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
          <span className={`sa-chip ${version.executor.type === 'service' ? 'sa-chip-service' : ''}`}>
            {version.executor.type === 'service' ? `本机 Worker ${version.executor.version}` : '本地规则'}
          </span>
        )}
        <span className="sa-muted">{fmt(version.at)}</span>
        <button className="sa-link" onClick={() => downloadMarkdown(item, version)}>
          <DownloadSimpleIcon size={14} /> 导出
        </button>
      </header>
      <p className="sa-muted">
        {version.included.length} 条 · 引用回查 {version.selfCheck.quotesOk}/{version.selfCheck.quotesChecked} · 输入摘要{' '}
        <code>{version.receipt.digest}</code>
      </p>
      {version.constraints.filter((constraint) => constraint.kind !== 'note').length > 0 && (
        <ul className="sa-constraints">
          {version.constraints
            .filter((constraint) => constraint.kind !== 'note')
            .map((constraint, index) => (
              <li key={index}>
                <strong>{constraint.source === 'worker' ? 'Worker 约束' : '你的建议'}</strong>
                <span>
                  「{constraint.text}」→ {constraint.effect}
                </span>
              </li>
            ))}
        </ul>
      )}
      {version.change && (
        <div className="sa-change">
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
      <div className="sa-list">
        <FindingList version={version} />
      </div>
      <details className="sa-source">
        <summary>执行步骤与引用核对（{version.steps.length} 步）</summary>
        <ol className="sa-steps">
          {version.steps.map((step, index) => (
            <li key={step.id}>
              <span>{index + 1}</span>
              <strong>{step.label}</strong>
              <em>{step.detail}</em>
            </li>
          ))}
        </ol>
        <p className="sa-muted">
          引用回查 {version.selfCheck.quotesOk}/{version.selfCheck.quotesChecked} · 覆盖 {version.selfCheck.coveredLines}/
          {version.selfCheck.totalEntries} 条
        </p>
      </details>
      {version.workers.length > 0 && (
        <div className="sa-workers">
          <span className="sa-muted">执行角色</span>
          {version.workers.map((worker) => (
            <button key={worker.id} className="sa-worker-chip" onClick={() => onOpenWorker(item.id, worker.id)}>
              {worker.name} <ArrowRightIcon size={12} />
            </button>
          ))}
        </div>
      )}
    </article>
  )
}

export function TeamPage({
  space,
  onOpenWorker,
  onOpenItem,
  onHome,
}: {
  space: SpaceState
  onOpenWorker: (itemId: string, workerId: string) => void
  onOpenItem: (itemId: string) => void
  onHome: () => void
}) {
  const withWorkers = space.items.filter((item) => workersForItem(item).length > 0)
  return (
    <>
      <PageHead title="分工" sub="Workers 是执行角色，只在需要查看或定向补充时打开。">
        <button className="sa-btn" onClick={onHome}>
          <ArrowLeftIcon size={14} /> 回到主对话
        </button>
      </PageHead>
      {withWorkers.length === 0 && <p className="sa-muted">还没有可查看的执行分工。先在主对话提出一件需要整理反馈的工作。</p>}
      {[...withWorkers].reverse().map((item) => (
        <section key={item.id} className="sa-card">
          <header className="sa-team-head">
            <h2>
              {item.title} <small className="sa-muted">{itemStateLabel(item.state)}</small>
            </h2>
            <button className="sa-link" onClick={() => onOpenItem(item.id)}>
              打开事项 <ArrowRightIcon size={12} />
            </button>
          </header>
          {workersForItem(item).map((worker) => (
            <button key={worker.id} className="sa-team-row" onClick={() => onOpenWorker(item.id, worker.id)}>
              <span className="sa-team-icon">
                <UsersThreeIcon size={18} />
              </span>
              <span>
                <strong>{worker.name}</strong>
                <small>{worker.duty}</small>
                <small>{worker.summary}</small>
              </span>
              <span className="sa-chip">本地规则 · 模拟派单</span>
              <ArrowRightIcon size={14} />
            </button>
          ))}
        </section>
      ))}
    </>
  )
}

export function WorkerPage({
  item,
  space,
  workerId,
  onBack,
  onHome,
  onOpenItem,
  onSubmit,
  error,
  sending,
  onGuide,
  guidanceError,
  guidanceSending,
}: {
  item: WorkItem
  space: SpaceState
  workerId: string
  onBack: () => void
  onHome: () => void
  onOpenItem: () => void
  onSubmit: (text: string) => void
  error: string
  sending: boolean
  onGuide: (text: string) => Promise<boolean>
  guidanceError: string
  guidanceSending: boolean
}) {
  const [text, setText] = useState('')
  const [guidanceText, setGuidanceText] = useState(() => readGuidanceDraft(item.id, workerId)?.text ?? '')
  const constraintRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    setGuidanceText(readGuidanceDraft(item.id, workerId)?.text ?? '')
  }, [item.id, workerId])
  const worker = workersForItem(item).find((entry) => entry.id === workerId)
  const latest = item.versions.at(-1)
  const run = latestRunFor(space, item.id)
  const runningRun = [...space.runs]
    .filter((entry) => entry.itemId === item.id && entry.status === 'running')
    .sort((a, b) => b.order - a.order)[0]
  const latestServiceRun = [...space.runs]
    .filter((entry) => entry.itemId === item.id && entry.executor === 'service')
    .sort((a, b) => b.order - a.order)[0]
  const activeRun = runningRun ?? latestServiceRun
  const guideStepDone = runningRun?.steps.find((step) => step.id === 'guide')?.status === 'done'
  const canGuide =
    Boolean(activeRun) &&
    activeRun?.executor === 'service' &&
    workerId === 'w-rank' &&
    (activeRun?.guidance?.state === 'applied' ||
      (activeRun?.status === 'running' &&
        (activeRun?.guidance?.state === 'queued' || !guideStepDone)))
  const guidance = activeRun?.guidance
  const guidanceClosed = activeRun?.status !== 'running'
  const constraints = item.versions
    .flatMap((version) => version.constraints)
    .filter((constraint) => constraint.source === 'worker' && constraint.workerName === worker?.name)
  return (
    <>
      <PageHead title={worker?.name ?? 'Worker'} sub={`${item.id} · ${item.title} · 属于同一事项，不会新建工作`}>
        <button className="sa-btn" onClick={onBack}>
          <ArrowLeftIcon size={14} /> 返回
        </button>
        <button className="sa-primary" onClick={onHome}>
          返回主对话 <ArrowRightIcon size={14} />
        </button>
      </PageHead>
      {!worker && (
        <div className="sa-card">
          <p className="sa-muted">这个事项当前没有该 Worker 的快照；可能是材料规模还不需要拆分，或该分工来自旧版本。</p>
          <button className="sa-btn" onClick={onOpenItem}>
            打开事项
          </button>
        </div>
      )}
      {worker && (
        <div className="sa-detail-grid">
          <section className="sa-card" data-testid="worker-detail">
            <h2>职责与输入（只读快照）</h2>
            <p className="sa-goal">{worker.duty}</p>
            <dl className="sa-receipt">
              <div>
                <dt>执行方式</dt>
                <dd>本地规则 · 模拟派单（同一进程顺序执行）</dd>
              </div>
              <div>
                <dt>处理范围</dt>
                <dd>
                  {worker.handledLines.length} 条原文，行号 {worker.handledLines.slice(0, 12).join('、')}
                  {worker.handledLines.length > 12 ? ' …' : ''}
                </dd>
              </div>
              <div>
                <dt>当前结果</dt>
                <dd>{worker.summary}</dd>
              </div>
              <div>
                <dt>产物</dt>
                <dd>{worker.outputLabel}</dd>
              </div>
              <div>
                <dt>运行</dt>
                <dd>{run ? `${run.id} · ${run.status}` : '还没有运行记录'}</dd>
              </div>
            </dl>
            <h2>产出明细</h2>
            <ul className="sa-bullets">
              {worker.details.map((detail, index) => (
                <li key={index}>{detail}</li>
              ))}
            </ul>
            <h2>收到的约束</h2>
            {constraints.length === 0 ? (
              <p className="sa-muted">还没有收到定向约束。下面补充一条，会作为下一次运行应用到同一事项。</p>
            ) : (
              <ul className="sa-constraints">
                {constraints.map((constraint, index) => (
                  <li key={index}>
                    <strong>「{constraint.text}」</strong>
                    <span>{constraint.effect}</span>
                  </li>
                ))}
              </ul>
            )}
            {canGuide && (
              <section className="sa-guide-box" data-testid="worker-guidance">
                <h2>本次运行指导</h2>
                <p className="sa-muted">
                  {guidanceClosed
                    ? '本次运行已结束。下面是这次运行收到或采用指导的回执；未采用的内容没有改动已交付版本。'
                    : guidance?.state === 'applied'
                      ? '本次运行已经采用这条指导，正在完成筛选与交付；不会自动带入下一次运行。'
                      : guidance?.state === 'queued'
                        ? '服务已收到这条指导，等待执行器在筛选前采用。'
                        : '当前运行还在筛选前。这里的指导只作用于本次运行，会改变这次交付的条数或排序；不是下一次运行的约束。'}
                </p>
                {guidance?.state === 'queued' && (
                  <p className="sa-guide-receipt" data-testid="guidance-receipt">
                    已收到 {guidance.receivedAt?.slice(11, 19)} · 等待执行器在筛选前采用
                  </p>
                )}
                {guidance?.state === 'applied' && (
                  <p className="sa-guide-receipt is-applied" data-testid="guidance-receipt">
                    已采用 {guidance.appliedAt?.slice(11, 19)} · {guidance.effect}
                  </p>
                )}
                {guidance?.state === 'open' && (
                  <p className="sa-guide-receipt is-open" data-testid="guidance-receipt">
                    服务正在等待指导，窗口关闭前发一条会被本次运行采用
                  </p>
                )}
                {!guidance && (
                  <p className="sa-guide-receipt is-open" data-testid="guidance-receipt">
                    运行中：现在发一条，会在本次筛选前采用
                  </p>
                )}
                {!guidanceClosed && guidance?.state !== 'applied' && (
                <div className="sa-composer">
                  <textarea
                    id="sa-worker-guidance"
                    data-testid="worker-guidance-input"
                    aria-label="给本次筛选 Worker 一条运行中指导"
                    rows={2}
                    value={guidanceText}
                    placeholder="例如：只交付 5 条；或按影响排序，只保留 4 分以上"
                    onChange={(event) => {
                      setGuidanceText(event.target.value)
                      writeGuidanceDraft(item.id, workerId, event.target.value)
                    }}
                    disabled={guidanceClosed || guidance?.state === 'queued'}
                  />
                  <div className="sa-composer-bar">
                    <button className="sa-link" onClick={onOpenItem}>
                      <FileTextIcon size={13} /> 看这个事项的全部版本
                    </button>
                    <button
                      id="sa-worker-guide-send"
                      data-testid="worker-guidance-send"
                      className="sa-primary"
                      disabled={
                        guidanceClosed ||
                        !guidanceText.trim() ||
                        guidanceSending ||
                        guidance?.state === 'queued'
                      }
                      onClick={async () => {
                        const sent = await onGuide(guidanceText)
                        if (sent) {
                          setGuidanceText('')
                          clearGuidanceDraft(item.id, workerId)
                        }
                      }}
                    >
                      发给本次 {worker.name} <ArrowRightIcon size={14} />
                    </button>
                  </div>
                </div>
                )}
                {guidanceError && <p className="sa-error">{guidanceError}</p>}
              </section>
            )}
            {canGuide && (guidanceClosed || guidance?.state === 'applied') && (
              <div className="sa-actions">
                <button className="sa-btn" onClick={onOpenItem}>
                  看这个事项的全部版本
                </button>
                <button className="sa-link" onClick={onHome}>
                  回主对话看交付
                </button>
              </div>
            )}
            {activeRun?.guidanceReceipt && !activeRun.guidanceReceipt.accepted && (
              <section className="sa-reject-box" data-testid="guidance-rejection">
                <h2>未采用的指导回执</h2>
                <p>
                  本次没有采用（{activeRun.guidanceReceipt.code ?? 'E_GUIDANCE'}）：
                  {activeRun.guidanceReceipt.message}
                </p>
                <p className="sa-muted">
                  服务收到 {activeRun.guidanceReceipt.receivedAt?.slice(11, 19)}；这条只用于本次运行，没有改变已交付版本。
                </p>
                <p className="sa-muted">原文：{activeRun.guidanceReceipt.text}</p>
              </section>
            )}
            {!canGuide && guidanceText.trim() && (
              <section className="sa-draft-box" data-testid="guidance-draft">
                <h2>未发送的运行中指导（本地草稿）</h2>
                <p className="sa-muted">
                  这是本地未发送草稿，属于事项 {item.id} · {worker.name}。本次运行没有收到它，也没有采用；
                  已交付版本没有改变。你可以把它填入下一轮建议，或清空。
                </p>
                <blockquote className="sa-draft-text">{guidanceText}</blockquote>
                <div className="sa-actions">
                  <button
                    className="sa-btn"
                    data-testid="guidance-draft-fill"
                    onClick={() => {
                      setText(guidanceText)
                      requestAnimationFrame(() => constraintRef.current?.focus())
                    }}
                  >
                    填入下一轮建议
                  </button>
                  <button
                    className="sa-btn"
                    data-testid="guidance-draft-clear"
                    onClick={() => {
                      setGuidanceText('')
                      clearGuidanceDraft(item.id, workerId)
                    }}
                  >
                    清空草稿
                  </button>
                </div>
              </section>
            )}
            <h2>{canGuide ? '下一次运行的建议' : '补充一条约束'}</h2>
            <p className="sa-muted">
              例如：只保留影响 4 分以上的，按类别分组；或把部署类问题单独成条。约束会交给这个 Worker 作用到同一事项，并作为一次新运行排队。
            </p>
            <div className="sa-composer">
              <textarea
                ref={constraintRef}
                id="sa-worker-constraint"
                data-testid="worker-constraint"
                aria-label="给这个 Worker 补充一条约束"
                rows={3}
                value={text}
                placeholder="写给这个 Worker 的约束…"
                onChange={(event) => setText(event.target.value)}
              />
              <div className="sa-composer-bar">
                <button className="sa-link" onClick={onOpenItem}>
                  <FileTextIcon size={13} /> 看这个事项的全部版本
                </button>
                <button
                  id="sa-worker-send"
                  data-testid="worker-constraint-send"
                  className="sa-primary"
                  disabled={!text.trim() || sending}
                  onClick={() => onSubmit(text)}
                >
                  发给 {worker.name} <ArrowRightIcon size={14} />
                </button>
              </div>
            </div>
            {error && <p className="sa-error">{error}</p>}
          </section>
          <section className="sa-card">
            <h2>这个 Worker 经手的清单（v{latest?.version ?? '—'}）</h2>
            <p className="sa-muted">页面只读已保存的快照；打开本页记一次审计，补充约束才会影响下一次运行。</p>
            {latest && (
              <div className="sa-list">
                <FindingList version={latest} />
              </div>
            )}
          </section>
        </div>
      )}
    </>
  )
}

export function ResultsPage({
  space,
  onOpenItem,
  onHome,
}: {
  space: SpaceState
  onOpenItem: (itemId: string) => void
  onHome: () => void
}) {
  const delivered = space.items.filter((item) => item.versions.length)
  return (
    <>
      <PageHead title="成果" sub="每个版本都可导出；上一版保留并和修改要求关联。">
        <button className="sa-btn" onClick={onHome}>
          <ArrowLeftIcon size={14} /> 回到主对话
        </button>
      </PageHead>
      {delivered.length === 0 && <p className="sa-muted">还没有交付成果。</p>}
      {[...delivered].reverse().map((item) => (
        <section key={item.id} className="sa-card">
          <header className="sa-team-head">
            <h2>
              {item.title} <small className="sa-muted">{item.id}</small>
            </h2>
            <button className="sa-link" onClick={() => onOpenItem(item.id)}>
              打开事项 <ArrowRightIcon size={12} />
            </button>
          </header>
          <ul className="sa-result-list">
            {[...item.versions].reverse().map((version) => (
              <li key={version.version}>
                <span className="sa-chip">v{version.version}</span>
                <span>
                  {version.included.length} 条 ·{' '}
                  {version.guidance
            ? `运行中指导进入 v${version.version}`
            : version.origin === 'initial'
              ? '首次交付'
              : version.origin === 'worker'
                ? 'Worker 约束修订'
                : '建议修订'}
                  <small className="sa-muted">
                    {' '}
                    · {fmt(version.at)} · 摘要 {version.receipt.digest}
                  </small>
                </span>
                <button className="sa-link" onClick={() => downloadMarkdown(item, version)}>
                  <DownloadSimpleIcon size={14} /> Markdown
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  )
}

export function SettingsPage({
  onReset,
  onLegacy,
  onHome,
  message,
  executor,
  onExecutorChange,
  health,
  onCheck,
}: {
  onReset: () => void
  onLegacy: () => void
  onHome: () => void
  message: string
  executor: { mode: 'local' | 'service' | 'act'; url: string }
  onExecutorChange: (next: { mode: 'local' | 'service' | 'act'; url: string }) => void
  health: { state: 'unknown' | 'ok' | 'down'; detail: string }
  onCheck: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [urlDraft, setUrlDraft] = useState(executor.url)
  return (
    <>
      <PageHead title="设置 / 诊断" sub="Demo 的本地数据、执行器与兼容说明。">
        <button className="sa-btn" onClick={onHome}>
          <ArrowLeftIcon size={14} /> 回到主对话
        </button>
      </PageHead>
      <section className="sa-card" data-testid="executor-settings">
        <h2>
          <InfoIcon size={16} /> 执行方式
        </h2>
        <div className="sa-executor-choices">
          <label className={executor.mode === 'local' ? 'is-active' : ''}>
            <input
              type="radio"
              name="executor"
              value="local"
              checked={executor.mode === 'local'}
              onChange={() => onExecutorChange({ ...executor, mode: 'local' })}
            />
            <span>
              <strong>离线 · 本地规则</strong>
              <small>双击单文件即可用；计算在页面内完成，不依赖任何服务。</small>
            </span>
          </label>
          <label className={executor.mode === 'service' ? 'is-active' : ''}>
            <input
              type="radio"
              name="executor"
              value="service"
              checked={executor.mode === 'service'}
              onChange={() => onExecutorChange({ ...executor, mode: 'service' })}
            />
            <span>
              <strong>服务 · 本机 Worker</strong>
              <small>独立 Node 进程经 HTTP 接单并计算；工作台轮询步骤与终态。</small>
            </span>
          </label>
          <label className={executor.mode === 'act' ? 'is-active' : ''}>
            <input
              type="radio"
              name="executor"
              value="act"
              checked={executor.mode === 'act'}
              onChange={() => onExecutorChange({ ...executor, mode: 'act', url: 'http://127.0.0.1:8899' })}
            />
            <span>
              <strong>Act · 本机受信 API</strong>
              <small>浏览器提交给本机受信进程；后者持有 Act 凭据，经 Act 的 /v1/inputs 与 /v1/operations 受理、执行并读回。</small>
            </span>
          </label>
        </div>
        <div className="sa-executor-url">
          <label>
            {executor.mode === 'act' ? 'Act 服务地址' : '服务地址'}
            <input
              value={urlDraft}
              onChange={(event) => setUrlDraft(event.target.value)}
              placeholder={executor.mode === 'act' ? 'http://127.0.0.1:8899' : 'http://127.0.0.1:8791'}
              data-testid="service-url"
            />
          </label>
          <button
            className="sa-btn"
            onClick={() => {
              onExecutorChange({ mode: executor.mode, url: urlDraft })
              onCheck()
            }}
          >
            应用并检查
          </button>
          <span className={`sa-run ${health.state === 'ok' ? 'sa-run-delivered' : health.state === 'down' ? 'sa-run-failed' : 'sa-run-queued'}`}>
            {health.state === 'ok' ? '在线' : health.state === 'down' ? '不可达' : '未检查'} · {health.detail}
          </span>
        </div>
        <p className="sa-muted">
          启动本机 Worker：<code>cd desktop-lab; npm run service</code>；Start Act 本机服务：<code>npm run service:act</code>，
          默认地址 <code>http://127.0.0.1:8899</code>，也可直接打开 <code>?act=http://127.0.0.1:8899</code>。离线模式不需要这些。
        </p>
        <ul className="sa-bullets">
          <li>
            <strong>Act 执行方式</strong>：浏览器只和本机受信进程说话；凭据、Act SQLite 数据目录与身份校验都在该进程内。
            主对话把原文提交到 <code>POST /v1/inputs</code>，事项保存 requestId / operationId，重开或重启后按
            <code>GET /v1/operations/:id</code> 读回受理、执行、交付事实。
          </li>
          <li>
            <strong>结果边界</strong>：已交付且有正文时，事项显示正文、执行来源和 Markdown 下载；历史 operation
            没有保存正文时显示「历史缺正文」，待完成时显示「尚未产生正文」。不会把其他回合、内部推理或工具记录补进正文。</li>
          <li>
            <strong>本机 Worker 算法</strong>：独立 Node 进程内的 <code>rule-table-v1</code> 规则表——按行切分、关键词归类、影响评分、同类归并、约束解析、引用回查；不调用模型。
          </li>
          <li>
            <strong>服务身份</strong>：交付与运行记录显示 <code>superagent-worker s2.0</code>；离线版本显示本地规则引擎。两版可在成果里对照。
          </li>
          <li>
            <strong>中断</strong>：服务不可达时运行以具体错误结束，材料和已交付版本保留；服务恢复后可重试，或切回离线继续。
          </li>
        </ul>
      </section>
      <section className="sa-card">
        <h2>
          <InfoIcon size={16} /> 运行与数据
        </h2>
        <ul className="sa-bullets">
          <li>
            <strong>本地规则执行</strong>：反馈切分、归类、影响评分、去重、引用回查和清单生成全部在页面内用确定性规则完成；换一段材料，条目、顺序和引用都会变。
          </li>
          <li>
            <strong>运行生命周期</strong>：每次提交都有 requestId 和 runId；接单、步骤、终态按顺序保存。刷新或关闭重开后从最后完成的步骤继续，同一请求重放返回原运行，同一版本只交付一次。
          </li>
          <li>
            <strong>跨标签页</strong>：多个页面用同一把 Web Locks 锁做读改写，建议按提交顺序排队；不会用旧页面状态覆盖新版本。
          </li>
          <li>
            <strong>模拟协作</strong>：Worker 的拆分、派单、收取结果是同一页面里的顺序执行，用于演示分工与定向补充；没有独立 Agent 进程。
          </li>
          <li>
            <strong>真实接线</strong>：本 demo 未连接模型、Worker 服务、任务数据库、QQ 或外部投递。
          </li>
        </ul>
      </section>
      <section className="sa-card">
        <h2>本地数据</h2>
        <ul className="sa-bullets">
          <li>
            SuperAgent 事项、对话、运行与版本：<code>superagentpi/superagent/v1</code>（当前结构 v3；旧的 v2 数据在打开时原地升级，不清空）
          </li>
          <li>
            上一版看板：<code>superagentpi/workbench-demo/v1</code>（只读兼容，不被新数据覆盖）
          </li>
          <li>刷新页面或重新打开单文件都会从浏览器存储恢复事项、对话、运行与已交付版本。</li>
        </ul>
        <p className="sa-muted">重置只清空 SuperAgent 的对话与事项，旧看板不受影响。</p>
        <div className="sa-actions">
          <button
            className="sa-btn sa-danger"
            data-testid="reset-space"
            onClick={() => {
              if (!confirming) {
                setConfirming(true)
                return
              }
              setConfirming(false)
              onReset()
            }}
          >
            {confirming ? '再点一次确认重置' : '重置 SuperAgent 数据'}
          </button>
          <button className="sa-btn" onClick={onLegacy}>
            打开旧看板（v1）
          </button>
        </div>
        {message && <p className="sa-muted">{message}</p>}
      </section>
      <section className="sa-card">
        <h2>键盘与可达性</h2>
        <ul className="sa-bullets">
          <li>Enter 发送，Shift+Enter 换行；中文输入法组合时的 Enter 只确认候选词。</li>
          <li>发送后草稿只在接单成功时清空；保存失败会保留原文并给出原因。</li>
          <li>右侧「当前进展」可整栏收起；状态都有文字，不只靠颜色区分。</li>
        </ul>
      </section>
    </>
  )
}
