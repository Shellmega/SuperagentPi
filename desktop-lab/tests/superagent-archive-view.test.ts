import { test } from 'node:test'
import assert from 'node:assert/strict'
import { archiveView } from '../src/demo/superagent/archive'
import type { ArchiveState, Deliverable, WorkItem } from '../src/demo/superagent/types'

/**
 * S4b follow-up: each archive state says only what this browser can prove.
 * `unknown` must never read as "not saved"; an explicit 4xx refusal is the only
 * state where the worker's answer is known to be negative. The recovery code is
 * a fact only after it has been shown to the user.
 */
const AT = '2026-11-24T16:00:00.000Z'
const CODE_SHOWN = 'SHOWN-TO-THE-USER-ONLY'

function deliverable(version: number): Deliverable {
  return {
    version,
    at: AT,
    origin: 'initial',
    sourceLabel: '材料 C',
    constraints: [],
    rules: { order: 'impact', table: false },
    included: [],
    excluded: [],
    totalFindings: 0,
    totalEntries: 0,
    mergedCount: 0,
    receipt: { digest: 'test', chars: 1, lines: 1, entries: 1, instruction: '', excerpt: '', at: AT },
    steps: [],
    workers: [],
    selfCheck: { quotesChecked: 0, quotesOk: 0, ordered: true, coveredLines: 0, totalEntries: 0, notes: [] },
    markdown: `# v${version}`,
    change: null,
  }
}

function item(versions: number, overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'W-TEST-01',
    seq: 1,
    title: 'test item',
    goal: 'goal',
    request: 'request',
    createdAt: AT,
    updatedAt: AT,
    state: 'delivered',
    input: null,
    versions: Array.from({ length: versions }, (_, index) => deliverable(index + 1)),
    constraints: [],
    question: null,
    audit: [],
    events: [],
    runIds: [],
    ...overrides,
  }
}

function archive(state: Partial<ArchiveState>): ArchiveState {
  return { phase: 'unknown', archivedVersion: 0, attempts: 1, ...state }
}

test('an unconfirmed first archive states local delivery and an unknown worker result, not absence', () => {
  const view = archiveView(
    item(1, { archive: archive({ phase: 'unknown', failure: { code: 'E_SERVICE_UNAVAILABLE', message: '', hint: '', at: AT } }) }),
    true,
  )
  assert.equal(view.statusLabel, '待确认 v1')
  assert.equal(view.scopeLabel, '归档结果未确认')
  assert.equal(view.headline, '本浏览器已交付 v1，可导出。Worker 的归档结果尚未确认。')
  assert.ok(
    (view.headline + view.detail).includes('本浏览器已交付 v1，可导出。Worker 的归档结果尚未确认。补存后可查看恢复码。'),
  )
  assert.match(view.detail, /上次保存没有收到回执：E_SERVICE_UNAVAILABLE。/)
  assert.match(view.detail, /补存后可查看恢复码。恢复码还没有显示。/)
  assert.match(view.detail, /档案可能已经写入；补存会核对实际版本，不新增版本或换码。/)
  assert.doesNotMatch(view.headline + view.detail, /还没有保存到本机 Worker|尚未签发|只在本浏览器/)
  assert.equal(view.codeIssued, false)
})

test('with a v1 receipt, an unconfirmed v2 says the last confirmed version and the pending one', () => {
  const view = archiveView(
    item(2, {
      recoveryCode: CODE_SHOWN,
      archive: archive({ phase: 'unknown', archivedVersion: 1, failure: { code: 'E_SERVICE_UNAVAILABLE', message: '', hint: '', at: AT } }),
    }),
    true,
  )
  assert.equal(view.statusLabel, '待确认 v2')
  assert.equal(view.scopeLabel, '最后确认到 v1')
  assert.match(view.headline, /最后确认到 v1，v2 待确认。/)
  assert.match(view.detail, /恢复码已显示：空浏览器可用它找回 v1。/)
  assert.match(view.detail, /补存后同一恢复码可找回 v2；补存只核对，不新增版本或换码。/)
  assert.equal(view.codeIssued, true)
  assert.equal(view.archivedVersion, 1)
})

