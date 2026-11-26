import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { actView } from '../src/demo/superagent/act-view'
import { ActClient, ActRequestError } from '../src/demo/superagent/service/act'
import { Runtime, memoryStorage, type LockFn } from '../src/demo/superagent/store'
import type { RunRecord, WorkItem } from '../src/demo/superagent/types'

/**
 * S5: the browser keeps the raw requestId/text and the Act operationId on the item, reads the
 * same operation after a reopen, and retries a lost receipt with the same request identity.
 * The adapter is a fake here; the real-material walkthrough drives the real Act API.
 */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function mutex(): LockFn {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }
}

async function waitFor<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await sleep(50)
  }
  throw new Error('waitFor timed out')
}

interface FakeOperation {
  schemaVersion: 'pisa.operation.v2'
  operationId: string
  requestId: string
  spaceId: string
  kind: string
  target: unknown
  expected: unknown
  receipt: { state: string; code?: string; completedAt?: string }
  effect: string
  effects: Record<string, unknown>
}

function effectSets(deliveryState: string) {
  const item = deliveryState === 'not_started'
    ? []
    : [{
        id: 'svc-eff-1',
        goal: 'delivered',
        target: { runNamespace: 'service', runId: 'svc-fake', epoch: 0 },
        state: deliveryState,
        evidence: {
          sequence: 4, producer: 'F1.delivery', kind: 'delivery_settled',
          artifactRef: 'artifact-fake', digest: 'a'.repeat(64), observedAt: '2026-11-03T03:30:00.000Z',
        },
      }]
  return {
    delivery: { disposition: 'required', complete: deliveryState === 'settled', version: 1, items: item },
    runner: { disposition: 'not_applicable', complete: true, version: 2, items: [] },
    job: { disposition: 'not_applicable', complete: true, version: 2, items: [] },
    adoption: { disposition: 'not_applicable', complete: true, version: 2, items: [] },
  }
}

