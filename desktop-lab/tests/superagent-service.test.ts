import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { digest } from '../src/demo/superagent/engine'
import { createService } from '../src/demo/superagent/service/worker'
import { Runtime, memoryStorage, type LockFn } from '../src/demo/superagent/store'

const INPUT_A_PRIME = fs.readFileSync(
  path.join(__dirname, '..', '..', 'fixtures', 'superagent-s1', 'input-a-prime-desktop.txt'),
  'utf8',
)
const SUGGESTION = '最多三条，按影响从高到低。'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function mutex(): LockFn {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }
}

function clock(start = '2026-11-21T12:00:00.000Z', step = 500) {
  let time = Date.parse(start)
  return () => {
    time += step
    return new Date(time).toISOString()
  }
}

async function waitFor<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeout = 12000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await sleep(60)
  }
  throw new Error('waitFor timed out')
}

function requestFor(text: string, overrides: Record<string, unknown> = {}) {
  return {
    protocol: 'sap-run/1',
    requestId: `req-${Math.random().toString(36).slice(2, 8)}`,
    itemId: 'W-S2-TEST',
    kind: 'start',
    text,
    materialText: text,
    materialDigest: digest(text),
    baseVersion: 0,
    constraints: [],
    baseRules: { order: 'source', table: false },
    at: new Date().toISOString(),
    ...overrides,
  }
}

async function serviceFixture(options: { gate?: boolean; test?: boolean } = {}) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-s2-test-'))
  const handle = createService({ port: 0, runDir, gate: options.gate, testMode: options.test })
  const port = await handle.listen()
  return { handle, port, runDir, baseUrl: `http://127.0.0.1:${port}` }
}

