import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  materialLines,
  normalizeMaterial,
  parseAgentOutput,
  renderDeliveryBody,
  renderUnparsedBody,
  verifyAgentOutput,
} from '../src/demo/superagent/agent-bridge'
import { scanCitations } from '../src/demo/superagent/citation-locate'

const AT = { agentLabel: 'opencode-go/deepseek-v4.1-flash', textSha256: 'a'.repeat(64), bytes: 0 }

test('physical lines keep CRLF, interior blank lines and leading spaces', () => {
  const raw = '\uFEFF甲。\r\n\r\n  乙。丙。\r\n'
  assert.equal(normalizeMaterial(raw), '甲。\n\n  乙。丙。')
  assert.deepEqual(materialLines(raw), ['甲。', '', '  乙。丙。'])
})

test('one line with two requests splits into two findings with distinct fragments', () => {
  const material = '补充一条试用反馈：\n导出按钮点两次都没反应，另外月报里的金额列少了两位小数。'
  const output = parseAgentOutput(
    JSON.stringify({
      findings: [
        { summary: '导出按钮点击无反应', citations: [{ startLine: 2, endLine: 2, quote: '导出按钮点两次都没反应' }] },
        { summary: '月报金额列少两位小数', citations: [{ startLine: 2, endLine: 2, quote: '月报里的金额列少了两位小数' }] },
      ],
      ignored: [{ startLine: 1, endLine: 1, reason: '说明/标题' }],
    }),
    materialLines(material).length,
  )
  const verification = verifyAgentOutput(material, output)
  assert.equal(verification.ok, true)
  assert.equal(verification.citationsTotal, 2)
  assert.equal(verification.fragmentsTotal, 2)
  assert.equal(verification.fragmentsVerified, 2)
  assert.deepEqual(verification.findings.map((finding) => finding.citations[0].fragments[0].quote), [
    '导出按钮点两次都没反应',
    '月报里的金额列少了两位小数',
  ])
  assert.deepEqual(verification.uncoveredLines, [])
  const body = renderDeliveryBody(material, verification, AT)
  assert.match(body, /引用回查 2\/2 通过/)
  assert.match(body, /原文第 2 行：「导出按钮点两次都没反应」/)
  assert.match(body, /原文第 2 行：「月报里的金额列少了两位小数」/)
  const scan = scanCitations(body, material)
  assert.equal(scan.citations.length, 2)
  assert.ok(scan.citations.every((citation) => citation.status === 'located'))
})

test('one issue continued across two lines merges into one finding and one citation range', () => {
  const material = '保存草稿后页面会白屏，\n刷新一次也不恢复，只能重新登录才能继续编辑。'
  const output = parseAgentOutput(
    JSON.stringify({
      findings: [
        {
          summary: '保存草稿后白屏且刷新无效',
          citations: [{ startLine: 1, endLine: 2, quote: '保存草稿后页面会白屏，\n刷新一次也不恢复，只能重新登录才能继续编辑。' }],
        },
      ],
      ignored: [],
    }),
    materialLines(material).length,
  )
  const verification = verifyAgentOutput(material, output)
  assert.equal(verification.ok, true)
  assert.equal(verification.findings.length, 1)
  assert.equal(verification.findings[0].citations[0].fragments.length, 2)
  assert.deepEqual(verification.findings[0].citations[0].fragments.map((fragment) => fragment.line), [1, 2])
  assert.equal(verification.fragmentsTotal, 2)
  const body = renderDeliveryBody(material, verification, AT)
  assert.match(body, /原文第 1 行：「保存草稿后页面会白屏，」/)
  assert.match(body, /原文第 2 行：「刷新一次也不恢复，只能重新登录才能继续编辑。」/)
  const scan = scanCitations(body, material)
  assert.equal(scan.citations.length, 2)
  assert.ok(scan.citations.every((citation) => citation.status === 'located'))
})

test('three lines describing one issue merge into one finding covering all three lines', () => {
  const material = '移动端审批列表一直加载不出来。\n同一个账号在电脑上能打开。\n换到手机浏览器还是停在加载中。'
  const output = parseAgentOutput(
    JSON.stringify({
      findings: [
        {
          summary: '移动端审批列表持续加载失败',
          citations: [{ startLine: 1, endLine: 3, quote: '移动端审批列表一直加载不出来。\n同一个账号在电脑上能打开。\n换到手机浏览器还是停在加载中。' }],
        },
      ],
      ignored: [],
    }),
    materialLines(material).length,
  )
  const verification = verifyAgentOutput(material, output)
  assert.equal(verification.ok, true)
  assert.equal(verification.findings.length, 1)
  assert.deepEqual(verification.findings[0].citations[0].fragments.map((fragment) => fragment.line), [1, 2, 3])
  assert.deepEqual(verification.uncoveredLines, [])
})

