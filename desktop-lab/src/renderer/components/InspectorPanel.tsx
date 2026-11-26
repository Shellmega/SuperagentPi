import {
  CheckCircleIcon,
  ClockIcon,
  FileTextIcon,
  NotePencilIcon,
  ShieldCheckIcon,
  SidebarSimpleIcon,
  WrenchIcon,
  XCircleIcon,
} from '@phosphor-icons/react'
import { useEffect, useMemo, useState } from 'react'
import type { MouseEvent } from 'react'
import type {
  ActionKind,
  CandidateCheck,
  RubricResult,
  TaskDetail,
} from '../../shared/dto'
import {
  formatDateTime,
  formatTokens,
  shortDigest,
} from '../../shared/states'

export type PanelTab = 'candidate' | 'evidence' | 'review' | 'run' | 'team'

interface InspectorPanelProps {
  task: TaskDetail
  activeTab: PanelTab
  collapsed: boolean
  still: boolean
  onTabChange: (tab: PanelTab) => void
  onToggleCollapse: () => void
  onResizeStart: (event: MouseEvent) => void
  onReview: (rubric: Record<string, RubricResult>, note: string) => Promise<void>
  onAction: (kind: ActionKind) => void
  team?: React.ReactNode
  diagnostics?: React.ReactNode
}

const TABS: Array<{ id: PanelTab; label: string; icon: typeof ShieldCheckIcon }> = [
  { id: 'candidate', label: '候选', icon: ShieldCheckIcon },
  { id: 'evidence', label: '证据', icon: FileTextIcon },
  { id: 'review', label: '审阅', icon: NotePencilIcon },
  { id: 'run', label: '运行', icon: WrenchIcon },
  { id: 'team', label: '分工', icon: WrenchIcon },
]

function checkIcon(state: CandidateCheck['state']) {
  if (state === 'passed') return CheckCircleIcon
  if (state === 'failed') return XCircleIcon
  return ClockIcon
}

function StatusRow({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="status-row">
      <span className="status-row-label">{label}</span>
      <span className="status-row-value" data-tone={tone}>
        {value}
      </span>
    </div>
  )
}