test('an explicit 4xx refusal is shown as refused, with no write claimed', () => {
  const view = archiveView(
    item(1, { archive: archive({ phase: 'failed', failure: { code: 'E_CODE_OWNED', message: '', hint: '', at: AT } }) }),
    true,
  )
  assert.equal(view.statusLabel, '归档被拒 v1')
  assert.equal(view.scopeLabel, '服务拒绝本次归档')
  assert.match(view.headline, /服务明确拒绝了这次归档。/)
  assert.match(view.detail, /这次请求没有写入档案。补存可重试同一份内容。服务返回 E_CODE_OWNED。/)
  assert.doesNotMatch(view.headline + view.detail, /尚未确认|没有收到回执/)
})

test('an in-flight save reports saving without predicting the result', () => {
  const view = archiveView(item(1, { archive: archive({ phase: 'pending', failure: undefined }) }), true)
  assert.equal(view.statusLabel, '正在保存 v1')
  assert.equal(view.scopeLabel, '正在保存…')
  assert.equal(view.saving, true)
  assert.match(view.headline, /正在把这一版保存到本机 Worker。/)
  assert.match(view.detail, /等 Worker 回执后才会确认结果；恢复码确认后才会显示。/)
  assert.doesNotMatch(view.headline + view.detail, /尚未确认|没有保存/)
})

test('offline mode does not claim the worker archive is absent', () => {
  const view = archiveView(
    item(1, { archive: archive({ phase: 'unknown', failure: { code: 'E_SERVICE_UNAVAILABLE', message: '', hint: '', at: AT } }) }),
    false,
  )
  assert.equal(view.phase, 'offline')
  assert.equal(view.statusLabel, '离线')
  assert.match(view.headline, /当前离线，Worker 的归档结果无法核对。/)
  assert.match(view.detail, /切到「服务 · 本机 Worker」后才能补存或核对；离线不会改动已保存的档案。/)
  assert.doesNotMatch(view.headline + view.detail, /没有本机 Worker 档案|还没有保存到本机 Worker/)
})

test('a confirmed archive names the saved version and the shown code', () => {
  const view = archiveView(
    item(2, {
      recoveryCode: CODE_SHOWN,
      archive: archive({ phase: 'archived', archivedVersion: 2, archivedAt: AT }),
    }),
    true,
  )
  assert.equal(view.phase, 'archived')
  assert.equal(view.upToDate, true)
  assert.equal(view.statusLabel, '已归档 v2')
  assert.equal(view.scopeLabel, '已在服务档案')
  assert.match(view.headline, /本机归档：v2 已保存到本机 Worker/)
  assert.match(view.detail, /恢复码已显示：空浏览器可用它找回 v2。/)
})

test('a version delivered without an archive attempt says it was not copied yet', () => {
  const view = archiveView(item(1), true)
  assert.equal(view.attempted, false)
  assert.equal(view.statusLabel, '未补存 v1')
  assert.equal(view.scopeLabel, '还没有补存')
  assert.match(view.headline, /这一版还没有补存到本机 Worker。/)
  assert.match(view.detail, /补存后可查看恢复码。/)
})

test('a page closed mid-save is reported as interrupted, not as a rejection', () => {
  const view = archiveView(
    item(1, { archive: archive({ phase: 'unknown', failure: { code: 'E_ARCHIVE_INTERRUPTED', message: '', hint: '', at: AT } }) }),
    true,
  )
  assert.match(view.detail, /上次保存时页面关闭了，没有收到回执。/)
  assert.doesNotMatch(view.headline + view.detail, /服务明确拒绝|尚未签发|还没有保存到本机 Worker/)
})
