export const agents = {
  router: {
    name: '协调者',
    short: 'R',
    duty: '拆分目标、指定执行者，决定何时交付。',
  },
  research: {
    name: '研究 Agent',
    short: 'A',
    duty: '梳理来源，整理证据和未决问题。',
  },
  builder: {
    name: '实施 Agent',
    short: 'B',
    duty: '按任务目标制作候选成果，回应审阅意见。',
  },
  reviewer: {
    name: '审阅 Agent',
    short: 'V',
    duty: '检查候选成果，记录通过或退回的理由。',
  },
} as const
export type Role = keyof typeof agents
export type Worker = 'research' | 'builder'
export const stages = ['待分派', '执行中', '待审阅', '已完成'] as const
export type Stage = 0 | 1 | 2 | 3
export interface Entry {
  role: Role
  text: string
  at: string
}
export interface Task {
  id: string
  title: string
  goal: string
  stage: Stage
  worker: Worker
  version: number
  candidate: string
  events: Entry[]
}
export interface Board {
  version: 1
  revision: number
  tasks: Task[]
}
const key = 'superagentpi/workbench-demo/v1'
export function owner(t: Task): Role {
  return (['router', t.worker, 'reviewer', 'router'] as const)[t.stage]
}
function entry(role: Role, text: string): Entry {
  return { role, text, at: new Date().toISOString() }
}
export function newTask(title: string, goal: string): Task {
  if (!title.trim() || !goal.trim()) throw new Error('请填写事项名称和目标。')
  return {
    id: crypto.randomUUID(),
    title: title.trim(),
    goal: goal.trim(),
    stage: 0,
    worker: 'builder',
    version: 0,
    candidate: '',
    events: [entry('router', '创建事项，等待分派。')],
  }
}
type Action =
  | { type: 'assign'; worker: Worker }
  | { type: 'submit' | 'return' | 'accept'; note: string }
export function transition(t: Task, a: Action): Task {
  let stage: Stage
  let message: string
  if (a.type === 'assign' && t.stage === 0) {
    stage = 1
    message = '已分派给' + agents[a.worker].name
  } else if (a.type === 'submit' && t.stage === 1 && a.note.trim()) {
    stage = 2
    message = '提交候选 v' + (t.version + 1) + '\n' + a.note.trim()
  } else if (
    (a.type === 'accept' || a.type === 'return') &&
    t.stage === 2 &&
    a.note.trim()
  ) {
    stage = a.type === 'accept' ? 3 : 1
    message = (stage === 3 ? '审阅通过' : '退回修改') + ' · ' + a.note.trim()
  } else {
    throw new Error('当前状态无法执行此操作，请检查输入和任务阶段。')
  }
  return {
    ...t,
    stage,
    worker: a.type === 'assign' ? a.worker : t.worker,
    candidate: a.type === 'submit' ? a.note.trim() : t.candidate,
    version: t.version + Number(a.type === 'submit'),
    events: [...t.events, entry(owner(t), message)],
  }
}
function initial(): Board {
  const brief = newTask(
    '梳理工作台演示路线',
    '写出从创建事项到审阅交付的三步演示说明。',
  )
  const draft = transition(
    newTask('整理角色交接卡', '给出协调者、执行者和审阅者各自需要接收的信息。'),
    { type: 'assign', worker: 'research' },
  )
  const ready = transition(
    transition(
      newTask(
        '检查首屏操作文案',
        '让首次打开工作台的人能找到新建、分派和审阅入口。',
      ),
      { type: 'assign', worker: 'builder' },
    ),
    {
      type: 'submit',
      note: '首页显示「新建事项」。详情页随阶段显示「确认分派」「提交候选」或「通过并交付」。',
    },
  )
  return { version: 1, revision: 0, tasks: [brief, draft, ready] }
}
function decode(raw: string): Board {
  const v = JSON.parse(raw) as Board
  if (
    v?.version !== 1 ||
    !Number.isInteger(v.revision) ||
    !Array.isArray(v.tasks) ||
    !v.tasks.every(
      (t) =>
        t &&
        typeof t.id === 'string' &&
        typeof t.title === 'string' &&
        typeof t.goal === 'string' &&
        [0, 1, 2, 3].includes(t.stage) &&
        ['builder', 'research'].includes(t.worker) &&
        Number.isInteger(t.version) &&
        typeof t.candidate === 'string' &&
        Array.isArray(t.events) &&
        t.events.every(
          (e) =>
            e &&
            Object.hasOwn(agents, e.role) &&
            typeof e.text === 'string' &&
            typeof e.at === 'string',
        ),
    )
  )
    throw new Error('本地数据格式无法读取。')
  return v
}
export function loadBoard(): Board {
  const raw = localStorage.getItem(key)
  if (raw !== null) return decode(raw)
  const board = initial()
  localStorage.setItem(key, JSON.stringify(board))
  return board
}
export function saveBoard(board: Board, tasks: Task[]): Board {
  const raw = localStorage.getItem(key)
  if (raw === null || decode(raw).revision !== board.revision)
    throw new Error('另一页面已更新数据，请刷新后再操作。')
  const next = { ...board, revision: board.revision + 1, tasks }
  localStorage.setItem(key, JSON.stringify(next))
  return next
}
export const storageKey = key
