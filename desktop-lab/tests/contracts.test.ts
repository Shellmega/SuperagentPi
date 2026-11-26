import assert from 'node:assert/strict'
import test from 'node:test'
import { DEMO_TASKS } from '../src/mock/fixtures'
import { PLAN_ID } from '../src/shared/dto'

test('plan id is gui-g0 everywhere in the lab fixtures', () => {
  assert.equal(PLAN_ID, 'gui-g0')
})

test('all fixture events and summaries are explicitly demo data', () => {
  for (const task of DEMO_TASKS) {
    assert.equal(task.demo, true)
    for (const event of task.timeline) {
      assert.equal(event.demo, true, `${task.id}/${event.id}`)
    }
    for (const action of task.actions) {
      assert.equal(action.demoOnly, true)
    }
  }
})

test('blockingCount always matches the blocker list length', () => {
  for (const task of DEMO_TASKS) {
    assert.equal(task.blockingCount, task.blockers.length, task.id)
  }
})

test('state-specific fixture invariants', () => {
  const byId = new Map(DEMO_TASKS.map((task) => [task.id, task]))
  const running = byId.get('T-101')
  const waiting = byId.get('T-102')
  const unknown = byId.get('T-103')
  const failed = byId.get('T-104')
  const review = byId.get('T-105')
  const adopted = byId.get('T-106')

  assert.equal(running?.candidate?.checks.some((check) => check.state === 'pending'), true)
  assert.equal(waiting?.question?.answered, false)
  assert.equal(waiting?.question?.required, true)
  assert.equal(unknown?.projection.state, 'incomplete')
  assert.equal(unknown?.projection.code, 'E_PROJECTION_FACTS')
  assert.equal(unknown?.candidate, undefined)
  assert.equal(failed?.candidate?.checks.filter((check) => check.state === 'failed').length, 2)
  assert.equal(failed?.candidate?.review.status, 'not_started')
  assert.equal(review?.candidate?.review.status, 'in_progress')
  assert.equal(review?.candidate?.review.rubric.filter((item) => item.result === null).length, 3)
  assert.equal(adopted?.candidate?.review.status, 'submitted')
  assert.equal(adopted?.candidate?.acceptance.state, 'recorded')
  assert.ok((adopted?.blockers.length ?? 0) > 0)
  assert.equal(adopted?.projection.state, 'incomplete')
})

test('candidate digests and evidence locators are present', () => {
  for (const task of DEMO_TASKS) {
    if (!task.candidate) continue
    assert.match(task.candidate.digest, /^sha256:[0-9a-f]+$/)
    assert.ok(task.candidate.checks.length > 0)
    assert.ok(task.candidate.evidence.length > 0)
    for (const claim of task.candidate.evidence) {
      assert.ok(claim.locator.length > 0)
      assert.ok(claim.sourceVersion.length > 0)
      assert.ok(claim.excerpt.length > 0)
    }
  }
})

test('adopted fixture is not allowed to claim closable state', () => {
  const adopted = DEMO_TASKS.find((task) => task.id === 'T-106')
  assert.ok(adopted)
  assert.equal(adopted.state, 'adopted_finalizing')
  const archive = adopted.actions.find((action) => action.kind === 'archive')
  assert.equal(archive?.enabled, false)
  const acceptanceEvent = adopted.timeline.find((event) => event.kind === 'acceptance')
  assert.equal(acceptanceEvent?.kind, 'acceptance')
  if (acceptanceEvent?.kind === 'acceptance') assert.equal(acceptanceEvent.canClose, false)
})
