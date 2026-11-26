import {
  ArrowRightIcon,
  CaretRightIcon,
  CheckCircleIcon,
  ClockIcon,
  InfoIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react'
import type { SpaceState, WorkItem } from './types'
import { itemStateLabel, latestRunFor, workersForItem } from './store'

const RUN_STATUS_LABEL = {
  queued: '排队中',
  running: '执行中',
  delivered: '已完成',
  question: '等待补充',
  failed: '失败',
} as const

export function AuditLine({ item, userMessages }: { item: WorkItem; userMessages: number }) {
  const flowClicks = item.audit.filter((event) => event.kind === 'flow-click').length
  const workerOpens = item.audit.filter((event) => event.kind === 'worker-open').length
  return (
    <p className="sa-audit-line" data-testid="panel-audit">
      用户消息 <strong>{userMessages}</strong> · 流程按钮 <strong>{flowClicks}</strong> · Worker 打开{' '}
      <strong>{workerOpens}</strong>
    </p>
  )
}

export function DetailPanel({
  space,
  item,
  collapsed,
  onToggle,
  onOpenItem,
  onOpenWorker,
  onOpenQuestion,
  onFillExample,
  userMessages,
}: {
  space: SpaceState
  item: WorkItem | undefined
  collapsed: boolean
  onToggle: () => void
  onOpenItem: (itemId: string) => void
  onOpenWorker: (itemId: string, workerId: string) => void
  onOpenQuestion: () => void
  onFillExample: (text: string) => void
  userMessages: number
}) {
  if (collapsed) {
    return (
      <aside className="sa-panel is-collapsed" aria-label="当前进展（已收起）">
        <button className="sa-panel-toggle" onClick={onToggle} title="展开当前进展">
          <CaretRightIcon size={16} />
          <span>进展</span>
        </button>
      </aside>
    )
  }
  const latest = item?.versions.at(-1) ?? null
  const run = item ? latestRunFor(space, item.id) : undefined
  const question = item?.question ?? null
  const workers = item ? workersForItem(item) : []
  const queued = space.runs.filter((entry) => entry.status === 'queued').length
  return (
    <aside className="sa-panel" aria-label="当前进展与成果">
      <header className="sa-panel-head">
        <span>当前进展</span>
        <button className="sa-link" onClick={onToggle} aria-label="收起明细">
          收起明细
        </button>
      </header>
      <div className="sa-panel-scroll">
        {!item && (
          <p className="sa-panel-empty">
            还没有事项。左侧贴一组试用反馈，我会在这里显示进度、成果版本和需要你决定的问题。发送后可以离开，回来接着看。
          </p>
        )}
        {item && (
          <>
            <section className="sa-panel-section">
              <div className="sa-panel-title">
                <h3>{item.title}</h3>
                <span className={`sa-state ${item.state}`}>{itemStateLabel(item.state)}</span>
              </div>
              <p className="sa-panel-sub">
                {item.id} · {latest ? `v${latest.version}` : '尚未生成版本'} · 更新{' '}
                {new Date(item.updatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
              </p>
              <div className="sa-actions">
                <button className="sa-btn" onClick={() => onOpenItem(item.id)}>
                  打开事项 <ArrowRightIcon size={13} />
                </button>
              </div>
            </section>

            {run && (
              <section className="sa-panel-section" data-testid="panel-run">
                <h3>最近一次运行</h3>
                <p className="sa-run-line">
                  <span className={`sa-run sa-run-${run.status}`}>{RUN_STATUS_LABEL[run.status]}</span>
                  <span className={`sa-chip ${run.executor === 'service' ? 'sa-chip-service' : ''}`}>
                    {run.executor === 'act' ? 'Act' : run.executor === 'service' ? '本机 Worker' : '本地规则'}
                  </span>
                  <code>{run.id}</code>
                </p>
                {run.serviceRunId && (
                  <p className="sa-muted">
                    serviceRunId <code>{run.serviceRunId}</code>
                    {run.remoteStatus ? ` · ${run.remoteStatus}` : ''}
                  </p>
                )}
                <p className="sa-muted">
                  {run.kind === 'start' ? '首交' : run.kind === 'answer' ? '补材料' : run.kind === 'worker_constraint' ? 'Worker 约束' : '建议'}
                  {' · '}
                  第 {Math.min(run.stepIndex, run.steps.length)}/{run.steps.length} 步 · 第 {run.attempt} 次尝试
                </p>
                {run.paused && <p className="sa-muted">已暂停，重新打开后从第 {run.stepIndex + 1} 步继续。</p>}
                {run.restartedFromLegacy && (
                  <p className="sa-muted" data-testid="panel-restarted">
                    旧 S1 在途快照：保留运行与版本，已从第 1 步重启。
                  </p>
                )}
                {(run.resumedFrom ?? 0) > 0 && (
                  <p className="sa-muted" data-testid="panel-resumed">
                    已恢复：从第 {(run.resumedFrom ?? 0) + 1} 步继续。
                  </p>
                )}
                {run.failure && (
                  <p className="sa-error">
                    {run.failure.code} · {run.failure.message}
                  </p>
                )}
                <ol className="sa-panel-steps">
                  {run.steps.map((step) => (
                    <li key={step.id} className={step.status === 'done' ? 'is-done' : ''}>
                      <strong>
                        {step.status === 'done' ? '✓ ' : ''}
                        {step.label}
                      </strong>
                      <span>{step.detail || (step.status === 'done' ? '' : '等待')}</span>
                    </li>
                  ))}
                </ol>
              </section>
            )}

            <section className="sa-panel-section">
              <h3>需要你决定</h3>
              {question ? (
                <div className="sa-panel-question">
                  <p>
                    <WarningCircleIcon size={14} /> {question.text}
                  </p>
                  <p className="sa-muted">{question.answerHint}</p>
                  <div className="sa-actions">
                    <button className="sa-btn" onClick={onOpenQuestion}>
                      回到主对话回答
                    </button>
                    <button className="sa-btn" onClick={() => onFillExample(question.example)}>
                      填入示例
                    </button>
                  </div>
                </div>
              ) : (
                <p className="sa-muted">
                  <CheckCircleIcon size={14} /> 没有待你决定的问题。
                </p>
              )}
              {queued > 0 && (
                <p className="sa-muted">
                  <ClockIcon size={13} /> 还有 {queued} 条已接单的运行在排队；可以先离开。
                </p>
              )}
            </section>

            <section className="sa-panel-section">
              <h3>执行角色</h3>
              {workers.length === 0 ? (
                <p className="sa-muted">
                  {latest?.workers.length === 0 || (!latest && run && run.stepIndex < 3)
                    ? '这个规模由 SuperAgent 自己完成，没有拆 Worker。'
                    : '还没有可查看的分工快照。'}
                </p>
              ) : (
                workers.map((worker) => (
                  <button key={worker.id} className="sa-panel-worker" onClick={() => onOpenWorker(item.id, worker.id)}>
                    <span>
                      <strong>{worker.name}</strong>
                      <small>{worker.summary}</small>
                    </span>
                    <CaretRightIcon size={13} />
                  </button>
                ))
              )}
            </section>

            <section className="sa-panel-section">
              <h3>成果版本</h3>
              <ul className="sa-versions">
                {[...item.versions].reverse().map((version) => (
                  <li key={version.version}>
                    <span className={version.version === latest?.version ? 'sa-dot is-current' : 'sa-dot'} />
                    <button onClick={() => onOpenItem(item.id)}>
                      v{version.version} · {version.included.length} 条
                      <small>
                        {version.origin === 'initial' ? '首次交付' : version.origin === 'worker' ? 'Worker 约束' : '建议修订'} ·{' '}
                        {new Date(version.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                      </small>
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            <section className="sa-panel-section">
              <h3>验收记录</h3>
              <AuditLine item={item} userMessages={userMessages} />
              <p className="sa-muted">流程按钮指建单、分派、提交候选、批准、写审阅意见一类会推进流程的点击；本版不需要它们。</p>
            </section>
          </>
        )}

        <section className="sa-panel-section sa-panel-mode">
          <h3>
            <InfoIcon size={14} /> 执行方式
          </h3>
          {item?.act || run?.executor === 'act' ? (
            <>
              <p>
                <strong>Act · 本机受信 API</strong>：主对话的原文提交到 <code>POST /v1/inputs</code>；本机受信进程持有凭据，
                事项保存 requestId / operationId，重开或重启后按 <code>GET /v1/operations/:id</code> 读回。
              </p>
              <p>
                <strong>事实边界</strong>：受理、执行、交付分别是回执状态、effect 和交付域条目；已交付且有正文时，
                事项显示正文和下载入口，正文按 operation/delivery/执行来源绑定；历史 operation 没有正文时显示 missing，
                不会用其他回合或工具记录补写。
              </p>
              <p>
                <strong>重试</strong>：沿用同一 requestId；输入已保留，重试不会新建 Act operation。
              </p>
            </>
          ) : (
            <>
              <p>
                <strong>本地规则</strong>：反馈切分、归类、影响评分、引用回查都在本页计算，换材料结果就会变。
              </p>
              <p>
                <strong>运行生命周期</strong>：接单、步骤和终态都保存在浏览器里；刷新或关闭重开后，同一 runId 从最后完成的步骤继续，每版只交付一次。
              </p>
              <p>
                <strong>模拟协作</strong>：Worker 的拆分、派单和收取结果是同一进程内的顺序执行，不是独立 Agent。
              </p>
              <p>
                <strong>未接线</strong>：没有模型、Worker 服务、任务数据库或外部投递。
              </p>
            </>
          )}
          <p className="sa-muted">
            空间 {space.items.length} 个事项 · {space.runs.length} 次运行 · 本地浏览器存储 · 刷新不丢
          </p>
        </section>
      </div>
    </aside>
  )
}

export function StateBadge({ item, space }: { item: WorkItem; space?: SpaceState }) {
  const latest = item.versions.at(-1)
  const run = space ? latestRunFor(space, item.id) : undefined
  const label = itemStateLabel(item.state)
  const tone = item.state === 'failed' ? 'failed' : item.state === 'needs_input' ? 'needs_input' : 'delivered'
  return (
    <span className={`sa-state ${tone}`} data-run-status={run?.status}>
      {item.state === 'delivered' ? <CheckCircleIcon size={12} /> : item.state === 'failed' ? <WarningCircleIcon size={12} /> : <ClockIcon size={12} />}
      {label}
      {latest ? ` v${latest.version}` : ''}
    </span>
  )
}
