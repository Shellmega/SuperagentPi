/**
 * S2 local worker: a real Node process behind HTTP. It executes the frozen
 * rule-table-v1 pipeline on the submitted material and persists each run.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  analyzeInput,
  digest,
  parseConstraints,
  parseInput,
  rulesFrom,
  selectFindings,
} from '../engine'
import type { Analysis, AppliedConstraint, Finding, SelectionRules, WorkerResult } from '../types'
import {
  ALGORITHM_ID,
  DEFAULT_SERVICE_PORT,
  PROTOCOL,
  SERVICE_ID,
  SERVICE_VERSION,
  type ExecutorInfo,
  type GuidanceReceipt,
  type GuidanceRequest,
  type HealthView,
  type ArchivePayload,
  type ArchiveReceipt,
  type ArchiveWrite,
  type RecoveredArchive,
  type RunAccepted,
  type RunRequest,
  type ServiceQuestion,
  type ServiceRunView,
  type ServiceStep,
  type ServiceVersionPayload,
} from './protocol'

const EXECUTOR: ExecutorInfo = { id: SERVICE_ID, version: SERVICE_VERSION, algorithm: ALGORITHM_ID }
const STARTED_AT = new Date().toISOString()
/** Same shape the worker has always issued; a client may propose it on the first write. */
const ARCHIVE_CODE_PATTERN = /^S4A-[0-9A-F]{8}$/

interface StoredRun extends ServiceRunView {
  request: RunRequest
  payloadHash: string
  gate?: boolean
  releasedAt?: string
  versionRules?: SelectionRules
  versionConstraints?: AppliedConstraint[]
  guidanceRequests?: Record<string, { hash: string; receipt: GuidanceReceipt }>
}

interface ServiceOptions {
  port?: number
  host?: string
  runDir?: string
  archiveDir?: string
  gate?: boolean
  testMode?: boolean
  /** S3: how long a start/suggestion run waits for in-flight guidance. 0 keeps S2 timing. */
  guidanceMs?: number
  log?: (line: string) => void
}

interface ArchiveRecord extends ArchivePayload {
  itemId: string
  archiveId: string
  codeHash: string
  archivedAt: string
}

interface ServiceHandle {
  server: http.Server
  port: number
  runDir: string
  listen(): Promise<number>
  close(): Promise<void>
}

function stepsFor(kind: RunRequest['kind']): ServiceStep[] {
  const labels =
    kind === 'suggestion' || kind === 'worker_constraint'
      ? [
          ['apply', '解析并应用要求'],
          ['guide', '接收运行中指导'],
          ['select', '筛选条目'],
          ['render', '生成清单与差异'],
          ['verify', '引用与状态校验'],
        ]
      : [
          ['read', '读取材料'],
          ['split', '切分反馈条目'],
          ['analyze', '归类评分与合并'],
          ['guide', '接收运行中指导'],
          ['select', '应用要求并筛选'],
          ['render', '生成清单与差异'],
          ['verify', '引用与状态校验'],
        ]
  return labels.map(([id, label]) => ({ id, label, detail: '', status: 'pending' as const }))
}

function questionFor(reason: ServiceQuestion['reason'], chars: number): ServiceQuestion {
  if (reason === 'material_missing') {
    return {
      reason,
      text: '我还没看到要整理的反馈正文。请把试用反馈原文直接贴在这条对话里，我收到就接着做。',
      why: '没有正文，问题和原文引用都无处可查；这时候生成清单只能是编的。',
      hint: '每条反馈一行，或用 1. 2. 3. 编号；至少两条，最好带上出现频率和影响范围。',
    }
  }
  if (reason === 'unparsable') {
    return {
      reason,
      text: `我只读到 ${chars} 字，没形成能判断的问题。这条我先不生成清单。`,
      why: '本地规则需要「现象 + 影响」的句子才能归类打分，比如「登录后点保存白屏，每次都要重开」。',
      hint: '把反馈原文或更具体的那几条再贴一次；也可以直接补一句具体现象和影响。',
    }
  }
  return {
    reason: 'ambiguous_constraint',
    text: '我没能把这条建议转成可执行的修改。你想改数量、排序、范围，还是呈现方式？',
    why: '本地规则只认识：条目上限、排序方式、影响分门槛、按类别过滤或拆分、引用长度、表格。',
    hint: '例如：三条以内，按影响排序；或：只保留影响 4 分以上的问题。',
  }
}

function mergeConstraints(current: AppliedConstraint[], incoming: AppliedConstraint[]): AppliedConstraint[] {
  const merged = [...current]
  for (const constraint of incoming) {
    if (constraint.kind === 'note') continue
    if (!merged.some((old) => old.kind === constraint.kind && old.effect === constraint.effect && old.text === constraint.text)) {
      merged.push(constraint)
    }
  }
  return merged
}

