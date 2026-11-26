import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChatCircleDotsIcon,
  ClockCounterClockwiseIcon,
  GearIcon,
  NotePencilIcon,
  SquaresFourIcon,
  StackIcon,
  TrayIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react'
import {
  EXAMPLE_FEEDBACK,
  STORE_KEY,
  Runtime,
  itemAudit,
} from './store'
import type { SpaceState } from './types'
import { DEFAULT_SERVICE_URL } from './service/protocol'
import { normalizeServiceUrl } from './service/client'
import type { ActHealth } from './service/act'
import { Composer, Conversation } from './Conversation'
import { DetailPanel } from './Panels'
import { BoardPage, ItemDetailPage, ResultsPage, SettingsPage, TeamPage, WorkerPage } from './Pages'
import { LegacyBoard } from './LegacyBoard'
import './superagent.css'

export type Route =
  | { name: 'chat' }
  | { name: 'board' }
  | { name: 'item'; itemId: string }
  | { name: 'team' }
  | { name: 'worker'; itemId: string; workerId: string }
  | { name: 'results' }
  | { name: 'legacy' }
  | { name: 'settings' }

const PAGE_LABEL: Record<Route['name'], string> = {
  chat: 'SuperAgent 对话',
  board: '看板',
  item: '工作事项',
  team: '分工',
  worker: 'Worker 详情',
  results: '成果',
  legacy: '旧看板（v1）',
  settings: '设置 / 诊断',
}

declare global {
  interface Window {
    __SAP_S1__?: {
      release: () => void
      gate: () => unknown
      pause: () => void
      resume: () => void
      state: () => unknown
      snapshot: () => unknown
      submit: (input: { text: string; requestId?: string; kind?: string; itemId?: string; workerId?: string }) => Promise<unknown>
      retry: (runId: string) => Promise<unknown>
      retryArchive: (itemId: string) => Promise<unknown>
      guide: (runId: string, workerId: string, text: string, requestId?: string) => Promise<unknown>
    }
  }
}

function runtimeOptions() {
  const params = new URLSearchParams(window.location.search)
  return {
    manualGate: params.get('testGate') === '1',
    faultStep: params.get('faultStep') ?? undefined,
    paceMs: Number(params.get('paceMs') ?? 0) || 0,
    leaseMs: Number(params.get('leaseMs') ?? 0) || 6000,
  }
}

export interface ExecutorPreference {
  mode: 'local' | 'service' | 'act'
  url: string
}

const EXECUTOR_KEY = 'superagentpi/executor/v1'

function readExecutorPreference(): ExecutorPreference {
  const params = new URLSearchParams(window.location.search)
  const queryAct = params.get('act')
  if (queryAct !== null) {
    return { mode: 'act', url: normalizeServiceUrl(queryAct) ?? 'http://127.0.0.1:8899' }
  }
  const queryService = params.get('service')
  if (queryService !== null) {
    const url = normalizeServiceUrl(queryService) ?? DEFAULT_SERVICE_URL
    return { mode: 'service', url }
  }
  try {
    const raw = localStorage.getItem(EXECUTOR_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as ExecutorPreference
      if (parsed.mode === 'act') {
        return { mode: 'act', url: normalizeServiceUrl(parsed.url) ?? 'http://127.0.0.1:8899' }
      }
      if (parsed.mode === 'service') {
        return { mode: 'service', url: normalizeServiceUrl(parsed.url) ?? DEFAULT_SERVICE_URL }
      }
      if (parsed.mode === 'local') return { mode: 'local', url: normalizeServiceUrl(parsed.url) ?? DEFAULT_SERVICE_URL }
    }
  } catch {
    /* fall through to offline */
  }
  return { mode: 'local', url: DEFAULT_SERVICE_URL }
}

