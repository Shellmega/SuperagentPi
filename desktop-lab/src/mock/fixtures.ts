import type {
  Blocker,
  CandidateCheck,
  CandidateView,
  EvidenceClaim,
  RuntimeView,
  SpaceSummary,
  TaskDetail,
  TaskState,
  TimelineBase,
  TimelineEvent,
  TaskSummary,
} from '../shared/dto'
import { countFilters } from '../shared/states'

/**
 * All fixture content is fictional demo data. Task/run/candidate ids are local
 * to this lab and do not exist in any control database.
 */

const AT = {
  runningUser: '2026-11-01T22:38:00+08:00',
  runningRouter: '2026-11-01T22:39:02+08:00',
  runningTool: '2026-11-01T22:39:21+08:00',
  runningJob: '2026-11-01T22:40:03+08:00',
  runningAssistant: '2026-11-01T22:41:12+08:00',
  runningState: '2026-11-01T22:41:18+08:00',

  waitUser: '2026-11-01T22:31:00+08:00',
  waitTool: '2026-11-01T22:32:18+08:00',
  waitQuestion: '2026-11-01T22:35:40+08:00',
  waitState: '2026-11-01T22:35:42+08:00',

  unknownStart: '2026-11-01T21:10:00+08:00',
  unknownTool: '2026-11-01T21:18:26+08:00',
  unknownLost: '2026-11-01T21:21:44+08:00',
  unknownState: '2026-11-01T21:22:10+08:00',

  failUser: '2026-11-01T21:26:00+08:00',
  failTool: '2026-11-01T21:27:31+08:00',
  failValidation: '2026-11-01T21:29:05+08:00',
  failState: '2026-11-01T21:29:08+08:00',

  reviewUser: '2026-11-01T21:44:00+08:00',
  reviewValidation: '2026-11-01T21:52:11+08:00',
  reviewRequest: '2026-11-01T21:52:14+08:00',
  reviewState: '2026-11-01T21:52:18+08:00',

  adoptedUser: '2026-11-01T21:02:00+08:00',
  adoptedValidation: '2026-11-01T21:38:24+08:00',
  adoptedReview: '2026-11-01T22:30:11+08:00',
  adoptedAccept: '2026-11-01T22:36:02+08:00',
  adoptedJob: '2026-11-01T22:37:19+08:00',
  adoptedState: '2026-11-01T22:41:40+08:00',
} as const

function base(id: string, at: string, actor: TimelineBase['actor']): TimelineBase {
  return { id, at, actor, demo: true }
}

const requirement = (
  id: string,
  label: string,
  detail: string,
  status: 'met' | 'partial' | 'unknown',
) => ({ id, label, detail, required: true, status })

const check = (
  id: string,
  label: string,
  state: CandidateCheck['state'],
  detail: string,
  evidenceRef?: string,
): CandidateCheck => ({ id, label, state, detail, evidenceRef })

const evidence = (
  id: string,
  claim: string,
  status: EvidenceClaim['status'],
  locator: string,
  sourceTitle: string,
  sourceVersion: string,
  excerpt: string,
): EvidenceClaim => ({
  id,
  claim,
  status,
  locator,
  sourceTitle,
  sourceVersion,
  excerpt,
})

const blocker = (
  code: string,
  label: string,
  detail: string,
  severity: Blocker['severity'] = 'blocking',
): Blocker => ({ code, label, detail, severity })

const candidate = (
  taskId: string,
  version: number,
  digest: string,
  createdAt: string,
  summary: string,
  checks: CandidateCheck[],
  evidenceRows: EvidenceClaim[],
  review: CandidateView['review'],
  acceptance: CandidateView['acceptance'],
): CandidateView => ({
  id: `cand-${taskId}-v${version}`,
  taskId,
  version,
  digest,
  createdAt,
  summary,
  checks,
  review,
  acceptance,
  evidence: evidenceRows,
})

const rubric = (
  id: string,
  criterion: string,
  guidance: string,
  result: 'pass' | 'fail' | 'unknown' | null,
) => ({ id, criterion, guidance, required: true, result, note: '' })

const emptyReview = { status: 'not_started' as const, rubric: [] }
const notAccepted = { state: 'not_started' as const, blockers: [] }

const requirementSeeds = [
  requirement(
    'R1',
    '单写者与事实版本',
    '所有业务写入经独立控制服务；GUI 只消费 DTO，不直接写 SQLite。',
    'met',
  ),
  requirement(
    'R2',
    '候选与来源绑定',
    '每个 claim 必须定位到固定版本来源，失败项可跳转到证据。',
    'met',
  ),
  requirement(
    'R3',
    '采纳不等于关闭',
    '记录 Acceptance 之后仍需核对在途 Job、未归属输入与投影完整性。',
    'partial',
  ),
]