function sameRules(a: SelectionRules, b: SelectionRules): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const GUIDANCE_WORKER_ID = 'w-rank'
const GUIDANCE_WORKER_NAME = '影响排序 Worker'

export function createService(options: ServiceOptions = {}): ServiceHandle {
  const runDir = options.runDir ?? path.join(process.cwd(), 'service', '.runs')
  const archiveDir = options.archiveDir ?? path.join(path.dirname(runDir), '.archive')
  const gate = options.gate ?? false
  const testMode = options.testMode ?? false
  const guidanceMs = options.guidanceMs ?? 0
  const log = options.log ?? (() => {})
  fs.mkdirSync(runDir, { recursive: true })
  fs.mkdirSync(archiveDir, { recursive: true })
  const runs = new Map<string, StoredRun>()
  const requestIndex = new Map<string, string>()
  const archives = new Map<string, ArchiveRecord>()
  const archiveByCode = new Map<string, string>()
  const gates = new Map<string, () => void>()
  let faultStep: string | null = null
  let faultRemaining = 0

  function save(run: StoredRun): void {
    run.updatedAt = new Date().toISOString()
    const file = path.join(runDir, `${run.serviceRunId}.json`)
    const temp = `${file}.tmp`
    const body = JSON.stringify(run, null, 2)
    fs.writeFileSync(temp, body, 'utf8')
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(temp, file)
        return
      } catch (error) {
        if (attempt === 5) {
          // Windows can briefly hold the destination (AV/indexer). Do not fail a run for that:
          // write the same JSON directly and leave the temp file for the next save.
          fs.writeFileSync(file, body, 'utf8')
          try {
            fs.unlinkSync(temp)
          } catch {
            /* temp may already be gone */
          }
          return
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
  }

  function saveArchive(archive: ArchiveRecord): void {
    const file = path.join(archiveDir, `${encodeURIComponent(archive.archiveId)}.json`)
    const temp = `${file}.tmp`
    const body = JSON.stringify(archive, null, 2)
    fs.writeFileSync(temp, body, 'utf8')
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(temp, file)
        return
      } catch (error) {
        if (attempt === 5) {
          fs.writeFileSync(file, body, 'utf8')
          try {
            fs.unlinkSync(temp)
          } catch {
            /* temp may already be gone */
          }
          return
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
  }

  function loadArchives(): void {
    for (const file of fs.readdirSync(archiveDir)) {
      if (!file.endsWith('.json')) continue
      try {
        const archive = JSON.parse(fs.readFileSync(path.join(archiveDir, file), 'utf8')) as ArchiveRecord
        if (!archive.itemId || !archive.codeHash) continue
        if (!archive.archiveId) archive.archiveId = archive.itemId
        archives.set(archive.archiveId, archive)
        archiveByCode.set(archive.codeHash, archive.archiveId)
      } catch {
        /* ignore a torn archive */
      }
    }
  }

  function archiveCode(): string {
    return `S4A-${randomBytes(4).toString('hex').toUpperCase()}`
  }

  function archiveKey(itemId: string): string {
    return `${itemId}-${randomBytes(3).toString('hex')}`
  }

  function mergeById<T extends Record<string, unknown>>(current: T[], incoming: T[], key: (entry: T) => unknown): T[] {
    const merged = [...current]
    for (const entry of incoming) {
      const id = key(entry)
      const index = merged.findIndex((existing) => key(existing) === id)
      if (index >= 0) merged[index] = entry
      else merged.push(entry)
    }
    return merged
  }

  function publicArchive(archive: ArchiveRecord): RecoveredArchive {
    return {
      protocol: PROTOCOL,
      itemId: archive.itemId,
      archiveId: archive.archiveId,
      archivedAt: archive.archivedAt,
      item: archive.item,
      versions: archive.versions,
      runs: archive.runs,
      messages: archive.messages,
      requests: archive.requests,
      seq: archive.seq,
      revision: archive.revision,
      counters: archive.counters,
    }
  }


  function load(): void {
    for (const file of fs.readdirSync(runDir)) {
      if (!file.endsWith('.json')) continue
      try {
        const run = JSON.parse(fs.readFileSync(path.join(runDir, file), 'utf8')) as StoredRun
        if (run.status === 'queued' || run.status === 'running') {
          run.status = 'failed'
          run.terminal = { type: 'failed' }
          run.failure = {
            code: 'E_SERVICE_INTERRUPTED',
            message: '服务在本次运行完成前重启，未伪造终态。',
            hint: '材料与事项仍在工作台；可显式重试一次。',
          }
          run.steps = run.steps.map((step) => (step.status === 'pending' ? { ...step, detail: '服务中断' } : step))
          save(run)
        }
        runs.set(run.serviceRunId, run)
        requestIndex.set(run.requestId, run.serviceRunId)
      } catch {
        /* ignore a torn file */
      }
    }
  }

  function view(run: StoredRun): ServiceRunView {
    return {
      protocol: PROTOCOL,
      serviceRunId: run.serviceRunId,
      requestId: run.requestId,
      itemId: run.itemId,
      status: run.status,
      steps: run.steps,
      acceptedAt: run.acceptedAt,
      updatedAt: run.updatedAt,
      executor: EXECUTOR,
      ...(run.terminal ? { terminal: run.terminal } : {}),
      ...(run.receipt ? { receipt: run.receipt } : {}),
      ...(run.version ? { version: run.version } : {}),
      ...(run.workers ? { workers: run.workers } : {}),
      ...(run.guidance ? { guidance: run.guidance } : {}),
      ...(run.guidanceRequests ? { guidanceRequests: run.guidanceRequests } : {}),
      ...(run.question ? { question: run.question } : {}),
      ...(run.notice ? { notice: run.notice } : {}),
      ...(run.failure ? { failure: run.failure } : {}),
      request: run.request,
    }
  }

  function finish(run: StoredRun, status: StoredRun['status'], terminal: NonNullable<StoredRun['terminal']>): void {
    run.status = status
    run.terminal = terminal
    run.gate = false
    save(run)
    log(JSON.stringify({ at: new Date().toISOString(), type: 'terminal', serviceRunId: run.serviceRunId, requestId: run.requestId, status, terminal }))
  }

  function guidanceHash(request: GuidanceRequest): string {
    return digest(
      JSON.stringify({
        itemId: request.itemId,
        workerId: request.workerId,
        text: request.text,
        expectedVersion: request.expectedVersion ?? null,
      }),
    )
  }

  function guidanceApplied(run: StoredRun): void {
    const guidance = run.guidance
    if (!guidance || guidance.state !== 'queued') return
    const base = run.versionConstraints ?? run.request.constraints
    const constraints = mergeConstraints(base, guidance.constraints ?? [])
    const rules = rulesFrom(constraints)
    const appliedAt = new Date().toISOString()
    guidance.state = 'applied'
    guidance.appliedAt = appliedAt
    guidance.effect = constraints
      .filter((constraint) => constraint.kind !== 'note')
      .map((constraint) => constraint.effect)
      .join('；')
    run.versionConstraints = constraints
    run.versionRules = rules
    if (guidance.requestId) {
      const record = run.guidanceRequests?.[guidance.requestId]
      if (record) {
        record.receipt = {
          ...record.receipt,
          applied: true,
          state: 'applied',
          appliedAt,
          effect: guidance.effect,
          guidance: { ...guidance, constraints: [...(guidance.constraints ?? [])] },
        }
      }
    }
    save(run)
    log(JSON.stringify({ at: appliedAt, type: 'guidance_applied', serviceRunId: run.serviceRunId, requestId: guidance.requestId }))
  }

  function guidanceReceipt(
    run: StoredRun,
    request: GuidanceRequest,
    overrides: Partial<GuidanceReceipt> & Pick<GuidanceReceipt, 'accepted' | 'message'>,
  ): GuidanceReceipt {
    const receivedAt = new Date().toISOString()
    return {
      protocol: PROTOCOL,
      serviceRunId: run.serviceRunId,
      requestId: request.requestId,
      receivedAt,
      applied: false,
      ...overrides,
      state: run.guidance?.state,
      guidance: run.guidance ? { ...run.guidance, constraints: [...(run.guidance.constraints ?? [])] } : undefined,
    }
  }

  function saveGuidanceReceipt(run: StoredRun, request: GuidanceRequest, receipt: GuidanceReceipt): GuidanceReceipt {
    run.guidanceRequests = {
      ...(run.guidanceRequests ?? {}),
      [request.requestId]: { hash: guidanceHash(request), receipt },
    }
    save(run)
    return receipt
  }

  async function execute(run: StoredRun): Promise<void> {
    try {
      run.status = 'running'
      run.steps = stepsFor(run.request.kind)
      save(run)
      const work: {
        receipt?: ServiceVersionPayload['receipt']
        entries?: Analysis['entries']
        ignored?: Analysis['ignored']
        finding?: Analysis
        selection?: { included: Finding[]; excluded: Finding[] }
      } = {}
      const at = run.acceptedAt
      for (let index = 0; index < run.steps.length; index += 1) {
        const step = run.steps[index]
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (faultRemaining > 0 && faultStep === step.id) {
          faultRemaining -= 1
          throw new Error(`注入的服务步骤失败（${step.id}）`)
        }
        let detail = ''
        let terminal: { status: StoredRun['status']; terminal: NonNullable<StoredRun['terminal']> } | null = null
        if (step.id === 'read') {
          const parsed = parseInput(run.request.materialText, at)
          work.receipt = parsed.receipt
          work.entries = parsed.entries
          work.ignored = parsed.ignored
          detail = `${parsed.receipt.chars} 字 · ${parsed.receipt.lines} 行 · 摘要 ${parsed.receipt.digest}`
          if (parsed.missing) terminal = { status: 'question', terminal: { type: 'question' } }
          else if (parsed.receipt.chars < 40) terminal = { status: 'question', terminal: { type: 'question' } }
          if (terminal) {
            run.question = questionFor(parsed.missing ? 'material_missing' : 'unparsable', parsed.receipt.chars)
          }
        } else if (step.id === 'split') {
          detail = `${work.entries?.length ?? 0} 条${work.ignored?.length ? `（忽略 ${work.ignored.length} 条无实质内容）` : ''}`
        } else if (step.id === 'analyze') {
          const analysis = analyzeInput(run.request.materialText, at)
          work.finding = analysis
          work.receipt = analysis.receipt
          run.workers = analysis.workers as WorkerResult[]
          detail = `${analysis.findings.length} 个问题 · 合并 ${analysis.mergedCount} 条${analysis.issues.length ? ' · 材料不足' : ''}`
          if (analysis.issues.length) {
            terminal = { status: 'question', terminal: { type: 'question' } }
            run.question = questionFor(analysis.missing ? 'material_missing' : 'unparsable', analysis.receipt.chars)
          }
        } else if (step.id === 'apply') {
          const analysis = work.finding ?? analyzeInput(run.request.materialText, at)
          work.finding = analysis
          run.workers = analysis.workers as WorkerResult[]
          const source = run.request.kind === 'worker_constraint' ? 'worker' : 'suggestion'
          const incoming = parseConstraints(
            run.request.text,
            at,
            source,
            run.request.kind === 'worker_constraint' ? 'Worker' : undefined,
          )
          const actionable = incoming.filter((constraint) => constraint.kind !== 'note')
          if (!actionable.length) {
            terminal = { status: 'question', terminal: { type: 'question' } }
            run.question = questionFor('ambiguous_constraint', analysis.receipt.chars)
          } else {
            const constraints = mergeConstraints(run.request.constraints, incoming)
            const rules = rulesFrom(constraints)
            detail = `${actionable.length} 条要求 · 累计 ${constraints.length} 条`
            const newConstraints = actionable.some(
              (constraint) =>
                !run.request.constraints.some(
                  (old) => old.kind === constraint.kind && old.effect === constraint.effect && old.text === constraint.text,
                ),
            )
            run.versionRules = rules
            run.versionConstraints = constraints
            if (!newConstraints && sameRules(rules, run.request.baseRules)) {
              run.notice = { message: '这条要求上一版已经生效，没有重复生成新版本。' }
              terminal = { status: 'notice', terminal: { type: 'notice' } }
            }
          }
        } else if (step.id === 'guide') {
          if (run.guidance?.state === 'queued') {
            guidanceApplied(run)
            detail = `已采用：${run.guidance.effect ?? '运行中指导'}`
          } else if (run.guidance?.state === 'applied') {
            detail = `已采用：${run.guidance.effect ?? '运行中指导'}`
          } else if (guidanceMs <= 0) {
            detail = '未收到运行中指导'
          } else {
            const openedAt = new Date().toISOString()
            if (!run.guidance || run.guidance.state === 'open') {
              run.guidance = {
                state: 'open',
                workerId: GUIDANCE_WORKER_ID,
                workerName: GUIDANCE_WORKER_NAME,
                openedAt,
                deadline: new Date(Date.now() + guidanceMs).toISOString(),
              }
            }
            save(run)
            const deadline = run.guidance.deadline ? Date.parse(run.guidance.deadline) : Date.now()
            while (run.guidance?.state === 'open' && Date.now() < deadline) await sleep(25)
            if (run.guidance?.state === 'queued') {
              guidanceApplied(run)
              detail = `已采用：${run.guidance.effect ?? '运行中指导'}`
            } else {
              detail = '未收到运行中指导'
              if (run.guidance?.state === 'open') {
                run.guidance = undefined
                save(run)
              }
            }
          }
        } else if (step.id === 'select') {
          const analysis = work.finding ?? analyzeInput(run.request.materialText, at)
          const rules = run.versionRules ?? rulesFrom(run.request.constraints)
          const selection = selectFindings(analysis, rules)
          work.selection = selection
          run.versionRules = rules
          detail = `收录 ${selection.included.length}/${analysis.findings.length} 条 · ${
            rules.order === 'impact' ? '影响分从高到低' : rules.order === 'category' ? '按类别分组' : '原文顺序'
          }`
          if (selection.included.length === 0 && analysis.findings.length > 0) {
            run.notice = { message: '当前要求下没有符合条件的问题，因此没有生成新版本；上一版仍然保留。' }
            terminal = { status: 'notice', terminal: { type: 'notice' } }
          }
        } else if (step.id === 'render') {
          const analysis = work.finding ?? analyzeInput(run.request.materialText, at)
          const selection = work.selection
          if (!selection) throw new Error('服务没有生成筛选结果')
          const constraints = run.versionConstraints ?? run.request.constraints
          const rules = run.versionRules ?? rulesFrom(constraints)
          const guided = run.guidance?.state === 'applied'
          const payload: ServiceVersionPayload = {
            origin: guided
              ? 'worker'
              : run.request.kind === 'worker_constraint'
                ? 'worker'
                : run.request.kind === 'suggestion'
                  ? 'suggestion'
                  : 'initial',
            sourceLabel: guided
              ? `运行中指导（${GUIDANCE_WORKER_NAME}）`
              : run.request.kind === 'answer'
                ? '主对话补充的试用反馈'
                : '主对话粘贴的试用反馈',
            receipt: analysis.receipt,
            constraints,
            rules,
            included: selection.included,
            excluded: selection.excluded,
            totalFindings: analysis.findings.length,
            totalEntries: analysis.entries.length,
            mergedCount: analysis.mergedCount,
            steps: analysis.steps,
            workers: analysis.workers,
            selfCheck: analysis.selfCheck,
          }
          run.version = payload
          run.receipt = analysis.receipt
          detail = `清单 ${selection.included.length} 条 · ${rules.order === 'impact' ? '影响分从高到低' : rules.order === 'category' ? '按类别分组' : '原文顺序'}`
        } else if (step.id === 'verify') {
          const version = run.version
          if (!version) throw new Error('服务没有生成清单')
          if (version.selfCheck.quotesOk !== version.selfCheck.quotesChecked) {
            run.failure = {
              code: 'E_QUOTE_CHECK',
              message: `引用回查未通过：${version.selfCheck.quotesOk}/${version.selfCheck.quotesChecked}。`,
              hint: '没有把引用对回原文的成果不交付；材料保留，可重试。',
            }
            terminal = { status: 'failed', terminal: { type: 'failed' } }
          } else if (version.included.length === 0) {
            run.notice = { message: '这次要求没有留下任何条目，因此没有生成新版本；上一版仍然保留。' }
            terminal = { status: 'notice', terminal: { type: 'notice' } }
          } else {
            detail = `引用 ${version.selfCheck.quotesOk}/${version.selfCheck.quotesChecked} · 排序与覆盖通过`
            terminal = { status: 'delivered', terminal: { type: 'delivered' } }
          }
        }
        run.steps[index] = { ...step, detail, status: 'done', at: new Date().toISOString() }
        if (terminal) {
          finish(run, terminal.status, terminal.terminal)
          return
        }
        save(run)
        if (gate) {
          await new Promise<void>((resolve) => {
            gates.set(run.serviceRunId, resolve)
          })
          gates.delete(run.serviceRunId)
        }
      }
      finish(run, 'delivered', { type: 'delivered' })
    } catch (error) {
      run.failure = {
        code: faultStep ? 'E_EXEC_FAILED' : 'E_SERVICE_INTERNAL',
        message: error instanceof Error ? error.message : String(error),
        hint: '服务没有伪造成果；材料保留，可显式重试。',
      }
      finish(run, 'failed', { type: 'failed' })
    }
  }

  function payloadHash(request: RunRequest): string {
    return digest(
      JSON.stringify({
        itemId: request.itemId,
        kind: request.kind,
        text: request.text,
        materialDigest: request.materialDigest,
        baseVersion: request.baseVersion,
        constraints: request.constraints,
      }),
    )
  }

  function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let length = 0
      req.on('data', (chunk) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        chunks.push(buffer)
        length += buffer.length
        if (length > 2_000_000) {
          reject(new Error('request too large'))
          req.destroy()
        }
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  function json(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'content-type',
      'Cache-Control': 'no-store',
    })
    res.end(text)
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
            'Access-Control-Allow-Headers': 'content-type',
          })
          res.end()
          return
        }
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${options.port ?? DEFAULT_SERVICE_PORT}`)
        if (req.method === 'GET' && url.pathname === '/v1/health') {
          const health: HealthView = {
            protocol: PROTOCOL,
            ok: true,
            serviceId: SERVICE_ID,
            version: SERVICE_VERSION,
            algorithm: ALGORITHM_ID,
            runs: runs.size,
            archives: archives.size,
            testMode,
            startedAt: STARTED_AT,
          }
          json(res, 200, health)
          return
        }
        if (req.method === 'POST' && url.pathname === '/v1/recover') {
          const body = JSON.parse(await readBody(req)) as { code?: string }
          const code = body.code?.trim()
          if (!code) {
            json(res, 400, { protocol: PROTOCOL, code: 'E_RECOVERY_CODE', error: 'recovery code is required' })
            return
          }
          const archiveId = archiveByCode.get(digest(code))
          const archive = archiveId ? archives.get(archiveId) : undefined
          if (!archive) {
            json(res, 404, { protocol: PROTOCOL, code: 'E_RECOVERY_NOT_FOUND', error: 'no archive for this local recovery code' })
            return
          }
          json(res, 200, publicArchive(archive))
          return
        }
        const archiveMatch = /^\/v1\/items\/([^/]+)\/archive$/.exec(url.pathname)
        if (req.method === 'POST' && archiveMatch) {
          const itemId = decodeURIComponent(archiveMatch[1])
          const body = JSON.parse(await readBody(req)) as ArchiveWrite
          if (!body.item || typeof body.item !== 'object' || !Array.isArray(body.versions) || body.versions.length === 0) {
            json(res, 422, { protocol: PROTOCOL, code: 'E_ARCHIVE_INVALID', error: 'item and versions are required' })
            return
          }
          const proposed = typeof body.code === 'string' ? body.code.trim() : ''
          if (proposed && !ARCHIVE_CODE_PATTERN.test(proposed)) {
            json(res, 400, { protocol: PROTOCOL, code: 'E_RECOVERY_CODE', error: 'recovery code must look like S4A-XXXXXXXX' })
            return
          }
          const now = new Date().toISOString()
          const codeHash = proposed ? digest(proposed) : ''
          const current = codeHash ? archives.get(archiveByCode.get(codeHash) ?? '') : undefined
          if (current && current.itemId !== itemId) {
            json(res, 403, { protocol: PROTOCOL, code: 'E_RECOVERY_CODE', error: 'recovery code does not match this item' })
            return
          }
          if (current) {
            const merged: ArchiveRecord = {
              ...current,
              item: body.item,
              versions: mergeById(current.versions as Array<Record<string, unknown>>, body.versions as Array<Record<string, unknown>>, (entry) => entry.version),
              runs: mergeById(current.runs as Array<Record<string, unknown>>, (body.runs ?? []) as Array<Record<string, unknown>>, (entry) => entry.id),
              messages: mergeById(current.messages as Array<Record<string, unknown>>, (body.messages ?? []) as Array<Record<string, unknown>>, (entry) => entry.id),
              requests: { ...current.requests, ...(body.requests ?? {}) },
              seq: Math.max(current.seq ?? 0, body.seq ?? 0),
              revision: Math.max(current.revision ?? 0, body.revision ?? 0),
              counters: body.counters ?? current.counters,
              archivedAt: now,
            }
            archives.set(current.archiveId, merged)
            saveArchive(merged)
            const receipt: ArchiveReceipt = {
              protocol: PROTOCOL,
              itemId,
              archiveId: merged.archiveId,
              ...(proposed ? { recoveryCode: proposed } : {}),
              archivedAt: now,
              versionCount: merged.versions.length,
            }
            json(res, 200, receipt)
            return
          }
          const newCode = proposed || archiveCode()
          const archive: ArchiveRecord = {
            itemId,
            archiveId: archiveKey(itemId),
            codeHash: digest(newCode),
            archivedAt: now,
            item: body.item,
            versions: body.versions,
            runs: body.runs ?? [],
            messages: body.messages ?? [],
            requests: body.requests ?? {},
            seq: body.seq ?? 0,
            revision: body.revision ?? 0,
            counters: body.counters,
          }
          archives.set(archive.archiveId, archive)
          archiveByCode.set(archive.codeHash, archive.archiveId)
          saveArchive(archive)
          log(JSON.stringify({ at: now, type: 'archive_created', itemId, archiveId: archive.archiveId, versions: archive.versions.length, codeProposed: Boolean(proposed) }))
          const receipt: ArchiveReceipt = { protocol: PROTOCOL, itemId, archiveId: archive.archiveId, recoveryCode: newCode, archivedAt: now, versionCount: archive.versions.length }
          json(res, 201, receipt)
          return
        }

        if (req.method === 'POST' && url.pathname === '/v1/runs') {
          const body = JSON.parse(await readBody(req)) as RunRequest
          if (body.protocol !== PROTOCOL) {
            json(res, 400, { protocol: PROTOCOL, code: 'E_PROTOCOL', error: `expected ${PROTOCOL}` })
            return
          }
          if (body.materialDigest !== digest(body.materialText)) {
            json(res, 422, { protocol: PROTOCOL, code: 'E_MATERIAL_MISMATCH', error: 'material digest does not match materialText' })
            return
          }
          const existingId = requestIndex.get(body.requestId)
          if (existingId) {
            const existing = runs.get(existingId)!
            if (existing.payloadHash !== payloadHash(body)) {
              json(res, 409, { protocol: PROTOCOL, code: 'E_ID_CONFLICT', error: 'same requestId with a different payload' })
              return
            }
            const accepted: RunAccepted = {
              protocol: PROTOCOL,
              serviceRunId: existing.serviceRunId,
              requestId: existing.requestId,
              acceptedAt: existing.acceptedAt,
              executor: EXECUTOR,
            }
            json(res, 200, accepted)
            return
          }
          const serviceRunId = `svc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
          const acceptedAt = new Date().toISOString()
          const run: StoredRun = {
            protocol: PROTOCOL,
            serviceRunId,
            requestId: body.requestId,
            itemId: body.itemId,
            status: 'queued',
            steps: stepsFor(body.kind),
            acceptedAt,
            updatedAt: acceptedAt,
            executor: EXECUTOR,
            request: body,
            payloadHash: payloadHash(body),
            gate,
          }
          runs.set(serviceRunId, run)
          requestIndex.set(body.requestId, serviceRunId)
          save(run)
          log(JSON.stringify({ at: acceptedAt, type: 'accepted', serviceRunId, requestId: body.requestId, itemId: body.itemId }))
          const accepted: RunAccepted = { protocol: PROTOCOL, serviceRunId, requestId: body.requestId, acceptedAt, executor: EXECUTOR }
          json(res, 202, accepted)
          void execute(run)
          return
        }
        const guidanceMatch = /^\/v1\/runs\/([^/]+)\/guidance$/.exec(url.pathname)
        if (req.method === 'POST' && guidanceMatch) {
          const run = runs.get(decodeURIComponent(guidanceMatch[1]))
          if (!run) {
            json(res, 404, { protocol: PROTOCOL, code: 'E_RUN_NOT_FOUND', error: 'unknown serviceRunId' })
            return
          }
          const body = JSON.parse(await readBody(req)) as GuidanceRequest
          if (body.protocol !== PROTOCOL) {
            json(res, 400, { protocol: PROTOCOL, code: 'E_PROTOCOL', error: `expected ${PROTOCOL}` })
            return
          }
          const existing = run.guidanceRequests?.[body.requestId]
          if (existing) {
            if (existing.hash !== guidanceHash(body)) {
              json(res, 409, { protocol: PROTOCOL, code: 'E_ID_CONFLICT', error: 'same guidance requestId with a different payload' })
              return
            }
            json(res, 200, {
              ...existing.receipt,
              applied: run.guidance?.state === 'applied',
              state: run.guidance?.state,
              guidance: run.guidance,
            })
            return
          }
          if (body.itemId !== run.itemId) {
            const receipt = guidanceReceipt(run, body, {
              accepted: false,
              message: '目标事项与这次运行不一致，指导未投递。',
              code: 'E_TARGET_STALE',
            })
            json(res, 409, saveGuidanceReceipt(run, body, receipt))
            return
          }
          if (body.workerId !== GUIDANCE_WORKER_ID) {
            const receipt = guidanceReceipt(run, body, {
              accepted: false,
              message: '目标 Worker 不是本次筛选的影响排序 Worker，指导未投递。',
              code: 'E_TARGET_STALE',
            })
            json(res, 409, saveGuidanceReceipt(run, body, receipt))
            return
          }
          if (body.expectedVersion !== undefined && body.expectedVersion !== run.request.baseVersion) {
            const receipt = guidanceReceipt(run, body, {
              accepted: false,
              message: '你看到的版本已变化，指导未投递给旧运行。',
              code: 'E_TARGET_STALE',
            })
            json(res, 409, saveGuidanceReceipt(run, body, receipt))
            return
          }
          if (run.status !== 'running') {
            const receipt = guidanceReceipt(run, body, {
              accepted: false,
              message: '这次运行已经结束，指导未采用，也不会改动已有版本。',
              code: 'E_RUN_FINISHED',
            })
            json(res, 409, saveGuidanceReceipt(run, body, receipt))
            return
          }
          const guideIndex = run.steps.findIndex((step) => step.id === 'guide')
          if (guideIndex < 0 || run.steps[guideIndex]?.status === 'done') {
            const receipt = guidanceReceipt(run, body, {
              accepted: false,
              message: '这条指导到达时已过筛选时点，未采用，也不会生成新版本。',
              code: 'E_GUIDANCE_MISSED',
            })
            json(res, 409, saveGuidanceReceipt(run, body, receipt))
            return
          }
          if (run.guidance && (run.guidance.state === 'queued' || run.guidance.state === 'applied')) {
            const receipt = guidanceReceipt(run, body, {
              accepted: false,
              message: '这次运行已经接收了另一条指导，这条未采用。',
              code: 'E_GUIDANCE_MISSED',
            })
            json(res, 409, saveGuidanceReceipt(run, body, receipt))
            return
          }
          const incoming = parseConstraints(body.text, body.at, 'worker', GUIDANCE_WORKER_NAME).filter(
            (constraint) => constraint.kind !== 'note',
          )
          const selectionKinds = new Set(['limit', 'order', 'impactMin', 'category', 'split'])
          if (!incoming.some((constraint) => selectionKinds.has(constraint.kind))) {
            const receipt = guidanceReceipt(run, body, {
              accepted: false,
              message: '没有识别出会改变本次筛选的要求；可试「只交付 5 条」或「按影响排序」。',
              code: 'E_GUIDANCE_NOOP',
            })
            json(res, 422, saveGuidanceReceipt(run, body, receipt))
            return
          }
          const receivedAt = new Date().toISOString()
          run.guidance = {
            state: 'queued',
            workerId: GUIDANCE_WORKER_ID,
            workerName: GUIDANCE_WORKER_NAME,
            receivedAt,
            requestId: body.requestId,
            text: body.text,
            constraints: incoming,
          }
          const receipt = guidanceReceipt(run, body, {
            accepted: true,
            applied: false,
            message: '已收到；会在本次运行筛选前采用。',
            receivedAt,
            state: 'queued',
          })
          saveGuidanceReceipt(run, body, receipt)
          log(
            JSON.stringify({
              at: receivedAt,
              type: 'guidance_received',
              serviceRunId: run.serviceRunId,
              requestId: body.requestId,
              workerId: body.workerId,
              text: body.text,
            }),
          )
          json(res, 202, receipt)
          return
        }

        const runMatch = /^\/v1\/runs\/([^/]+)(\/release)?$/.exec(url.pathname)
        if (runMatch) {          const run = runs.get(decodeURIComponent(runMatch[1]))
          if (!run) {
            json(res, 404, { protocol: PROTOCOL, code: 'E_RUN_NOT_FOUND', error: 'unknown serviceRunId' })
            return
          }
          if (req.method === 'GET' && !runMatch[2]) {
            json(res, 200, view(run))
            return
          }
          if (req.method === 'POST' && runMatch[2]) {
            const release = gates.get(run.serviceRunId)
            if (!release) {
              json(res, 409, { protocol: PROTOCOL, code: 'E_NOT_GATED', error: 'run is not waiting at a gate' })
              return
            }
            run.releasedAt = new Date().toISOString()
            release()
            json(res, 200, { protocol: PROTOCOL, serviceRunId: run.serviceRunId, released: true })
            return
          }
        }
        if (req.method === 'POST' && url.pathname === '/v1/test/fault' && testMode) {
          const body = JSON.parse(await readBody(req)) as { step?: string; times?: number }
          faultStep = body.step ?? 'render'
          faultRemaining = body.times ?? 1
          json(res, 200, { protocol: PROTOCOL, faultStep, faultRemaining })
          return
        }
        json(res, 404, { protocol: PROTOCOL, code: 'E_NOT_FOUND', error: 'unknown endpoint' })
      } catch (error) {
        json(res, 500, {
          protocol: PROTOCOL,
          code: 'E_SERVICE',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  })

  load()
  loadArchives()
  const port = options.port ?? Number(process.env.SAP_S2_PORT ?? DEFAULT_SERVICE_PORT)
  const host = options.host ?? '127.0.0.1'
  return {
    server,
    port,
    runDir,
    close: () =>
      new Promise<void>((resolve) => {
        for (const release of gates.values()) release()
        gates.clear()
        server.close(() => resolve())
      }),
    listen: () =>
      new Promise<number>((resolve) => {
        server.listen(port, host, () => {
          const address = server.address()
          resolve(typeof address === 'object' && address ? address.port : port)
        })
      }),
  }
}

const isMain =
  typeof process !== 'undefined' &&
  /worker\.(mjs|js|cjs)$/.test(process.argv[1] ?? '')

if (isMain) {
  const service = createService({
    gate: process.env.SAP_S2_STEP_GATE === '1',
    testMode: process.env.SAP_S2_TEST === '1',
    guidanceMs: Number(process.env.SAP_S2_GUIDANCE_MS ?? 8000),
    runDir: process.env.SAP_S2_RUN_DIR,
    archiveDir: process.env.SAP_S2_ARCHIVE_DIR,
    log: (line) => {
      process.stdout.write(`${line}\n`)
    },
  })
  service.listen().then((port) => {
    process.stdout.write(
      `[s2-worker] listening on http://127.0.0.1:${port} · runs ${service.runDir} · gate=${process.env.SAP_S2_STEP_GATE === '1'} test=${process.env.SAP_S2_TEST === '1'}\n`,
    )
  })
  const shutdown = () => {
    void service.close().then(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
