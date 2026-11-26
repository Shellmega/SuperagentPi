import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  analyzeInput,
  digest,
  parseConstraints,
  parseInput,
  rulesFrom,
  selectFindings,
} from '../src/demo/superagent/engine'
import {
  STORE_KEY,
  Runtime,
  itemAudit,
  memoryStorage,
  type LockFn,
} from '../src/demo/superagent/store'
import type { SpaceState, StorageLike } from '../src/demo/superagent/types'

const fixtureDir = path.join(__dirname, '..', '..', 'fixtures')
const read = (...parts: string[]) => fs.readFileSync(path.join(fixtureDir, ...parts), 'utf8')
const INPUT_A = read('superagent-first', 'input-a-trial-feedback.txt')
const INPUT_B = read('superagent-first', 'input-b-mobile-trial.txt')
const INPUT_A_PRIME = read('superagent-s1', 'input-a-prime-desktop.txt')
const INPUT_B_PRIME = read('superagent-s1', 'input-b-prime-mobile.txt')
const INPUT_C = [
  '1. 退出登录后偶尔还收到通知，隐私上有点担心。',
  '2. 数据导出只给 CSV，希望支持 Excel。',
  '3. 新手引导太长，第一次用直接关掉了。',
].join('\n')

function mutex(): LockFn {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }
}

function clock(start = '2026-11-21T09:00:00.000Z', step = 1000) {
  let time = Date.parse(start)
  return () => {
    time += step
    return new Date(time).toISOString()
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function settle(runtime: Runtime, timeout = 8000): Promise<SpaceState> {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    await runtime.pump()
    const state = runtime.snapshot()
    if (!state.runs.some((run) => run.status === 'queued' || run.status === 'running')) return state
    await sleep(5)
  }
  throw new Error('settle timed out')
}

async function drive(runtime: Runtime, timeout = 8000): Promise<SpaceState> {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (runtime.gateState()) {
      runtime.releaseGate()
      await sleep(2)
      continue
    }
    const state = runtime.snapshot()
    if (!state.runs.some((run) => run.status === 'queued' || run.status === 'running')) return state
    await runtime.pump()
    await sleep(5)
  }
  throw new Error('drive timed out')
}

function makeRuntime(
  storage: StorageLike,
  options: {
    lock: LockFn
    tabId?: string
    now?: () => string
    manualGate?: boolean
    faultStep?: string
    leaseMs?: number
  },
): Runtime {
  return new Runtime(storage, {
    lock: options.lock,
    tabId: options.tabId ?? 'tab-test',
    now: options.now ?? clock(),
    manualGate: options.manualGate ?? false,
    faultStep: options.faultStep,
    leaseMs: options.leaseMs ?? 6000,
  })
}

// ---------------------------------------------------------------- engine

test('parses labelled feedback and separates the instruction line', () => {
  const parsed = parseInput(INPUT_A, '2026-11-21T09:00:00.000Z')
  assert.equal(parsed.entries.length, 10)
  assert.equal(parsed.missing, false)
  assert.equal(parsed.entries[0].line, 3)
  assert.match(parsed.instruction, /整理成改进清单/)
  assert.equal(parsed.receipt.entries, 10)
})

test('different material gets a different digest and different findings', () => {
  const a = analyzeInput(INPUT_A, '2026-11-21T09:00:00.000Z')
  const b = analyzeInput(INPUT_B, '2026-11-21T09:00:00.000Z')
  assert.notEqual(a.receipt.digest, b.receipt.digest)
  assert.notEqual(digest(INPUT_A), digest(INPUT_B))
  assert.ok(a.findings.some((finding) => finding.problem.includes('白屏')))
  assert.ok(b.findings.some((finding) => finding.problem.includes('闪退')))
})

test('merges duplicate feedback and keeps every source line', () => {
  const analysis = analyzeInput(INPUT_A, '2026-11-21T09:00:00.000Z')
  assert.equal(analysis.entries.length, 10)
  assert.equal(analysis.findings.length, 9)
  assert.equal(analysis.mergedCount, 1)
  const merged = analysis.findings.find((finding) => finding.mergedLines.length > 1)
  assert.deepEqual(merged?.mergedLines, [3, 4])
})