const sharedEvidence = [
  evidence(
    'ev-1',
    '监控与执行共享同一内核，但只有控制服务拥有数据库写权。',
    'supported',
    'W3_plan_v1.md §3',
    'W3 具体实施方案 v1',
    'sha256:6d1c…91af',
    '“控制服务入口 → W2 内核与唯一 SQLite 写者”，Runner 不持有业务库句柄。',
  ),
  evidence(
    'ev-2',
    'delivery 的 queued 只表示 Pi 队列接受，不等于已采纳。',
    'supported',
    'W2F_bridge_v1.md §4',
    'W2-F 与 W3/W4 衔接方案 v1',
    'sha256:2a7e…4b03',
    'queued=Pi 队列接受；observed=已纳入指定 run/turn；settled=与已采纳版本相符。',
  ),
  evidence(
    'ev-3',
    '候选投影缺任一域完整快照时必须返回 E_PROJECTION_FACTS。',
    'partial',
    'W2F_bridge_v1.md §5',
    'W2-F 与 W3/W4 衔接方案 v1',
    'sha256:2a7e…4b03',
    '该错误码沿用已批准拆分决定，在 F 实施时同步错误枚举和测试。',
  ),
]

type SummarySeed = Pick<
  TaskDetail,
  | 'id'
  | 'spaceId'
  | 'project'
  | 'title'
  | 'goal'
  | 'state'
  | 'revision'
  | 'updatedAt'
  | 'needsAttention'
  | 'attentionLabel'
  | 'candidateVersion'
  | 'runId'
  | 'blockingCount'
>

function summaryOf(detail: SummarySeed): TaskSummary {
  return {
    id: detail.id,
    spaceId: detail.spaceId,
    project: detail.project,
    title: detail.title,
    goal: detail.goal,
    state: detail.state,
    revision: detail.revision,
    updatedAt: detail.updatedAt,
    needsAttention: detail.needsAttention,
    attentionLabel: detail.attentionLabel,
    candidateVersion: detail.candidateVersion,
    runId: detail.runId,
    blockingCount: detail.blockingCount,
    demo: true as const,
  }
}

const runningTimeline: TimelineEvent[] = [
  {
    ...base('evt-101-1', AT.runningUser, 'user'),
    kind: 'user_message',
    text: '请评估 Router / Worker 拆分在单控制服务下的可行性，并列出必须保留的事实边界。',
    intent: 'follow_up',
    delivery: {
      state: 'settled',
      note: '已纳入 run-101-7f3a 的第 2 轮上下文。',
      clientRequestId: 'req-101-01',
    },
  },
  {
    ...base('evt-101-2', AT.runningRouter, 'router'),
    kind: 'router_decision',
    text: 'Router：接受 3 项，忽略 1 项重复触发。',
    detail: 'batch b-204 · attempt a-01 · ownerEpoch 7；未创建子任务。',
  },
  {
    ...base('evt-101-3', AT.runningTool, 'worker'),
    kind: 'tool_call',
    toolCallId: 'tc-101-01',
    name: 'workspace_read',
    status: 'done',
    summary: '读取 W2F_bridge_v1.md（88 行）',
    detail: '只读端口返回固定快照摘要，未暴露运行根路径。',
    parentToolCallId: 'tc-101-parent',
  },
  {
    ...base('evt-101-4', AT.runningJob, 'worker'),
    kind: 'job',
    jobId: 'job-8421',
    state: 'RUNNING',
    summary: '离线一致性检查（fixtureActionId=consistency-check）',
    startedAt: AT.runningJob,
    note: '已等待 42 s；Job 不占用模型槽，暂停推理也不会取消它。',
  },
  {
    ...base('evt-101-5', AT.runningAssistant, 'worker'),
    kind: 'assistant_message',
    text: '正在核对事实域与投影的写入顺序。\n\n当前结论只覆盖运行事实：\n· 运行与租约必须和 PID 创建标识、握手 nonce 一起判断；\n· 候选与验收是独立域，不能用一段“已完成”文本代替；\n· UNKNOWN 只能由新的对账事实转移，不释放 hold、不复用 epoch。\n\n本轮不会修改 Worker 池、全局配置或实际任务数据库。',
    streaming: true,
  },
  {
    ...base('evt-101-6', AT.runningState, 'system'),
    kind: 'state',
    state: 'running',
    title: '本轮执行中',
    text: 'Worker 槽位 2/4。界面断开不会停止已启动任务，也不会自动执行离线取消或采纳。',
  },
]

