import type { MouseEvent, ReactNode } from 'react'
import { CaretRightIcon, FileTextIcon, RobotIcon, WarningCircleIcon, WrenchIcon } from '@phosphor-icons/react'
import type { ConnectionView, ConsultationView, LabMessage, WorkSummary, WorkerView } from '../../lab/types'
import { MODE_LABELS } from '../../lab/types'
import { stateMeta } from '../../shared/states'

export function StateLabel({ state, requiresAdoption, reviewSubmitted }: { state: WorkSummary['state']; requiresAdoption?: boolean; reviewSubmitted?: boolean }) {
  if (requiresAdoption) return <span className="task-state" data-tone="waiting"><span aria-hidden="true">!</span>新要求尚未采用</span>
  if (state === 'pending_review' && reviewSubmitted) return <span className="task-state" data-tone="review"><span aria-hidden="true">◐</span>审阅已提交 · 待门禁</span>
  const meta = stateMeta(state)
  return <span className="task-state" data-tone={meta.tone}><span aria-hidden="true">{meta.icon}</span>{meta.label}</span>
}
export function WorkLink({ work, onOpen }: { work: WorkSummary; onOpen: () => void }) {
  return <button className="inline-work" data-work={work.id} onClick={onOpen}>
    <FileTextIcon size={17} /><span><strong>{work.title}</strong><small>{work.goal}</small></span><StateLabel state={work.state} requiresAdoption={work.requiresAdoption} reviewSubmitted={work.reviewSubmitted} /><CaretRightIcon size={13} />
  </button>
}
export function WorkerLinks({ workers, onOpen }: { workers: WorkerView[]; onOpen: (id: string) => void }) {
  return <div className="worker-links">{workers.map(w => <button className="worker-link" data-worker={w.workItemId} key={w.workItemId} onClick={() => onOpen(w.workItemId)}>
    <RobotIcon size={16} /><span><strong>{w.name}</strong><small>{w.responsibility}</small><small>采用要求 v{w.adoptedRequirementVersion} · {w.requiredVersion !== w.adoptedRequirementVersion ? '新要求尚未采用' : '与当前要求一致（模拟）'}</small></span><CaretRightIcon size={12} />
  </button>)}</div>
}
export function Messages({ messages }: { messages: LabMessage[] }) {
  return <>{messages.map(m => <div className="timeline-row timeline-user-row lab-message" data-message-id={m.id} key={m.id}>
    <div><div className="timeline-user-bubble">{m.text}</div><div className="timeline-user-meta"><span>模拟受理 · {MODE_LABELS[m.mode]} · {m.targetLabel}</span><code>{m.clientRequestId}</code></div></div>
  </div>)}</>
}
export function Connections({ connections, onWork }: { connections: ConnectionView[]; onWork: (id: string) => void }) {
  return <div className="connections-view"><p className="timeline-prose">QQ 来源只提供工作线索。以下连接与接收样本全部为手写 mock。</p>
    {connections.map(c => <section className="connection" data-capability={c.capability} key={c.id}>
      <h2>{c.name}<span className="capability-label">{c.label}</span></h2>
      <p className="coverage"><WarningCircleIcon size={13} />{c.coverage}</p>
      <details className="connection-details" open><summary>连接范围与缺口</summary><dl>
        <dt>机器人 / 空间</dt><dd>{c.botId} · {c.spaceId}</dd><dt>群 / 私聊</dt><dd>{c.bindings.join(' · ')}</dd>
        <dt>最后成功事件</dt><dd>{c.lastEvent}</dd><dt>断线缺口</dt><dd>{c.gap}</dd><dt>发言规则 / 预算</dt><dd>{c.speechRule} · {c.budget}</dd>
      </dl></details>
      {c.events.map(e => <article className="source-event" data-event-id={e.eventId} key={e.eventId}>
        <div className="section-kicker">{e.kind === 'mention' ? '@ 入站' : '全量入站'} · {e.eventId}{e.duplicates > 0 && <span> · 已去重（重复 {e.duplicates} 次）</span>}</div>
        <p>{e.text}</p><button className="panel-link" onClick={() => onWork(e.workId)}>{e.suggestion} →</button>
      </article>)}
    </section>)}
    <p className="panel-note">不调用 QQ API，不创建 inbox/outbox；未授权执行，未修改 Task。</p><button className="panel-button" disabled title="G0.2 没有 QQ 发送端口">发送群消息（未接线）</button>
  </div>
}
export function Consultation({ view }: { view: ConsultationView }) {
  return <section className="consultation-view">
    <div className="section-kicker">模拟咨询 · {view.consultationId}</div><p className="consult-session">{view.sessionLabel}（记录文案，未启动模型）</p>
    <h2>independent · 独立意见</h2><p className="panel-note">第一阶段未提供 Router 推荐结论；所有内容为手写夹具。</p>
    {view.independent.map(f => <article className="finding" key={f.id}><strong>{f.id} · {f.finding}</strong><p className="finding-evidence">依据：{f.evidence}</p><p><span className="response-label">Router · {f.response}</span>{f.reason}</p></article>)}
    <h2>compare · Router 摘要对照</h2><p>{view.compare}</p><h2>未解决分歧</h2><ul>{view.unresolved.map(u => <li key={u}>{u}</li>)}</ul>
    <div className="advisor-permissions"><p>顾问意见不是授权；下列操作均无权限。</p><div className="lab-actions">{view.prohibited.map(p => <button className="panel-button" key={p} disabled title="顾问只有咨询权限；不能修改任务、预算、验收或执行">{p}</button>)}</div></div>
  </section>
}
export function LabPanel({ tabs, active, collapsed, onTab, onToggle, onResize, children }: {
  tabs: Array<[string, string]>; active: string; collapsed: boolean; onTab: (tab: string) => void; onToggle: () => void; onResize: (e: MouseEvent) => void; children: ReactNode
}) {
  if (collapsed) return <aside className="panel-rail" aria-label="右侧面板（已收起）">{tabs.map(([id, label]) => <button className="panel-rail-btn" key={id} title={label} aria-label={`打开${label}面板`} onClick={() => { onTab(id); onToggle() }}><WrenchIcon size={14} /></button>)}</aside>
  return <aside className="shell-right" tabIndex={-1} aria-label="上下文面板"><div id="panel-resize" className="panel-resize-handle" role="separator" aria-label="调整面板宽度" onMouseDown={onResize} />
    <div className="panel-tabs-wrap"><div className="panel-tabs" role="tablist">{tabs.map(([id, label], index) => <button className="panel-tab" role="tab" data-panel-tab={id} aria-selected={id === active} tabIndex={id === active ? 0 : -1} key={id} onClick={() => onTab(id)} onKeyDown={e => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return
      e.preventDefault(); const next = tabs[(index + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length][0]; onTab(next); document.querySelector<HTMLElement>(`[data-panel-tab="${next}"]`)?.focus()
    }}>{label}</button>)}</div><button className="chrome-btn" aria-label="收起右侧面板" onClick={onToggle}>›</button></div>
    <div className="panel-body">{children}</div>
  </aside>
}
