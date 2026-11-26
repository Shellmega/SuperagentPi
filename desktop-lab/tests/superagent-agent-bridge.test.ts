import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readAgentConfig, segmentMaterial } from '../src/demo/superagent/agent-bridge'

const env = {
  SAP_AGENT_ENABLED: '1',
  SAP_AGENT_BASE_URL: 'http://127.0.0.1:9/v1',
  SAP_AGENT_MODEL: 'test-agent',
  SAP_AGENT_API_KEY: 'test-key',
  SAP_AGENT_REPAIR_ATTEMPTS: '1',
}

function response(content: string, usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage }),
  } as unknown as Response
}

test('agent config is explicit opt-in and reports the provider label', () => {
  const enabled = readAgentConfig(env)
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.model, 'test-agent')
  assert.equal(readAgentConfig({ ...env, SAP_AGENT_API_KEY: '' }).enabled, false)
  for (const flag of [undefined, '', '0', 'false']) {
    assert.equal(readAgentConfig({ ...env, SAP_AGENT_ENABLED: flag }).enabled, false)
  }
  for (const flag of ['1', 'true', 'YES']) {
    assert.equal(readAgentConfig({ ...env, SAP_AGENT_ENABLED: flag }).enabled, true)
  }
})

test('a bad citation is sent back to the same agent and the repaired result is sealed', async () => {
  const material = '保存草稿后页面会白屏，\n刷新一次也不恢复。'
  const bad = JSON.stringify({
    findings: [{ summary: '保存草稿白屏', citations: [{ startLine: 1, endLine: 1, quote: '保存草稿后页面完全坏了' }] }],
    ignored: [],
  })
  const good = JSON.stringify({
    findings: [
      {
        summary: '保存草稿白屏且刷新无效',
        citations: [{ startLine: 1, endLine: 2, quote: '保存草稿后页面会白屏，\n刷新一次也不恢复。' }],
      },
    ],
    ignored: [],
  })
  const prompts: string[] = []
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> }
    prompts.push(body.messages.map((message) => message.content).join('\n---\n'))
    return response(prompts.length === 1 ? bad : good)
  }) as unknown as typeof fetch
  const result = await segmentMaterial(material, readAgentConfig(env), { fetchImpl })
  assert.equal(result.modelCalls, 2)
  assert.equal(result.attempts.length, 2)
  assert.equal(result.attempts[0].kind, 'initial')
  assert.equal(result.attempts[1].kind, 'repair')
  assert.match(prompts[1], /没有通过原文逐字定位/)
  assert.equal(result.verification.ok, true)
  assert.equal(result.verification.findings.length, 1)
  assert.equal(result.verification.fragmentsVerified, 2)
  assert.match(result.body, /保存草稿白屏且刷新无效/)
  assert.match(result.body, /引用回查 2\/2 通过/)
  assert.equal(result.usage.promptTokens, 20)
  assert.equal(result.usage.completionTokens, 10)
})

test('malformed JSON is repaired once and then surfacing the unparsed state', async () => {
  const material = '甲。'
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    return response('这不是 JSON')
  }) as unknown as typeof fetch
  const result = await segmentMaterial(material, readAgentConfig({ ...env, SAP_AGENT_REPAIR_ATTEMPTS: '1' }), { fetchImpl })
  assert.equal(calls, 2)
  assert.equal(result.output, null)
  assert.equal(result.verification.ok, false)
  assert.match(result.body, /未取得可校验的结构化结果/)
  assert.match(result.body, /未验证/)
})