async function fakeAdapter() {
  const state = {
    mode: 'off' as
      | 'off'
      | 'drop'
      | 'truncate'
      | 'stall'
      | 'truncate-read'
      | 'stall-read'
      | 'reject'
      | 'accepted'
      | 'schema'
      | 'service-error',
    next: 1,
    submissions: 0,
    reads: [] as string[],
    operations: new Map<string, FakeOperation>(),
    byRequest: new Map<string, string>(),
    results: new Map<string, string>(),
  }
  const stalled = new Set<http.ServerResponse>()
  /** Send real headers and only part of the body: either cut the socket or keep it open. */
  const partial = (res: http.ServerResponse, payload: unknown, cut: boolean) => {
    const text = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'content-length': String(text.length) })
    res.write(text.subarray(0, Math.max(1, Math.floor(text.length * 0.45))))
    if (cut) setTimeout(() => { try { res.destroy() } catch { /* already closed */ } }, 10)
    else stalled.add(res)
  }
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' })
        res.end()
        return
      }
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
        res.end(JSON.stringify(body))
      }
      if (req.method === 'GET' && url.pathname === '/v1/act/health') {
        json(200, { ok: true, stage: 'executor-ready' })
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/act/journal') {
        json(200, { ok: true, entries: [] })
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/act/inputs') {
        state.submissions += 1
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { requestId: string; text: string; itemId?: string }
        if (state.mode === 'reject') {
          json(400, { ok: false, code: 'E_VALIDATION', message: 'rejected by fake' })
          return
        }
        let operationId = state.byRequest.get(body.requestId)
        if (!operationId) {
          operationId = `op-fake-${state.next++}`
          state.byRequest.set(body.requestId, operationId)
          const effect = state.mode === 'accepted' ? 'unknown' : 'settled'
          state.operations.set(operationId, {
            schemaVersion: 'pisa.operation.v2',
            operationId,
            requestId: body.requestId,
            spaceId: 'sp1',
            kind: 'router_input',
            target: { kind: 'router' },
            expected: { policyVersion: 1, scopeVersion: 1 },
            receipt: { state: 'applied', completedAt: '2026-11-03T03:30:00.000Z' },
            effect,
            effects: effectSets(effect === 'settled' ? 'settled' : 'not_started'),
          })
          if (effect === 'settled') state.results.set(operationId, `# Result ${body.requestId}\n- 原文第 1 行：「示例」\n`)
        }
        const operation = state.operations.get(operationId)!
        if (state.mode === 'drop') {
          state.mode = 'off'
          req.socket.destroy()
          return
        }
        const payload = { ok: true, requestId: body.requestId, operationId, operation, dispatch: { mode: 'inline', ran: true, timedOut: false, blocked: operation.effect !== 'settled', steps: [] } }
        if (state.mode === 'truncate') {
          partial(res, payload, true)
          return
        }
        if (state.mode === 'stall') {
          partial(res, payload, false)
          return
        }
        if (state.mode === 'schema') {
          json(200, { ...payload, operation: { ...operation, schemaVersion: 'pisa.operation.unknown' } })
          return
        }
        if (state.mode === 'service-error') {
          json(503, { ok: false, code: 'E_BACKEND', message: '回执暂不可用', retryable: true })
          return
        }
        json(operation.effect === 'settled' ? 200 : 202, payload)
        return
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/act/operations/') && url.pathname.endsWith('/result')) {
        const id = decodeURIComponent(url.pathname.slice('/v1/act/operations/'.length, -'/result'.length))
        const body = state.results.get(id)
        if (!body) {
          json(202, { ok: true, schemaVersion: 'pisa.operation-result.v1', state: 'pending', operationId: id, code: 'E_RESULT_PENDING', message: 'pending' })
          return
        }
        const payload = {
          ok: true,
          schemaVersion: 'pisa.operation-result.v1', state: 'ready', operationId: id, deliveryId: 'dlv-fake', mediaType: 'text/markdown', encoding: 'utf-8',
          body, digest: 'b'.repeat(64), bytes: Buffer.byteLength(body, 'utf8'),
          source: { kind: 'service-router', runNamespace: 'service', runId: 'svc-fake', assistantEntryId: 'entry-fake' },
        }
        if (state.mode === 'truncate-read') {
          partial(res, payload, true)
          return
        }
        if (state.mode === 'stall-read') {
          partial(res, payload, false)
          return
        }
        json(200, payload)
        return
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/act/operations/')) {
        const id = decodeURIComponent(url.pathname.slice('/v1/act/operations/'.length))
        state.reads.push(id)
        const operation = state.operations.get(id)
        if (!operation) {
          json(404, { ok: false, code: 'E_NOT_FOUND', message: 'no operation' })
          return
        }
        const payload = { ok: true, operationId: id, operation, httpStatus: 200 }
        if (state.mode === 'truncate-read') {
          partial(res, payload, true)
          return
        }
        if (state.mode === 'stall-read') {
          partial(res, payload, false)
          return
        }
        json(200, payload)
        return
      }
      json(404, { ok: false, code: 'E_NOT_FOUND', message: 'no route' })
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    state,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      for (const res of stalled) { try { res.destroy() } catch { /* already closed */ } }
      stalled.clear()
      server.closeAllConnections()
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

test('a settled Act operation stores the delivered body and its execution source', async () => {
  const adapter = await fakeAdapter()
  const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: 'act-1', actUrl: adapter.baseUrl })
  try {
    await runtime.init()
    const outcome = await runtime.submit({ text: '需求 A：整理登录慢和导出失败的反馈。' })
    assert.equal(outcome.ok, true)
    const settled = await waitFor(() => {
      const item = runtime.snapshot().items[0]
      return item?.act?.effect === 'settled' && item.act.result?.state === 'ready' ? item : null
    })
    const run = runtime.snapshot().runs[0]
    assert.match(settled.act?.requestId ?? '', /^req-/)
    assert.ok(settled.act?.operationId?.startsWith('op-fake-'))
    assert.equal(run.executor, 'act')
    assert.equal(run.status, 'delivered')
    assert.equal(settled.act?.text, '需求 A：整理登录慢和导出失败的反馈。')
    assert.match(settled.act?.result?.body ?? '', /# Result req-/)
    assert.match(settled.act?.result?.body ?? '', /原文第 1 行/)
    assert.equal(settled.act?.result?.state, 'ready')
    assert.equal(runtime.snapshot().items.length, 1)
    assert.equal(runtime.snapshot().runs.length, 1)
    const view = actView(settled, run)
    assert.equal(view?.label, 'Act 已交付')
    assert.match(view?.detail ?? '', /结果正文：59 字节/)
    assert.match(view?.detail ?? '', /执行来源：Act service-Router/)
    assert.match(view?.detail ?? '', /operationId op-fake-1/)
  } finally {
    runtime.dispose()
    await adapter.close()
  }
})

