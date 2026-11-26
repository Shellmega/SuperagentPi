import assert from 'node:assert/strict'
import test from 'node:test'
import { G02MockBackend } from '../src/lab/backend'
import { DraftStore, SPACE_ID, draftKey } from '../src/lab/types'
import type { InputMode, InputTarget, TargetRequest } from '../src/lab/types'

async function request(backend: G02MockBackend, workerId = 'W-101-source', mode: InputMode = 'supplement', id = 'request-1'): Promise<TargetRequest> {
  const w = await backend.readWorker(workerId)
  return { target: { kind: 'worker', spaceId: SPACE_ID, taskId: w.taskId, workItemId: w.workItemId, assignmentRef: w.assignmentRef }, mode, payload: { text: '补充固定版本来源' }, expected: { taskRevision: w.task.revision, assignmentVersion: w.assignmentVersion }, clientRequestId: id }
}

test('UI-01 discussion stays in Router thread; does not create a Task or Session item', async () => {
  const b = new G02MockBackend(); const before = await b.readRouterHome(SPACE_ID)
  const result = await b.submitTargetInput({ target: { kind: 'router', spaceId: SPACE_ID, threadId: before.threadId }, mode: 'supplement', payload: { text: '我们先讨论方案。' }, expected: {}, clientRequestId: 'discussion' })
  const after = await b.readRouterHome(SPACE_ID)
  assert.equal(after.works.length, 6); assert.deepEqual(after.works, before.works); assert.equal(after.threadId, before.threadId)
  assert.equal(after.messages.length, 1); assert.equal(result.registration, 'registered_demo'); assert.equal(result.state, 'pending')
  assert.equal(result.target.kind, 'router'); assert.equal(result.clientRequestId, 'discussion')
})
test('UI-02 compact/recovery keeps work, requirements, decisions and assignment continuous', async () => {
  const b = new G02MockBackend(); const before = await b.readWork('W-101')
  await b.demoAdvanceRun('W-101'); await b.demoAdvanceRun('W-101')
  const after = await b.readWork('W-101')
  assert.equal(after.id, before.id); assert.deepEqual(after.task.requirements, before.task.requirements)
  assert.deepEqual(after.requirementHistory, before.requirementHistory); assert.deepEqual(after.decisions, before.decisions)
  assert.equal(after.workers[0].assignmentRef, before.workers[0].assignmentRef); assert.equal(after.workers[0].history.length, 3)
  assert.equal((await b.readRouterHome(SPACE_ID)).works.length, 6)
})
test('UI-03 draft keys isolate Space, Router global/about, Task, Worker and assignment', () => {
  const targets: InputTarget[] = [
    { kind: 'router', spaceId: SPACE_ID, threadId: 'router-main' },
    { kind: 'router', spaceId: SPACE_ID, threadId: 'router-work-W-101', taskId: 'T-101', workItemId: 'W-101' },
    { kind: 'worker', spaceId: SPACE_ID, taskId: 'T-101', workItemId: 'W-101-source', assignmentRef: 'a1' },
    { kind: 'worker', spaceId: SPACE_ID, taskId: 'T-101', workItemId: 'W-101-write', assignmentRef: 'a1' },
    { kind: 'worker', spaceId: SPACE_ID, taskId: 'T-101', workItemId: 'W-101-source', assignmentRef: 'a2' },
    { kind: 'router', spaceId: 'another-space', threadId: 'router-main' },
  ]
  const store = new DraftStore(); targets.forEach((t,i) => store.write(t,{ text: `draft-${i}`, mode: i%2 ? 'steer' : 'supplement' }))
  assert.equal(new Set(targets.map(draftKey)).size, targets.length)
  targets.slice().reverse().forEach(t => assert.equal(store.read(t).text, `draft-${targets.indexOf(t)}`))
  store.clear(targets[2]); assert.equal(store.read(targets[2]).text, ''); assert.equal(store.read(targets[3]).text, 'draft-3')
})
test('UI-04 replaced assignment returns structured stale without appending to old or new recipient', async () => {
  const b = new G02MockBackend(); const r = await request(b); await b.demoReplaceWorker(r.target.workItemId!)
  const result = await b.submitTargetInput(r)
  assert.equal(result.result.code, 'E_TARGET_STALE'); assert.equal(result.registration, undefined); assert.deepEqual(result.target, r.target)
  assert.notEqual(result.result.currentAssignmentRef, r.target.kind === 'worker' && r.target.assignmentRef)
  const current = await b.readWorker('W-101-source'); assert.equal(current.messages.length, 0)
  const old = await b.readWorker('W-101-source', r.target.kind === 'worker' ? r.target.assignmentRef : '')
  assert.equal(old.active, false); assert.equal(old.messages.length, 0)
})
test('UI-05 immediate revision invalidates old candidate/review and leaves adopted requirements behind', async () => {
  const b = new G02MockBackend(); const before = await b.readWork('W-105')
  const result = await b.submitTargetInput(await request(b, 'W-105-write', 'steer'))
  assert.equal(result.result.ok, true); await b.demoPublishOldCandidate('W-105')
  const after = await b.readWork('W-105')
  assert.equal(after.requirementVersion, before.requirementVersion + 1)
  assert.equal(after.workers[0].adoptedRequirementVersion, before.requirementVersion)
  assert.equal(after.candidateGate.stale, true); assert.equal(after.candidateGate.attemptedOldPublication, true)
  assert.equal(after.task.candidate?.acceptance.state, 'blocked'); assert.equal(after.task.candidate?.review.status, 'not_started')
  const rejected = await b.submitReview({ taskId: 'T-105', candidateId: before.task.candidate!.id, candidateDigest: before.task.candidate!.digest, rubric: { R1: 'pass', R2: 'pass', R3: 'pass' }, expectedTaskRevision: after.task.revision })
  assert.equal(rejected.result.code, 'E_CANDIDATE_STALE')
})
test('six legacy states, missing projection and finalizing blockers survive navigation', async () => {
  const b = new G02MockBackend(); const states = []
  for (let i = 101; i <= 106; i++) {
    const w = await b.readWork(`W-${i}`); states.push(w.state); assert.equal(w.workers[0].state, w.state)
    assert.equal(w.task.actions.find(a => a.kind === 'adopt')?.enabled ?? false, false)
  }
  assert.equal(new Set(states).size, 6)
  assert.equal((await b.readWork('W-103')).task.projection.code, 'E_PROJECTION_FACTS')
  assert.equal((await b.readWork('W-106')).task.blockers.length, 3)
})
test('QQ four capabilities, mention limit, gap and duplicate event visible; no task mutation', async () => {
  const b = new G02MockBackend(); const before = await b.readRouterHome(SPACE_ID); const cs = await b.readConnections(SPACE_ID)
  assert.equal(new Set(cs.map(c => c.capability)).size, 4)
  assert.match(cs[0].coverage, /未观察全群/); assert.match(cs[0].gap, /缺口/)
  assert.equal(cs.flatMap(c => c.events).length, 2); assert.equal(cs[0].events[0].duplicates, 1)
  assert.ok(cs.every(c => c.speechRule.includes('群发禁用')))
  assert.deepEqual((await b.readRouterHome(SPACE_ID)).works, before.works)
})
test('advisor consultation IDs/session labels independent; findings are not authority', async () => {
  const b = new G02MockBackend(); const a = await b.requestDesignConsultation('decision-x'); const c = await b.requestDesignConsultation('decision-x')
  assert.notEqual(a.consultationId, c.consultationId); assert.notEqual(a.sessionLabel, c.sessionLabel); assert.match(a.sessionLabel, /不 fork Router/)
  assert.equal(new Set(a.independent.map(f => f.response)).size, 4); assert.ok(a.independent.some(f => f.finding.includes('证据不足')))
  assert.equal(a.prohibited.length, 6); assert.equal(a.unresolved.length, 2)
})
for (const mode of ['supplement', 'next_turn', 'steer', 'pause_worker'] as InputMode[]) test(`target receipt ${mode} echoes target, expected and clientRequestId with no delivery fact`, async () => {
  const b = new G02MockBackend(); const r = await request(b, 'W-101-source', mode); const op = await b.submitTargetInput(r)
  assert.deepEqual(op.target, r.target); assert.deepEqual(op.expected, r.expected); assert.equal(op.clientRequestId, r.clientRequestId)
  assert.equal(op.state, 'pending'); assert.equal(op.registration, 'registered_demo'); assert.match(op.result.message, /模拟受理/)
  assert.equal((await b.readWorker('W-101-write')).messages.length, 0)
})
test('pause Worker, pause Task and cancel Task have different scope and receipts', async () => {
  const b = new G02MockBackend(); const worker = await b.submitTargetInput(await request(b, 'W-101-source', 'pause_worker'))
  const pause = await b.submitTaskControl({ workId: 'W-101', kind: 'pause', expectedTaskRevision: (await b.readWork('W-101')).task.revision, clientRequestId: 'task-pause' })
  const cancel = await b.submitTaskControl({ workId: 'W-101', kind: 'cancel', expectedTaskRevision: (await b.readWork('W-101')).task.revision, clientRequestId: 'task-cancel' })
  assert.equal(worker.target.kind, 'worker'); assert.equal(pause.target.kind, 'router'); assert.equal(cancel.target.kind, 'router')
  assert.deepEqual([worker.mode, pause.mode, cancel.mode], ['pause_worker', 'pause_task', 'cancel_task'])
  assert.ok([worker, pause, cancel].every(op => op.registration === 'registered_demo'))
})
test('UNKNOWN resume remains disabled and cancellation does not erase blockers', async () => {
  const b = new G02MockBackend(); const before = await b.readWork('W-103')
  const resume = await b.submitTaskControl({ workId: before.id, kind: 'resume', expectedTaskRevision: before.task.revision, clientRequestId: 'resume-unknown' })
  assert.equal(resume.result.ok, false)
  await b.submitTaskControl({ workId: before.id, kind: 'cancel', expectedTaskRevision: before.task.revision, clientRequestId: 'cancel-unknown' })
  const after = await b.readWork(before.id); assert.equal(after.state, 'unknown'); assert.deepEqual(after.task.blockers, before.task.blockers)
})
test('idempotent request retry returns same receipt; changed target/text rejected', async () => {
  const b = new G02MockBackend(); const r = await request(b); const first = await b.submitTargetInput(r)
  assert.deepEqual(await b.submitTargetInput(r), first); assert.equal((await b.readWorker('W-101-source')).messages.length, 1)
  assert.equal((await b.submitTargetInput({ ...r, payload: { text: 'different' } })).result.code, 'E_REQUEST_ID_CONFLICT')
})
test('task revision, assignment version, space and parent Task are checked', async () => {
  for (const field of ['task', 'version', 'space', 'parent']) {
    const b = new G02MockBackend(); const r = await request(b)
    if (field === 'task') r.expected.taskRevision = -1
    if (field === 'version') r.expected.assignmentVersion = -1
    if (field === 'space') r.target.spaceId = 'wrong-space'
    if (field === 'parent' && r.target.kind === 'worker') r.target.taskId = 'T-102'
    assert.equal((await b.submitTargetInput(r)).result.ok, false, field)
    assert.equal((await b.readWorker('W-101-source')).messages.length, 0)
  }
})
test('concurrent edits with same expected Task revision cannot both succeed', async () => {
  const b = new G02MockBackend(); const r = await request(b, 'W-101-source', 'steer')
  const ops = await Promise.all([b.submitTargetInput(r), b.submitTargetInput({ ...r, clientRequestId: 'second' })])
  assert.equal(ops.filter(op => op.result.ok).length, 1)
})
test('legacy send/answer/review/action methods remain callable on G02 adapter', async () => {
  const b = new G02MockBackend(); const t = (await b.getTask('T-102'))!
  assert.equal((await b.answerQuestion({ taskId: t.id, questionId: t.question!.id, optionId: 'opt-fixed', text: '', expectedTaskRevision: t.revision })).result.applied, true)
  const t1 = (await b.getTask('T-101'))!
  assert.equal((await b.sendInput({ spaceId: SPACE_ID, taskId: t1.id, text: 'old API', intent: 'follow_up', expectedTaskRevision: t1.revision })).result.applied, true)
  const t5 = (await b.getTask('T-105'))!
  const rubric = Object.fromEntries(t5.candidate!.review.rubric.map(r => [r.id, 'pass' as const]))
  assert.equal((await b.submitReview({ taskId: t5.id, candidateId: t5.candidate!.id, candidateDigest: t5.candidate!.digest, rubric, expectedTaskRevision: t5.revision })).result.applied, true)
  assert.equal((await b.submitAction({ taskId: 'T-103', kind: 'reconcile', expectedTaskRevision: 3 })).result.applied, true)
})

