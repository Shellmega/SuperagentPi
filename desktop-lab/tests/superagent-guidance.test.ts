import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { digest } from '../src/demo/superagent/engine'
import { createService } from '../src/demo/superagent/service/worker'
import { Runtime, STORE_KEY, memoryStorage, type LockFn } from '../src/demo/superagent/store'

const INPUT_A_PRIME = fs.readFileSync(
  path.join(__dirname, '..', '..', 'fixtures', 'superagent-s1', 'input-a-prime-desktop.txt'),
  'utf8',
)
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function mutex(): LockFn {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }
}

function clock(start = '2026-11-23T10:00:00.000Z', step = 500) {
  let time = Date.parse(start)
  return () => {
    time += step
    return new Date(time).toISOString()
  }
}

async function waitFor<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await sleep(60)
  }
  throw new Error('waitFor timed out')
}

function requestFor(text: string) {
  return {
    protocol: 'sap-run/1',
    requestId: `req-${Math.random().toString(36).slice(2, 8)}`,
    itemId: 'W-S3-TEST',
    kind: 'start',
    text,
    materialText: text,
    materialDigest: digest(text),
    baseVersion: 0,
    constraints: [],
    baseRules: { order: 'source', table: false },
    at: new Date().toISOString(),
  }
}

async function fixture(options: { gate?: boolean; guidanceMs?: number } = {}) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-s3-test-'))
  const handle = createService({ port: 0, runDir, gate: options.gate, guidanceMs: options.guidanceMs ?? 0, testMode: true })
  const port = await handle.listen()
  return { handle, port, runDir, baseUrl: `http://127.0.0.1:${port}` }
}