test('fixed and new trial samples keep the accepted counts', () => {
  const at = '2026-11-21T09:00:00.000Z'
  const a = analyzeInput(INPUT_A, at)
  const b = analyzeInput(INPUT_B, at)
  const aPrime = analyzeInput(INPUT_A_PRIME, at)
  const bPrime = analyzeInput(INPUT_B_PRIME, at)
  assert.equal(a.findings.length, 9)
  assert.equal(b.findings.length, 11)
  assert.equal(aPrime.findings.length, 9)
  assert.equal(bPrime.findings.length, 11)
  assert.equal(a.selfCheck.quotesOk, 10)
  assert.equal(b.selfCheck.quotesOk, 12)
  assert.equal(aPrime.selfCheck.quotesOk, 10)
  assert.equal(bPrime.selfCheck.quotesOk, 12)
  const top3 = selectFindings(a, rulesFrom(parseConstraints('三条以内，按影响排序', at, 'suggestion'))).included
  assert.equal(top3.length, 3)
  const bPrimeWorker = selectFindings(
    bPrime,
    rulesFrom(parseConstraints('只保留影响 4 分以上的，按类别分组', at, 'worker')),
  ).included
  assert.equal(bPrimeWorker.length, 5)
  assert.ok(bPrimeWorker.every((finding) => finding.impact >= 4))
})

test('quote checks and markdown carry the audit line', () => {
  const analysis = analyzeInput(INPUT_A, '2026-11-21T09:00:00.000Z')
  assert.equal(analysis.selfCheck.quotesOk, analysis.selfCheck.quotesChecked)
  assert.ok(analysis.findings.every((finding) => INPUT_A.includes(finding.evidence[0].quote)))
  assert.equal(analysis.selfCheck.coveredLines, 10)
})

test('the acceptance suggestion changes count and order', () => {
  const constraints = parseConstraints('三条以内，按影响排序。先写最影响使用的那一条。', '2026-11-21T09:00:00.000Z', 'suggestion')
  assert.ok(constraints.some((constraint) => constraint.kind === 'limit'))
  assert.ok(constraints.some((constraint) => constraint.kind === 'order'))
  const rules = rulesFrom(constraints)
  assert.equal(rules.limit, 3)
  assert.equal(rules.order, 'impact')
})

async function waitGate(runtime: Runtime, stepIndex: number, timeout = 6000): Promise<void> {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (runtime.gateState()?.stepIndex === stepIndex) return
    await sleep(5)
  }
  throw new Error(`gate ${stepIndex} did not appear`)
}

// ---------------------------------------------------------------- R1 terminal recovery

test('an ambiguous requirement interrupted after apply recovers to the same question', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(storage, { lock, tabId: 'tab-a', manualGate: true })
  await first.init()
  await first.submit({ text: INPUT_A_PRIME })
  await drive(first)
  await first.submit({ text: '最多三条，按影响从高到低。' })
  await drive(first)
  const before = await first.snapshot()
  assert.equal(before.items[0].versions.length, 2)
  await first.submit({ text: '换成表格。' })
  await waitGate(first, 0)
  const gated = await first.snapshot()
  const run = gated.runs.at(-1)
  assert.equal(run?.pendingTerminal?.type, 'question')
  assert.equal(gated.items[0].versions.length, 2)
  const runId = run?.id
  first.pauseForUnload()
  first.dispose()
  const persisted = JSON.parse(storage.getItem(STORE_KEY) ?? '{}') as SpaceState
  assert.equal(persisted.runs.at(-1)?.pendingTerminal?.type, 'question')
  const second = makeRuntime(storage, { lock, tabId: 'tab-b', now: clock('2026-11-21T12:00:00.000Z', 500) })
  await second.init()
  const recovered = await settle(second)
  const resumed = recovered.runs.find((entry) => entry.id === runId)
  assert.equal(resumed?.status, 'question')
  assert.equal(resumed?.terminal?.type, 'question')
  assert.equal(recovered.items[0].versions.length, 2)
  assert.equal(recovered.items[0].question?.reason, 'ambiguous_constraint')
  assert.equal(
    recovered.messages.filter((message) => message.role === 'agent' && message.kind === 'delivery').length,
    2,
  )
  second.dispose()
})