const runningTask: TaskDetail = {
  ...summaryOf({
    id: 'T-101',
    spaceId: 'space-pi-research',
    project: '项目 A · 研究任务',
    title: 'Pi 多 Agent 研究方案',
    goal: '评估 Router / Worker 拆分，明确事实边界与 GUI 只读展示范围。',
    state: 'running',
    revision: 7,
    updatedAt: AT.runningState,
    needsAttention: false,
    candidateVersion: 3,
    runId: 'run-101-7f3a',
    blockingCount: 0,
  }),
  goalDetail:
    '在不引入 Pi 全局配置与第二写者的前提下，验证 Router 决策、Worker 执行与候选证据链能否映射到桌面界面。',
  requirements: requirementSeeds,
  inputRevision: 4,
  runStatus: 'RUNNING · Worker 2/4',
  blockers: [],
  budget: { modelTokensUsed: 12400, modelTokensLimit: 40000, toolCalls: 18, jobsAlive: 1, holdTokens: 0 },
  timeline: runningTimeline,
  candidate: candidate(
    'T-101',
    3,
    'sha256:9f31c8d4e0b17a6c2d5f88ab13e7c2a7',
    AT.runningAssistant,
    '机械检查进行中 4/6；候选仍可被新修订取代。',
    [
      check('C1', 'manifest digest 与制品一致', 'passed', 'digest 复核通过'),
      check('C2', 'required 需求均有覆盖', 'passed', 'R1/R2/R3 均有 claim'),
      check('C3', 'claim locator 可解析', 'passed', '3/3 locator 指向固定版本'),
      check('C4', '来源版本未被撤销', 'passed', '固定 commit 仍可读取'),
      check('C5', '机械 diff 可重建', 'pending', '正在重建文本 diff'),
      check('C6', '预算未超限', 'pending', '等待本轮 usage 结算'),
    ],
    sharedEvidence,
    emptyReview,
    notAccepted,
  ),
  projection: {
    state: 'complete',
    note: '运行事实齐全；候选检查尚未结束，因此右侧不显示“可采纳”。',
  },
  actions: [
    { kind: 'pause', label: '暂停推理', enabled: true, demoOnly: true },
    { kind: 'cancel', label: '取消任务', enabled: true, demoOnly: true },
    { kind: 'archive', label: '归档', enabled: false, reason: '活动任务不可归档', demoOnly: true },
    { kind: 'adopt', label: '采纳候选', enabled: false, reason: '机械检查尚未完成', demoOnly: true },
  ],
  updatedLabel: '2 分钟前',
}

const waitingTimeline: TimelineEvent[] = [
  {
    ...base('evt-102-1', AT.waitUser, 'user'),
    kind: 'user_message',
    text: '请把候选 v2 的 3 个 locator 对齐到固定版本，不要引用会移动的分支。',
    intent: 'follow_up',
    delivery: {
      state: 'settled',
      note: '已纳入 run-102-4c1d。',
      clientRequestId: 'req-102-01',
    },
  },
  {
    ...base('evt-102-2', AT.waitTool, 'worker'),
    kind: 'tool_call',
    toolCallId: 'tc-102-01',
    name: 'artifact_read',
    status: 'done',
    summary: '读取候选 v2 manifest 与 3 个来源片段',
    detail: '只读；返回 digest 与 locator，不返回服务器路径。',
  },
  {
    ...base('evt-102-2b', AT.waitTool, 'worker'),
    kind: 'assistant_message',
    text: '3 个 locator 里有 2 个能固定到 v1；第 3 个引用了会移动的分支，需要你确认版本后再写入证据表。',
  },
  {
    ...base('evt-102-3', AT.waitQuestion, 'worker'),
    kind: 'question',
    questionId: 'q-102-01',
    text: '候选 v2 的 sourceExcerpt 要引用哪个版本？',
    required: true,
    answered: false,
  },
  {
    ...base('evt-102-4', AT.waitState, 'system'),
    kind: 'state',
    state: 'waiting_answer',
    title: '等待你的回答',
    text: '必答问题阻塞关闭。回答会先持久登记为入站事件，再决定是否唤醒模型；不会用一次点击直接采纳候选。',
  },
]

