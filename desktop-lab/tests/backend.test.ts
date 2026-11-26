import assert from 'node:assert/strict'
import test from 'node:test'
import { MockSuperAgentBackend, assertOfflineRuntime } from '../src/mock/backend'
import { DEMO_RUNTIME, DEMO_TASKS, stateCoverage } from '../src/mock/fixtures'

const FIXED_NOW = new Date('2026-11-01T23:00:00+08:00')

function backend() {
  return new MockSuperAgentBackend(DEMO_TASKS, { now: () => FIXED_NOW })
}

test('fixtures cover every required G0 state exactly', () => {
  const coverage = stateCoverage()
  assert.deepEqual(Object.values(coverage), [true, true, true, true, true, true])
  assert.equal(coverage.running, true)
  assert.equal(coverage.waiting_answer, true)
  assert.equal(coverage.unknown, true)
  assert.equal(coverage.candidate_check_failed, true)
  assert.equal(coverage.pending_review, true)
  assert.equal(coverage.adopted_finalizing, true)
})

test('runtime never claims a live service, Pi process, or database read', async () => {
  const runtime = await backend().getRuntime()
  assertOfflineRuntime(runtime)
  assert.equal(runtime.mode, 'mock')
  assert.equal(runtime.demo, true)
  assert.equal(runtime.serviceConnected, false)
  assert.equal(runtime.piStarted, false)
  assert.equal(runtime.databaseRead, false)
  assert.match(runtime.note, /不连接控制服务/)
})

test('workspace snapshot exposes six demo tasks with attention counts', async () => {
  const snapshot = await backend().getWorkspaceSnapshot()
  assert.equal(snapshot.tasks.length, 6)
  assert.equal(snapshot.counts.total, 6)
  assert.equal(snapshot.counts.attention, 5)
  assert.equal(snapshot.counts.running, 1)
  assert.equal(snapshot.counts.waiting, 2)
  assert.equal(snapshot.counts.blocked, 5)
  assert.equal(snapshot.counts.closed, 0)
  assert.equal(snapshot.demo, true)
  assert.ok(snapshot.tasks.every((task) => task.demo === true))
})

test('sendInput registers a pending demo event and never claims delivery', async () => {
  const mock = backend()
  const before = await mock.getTask('T-101')
  assert.ok(before)
  const response = await mock.sendInput({
    spaceId: 'space-pi-research',
    taskId: 'T-101',
    text: '请补充一个中文输入测试。',
    intent: 'follow_up',
    expectedTaskRevision: before.revision,
    clientRequestId: 'test-req-1',
  })
  assert.equal(response.state, 'pending')
  assert.equal(response.demo, true)
  assert.equal(response.result.applied, true)
  assert.equal(response.result.simulated, true)
  assert.equal(response.result.code, 'DEMO_INPUT_REGISTERED')
  assert.equal(response.result.deliveryState, 'registered_demo')
  assert.ok(!['queued', 'observed', 'settled'].includes(response.result.deliveryState ?? ''))

  const after = await mock.getTask('T-101')
  assert.ok(after)
  assert.equal(after.revision, before.revision + 1)
  const last = after.timeline.at(-1)
  assert.equal(last?.kind, 'user_message')
  if (last?.kind === 'user_message') {
    assert.equal(last.text, '请补充一个中文输入测试。')
    assert.equal(last.delivery.state, 'registered_demo')
    assert.equal(last.delivery.clientRequestId, 'test-req-1')
    assert.equal(last.demo, true)
  }
})

test('stale expectedTaskRevision is rejected with a structured code', async () => {
  const mock = backend()
  const response = await mock.sendInput({
    spaceId: 'space-pi-research',
    taskId: 'T-101',
    text: '过期版本',
    intent: 'follow_up',
    expectedTaskRevision: 1,
  })
  assert.equal(response.state, 'rejected')
  assert.equal(response.result.applied, false)
  assert.equal(response.result.code, 'E_TASK_REVISION_CONFLICT')
})

test('empty input is rejected before creating an event', async () => {
  const mock = backend()
  const before = await mock.getTask('T-102')
  assert.ok(before)
  const response = await mock.sendInput({
    spaceId: 'space-pi-research',
    taskId: 'T-102',
    text: '   ',
    intent: 'follow_up',
    expectedTaskRevision: before.revision,
  })
  assert.equal(response.state, 'rejected')
  assert.equal(response.result.code, 'E_EMPTY_INPUT')
  const after = await mock.getTask('T-102')
  assert.equal(after?.timeline.length, before.timeline.length)
})