export function InspectorPanel({
  task,
  activeTab,
  collapsed,
  still,
  onTabChange,
  onToggleCollapse,
  onResizeStart,
  onReview,
  onAction,
  team,
  diagnostics,
}: InspectorPanelProps) {
  const candidate = task.candidate
  const review = candidate?.review
  const checks = candidate?.checks ?? []
  const passed = checks.filter((check) => check.state === 'passed').length
  const failed = checks.filter((check) => check.state === 'failed').length
  const pending = checks.filter((check) => check.state === 'pending').length
  const skipped = checks.filter((check) => check.state === 'skipped').length
  const [draft, setDraft] = useState<Record<string, RubricResult>>({})
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [highlight, setHighlight] = useState<string | null>(null)

  useEffect(() => {
    const next: Record<string, RubricResult> = {}
    for (const item of review?.rubric ?? []) {
      if (item.result) next[item.id] = item.result
    }
    setDraft(next)
    setNote('')
  }, [candidate?.id, review?.status])

  useEffect(() => {
    if (!highlight || activeTab !== 'evidence') return
    const element = document.getElementById(`evidence-${highlight}`)
    element?.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
  }, [highlight, activeTab, still])

  const remaining = useMemo(
    () => (review?.rubric ?? []).filter((item) => item.required && !draft[item.id]).length,
    [review?.rubric, draft],
  )

  const mechanical = failed
    ? { value: `失败 ${failed}/${checks.length}`, tone: 'danger' }
    : pending
      ? { value: `检查中 ${passed}/${checks.length}`, tone: 'active' }
      : skipped
        ? { value: `${passed}/${checks.length} · ${skipped} 跳过`, tone: 'waiting' }
        : checks.length
          ? { value: `通过 ${passed}/${checks.length}`, tone: 'adopted' }
          : { value: '未开始', tone: 'neutral' }

  const reviewValue = review
    ? review.status === 'submitted'
      ? { value: '已提交', tone: 'adopted' }
      : review.status === 'in_progress'
        ? { value: `待填 ${remaining} 项`, tone: 'review' }
        : { value: '未开始', tone: 'neutral' }
    : { value: '不可用', tone: 'neutral' }

  const acceptance = candidate?.acceptance
  const adoptionValue =
    acceptance?.state === 'recorded'
      ? { value: '已采纳', tone: 'adopted' }
      : acceptance?.state === 'blocked'
        ? { value: '已阻塞', tone: 'danger' }
        : { value: '未开始', tone: 'neutral' }

  const reviewAction = task.actions.find((action) => action.kind === 'review')
  const adoptAction = task.actions.find((action) => action.kind === 'adopt')
  const reviseAction = task.actions.find((action) => action.kind === 'revise')
  const reconcileAction = task.actions.find((action) => action.kind === 'reconcile')

  const tabBadge = (tab: PanelTab): number | null => {
    if (tab === 'candidate' && failed > 0) return failed
    if (tab === 'evidence') return candidate?.evidence.length ?? null
    if (tab === 'review' && review?.status === 'in_progress') return remaining || null
    if (tab === 'run') return task.blockers.length || null
    return null
  }

  if (collapsed) {
    return (
      <aside className="panel-rail" aria-label="右侧面板（已收起）">
        {TABS.map((tab) => {
          const TabIcon = tab.icon
          return (
            <button
              key={tab.id}
              type="button"
              className={`panel-rail-btn ${activeTab === tab.id ? 'is-active' : ''}`}
              title={tab.label}
              aria-label={`打开${tab.label}面板`}
              onClick={() => {
                onTabChange(tab.id)
                onToggleCollapse()
              }}
            >
              <TabIcon size={14} />
              {tabBadge(tab.id) ? <span className="panel-rail-badge">{tabBadge(tab.id)}</span> : null}
            </button>
          )
        })}
        <span className="panel-rail-spacer" />
        <button
          type="button"
          className="panel-rail-btn panel-rail-expand"
          title="展开右侧面板"
          aria-label="展开右侧面板"
          onClick={onToggleCollapse}
        >
          <span style={{ transform: 'scaleX(-1)', display: 'inline-flex' }}>
            <SidebarSimpleIcon size={14} />
          </span>
        </button>
      </aside>
    )
  }

  return (
    <aside className="shell-right" aria-label="候选、证据、审阅与运行详情" data-shortcut-target="inspector" tabIndex={-1}>
      <div
        className="panel-resize-handle"
        id="panel-resize"
        onMouseDown={onResizeStart}
        role="separator"
        aria-label="调整面板宽度"
      />
      <div className="panel-tabs-wrap">
        <div className="panel-tabs" role="tablist" aria-label="右侧面板">
          {TABS.map((tab) => {
            const badge = tabBadge(tab.id)
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                tabIndex={activeTab === tab.id ? 0 : -1}
                data-panel-tab={tab.id}
                className="panel-tab"
                onClick={() => onTabChange(tab.id)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                  event.preventDefault()
                  const index = TABS.findIndex((item) => item.id === tab.id)
                  const next = TABS[(index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]
                  onTabChange(next.id)
                  document.querySelector<HTMLElement>(`[data-panel-tab="${next.id}"]`)?.focus()
                }}
              >
                {tab.label}
                {badge ? <span className="panel-tab-badge">{badge}</span> : null}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          className="chrome-btn"
          title="收起右侧面板"
          aria-label="收起右侧面板"
          onClick={onToggleCollapse}
        >
          <span style={{ transform: 'scaleX(-1)', display: 'inline-flex' }}>
            <SidebarSimpleIcon size={13} />
          </span>
        </button>
      </div>

      <div className="panel-body">
        {activeTab === 'team' ? team : null}
        {activeTab === 'run' ? diagnostics : null}
        {activeTab === 'candidate' ? (
          <>
            <div className="panel-hero">
              <div className="panel-kicker">
                <ShieldCheckIcon size={12} aria-hidden="true" />
                当前候选
              </div>
              {candidate ? (
                <>
                  <div className="panel-title">
                    候选 v{candidate.version}
                    <span className="mono" title={candidate.digest}>
                      {shortDigest(candidate.digest)}
                    </span>
                  </div>
                  <p className="panel-subtitle">{candidate.summary}</p>
                </>
              ) : (
                <>
                  <div className="panel-title">候选不可用</div>
                  <p className="panel-subtitle">{task.projection.note}</p>
                </>
              )}
            </div>

            {candidate ? (
              <>
                <div className="panel-section">
                  <div className="status-rows">
                    <StatusRow label="机械检查" value={mechanical.value} tone={mechanical.tone} />
                    <StatusRow label="人工审阅" value={reviewValue.value} tone={reviewValue.tone} />
                    <StatusRow label="采纳" value={adoptionValue.value} tone={adoptionValue.tone} />
                  </div>
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="panel-button"
                      disabled={!reviewAction?.enabled && review?.status !== 'submitted'}
                      title={reviewAction?.reason}
                      onClick={() => onTabChange('review')}
                    >
                      {review?.status === 'submitted' ? '查看审阅记录' : '填写审阅'}
                    </button>
                    <button
                      type="button"
                      className="panel-button"
                      disabled
                      title={
                        adoptAction?.reason ??
                        'G0.2 只展示采纳状态；未实现 candidateDigest + 版本 + 幂等键的服务端门禁'
                      }
                    >
                      采纳此版本
                    </button>
                  </div>
                  <p className="panel-note">提交审阅与采纳是两个动作；G0.2 不执行采纳。</p>
                </div>

                {task.projection.state === 'incomplete' ? (
                  <div className="projection-warning">
                    <strong>状态资料未齐</strong>
                    <span>
                      {task.projection.code ? <code>{task.projection.code}</code> : null}{' '}
                      {task.projection.note}
                    </span>
                  </div>
                ) : null}

                <div className="panel-section">
                  <div className="panel-section-head">
                    机械检查
                    <span className="panel-section-meta">
                      {passed} 通过 · {failed} 失败 · {pending} 检查中
                      {skipped ? ` · ${skipped} 跳过` : ''}
                    </span>
                  </div>
                  <div className="check-rows">
                    {checks.map((check) => {
                      const CheckIcon = checkIcon(check.state)
                      return (
                        <div className="check-row" key={check.id} data-state={check.state}>
                          <CheckIcon
                            className="check-row-icon"
                            data-state={check.state}
                            size={14}
                            aria-hidden="true"
                          />
                          <div className="check-row-main">
                            <div className="check-row-label">
                              {check.label}
                              <span className="check-row-state">
                                {check.state === 'passed'
                                  ? '通过'
                                  : check.state === 'failed'
                                    ? '失败'
                                    : check.state === 'pending'
                                      ? '检查中'
                                      : '跳过'}
                              </span>
                            </div>
                            <p className="check-row-detail">{check.detail}</p>
                          </div>
                          {check.state === 'failed' && check.evidenceRef ? (
                            <button
                              type="button"
                              className="panel-link check-row-action"
                              onClick={() => {
                                setHighlight(check.evidenceRef as string)
                                onTabChange('evidence')
                              }}
                            >
                              定位
                            </button>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                </div>
              </>
            ) : (
              <div className="panel-empty">
                <strong>状态资料未齐</strong>
                {task.projection.code ? <code>{task.projection.code}</code> : null}
                <p>
                  这里不把“空集合”当成“无候选”。投影完整前不显示 READY，也不允许采纳或关闭。
                </p>
                <button type="button" className="panel-button" onClick={() => onTabChange('run')}>
                  查看运行详情
                </button>
              </div>
            )}

            {reviseAction?.enabled || reconcileAction?.enabled ? (
              <div className="panel-actions">
                {reviseAction?.enabled ? (
                  <button type="button" className="panel-button is-primary" onClick={() => onAction('revise')}>
                    请求修复（演示）
                  </button>
                ) : null}
                {reconcileAction?.enabled ? (
                  <button type="button" className="panel-button is-primary" onClick={() => onAction('reconcile')}>
                    登记对账请求（演示）
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}

        {activeTab === 'evidence' ? (
          <>
            <div className="panel-hero">
              <div className="panel-kicker">
                <FileTextIcon size={12} aria-hidden="true" />
                证据与来源
              </div>
              <div className="panel-title">claim 定位</div>
              <p className="panel-subtitle">
                {candidate?.evidence.length ?? 0} 条 claim · 来源片段为固定夹具，不读取实际制品
              </p>
            </div>
            {candidate && candidate.evidence.length > 0 ? (
              <div className="evidence-rows">
                {candidate.evidence.map((claim) => (
                  <article
                    className={`evidence-row ${highlight === claim.id ? 'is-highlighted' : ''}`}
                    id={`evidence-${claim.id}`}
                    key={claim.id}
                  >
                    <div className="evidence-head">
                      <span className="evidence-state" data-status={claim.status}>
                        {claim.status === 'supported'
                          ? '有支持'
                          : claim.status === 'partial'
                            ? '部分支持'
                            : '缺证据'}
                      </span>
                      <code className="evidence-locator">{claim.locator}</code>
                    </div>
                    <p className="evidence-claim">{claim.claim}</p>
                    <blockquote className="evidence-quote">{claim.excerpt}</blockquote>
                    <div className="evidence-source">
                      {claim.sourceTitle} · {claim.sourceVersion}
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="panel-empty">
                <strong>暂无可展示证据</strong>
                <p>当前任务没有候选，或投影资料未齐。证据为空不代表任务已经通过。</p>
              </div>
            )}
            <p className="panel-note">G0.2 不读取实际制品；真实接口需返回准确 digest/mediaType。</p>
          </>
        ) : null}

        {activeTab === 'review' ? (
          <>
            <div className="panel-hero">
              <div className="panel-kicker">
                <NotePencilIcon size={12} aria-hidden="true" />
                人工审阅
              </div>
              <div className="panel-title">
                {review?.status === 'submitted'
                  ? '审阅已提交'
                  : review?.status === 'in_progress'
                    ? '冻结 rubric'
                    : '审阅入口'}
              </div>
              <p className="panel-subtitle">
                {review?.status === 'submitted'
                  ? `提交于 ${review.submittedAt ? formatDateTime(review.submittedAt) : '演示时间'} · ${review.reviewer ?? 'reviewer'}`
                  : review?.status === 'in_progress'
                    ? `${review.rubric.length} 项必答 · 已填 ${review.rubric.length - remaining} 项`
                    : '机械检查通过后才可进入人工审阅。'}
              </p>
            </div>

            {review?.status === 'submitted' ? (
              <>
                <p className="panel-note">
                  提交审阅不等于采纳；采纳仍由服务端门禁判断。
                </p>
                <ul className="rubric-results">
                  {review.rubric.map((item) => (
                    <li key={item.id} data-result={item.result ?? 'unknown'}>
                      <span className="rubric-id">{item.id}</span>
                      <span>{item.criterion}</span>
                      <span className="rubric-result">
                        {item.result === 'pass' ? '通过' : item.result === 'fail' ? '不通过' : '待定'}
                      </span>
                    </li>
                  ))}
                </ul>
                <div className="panel-actions">
                  <button
                    type="button"
                    className="panel-button"
                    disabled
                    title={adoptAction?.reason ?? '采纳仍需服务端门禁'}
                  >
                    采纳此版本
                  </button>
                </div>
              </>
            ) : review?.status === 'in_progress' ? (
              <>
                <div className="rubric-list">
                  {review.rubric.map((item) => (
                    <fieldset className="rubric-item" key={item.id}>
                      <legend>
                        <span className="rubric-id">{item.id}</span>
                        {item.criterion}
                      </legend>
                      <p>{item.guidance}</p>
                      <div className="rubric-choices" role="radiogroup" aria-label={item.criterion}>
                        {(
                          [
                            ['pass', '通过'],
                            ['fail', '不通过'],
                            ['unknown', '待定'],
                          ] as Array<[RubricResult, string]>
                        ).map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={draft[item.id] === value}
                            className={draft[item.id] === value ? 'is-selected' : ''}
                            onClick={() => setDraft((current) => ({ ...current, [item.id]: value }))}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </fieldset>
                  ))}
                </div>
                <label className="review-note">
                  <span>审阅备注（可选）</span>
                  <textarea
                    rows={2}
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder="说明不确定项或需要补证的片段。"
                  />
                </label>
                <div className="panel-actions">
                  <button
                    type="button"
                    id="review-submit"
                    className="panel-button is-primary"
                    disabled={remaining > 0 || submitting}
                    title={remaining > 0 ? `还有 ${remaining} 项必答 rubric 未填写` : '演示提交'}
                    onClick={async () => {
                      setSubmitting(true)
                      try {
                        await onReview(draft, note)
                      } finally {
                        setSubmitting(false)
                      }
                    }}
                  >
                    {submitting ? '登记中…' : '提交审阅（演示）'}
                    {remaining > 0 ? ` · ${remaining}` : ''}
                  </button>
                </div>
                <p className="panel-note">提交后只写入内存夹具；不会生成 ReviewRecord，也不会自动采纳。</p>
              </>
            ) : (
              <div className="panel-empty">
                <strong>当前没有可填写的审阅</strong>
                <p>
                  {failed > 0
                    ? '机械检查失败，人工审阅入口关闭。'
                    : pending > 0
                      ? '机械检查尚未结束，人工审阅入口关闭。'
                      : skipped > 0
                        ? '机械检查存在跳过项（来源版本待确认），人工审阅入口关闭。'
                        : '候选尚未通过必需检查。'}
                </p>
              </div>
            )}
          </>
        ) : null}

        {activeTab === 'run' ? (
          <>
            <div className="panel-hero">
              <div className="panel-kicker">
                <WrenchIcon size={12} aria-hidden="true" />
                运行详情
              </div>
              <div className="panel-title">{task.runStatus}</div>
              <p className="panel-subtitle">{task.id} · 技术信息只在详情区展示</p>
            </div>

            <div className="panel-section">
              <div className="kv-rows">
                <div className="kv-row">
                  <span className="kv-key">runId</span>
                  <span className="kv-value mono">{task.runId ?? '—'}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">task rev</span>
                  <span className="kv-value">{task.revision}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">input rev</span>
                  <span className="kv-value">{task.inputRevision}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">投影</span>
                  <span className="kv-value">
                    {task.projection.state === 'complete' ? '完整' : '不完整'}
                    {task.projection.code ? ` · ${task.projection.code}` : ''}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">预算</span>
                  <span className="kv-value">
                    {formatTokens(task.budget.modelTokensUsed)} / {formatTokens(task.budget.modelTokensLimit)}{' '}
                    tokens · {task.budget.toolCalls} 次工具 · {task.budget.jobsAlive} 个 Job
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">hold</span>
                  <span className="kv-value">{formatTokens(task.budget.holdTokens)} tokens（未对账）</span>
                </div>
              </div>
              <div className="budget-bar" aria-hidden="true">
                <span
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round((task.budget.modelTokensUsed / task.budget.modelTokensLimit) * 100),
                    )}%`,
                  }}
                />
              </div>
            </div>

            {task.blockers.length > 0 ? (
              <div className="panel-section">
                <div className="panel-section-head">
                  关闭门禁
                  <span className="panel-section-meta">{task.blockers.length} 项</span>
                </div>
                <div className="blocker-rows">
                  {task.blockers.map((blocker) => (
                    <div className="blocker-row" key={blocker.code}>
                      <code>{blocker.code}</code>
                      <strong>{blocker.label}</strong>
                      <p>{blocker.detail}</p>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="panel-section">
              <div className="panel-section-head">操作可用性</div>
              <div className="status-rows">
                {task.actions.map((action) => (
                  <StatusRow
                    key={action.kind}
                    label={action.label}
                    value={action.enabled ? '可用' : action.reason ?? '不可用'}
                    tone={action.enabled ? 'active' : 'danger'}
                  />
                ))}
              </div>
            </div>

            <p className="panel-note">
              数据来自 MockSuperAgentBackend；未读取控制账本、模型日志或任务数据库。
            </p>
          </>
        ) : null}
      </div>
    </aside>
  )
}