test('uninterrupted and interrupted ambiguous requests reach the same terminal', async () => {
  const normal = memoryStorage()
  const runtime = makeRuntime(normal, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A_PRIME })
  await settle(runtime)
  await runtime.submit({ text: '最多三条，按影响从高到低。' })
  await settle(runtime)
  await runtime.submit({ text: '换成表格。' })
  const normalState = await settle(runtime)
  const normalRun = normalState.runs.at(-1)
  assert.equal(normalRun?.status, 'question')
  assert.equal(normalState.items[0].versions.length, 2)
  runtime.dispose()

  const interrupted = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(interrupted, { lock, tabId: 'a', manualGate: true })
  await first.init()
  await first.submit({ text: INPUT_A_PRIME })
  await drive(first)
  await first.submit({ text: '最多三条，按影响从高到低。' })
  await drive(first)
  await first.submit({ text: '换成表格。' })
  await waitGate(first, 0)
  first.pauseForUnload()
  first.dispose()
  const second = makeRuntime(interrupted, { lock, tabId: 'b' })
  await second.init()
  const recoveredState = await settle(second)
  const recoveredRun = recoveredState.runs.at(-1)
  assert.equal(recoveredRun?.terminal?.type, normalRun?.terminal?.type)
  assert.equal(recoveredState.items[0].question?.reason, normalState.items[0].question?.reason)
  assert.equal(recoveredState.items[0].versions.length, normalState.items[0].versions.length)
  second.dispose()
})

test('a delivered terminal interrupted after the last step does not deliver twice', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(storage, { lock, tabId: 'a', manualGate: true })
  await first.init()
  await first.submit({ text: INPUT_A })
  for (let index = 0; index < 6; index += 1) {
    await waitGate(first, index)
    if (index < 5) first.releaseGate()
  }
  const gated = await first.snapshot()
  assert.equal(gated.runs[0].pendingTerminal?.type, 'delivered')
  assert.equal(gated.items[0].versions.length, 0)
  first.pauseForUnload()
  first.dispose()
  const second = makeRuntime(storage, { lock, tabId: 'b' })
  await second.init()
  const state = await settle(second)
  assert.equal(state.items[0].versions.length, 1)
  assert.equal(state.runs.length, 1)
  assert.equal(state.runs[0].terminal?.version, 1)
  second.dispose()
})

test('a material question interrupted after read keeps its question', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(storage, { lock, tabId: 'a', manualGate: true })
  await first.init()
  await first.submit({ text: '把试用反馈整理成改进清单' })
  await waitGate(first, 0)
  const gated = await first.snapshot()
  assert.equal(gated.runs[0].pendingTerminal?.type, 'question')
  first.pauseForUnload()
  first.dispose()
  const second = makeRuntime(storage, { lock, tabId: 'b' })
  await second.init()
  const state = await settle(second)
  assert.equal(state.items[0].versions.length, 0)
  assert.equal(state.items[0].question?.reason, 'material_missing')
  assert.equal(state.runs[0].terminal?.type, 'question')
  second.dispose()
})

test('a duplicate requirement interrupted after apply becomes a notice without a version', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(storage, { lock, tabId: 'a', manualGate: true })
  await first.init()
  await first.submit({ text: INPUT_A })
  await drive(first)
  await first.submit({ text: '三条以内，按影响排序' })
  await drive(first)
  const versions = (await first.snapshot()).items[0].versions.length
  await first.submit({ text: '三条以内，按影响排序' })
  await waitGate(first, 0)
  const gated = await first.snapshot()
  assert.equal(gated.runs.at(-1)?.pendingTerminal?.type, 'notice')
  first.pauseForUnload()
  first.dispose()
  const second = makeRuntime(storage, { lock, tabId: 'b' })
  await second.init()
  const state = await settle(second)
  assert.equal(state.items[0].versions.length, versions)
  assert.equal(state.runs.at(-1)?.terminal?.type, 'notice')
  second.dispose()
})

test('an S1 in-flight snapshot is restarted from step 1, keeping runId and versions', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(storage, { lock, tabId: 'a', manualGate: true })
  await first.init()
  await first.submit({ text: INPUT_A_PRIME })
  await drive(first)
  await first.submit({ text: '最多三条，按影响从高到低。' })
  await drive(first)
  await first.submit({ text: '换成表格。' })
  await waitGate(first, 0)
  const gated = await first.snapshot()
  const runId = gated.runs.at(-1)?.id
  first.pauseForUnload()
  first.dispose()
  // Simulate a snapshot written by the S1 build: no pendingTerminal, no runtimeVersion.
  const raw = JSON.parse(storage.getItem(STORE_KEY) ?? '{}') as SpaceState
  const oldRun = raw.runs.find((run) => run.id === runId)
  assert.ok(oldRun)
  delete oldRun.pendingTerminal
  delete oldRun.runtimeVersion
  oldRun.status = 'running'
  oldRun.owner = 'old-tab'
  oldRun.leaseUntil = Date.now() + 60000
  oldRun.stepIndex = 1
  oldRun.steps[0] = { ...oldRun.steps[0], status: 'done', detail: '没有可执行的要求' }
  raw.requests = {}
  storage.setItem(STORE_KEY, JSON.stringify(raw))
  const second = makeRuntime(storage, { lock, tabId: 'b' })
  await second.init()
  const state = await settle(second)
  const recovered = state.runs.find((run) => run.id === runId)
  assert.equal(recovered?.restartedFromLegacy, true)
  assert.equal(recovered?.status, 'question')
  assert.equal(state.items[0].versions.length, 2)
  assert.equal(state.items[0].question?.reason, 'ambiguous_constraint')
  assert.equal(state.items[0].state, 'needs_input')
  const progress = state.messages.find(
    (message) => message.role === 'agent' && message.kind === 'progress' && message.runId === runId,
  )
  assert.equal(progress && 'status' in progress ? progress.status : undefined, 'question')
  second.dispose()
})