async function accept(baseUrl: string, request: unknown) {
  const response = await fetch(`${baseUrl}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  return { status: response.status, body: await response.json() }
}

async function view(baseUrl: string, id: string) {
  return (await fetch(`${baseUrl}/v1/runs/${id}`)).json()
}

test('service worker executes the material and returns cited findings', async () => {
  const { handle, baseUrl } = await serviceFixture()
  try {
    const request = requestFor(INPUT_A_PRIME)
    const accepted = await accept(baseUrl, request)
    assert.equal(accepted.status, 202)
    const finished = await waitFor(async () => {
      const current = await view(baseUrl, accepted.body.serviceRunId)
      return ['delivered', 'question', 'failed', 'notice'].includes(current.status) ? current : null
    })
    assert.equal(finished.status, 'delivered')
    assert.equal(finished.version.included.length, 9)
    assert.equal(finished.version.selfCheck.quotesOk, 10)
    assert.equal(finished.version.mergedCount, 1)
    assert.ok(finished.version.included.every((finding: { evidence: Array<{ quote: string }> }) => INPUT_A_PRIME.includes(finding.evidence[0].quote)))
    assert.equal(finished.executor.id, 'superagent-local-worker')
    const replay = await accept(baseUrl, request)
    assert.ok([200, 202].includes(replay.status))
    assert.equal(replay.body.serviceRunId, accepted.body.serviceRunId)
    const changed = await accept(baseUrl, { ...request, text: 'changed', materialDigest: digest('changed'), materialText: 'changed' })
    assert.equal(changed.status, 409)
  } finally {
    await handle.close()
  }
})

test('service returns question and notice without a version', async () => {
  const { handle, baseUrl } = await serviceFixture()
  try {
    const missing = await accept(baseUrl, requestFor('把试用反馈整理成改进清单'))
    const question = await waitFor(async () => {
      const current = await view(baseUrl, missing.body.serviceRunId)
      return current.status === 'question' ? current : null
    })
    assert.equal(question.terminal.type, 'question')
    assert.equal(question.version, undefined)

    const start = await accept(baseUrl, requestFor(INPUT_A_PRIME))
    const delivered = await waitFor(async () => {
      const current = await view(baseUrl, start.body.serviceRunId)
      return current.status === 'delivered' ? current : null
    })
    const firstSuggestion = await accept(
      baseUrl,
      requestFor(SUGGESTION, {
        kind: 'suggestion',
        materialText: INPUT_A_PRIME,
        materialDigest: digest(INPUT_A_PRIME),
        baseVersion: 1,
        constraints: [],
        baseRules: delivered.version.rules,
      }),
    )
    const revised = await waitFor(async () => {
      const current = await view(baseUrl, firstSuggestion.body.serviceRunId)
      return current.status === 'delivered' ? current : null
    })
    const duplicate = await accept(
      baseUrl,
      requestFor(SUGGESTION, {
        kind: 'suggestion',
        materialText: INPUT_A_PRIME,
        materialDigest: digest(INPUT_A_PRIME),
        baseVersion: 2,
        constraints: revised.version.constraints,
        baseRules: revised.version.rules,
      }),
    )
    const notice = await waitFor(async () => {
      const current = await view(baseUrl, duplicate.body.serviceRunId)
      return current.status === 'notice' ? current : null
    })
    assert.equal(notice.version, undefined)
  } finally {
    await handle.close()
  }
})

test('runtime delivers and revises through the worker', async () => {
  const { handle, baseUrl } = await serviceFixture()
  const storage = memoryStorage()
  const runtime = new Runtime(storage, { lock: mutex(), tabId: 'svc-test', serviceUrl: baseUrl, now: clock() })
  try {
    await runtime.init()
    await runtime.submit({ text: INPUT_A_PRIME })
    const first = await waitFor(() => {
      const state = runtime.snapshot()
      return state.items[0]?.versions.length === 1 ? state : null
    })
    assert.equal(first.items[0].versions[0].executor?.type, 'service')
    assert.equal(first.items[0].versions[0].included.length, 9)
    assert.equal(first.runs[0].executor, 'service')
    await runtime.submit({ text: SUGGESTION })
    const second = await waitFor(() => {
      const state = runtime.snapshot()
      return state.items[0]?.versions.length === 2 ? state : null
    })
    assert.equal(second.items[0].versions[1].included.length, 3)
    assert.equal(second.messages.filter((message) => message.role === 'user').length, 2)
    runtime.dispose()
  } finally {
    runtime.dispose()
    await handle.close()
  }
})

test('runtime reconnects to the same service run after reopen', async () => {
  const { handle, baseUrl } = await serviceFixture({ gate: true })
  const storage = memoryStorage()
  const first = new Runtime(storage, { lock: mutex(), tabId: 'svc-a', serviceUrl: baseUrl, now: clock() })
  await first.init()
  await first.submit({ text: INPUT_A_PRIME })
  const gated = await waitFor(() => {
    const state = first.snapshot()
    const run = state.runs[0]
    return run?.serviceRunId && run.stepIndex >= 1 ? run : null
  })
  const serviceRunId = gated.serviceRunId
  assert.ok(serviceRunId)
  first.pauseForUnload()
  first.dispose()
  const second = new Runtime(storage, { lock: mutex(), tabId: 'svc-b', serviceUrl: baseUrl, now: clock('2026-11-21T13:00:00.000Z') })
  await second.init()
  for (let i = 0; i < 60; i += 1) {
    const current = await view(baseUrl, serviceRunId)
    if (['delivered', 'question', 'failed', 'notice'].includes(current.status)) break
    await fetch(`${baseUrl}/v1/runs/${serviceRunId}/release`, { method: 'POST' }).catch(() => {})
    await sleep(100)
  }
  const state = await waitFor(() => {
    const current = second.snapshot()
    return !current.runs.some((run) => run.status === 'queued' || run.status === 'running') ? current : null
  })
  assert.equal(state.runs[0].serviceRunId, serviceRunId)
  assert.equal(state.items[0].versions.length, 1)
  second.dispose()
  await handle.close()
})

test('runtime records a service fault and retries', async () => {
  const { handle, baseUrl } = await serviceFixture({ test: true })
  const storage = memoryStorage()
  const runtime = new Runtime(storage, { lock: mutex(), tabId: 'svc-f', serviceUrl: baseUrl, now: clock() })
  try {
    await runtime.init()
    await fetch(`${baseUrl}/v1/test/fault`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ step: 'render', times: 1 }),
    })
    await runtime.submit({ text: INPUT_A_PRIME })
    const failed = await waitFor(() => {
      const state = runtime.snapshot()
      return state.runs[0]?.status === 'failed' ? state : null
    })
    assert.equal(failed.runs[0].failure?.code, 'E_EXEC_FAILED')
    assert.equal(failed.items[0].versions.length, 0)
    await runtime.retry(failed.runs[0].id)
    const delivered = await waitFor(() => {
      const state = runtime.snapshot()
      return state.items[0]?.versions.length === 1 ? state : null
    })
    assert.equal(delivered.runs[1].retryOf, delivered.runs[0].id)
    runtime.dispose()
  } finally {
    runtime.dispose()
    await handle.close()
  }
})

test('a restarted worker marks an in-flight run as interrupted', async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-s2-restart-'))
  const first = createService({ port: 0, runDir, gate: true, testMode: true })
  const port = await first.listen()
  const baseUrl = `http://127.0.0.1:${port}`
  const accepted = await accept(baseUrl, requestFor(INPUT_A_PRIME))
  await waitFor(async () => {
    const current = await view(baseUrl, accepted.body.serviceRunId)
    return current.status === 'running' && current.steps.some((step: { status: string }) => step.status === 'done')
  })
  await first.close()
  const second = createService({ port: 0, runDir })
  const secondPort = await second.listen()
  try {
    const interrupted = await view(`http://127.0.0.1:${secondPort}`, accepted.body.serviceRunId)
    assert.equal(interrupted.status, 'failed')
    assert.equal(interrupted.failure.code, 'E_SERVICE_INTERRUPTED')
    assert.equal(interrupted.requestId, accepted.body.requestId)
  } finally {
    await second.close()
  }
})
