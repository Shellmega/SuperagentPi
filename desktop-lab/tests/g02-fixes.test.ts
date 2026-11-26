import assert from 'node:assert/strict'
import test from 'node:test'
import { G02MockBackend } from '../src/lab/backend'
import { DraftStore, SPACE_ID } from '../src/lab/types'
import type { TargetRequest, WorkerTarget } from '../src/lab/types'

async function input(b: G02MockBackend, workerId = 'W-101-source'): Promise<TargetRequest> {
  const w = await b.readWorker(workerId)
  return { target: { kind: 'worker', spaceId: SPACE_ID, taskId: w.taskId, workItemId: workerId, assignmentRef: w.assignmentRef }, mode: 'next_turn', payload: { text: '只登记一次的指导' }, expected: { taskRevision: w.task.revision, assignmentVersion: w.assignmentVersion }, clientRequestId: 'retry-id' }
}
test('acceptance: overlapping identical input retries share a stable receipt and one mutation', async () => {
  const b = new G02MockBackend(); const r = await input(b)
  const before = await b.readWork('W-101')
  const [a, c] = await Promise.all([b.submitTargetInput(r), b.submitTargetInput(structuredClone(r))])
  assert.equal(a.result.ok, true); assert.deepEqual(c, a)
  assert.deepEqual(await b.submitTargetInput(r), a)
  assert.equal((await b.readWorker('W-101-source')).messages.length, 1)
  assert.equal((await b.readWork('W-101')).task.revision, before.task.revision + 1)
  c.result.message = 'caller mutation'; assert.notDeepEqual(c, await b.submitTargetInput(r))
})
test('acceptance: concurrent reuse with changed payload is an ID conflict, never a revision conflict', async () => {
  const b = new G02MockBackend(); const r = await input(b)
  const [a, c] = await Promise.all([b.submitTargetInput(r), b.submitTargetInput({ ...r, payload: { text: 'different' } })])
  assert.equal(a.result.ok, true); assert.equal(c.result.code, 'E_REQUEST_ID_CONFLICT')
  assert.equal((await b.readWorker('W-101-source')).messages.length, 1)
})
test('acceptance: Router attention follows submitted review and revised candidate validity', async () => {
  const b = new G02MockBackend(); const w = await b.readWork('W-105'); const c = w.task.candidate!
  assert.ok((await b.readRouterHome(SPACE_ID)).attention.some(a => a.id === 'review'))
  await b.submitReview({ taskId: w.taskId, candidateId: c.id, candidateDigest: c.digest, expectedTaskRevision: w.task.revision, rubric: Object.fromEntries(c.review.rubric.map(r => [r.id, 'pass' as const])) })
  assert.equal((await b.readRouterHome(SPACE_ID)).attention.some(a => a.id === 'review'), false)
  const r = await input(b, 'W-105-write'); r.mode = 'steer'
  await b.submitTargetInput(r)
  const home = await b.readRouterHome(SPACE_ID)
  assert.equal(home.attention.some(a => a.id === 'review'), false)
  assert.ok(home.attention.some(a => a.workId === 'W-105' && a.detail.includes('旧候选失效')))
  assert.equal((await b.readWork('W-105')).task.actions.find(a => a.kind === 'adopt')?.enabled, false)
})
test('acceptance: concurrent Task control retry also has one stable receipt', async () => {
  const b = new G02MockBackend(); const before = await b.readWork('W-101')
  const r = { workId: before.id, kind: 'pause' as const, expectedTaskRevision: before.task.revision, clientRequestId: 'task-retry' }
  const [a, c] = await Promise.all([b.submitTaskControl(r), b.submitTaskControl(structuredClone(r))])
  assert.equal(a.result.ok, true); assert.deepEqual(c, a); assert.deepEqual(await b.submitTaskControl(r), a)
  assert.equal((await b.readWork('W-101')).task.revision, before.task.revision + 1)
})
test('acceptance: rejected request identity keeps its original receipt after later replacement', async () => {
  const b = new G02MockBackend(); const r = await input(b); await b.demoReplaceWorker('W-101-source')
  const [a, c] = await Promise.all([b.submitTargetInput(r), b.submitTargetInput(r)])
  assert.equal(a.result.code, 'E_TARGET_STALE'); assert.deepEqual(c, a)
  await b.demoReplaceWorker('W-101-source'); assert.deepEqual(await b.submitTargetInput(r), a)
  assert.equal((await b.readWorker('W-101-source')).messages.length, 0)
})
test('acceptance: draft recovery copies text and mode only into an empty matching Worker target', () => {
  const drafts = new DraftStore()
  const old: WorkerTarget = { kind: 'worker', spaceId: SPACE_ID, taskId: 'T-101', workItemId: 'W-101-source', assignmentRef: 'a1' }
  const current = { ...old, assignmentRef: 'a2' }; const other = { ...current, workItemId: 'W-101-write' }
  const value = { text: '长指导\n'.repeat(500), mode: 'next_turn' as const }
  drafts.write(old, value); drafts.write(other, { text: 'B', mode: 'steer' })
  assert.equal(drafts.previousWorkerDrafts(current).length, 1)
  assert.equal(drafts.copyToEmpty(old, other), false)
  drafts.write(current, { text: '已有新草稿', mode: 'pause_worker' })
  assert.equal(drafts.copyToEmpty(old, current), false); assert.equal(drafts.read(current).mode, 'pause_worker')
  drafts.clear(current); assert.equal(drafts.copyToEmpty(old, current), true)
  assert.deepEqual(drafts.read(current), value); assert.deepEqual(drafts.read(old), value)
  drafts.write(current, { text: '编辑新草稿', mode: 'steer' }); assert.deepEqual(drafts.read(old), value)
  assert.equal(drafts.read(other).text, 'B')
})