// ---------------------------------------------------------------- R1 request replay

test('two explicit ids for the same content are each bound and replay their terminal', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  const a = await runtime.submit({ text: INPUT_A, requestId: 'id-a' })
  await settle(runtime)
  const b = await runtime.submit({ text: INPUT_A, requestId: 'id-b' })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(b.duplicate, true)
  assert.equal(b.runId, a.runId)
  const state = await settle(runtime)
  assert.equal(state.runs.length, 1)
  assert.equal(state.items[0].versions.length, 1)
  assert.equal(Object.keys(state.requests).length, 2)
  const replayA = await runtime.submit({ text: INPUT_A, requestId: 'id-a' })
  assert.equal(replayA.duplicate, true)
  assert.equal(replayA.runId, a.runId)
  assert.equal(replayA.status, 'delivered')
  assert.equal(replayA.terminal?.type, 'delivered')
  assert.equal(replayA.terminal?.version, 1)
  const replayB = await runtime.submit({ text: INPUT_A, requestId: 'id-b' })
  assert.equal(replayB.duplicate, true)
  assert.equal(replayB.runId, a.runId)
  assert.equal(replayB.terminal?.type, 'delivered')
  const changedA = await runtime.submit({ text: INPUT_B, requestId: 'id-a' })
  const changedB = await runtime.submit({ text: INPUT_B, requestId: 'id-b' })
  assert.equal(changedA.conflict, true)
  assert.equal(changedB.conflict, true)
  assert.equal((await runtime.snapshot()).items[0].versions.length, 1)
  runtime.dispose()
})

test('an auto-generated duplicate send is bound to the same run and replays it', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex(), now: clock(undefined, 50) })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  const second = await runtime.submit({ text: INPUT_A })
  const state = await settle(runtime)
  assert.equal(second.duplicate, true)
  const ids = Object.keys(state.requests)
  assert.equal(ids.length, 2)
  const aliasId = ids.find((id) => id !== state.runs[0].requestId)
  assert.ok(aliasId)
  const replay = await runtime.submit({ text: INPUT_A, requestId: aliasId })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.runId, state.runs[0].id)
  assert.equal(replay.terminal?.type, 'delivered')
  const changed = await runtime.submit({ text: INPUT_B, requestId: aliasId })
  assert.equal(changed.conflict, true)
  runtime.dispose()
})

test('a discussion receipt binds its reply and replays without a second message', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  const first = await runtime.submit({ text: '这个工具以后会支持导出吗？', requestId: 'disc-1' })
  assert.equal(first.ok, true)
  assert.equal(first.notice, true)
  assert.ok(first.messageId)
  const before = runtime.snapshot()
  assert.equal(before.items.length, 0)
  assert.equal(before.runs.length, 0)
  const count = before.messages.length
  const replay = await runtime.submit({ text: '这个工具以后会支持导出吗？', requestId: 'disc-1' })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.terminal?.type, 'notice')
  assert.equal(replay.messageId, first.messageId)
  assert.equal(runtime.snapshot().messages.length, count)
  const changed = await runtime.submit({ text: '换一句讨论。', requestId: 'disc-1' })
  assert.equal(changed.conflict, true)
  runtime.dispose()
})

