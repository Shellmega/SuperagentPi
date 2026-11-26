import assert from 'node:assert/strict'
import test from 'node:test'
import { DEMO_TASKS } from '../src/mock/fixtures'
import {
  TASK_FILTERS,
  countFilters,
  deliveryLabel,
  formatTime,
  matchesFilter,
  matchesSearch,
  stateMeta,
} from '../src/shared/states'

const summaries = DEMO_TASKS.map((task) => ({
  id: task.id,
  spaceId: task.spaceId,
  project: task.project,
  title: task.title,
  goal: task.goal,
  state: task.state,
  revision: task.revision,
  updatedAt: task.updatedAt,
  needsAttention: task.needsAttention,
  attentionLabel: task.attentionLabel,
  candidateVersion: task.candidateVersion,
  runId: task.runId,
  blockingCount: task.blockingCount,
  demo: true as const,
}))

test('filters count the six fixture tasks', () => {
  const counts = countFilters(summaries)
  assert.equal(counts.all, 6)
  assert.equal(counts.attention, 5)
  assert.equal(counts.running, 1)
  assert.equal(counts.waiting, 2)
  assert.equal(counts.blocked, 5)
  assert.equal(counts.closed, 0)
  assert.equal(TASK_FILTERS.length, 6)
})

test('state filters include the expected tasks', () => {
  assert.deepEqual(
    summaries.filter((task) => matchesFilter(task, 'running')).map((task) => task.id),
    ['T-101'],
  )
  assert.deepEqual(
    summaries.filter((task) => matchesFilter(task, 'waiting')).map((task) => task.id),
    ['T-102', 'T-105'],
  )
  assert.deepEqual(
    summaries.filter((task) => matchesFilter(task, 'blocked')).map((task) => task.id),
    ['T-102', 'T-103', 'T-104', 'T-105', 'T-106'],
  )
  assert.equal(summaries.filter((task) => matchesFilter(task, 'closed')).length, 0)
})

test('search matches Chinese title, goal, project, and attention label', () => {
  assert.equal(matchesSearch(summaries[3], '机械检查'), true)
  assert.equal(matchesSearch(summaries[2], 'UNKNOWN'), true)
  assert.equal(matchesSearch(summaries[5], '维护'), true)
  assert.equal(matchesSearch(summaries[0], '不存在的词'), false)
})

test('every state has a text label and icon, not only a color', () => {
  for (const task of DEMO_TASKS) {
    const meta = stateMeta(task.state)
    assert.ok(meta.label.length > 0)
    assert.ok(meta.shortLabel.length > 0)
    assert.ok(meta.icon.length > 0)
    assert.ok(meta.description.length > 0)
  }
})

test('delivery labels keep demo registration distinct from real delivery', () => {
  assert.equal(deliveryLabel('registered_demo'), '已登记（演示）')
  assert.equal(deliveryLabel('queued'), 'Pi 队列已接受')
  assert.notEqual(deliveryLabel('registered_demo'), deliveryLabel('settled'))
})

test('formatTime renders Asia/Shanghai wall-clock time', () => {
  assert.equal(formatTime('2026-11-01T22:41:18+08:00'), '22:41')
  assert.equal(formatTime('2026-11-01T14:41:18Z'), '22:41')
})