test('a repeated fragment needs occurrence and the second occurrence is selected', () => {
  const material = '重复的句子。后面还有字。重复的句子。'
  const output = parseAgentOutput(
    JSON.stringify({
      findings: [{ summary: '重复句', citations: [{ startLine: 1, endLine: 1, quote: '重复的句子。' }] }],
      ignored: [],
    }),
    1,
  )
  const ambiguous = verifyAgentOutput(material, output)
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.failures[0].code, 'ambiguous')

  const disambiguated = parseAgentOutput(
    JSON.stringify({
      findings: [{ summary: '重复句', citations: [{ startLine: 1, endLine: 1, quote: '重复的句子。', occurrence: 2 }] }],
      ignored: [],
    }),
    1,
  )
  const verification = verifyAgentOutput(material, disambiguated)
  assert.equal(verification.ok, true)
  assert.equal(verification.findings[0].citations[0].fragments[0].start, 12)
  assert.equal(verification.findings[0].citations[0].fragments[0].quote, '重复的句子。')
})

test('an unlocatable quote is kept as unverified instead of being hidden', () => {
  const material = '导出按钮点两次都没反应。'
  const output = parseAgentOutput(
    JSON.stringify({
      findings: [{ summary: '导出失败', citations: [{ startLine: 1, endLine: 1, quote: '导出按钮完全坏了' }] }],
      ignored: [],
    }),
    1,
  )
  const verification = verifyAgentOutput(material, output)
  assert.equal(verification.ok, false)
  assert.equal(verification.failures[0].code, 'not-found')
  assert.equal(verification.fragmentsTotal, 1)
  assert.equal(verification.fragmentsVerified, 0)
  const body = renderDeliveryBody(material, verification, AT)
  assert.match(body, /引用回查 0\/1 未全部通过/)
  assert.match(body, /未验证引用/)
  const scan = scanCitations(body, material)
  assert.equal(scan.citations.length, 1)
  assert.equal(scan.citations[0].status, 'unlocated')
})

test('duplicates, uncovered lines and ignored/cited conflicts are reported', () => {
  const material = '第一行反馈。\n第二行说明。\n第三行没人引用。'
  const output = parseAgentOutput(
    JSON.stringify({
      findings: [
        { summary: '同一问题', citations: [{ startLine: 1, endLine: 1, quote: '第一行反馈。' }] },
        { summary: '同一问题', citations: [{ startLine: 1, endLine: 1, quote: '第一行反馈。' }] },
      ],
      ignored: [{ startLine: 1, endLine: 2, reason: '说明' }],
    }),
    3,
  )
  const verification = verifyAgentOutput(material, output)
  assert.deepEqual(verification.duplicateFindings, [1])
  assert.deepEqual(verification.uncoveredLines, [3])
  assert.deepEqual(verification.conflictingLines, [1])
})

test('parseAgentOutput accepts a fenced JSON body and rejects structural errors', () => {
  const fenced = '```json\n{"findings":[{"summary":"甲","citations":[{"startLine":1,"endLine":1,"quote":"甲。"}]}],"ignored":[]}\n```'
  assert.equal(parseAgentOutput(fenced, 1).findings.length, 1)
  assert.throws(() => parseAgentOutput('not json', 1), /合法 JSON/)
  assert.throws(() => parseAgentOutput('{"findings":[{"summary":"","citations":[]}]}', 1), /summary/)
  assert.throws(
    () => parseAgentOutput('{"findings":[{"summary":"甲","citations":[{"startLine":1,"endLine":2,"quote":"甲。"}]}]}', 1),
    /超出材料行数/,
  )
})

test('unparsed output still produces a sealed, clearly unverified body', () => {
  const body = renderUnparsedBody('甲。', '输出不是合法 JSON', { ...AT, bytes: 5 })
  assert.match(body, /未取得可校验的结构化结果/)
  assert.match(body, /未验证：agent 的输出无法解析/)
})