test('a second explicit suggestion with the same text replays the first run, not a new version', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  await settle(runtime)
  const first = await runtime.submit({ text: '三条以内，按影响排序', requestId: 's-1' })
  await settle(runtime)
  const versions = runtime.snapshot().items[0].versions.length
  const second = await runtime.submit({ text: '三条以内，按影响排序', requestId: 's-2' })
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true)
  assert.equal(second.runId, first.runId)
  const state = await settle(runtime)
  assert.equal(state.items[0].versions.length, versions)
  const run = state.runs.find((entry) => entry.id === second.runId)
  assert.equal(run?.terminal?.type, 'delivered')
  const replay = await runtime.submit({ text: '三条以内，按影响排序', requestId: 's-2' })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.terminal?.type, 'delivered')
  assert.equal((await runtime.submit({ text: '只保留影响 4 分以上的', requestId: 's-2' })).conflict, true)
  assert.equal(first.ok, true)
  runtime.dispose()
})

test('an answer for a closed question is a bound notice and adds no version', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: '把试用反馈整理成改进清单' })
  await settle(runtime)
  await runtime.submit({ text: INPUT_C, requestId: 'ans-1' })
  const afterFirst = await settle(runtime)
  assert.equal(afterFirst.items[0].versions.length, 1)
  const itemId = afterFirst.items[0].id
  const second = await runtime.submit({ text: INPUT_C, kind: 'answer', itemId, requestId: 'ans-2' })
  const state = await settle(runtime)
  assert.equal(second.ok, true)
  assert.equal(second.notice, true)
  assert.equal(state.items[0].versions.length, 1)
  const replay = await runtime.submit({ text: INPUT_C, kind: 'answer', itemId, requestId: 'ans-2' })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.terminal?.type, 'notice')
  runtime.dispose()
})

// ---------------------------------------------------------------- base lifecycle

test('one send delivers once, with zero flow clicks and zero worker opens', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  const outcome = await runtime.submit({ text: INPUT_A })
  assert.equal(outcome.ok, true)
  const state = await settle(runtime)
  assert.equal(state.items.length, 1)
  const item = state.items[0]
  assert.equal(item.state, 'delivered')
  assert.equal(item.versions.length, 1)
  assert.equal(item.versions[0].included.length, 9)
  assert.deepEqual(itemAudit(state, item.id), { userMessages: 1, flowClicks: 0, workerOpens: 0 })
  assert.equal(state.runs.length, 1)
  assert.equal(state.runs[0].status, 'delivered')
  assert.equal(state.runs[0].terminal?.version, 1)
  assert.ok(state.messages.some((message) => message.role === 'agent' && message.kind === 'progress'))
  assert.ok(state.messages.some((message) => message.role === 'agent' && message.kind === 'delivery'))
  runtime.dispose()
})

test('double submit of the same content is accepted once', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex(), now: clock(undefined, 50) })
  await runtime.init()
  const first = await runtime.submit({ text: INPUT_A })
  const second = await runtime.submit({ text: INPUT_A })
  assert.equal(first.ok, true)
  assert.equal(second.duplicate, true)
  const state = await settle(runtime)
  assert.equal(state.runs.length, 1)
  assert.equal(state.items.length, 1)
  assert.equal(state.messages.filter((message) => message.role === 'user').length, 1)
  runtime.dispose()
})

test('requestId replay returns the original run; changed payload is a conflict', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  const first = await runtime.submit({ text: INPUT_A, requestId: 'req-fixed' })
  await settle(runtime)
  const replay = await runtime.submit({ text: INPUT_A, requestId: 'req-fixed' })
  assert.equal(replay.ok, true)
  assert.equal(replay.duplicate, true)
  assert.equal(replay.runId, first.runId)
  const conflict = await runtime.submit({ text: INPUT_B, requestId: 'req-fixed' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.conflict, true)
  const state = runtime.snapshot()
  assert.equal(state.runs.length, 1)
  assert.equal(state.messages.filter((message) => message.role === 'user').length, 1)
  runtime.dispose()
})

test('a suggestion sent before the first delivery is queued and applied in order', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(storage, { lock, tabId: 'tab-a', manualGate: true })
  await first.init()
  const start = await first.submit({ text: INPUT_A })
  await sleep(5)
  const suggestion = await first.submit({ text: '三条以内，按影响排序' })
  assert.equal(suggestion.ok, true)
  const second = await first.submit({ text: '只保留影响 4 分以上的' })
  assert.equal(second.ok, true)
  const state = await drive(first)
  assert.equal(state.items.length, 1)
  const item = state.items[0]
  assert.equal(item.versions.length, 3)
  assert.equal(item.versions[0].included.length, 9)
  assert.equal(item.versions[1].included.length, 3)
  assert.equal(item.versions[2].included.length, 3)
  assert.equal(item.versions[1].origin, 'suggestion')
  assert.equal(item.versions[2].origin, 'suggestion')
  assert.equal(state.runs.length, 3)
  assert.equal(state.runs.filter((run) => run.status === 'delivered').length, 3)
  assert.equal(state.messages.filter((message) => message.role === 'user').length, 3)
  assert.ok(state.items[0].runIds.length === 3)
  assert.equal(start.ok, true)
  first.dispose()
})