test('two distinguishable submissions keep two request/operation pairs', async () => {
  const adapter = await fakeAdapter()
  const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: 'act-2', actUrl: adapter.baseUrl })
  try {
    await runtime.init()
    await runtime.submit({ text: '需求 A：整理登录慢。' })
    await runtime.submit({ text: '需求 B：整理导出失败。' })
    const two = await waitFor(() => {
      const state = runtime.snapshot()
      return state.items.length === 2 && state.items.every((item) => item.act?.effect === 'settled') ? state : null
    })
    const a = two.items[0].act!
    const b = two.items[1].act!
    assert.notEqual(a.requestId, b.requestId)
    assert.notEqual(a.operationId, b.operationId)
    assert.equal(adapter.state.operations.get(a.operationId!)?.requestId, a.requestId)
    assert.equal(adapter.state.operations.get(b.operationId!)?.requestId, b.requestId)
    assert.equal(two.runs.filter((run) => run.executor === 'act').length, 2)
  } finally {
    runtime.dispose()
    await adapter.close()
  }
})

test('a lost receipt is retried with the same requestId and resolves to one operation', async () => {
  const adapter = await fakeAdapter()
  adapter.state.mode = 'drop'
  const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: 'act-3', actUrl: adapter.baseUrl })
  try {
    await runtime.init()
    await runtime.submit({ text: '需求 C：回执中断后重试。' })
    const lost = await waitFor(() => {
      const item = runtime.snapshot().items[0]
      return item?.act?.lastError ? item : null
    })
    assert.equal(lost.act?.lastError?.transport, true)
    assert.equal(lost.act?.operationId, undefined)
    const requestId = lost.act!.requestId
    assert.equal(runtime.snapshot().items.length, 1)
    assert.equal(runtime.snapshot().runs.length, 1)
    adapter.state.mode = 'off'
    const retry = await runtime.retryAct(lost.id)
    assert.equal(retry.ok, true)
    const settled = await waitFor(() => {
      const item = runtime.snapshot().items[0]
      return item?.act?.operationId && item.act.effect === 'settled' ? item : null
    })
    assert.equal(settled.act?.requestId, requestId)
    assert.equal(adapter.state.byRequest.get(requestId), settled.act?.operationId)
    assert.equal(runtime.snapshot().items.length, 1)
    assert.equal(runtime.snapshot().runs.length, 1)
    assert.equal(adapter.state.operations.size, 1)
  } finally {
    runtime.dispose()
    await adapter.close()
  }
})

test('reopening the same storage reads the operation back through GET', async () => {
  const adapter = await fakeAdapter()
  const storage = memoryStorage()
  const first = new Runtime(storage, { lock: mutex(), tabId: 'act-4a', actUrl: adapter.baseUrl })
  try {
    await first.init()
    await first.submit({ text: '需求 D：重开后读回。' })
    await waitFor(() => first.snapshot().items[0]?.act?.effect === 'settled')
    first.dispose()
    const before = JSON.parse(storage.getItem('superagentpi/superagent/v1') ?? 'null')
    const item = before.items[0]
    const readsBefore = adapter.state.reads.length
    const second = new Runtime(storage, { lock: mutex(), tabId: 'act-4b', actUrl: adapter.baseUrl })
    try {
      const opened = await second.init()
      assert.equal(opened.items.length, 1)
      assert.equal(opened.items[0].act?.operationId, item.act?.operationId)
      await waitFor(() => second.snapshot().items[0]?.act?.lastReadAt && adapter.state.reads.length > readsBefore)
      assert.ok(adapter.state.reads.includes(item.act?.operationId))
      assert.equal(second.snapshot().items[0]?.act?.effect, 'settled')
      assert.equal(second.snapshot().runs[0].status, 'delivered')
    } finally {
      second.dispose()
    }
  } finally {
    first.dispose()
    await adapter.close()
  }
})