const waitingTask: TaskDetail = {
  ...summaryOf({
    id: 'T-102',
    spaceId: 'space-pi-research',
    project: '项目 A · 研究任务',
    title: '证据表来源定位',
    goal: '把候选证据对齐到固定版本，并回答 Reviewer 的版本选择问题。',
    state: 'waiting_answer',
    revision: 5,
    updatedAt: AT.waitState,
    needsAttention: true,
    attentionLabel: '等待回答',
    candidateVersion: 2,
    runId: 'run-102-4c1d',
    blockingCount: 1,
  }),
  goalDetail: '确认 sourceExcerpt 使用哪一份固定版本，避免来源随分支移动而失效。',
  requirements: requirementSeeds,
  inputRevision: 3,
  runStatus: 'WAITING · 必答问题 1',
  blockers: [
    blocker(
      'Q_REQUIRED',
      '必答问题未回答',
      'q-102-01 绑定 taskRevision 5；回答后仍需宿主写入 observed/settled 事实。',
    ),
  ],
  budget: { modelTokensUsed: 8600, modelTokensLimit: 40000, toolCalls: 9, jobsAlive: 0, holdTokens: 0 },
  timeline: waitingTimeline,
  candidate: candidate(
    'T-102',
    2,
    'sha256:4be2719ac03d8f6155f0a9c7d21e88b4',
    AT.waitTool,
    '机械检查 5/6 通过，1 项因版本待确认而跳过。',
    [
      check('C1', 'manifest digest 与制品一致', 'passed', 'digest 复核通过'),
      check('C2', 'required 需求均有覆盖', 'passed', 'R1/R2/R3 均有 claim'),
      check('C3', 'claim locator 可解析', 'passed', '3/3 locator 已登记'),
      check('C4', '来源版本唯一', 'skipped', '等待问题 q-102-01 的选择'),
      check('C5', '机械 diff 可重建', 'passed', 'diff 已生成'),
      check('C6', '预算未超限', 'passed', 'usage 已结算'),
    ],
    sharedEvidence,
    emptyReview,
    notAccepted,
  ),
  question: {
    id: 'q-102-01',
    taskId: 'T-102',
    askedBy: 'Reviewer · reviewer-1',
    text: '候选 v2 的 sourceExcerpt 要引用哪个版本？',
    required: true,
    createdAt: AT.waitQuestion,
    options: [
      {
        id: 'opt-fixed',
        label: 'W2F_bridge_v1（固定）',
        detail: '引用当前固定快照，locator 保持 v1。',
      },
      {
        id: 'opt-frozen',
        label: 'W2 冻结契约',
        detail: '改用 003–006 冻结基线，需重新生成 2 个 locator。',
      },
      {
        id: 'opt-unknown',
        label: '暂不确定，保留 UNKNOWN',
        detail: '不猜测来源；任务保持等待，直到有明确选择。',
      },
    ],
    answered: false,
  },
  projection: {
    state: 'complete',
    note: '问题、候选与运行事实齐全；等待用户回答。',
  },
  actions: [
    {
      kind: 'pause',
      label: '暂停推理',
      enabled: false,
      reason: '当前没有进行中的模型轮次',
      demoOnly: true,
    },
    { kind: 'cancel', label: '取消任务', enabled: true, demoOnly: true },
    { kind: 'archive', label: '归档', enabled: false, reason: '活动任务不可归档', demoOnly: true },
    { kind: 'adopt', label: '采纳候选', enabled: false, reason: '必答问题未回答', demoOnly: true },
  ],
  updatedLabel: '6 分钟前',
}

const unknownTimeline: TimelineEvent[] = [
  {
    ...base('evt-103-0', '2026-11-01T21:09:00+08:00', 'user'),
    kind: 'user_message',
    text: '上次运行中断了。先核对旧写者和 Job 状态，不要直接恢复。',
    intent: 'follow_up',
    delivery: {
      state: 'settled',
      note: '已登记到旧 run 的对账工作单。',
      clientRequestId: 'req-103-01',
    },
  },
  {
    ...base('evt-103-1', AT.unknownStart, 'system'),
    kind: 'state',
    state: 'running',
    title: '旧 run 已启动',
    text: 'run-103-8812 绑定 assignment asg-77；本次展示的是历史恢复场景。',
  },
  {
    ...base('evt-103-1b', AT.unknownStart, 'worker'),
    kind: 'assistant_message',
    text: '我会先读取 job-7712 与最后心跳，再判断是否需要新的对账事实。没有停止证明时不会复用旧 epoch。',
  },
  {
    ...base('evt-103-2', AT.unknownTool, 'worker'),
    kind: 'tool_call',
    toolCallId: 'tc-103-01',
    name: 'job_status',
    status: 'done',
    summary: '查询 job-7712 状态：RUNNING',
    detail: '返回 waiting；模型轮次按 end_turn 释放。',
  },
  {
    ...base('evt-103-3', AT.unknownLost, 'system'),
    kind: 'state',
    state: 'unknown',
    title: '心跳丢失，状态未知',
    text: '最后心跳 21:21:44。宿主没有旧进程停止证明，因此不能推断成功、失败或可恢复。',
  },
  {
    ...base('evt-103-4', AT.unknownState, 'system'),
    kind: 'state',
    state: 'unknown',
    title: 'UNKNOWN 阻挡关闭',
    text: 'UNKNOWN 只能由新的对账事实转移；不重置计数、不释放 hold、不复用 epoch。',
  },
]