test('a suggestion right after delivery revises the same item', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  await settle(runtime)
  const outcome = await runtime.submit({ text: '三条以内，按影响排序' })
  assert.equal(outcome.ok, true)
  const state = await settle(runtime)
  assert.equal(state.items.length, 1)
  const item = state.items[0]
  assert.equal(item.versions.length, 2)
  assert.equal(item.versions[1].included.length, 3)
  assert.match(item.versions[1].change?.headline ?? '', /9 → 3/)
  assert.equal(state.messages.filter((message) => message.role === 'user' && message.itemId === item.id).length, 2)
  runtime.dispose()
})

test('a second material set becomes its own item with its own evidence', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  await settle(runtime)
  await runtime.submit({ text: INPUT_B })
  const state = await settle(runtime)
  assert.equal(state.items.length, 2)
  const [first, second] = state.items
  assert.notEqual(first.input?.receipt.digest, second.input?.receipt.digest)
  assert.match(second.versions[0].markdown, /闪退/)
  assert.doesNotMatch(second.versions[0].markdown, /白屏/)
  runtime.dispose()
})

test('pause and reopen resumes the same run and never delivers twice', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const first = makeRuntime(storage, { lock, tabId: 'tab-old', manualGate: true })
  await first.init()
  await first.submit({ text: INPUT_A })
  await sleep(10)
  const gated = first.gateState()
  assert.ok(gated)
  const runId = gated?.runId
  first.pauseForUnload()
  first.dispose()
  const paused = JSON.parse(storage.getItem(STORE_KEY) ?? '{}') as SpaceState
  const pausedRun = paused.runs.find((run) => run.id === runId)
  assert.equal(pausedRun?.paused, true)
  assert.ok((pausedRun?.stepIndex ?? 0) >= 1)
  const second = makeRuntime(storage, { lock, tabId: 'tab-new', now: clock('2026-11-21T10:00:00.000Z') })
  await second.init()
  const state = await settle(second)
  const resumed = state.runs.find((run) => run.id === runId)
  assert.equal(resumed?.status, 'delivered')
  assert.ok((resumed?.resumedFrom ?? 0) >= 1)
  assert.equal(state.items[0].versions.length, 1)
  assert.equal(state.runs.length, 1)
  second.dispose()
})

test('two tabs queue suggestions without losing versions', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const r1 = makeRuntime(storage, { lock, tabId: 'tab-1', manualGate: true })
  const r2 = makeRuntime(storage, { lock, tabId: 'tab-2' })
  await r1.init()
  await r2.init()
  await r1.submit({ text: INPUT_A })
  await sleep(5)
  await r1.submit({ text: '三条以内，按影响排序' })
  const other = await r2.submit({ text: '只保留影响 4 分以上的' })
  assert.equal(other.ok, true)
  const afterR1 = await drive(r1)
  const afterR2 = await settle(r2)
  assert.ok(afterR1.items.length === 1 && afterR2.items.length === 1)
  const versions = afterR1.items[0].versions.map((version) => version.version)
  assert.deepEqual(versions, [1, 2, 3])
  assert.equal(new Set(versions).size, versions.length)
  const userMessages = afterR2.messages.filter((message) => message.role === 'user')
  assert.equal(userMessages.length, 3)
  const fresh = await r2.snapshot()
  assert.equal(fresh.items[0].versions.length, 3)
  r1.dispose()
  r2.dispose()
})

test('a closed owner is resumed by the other tab without a duplicate version', async () => {
  const storage = memoryStorage()
  const lock = mutex()
  const r1 = makeRuntime(storage, { lock, tabId: 'tab-a', manualGate: true })
  const r2 = makeRuntime(storage, { lock, tabId: 'tab-b' })
  await r1.init()
  await r2.init()
  await r1.submit({ text: INPUT_A })
  await sleep(10)
  const runId = r1.gateState()?.runId
  assert.ok(runId)
  r1.pauseForUnload()
  r1.dispose()
  const state = await settle(r2)
  const run = state.runs.find((entry) => entry.id === runId)
  assert.equal(run?.status, 'delivered')
  assert.equal(state.items[0].versions.length, 1)
  assert.equal(state.runs.length, 1)
  r2.dispose()
})