async function accept(baseUrl: string, request: unknown) {
  const response = await fetch(`${baseUrl}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  return response.json()
}

async function view(baseUrl: string, id: string) {
  return (await fetch(`${baseUrl}/v1/runs/${id}`)).json()
}

async function guide(baseUrl: string, id: string, request: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/v1/runs/${id}/guidance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: 'sap-run/1',
      itemId: 'W-S3-TEST',
      workerId: 'w-rank',
      expectedVersion: 0,
      at: new Date().toISOString(),
      ...request,
    }),
  })
  return { status: response.status, body: await response.json() }
}

test('a guidance received before select changes the delivered count', async () => {
  const { handle, baseUrl } = await fixture({ guidanceMs: 2500 })
  try {
    const accepted = await accept(baseUrl, requestFor(INPUT_A_PRIME))
    await waitFor(async () => {
      const current = await view(baseUrl, accepted.serviceRunId)
      return current.guidance?.state === 'open'
    })
    const receipt = await guide(baseUrl, accepted.serviceRunId, { requestId: 'g-1', text: '只交付 5 条。' })
    assert.equal(receipt.status, 202)
    assert.equal(receipt.body.accepted, true)
    assert.equal(receipt.body.state, 'queued')
    const finished = await waitFor(async () => {
      const current = await view(baseUrl, accepted.serviceRunId)
      return current.status === 'delivered' ? current : null
    })
    assert.equal(finished.version.included.length, 5)
    assert.equal(finished.version.origin, 'worker')
    assert.ok(finished.version.constraints.some((constraint: { source: string; kind: string }) => constraint.source === 'worker' && constraint.kind === 'limit'))
    assert.equal(finished.guidance.state, 'applied')
    assert.ok(finished.guidance.appliedAt)
    const late = await guide(baseUrl, accepted.serviceRunId, { requestId: 'g-late', text: '只交付 2 条。' })
    assert.equal(late.body.code, 'E_RUN_FINISHED')
    assert.equal(late.body.applied, false)
  } finally {
    await handle.close()
  }
})

test('guidance after the run is a finished receipt and cannot revive a version', async () => {
  const { handle, baseUrl } = await fixture({ guidanceMs: 80 })
  try {
    const accepted = await accept(baseUrl, requestFor(INPUT_A_PRIME))
    const finished = await waitFor(async () => {
      const current = await view(baseUrl, accepted.serviceRunId)
      return current.status === 'delivered' ? current : null
    })
    const late = await guide(baseUrl, accepted.serviceRunId, { requestId: 'g-late', text: '只交付 2 条。' })
    assert.equal(late.body.code, 'E_RUN_FINISHED')
    assert.equal(finished.version.included.length, 9)
  } finally {
    await handle.close()
  }
})

test('the same guidance request id is accepted only once', async () => {
  const { handle, baseUrl } = await fixture({ guidanceMs: 2500 })
  try {
    const accepted = await accept(baseUrl, requestFor(INPUT_A_PRIME))
    await waitFor(async () => {
      const current = await view(baseUrl, accepted.serviceRunId)
      return current.guidance?.state === 'open'
    })
    const first = await guide(baseUrl, accepted.serviceRunId, { requestId: 'dup-1', text: '只交付 4 条。' })
    const second = await guide(baseUrl, accepted.serviceRunId, { requestId: 'dup-1', text: '只交付 4 条。' })
    assert.equal(first.body.accepted, true)
    assert.equal(second.body.accepted, true)
    assert.equal(second.body.requestId, 'dup-1')
    const finished = await waitFor(async () => {
      const current = await view(baseUrl, accepted.serviceRunId)
      return current.status === 'delivered' ? current : null
    })
    assert.equal(finished.version.included.length, 4)
    assert.equal(Object.keys(finished.guidanceRequests ?? {}).length, 1)
  } finally {
    await handle.close()
  }
})

test('a terminal service run leaves no open guidance in persisted state', async () => {
  const { handle, baseUrl } = await fixture({ guidanceMs: 0 })
  const storage = memoryStorage()
  const runtime = new Runtime(storage, { lock: mutex(), tabId: 's3-clean', serviceUrl: baseUrl, now: clock() })
  try {
    await runtime.init()
    await runtime.submit({ text: INPUT_A_PRIME })
    const finished = await waitFor(() => {
      const state = runtime.snapshot()
      return state.items[0]?.versions.length === 1 ? state : null
    })
    assert.equal(finished.runs[0].guidance, undefined)
    const stored = JSON.parse(storage.getItem(STORE_KEY) ?? 'null')
    assert.equal(stored.runs[0].guidance, undefined)
    runtime.dispose()
    const reloaded = new Runtime(storage, { lock: mutex(), tabId: 's3-clean-2', serviceUrl: baseUrl, now: clock() })
    await reloaded.init()
    assert.equal(reloaded.snapshot().runs[0].guidance, undefined)
    reloaded.dispose()
  } finally {
    runtime.dispose()
    await handle.close()
  }
})

test('reloading an old terminal run clears stale open guidance and rewrites its receipt', async () => {
  const storage = memoryStorage()
  const first = new Runtime(storage, { lock: mutex(), tabId: 's3-stale', now: clock() })
  await first.init()
  await first.submit({ text: INPUT_A_PRIME })
  await waitFor(() => (first.snapshot().items[0]?.versions.length === 1 ? true : null))
  first.dispose()
  const raw = JSON.parse(storage.getItem(STORE_KEY) ?? 'null')
  const run = raw.runs[0]
  const itemId = run.itemId
  run.guidance = {
    state: 'open',
    workerId: 'w-rank',
    workerName: '影响排序 Worker',
    openedAt: '2026-11-23T13:00:00.000Z',
    deadline: '2026-11-23T13:00:08.000Z',
    requestId: 'old-open',
  }
  run.guidanceRequestId = 'old-open'
  run.guidanceMessageId = 'm-stale-guidance'
  raw.messages.push({
    id: 'm-stale-guidance',
    role: 'agent',
    at: '2026-11-23T13:00:01.000Z',
    kind: 'text',
    itemId,
    text: '已收到给影响排序 Worker 的指导：「只交付 5 条。」将在本次筛选前采用。',
  })
  storage.setItem(STORE_KEY, JSON.stringify(raw))
  const reloaded = new Runtime(storage, { lock: mutex(), tabId: 's3-stale-2', now: clock() })
  await reloaded.init()
  const state = reloaded.snapshot()
  assert.equal(state.runs[0].guidance, undefined)
  const receipt = state.messages.find((message) => message.id === 'm-stale-guidance')
  assert.ok(receipt && 'text' in receipt && receipt.text.includes('没有被采用'))
  assert.equal(state.items[0].versions.length, 1)
  reloaded.dispose()
})

test('a no-op guidance keeps its original refusal after the run ends and reload', async () => {
  const { handle, baseUrl } = await fixture({ guidanceMs: 2500 })
  const storage = memoryStorage()
  const runtime = new Runtime(storage, { lock: mutex(), tabId: 's3-noop', serviceUrl: baseUrl, now: clock() })
  try {
    await runtime.init()
    await runtime.submit({ text: INPUT_A_PRIME })
    const active = await waitFor(() => {
      const state = runtime.snapshot()
      return state.runs[0]?.guidance?.state === 'open' ? state : null
    })
    const result = await runtime.guideWorker(active.items[0].id, 'w-rank', '收到，谢谢。')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_GUIDANCE_NOOP')
    const finished = await waitFor(() => {
      const state = runtime.snapshot()
      return state.items[0]?.versions.length === 1 ? state : null
    })
    assert.equal(finished.items[0].versions[0].included.length, 9)
    assert.equal(finished.runs[0].guidance, undefined)
    assert.equal(finished.runs[0].guidanceReceipt?.code, 'E_GUIDANCE_NOOP')
    const receiptMessage = finished.messages.find((message) => 'text' in message && message.text.includes('E_GUIDANCE_NOOP'))
    assert.ok(receiptMessage && 'text' in receiptMessage && receiptMessage.text.includes('没有识别出会改变本次筛选的要求'))
    runtime.dispose()
    const reloaded = new Runtime(storage, { lock: mutex(), tabId: 's3-noop-2', serviceUrl: baseUrl, now: clock() })
    await reloaded.init()
    const persisted = reloaded.snapshot()
    const persistedReceipt = persisted.messages.find((message) => 'text' in message && message.text.includes('E_GUIDANCE_NOOP'))
    assert.ok(persistedReceipt && 'text' in persistedReceipt && persistedReceipt.text.includes('没有识别出会改变本次筛选的要求'))
    assert.equal(persisted.items[0].versions.length, 1)
    reloaded.dispose()
  } finally {
    runtime.dispose()
    await handle.close()
  }
})

test('runtime guides an active service run and applies the worker version once', async () => {
  const { handle, baseUrl } = await fixture({ guidanceMs: 2500 })
  const storage = memoryStorage()
  const runtime = new Runtime(storage, { lock: mutex(), tabId: 's3-runtime', serviceUrl: baseUrl, now: clock() })
  try {
    await runtime.init()
    await runtime.submit({ text: INPUT_A_PRIME })
    const active = await waitFor(() => {
      const state = runtime.snapshot()
      return state.runs[0]?.guidance?.state === 'open' ? state : null
    })
    const itemId = active.items[0].id
    const result = await runtime.guideWorker(itemId, 'w-rank', '只交付 5 条。')
    assert.equal(result.ok, true)
    const finished = await waitFor(() => {
      const state = runtime.snapshot()
      return state.items[0]?.versions.length === 1 ? state : null
    })
    assert.equal(finished.items[0].versions[0].included.length, 5)
    assert.equal(finished.items[0].versions[0].origin, 'worker')
    assert.equal(finished.runs[0].guidance?.state, 'applied')
    assert.equal(finished.items[0].versions[0].guidance?.workerName, '影响排序 Worker')
    assert.ok(finished.items[0].versions[0].markdown.includes('运行中指导进入 v1'))
    assert.ok(
      finished.messages.some(
        (message) =>
          'kind' in message &&
          message.kind === 'text' &&
          'text' in message &&
          message.text.includes('已进入 v1') &&
          message.text.includes('已采用'),
      ),
    )
    assert.ok(
      finished.messages.some(
        (message) =>
          'kind' in message && message.kind === 'text' && 'text' in message && message.text.includes('运行中指导：收到'),
      ),
    )
    runtime.dispose()
  } finally {
    runtime.dispose()
    await handle.close()
  }
})