const unknownTask: TaskDetail = {
  ...summaryOf({
    id: 'T-103',
    spaceId: 'space-pi-research',
    project: '维护 · 历史任务',
    title: '旧任务恢复对账',
    goal: '核对旧 run 的写者与 Job 状态，避免把失联当成完成。',
    state: 'unknown',
    revision: 3,
    updatedAt: AT.unknownState,
    needsAttention: true,
    attentionLabel: 'UNKNOWN 待对账',
    runId: 'run-103-8812',
    blockingCount: 2,
  }),
  goalDetail: '旧 run 心跳丢失，需要先证明旧写者已停止并核对 Job，再决定恢复或取消。',
  requirements: requirementSeeds,
  inputRevision: 1,
  runStatus: 'UNKNOWN · 最后心跳 21:21:44',
  blockers: [
    blocker(
      'RUNNER_UNKNOWN',
      '旧 runner 状态未知',
      '缺少 PID + 创建标识 + 握手 nonce 的停止证明；不得仅凭 PID 杀进程。',
    ),
    blocker(
      'PROJECTION_INCOMPLETE',
      '投影资料未齐',
      'E_PROJECTION_FACTS：缺少候选/审阅域完整快照，不猜 READY。',
    ),
  ],
  budget: { modelTokensUsed: 5400, modelTokensLimit: 40000, toolCalls: 6, jobsAlive: 1, holdTokens: 3200 },
  timeline: unknownTimeline,
  projection: {
    state: 'incomplete',
    code: 'E_PROJECTION_FACTS',
    note: '当前任务的可关闭性无法判定。GUI 只显示已有事实与缺口，不把空集合当成“无候选”。',
  },
  actions: [
    {
      kind: 'resume',
      label: '恢复运行',
      enabled: false,
      reason: '旧写者停止证明缺失',
      demoOnly: true,
    },
    { kind: 'reconcile', label: '登记对账请求', enabled: true, demoOnly: true },
    { kind: 'cancel', label: '登记取消意图', enabled: true, demoOnly: true },
    { kind: 'archive', label: '归档', enabled: false, reason: 'UNKNOWN 未对账', demoOnly: true },
  ],
  updatedLabel: '19 分钟前',
}

const failedEvidence = [
  sharedEvidence[0],
  evidence(
    'ev-2b',
    '所有候选 claim 都能定位到固定版本片段。',
    'missing',
    'locator: docs/evidence.md#L218',
    '候选 v2 证据表',
    'sha256:9ab0…71cd',
    'locator 指向的版本已撤销；当前固定版本中不存在该行。',
  ),
  sharedEvidence[2],
]

const failedChecks: CandidateCheck[] = [
  check('C1', 'manifest digest 与制品一致', 'passed', 'digest 复核通过'),
  check('C2', 'required 需求均有覆盖', 'failed', 'R3 未找到对应 claim', 'ev-3'),
  check('C3', 'claim locator 可解析', 'failed', '3 个 locator 中 1 个指向已撤销版本', 'ev-2b'),
  check('C4', '来源版本未被撤销', 'passed', '其余 2 个来源固定'),
  check('C5', '机械 diff 可重建', 'passed', 'diff 已生成'),
  check('C6', '预算未超限', 'passed', 'usage 已结算'),
]

const failedTimeline: TimelineEvent[] = [
  {
    ...base('evt-104-1', AT.failUser, 'user'),
    kind: 'user_message',
    text: '发布候选 v2，先跑机械检查；不要进入人工审阅，等我看到失败项。',
    intent: 'steer',
    delivery: {
      state: 'settled',
      note: '修订已登记；旧输出被标记为可能失效。',
      clientRequestId: 'req-104-01',
    },
  },
  {
    ...base('evt-104-2', AT.failTool, 'worker'),
    kind: 'tool_call',
    toolCallId: 'tc-104-01',
    name: 'artifact_publish_candidate',
    status: 'done',
    summary: '发布候选 v2（6 项机械检查）',
    detail: '候选 digest 已登记；未签 Acceptance，也未进入人工审阅。',
  },
  {
    ...base('evt-104-2b', AT.failTool, 'worker'),
    kind: 'assistant_message',
    text: '候选 v2 已发布。机械检查会先核对 digest、需求覆盖、locator、来源版本、diff 与预算；失败项会直接标到对应证据行。',
  },
  {
    ...base('evt-104-3', AT.failValidation, 'system'),
    kind: 'validation',
    candidateVersion: 2,
    result: 'failed',
    summary: '机械检查失败：2 项未通过',
    failedCount: 2,
  },
  {
    ...base('evt-104-4', AT.failState, 'system'),
    kind: 'state',
    state: 'candidate_check_failed',
    title: '候选不可审阅或采纳',
    text: '失败项必须修复后重新发布候选；不能用人工审阅覆盖机械失败。',
  },
]