test('failure is recorded and an explicit retry is linked to it', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex(), faultStep: 'render' })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  let state = await settle(runtime)
  assert.equal(state.items[0].versions.length, 0)
  assert.equal(state.items[0].state, 'failed')
  assert.equal(state.runs[0].status, 'failed')
  assert.equal(state.runs[0].failure?.code, 'E_EXEC_FAILED')
  assert.ok(state.messages.some((message) => message.role === 'agent' && message.kind === 'failure'))
  const retry = await runtime.retry(state.runs[0].id)
  assert.equal(retry.ok, true)
  state = await settle(runtime)
  assert.equal(state.items[0].versions.length, 1)
  assert.equal(state.runs.length, 2)
  assert.equal(state.runs[1].retryOf, state.runs[0].id)
  assert.equal(state.runs[1].attempt, 2)
  assert.equal(state.runs[0].status, 'failed')
  runtime.dispose()
})

test('missing material asks once and the answer continues the same item', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: '把试用反馈整理成改进清单' })
  let state = await settle(runtime)
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].state, 'needs_input')
  assert.equal(state.items[0].versions.length, 0)
  assert.equal(state.items[0].question?.reason, 'material_missing')
  const itemId = state.items[0].id
  await runtime.submit({ text: INPUT_C })
  state = await settle(runtime)
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].id, itemId)
  assert.equal(state.items[0].versions.length, 1)
  assert.equal(state.items[0].question, null)
  runtime.dispose()
})

test('worker constraint applies to the same item and reads a stored snapshot', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_B })
  await settle(runtime)
  const itemId = runtime.snapshot().items[0].id
  await runtime.openWorker(itemId, 'w-rank')
  const outcome = await runtime.submit({
    text: '只保留影响 4 分以上的，按类别分组',
    kind: 'worker_constraint',
    itemId,
    workerId: 'w-rank',
  })
  assert.equal(outcome.ok, true)
  const state = await settle(runtime)
  const item = state.items[0]
  assert.equal(item.id, itemId)
  assert.equal(item.versions.length, 2)
  assert.equal(item.versions[1].included.length, 3)
  assert.ok(item.versions[1].included.every((finding) => finding.impact >= 4))
  assert.equal(item.versions[1].rules.order, 'category')
  assert.equal(item.audit.filter((event) => event.kind === 'worker-open').length, 1)
  assert.ok(item.workersSnapshot?.length)
  runtime.dispose()
})

test('a worker constraint for a missing snapshot fails with a concrete code', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  const state0 = await settle(runtime)
  const itemId = state0.items[0].id
  await runtime.submit({ text: '只保留影响 4 分以上的', kind: 'worker_constraint', itemId, workerId: 'w-missing' })
  const state = await settle(runtime)
  assert.equal(state.runs.at(-1)?.failure?.code, 'E_WORKER_MISSING')
  assert.equal(state.items[0].versions.length, 1)
  runtime.dispose()
})

test('a discussion message creates no item and no run', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  const outcome = await runtime.submit({ text: '这个工具以后会支持导出吗？' })
  assert.equal(outcome.ok, true)
  const state = runtime.snapshot()
  assert.equal(state.items.length, 0)
  assert.equal(state.runs.length, 0)
  assert.ok(state.messages.some((message) => message.role === 'agent' && message.kind === 'text' && /讨论/.test(message.text)))
  runtime.dispose()
})

test('answering a question keeps the question link on the run', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: '把试用反馈整理成改进清单' })
  let state = await settle(runtime)
  const questionId = state.items[0].question?.id
  assert.ok(questionId)
  await runtime.submit({ text: INPUT_C })
  state = await settle(runtime)
  const answer = state.runs.find((run) => run.kind === 'answer')
  assert.equal(answer?.questionId, questionId)
  assert.equal(state.items[0].versions.length, 1)
  runtime.dispose()
})

test('a duplicate requirement is recorded without a new version', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  await settle(runtime)
  await runtime.submit({ text: '三条以内，按影响排序' })
  await settle(runtime)
  const versions = runtime.snapshot().items[0].versions.length
  await runtime.submit({ text: '三条以内，按影响排序' })
  const state = await settle(runtime)
  assert.equal(state.items[0].versions.length, versions)
  assert.equal(state.runs.at(-1)?.terminal?.type, 'notice')
  assert.ok(state.messages.some((message) => message.role === 'agent' && message.kind === 'text' && /已经生效/.test(message.text)))
  runtime.dispose()
})

