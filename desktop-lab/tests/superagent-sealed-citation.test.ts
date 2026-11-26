import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { parseAgentOutput, renderDeliveryBody, verifyAgentOutput, normalizeMaterial } from '../src/demo/superagent/agent-bridge'
import { scanCitations } from '../src/demo/superagent/citation-locate'
import { scanSealedCitations } from '../src/demo/superagent/sealed-citation-locate'
import type { ActDelivery, ActResultState } from '../src/demo/superagent/types'

function feedback(material: string, quote: string, occurrence?: number) {
  const endLine = normalizeMaterial(material).split('\n').length
  const input = { findings: [{summary:'复核原文', citations:[{ startLine: 1, endLine, quote, occurrence }]}], ignored:[] }
  const verification = verifyAgentOutput(material,parseAgentOutput(JSON.stringify(input),endLine))
  const hash = (s: string) => createHash('sha256').update(s).digest('hex')
  const normalized = normalizeMaterial(material)
  const agentLabel = 'test/fixture'
  const bytes = Buffer.byteLength(normalized)
  const body = renderDeliveryBody(material,verification,{agentLabel,bytes,textSha256:hash(normalized)})
  const digest = hash(body)
  const submission = {text:material,operationId:'op-test',requestId:'req-test'}
  const delivery: ActDelivery = {
    schemaVersion:'workbench.act.delivery.v1', deliveryId:'seal-test', operationId:'op-test', requestId:'req-test', itemId:'item-test',
    material:{submitted:material,normalized,textHash:hash(normalized),bytes,lineCount:endLine,lines:normalized.split('\n').map((text,i)=>({number:i+1,text}))},
    agent:{provider:'test',model:'fixture',label:agentLabel,promptVersion:'test',baseUrl:'http://localhost/',external:false},
    findings:JSON.parse(JSON.stringify(verification.findings)), ignored:[],
    verification:{...JSON.parse(JSON.stringify(verification)),bodyMatchesDraft:true,bodyDigestMatches:true},
    body:{markdown:body,bytes:Buffer.byteLength(body),sha256:digest},sealedAt:'2026-01-01T00:00:00Z',
  }
  const result: ActResultState = {state:'ready',operationId:'op-test',body,bytes:delivery.body.bytes,digest,deliveryId:delivery.deliveryId,delivery,fetchedAt:delivery.sealedAt}
  return {submission, delivery, result, body, verification, scan:()=>scanSealedCitations(result,submission,'item-test')}
}

test('agent occurrence is located at the sealed offset, including overlapping positions', () => {
  const r = feedback('打开：导出失败；复核：导出失败。','导出失败',2)
  assert.deepEqual(r.scan()?.citations.map(c=>[c.status,c.start,c.end]),[['located',11,15]])
  assert.deepEqual(feedback('111','11',2).scan()?.citations.map(c=>[c.start,c.end]),[[1,3]])
  assert.equal(feedback('111','11').scan()?.citations[0].reason,'unverified')
})

test('a failed host citation is always unlocated, including in an old Markdown-only result', () => {
  const r = feedback('打开：导出失败；复核：导出失败。','导出失败')
  assert.equal(r.verification.failures[0].code,'ambiguous')
  assert.equal(r.scan()?.citations[0].reason,'unverified')
  assert.equal(scanCitations(r.body,r.submission.text).citations[0].reason,'unverified')
  assert.match(r.body,/0\/1 未全部通过/)
})

test('sealed fragments retain full-width spaces, blank lines, and UTF-16 offsets', () => {
  const r = feedback('段落　😀同步　失败。\r\n\r\n又一次失败。','😀同步　失败。\n\n又一次失败。')
  assert.deepEqual(r.scan()?.citations.map(c=>[c.line,c.status,c.start,c.end,c.quote]),[
    [1,'located',3,11,'😀同步　失败。'],[3,'located',0,6,'又一次失败。'],
  ])
})

test('the public result identifies its workbench seal independently of the underlying Act delivery', () => {
  const r = feedback('按钮失效。', '按钮失效。')
  r.delivery.act = { deliveryId: 'underlying-act-delivery' }
  assert.ok(r.scan())
  assert.equal(scanSealedCitations({ ...r.result, deliveryId: r.delivery.act.deliveryId! }, r.submission, 'item-test'), null)
  assert.equal(scanSealedCitations({ ...r.result, deliveryId: undefined }, r.submission, 'item-test'), null)
})

test('a mismatched operation, submitted material, result or damaged span disables the semantic mapping', () => {
  const r = feedback('按钮失效。','按钮失效。')
  assert.ok(r.scan())
  assert.equal(scanSealedCitations(r.result,{...r.submission,operationId:'op-other'},'item-test'),null)
  assert.equal(scanSealedCitations(r.result,{...r.submission,requestId:'req-other'},'item-test'),null)
  assert.equal(scanSealedCitations(r.result,{...r.submission,text:'另一份材料。'},'item-test'),null)
  assert.equal(scanSealedCitations(r.result,r.submission,'item-other'),null)
  assert.equal(scanSealedCitations({...r.result,body:r.body+'x'},r.submission,'item-test'),null)
  r.delivery.verification.bodyMatchesDraft = false
  assert.equal(r.scan(),null)
  r.delivery.verification.bodyMatchesDraft = true
  r.delivery.findings[0].citations[0].fragments[0].start=1
  assert.equal(r.scan(),null)
})