const failedTask: TaskDetail = {
  ...summaryOf({
    id: 'T-104',
    spaceId: 'space-pi-research',
    project: '项目 A · 研究任务',
    title: '候选 v2 机械检查失败',
    goal: '修复 locator 与 R3 覆盖缺口，再发布新的不可变候选。',
    state: 'candidate_check_failed',
    revision: 6,
    updatedAt: AT.failState,
    needsAttention: true,
    attentionLabel: '检查失败 2 项',
    candidateVersion: 2,
    runId: 'run-104-2b8e',
    blockingCount: 2,
  }),
  goalDetail: '失败项直接指向证据表位置，修复请求只能生成有界修复工作。',
  requirements: requirementSeeds,
  inputRevision: 2,
  runStatus: 'FAILED · 机械检查 4/6',
  blockers: [
    blocker('CHECK_FAILED', '机械检查未通过', 'C2 / C3 失败；候选不能进入审阅。'),
    blocker('CANDIDATE_NOT_REVIEWABLE', '候选不可审阅', '必须先重新发布候选并通过全部 required 检查。'),
  ],
  budget: { modelTokensUsed: 9800, modelTokensLimit: 40000, toolCalls: 12, jobsAlive: 0, holdTokens: 0 },
  timeline: failedTimeline,
  candidate: candidate(
    'T-104',
    2,
    'sha256:3c7d90b1e54a28f067cc9d1170b5ee92',
    AT.failTool,
    '机械检查失败 2/6；修复后可发布 v3。',
    failedChecks,
    failedEvidence,
    emptyReview,
    notAccepted,
  ),
  projection: {
    state: 'complete',
    note: '失败事实完整；采纳与审阅按钮由服务端门禁禁用。',
  },
  actions: [
    { kind: 'revise', label: '请求修复', enabled: true, demoOnly: true },
    {
      kind: 'review',
      label: '开始审阅',
      enabled: false,
      reason: '机械检查未通过',
      demoOnly: true,
    },
    { kind: 'adopt', label: '采纳此版本', enabled: false, reason: '机械检查未通过', demoOnly: true },
    { kind: 'archive', label: '归档', enabled: false, reason: '任务仍活动', demoOnly: true },
  ],
  updatedLabel: '12 分钟前',
}

const reviewChecks: CandidateCheck[] = [
  check('C1', 'manifest digest 与制品一致', 'passed', 'digest 复核通过'),
  check('C2', 'required 需求均有覆盖', 'passed', 'R1/R2/R3 均有 claim'),
  check('C3', 'claim locator 可解析', 'passed', '3/3 locator 指向固定版本'),
  check('C4', '来源版本未被撤销', 'passed', '固定 commit 仍可读取'),
  check('C5', '机械 diff 可重建', 'passed', 'diff 已生成'),
  check('C6', '预算未超限', 'passed', 'usage 已结算'),
]

const reviewTimeline: TimelineEvent[] = [
  {
    ...base('evt-105-1', AT.reviewUser, 'user'),
    kind: 'user_message',
    text: '机械检查通过后提交人工审阅；采纳和审阅是两个动作，不要合并。',
    intent: 'follow_up',
    delivery: {
      state: 'settled',
      note: '已纳入 run-105-91ab。',
      clientRequestId: 'req-105-01',
    },
  },
  {
    ...base('evt-105-2', AT.reviewValidation, 'system'),
    kind: 'validation',
    candidateVersion: 3,
    result: 'passed',
    summary: '机械检查通过：6/6',
    failedCount: 0,
  },
  {
    ...base('evt-105-2b', AT.reviewValidation, 'worker'),
    kind: 'assistant_message',
    text: '机械检查已经通过。下面把 3 项冻结 rubric 和对应证据一起列出；审阅提交后仍要经过服务端门禁，不会自动采纳。',
  },
  {
    ...base('evt-105-3', AT.reviewRequest, 'reviewer'),
    kind: 'review',
    candidateVersion: 3,
    status: 'requested',
    summary: '请求人工审阅：3 项必答 rubric，尚未填写',
  },
  {
    ...base('evt-105-4', AT.reviewState, 'system'),
    kind: 'state',
    state: 'pending_review',
    title: '等待人工审阅',
    text: '审阅提交后仍要经过服务端门禁才能采纳；“提交审阅”和“采纳此版本”保持分开。',
  },
]