export function Workbench() {
  const [bootExecutor] = useState(readExecutorPreference)
  const [executor, setExecutor] = useState<ExecutorPreference>(bootExecutor)
  const [runtime] = useState(
    () =>
      new Runtime(localStorage, {
        ...runtimeOptions(),
        serviceUrl: bootExecutor.mode === 'service' ? bootExecutor.url : null,
        actUrl: bootExecutor.mode === 'act' ? bootExecutor.url : null,
      }),
  )
  const [space, setSpace] = useState<SpaceState | null>(null)
  const [bootError, setBootError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(true)
  const [route, setRoute] = useState<Route>({ name: 'chat' })
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [workerError, setWorkerError] = useState('')
  const [workerSending, setWorkerSending] = useState(false)
  const [guidanceError, setGuidanceError] = useState('')
  const [guidanceSending, setGuidanceSending] = useState(false)
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const [recoveryCode, setRecoveryCode] = useState('')
  const [recoveryError, setRecoveryError] = useState('')
  const [recovering, setRecovering] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [settingsMessage, setSettingsMessage] = useState('')
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null)
  const [retryingArchiveItemId, setRetryingArchiveItemId] = useState<string | null>(null)
  const [archiveError, setArchiveError] = useState<{ itemId: string; message: string } | null>(null)
  const [retryingActItemId, setRetryingActItemId] = useState<string | null>(null)
  const [actError, setActError] = useState<{ itemId: string; message: string } | null>(null)
  const [healthRefresh, setHealthRefresh] = useState(0)
  const [serviceHealth, setServiceHealth] = useState<{
    state: 'unknown' | 'ok' | 'down'
    detail: string
    externalAgent?: ActHealth['externalAgent']
  }>({
    state: executor.mode === 'local' ? 'ok' : 'unknown',
    detail: executor.mode === 'local' ? '离线规则引擎' : '尚未检查',
  })
  const thread = useRef<HTMLDivElement | null>(null)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  function changeExecutor(next: ExecutorPreference) {
    const normalized: ExecutorPreference = {
      mode: next.mode,
      url: normalizeServiceUrl(next.url) ?? (next.mode === 'act' ? 'http://127.0.0.1:8899' : DEFAULT_SERVICE_URL),
    }
    setExecutor(normalized)
    setHealthRefresh((value) => value + 1)
    runtime.setServiceUrl(normalized.mode === 'service' ? normalized.url : null)
    runtime.setActUrl(normalized.mode === 'act' ? normalized.url : null)
    try {
      localStorage.setItem(EXECUTOR_KEY, JSON.stringify(normalized))
    } catch {
      /* preference is best effort */
    }
    setServiceHealth({
      state: normalized.mode === 'local' ? 'ok' : 'unknown',
      detail: normalized.mode === 'local' ? '离线规则引擎' : '尚未检查',
    })
  }

  useEffect(() => {
    if (executor.mode !== 'service' || !space) return
    const unreachable = space.runs.some(
      (run) => run.status === 'failed' && run.failure?.code === 'E_SERVICE_UNAVAILABLE',
    )
    if (unreachable) {
      setServiceHealth((current) =>
        current.state === 'down' ? current : { state: 'down', detail: '最近一次运行无法连接本机 Worker' },
      )
    }
  }, [space, executor.mode])

  useEffect(() => {
    if (executor.mode === 'local') {
      setServiceHealth({ state: 'ok', detail: '离线规则引擎' })
      return
    }
    let alive = true
    const check = async () => {
      const result: Pick<ActHealth, 'ok' | 'detail' | 'externalAgent'> = executor.mode === 'act' ? await runtime.checkAct() : await runtime.checkService()
      if (alive) {
        setServiceHealth({
          state: result.ok ? 'ok' : 'down',
          detail: result.detail,
          externalAgent: result.externalAgent,
        })
      }
    }
    void check()
    const timer = setInterval(() => void check(), 5000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [executor.mode, executor.url, runtime, healthRefresh])

  useEffect(() => {
    let alive = true
    const off = runtime.subscribe((next) => setSpace(next))
    runtime
      .init()
      .then((state) => {
        if (!alive) return
        setSpace(state)
        setLoading(false)
      })
      .catch((cause) => {
        if (!alive) return
        setBootError(cause instanceof Error ? cause.message : String(cause))
        setLoading(false)
      })
    const onPageHide = () => runtime.pauseForUnload()
    const onPageShow = () => runtime.resume()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') runtime.resume()
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    document.addEventListener('visibilitychange', onVisibility)
    const params = new URLSearchParams(window.location.search)
    if (params.get('testGate') === '1' || params.get('faultStep') || params.get('testApi') === '1') {
      window.__SAP_S1__ = {
        release: () => runtime.releaseGate(),
        gate: () => runtime.gateState(),
        pause: () => runtime.pauseForUnload(),
        resume: () => runtime.resume(),
        state: () => JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null'),
        snapshot: () => runtime.snapshot(),
        submit: (input) => runtime.submit(input as Parameters<Runtime['submit']>[0]),
        retry: (runId) => runtime.retry(runId),
        retryArchive: (itemId: string) => runtime.archiveItem(itemId),
        guide: (runId, workerId, text, requestId) =>
          runtime.guideWorker(
            runtime.snapshot().runs.find((run) => run.id === runId)?.itemId ?? '',
            workerId,
            text,
            { runId, requestId },
          ),
      }
    }
    return () => {
      alive = false
      off()
      runtime.dispose()
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      document.removeEventListener('visibilitychange', onVisibility)
      delete window.__SAP_S1__
    }
  }, [runtime])

  useEffect(() => {
    if (route.name === 'chat' && thread.current) thread.current.scrollTop = thread.current.scrollHeight
  }, [route.name, space?.messages.length, space?.revision])

  function flash(message: string) {
    setNotice(message)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => setNotice(''), 5000)
  }

  const activeRuns = useMemo(
    () => (space ? space.runs.filter((run) => run.status === 'running' || run.status === 'queued') : []),
    [space],
  )

  const currentItem = useMemo(() => {
    if (!space) return undefined
    if (route.name === 'item' || route.name === 'worker') {
      return space.items.find((item) => item.id === route.itemId)
    }
    if (selectedId) {
      const selected = space.items.find((item) => item.id === selectedId)
      if (selected) return selected
    }
    const latestRun = [...space.runs].sort((a, b) => b.order - a.order)[0]
    if (latestRun) {
      const item = space.items.find((entry) => entry.id === latestRun.itemId)
      if (item) return item
    }
    return [...space.items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  }, [space, route, selectedId])

  const currentUserMessages = useMemo(() => {
    if (!space || !currentItem) return 0
    return itemAudit(space, currentItem.id).userMessages
  }, [space, currentItem])

  function fillComposer(text: string) {
    setDraft(text)
    setRoute({ name: 'chat' })
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>('#sa-input')?.focus()
    })
  }

  function focusComposer() {
    setRoute({ name: 'chat' })
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>('#sa-input')?.focus()
    })
  }

  const checkingActDestination = executor.mode === 'act' && serviceHealth.state === 'unknown'

  async function send() {
    if (!space || !draft.trim() || sending || checkingActDestination) return
    const text = draft
    setSending(true)
    setError('')
    try {
      const outcome = await runtime.submit({ text })
      if (outcome.ok) {
        setDraft((current) => (current === text ? '' : current))
        setRoute({ name: 'chat' })
        if (outcome.duplicate) flash('这次触发和上一条完全相同，只接了一次；已回到原运行。')
        else if (outcome.notice) flash('这条消息已在对话里回复；没有新建运行。')
      } else {
        setError(outcome.error ?? '提交没有完成，草稿保留。')
      }
    } catch (cause) {
      setError('保存失败：' + (cause instanceof Error ? cause.message : String(cause)) + ' 草稿保留，可重试。')
    } finally {
      setSending(false)
    }
  }

  async function openWorker(itemId: string, workerId: string) {
    await runtime.openWorker(itemId, workerId)
    setWorkerError('')
    setRoute({ name: 'worker', itemId, workerId })
  }

  async function submitWorkerConstraint(text: string) {
    if (!space || route.name !== 'worker' || !text.trim() || workerSending) return
    setWorkerSending(true)
    setWorkerError('')
    try {
      const outcome = await runtime.submit({
        text,
        kind: 'worker_constraint',
        itemId: route.itemId,
        workerId: route.workerId,
      })
      if (outcome.ok) setRoute({ name: 'chat' })
      else setWorkerError(outcome.error ?? '约束没有接单，草稿保留。')
    } catch (cause) {
      setWorkerError('保存失败：' + (cause instanceof Error ? cause.message : String(cause)))
    } finally {
      setWorkerSending(false)
    }
  }

  async function submitWorkerGuidance(text: string): Promise<boolean> {
    if (!space || route.name !== 'worker' || !text.trim() || guidanceSending) return false
    setGuidanceSending(true)
    setGuidanceError('')
    try {
      const result = await runtime.guideWorker(route.itemId, route.workerId, text.trim())
      if (!result.ok) setGuidanceError(result.message)
      return Boolean(result.receipt)
    } catch (cause) {
      setGuidanceError('指导没有送达：' + (cause instanceof Error ? cause.message : String(cause)))
      return false
    } finally {
      setGuidanceSending(false)
    }
  }

  async function recover() {
    if (recovering || !recoveryCode.trim()) return
    setRecovering(true)
    setRecoveryError('')
    try {
      const result = await runtime.recoverItem(recoveryCode)
      if (!result.ok) {
        setRecoveryError(result.error ?? '没有找回这个事项。')
        return
      }
      setRecoveryOpen(false)
      setRecoveryCode('')
      setSelectedId(result.itemId ?? null)
      setRoute({ name: 'chat' })
      flash(`已找回本机事项 ${result.itemId ?? ''}（${result.versions ?? 0} 个版本）`)
    } finally {
      setRecovering(false)
    }
  }

  async function retry(runId: string) {
    if (retryingRunId) return
    setRetryingRunId(runId)
    setError('')
    try {
      const outcome = await runtime.retry(runId)
      if (!outcome.ok) setError(outcome.error ?? '重试没有接单。')
      else setRoute({ name: 'chat' })
    } finally {
      setRetryingRunId(null)
    }
  }

  async function retryArchive(itemId: string) {
    if (retryingArchiveItemId) return
    setRetryingArchiveItemId(itemId)
    setArchiveError(null)
    try {
      const outcome = await runtime.archiveItem(itemId)
      if (!outcome.ok) {
        setArchiveError({ itemId, message: outcome.message })
        return
      }
      flash(outcome.message)
    } catch (cause) {
      setArchiveError({ itemId, message: '补存没有完成：' + (cause instanceof Error ? cause.message : String(cause)) })
    } finally {
      setRetryingArchiveItemId(null)
    }
  }

  async function retryAct(itemId: string) {
    if (retryingActItemId) return
    setRetryingActItemId(itemId)
    setActError(null)
    try {
      const outcome = await runtime.retryAct(itemId)
      if (!outcome.ok) {
        setActError({ itemId, message: outcome.message })
        return
      }
      flash(outcome.message)
    } catch (cause) {
      setActError({ itemId, message: 'Act 重试没有完成：' + (cause instanceof Error ? cause.message : String(cause)) })
    } finally {
      setRetryingActItemId(null)
    }
  }

  async function reset() {
    try {
      await runtime.reset()
      setBootError('')
      setSettingsMessage('已重置 SuperAgent 数据；旧看板数据未改动。')
      setRoute({ name: 'chat' })
      setSelectedId(null)
    } catch (cause) {
      setSettingsMessage('重置失败：' + (cause instanceof Error ? cause.message : String(cause)))
    }
  }

  if (loading) {
    return (
      <div className="sa-boot">
        <div>
          <h1>SuperAgent</h1>
          <p>正在读取本地事项与运行状态…</p>
        </div>
      </div>
    )
  }

  if (bootError || !space) {
    return (
      <div className="sa-boot">
        <div>
          <h1>SuperAgent</h1>
          <p role="alert">{bootError || '浏览器没有打开本地存储。请用普通窗口重新打开这个页面。'}</p>
          <div className="sa-actions">
            <button className="sa-primary" onClick={() => void reset()}>
              重置 SuperAgent 数据
            </button>
            <button className="sa-btn" onClick={() => setRoute({ name: 'legacy' })}>
              打开旧看板（v1）
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (route.name === 'legacy') return <LegacyBoard onBack={() => setRoute({ name: 'chat' })} />

  return (
    <div className="sa" data-route={route.name}>
      <aside className="sa-rail">
        <div className="sa-brand">
          <span>
            <StackIcon size={23} weight="fill" />
          </span>
          SuperAgentPi
        </div>
        <div className="sa-space">
          <i /> 本地工作空间 · 离线
        </div>
        <nav aria-label="工作台导航">
          <button
            id="nav-chat"
            aria-current={route.name === 'chat' ? 'page' : undefined}
            onClick={() => setRoute({ name: 'chat' })}
          >
            <ChatCircleDotsIcon size={19} />
            对话
            <span className="sa-nav-badge">{space.items.length}</span>
          </button>
          <button
            id="nav-board"
            aria-current={route.name === 'board' || route.name === 'item' ? 'page' : undefined}
            onClick={() => setRoute({ name: 'board' })}
          >
            <SquaresFourIcon size={19} />
            看板
          </button>
          <button
            id="nav-team"
            aria-current={route.name === 'team' || route.name === 'worker' ? 'page' : undefined}
            onClick={() => setRoute({ name: 'team' })}
          >
            <UsersThreeIcon size={19} />
            分工
          </button>
          <button id="nav-results" aria-current={route.name === 'results' ? 'page' : undefined} onClick={() => setRoute({ name: 'results' })}>
            <TrayIcon size={19} />
            成果
          </button>
        </nav>
        <div className="sa-rail-foot">
          <button id="nav-legacy" onClick={() => setRoute({ name: 'legacy' })}>
            <ClockCounterClockwiseIcon size={18} />
            旧看板（v1）
          </button>
          <button id="nav-settings" onClick={() => setRoute({ name: 'settings' })}>
            <GearIcon size={18} />
            设置 / 诊断
          </button>
          <small>本地规则 · 运行可恢复</small>
        </div>
      </aside>

      <div className="sa-main">
        <header className="sa-topbar">
          <span className="sa-crumb">
            SuperAgentPi <b>/</b> {PAGE_LABEL[route.name]}
          </span>
          <span className="sa-top-actions">
            {activeRuns.length > 0 && (
              <span className="sa-chip sa-running" data-testid="active-runs">
                {activeRuns.some((run) => run.status === 'running') ? '执行中' : '排队中'} · {activeRuns.length}
              </span>
            )}
            <button
              className={`sa-chip sa-mode ${executor.mode === 'service' ? (serviceHealth.state === 'ok' ? 'is-online' : 'is-offline') : ''}`}
              id="executor-mode"
              title={executor.mode === 'service' ? serviceHealth.detail : '当前使用页面内规则引擎'}
              onClick={() => setRoute({ name: 'settings' })}
            >
              {executor.mode === 'service'
                ? `服务 · ${executor.url.replace(/^https?:\/\//, '')}${serviceHealth.state === 'ok' ? ' · 在线' : serviceHealth.state === 'down' ? ' · 不可达' : ''}`
                : executor.mode === 'act'
                  ? `Act · ${executor.url.replace(/^https?:\/\//, '')}${serviceHealth.state === 'ok' ? ' · 在线' : serviceHealth.state === 'down' ? ' · 不可达' : ''}`
                  : '离线 · 本地规则'}
            </button>
            <button className="sa-link" id="recover-item" data-testid="recover-item" onClick={() => setRecoveryOpen((value) => !value)}>
              找回本机事项
            </button>
            {route.name === 'chat' && (
              <button className="sa-link" id="toggle-panel" onClick={() => setPanelCollapsed((value) => !value)}>
                {panelCollapsed ? '展开明细' : '收起明细'}
              </button>
            )}
          </span>
        </header>
        {error && (
          <p className="sa-error-banner" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="sa-notice-banner" role="status">
            {notice}
          </p>
        )}
        {executor.mode === 'service' && serviceHealth.state === 'down' && (
          <p className="sa-error-banner" role="status" data-testid="service-down-banner">
            本机 Worker 不可达：{serviceHealth.detail}。已交付版本和材料仍在本地；
            <button className="sa-link" onClick={() => changeExecutor({ ...executor, mode: 'local' })}>
              切回离线模式
            </button>
            后可先继续试用。
          </p>
        )}
        {executor.mode === 'act' && serviceHealth.state === 'down' && (
          <p className="sa-error-banner" role="status" data-testid="act-down-banner">
            Act 本机服务不可达：{serviceHealth.detail}。已发送的输入和 requestId 仍在本地；
            重试会复用同一身份。启动 <code>npm run service:act</code> 后可继续查询。
          </p>
        )}

        {route.name === 'chat' && (
          <div className="sa-chat">
            <div className="sa-chat-body">
              <main className="sa-chat-center">
                <header className="sa-chat-head">
                  <div>
                    <h1>SuperAgent</h1>
                    <p>同一对话里接下工作、推进执行、检查结果并交付。发送后可以离开，回来接着看；需要过程细节时再打开看板、分工或某个 Worker。</p>
                  </div>
                </header>
                {recoveryOpen && (
                  <section className="sa-recover-panel" data-testid="recover-panel">
                    <h2>从本机 Worker 找回事项</h2>
                    <p className="sa-muted">
                      输入之前交付卡里签发的本机恢复码。恢复只读服务已落盘的事项与版本，不会新建运行或版本。
                    </p>
                    <div className="sa-recover-row">
                      <input
                        id="recovery-code"
                        data-testid="recovery-code"
                        value={recoveryCode}
                        onChange={(event) => setRecoveryCode(event.target.value)}
                        placeholder="S4A-XXXX-XXXX"
                        autoComplete="off"
                      />
                      <button id="recovery-submit" data-testid="recovery-submit" className="sa-primary" disabled={!recoveryCode.trim() || recovering} onClick={() => void recover()}>
                        {recovering ? '找回中…' : '找回事项'}
                      </button>
                      <button className="sa-link" onClick={() => setRecoveryOpen(false)}>
                        取消
                      </button>
                    </div>
                    {recoveryError && <p className="sa-error">{recoveryError}</p>}
                  </section>
                )}
                <div className="sa-thread-wrap" ref={thread} data-testid="thread-scroll">
                  <Conversation
                    space={space}
                    serviceMode={executor.mode === 'service'}
                    onOpenItem={(itemId) => setRoute({ name: 'item', itemId })}
                    onOpenWorker={openWorker}
                    onFill={fillComposer}
                    onRetry={(runId) => void retry(runId)}
                    retryingRunId={retryingRunId}
                    onRetryArchive={(itemId) => void retryArchive(itemId)}
                    retryingItemId={retryingArchiveItemId}
                    archiveError={archiveError}
                    onRetryAct={(itemId) => void retryAct(itemId)}
                    retryingActItemId={retryingActItemId}
                    actError={actError}
                  />
                  {space.items.length === 0 && (
                    <div className="sa-start">
                      <p className="sa-muted">没有材料时我不会编清单。可以先填入一小段示例，或直接贴你自己的反馈。</p>
                      <button className="sa-btn" data-testid="fill-example" onClick={() => fillComposer(EXAMPLE_FEEDBACK)}>
                        <NotePencilIcon size={15} /> 填入一段示例反馈
                      </button>
                    </div>
                  )}
                </div>
                {executor.mode === 'act' && serviceHealth.externalAgent && (
                  <p className="sa-delivery-note" role="status" data-testid="act-agent-destination">
                    发送后，Act 会将这份材料交给 {serviceHealth.externalAgent.provider} 的 {serviceHealth.externalAgent.model} 模型。
                    外部端点为 {serviceHealth.externalAgent.baseUrl}。
                  </p>
                )}
                <Composer
                  value={draft}
                  onChange={setDraft}
                  onSend={() => void send()}
                  sending={sending || checkingActDestination}
                  hint={checkingActDestination ? '正在确认 Act 材料发送目的地…'
                    : executor.mode === 'act' && serviceHealth.state === 'down'
                      ? '目的地暂未确认。若宿主启用了外部模型，材料可能会发给该模型。'
                      : undefined}
                />
              </main>
              <DetailPanel
                space={space}
                item={currentItem}
                collapsed={panelCollapsed}
                onToggle={() => setPanelCollapsed((value) => !value)}
                onOpenItem={(itemId) => setRoute({ name: 'item', itemId })}
                onOpenWorker={openWorker}
                onOpenQuestion={() => {
                  focusComposer()
                }}
                onFillExample={fillComposer}
                userMessages={currentUserMessages}
              />
            </div>
          </div>
        )}

        {route.name === 'board' && (
          <div className="sa-page">
            <BoardPage
              space={space}
              onOpenItem={(itemId) => setRoute({ name: 'item', itemId })}
              onHome={() => setRoute({ name: 'chat' })}
              onLegacy={() => setRoute({ name: 'legacy' })}
            />
          </div>
        )}

        {route.name === 'item' &&
          (() => {
            const item = space.items.find((entry) => entry.id === route.itemId)
            if (!item) return <div className="sa-page"><p className="sa-muted">事项不存在。</p></div>
            return (
              <div className="sa-page">
                <ItemDetailPage
                  item={item}
                  space={space}
                  serviceMode={executor.mode === 'service'}
                  onBack={() => setRoute({ name: 'board' })}
                  onHome={() => setRoute({ name: 'chat' })}
                  onOpenWorker={openWorker}
                  onRetry={(runId) => void retry(runId)}
                  retryingRunId={retryingRunId}
                  onRetryArchive={(itemId) => void retryArchive(itemId)}
                  retryingArchive={retryingArchiveItemId === item.id}
                  archiveError={archiveError?.itemId === item.id ? archiveError.message : undefined}
                  onRetryAct={(itemId) => void retryAct(itemId)}
                  retryingAct={retryingActItemId === item.id}
                  actError={actError?.itemId === item.id ? actError.message : undefined}
                />
              </div>
            )
          })()}

        {route.name === 'team' && (
          <div className="sa-page">
            <TeamPage
              space={space}
              onOpenWorker={openWorker}
              onOpenItem={(itemId) => setRoute({ name: 'item', itemId })}
              onHome={() => setRoute({ name: 'chat' })}
            />
          </div>
        )}

        {route.name === 'worker' &&
          (() => {
            const item = space.items.find((entry) => entry.id === route.itemId)
            if (!item) return <div className="sa-page"><p className="sa-muted">事项不存在。</p></div>
            return (
              <div className="sa-page">
                <WorkerPage
                  item={item}
                  space={space}
                  workerId={route.workerId}
                  onBack={() => setRoute({ name: 'team' })}
                  onHome={() => setRoute({ name: 'chat' })}
                  onOpenItem={() => setRoute({ name: 'item', itemId: item.id })}
                  onSubmit={(text) => void submitWorkerConstraint(text)}
                  error={workerError}
                  sending={workerSending}
                  onGuide={(text) => submitWorkerGuidance(text)}
                  guidanceError={guidanceError}
                  guidanceSending={guidanceSending}
                />
              </div>
            )
          })()}

        {route.name === 'results' && (
          <div className="sa-page">
            <ResultsPage
              space={space}
              onOpenItem={(itemId) => setRoute({ name: 'item', itemId })}
              onHome={() => setRoute({ name: 'chat' })}
            />
          </div>
        )}

        {route.name === 'settings' && (
          <div className="sa-page">
            <SettingsPage
              onReset={() => void reset()}
              onLegacy={() => setRoute({ name: 'legacy' })}
              onHome={() => setRoute({ name: 'chat' })}
              message={settingsMessage}
              executor={executor}
              onExecutorChange={changeExecutor}
              health={serviceHealth}
              onCheck={() => setHealthRefresh((value) => value + 1)}
            />
          </div>
        )}
      </div>
    </div>
  )
}