test('answering the required question moves the demo task to running', async () => {
  const mock = backend()
  const before = await mock.getTask('T-102')
  assert.ok(before?.question)
  const response = await mock.answerQuestion({
    taskId: 'T-102',
    questionId: 'q-102-01',
    optionId: 'opt-fixed',
    text: '先固定 v1。',
    expectedTaskRevision: before.revision,
  })
  assert.equal(response.result.applied, true)
  assert.equal(response.result.code, 'DEMO_ANSWER_REGISTERED')
  assert.equal(response.result.deliveryState, 'registered_demo')

  const after = await mock.getTask('T-102')
  assert.ok(after)
  assert.equal(after.state, 'running')
  assert.equal(after.question?.answered, true)
  assert.equal(after.question?.answer?.optionId, 'opt-fixed')
  assert.equal(after.blockers.length, 0)
  assert.equal(new Set(after.timeline.map((event) => event.id)).size, after.timeline.length)
})

test('review rejects an incomplete rubric and never records acceptance', async () => {
  const mock = backend()
  const before = await mock.getTask('T-105')
  assert.ok(before?.candidate && before.candidate.review.rubric.length === 3)
  const rejected = await mock.submitReview({
    taskId: 'T-105',
    candidateId: before.candidate.id,
    candidateDigest: before.candidate.digest,
    rubric: { RB1: 'pass' },
    note: '缺少两项',
    expectedTaskRevision: before.revision,
  })
  assert.equal(rejected.state, 'rejected')
  assert.equal(rejected.result.code, 'E_RUBRIC_INCOMPLETE')

  const applied = await mock.submitReview({
    taskId: 'T-105',
    candidateId: before.candidate.id,
    candidateDigest: before.candidate.digest,
    rubric: { RB1: 'pass', RB2: 'pass', RB3: 'unknown' },
    note: 'RB3 保留待定',
    expectedTaskRevision: before.revision,
  })
  assert.equal(applied.state, 'pending')
  assert.equal(applied.result.code, 'DEMO_REVIEW_REGISTERED')

  const after = await mock.getTask('T-105')
  assert.ok(after?.candidate)
  assert.equal(after.candidate.review.status, 'submitted')
  assert.equal(after.candidate.acceptance.state, 'not_started')
  assert.equal(after.state, 'pending_review')
  assert.equal(after.candidate.review.rubric[2]?.result, 'unknown')
})

test('adopt is still rejected with E_NOT_IMPLEMENTED_IN_G0 when enabled', async () => {
  const seed = structuredClone(DEMO_TASKS)
  const task = seed.find((item) => item.id === 'T-101')
  assert.ok(task)
  const adopt = task.actions.find((action) => action.kind === 'adopt')
  assert.ok(adopt)
  adopt.enabled = true
  const mock = new MockSuperAgentBackend(seed, { now: () => FIXED_NOW })
  const response = await mock.submitAction({
    taskId: 'T-101',
    kind: 'adopt',
    expectedTaskRevision: task.revision,
  })
  assert.equal(response.state, 'rejected')
  assert.equal(response.result.code, 'E_NOT_IMPLEMENTED_IN_G0')
})

test('disabled actions are rejected with the visible reason code', async () => {
  const mock = backend()
  const task = await mock.getTask('T-101')
  assert.ok(task)
  const response = await mock.submitAction({
    taskId: 'T-101',
    kind: 'archive',
    expectedTaskRevision: task.revision,
  })
  assert.equal(response.state, 'rejected')
  assert.equal(response.result.code, 'E_ACTION_DISABLED')
})

test('subscription notifies task changes and stops after unsubscribe', async () => {
  const mock = backend()
  let changes = 0
  const unsubscribe = mock.subscribe((change) => {
    assert.equal(change.demo, true)
    changes += 1
  })
  const task = await mock.getTask('T-101')
  assert.ok(task)
  await mock.submitAction({
    taskId: 'T-101',
    kind: 'pause',
    expectedTaskRevision: task.revision,
  })
  assert.equal(changes, 1)
  unsubscribe()
  const latest = await mock.getTask('T-101')
  assert.ok(latest)
  await mock.submitAction({
    taskId: 'T-101',
    kind: 'pause',
    expectedTaskRevision: latest.revision,
  })
  assert.equal(changes, 1)
})

test('returned DTOs are copies: caller mutation cannot change the mock', async () => {
  const mock = backend()
  const first = await mock.getTask('T-101')
  assert.ok(first)
  first.title = '被篡改的标题'
  const second = await mock.getTask('T-101')
  assert.notEqual(second?.title, '被篡改的标题')
})

test('assertOfflineRuntime rejects a fake live claim', () => {
  assert.throws(
    () =>
      assertOfflineRuntime({
        ...DEMO_RUNTIME,
        serviceConnected: true as unknown as false,
      }),
    /G0 夹具不得声明/,
  )
})