const reviewTask: TaskDetail = {
  ...summaryOf({
    id: 'T-105',
    spaceId: 'space-pi-research',
    project: '项目 A · 研究任务',
    title: '候选 v3 待人工审阅',
    goal: '按冻结 rubric 完成 3 项人工检查，并保留证据定位。',
    state: 'pending_review',
    revision: 8,
    updatedAt: AT.reviewState,
    needsAttention: true,
    attentionLabel: '待填 3 项 rubric',
    candidateVersion: 3,
    runId: 'run-105-91ab',
    blockingCount: 1,
  }),
  goalDetail: '人工审阅意见绑定 candidateDigest 与 locator；提交只是 Review，采纳仍由服务端判断。',
  requirements: requirementSeeds,
  inputRevision: 5,
  runStatus: 'WAITING · 人工审阅',
  blockers: [
    blocker('REVIEW_REQUIRED', '人工审阅未提交', '3 项必答 rubric 尚未填写；不能自动采纳。'),
  ],
  budget: { modelTokensUsed: 15100, modelTokensLimit: 40000, toolCalls: 21, jobsAlive: 0, holdTokens: 0 },
  timeline: reviewTimeline,
  candidate: candidate(
    'T-105',
    3,
    'sha256:8a24f1c07bd9e3562a01cc48e7b6d915',
    AT.reviewValidation,
    '机械检查 6/6 通过；等待人工审阅。',
    reviewChecks,
    sharedEvidence,
    {
      status: 'in_progress',
      rubric: [
        rubric(
          'RB1',
          '目标与必需需求一致',
          '逐项核对 R1–R3 是否有 claim 支撑，而不是只看摘要。',
          null,
        ),
        rubric(
          'RB2',
          '来源片段支持结论',
          '确认 locator 可定位且 excerpt 没有被截断到改变语义。',
          null,
        ),
        rubric(
          'RB3',
          '失败与 UNKNOWN 已披露',
          '检查报告是否明确列出缺口，而不是以“基本完成”带过。',
          null,
        ),
      ],
    },
    notAccepted,
  ),
  projection: {
    state: 'complete',
    note: '审阅、候选与证据齐全；采纳仍被门禁阻挡。',
  },
  actions: [
    { kind: 'review', label: '提交审阅', enabled: true, demoOnly: true },
    {
      kind: 'adopt',
      label: '采纳此版本',
      enabled: false,
      reason: '必须先提交审阅并由服务端门禁判断',
      demoOnly: true,
    },
    { kind: 'cancel', label: '取消任务', enabled: true, demoOnly: true },
    { kind: 'archive', label: '归档', enabled: false, reason: '任务仍活动', demoOnly: true },
  ],
  updatedLabel: '9 分钟前',
}

const adoptedBlockers = [
  blocker('JOB_RUNNING', '收尾 Job 仍在运行', 'job-8841 状态 RUNNING；暂停推理不会取消 Job。'),
  blocker(
    'INBOUND_UNASSIGNED',
    '1 条入站消息尚未归属',
    'req-106-02 已登记但尚未绑定 Task/Thread，阻挡关闭。',
  ),
  blocker(
    'PROJECTION_INCOMPLETE',
    '投影 watermark 落后',
    'E_PROJECTION_FACTS：domainWatermarks 未对齐，不能据此关闭。',
  ),
]

const adoptedTimeline: TimelineEvent[] = [
  {
    ...base('evt-106-1', AT.adoptedUser, 'user'),
    kind: 'user_message',
    text: '这个版本可以采纳；采纳后把剩余的收尾项列清楚，不要直接关闭任务。',
    intent: 'follow_up',
    delivery: {
      state: 'settled',
      note: '已纳入 run-106-1e2c。',
      clientRequestId: 'req-106-01',
    },
  },
  {
    ...base('evt-106-2', AT.adoptedValidation, 'system'),
    kind: 'validation',
    candidateVersion: 1,
    result: 'passed',
    summary: '机械检查通过：6/6',
    failedCount: 0,
  },
  {
    ...base('evt-106-3', AT.adoptedReview, 'reviewer'),
    kind: 'review',
    candidateVersion: 1,
    status: 'submitted',
    summary: '人工审阅已提交：2 通过，1 项保留 UNKNOWN（来源时效）',
  },
  {
    ...base('evt-106-4', AT.adoptedAccept, 'system'),
    kind: 'acceptance',
    candidateVersion: 1,
    summary: 'Acceptance 已记录：acceptance-771（candidateDigest 匹配）',
    canClose: false,
  },
  {
    ...base('evt-106-5', AT.adoptedJob, 'worker'),
    kind: 'job',
    jobId: 'job-8841',
    state: 'RUNNING',
    summary: '收尾一致性检查仍在运行',
    startedAt: AT.adoptedJob,
    note: '已等待 4 分 21 秒；取消任务才会登记 Job cancel 意图。',
  },
  {
    ...base('evt-106-6', AT.adoptedState, 'system'),
    kind: 'state',
    state: 'adopted_finalizing',
    title: '已采纳，但仍在收尾',
    text: '已采纳 ≠ 已完成。3 个阻塞项未清除前，“归档/关闭”保持禁用，界面不会推断成功。',
  },
]

