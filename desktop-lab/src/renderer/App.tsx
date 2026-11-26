import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { FileTextIcon, GearIcon, HouseIcon, MagnifyingGlassIcon, PlugsConnectedIcon, WarningCircleIcon, WrenchIcon } from '@phosphor-icons/react'
import type { ActionKind, ClientOperation, RubricResult } from '../shared/dto'
import { DraftStore, SPACE_ID, draftKey } from '../lab/types'
import type { ConnectionView, ConsultationView, G02Backend, InputMode, InputTarget, RouterHomeView, TargetOperation, WorkerTarget, WorkerView, WorkItemView } from '../lab/types'
import { ChromeBar, type ThemeMode } from './components/ChromeBar'
import { InspectorPanel, type PanelTab } from './components/InspectorPanel'
import { DraftRecovery } from './components/DraftRecovery'
import { TargetComposer } from './components/TargetComposer'
import { Connections, Consultation, LabPanel, Messages, StateLabel, WorkerLinks, WorkLink } from './components/LabViews'
import { QuestionCard } from './components/QuestionCard'
import { Toast, type ToastMessage } from './components/Toast'

type Route = { level: 'home' | 'attention' | 'results' | 'connections' | 'settings' } | { level: 'work'; workId: string } | { level: 'worker'; workId: string; workerId: string; assignmentRef: string; readonly?: boolean }
const param = (key: string) => new URLSearchParams(window.location.search).get(key)
const clamp = (n: number) => Math.min(560, Math.max(280, n))
const HOME_TABS: Array<[string, string]> = [['focus', '重点'], ['decisions', '待决定'], ['results', '成果'], ['team', '分工'], ['sources', '来源']]
const WORKER_TABS: Array<[string, string]> = [['role', '职责'], ['progress', '进展'], ['artifacts', '产物'], ['run', '运行']]