test('a receipt body cut off mid-stream keeps one request identity and one operation', async () => {
  const adapter = await fakeAdapter()
  adapter.state.mode = 'truncate'
  const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: 'act-body-1', actUrl: adapter.baseUrl })
  try {
    await runtime.init()
    await runtime.submit({ text: '需求 F：正文传到一半断开后重试。' })
    const lost = await waitFor(() => {
      const item = runtime.snapshot().items[0]
      return item?.act?.lastError ? item : null
    })
    assert.equal(lost.act?.lastError?.transport, true)
    assert.equal(lost.act?.lastError?.code, 'E_ACT_TRANSPORT')
    assert.match(lost.act?.lastError?.message ?? '', /正文没有传完/)
    assert.equal(lost.act?.operationId, undefined)
    const runBefore = runtime.snapshot().runs[0]
    assert.equal(runBefore.status, 'running')
    assert.equal(actView(lost, runBefore)?.label, 'Act 回执中断')
    assert.equal(adapter.state.operations.size, 1)
    assert.equal(runtime.snapshot().items.length, 1)
    assert.equal(runtime.snapshot().runs.length, 1)
    const requestId = lost.act!.requestId
    adapter.state.mode = 'off'
    const retry = await runtime.retryAct(lost.id)
    assert.equal(retry.ok, true)
    const settled = await waitFor(() => {
      const item = runtime.snapshot().items[0]
      return item?.act?.operationId && item.act.effect === 'settled' && item.act.result?.state === 'ready' ? item : null
    })
    assert.equal(settled.act?.requestId, requestId)
    assert.equal(adapter.state.byRequest.get(requestId), settled.act?.operationId)
    assert.equal(adapter.state.operations.size, 1)
    assert.equal(adapter.state.submissions, 2)
    assert.equal(runtime.snapshot().items.length, 1)
    assert.equal(runtime.snapshot().runs.length, 1)
    assert.equal(runtime.snapshot().runs[0].id, runBefore.id)
  } finally {
    runtime.dispose()
    await adapter.close()
  }
})

test('a submit body that never arrives times out after its headers', async () => {
  const adapter = await fakeAdapter()
  adapter.state.mode = 'stall'
  const client = new ActClient(adapter.baseUrl, { submitMs: 300 })
  try {
    const started = Date.now()
    await assert.rejects(
      client.submitInput({ requestId: 'req-stall-submit', text: '需求 G：响应头到了正文一直不来。' }),
      (error: unknown) => {
        assert.ok(error instanceof ActRequestError)
        assert.equal(error.code, 'E_ACT_TIMEOUT')
        assert.equal(error.transport, true)
        assert.equal(error.retryable, true)
        assert.match(error.message, /正文超时/)
        return true
      },
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 250 && elapsed < 3000, `elapsed ${elapsed}ms`)
    assert.equal(adapter.state.operations.size, 1)
  } finally {
    await adapter.close()
  }
})

test('a read body that stalls or is cut off after its headers stays a retryable transport error', async () => {
  const adapter = await fakeAdapter()
  try {
    const writer = new ActClient(adapter.baseUrl, { submitMs: 2000 })
    const submitted = await writer.submitInput({ requestId: 'req-stall-read', text: '需求 H：查询正文中断。' })
    const operationId = submitted.operation.operationId
    adapter.state.mode = 'stall-read'
    const reader = new ActClient(adapter.baseUrl, { readMs: 300 })
    const started = Date.now()
    await assert.rejects(reader.readOperation(operationId), (error: unknown) => {
      assert.ok(error instanceof ActRequestError)
      assert.equal(error.code, 'E_ACT_TIMEOUT')
      assert.equal(error.transport, true)
      assert.match(error.message, /正文超时/)
      return true
    })
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 250 && elapsed < 3000, `elapsed ${elapsed}ms`)
    adapter.state.mode = 'truncate-read'
    await assert.rejects(reader.readOperation(operationId), (error: unknown) => {
      assert.ok(error instanceof ActRequestError)
      assert.equal(error.code, 'E_ACT_TRANSPORT')
      assert.equal(error.transport, true)
      assert.match(error.message, /正文没有传完/)
      return true
    })
  } finally {
    await adapter.close()
  }
})