const adoptedTask: TaskDetail = {
  ...summaryOf({
    id: 'T-106',
    spaceId: 'space-pi-research',
    project: '维护 · 历史任务',
    title: '候选 v1 已采纳，仍在收尾',
    goal: '在采纳后继续核对 Job、未归属输入与投影，确认能否关闭。',
    state: 'adopted_finalizing',
    revision: 9,
    updatedAt: AT.adoptedState,
    needsAttention: true,
    attentionLabel: '收尾阻塞 3 项',
    candidateVersion: 1,
    runId: 'run-106-1e2c',
    blockingCount: 3,
  }),
  goalDetail: 'Acceptance 已记录，但关闭还须另过在途门禁；UNKNOWN/阻塞事实不能被“已采纳”掩盖。',
  requirements: requirementSeeds,
  inputRevision: 6,
  runStatus: 'FINALIZING · 1 Job 存活',
  blockers: adoptedBlockers,
  budget: { modelTokensUsed: 18300, modelTokensLimit: 40000, toolCalls: 26, jobsAlive: 1, holdTokens: 1200 },
  timeline: adoptedTimeline,
  candidate: candidate(
    'T-106',
    1,
    'sha256:c14e90a7b238df6051c9a447e0b3d872',
    AT.adoptedValidation,
    '已采纳；收尾检查未结束。',
    reviewChecks,
    sharedEvidence,
    {
      status: 'submitted',
      submittedAt: AT.adoptedReview,
      reviewer: 'reviewer-1',
      rubric: [
        rubric('RB1', '目标与必需需求一致', '逐项核对 R1–R3 是否有 claim 支撑。', 'pass'),
        rubric('RB2', '来源片段支持结论', '确认 locator 可定位且 excerpt 未被截断。', 'pass'),
        rubric('RB3', '失败与 UNKNOWN 已披露', '检查报告是否明确列出缺口。', 'unknown'),
      ],
    },
    {
      state: 'recorded',
      recordedAt: AT.adoptedAccept,
      recordedBy: 'acceptance-service',
      blockers: adoptedBlockers,
    },
  ),
  acceptance: {
    state: 'recorded',
    recordedAt: AT.adoptedAccept,
    recordedBy: 'acceptance-service',
    blockers: adoptedBlockers,
  },
  projection: {
    state: 'incomplete',
    code: 'E_PROJECTION_FACTS',
    note: '已采纳事实存在，但投影 watermark 落后；关闭 UI 必须禁用。',
  },
  actions: [
    {
      kind: 'pause',
      label: '暂停推理',
      enabled: false,
      reason: '当前只在等待收尾 Job',
      demoOnly: true,
    },
    {
      kind: 'cancel',
      label: '取消任务',
      enabled: false,
      reason: '已采纳；取消需先撤销验收并重新对账',
      demoOnly: true,
    },
    { kind: 'archive', label: '归档', enabled: false, reason: '仍有 3 个阻塞项', demoOnly: true },
    { kind: 'adopt', label: '采纳此版本', enabled: false, reason: '已采纳', demoOnly: true },
  ],
  updatedLabel: '刚刚',
}

export const DEMO_SPACES: SpaceSummary[] = [
  { id: 'space-pi-research', name: 'Pi 多 Agent 研究', project: '项目 A' },
]

export const DEMO_TASKS: TaskDetail[] = [
  runningTask,
  waitingTask,
  unknownTask,
  failedTask,
  reviewTask,
  adoptedTask,
]

export const DEMO_RUNTIME: RuntimeView = {
  planId: 'gui-g0',
  mode: 'mock',
  demo: true,
  backendName: 'MockSuperAgentBackend',
  serviceConnected: false,
  piStarted: false,
  databaseRead: false,
  generatedAt: '2026-11-01T22:53:00+08:00',
  note: '离线展示夹具：不连接控制服务、不启动 Pi、不读取任务数据库、不加载模型凭据。',
}

export function buildDemoSnapshot(spaceId = 'space-pi-research') {
  const space = DEMO_SPACES.find((item) => item.id === spaceId) ?? DEMO_SPACES[0]
  const tasks = DEMO_TASKS.filter((task) => task.spaceId === space.id).map(summaryOf)
  const counts = countFilters(tasks)
  return {
    space,
    spaces: DEMO_SPACES,
    tasks,
    counts: {
      total: counts.all,
      attention: counts.attention,
      running: counts.running,
      waiting: counts.waiting,
      blocked: counts.blocked,
      closed: counts.closed,
    },
    watermark: 1042,
    generatedAt: '2026-11-01T22:53:00+08:00',
    demo: true as const,
  }
}

export function stateCoverage(tasks: TaskDetail[] = DEMO_TASKS): Record<TaskState, boolean> {
  return {
    running: tasks.some((task) => task.state === 'running'),
    waiting_answer: tasks.some((task) => task.state === 'waiting_answer'),
    unknown: tasks.some((task) => task.state === 'unknown'),
    candidate_check_failed: tasks.some((task) => task.state === 'candidate_check_failed'),
    pending_review: tasks.some((task) => task.state === 'pending_review'),
    adopted_finalizing: tasks.some((task) => task.state === 'adopted_finalizing'),
  }
}