export function App({ backend, onLocalHandoff }: { backend: G02Backend; onLocalHandoff?: (title: string, goal: string) => void }) {
  const [route, setRoute] = useState<Route>(() => param('demoTask') ? { level: 'work', workId: param('demoTask')!.replace('T-', 'W-') } : { level: 'home' })
  const [home, setHome] = useState<RouterHomeView | null>(null)
  const [work, setWork] = useState<WorkItemView | null>(null)
  const [worker, setWorker] = useState<WorkerView | null>(null)
  const [connections, setConnections] = useState<ConnectionView[]>([])
  const [consultation, setConsultation] = useState<ConsultationView | null>(null)
  const [about, setAbout] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [theme, setTheme] = useState<ThemeMode>(() => param('theme') === 'dark' ? 'dark' : 'light')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [, refreshDrafts] = useState(0)
  const [panelCollapsed, setPanelCollapsed] = useState(param('panel') === 'collapsed')
  const [panelWidth, setPanelWidth] = useState(Number(param('panelWidth')) > 0 ? clamp(Number(param('panelWidth'))) : 288)
  const [panel, setPanel] = useState(param('panelTab') ?? (param('demoTask') ? 'candidate' : 'focus'))
  const [dragging, setDragging] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [toast, setToast] = useState<ToastMessage | null>(null)
  const [conflicts, setConflicts] = useState<Record<string, TargetOperation>>({})
  const [receipts, setReceipts] = useState<Record<string, TargetOperation>>({})
  const drafts = useRef(new DraftStore())
  const scroll = useRef<HTMLDivElement>(null)
  const seq = useRef(0)
  const routeKey = JSON.stringify(route)
  const nextId = () => `g02-${Date.now().toString(36)}-${++seq.current}`
  useEffect(() => { document.documentElement.dataset.theme = theme }, [theme])
  useEffect(() => backend.subscribe(() => setReload(n => n + 1)), [backend])
  useEffect(() => {
    let active = true
    setLoading(true)
    void (async () => {
      try {
        const nextHome = await backend.readRouterHome(SPACE_ID)
        const nextConnections = await backend.readConnections(SPACE_ID)
        const workId = 'workId' in route ? route.workId : about
        const nextWork = workId ? await backend.readWork(workId) : null
        const nextWorker = route.level === 'worker' ? await backend.readWorker(route.workerId, route.assignmentRef) : null
        if (!active) return
        setHome(nextHome); setConnections(nextConnections); setWork(nextWork); setWorker(nextWorker); setError('')
      } catch (cause) { if (active) setError(String(cause)) }
      finally { if (active) setLoading(false) }
    })()
    return () => { active = false }
  }, [backend, routeKey, about, reload])
  useEffect(() => { if (home && !loading) window.__SAP_READY__ = true }, [home, loading])
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0 }, [routeKey, consultation?.consultationId])
  const messageCount = route.level === 'worker' ? worker?.messages.length : route.level === 'work' ? work?.messages.length : home?.messages.length
  useEffect(() => { if (messageCount && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight }, [messageCount])
  useEffect(() => {
    if (!dragging) return
    const move = (e: globalThis.MouseEvent) => setPanelWidth(clamp(window.innerWidth - e.clientX))
    const up = () => { setDragging(false); document.body.style.cursor = ''; document.body.style.userSelect = '' }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
    return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
  }, [dragging])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); document.querySelector<HTMLInputElement>('.sidebar-search input')?.focus() }
      if (e.altKey && ['1', '2', '3'].includes(e.key)) { e.preventDefault(); const selector = e.key === '1' ? '.sidebar' : e.key === '2' ? '#composer-input' : '.shell-right'; if (e.key === '3') setPanelCollapsed(false); setTimeout(() => document.querySelector<HTMLElement>(selector)?.focus(), 50) }
    }
    window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key)
  }, [])
  useEffect(() => {
    if (!window.sapShell) return
    const off = window.sapShell.onMaximized(setMaximized)
    void window.sapShell.windowControl('is-maximized').then(v => setMaximized(!!v?.maximized))
    return off
  }, [])
  function navigate(next: Route) {
    setRoute(next); setConsultation(null)
    setPanel(next.level === 'work' ? 'candidate' : next.level === 'worker' ? 'role' : 'focus')
  }
  function openWork(id: string) { navigate({ level: 'work', workId: id }) }
  async function openWorker(id: string) {
    try { const w = await backend.readWorker(id); navigate({ level: 'worker', workId: w.parentWorkId, workerId: id, assignmentRef: w.assignmentRef }); return true }
    catch (e) { setError(String(e)); return false }
  }
  async function viewOriginalTarget(target: InputTarget, readonly = false) {
    if (target.kind !== 'worker') return
    try {
      const w = await backend.readWorker(target.workItemId, target.assignmentRef)
      navigate({ level: 'worker', workId: w.parentWorkId, workerId: w.workItemId, assignmentRef: target.assignmentRef, readonly })
    } catch (e) { setError(String(e)) }
  }
  async function refreshConflict(op: TargetOperation) {
    if (op.target.kind !== 'worker') return
    // Always use the rejected request's recipient, never the currently displayed Worker.
    if (!await openWorker(op.target.workItemId)) return
    setConflicts(current => { const next = { ...current }; if (next[draftKey(op.target)]?.clientRequestId === op.clientRequestId) delete next[draftKey(op.target)]; return next })
  }
  function onResize(e: MouseEvent) { e.preventDefault(); setDragging(true); document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none' }
  function report(op: TargetOperation) {
    const key = draftKey(op.target)
    setReceipts(current => ({ ...current, [key]: op }))
    setToast({ id: ++seq.current, tone: op.result.ok ? 'info' : 'danger', title: op.result.ok ? '模拟受理' : '模拟冲突 / 拒绝', message: `${op.targetLabel} · ${op.clientRequestId}\n${op.result.message}`, code: op.result.code })
    setConflicts(current => {
      const next = { ...current }
      if (!op.result.ok && ['E_TARGET_STALE', 'E_TASK_REVISION_CONFLICT'].includes(op.result.code)) next[key] = op
      else delete next[key]
      return next
    })
    return op.result.ok
  }
  function reportLegacy(op: ClientOperation, label: string, id: string) {
    setToast({ id: ++seq.current, tone: op.result.applied ? 'info' : 'danger', title: op.result.applied ? '模拟受理' : '模拟拒绝', message: `${label} · ${id} · ${op.result.message}`, code: op.result.code })
  }
  async function taskAction(kind: ActionKind) {
    if (!work) return
    const id = nextId()
    if (kind === 'pause' || kind === 'cancel' || kind === 'resume') report(await backend.submitTaskControl({ workId: work.id, kind, expectedTaskRevision: work.task.revision, clientRequestId: id }))
    else reportLegacy(await backend.submitAction({ taskId: work.taskId, kind, expectedTaskRevision: work.task.revision }), `Task · ${work.title}`, id)
  }
  async function review(rubric: Record<string, RubricResult>, note: string) {
    if (!work?.task.candidate) return
    reportLegacy(await backend.submitReview({ taskId: work.taskId, candidateId: work.task.candidate.id, candidateDigest: work.task.candidate.digest, expectedTaskRevision: work.task.revision, rubric, note }), `Task · ${work.title}`, nextId())
  }
  async function answer(questionId: string, optionId: string | undefined, text: string) {
    if (!work) return
    reportLegacy(await backend.answerQuestion({ taskId: work.taskId, questionId, optionId, text, expectedTaskRevision: work.task.revision }), worker?.name ?? `协调者 · ${work.title}`, nextId())
  }
  async function consult() { setConsultation(await backend.requestDesignConsultation(work && 'workId' in route ? `decision-${work.id}` : 'decision-router-home')) }
  if (!home) return <div className="boot-screen"><h1>SuperAgentPi</h1><p>{error || '正在加载离线模拟工作台…'}</p></div>
  const inWork = route.level === 'work' || route.level === 'worker'
  const selectedWork = inWork ? route.workId : null
  const task = work?.task
  const target: InputTarget = route.level === 'worker' && worker
    ? { kind: 'worker', spaceId: SPACE_ID, taskId: worker.taskId, workItemId: worker.workItemId, assignmentRef: route.assignmentRef }
    : { kind: 'router', spaceId: SPACE_ID, threadId: route.level === 'work' ? `router-work-${work?.id}` : home.threadId, ...(work && (route.level === 'work' || about) ? { taskId: work.taskId, workItemId: work.id } : {}) }
  const label = target.kind === 'worker' ? `发送给${worker?.name}` : target.workItemId ? `发送给协调者 · 关于：${work?.title}` : '交给协调者'
  const safeBinding = !loading && (!about || inWork || work?.id === about) && (route.level !== 'worker' || (worker?.workItemId === route.workerId && worker?.assignmentRef === route.assignmentRef)) && (!inWork || work?.id === route.workId)
  const readOnly = route.level === 'worker' && route.readonly
  const key = draftKey(target)
  const conflict = safeBinding ? conflicts[key] : undefined
  const receipt = safeBinding ? receipts[key] : undefined
  const otherConflicts = Object.values(conflicts).filter(op => draftKey(op.target) !== key && op.target.kind === 'worker')
  const rightTrack = panelCollapsed ? '40px' : `min(${panelWidth}px, max(280px, calc(100vw - ${sidebarCollapsed ? 0 : 260}px - 420px)))`
  const send = async (text: string, mode: InputMode) => {
    if (!safeBinding || readOnly) return false
    return report(await backend.submitTargetInput({ target, mode, payload: { text }, expected: { taskRevision: work?.task.revision, assignmentVersion: worker?.assignmentVersion }, clientRequestId: nextId() }))
  }
  const team = work ? <WorkerLinks workers={work.workers} onOpen={id => void openWorker(id)} /> : null
  const diagnostics = work ? <div className="lab-diagnostics">
    <p className="panel-note">模拟场景控制 · 仅进程内改变夹具</p>
    <button id="demo-advance" className="panel-button" onClick={() => void backend.demoAdvanceRun(work.id)}>模拟 compact / 恢复</button>
    <button id="demo-old-candidate" className="panel-button" disabled={!work.candidateGate.stale} title="先模拟立即调整，才有陈旧要求版本的候选" onClick={() => void backend.demoPublishOldCandidate(work.id)}>模拟旧候选发布</button>
    {route.level === 'worker' && worker && <button id="demo-replace" className="panel-button" onClick={() => void backend.demoReplaceWorker(worker.workItemId)}>模拟替换当前 Worker</button>}
    {(worker ? [worker] : work.workers).map(w => <details className="run-collapsed" open key={w.workItemId}><summary>{w.name} · 历史执行记录</summary>{w.history.map(h => <div className="history-entry" key={h.runId}><span>{h.event}</span><code>{h.runId}</code><code>Session · {h.sessionId}</code></div>)}</details>)}
    {worker && <p className="panel-note">assignmentRef: {worker.assignmentRef}<br />assignmentVersion: {worker.assignmentVersion}<br />epoch: 未知（未接线）</p>}
  </div> : null
  const questionEvent = task?.timeline.find(e => e.kind === 'question')
  const showComposer = ['home', 'work', 'worker'].includes(route.level) && !consultation
  return <div className="app-viewport" data-still={param('still') === '1' ? 'true' : undefined} data-theme={theme} data-level={route.level}>
    <ChromeBar projectName="研究空间" theme={theme} sidebarCollapsed={sidebarCollapsed} panelCollapsed={panelCollapsed} maximized={maximized}
      onToggleTheme={() => setTheme(v => v === 'light' ? 'dark' : 'light')} onToggleSidebar={() => setSidebarCollapsed(v => !v)} onTogglePanel={() => setPanelCollapsed(v => !v)}
      onWindowAction={action => { void window.sapShell?.windowControl(action).then(v => { if (v) setMaximized(v.maximized) }) }} />
    <div className="shell" style={{ gridTemplateColumns: `${sidebarCollapsed ? 0 : 260}px minmax(0,1fr) ${rightTrack}` }}>
      {!sidebarCollapsed ? <div className="shell-left"><aside className="sidebar" tabIndex={-1} aria-label="工作台导航">
        <div className="sidebar-search-block"><div className="sidebar-search"><MagnifyingGlassIcon size={14} /><input aria-label="搜索工作事项" placeholder="搜索工作事项" value={search} onChange={e => setSearch(e.target.value)} /></div></div>
        <div className="sidebar-scroll"><div className="sidebar-section">
          <button id="nav-home" className={`nav-row ${route.level === 'home' ? 'is-active' : ''}`} onClick={() => navigate({ level: 'home' })}><HouseIcon size={16} />工作台</button>
          <button id="nav-attention" className={`nav-row ${route.level === 'attention' ? 'is-active' : ''}`} onClick={() => navigate({ level: 'attention' })}><WarningCircleIcon size={16} />需要我处理<span className="sidebar-attention-count">{home.attention.length}</span></button>
        </div><section className="sidebar-section"><div className="sidebar-section-head"><span className="sidebar-section-title">工作事项</span><span className="sidebar-section-count">{home.works.length}</span></div>
          {home.works.filter(w => `${w.title} ${w.goal}`.includes(search)).map((w, index, all) => <button key={w.id} id={`task-${w.taskId}`} className={`task-row ${selectedWork === w.id ? 'is-selected' : ''}`} aria-selected={selectedWork === w.id} onClick={() => openWork(w.id)} onKeyDown={e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const next = all[Math.min(all.length - 1, Math.max(0, index + (e.key === 'ArrowDown' ? 1 : -1)))]; openWork(next.id); document.getElementById(`task-${next.taskId}`)?.focus() } }}>
            <FileTextIcon size={14} /><span className="task-main"><span className="task-title">{w.title}</span><span className="task-meta"><StateLabel state={w.state} requiresAdoption={w.requiresAdoption} reviewSubmitted={w.reviewSubmitted} /></span></span>
          </button>)}</section>
          <div className="sidebar-section"><button id="nav-results" className="nav-row" onClick={() => navigate({ level: 'results' })}><FileTextIcon size={16} />成果与资料</button><button id="nav-connections" className="nav-row" onClick={() => navigate({ level: 'connections' })}><PlugsConnectedIcon size={16} />来源与连接</button></div>
        </div><div className="sidebar-footer"><button id="nav-settings" className="sidebar-settings" onClick={() => navigate({ level: 'settings' })}><GearIcon size={14} />设置 / 诊断</button><div className="sidebar-footer-note">离线模拟 · 不读取任务数据库</div></div>
      </aside></div> : <div />}
      <div className="shell-center"><main className="main-chat-column">
        <header className="task-bar"><div className="task-bar-main">
          <nav className="task-breadcrumb" aria-label="面包屑"><button id="breadcrumb-home" onClick={() => navigate({ level: 'home' })}>协调者</button>{inWork && work && <><span>→</span><button id="breadcrumb-work" onClick={() => openWork(work.id)}>{work.title}</button></>}{route.level === 'worker' && worker && <><span>→</span><span>{worker.name}</span></>}</nav>
          <div className="task-heading-line"><h1 className="task-heading">{consultation ? '设计复核' : route.level === 'home' ? '协调者' : route.level === 'attention' ? '需要我处理' : route.level === 'connections' ? '来源与连接 · QQ' : route.level === 'results' ? '成果与资料' : route.level === 'settings' ? '设置 / 诊断' : route.level === 'worker' ? worker?.name : work?.title}</h1>{inWork && work && <StateLabel state={work.state} requiresAdoption={work.candidateGate.stale} reviewSubmitted={work.reviewSubmitted} />}</div>
          <div className="task-subline">{inWork ? route.level === 'worker' ? worker?.responsibility : '目标、要求与决策持续保留，按需进入执行分工。' : '持续交流，按需形成工作事项。'}</div>
        </div><div className="task-actions">{consultation ? <button className="task-action" onClick={() => setConsultation(null)}>返回工作台</button> : <button id="design-review" className="task-action" onClick={() => void consult()}>设计复核</button>}
          {route.level === 'work' && task?.actions.filter(a => ['pause', 'resume', 'cancel'].includes(a.kind)).map(a => <button key={a.kind} data-task-action={a.kind} className="task-action" disabled={!a.enabled} title={a.reason ?? '仅模拟意图，未执行'} onClick={() => void taskAction(a.kind)}>{a.kind === 'pause' ? '暂停 Task' : a.kind === 'cancel' ? '取消 Task' : '恢复 Task'}</button>)}
        </div></header>
        {error && <div className="error-banner" role="alert">{error}</div>}
        {otherConflicts.length > 0 && <div className="other-conflicts" role="status">{otherConflicts.map((op, i) => <button id={i === 0 ? 'view-conflict-target' : undefined} key={op.clientRequestId} className="panel-link" onClick={() => void viewOriginalTarget(op.target)}>查看原目标冲突 · {op.targetLabel} · {op.clientRequestId}</button>)}</div>}
        <div className="timeline-viewport" ref={scroll}><div className="timeline-content lab-content">
          <div className="timeline-demo-banner"><WarningCircleIcon size={12} />模拟数据 · 所有动作仅登记内存；未投递、未采用、未执行</div>
          {consultation ? <Consultation view={consultation} /> : <>
            {route.level === 'home' && <><div className="section-kicker">当前重点</div><p className="timeline-prose">我们继续推进研究方案。来源核验和对比撰写正在分工进行；有几处需要你决定的事项，我会留在这里。<br />你可以直接讨论，不必先选择任务。</p>
              <WorkLink work={home.works[0]} onOpen={() => openWork('W-101')} />
              <div className="section-kicker section-space">需要你决定</div>{home.attention.slice(0, 2).map(a => <button className="attention-line" key={a.id} onClick={() => a.workerId ? void openWorker(a.workerId) : openWork(a.workId)}><WarningCircleIcon size={14} /><span><strong>{a.label}</strong> · {a.detail}</span><span>查看 →</span></button>)}
              <div className="section-kicker section-space">最近成果</div><button className="result-link" onClick={() => openWork('W-106')}><FileTextIcon size={15} /><span>事实边界说明 · v4<small>历史模拟采纳，仍需核对收尾阻塞</small></span>→</button>
              <div className="about-picker"><label htmlFor="about-work">讨论归属</label><select id="about-work" value={about ?? ''} onChange={e => setAbout(e.target.value || null)}><option value="">暂不关联事项</option>{home.works.map(w => <option value={w.id} key={w.id}>关于：{w.title}</option>)}</select></div>
              {about && work && <div className="about-notice">关于：{work.title} · 本段讨论归属此事项。</div>}
              <Messages messages={about && work ? work.messages : home.messages} />
            </>}
            {route.level === 'attention' && home.attention.map(a => <button className="attention-line large" data-attention={a.id} key={a.id} onClick={() => a.source ? navigate({ level: 'connections' }) : a.workerId ? void openWorker(a.workerId) : openWork(a.workId)}><WarningCircleIcon size={16} /><span><strong>{a.label}</strong><small>{a.detail}</small></span>→</button>)}
            {route.level === 'results' && home.results.map(r => <button className="result-link" key={r.title} onClick={() => openWork(r.workId)}><FileTextIcon size={16} /><span>{r.title}<small>{r.note}</small></span>→</button>)}
            {route.level === 'connections' && <Connections connections={connections} onWork={openWork} />}
            {route.level === 'settings' && <><h2>离线原型</h2><p>G0.2 · 0.3.0-g0.2。没有控制服务、真实 QQ、顾问模型或 Pi 连接。</p><p>所有业务数据在刷新窗口后重置。草稿只保存在本次页面内存。</p><button className="panel-button" onClick={() => setTheme(t => t === 'light' ? 'dark' : 'light')}>切换浅 / 深色</button></>}
            {route.level === 'work' && work && <>
              <div className="section-kicker">目标</div><p className="timeline-prose">{work.goal}</p>
              {onLocalHandoff && <button className="panel-button" onClick={() => onLocalHandoff(work.title, work.goal)}>将目标带入协作工作台 →</button>}
              <h2>必需需求 · v{work.requirementVersion}</h2><ul className="requirement-list">{task?.requirements.map(r => <li key={r.id}><strong>{r.label}</strong><span>{r.detail}</span></li>)}</ul>
              <details className="requirement-history"><summary>需求版本演变 · {work.requirementHistory.length} 条</summary>{work.requirementHistory.map((h, i) => <p key={i}>v{h.version} · {h.summary}</p>)}</details>
              <h2>执行分工</h2>{team}
              <div className={`candidate-gate ${work.candidateGate.stale ? 'is-stale' : ''}`}>{work.candidateGate.message}</div>
              <h2>候选与证据</h2><button className="result-link" onClick={() => { setPanel('candidate'); setPanelCollapsed(false) }}><FileTextIcon size={16} /><span>{task?.candidate ? `候选 v${task.candidate.version} · ${task.candidate.summary}` : '候选资料未齐'}<small>{task?.candidate?.evidence.length ?? 0} 条证据 · 查看候选与门禁 →</small></span></button>
              {questionEvent?.kind === 'question' && <QuestionCard key={task?.id} event={questionEvent} question={task?.question} onAnswer={answer} />}
              <h2>决策记录</h2>{work.decisions.map(d => <p key={d}>{d}</p>)}<button className="panel-link" onClick={() => void consult()}>查看独立设计复核</button>
              <h2>当前阻塞</h2>{task?.blockers.length ? task.blockers.map(b => <p className="work-blocker" key={b.code}><WarningCircleIcon size={13} />{b.label}</p>) : <p>当前没有已知阻塞；候选仍需检查与审阅。</p>}
              <Messages messages={work.messages} />
            </>}
            {route.level === 'worker' && worker && work && <>
              <div className="section-kicker">当前职责</div><p className="timeline-prose">{worker.responsibility}</p><p className="adopted-version">采用要求 v{worker.adoptedRequirementVersion} · 当前要求 v{worker.requiredVersion}（模拟历史）</p>
              <p className="timeline-prose">{worker.progress}</p><div className={`candidate-gate ${work.candidateGate.stale ? 'is-stale' : ''}`}>{work.candidateGate.message}</div>
              {!worker.active && <div className="stale-warning">历史分配已结束。{readOnly ? '只读详情，输入已禁用。' : '页面保留原发送目标；发送会返回冲突，不会自动改收件人。'}<button id="view-old-readonly" className="panel-link" onClick={() => setRoute({ ...route, readonly: true })}>只读查看旧 Worker</button></div>}
              {conflict && <div className="stale-warning" role="alert"><strong>{conflict.result.code} · 目标过期/冲突</strong><p>{conflict.result.message}</p><p>原目标：{conflict.targetLabel}</p><button id="refresh-target" className="panel-button" onClick={() => void refreshConflict(conflict)}>刷新目标，手动重发</button><p className="panel-note">新分配使用独立草稿；刷新后可查看旧草稿，并明确复制到当前目标。</p></div>}
              {readOnly && <button id="return-current-worker" className="panel-button" onClick={() => void openWorker(worker.workItemId)}>返回当前分配</button>}
              {worker.active && target.kind === 'worker' && <DraftRecovery key={target.assignmentRef} target={target as WorkerTarget} drafts={drafts.current} onView={t => void viewOriginalTarget(t, true)} onChange={() => refreshDrafts(n => n + 1)} />}
              <h2>工具 / Job · 模拟记录</h2>{worker.tools.map((t, i) => <details className="worker-tool" key={i}><summary><WrenchIcon size={12} />{t.label}</summary><p>{t.detail}</p></details>)}
              {questionEvent?.kind === 'question' && <QuestionCard key={worker.assignmentRef} readOnlyReason={!worker.active ? '旧 Worker 已结束；请刷新目标后回答' : undefined} event={questionEvent} question={task?.question} onAnswer={answer} />}
              <h2>产物</h2>{worker.artifacts.map(a => <p key={a}>{a}</p>)}
              <button className="panel-link" onClick={() => { setPanel('run'); setPanelCollapsed(false) }}>历史执行记录 → 运行 / 诊断</button>
              <Messages messages={worker.messages} />
            </>}
          </>}
          {receipt && <details className="operation-receipt"><summary>最近模拟回执 · {receipt.targetLabel} · {receipt.clientRequestId}</summary><p>{receipt.result.message}</p><pre>{JSON.stringify({ target: receipt.target, expected: receipt.expected, clientRequestId: receipt.clientRequestId, mode: receipt.mode, state: receipt.state, registration: receipt.registration ?? '未受理' }, null, 2)}</pre></details>}
        </div></div>
        {showComposer && <TargetComposer key={draftKey(target)} target={target} label={label} drafts={drafts.current} onDraftChange={() => refreshDrafts(n => n + 1)} disabled={!safeBinding ? '正在读取目标…' : readOnly ? '旧 Worker 已结束；只读详情不能发送' : undefined} onSend={send} onClearAbout={route.level === 'home' && about ? () => setAbout(null) : undefined} />}
      </main></div>
      <div className={`shell-right-column ${panelCollapsed ? 'is-collapsed' : ''}`}>
        {route.level === 'work' && task ? <InspectorPanel task={task} activeTab={panel as PanelTab} collapsed={panelCollapsed} still onTabChange={setPanel} onToggleCollapse={() => setPanelCollapsed(v => !v)} onResizeStart={onResize} onReview={review} onAction={kind => void taskAction(kind)} team={team} diagnostics={diagnostics} />
          : <LabPanel tabs={route.level === 'worker' ? WORKER_TABS : HOME_TABS} active={panel} collapsed={panelCollapsed} onTab={setPanel} onToggle={() => setPanelCollapsed(v => !v)} onResize={onResize}>
            {route.level === 'worker' && worker ? <>
              {panel === 'role' && <><h2>{worker.name}</h2><p>{worker.responsibility}</p><p>采用要求 v{worker.adoptedRequirementVersion}</p><p>当前要求 v{worker.requiredVersion}</p><button className="panel-link" onClick={() => openWork(worker.parentWorkId)}>返回工作事项</button>{team}</>}
              {panel === 'progress' && <><h2>当前进展</h2><StateLabel state={worker.state} requiresAdoption={work?.candidateGate.stale} reviewSubmitted={work?.reviewSubmitted} /><p>{worker.progress}</p>{task?.blockers.map(b => <p key={b.code}>{b.label}</p>)}</>}
              {panel === 'artifacts' && <><h2>产物与待验收</h2>{worker.artifacts.map(a => <p key={a}>{a}</p>)}<button className="panel-button" disabled title="G0.2 无采纳权限">采纳此版本</button></>}
              {panel === 'run' && <>{diagnostics}<dl className="worker-diagnostics"><dt>taskRevision</dt><dd>{task?.revision}</dd><dt>inputRevision</dt><dd>{task?.inputRevision}</dd><dt>projection</dt><dd>{task?.projection.state}</dd><dt>budget / hold</dt><dd>{task?.budget.modelTokensUsed} / {task?.budget.holdTokens}</dd></dl></>}
            </> : <>
              {panel === 'focus' && <><div className="panel-kicker">当前重点</div><h2>研究方案</h2><p>{home.focus}</p><button className="panel-link" onClick={() => openWork('W-101')}>查看工作事项 →</button><div className="panel-section"><h2>需要留意</h2>{home.unknowns.map(u => <p key={u}>{u}</p>)}</div><div className="panel-section"><h2>来源覆盖</h2>{home.coverage.map(c => <p key={c}>{c}</p>)}</div></>}
              {panel === 'decisions' && home.attention.map(a => <button className="panel-work-link" key={a.id} onClick={() => a.source ? navigate({ level: 'connections' }) : a.workerId ? void openWorker(a.workerId) : openWork(a.workId)}><strong>{a.label}</strong><span>{a.detail}</span></button>)}
              {panel === 'results' && home.results.map(r => <button className="panel-work-link" key={r.title} onClick={() => openWork(r.workId)}><strong>{r.title}</strong><span>{r.note}</span></button>)}
              {panel === 'team' && <><h2>研究方案 · 执行分工</h2><button className="panel-work-link" onClick={() => void openWorker('W-101-source')}>来源核验 Worker →</button><button className="panel-work-link" onClick={() => void openWorker('W-101-write')}>对比撰写 Worker →</button></>}
              {panel === 'sources' && <>{home.coverage.map(c => <p key={c}>{c}</p>)}<button className="panel-link" onClick={() => navigate({ level: 'connections' })}>查看 QQ 来源与缺口 →</button></>}
            </>}
          </LabPanel>}
      </div>
    </div>
    <footer className="statusbar"><span>离线模拟</span><span>·</span><span>G0.2 工作台</span><span className="statusbar-right">内存 mock · 未连接控制服务 / Pi / QQ / 顾问模型</span></footer>
    {toast && <Toast toast={toast} onClose={() => setToast(null)} />}
  </div>
}