test('a complete 4xx response stays a business rejection with its code and message', async () => {
  const adapter = await fakeAdapter()
  adapter.state.mode = 'reject'
  const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: 'act-4xx-1', actUrl: adapter.baseUrl })
  try {
    await runtime.init()
    await runtime.submit({ text: '需求 I：完整 4xx 业务拒绝。' })
    const failed = await waitFor(() => {
      const item = runtime.snapshot().items[0]
      return item?.act?.lastError ? item : null
    })
    assert.equal(failed.act?.lastError?.transport, false)
    assert.equal(failed.act?.lastError?.code, 'E_VALIDATION')
    assert.match(failed.act?.lastError?.message ?? '', /rejected by fake/)
    assert.equal(failed.act?.operationId, undefined)
    assert.equal(adapter.state.operations.size, 0)
    const run = runtime.snapshot().runs[0]
    assert.equal(run.status, 'failed')
    assert.equal(run.failure?.code, 'E_VALIDATION')
    const view = actView(failed, run)
    assert.equal(view?.label, 'Act 拒绝受理')
    assert.match(view?.headline ?? '', /拒绝了这次请求/)
    assert.match(view?.detail ?? '', /E_VALIDATION/)
    assert.match(view?.detail ?? '', /rejected by fake/)
    assert.equal(view?.scope, `request ${failed.act?.requestId}`)
    assert.equal(view?.canRetry, true)
  } finally {
    runtime.dispose()
    await adapter.close()
  }
})