test('a progress question answers from the current run without a new run', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  await settle(runtime)
  const before = runtime.snapshot().runs.length
  const outcome = await runtime.submit({ text: '现在进展怎么样？' })
  assert.equal(outcome.ok, true)
  const state = runtime.snapshot()
  assert.equal(state.runs.length, before)
  assert.ok(state.messages.some((message) => message.role === 'agent' && message.kind === 'text' && /已完成 v1/.test(message.text)))
  runtime.dispose()
})

test('save failure keeps the previous snapshot and surfaces an error', async () => {
  const storage = memoryStorage()
  const runtime = makeRuntime(storage, { lock: mutex() })
  await runtime.init()
  await runtime.submit({ text: INPUT_A })
  await settle(runtime)
  const before = storage.getItem(STORE_KEY)
  const original = storage.setItem.bind(storage)
  let broken = false
  storage.setItem = (key, value) => {
    if (broken) throw new Error('磁盘写入失败（测试）')
    original(key, value)
  }
  broken = true
  await assert.rejects(() => runtime.submit({ text: '三条以内，按影响排序' }), /磁盘写入失败/)
  assert.equal(storage.getItem(STORE_KEY), before)
  assert.equal(runtime.snapshot().items[0].versions.length, 1)
  runtime.dispose()
})

test('v2 data is migrated in place and keeps old versions', async () => {
  const v2 = {
    version: 2,
    revision: 4,
    seq: 9,
    createdAt: '2026-11-20T00:00:00.000Z',
    messages: [
      { id: 'm-welcome', role: 'agent', at: '2026-11-20T00:00:00.000Z', kind: 'text', text: '旧欢迎语' },
      {
        id: 'm-progress',
        role: 'agent',
        at: '2026-11-20T00:01:00.000Z',
        kind: 'progress',
        itemId: 'W-OLD-01',
        title: '旧进度',
        steps: [{ id: 'read', label: '读取材料', detail: '10 条' }],
        workers: [],
        version: null,
      },
    ],
    items: [
      {
        id: 'W-OLD-01',
        seq: 1,
        title: '旧事项：试用反馈改进清单',
        goal: '旧目标',
        request: '旧请求',
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-20T00:02:00.000Z',
        state: 'delivered',
        input: {
          text: INPUT_A,
          receipt: { digest: 'old-digest', chars: 10, lines: 2, entries: 1, instruction: '', excerpt: '旧', at: '2026-11-20T00:00:00.000Z' },
        },
        versions: [
          {
            version: 1,
            at: '2026-11-20T00:02:00.000Z',
            origin: 'initial',
            sourceLabel: '旧来源',
            constraints: [],
            rules: { order: 'source', table: false },
            included: [],
            excluded: [],
            totalFindings: 0,
            totalEntries: 1,
            mergedCount: 0,
            receipt: { digest: 'old-digest', chars: 10, lines: 2, entries: 1, instruction: '', excerpt: '旧', at: '2026-11-20T00:00:00.000Z' },
            steps: [],
            workers: [],
            selfCheck: { quotesChecked: 0, quotesOk: 0, ordered: true, coveredLines: 0, totalEntries: 1, notes: [] },
            markdown: '# 旧成果',
            change: null,
          },
        ],
        constraints: [],
        question: null,
        audit: [],
        events: [],
      },
    ],
    counters: { userMessages: 1, flowClicks: 0, workerOpens: 0 },
  }
  const storage = memoryStorage({
    [STORE_KEY]: JSON.stringify(v2),
    'superagentpi/workbench-demo/v1': JSON.stringify({ version: 1, revision: 2, tasks: [] }),
  })
  const runtime = makeRuntime(storage, { lock: mutex() })
  const state = await runtime.init()
  assert.equal(state.version, 3)
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].versions.length, 1)
  assert.equal(state.items[0].versions[0].markdown, '# 旧成果')
  assert.ok(
    state.messages.some(
      (message) => message.role === 'agent' && message.kind === 'text' && message.text === '旧欢迎语',
    ),
  )
  const persisted = JSON.parse(storage.getItem(STORE_KEY) ?? '{}') as SpaceState
  assert.equal(persisted.version, 3)
  assert.equal(storage.getItem('superagentpi/workbench-demo/v1'), JSON.stringify({ version: 1, revision: 2, tasks: [] }))
  runtime.dispose()
})
