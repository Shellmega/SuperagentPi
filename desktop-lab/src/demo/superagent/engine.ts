import type {
  Analysis,
  AppliedConstraint,
  CategoryId,
  ConstraintKind,
  ConstraintSource,
  Deliverable,
  Evidence,
  FeedbackEntry,
  Finding,
  IgnoredEntry,
  InputReceipt,
  PipelineStep,
  SelectionRules,
  SelfCheck,
  VersionChange,
  WorkerResult,
} from './types'

/** 本地内容摘要：cyrb53 变体，用于把成果和本次输入对上，不是密码学哈希。 */
export function digest(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36).padStart(10, '0').slice(-10)
}

export function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\u3000/g, ' ')
}

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`

interface CategorySpec {
  base: number
  core: boolean
  keywords: string[]
  action: string
}

const CATEGORIES: Array<[CategoryId, CategorySpec]> = [
  [
    '稳定性',
    {
      base: 4.2,
      core: true,
      keywords: ['崩溃', '闪退', '白屏', '卡死', '打不开', '无法打开', '报错', '失败', '中断', '黑屏'],
      action: '复现对应崩溃路径，修复后补一条回归用例；修复前在试用群说明影响范围。',
    },
  ],
  [
    '数据',
    {
      base: 4.2,
      core: true,
      keywords: ['数据', '丢失', '丢数据', '不同步', '没同步', '覆盖', '错乱', '重复', '导入', '导出', '备份', '恢复'],
      action: '核对写入与同步链路，补一致性校验和失败提示；确认已丢失数据的可恢复范围。',
    },
  ],
  [
    '部署',
    {
      base: 3.8,
      core: true,
      keywords: ['部署', '安装', '升级', '环境', '配置', '启动', '服务器', '依赖', '回滚'],
      action: '在安装与升级流程前置环境检查，失败时给出明确原因和回滚路径。',
    },
  ],
  [
    '性能',
    {
      base: 3.4,
      core: true,
      keywords: ['慢', '卡顿', '加载', '延迟', '等待', '耗时', '响应', '很卡', '转圈', '超时'],
      action: '定位该路径的耗时点，给出可感知的响应上限并复测；必要时先加加载态。',
    },
  ],
  [
    '移动端',
    {
      base: 3.0,
      core: false,
      keywords: ['手机', '移动端', '小程序', '平板', '小屏', '触屏', '安卓', 'iOS', '横屏'],
      action: '在小屏上补一次完整走查，修正布局与手势，并记录机型覆盖。',
    },
  ],
  [
    '计费',
    {
      base: 3.2,
      core: false,
      keywords: ['价格', '收费', '付费', '额度', '账单', '贵', '计费', '试用期', '扣费'],
      action: '核对计费口径与账单展示，在界面上写清计费规则和试用到期后的行为。',
    },
  ],
  [
    '易用性',
    {
      base: 3.0,
      core: false,
      keywords: ['找不到', '不会用', '复杂', '难用', '入口', '步骤多', '文案', '不清晰', '藏得深', '引导', '看不懂'],
      action: '调整入口与文案，让该操作不需要额外说明就能找到；必要时补一条首次使用引导。',
    },
  ],
  [
    '协作',
    {
      base: 2.6,
      core: false,
      keywords: ['分享', '权限', '成员', '评论', '协作', '邀请', '角色', '交接'],
      action: '补充权限与协作说明，确认共享范围，并在越权时给出明确提示。',
    },
  ],
  [
    '搜索',
    {
      base: 2.4,
      core: false,
      keywords: ['搜索', '筛选', '查找', '检索', '过滤', '排序功能'],
      action: '补索引与筛选条件，无结果时给出替代入口或清空条件提示。',
    },
  ],
  [
    '通知',
    {
      base: 2.2,
      core: false,
      keywords: ['通知', '提醒', '消息', '邮件', '推送', '打扰'],
      action: '提供通知开关与聚合，避免同一事件重复提醒。',
    },
  ],
  [
    '文档',
    {
      base: 1.8,
      core: false,
      keywords: ['文档', '说明', '教程', '帮助', '示例', '手册', 'FAQ'],
      action: '补一条对应场景的帮助说明或示例，并放到相关入口旁边。',
    },
  ],
]

const BLOCKING = ['无法', '不能', '根本', '全都', '全部', '完全', '打不开', '白屏', '崩溃', '闪退', '卡死', '丢失', '丢数据', '失败', '报错', '放弃', '投诉', '退款', '影响使用']
const FREQUENT = ['每次', '经常', '总是', '一直', '反复', '每天', '频繁']
const SCOPE = ['所有人', '团队', '客户', '同事', '全组', '多个', '其他人都']
const MILD = ['有点', '稍微', '希望', '建议', '可以的话', '偶尔', '小问题', '不影响']
const RESOLVED = ['已修复', '已解决', '已经好了', '现在好了']

/** 缺陷类关键词描述“坏在哪”，比平台/场景类更应决定归类。 */
const PROBLEM_CATEGORIES: CategoryId[] = ['稳定性', '数据', '部署', '性能']
const SYMPTOM_PHRASES: Array<[CategoryId, string[]]> = [
  ['稳定性', ['崩溃', '闪退', '白屏', '卡死', '打不开', '无法打开', '报错', '失败', '中断', '黑屏']],
  ['数据', ['丢失', '丢数据', '不同步', '没同步', '错乱', '重复', '覆盖', '串了']],
  ['性能', ['卡顿', '很慢', '太慢', '超时', '转圈']],
  ['部署', ['部署失败', '安装失败', '升级失败', '启动报错', '回滚']],
]

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const round1 = (value: number) => Math.round(value * 10) / 10

function categoryOf(text: string): { category: CategoryId; keywords: string[] } {
  let best: { category: CategoryId; keywords: string[]; score: number } = {
    category: '其他',
    keywords: [],
    score: 0,
  }
  for (const [id, spec] of CATEGORIES) {
    const hit = spec.keywords.filter((keyword) => text.includes(keyword))
    if (!hit.length) continue
    const score = hit.length + spec.base / 10
    if (score > best.score) best = { category: id, keywords: hit, score }
  }
  if (!PROBLEM_CATEGORIES.includes(best.category)) {
    const symptom = SYMPTOM_PHRASES.map(([id, phrases]) => ({
      category: id,
      phrases: phrases.filter((phrase) => text.includes(phrase)),
    }))
      .filter((entry) => entry.phrases.length)
      .sort((a, b) => b.phrases.length - a.phrases.length)[0]
    if (symptom) return { category: symptom.category, keywords: symptom.phrases }
  }
  return { category: best.category, keywords: best.keywords }
}

function specOf(category: CategoryId): CategorySpec {
  const found = CATEGORIES.find(([id]) => id === category)
  return found ? found[1] : { base: 2, core: false, keywords: [], action: '补充复现步骤，确认后进入排期。' }
}

function impactOf(entry: FeedbackEntry, category: CategoryId, keywords: string[]) {
  const spec = specOf(category)
  let score = spec.base
  const signals: string[] = [`${category}基线 ${spec.base.toFixed(1)}`]
  const blocking = BLOCKING.filter((word) => entry.text.includes(word))
  if (blocking.length) {
    score += 1.5
    signals.push(`阻断信号「${blocking[0]}」`)
  }
  const frequent = FREQUENT.filter((word) => entry.text.includes(word))
  if (frequent.length) {
    score += 0.8
    signals.push(`高频「${frequent[0]}」`)
  }
  const scope = SCOPE.filter((word) => entry.text.includes(word))
  if (scope.length) {
    score += 0.5
    signals.push(`范围「${scope[0]}」`)
  }
  const mild = MILD.filter((word) => entry.text.includes(word))
  if (mild.length) {
    score -= 0.6
    signals.push(`弱化表述「${mild[0]}」`)
  }
  const resolved = RESOLVED.filter((word) => entry.text.includes(word))
  if (resolved.length) {
    score -= 2
    signals.push(`已解决「${resolved[0]}」`)
  }
  if (keywords.length) signals.push(`关键词 ${keywords.slice(0, 3).join(' / ')}`)
  const final = round1(clamp(score, 1, 5))
  if (Math.abs(final - score) > 0.05) signals.push(`归一为 ${final.toFixed(1)}`)
  return {
    impact: final,
    reason: `${signals.join('；')}。影响${spec.core ? '核心流程' : '外围体验'}。`,
  }
}

const INSTRUCTION =
  /^(?:请|帮我|帮忙|麻烦|我想|我要|需要|把|将)|^(?:整理|汇总|输出|生成|做成|写出|列出|分析|提炼)/
const INSTRUCTION_GOAL = /(整理|汇总|归类|归纳|清单|改进|建议|报告|列出|排序|提炼|分析)/
const LABEL =
  /^\s*(?:(?:\d{1,2})[.、)）]|[①-⑳]|[-•*·]|(?:反馈|用户|客户|试用者|同事|访谈)\s*\d*\s*[:：])\s*/

function isInstructionLine(line: string): boolean {
  return INSTRUCTION.test(line) && INSTRUCTION_GOAL.test(line)
}

function isFiller(text: string): boolean {
  const compact = text.replace(/[\s\p{P}\p{S}]/gu, '')
  if (compact.length < 2) return true
  return /^(无|没有|暂无|无反馈|没问题|没有问题|好的|好|ok|okay|test|测试|同上)$/i.test(compact)
}

function stripLabel(line: string): string {
  return line.replace(LABEL, '').trim()
}

interface SentenceSpan {
  text: string
  start: number
}

/** Split one physical line into sentences while keeping each start offset. */
function sentenceSpans(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = []
  // Keep a run of terminal punctuation with the sentence it ends ("少了两列！！" is
  // one sentence); a punctuation-only run is its own span only when nothing else
  // precedes it. Dropping the second mark made an exact whole-line quote fail.
  const pattern = /[^。！？!?]+[。！？!?]*|[。！？!?]+/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0]
    const leading = raw.length - raw.trimStart().length
    const clean = raw.trim()
    if (clean) spans.push({ text: clean, start: match.index + leading })
  }
  return spans
}

/**
 * True when the quote is one or more whole sentences written on the claimed
 * line. A truncated prefix, a suffix that starts mid-sentence, or a quote
 * stitched together from two lines all fail.
 */
function quoteOnLine(line: string, quote: string): boolean {
  const source = line.trim()
  const target = quote.trim()
  if (!source || !target || !source.includes(target)) return false
  const sentences = sentenceSpans(source).map((span) => span.text)
  for (let start = 0; start < sentences.length; start += 1) {
    let joined = ''
    for (let end = start; end < sentences.length; end += 1) {
      joined += sentences[end]
      if (joined === target) return true
      if (!target.startsWith(joined)) break
    }
  }
  return false
}

interface SplitResult {
  entries: FeedbackEntry[]
  ignored: IgnoredEntry[]
  instruction: string
}

function splitEntries(lines: string[]): SplitResult {
  const instructionLines: string[] = []
  const candidates: Array<{ line: number; text: string }> = []
  lines.forEach((raw, index) => {
    const text = raw.trim()
    if (!text) return
    if (isInstructionLine(text)) {
      // 一行里既写要求又贴材料时，冒号后面的部分仍然当作输入，不丢材料。
      const colon = text.search(/[：:]/)
      const tail = colon >= 0 ? text.slice(colon + 1).trim() : ''
      instructionLines.push((colon >= 0 ? text.slice(0, colon) : text).replace(/[：:]\s*$/, '').trim())
      if (tail) candidates.push({ line: index + 1, text: tail })
      return
    }
    candidates.push({ line: index + 1, text })
  })

  const labeled = candidates.some(({ text }) => LABEL.test(text))
  const entries: FeedbackEntry[] = []
  const ignored: IgnoredEntry[] = []

  const push = (line: number, text: string) => {
    const clean = text.trim()
    if (!clean) return
    if (isFiller(clean)) {
      ignored.push({ line, text: clean, reason: '没有可判断的诉求' })
      return
    }
    entries.push({ index: entries.length + 1, line, text: clean })
  }

  if (labeled) {
    let current: { line: number; parts: string[] } | null = null
    const flush = () => {
      if (!current) return
      push(current.line, current.parts.join(' '))
      current = null
    }
    for (const { line, text } of candidates) {
      if (LABEL.test(text)) {
        flush()
        current = { line, parts: [stripLabel(text)] }
      } else if (current) {
        current.parts.push(text)
      } else {
        current = { line, parts: [text] }
      }
    }
    flush()
  } else {
    // Unlabelled material: a physical line break is a source boundary, not
    // spacing to normalize away. Each non-empty line is its own feedback
    // paragraph, so short lines and lines without terminal punctuation stay
    // separate entries. A line that holds several sentences contributes one
    // entry per sentence, all on that same line.
    for (const { line, text } of candidates) {
      const sentences = sentenceSpans(text)
      if (sentences.length > 1) {
        for (const sentence of sentences) push(line, sentence.text)
      } else {
        push(line, text)
      }
    }
  }

  return { entries, ignored, instruction: instructionLines.join(' ') }
}

export interface ParsedInput {
  receipt: InputReceipt
  entries: FeedbackEntry[]
  ignored: IgnoredEntry[]
  instruction: string
  missing: boolean
}

export function parseInput(raw: string, at: string): ParsedInput {
  const text = normalizeText(raw).trim()
  const lines = text ? text.split('\n') : []
  const { entries, ignored, instruction } = splitEntries(lines)
  const firstLine = entries[0]?.text ?? lines.find((line) => line.trim())?.trim() ?? ''
  const receipt: InputReceipt = {
    digest: digest(text),
    chars: text.length,
    lines: lines.length,
    entries: entries.length,
    instruction,
    excerpt: truncate(firstLine, 60),
    at,
  }
  return { receipt, entries, ignored, instruction, missing: entries.length === 0 }
}

function bigrams(text: string): Set<string> {
  const clean = text.replace(/[\s\p{P}\p{S}]/gu, '')
  const set = new Set<string>()
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2))
  return set
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return shared / (a.size + b.size - shared)
}

const SYMPTOM = new Set([
  '白屏',
  '崩溃',
  '闪退',
  '卡死',
  '打不开',
  '无法打开',
  '丢失',
  '丢数据',
  '错乱',
  '不同步',
  '同步',
  '导入',
  '导出',
  '报错',
  '失败',
])

function mergeRaw(raw: Finding[]): { findings: Finding[]; mergedCount: number } {
  const parent = raw.map((_, index) => index)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const union = (i: number, j: number) => {
    const a = find(i)
    const b = find(j)
    if (a !== b) parent[b] = a
  }
  const grams = raw.map((finding) => bigrams(finding.problem))
  for (let i = 0; i < raw.length; i += 1) {
    for (let j = i + 1; j < raw.length; j += 1) {
      if (raw[i].category !== raw[j].category) continue
      const shared = raw[i].keywords.filter((keyword) => raw[j].keywords.includes(keyword))
      const sameSymptom = shared.some((keyword) => SYMPTOM.has(keyword))
      if (jaccard(grams[i], grams[j]) >= 0.4 || sameSymptom) union(i, j)
    }
  }
  const groups = new Map<number, number[]>()
  raw.forEach((_, index) => {
    const root = find(index)
    groups.set(root, [...(groups.get(root) ?? []), index])
  })
  const findings: Finding[] = []
  for (const indexes of groups.values()) {
    const first = raw[indexes[0]]
    const evidence: Evidence[] = []
    for (const index of indexes) {
      for (const item of raw[index].evidence) {
        if (!evidence.some((e) => e.line === item.line && e.quote === item.quote)) evidence.push(item)
      }
    }
    evidence.sort((a, b) => a.line - b.line)
    findings.push({
      ...first,
      evidence,
      mergedLines: evidence.map((e) => e.line),
    })
  }
  findings.sort((a, b) => b.impact - a.impact || a.order - b.order)
  return { findings, mergedCount: raw.length - findings.length }
}

export function analyzeInput(raw: string, at: string): Analysis {
  const parsed = parseInput(raw, at)
  const { receipt, entries, ignored } = parsed

  const rawFindings: Finding[] = entries.map((entry) => {
    const { category, keywords } = categoryOf(entry.text)
    const { impact, reason } = impactOf(entry, category, keywords)
    return {
      id: `f-${digest(`${category}|${entry.text}`)}`,
      category,
      problem: entry.text,
      action: specOf(category).action,
      impact,
      impactReason: reason,
      evidence: [{ line: entry.line, quote: entry.text }],
      keywords,
      order: entry.line,
      mergedLines: [entry.line],
    }
  })

  const { findings, mergedCount } = mergeRaw(rawFindings)
  const issues: string[] = []
  if (!entries.length) {
    issues.push(
      receipt.chars > 0
        ? '这条消息只有要求，没有可整理的反馈正文。'
        : '消息是空的。',
    )
  } else if (receipt.chars < 40) {
    issues.push(`反馈正文只有 ${receipt.chars} 字，不足以判断问题和影响。`)
  } else if (!findings.length) {
    issues.push(`识别到 ${entries.length} 条文本，但没有一条能判断出具体问题。`)
  }

  const quotesChecked = findings.reduce((sum, finding) => sum + finding.evidence.length, 0)
  const normalized = normalizeText(raw)
  const sourceLines = normalized.split('\n')
  const quoteTextOk = (quote: string) => normalized.includes(normalizeText(quote))
  // Every quote must be a whole-sentence segment of the claimed line. A quote
  // stitched across a line break, or a truncated prefix of the line, is a
  // failed lookup even when its characters appear in the material somewhere.
  // Labelled lines are compared after their list marker is stripped, the same
  // text the labelled branch stores as the entry.
  const quoteLineOk = (quote: string, line: number) => {
    const source = normalizeText(sourceLines[line - 1] ?? '')
    const target = normalizeText(quote)
    return quoteOnLine(stripLabel(source), target) || quoteOnLine(source, target)
  }
  const textOk = findings.reduce(
    (sum, finding) => sum + finding.evidence.filter((e) => quoteTextOk(e.quote)).length,
    0,
  )
  const quotesOk = findings.reduce(
    (sum, finding) => sum + finding.evidence.filter((e) => quoteTextOk(e.quote) && quoteLineOk(e.quote, e.line)).length,
    0,
  )
  const selfCheck: SelfCheck = {
    quotesChecked,
    quotesOk,
    ordered: findings.every((finding, index) => index === 0 || findings[index - 1].impact >= finding.impact),
    coveredLines: new Set(findings.flatMap((finding) => finding.mergedLines)).size,
    totalEntries: entries.length,
    notes: [],
  }
  if (ignored.length) selfCheck.notes.push(`忽略 ${ignored.length} 条无实质内容：第 ${ignored.map((i) => i.line).join('、')} 行`)
  if (textOk !== quotesChecked) selfCheck.notes.push(`有 ${quotesChecked - textOk} 条引用没有在原文定位成功`)
  else if (quotesOk !== quotesChecked) selfCheck.notes.push(`有 ${quotesChecked - quotesOk} 条引用的行号与原文不符`)

  const max = findings.length ? Math.max(...findings.map((f) => f.impact)) : 0
  const min = findings.length ? Math.min(...findings.map((f) => f.impact)) : 0
  const steps: PipelineStep[] = [
    {
      id: 'read',
      label: '读取材料',
      detail: `${receipt.chars} 字 · ${receipt.lines} 行 · 摘要 ${receipt.digest}`,
    },
    {
      id: 'split',
      label: '切分反馈条目',
      detail: `${entries.length} 条${ignored.length ? `（忽略 ${ignored.length} 条无实质内容）` : ''}`,
    },
    {
      id: 'classify',
      label: '归类并合并重复',
      detail: `${findings.length} 个问题${mergedCount ? `（合并 ${mergedCount} 条重复）` : '（没有重复）'}`,
    },
    {
      id: 'score',
      label: '评估影响分',
      detail: findings.length ? `最高 ${max.toFixed(1)} · 最低 ${min.toFixed(1)} · 供排序使用` : '没有可评分的问题',
    },
    {
      id: 'verify',
      label: '回查引用',
      detail: `${quotesOk}/${quotesChecked} 条引用可在原文定位`,
    },
    {
      id: 'build',
      label: '生成改进清单',
      detail: `${findings.length} 条问题 · ${findings.length} 条建议`,
    },
  ]

  const workers: WorkerResult[] = []
  const handledLines = [...new Set(findings.flatMap((finding) => finding.mergedLines))].sort((a, b) => a - b)
  if (entries.length >= 8) {
    const mergedGroups = findings.filter((finding) => finding.mergedLines.length > 1)
    workers.push({
      id: 'w-merge',
      name: '反馈归并 Worker',
      duty: '把重复或相近的反馈合并成一个问题，保留每一条原文引用。',
      mode: 'local-rule',
      status: 'done',
      summary: `覆盖 ${entries.length} 条反馈，合并 ${mergedGroups.length} 组重复，得到 ${findings.length} 个问题。`,
      details: mergedGroups.length
        ? mergedGroups
            .slice(0, 5)
            .map((finding) => `第 ${finding.mergedLines.join('、')} 行合并为「${finding.category}：${truncate(finding.problem, 24)}」`)
        : ['没有发现重复反馈，全部条目独立保留。'],
      handledLines,
      outputLabel: '问题归并表',
    })
  }
  if (entries.length >= 4) {
    workers.push({
      id: 'w-rank',
      name: '影响排序 Worker',
      duty: '给每个问题打分、排序，并逐条回查原文引用是否可定位。',
      mode: 'local-rule',
      status: 'done',
      summary: `按影响分排序 ${findings.length} 个问题，引用回查 ${quotesOk}/${quotesChecked} ${quotesOk === quotesChecked ? '通过' : '，未全部通过'}。`,
      details: findings.length
        ? findings
            .slice(0, 5)
            .map((finding) => `${finding.impact.toFixed(1)} · ${finding.category} · 第 ${finding.evidence.map((e) => e.line).join('、')} 行`)
        : ['没有可排序的问题。'],
      handledLines,
      outputLabel: '影响排序与引用核对表',
    })
  }

  return {
    receipt,
    entries,
    ignored,
    findings,
    rawFindings,
    mergedCount,
    steps,
    workers,
    selfCheck,
    missing: parsed.missing,
    issues,
  }
}

const CN_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
}

function toNumber(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number(raw)
  if (raw.length === 1 && CN_NUM[raw]) return CN_NUM[raw]
  if (raw === '十一') return 11
  if (raw === '十二') return 12
  if (raw === '十五') return 15
  if (raw === '二十') return 20
  const match = /^([一二两三四五六七八九])十([一二三四五六七八九])?$/.exec(raw)
  if (match) return CN_NUM[match[1]] * 10 + (match[2] ? CN_NUM[match[2]] : 0)
  return null
}

const CONSTRAINT_ORDER: ConstraintKind[] = ['format', 'limit', 'minImpact', 'split', 'focus', 'exclude', 'quote', 'order', 'note']

/** 从一句建议里抽出本地规则能执行的修改；抽到的每条都带原话和实际效果。 */
export function parseConstraints(
  raw: string,
  at: string,
  source: ConstraintSource,
  workerName?: string,
): AppliedConstraint[] {
  const text = raw.trim()
  if (!text) return []
  const applied: AppliedConstraint[] = []
  const add = (kind: ConstraintKind, phrase: string, effect: string) => {
    if (!phrase) return
    applied.push({ kind, text: phrase, effect, source, workerName, at })
  }
  let rest = text

  const take = (pattern: RegExp): RegExpExecArray | null => {
    const match = pattern.exec(rest)
    if (!match) return null
    rest = `${rest.slice(0, match.index)} ${rest.slice(match.index + match[0].length)}`
    return match
  }

  const formatMatch = take(/(?:用|做成|改成|输出)\s*(?:表格|列表)/)
  if (formatMatch) add('format', formatMatch[0], '在清单前加一张按影响排序的表格')

  let limitPhrase = ''
  let limitValue: number | null = null
  const limitA = take(/(?:缩成|压缩到|精简到|改成|只交付|交付|只要|最多|不超过|控制在|保留|留下)\s*([一二两三四五六七八九十\d]{1,2})\s*(?:条|个|项)/)
  if (limitA) {
    limitPhrase = limitA[0]
    limitValue = toNumber(limitA[1])
  } else {
    const limitB = take(/([一二两三四五六七八九十\d]{1,2})\s*(?:条|个|项)\s*(?:以内|以下|之内)/)
    if (limitB) {
      limitPhrase = limitB[0]
      limitValue = toNumber(limitB[1])
    }
  }
  if (limitValue && limitValue > 1 && limitValue <= 50) {
    add('limit', limitPhrase, `条目上限 ${limitValue} 条，取排序后的前 ${limitValue} 条`)
  }

  const scoreA = take(/(?:只保留|只看|只列|只关注|过滤掉?|留下)\s*(?:影响|评分|分数)?\s*([0-9](?:\.[0-9])?)\s*分\s*(?:以上|及以上|以上的)/)
  const scoreB = scoreA ? null : take(/影响\s*([0-9](?:\.[0-9])?)\s*分\s*(?:以上|及以上)/)
  const scoreMatch = scoreA ?? scoreB
  if (scoreMatch) {
    const value = Number(scoreMatch[1])
    if (value >= 1 && value <= 5) add('minImpact', scoreMatch[0], `只保留影响 ≥ ${value.toFixed(1)} 分的问题`)
  }

  const splitMatch = take(/把\s*(.{2,12}?)\s*(?:单独|分开|单列)(?:成|为|列)?(?:一条|条目|问题)?/)
  if (splitMatch) add('split', splitMatch[0], `把「${splitMatch[1]}」类合并项拆回逐条`)

  const focusMatch = take(/只\s*(?:保留|看|关注|要|留下|列)\s*(?:关于|与)?\s*([^\s，。；、,;]{2,10}?)\s*(?:相关|有关|方面|类|的问题|的内容)/)
  if (focusMatch) add('focus', focusMatch[0], `只保留与「${focusMatch[1]}」相关的问题`)

  const excludeMatch = take(/(?:去掉|不要|排除|删掉)\s*(?:关于|与)?\s*([^\s，。；、,;]{2,10}?)\s*(?:相关|有关|的|方面|类)?\s*(?:问题|内容|条目)?/)
  if (excludeMatch) add('exclude', excludeMatch[0], `排除与「${excludeMatch[1]}」相关的问题`)

  const quoteMatch = take(/(?:引用|引文|原文)\s*(?:再|写|截)?\s*(?:短|精简|少)\s*(?:一点|一些)?/)
  if (quoteMatch) add('quote', quoteMatch[0], '每条引用截断到 28 字')

  const orderImpactA = take(/(?:按|以)\s*(?:影响|重要性|严重程度)\s*(?:分)?\s*(?:排序|从高到低|优先|从大到小)/)
  const orderImpactB = take(/(?:先写|先列|首先写|排在最前|优先写)\s*.{0,12}?(?:影响|使用|重要).{0,6}/)
  const orderPhrase = orderImpactA?.[0] ?? orderImpactB?.[0]
  if (orderPhrase) add('order', orderPhrase, '排序：影响分从高到低，最影响使用的问题在最前')

  const orderSource = take(/按\s*(?:原文|出现|输入)\s*顺序/)
  if (orderSource) add('order', orderSource[0], '排序：保持原文出现顺序')

  const orderCategory = take(/按\s*(?:类别|分类|类型)\s*(?:分组|排序|归类)/)
  if (orderCategory) add('order', orderCategory[0], '排序：先按类别分组，组内按影响分排序')

  const leftovers = rest
    .replace(/[\s，。；、,;：:.！!？?（）()【】\[\]「」"'“”]/g, '')
    .trim()
  if (leftovers.length >= 6) {
    add('note', truncate(leftovers, 40), '本地规则没有对应动作：只记录为要求说明，不改变条目与排序')
  }

  applied.sort((a, b) => CONSTRAINT_ORDER.indexOf(a.kind) - CONSTRAINT_ORDER.indexOf(b.kind))
  return applied
}

export function rulesFrom(constraints: AppliedConstraint[]): SelectionRules {
  const rules: SelectionRules = { order: 'source', table: false }
  for (const constraint of constraints) {
    if (constraint.kind === 'limit') {
      const match = /上限\s*(\d+)/.exec(constraint.effect)
      if (match) rules.limit = Number(match[1])
    } else if (constraint.kind === 'minImpact') {
      const match = /≥\s*([0-9.]+)/.exec(constraint.effect)
      if (match) rules.minImpact = Number(match[1])
    } else if (constraint.kind === 'split') {
      const match = /「(.+?)」/.exec(constraint.effect)
      if (match) rules.split = match[1]
    } else if (constraint.kind === 'focus') {
      const match = /「(.+?)」/.exec(constraint.effect)
      if (match) rules.focus = match[1]
    } else if (constraint.kind === 'exclude') {
      const match = /「(.+?)」/.exec(constraint.effect)
      if (match) rules.exclude = match[1]
    } else if (constraint.kind === 'quote') {
      rules.quoteLimit = 28
    } else if (constraint.kind === 'format') {
      rules.table = true
    } else if (constraint.kind === 'order') {
      if (constraint.effect.includes('原文出现顺序')) rules.order = 'source'
      else if (constraint.effect.includes('按类别分组')) rules.order = 'category'
      else rules.order = 'impact'
    }
  }
  return rules
}

const CATEGORY_RANK: CategoryId[] = CATEGORIES.map(([id]) => id).concat('其他')

function matches(value: string, keyword: string): boolean {
  return value.includes(keyword) || keyword.includes(value)
}

export interface Selection {
  included: Finding[]
  excluded: Finding[]
}

export function selectFindings(analysis: Analysis, rules: SelectionRules): Selection {
  let pool = analysis.findings
  if (rules.split) {
    const split = rules.split
    pool = [
      ...analysis.findings.filter((finding) => !matches(finding.category, split)),
      ...analysis.rawFindings.filter((finding) => matches(finding.category, split)),
    ]
  }
  if (rules.focus) {
    const focus = rules.focus
    pool = pool.filter(
      (finding) =>
        matches(finding.category, focus) ||
        finding.problem.includes(focus) ||
        finding.evidence.some((evidence) => evidence.quote.includes(focus)),
    )
  }
  if (rules.exclude) {
    const exclude = rules.exclude
    pool = pool.filter(
      (finding) =>
        !matches(finding.category, exclude) &&
        !finding.problem.includes(exclude),
    )
  }
  if (rules.minImpact !== undefined) {
    pool = pool.filter((finding) => finding.impact >= (rules.minImpact as number))
  }
  const sorted = [...pool]
  if (rules.order === 'source') {
    sorted.sort((a, b) => a.order - b.order)
  } else if (rules.order === 'category') {
    const maxByCategory = new Map<CategoryId, number>()
    for (const finding of pool) {
      maxByCategory.set(finding.category, Math.max(maxByCategory.get(finding.category) ?? 0, finding.impact))
    }
    sorted.sort((a, b) => {
      const maxA = maxByCategory.get(a.category) ?? 0
      const maxB = maxByCategory.get(b.category) ?? 0
      return maxB - maxA || CATEGORY_RANK.indexOf(a.category) - CATEGORY_RANK.indexOf(b.category) || b.impact - a.impact || a.order - b.order
    })
  } else {
    sorted.sort((a, b) => b.impact - a.impact || a.order - b.order)
  }
  const limited = rules.limit ? sorted.slice(0, rules.limit) : sorted
  const ids = new Set(limited.map((finding) => finding.id))
  const excluded = analysis.findings.filter((finding) => !ids.has(finding.id))
  return { included: limited, excluded }
}

export function diffVersions(previous: Deliverable | null, next: Deliverable): VersionChange | null {
  if (!previous) return null
  const previousIds = previous.included.map((finding) => finding.id)
  const nextIds = next.included.map((finding) => finding.id)
  const removed = previousIds.filter((id) => !nextIds.includes(id)).length
  const added = nextIds.filter((id) => !previousIds.includes(id)).length
  const keptPrev = previousIds.filter((id) => nextIds.includes(id))
  const keptNext = nextIds.filter((id) => previousIds.includes(id))
  const reordered = keptPrev.length > 1 && keptPrev.join('|') !== keptNext.join('|')
  const newRules = next.constraints.filter(
    (constraint) =>
      !previous.constraints.some(
        (old) => old.kind === constraint.kind && old.effect === constraint.effect && old.text === constraint.text,
      ),
  )
  const bullets: string[] = []
  bullets.push(
    `条目数量：${previousIds.length} → ${nextIds.length}${next.rules.limit ? `（上限 ${next.rules.limit} 条）` : ''}`,
  )
  if (reordered) bullets.push('顺序有变化：保留的条目按新规则重新排列')
  if (removed) {
    const names = previous.included
      .filter((finding) => !nextIds.includes(finding.id))
      .slice(0, 3)
      .map((finding) => `第 ${finding.evidence[0]?.line ?? '-'} 行 ${finding.category}`)
    bullets.push(`移除 ${removed} 条：${names.join('；')}${removed > names.length ? ` 等 ${removed} 条` : ''}`)
  }
  if (added) bullets.push(`新增 ${added} 条（之前被上限或过滤条件挡在清单外）`)
  for (const constraint of newRules) bullets.push(`新要求「${truncate(constraint.text, 30)}」→ ${constraint.effect}`)
  if (!removed && !added && !reordered && !newRules.length) bullets.push('内容未变，仅保留本次要求记录')
  const headline = `${previousIds.length} → ${nextIds.length} 条${reordered ? '，顺序已调整' : ''}`
  return {
    headline,
    bullets,
    removed,
    added,
    reordered,
    fromCount: previousIds.length,
    toCount: nextIds.length,
  }
}

export interface MarkdownContext {
  itemId: string
  title: string
  goal: string
  version: number
  origin: Deliverable['origin']
  sourceLabel: string
  originLabel?: string
  executorLabel?: string
  receipt: InputReceipt
  rules: SelectionRules
  constraints: AppliedConstraint[]
  included: Finding[]
  excluded: Finding[]
  totalFindings: number
  totalEntries: number
  mergedCount: number
  ignored: IgnoredEntry[]
  steps: PipelineStep[]
  workers: WorkerResult[]
  selfCheck: SelfCheck
  change: VersionChange | null
  counters: { userMessages: number; flowClicks: number; workerOpens: number }
  at: string
}

const quoteOf = (finding: Finding, limit?: number): string => {
  const evidence = finding.evidence[0]
  if (!evidence) return ''
  const text = limit ? truncate(evidence.quote, limit) : evidence.quote
  return `第 ${evidence.line} 行「${text}」`
}

const originLabel: Record<Deliverable['origin'], string> = {
  initial: '首次交付',
  suggestion: '按主对话建议修订',
  worker: '按 Worker 约束修订',
}

export function renderMarkdown(context: MarkdownContext): string {
  const lines: string[] = []
  const stamp = `${context.at.replace('T', ' ').slice(0, 16)} UTC`
  const receipt = context.receipt
  lines.push(`# ${context.title}`, '')
  lines.push(`> 事项 ${context.itemId} · 版本 v${context.version} · ${context.originLabel ?? originLabel[context.origin]} · ${stamp}`)
  lines.push(
    `> 执行方式：${context.executorLabel ?? '本地规则（desktop-lab 离线规则引擎）'}；协作：模拟拆分，同一进程内顺序执行。未连接模型或外部投递。`,
    '',
  )
  lines.push('## 输入回执')
  lines.push(`- 来源：${context.sourceLabel}`)
  lines.push(`- 本地摘要：${receipt.digest}（字符 ${receipt.chars} · 行 ${receipt.lines} · 条目 ${receipt.entries}）`)
  lines.push(`- 首条摘录：${receipt.excerpt}`)
  if (receipt.instruction) lines.push(`- 用户要求：${receipt.instruction}`)
  lines.push('', '## 本次采用的要求')
  if (!context.constraints.length) lines.push('- 无额外要求：按原文顺序完整列出。')
  for (const constraint of context.constraints) {
    const source =
      constraint.source === 'worker'
        ? `来自 Worker 约束${constraint.workerName ? `（${constraint.workerName}）` : ''}「${constraint.text}」`
        : `来自主对话建议「${constraint.text}」`
    lines.push(`- ${source} → ${constraint.effect}`)
  }
  if (context.change) {
    lines.push('', `## 相对上一版的变化（v${context.version - 1} → v${context.version}）`)
    lines.push(`- ${context.change.headline}`)
    for (const bullet of context.change.bullets) lines.push(`- ${bullet}`)
  }
  if (context.rules.table) {
    lines.push('', '## 排序表')
    lines.push('| # | 类别 | 影响分 | 原文行 |')
    lines.push('|---|---|---|---|')
    context.included.forEach((finding, index) => {
      lines.push(`| ${index + 1} | ${finding.category} | ${finding.impact.toFixed(1)} | ${finding.evidence.map((e) => e.line).join('、')} |`)
    })
  }
  lines.push(
    '',
    `## 改进清单（${context.included.length}/${context.totalFindings} 条${context.rules.order === 'impact' ? '，按影响分从高到低' : context.rules.order === 'source' ? '，按原文顺序' : '，按类别分组'}）`,
  )
  if (!context.included.length) lines.push('_当前要求下没有符合条件的问题。_')
  context.included.forEach((finding, index) => {
    lines.push('', `### ${index + 1}. ${finding.category} · 影响 ${finding.impact.toFixed(1)}`)
    lines.push(`- 问题：${finding.problem}`)
    lines.push(`- 原文：${quoteOf(finding, context.rules.quoteLimit)}`)
    if (finding.evidence.length > 1) {
      lines.push(`- 其他同源引用：${finding.evidence.slice(1).map((e) => `第 ${e.line} 行「${truncate(e.quote, context.rules.quoteLimit ?? 48)}」`).join('；')}`)
    }
    lines.push(`- 建议：${finding.action}`)
    lines.push(`- 影响判断：${finding.impactReason}`)
  })
  if (context.excluded.length) {
    lines.push('', `## 未进入本次清单的问题（${context.excluded.length} 条，附录保留）`)
    for (const finding of context.excluded) {
      lines.push(`- 第 ${finding.evidence.map((e) => e.line).join('、')} 行 · ${finding.category} · 影响 ${finding.impact.toFixed(1)} — ${truncate(finding.problem, 46)}`)
    }
  }
  if (context.ignored.length) {
    lines.push('', '## 未处理的输入')
    for (const ignored of context.ignored) lines.push(`- 第 ${ignored.line} 行：${ignored.text}（${ignored.reason}）`)
  }
  lines.push('', '## 合并与核对')
  lines.push(`- 原始反馈 ${context.totalEntries} 条 → 问题 ${context.totalFindings} 个（合并 ${context.mergedCount} 条重复）`)
  lines.push(`- 引用回查：${context.selfCheck.quotesOk}/${context.selfCheck.quotesChecked} 条可在原文定位`)
  for (const note of context.selfCheck.notes) lines.push(`- ${note}`)
  if (context.workers.length) {
    lines.push('', '## 参与的执行角色（模拟协作）')
    for (const worker of context.workers) lines.push(`- ${worker.name}（本地规则）：${worker.summary}`)
  }
  lines.push('', '## 执行步骤（实际完成）')
  context.steps.forEach((step, index) => lines.push(`${index + 1}. ${step.label}：${step.detail}`))
  lines.push('', '## 验收记录')
  lines.push(
    `- 截至本次交付，本事项：用户消息 ${context.counters.userMessages} · 流程按钮点击 ${context.counters.flowClicks} · Worker 页面打开 ${context.counters.workerOpens}`,
  )
  lines.push('- 复核方法：在事项详情对照「原文第 N 行」回看输入，或从工作台导出上一版比较差异。')
  return `${lines.join('\n')}\n`
}

export function makeTitle(analysis: Analysis): string {
  const top = analysis.findings[0]
  const head = top ? `${top.category} · ${truncate(top.problem, 16)}` : truncate(analysis.receipt.excerpt, 20)
  return `试用反馈改进清单 · ${head}`
}