test('a rejected operation receipt is shown as a business rejection', () => {
  const act = {
    requestId: 'req-rejected',
    text: '这条需求不符合受理范围。',
    submittedAt: '2026-11-03T03:30:00.000Z',
    operationId: 'op-rejected',
    receipt: { state: 'rejected' as const, code: 'E_POLICY_REJECTED' },
    effect: 'not_started',
    effects: {},
    attempts: 1,
  }
  const item = { id: 'item-rejected', act } as unknown as WorkItem
  const run = { id: 'run-rejected', executor: 'act', status: 'failed', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 拒绝受理')
  assert.match(view?.detail ?? '', /Act 回执：rejected（E_POLICY_REJECTED）/)
})

test('a complete HTTP rejection without an operation keeps the server code and message', () => {
  const act = {
    requestId: 'req-http-400',
    text: '这条需求会被本机 Act 以完整 400 拒绝。',
    submittedAt: '2026-11-26T03:35:55.000Z',
    lastError: {
      code: 'E_VALIDATION',
      message: 'requestId/text are outside their bounds',
      at: '2026-11-26T03:35:55.500Z',
      transport: false,
      status: 400,
      retryable: false,
    },
    attempts: 1,
  }
  const item = { id: 'item-http-400', act } as unknown as WorkItem
  const run = { id: 'run-http-400', executor: 'act', status: 'failed', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 拒绝受理')
  assert.equal(view?.scope, 'request req-http-400')
  assert.match(view?.headline ?? '', /拒绝了这次请求/)
  assert.match(view?.detail ?? '', /E_VALIDATION/)
  assert.match(view?.detail ?? '', /requestId\/text are outside their bounds/)
  assert.equal(view?.canRetry, true)
})

test('a submission that is still waiting for its receipt is not shown as rejected', () => {
  const act = {
    requestId: 'req-waiting',
    text: '这条需求还在等待回执。',
    submittedAt: '2026-11-26T03:35:55.000Z',
    attempts: 1,
  }
  const item = { id: 'item-waiting', act } as unknown as WorkItem
  const run = { id: 'run-waiting', executor: 'act', status: 'queued', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 受理中')
  assert.equal(view?.scope, 'request req-waiting')
  assert.match(view?.headline ?? '', /还没有拿到 operationId/)
  assert.equal(view?.canRetry, false)
})

test('a 200 response whose operation schema is unreadable stays unconfirmed', () => {
  const act = {
    requestId: 'req-schema',
    text: '上游已经受理，但回执 schema 客户端不认识。',
    submittedAt: '2026-11-26T03:35:55.000Z',
    lastError: {
      code: 'E_ACT_PROTOCOL',
      message: 'Act operation schema is unknown',
      at: '2026-11-26T03:35:56.000Z',
      transport: false,
      status: 200,
      retryable: true,
    },
    attempts: 1,
  }
  const item = { id: 'item-schema', act } as unknown as WorkItem
  const run = { id: 'run-schema', executor: 'act', status: 'running', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 受理状态待确认')
  assert.equal(view?.scope, 'request req-schema')
  assert.doesNotMatch(view?.label ?? '', /拒绝受理/)
  assert.doesNotMatch(view?.headline ?? '', /没有生成 operationId|拒绝了这次请求/)
  assert.match(view?.detail ?? '', /E_ACT_PROTOCOL/)
  assert.match(view?.detail ?? '', /schema is unknown/)
  assert.equal(view?.canRetry, true)
})

test('a retryable 503 after the upstream accepted stays unconfirmed', () => {
  const act = {
    requestId: 'req-503',
    text: '上游已受理，代理返回可重试 503。',
    submittedAt: '2026-11-26T03:35:55.000Z',
    lastError: {
      code: 'E_BACKEND',
      message: '回执暂不可用',
      at: '2026-11-26T03:35:56.000Z',
      transport: false,
      status: 503,
      retryable: true,
    },
    attempts: 1,
  }
  const item = { id: 'item-503', act } as unknown as WorkItem
  const run = { id: 'run-503', executor: 'act', status: 'running', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 受理状态待确认')
  assert.doesNotMatch(view?.label ?? '', /拒绝受理/)
  assert.doesNotMatch(view?.headline ?? '', /没有生成 operationId|拒绝了这次请求/)
  assert.match(view?.detail ?? '', /E_BACKEND/)
  assert.match(view?.detail ?? '', /回执暂不可用/)
  assert.equal(view?.canRetry, true)
})

test('an old persisted error without the new status fields stays unconfirmed', () => {
  const act = {
    requestId: 'req-legacy-error',
    text: '旧事项的 lastError 没有 status 和 retryable。',
    submittedAt: '2026-11-20T03:35:55.000Z',
    lastError: {
      code: 'E_ACT_PROTOCOL',
      message: 'Act operation schema is unknown',
      at: '2026-11-20T03:35:56.000Z',
      transport: false,
    },
    attempts: 1,
  }
  const item = { id: 'item-legacy-error', act } as unknown as WorkItem
  const run = { id: 'run-legacy-error', executor: 'act', status: 'failed', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 受理状态待确认')
  assert.doesNotMatch(view?.headline ?? '', /没有生成 operationId|拒绝了这次请求/)
  assert.match(view?.detail ?? '', /E_ACT_PROTOCOL/)
  assert.equal(view?.canRetry, true)
})

test('a non-transport error while reading an existing operation is not a rejection of the input', () => {
  const act = {
    requestId: 'req-read-error',
    text: '这条需求已经受理，读回时出错。',
    submittedAt: '2026-11-26T03:35:55.000Z',
    operationId: 'op-read-error',
    receipt: { state: 'applied' as const },
    effect: 'running',
    effects: {},
    lastError: {
      code: 'E_ACT_PROTOCOL',
      message: 'Act response has an invalid receipt state',
      at: '2026-11-26T03:35:56.000Z',
      transport: false,
    },
    attempts: 1,
  }
  const item = { id: 'item-read-error', act } as unknown as WorkItem
  const run = { id: 'run-read-error', executor: 'act', status: 'running', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 执行中')
  assert.doesNotMatch(view?.label ?? '', /拒绝受理/)
  assert.equal(view?.scope, 'operation op-read-error')
})

test('a settled operation whose result is still pending keeps the existing unconfirmed wording', () => {
  const act = {
    requestId: 'req-result-pending',
    text: '这条需求已交付，正文还在写。',
    submittedAt: '2026-11-26T03:35:55.000Z',
    operationId: 'op-result-pending',
    receipt: { state: 'applied' as const },
    effect: 'settled',
    effects: {},
    result: {
      state: 'pending' as const,
      operationId: 'op-result-pending',
      fetchedAt: '2026-11-26T03:35:56.000Z',
    },
    attempts: 1,
  }
  const item = { id: 'item-result-pending', act } as unknown as WorkItem
  const run = { id: 'run-result-pending', executor: 'act', status: 'delivered', act } as unknown as RunRecord
  const view = actView(item, run)
  assert.equal(view?.label, 'Act 已交付')
  assert.match(view?.headline ?? '', /正在读取结果正文/)
  assert.match(view?.detail ?? '', /结果正文：Act 已交付，正在读取正文；还没拿到可下载的文件。/)
  assert.doesNotMatch(view?.label ?? '', /拒绝受理|回执中断/)
})

for (const scenario of [
  { mode: 'schema' as const, code: 'E_ACT_PROTOCOL', status: 200, message: 'Act operation schema is unknown' },
  { mode: 'service-error' as const, code: 'E_BACKEND', status: 503, message: '回执暂不可用' },
]) {
  test(`an accepted ${scenario.mode} receipt is confirmed by retrying the same request`, async () => {
    const adapter = await fakeAdapter()
    adapter.state.mode = scenario.mode
    const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: `act-${scenario.mode}`, actUrl: adapter.baseUrl })
    try {
      await runtime.init()
      await runtime.submit({ text: `需求：${scenario.mode} 回执无法确认。` })
      const lost = await waitFor(() => {
        const item = runtime.snapshot().items[0]
        return item?.act?.lastError ? item : null
      })
      const lostRun = runtime.snapshot().runs[0]
      assert.equal(lost.act?.lastError?.code, scenario.code)
      assert.equal(lost.act?.lastError?.status, scenario.status)
      assert.equal(lost.act?.lastError?.retryable, true)
      assert.equal(lost.act?.operationId, undefined)
      assert.equal(lostRun.status, 'running')
      const beforeView = actView(lost, lostRun)
      assert.equal(beforeView?.label, 'Act 受理状态待确认')
      assert.match(beforeView?.detail ?? '', new RegExp(scenario.code))
      assert.match(beforeView?.detail ?? '', new RegExp(scenario.message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      assert.equal(beforeView?.canRetry, true)
      const operationId = [...adapter.state.operations.keys()][0]
      const requestId = lost.act!.requestId
      const itemId = lost.id
      assert.equal(adapter.state.operations.size, 1)
      assert.equal(adapter.state.submissions, 1)

      adapter.state.mode = 'off'
      const retry = await runtime.retryAct(itemId)
      assert.equal(retry.ok, true)
      const done = await waitFor(() => {
        const item = runtime.snapshot().items[0]
        return item?.act?.operationId && item.act.result?.state === 'ready' ? item : null
      })
      assert.equal(done.act?.operationId, operationId)
      assert.equal(done.act?.requestId, requestId)
      assert.equal(runtime.snapshot().items.length, 1)
      assert.equal(runtime.snapshot().runs.length, 1)
      assert.equal(runtime.snapshot().runs[0].id, lostRun.id)
      assert.equal(adapter.state.operations.size, 1)
      assert.equal(adapter.state.submissions, 2)
      const doneRun = runtime.snapshot().runs[0]
      const doneView = actView(done, doneRun)
      assert.equal(doneView?.label, 'Act 已交付')
      assert.doesNotMatch(doneView?.label ?? '', /待确认|拒绝受理/)
    } finally {
      runtime.dispose()
      await adapter.close()
    }
  })
}

test('accepted-only is shown as unconfirmed, not delivered', async () => {
  const adapter = await fakeAdapter()
  adapter.state.mode = 'accepted'
  const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: 'act-5', actUrl: adapter.baseUrl })
  try {
    await runtime.init()
    await runtime.submit({ text: '需求 E：只受理时显示受理状态。' })
    const accepted = await waitFor(() => {
      const item = runtime.snapshot().items[0]
      return item?.act?.operationId ? item : null
    })
    assert.equal(accepted.act?.effect, 'unknown')
    const run = runtime.snapshot().runs[0]
    assert.equal(run.status, 'running')
    const view = actView(accepted, run)
    assert.equal(view?.label, 'Act 结果未确认')
    assert.doesNotMatch(view?.label ?? '', /已交付/)
  } finally {
    runtime.dispose()
    await adapter.close()
  }
})
