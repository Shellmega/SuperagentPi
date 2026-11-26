import { useEffect, useRef, useState } from 'react'
import {
  ArrowRightIcon,
  ArrowsLeftRightIcon,
  DownloadSimpleIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SquaresFourIcon,
  StackIcon,
  TrayIcon,
  UsersThreeIcon,
  XIcon,
} from '@phosphor-icons/react'
import {
  agents,
  stages,
  owner,
  newTask,
  transition,
  loadBoard,
  saveBoard,
  storageKey,
} from '../workspace'
import type { Board, Role, Task, Worker } from '../workspace'
import '../workspace.css'

function Avatar({ role }: { role: Role }) {
  return (
    <span aria-hidden="true" className={'wa av-' + role}>
      {agents[role].short}
    </span>
  )
}

function Badge({ task }: { task: Task }) {
  return <span className={'wbadge bs' + task.stage}>{stages[task.stage]}</span>
}

function Export({ task }: { task: Task }) {
  function download() {
    const final = task.events.at(-1)!
    const body = [
      '# ' + task.title,
      '## 目标',
      task.goal,
      '## 成果 v' + task.version,
      task.candidate,
      '## 演示审阅记录',
      final.text,
      '## 交接历史',
      ...task.events.map((e) => e.at + ' · ' + agents[e.role].name + ' · ' + e.text),
    ].join('\n\n')
    const url = URL.createObjectURL(new Blob([body], { type: 'text/markdown;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'SuperAgentPi-' + task.id + '.md'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <button className="wbtn" onClick={download}>
      <DownloadSimpleIcon /> 导出成果
    </button>
  )
}

function Detail({ task, change }: { task: Task; change: (next: Task) => boolean }) {
  const [note, setNote] = useState('')
  const [worker, setWorker] = useState<Worker>(task.worker)
  function apply(kind: 'submit' | 'return' | 'accept') {
    if (change(transition(task, { type: kind, note }))) setNote('')
  }
  return (
    <>
      <div className="wmeta">
        <span>事项详情</span>
        <Badge task={task} />
      </div>
      <h2>{task.title}</h2>
      <p className="wgoal">{task.goal}</p>
      <div className="wowner">
        <Avatar role={owner(task)} />
        <div>
          <small>{task.stage === 3 ? '归档负责人' : '当前负责人'}</small>
          <strong>{agents[owner(task)].name}</strong>
        </div>
      </div>
      {!!task.version && (
        <details className="wcandidate" open>
          <summary>候选成果 · v{task.version}</summary>
          <p>{task.candidate}</p>
        </details>
      )}
      {task.stage === 0 ? (
        <div className="wform">
          <label>
            执行者
            <select value={worker} onChange={(e) => setWorker(e.target.value as Worker)}>
              <option value="builder">实施 Agent</option>
              <option value="research">研究 Agent</option>
            </select>
          </label>
          <button className="wprimary" onClick={() => change(transition(task, { type: 'assign', worker }))}>
            确认分派 <ArrowRightIcon />
          </button>
        </div>
      ) : task.stage === 3 ? (
        <Export task={task} />
      ) : (
        <div className="wform">
          <label>
            {task.stage === 1 ? '候选成果' : '审阅意见'}
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={task.stage === 1 ? '写下可以交给审阅者的成果…' : '写下通过或退回的理由…'}
              rows={3}
            />
          </label>
          <div className="wactions">
            {task.stage === 2 && (
              <button className="wbtn" disabled={!note.trim()} onClick={() => apply('return')}>
                退回修改
              </button>
            )}
            <button disabled={!note.trim()} className="wprimary" onClick={() => apply(task.stage === 1 ? 'submit' : 'accept')}>
              {task.stage === 1 ? '提交候选' : '通过并交付'} <ArrowRightIcon />
            </button>
          </div>
        </div>
      )}
      <h3 className="wsub">
        交接记录 <small>{task.events.length}</small>
      </h3>
      <ol className="whistory">
        {[...task.events].reverse().map((e, i) => (
          <li key={task.events.length - i}>
            <i />
            <div>
              <strong>{agents[e.role].name}</strong>
              <time>
                {new Date(e.at).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </time>
              <p>{e.text}</p>
            </div>
          </li>
        ))}
      </ol>
    </>
  )
}

function CreateDialog({
  close,
  submit,
  initial,
}: {
  close: () => void
  submit: (title: string, goal: string) => void
  initial: { title: string; goal: string }
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [title, setTitle] = useState(initial.title)
  const [goal, setGoal] = useState(initial.goal)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog className="wdialog" ref={ref} onCancel={close}>
      <form
        className="wform"
        onSubmit={(e) => {
          e.preventDefault()
          submit(title, goal)
        }}
      >
        <header>
          <h2>新建事项</h2>
          <button type="button" aria-label="关闭对话框" onClick={close}>
            <XIcon />
          </button>
        </header>
        <label>
          事项名称
          <input autoFocus required maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          交付目标
          <textarea required rows={4} value={goal} onChange={(e) => setGoal(e.target.value)} />
        </label>
        <button className="wprimary" disabled={!title.trim() || !goal.trim()}>
          创建事项 <ArrowRightIcon />
        </button>
      </form>
    </dialog>
  )
}

type Page = 'board' | 'team' | 'results'

export function LegacyBoard({ onBack }: { onBack: () => void }) {
  const [init] = useState(() => {
    try {
      return { board: loadBoard(), error: '' }
    } catch {
      return {
        board: null,
        error: '浏览器未能打开旧的本地看板。请检查该页面的存储权限，或换用普通浏览窗口。',
      }
    }
  })
  const [board, setBoard] = useState<Board | null>(init.board)
  const [error, setError] = useState(init.error)
  const [page, setPage] = useState<Page>('board')
  const [selected, select] = useState(board?.tasks[0]?.id)
  const [query, search] = useState('')
  const [creating, create] = useState<{ title: string; goal: string } | null>(null)
  const [stage, filter] = useState<number | null>(null)
  useEffect(() => {
    function sync(e: StorageEvent) {
      if (e.key === storageKey || e.key === null) {
        try {
          setBoard(loadBoard())
          setError('')
        } catch {
          setError('无法读取更新，请检查本地存储。')
        }
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  const tasks = board?.tasks ?? []
  function commit(next: Task[]) {
    try {
      if (!board) return false
      setBoard(saveBoard(board, next))
      setError('')
      return true
    } catch (e) {
      setError('保存失败。' + String(e))
      return false
    }
  }
  function open(t: Task) {
    search('')
    filter(null)
    select(t.id)
    setPage('board')
  }
  const pages = [
    ['board', '事项总览', SquaresFourIcon],
    ['team', 'Agent 团队', UsersThreeIcon],
    ['results', '交付成果', TrayIcon],
  ] as const
  const visible = tasks.filter(
    (t) =>
      (stage === null || stage === t.stage) &&
      (t.title + ' ' + t.goal + ' ' + agents[t.worker].name).includes(query.trim()),
  )
  const active = visible.find((t) => t.id === selected) ?? visible[0]
  return (
    <div className="wb">
      <aside className="wrail">
        <div className="wbrand">
          <span>
            <StackIcon size={23} weight="fill" />
          </span>
          SuperAgentPi
        </div>
        <div className="wspace">
          <i /> 本地工作空间 · 旧看板 v1
        </div>
        <nav>
          {pages.map(([id, label, Icon]) => (
            <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}>
              <Icon size={19} />
              {label}
            </button>
          ))}
        </nav>
        <div className="wrailfoot">
          <button id="legacy-back" onClick={onBack}>
            <ArrowRightIcon size={18} style={{ transform: 'rotate(180deg)' }} />
            返回主对话
          </button>
          <small>上一版手动流程 · 仅用于继续查看旧事项</small>
        </div>
      </aside>
      <div className="wmain">
        <header className="wtop">
          <span>
            SuperAgentPi <b>/</b> 旧看板（v1）
          </span>
          <span className="woff">
            <i /> 离线 · 上一版手动流程
          </span>
        </header>
        <main className="wbody">
          <header className="wtitle">
            <div>
              <h1>{page === 'board' ? '协作工作台' : page === 'team' ? 'Agent 团队' : '交付成果'}</h1>
              <p>
                {page === 'board'
                  ? '这是上一版的手动流程，用于继续查看旧事项；新工作请在 SuperAgent 对话里完成。'
                  : page === 'team'
                    ? '查看角色职责与当前负责的事项。'
                    : '查看审阅通过的旧成果，或导出交接记录。'}
              </p>
            </div>
            <button className="wprimary" disabled={!board} onClick={() => create({ title: '', goal: '' })}>
              <PlusIcon /> 新建事项
            </button>
          </header>
          {error && (
            <p role="alert" className="werror">
              {error}
            </p>
          )}
          {page === 'board' && (
            <>
              <div className="wpipeline">
                {stages.map((s, i) => (
                  <button
                    key={s}
                    aria-pressed={stage === i}
                    className={'wpstep step' + i}
                    onClick={() => filter(stage === i ? null : i)}
                  >
                    <span className="wsteplabel">
                      <i />
                      {s}
                    </span>
                    <strong>{tasks.filter((t) => t.stage === i).length}</strong>
                  </button>
                ))}
              </div>
              <div className="wgrid">
                <section className="wlist">
                  <div className="wlisthead">
                    <h2>工作事项</h2>
                    <span>{visible.length} 项</span>
                  </div>
                  <label className="wsearch">
                    <MagnifyingGlassIcon size={16} />
                    <input
                      aria-label="查找事项"
                      placeholder="查找事项或执行者"
                      value={query}
                      onChange={(e) => search(e.target.value)}
                    />
                  </label>
                  {stage !== null && (
                    <button className="wchip" onClick={() => filter(null)}>
                      {stages[stage]} ×
                    </button>
                  )}
                  {visible.map((t) => (
                    <button
                      key={t.id}
                      aria-pressed={active?.id === t.id}
                      className="wrow"
                      onClick={() => select(t.id)}
                    >
                      <div>
                        <Badge task={t} />
                        <strong>{t.title}</strong>
                        <p>{t.goal}</p>
                        <span className="wrperson">
                          <Avatar role={owner(t)} />
                          {agents[owner(t)].name}
                        </span>
                      </div>
                      <ArrowRightIcon />
                    </button>
                  ))}
                  {!visible.length && <p className="wempty">当前条件下没有事项。</p>}
                </section>
                {active && (
                  <aside className="wdetail" aria-label="事项详情">
                    <Detail
                      key={active.id + ':' + active.stage}
                      task={active}
                      change={(n) => commit(tasks.map((t) => (t.id === n.id ? n : t)))}
                    />
                  </aside>
                )}
              </div>
            </>
          )}
          {page === 'team' && (
            <div className="wteam">
              {(Object.keys(agents) as Role[]).map((role) => (
                <section key={role}>
                  <Avatar role={role} />
                  <h2>{agents[role].name}</h2>
                  <p>{agents[role].duty}</p>
                  <h3>当前事项</h3>
                  {tasks
                    .filter((t) => t.stage !== 3 && owner(t) === role)
                    .map((t) => (
                      <button key={t.id} onClick={() => open(t)}>
                        {t.title} →
                      </button>
                    ))}
                  {!tasks.some((t) => t.stage !== 3 && owner(t) === role) && <small>暂无分派</small>}
                </section>
              ))}
            </div>
          )}
          {page === 'results' && (
            <section className="wresults">
              {tasks
                .filter((t) => t.stage === 3)
                .map((t) => (
                  <article key={t.id}>
                    <Badge task={t} />
                    <h2>
                      <button onClick={() => open(t)}>{t.title} →</button>
                    </h2>
                    <p>{t.candidate}</p>
                    <Export task={t} />
                  </article>
                ))}
              {!tasks.some((t) => t.stage === 3) && (
                <div className="wempty">
                  <ArrowsLeftRightIcon size={28} />
                  <h2>还没有已交付的成果</h2>
                  <p>打开待审阅事项，填写意见并通过后，成果会出现在这里。</p>
                  <button
                    className="wbtn"
                    onClick={() => {
                      filter(2)
                      search('')
                      setPage('board')
                      select(tasks.find((t) => t.stage === 2)?.id)
                    }}
                  >
                    查看待审阅事项 →
                  </button>
                </div>
              )}
            </section>
          )}
          <footer className="wfoot">旧看板 v1 · 手动分派与审阅 · 事项保存在当前浏览器</footer>
        </main>
      </div>
      {creating && (
        <CreateDialog
          initial={creating}
          close={() => create(null)}
          submit={(title, goal) => {
            const t = newTask(title, goal)
            if (commit([t, ...tasks])) {
              select(t.id)
              filter(null)
              search('')
              create(null)
              setPage('board')
            }
          }}
        />
      )}
    </div>
  )
}
