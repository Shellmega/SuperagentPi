import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Runtime, memoryStorage } from '../src/demo/superagent/store'

test('independent Act submissions may carry identical text and retry by request ID', async (t) => {
  const submits: string[] = []
  t.mock.method(globalThis,'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/health')) return Response.json({ ok:true,stage:'executor-ready' })
    if (url.endsWith('/inputs')) {
      submits.push(JSON.parse(String(init?.body)).requestId)
      return Response.json({ ok:false,code:'E_VALIDATION',message:'fixture terminal response' },{status:400})
    }
    throw new Error('unexpected fixture path '+url)
  })
  const runtime = new Runtime(memoryStorage(),{tabId:'identical',actUrl:'http://127.0.0.1:8811',lock:fn=>fn()})
  try {
    await runtime.init()
    const text = '核对凭证后，季度合计仍多一分钱。'
    const a=await runtime.submit({requestId:'req-identical-A',text})
    const b=await runtime.submit({requestId:'req-identical-B',text})
    const again=await runtime.submit({requestId:'req-identical-A',text})
    assert.ok(a.ok && b.ok && again.ok)
    assert.notEqual(a.itemId,b.itemId)
    assert.notEqual(a.runId,b.runId)
    assert.equal(again.itemId,a.itemId)
    assert.equal(again.runId,a.runId)
    assert.ok(again.duplicate)
    for(let i=0;i<100 && submits.length<2;i++) await new Promise(r=>setTimeout(r,10))
    assert.deepEqual(submits,['req-identical-A','req-identical-B'])
    assert.equal(runtime.snapshot().items.length,2)
    assert.equal(runtime.snapshot().runs.length,2)
  } finally {
    runtime.dispose()
  }
})
