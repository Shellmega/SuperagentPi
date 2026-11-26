#!/usr/bin/env node
/**
 * Act-backed local service for the workbench (S5).
 *
 * The browser never holds an Act credential. This trusted local process:
 *
 *   - owns the Act API v2 credential in memory,
 *   - opens an independent local data directory (`SAP_ACT_DATA`, default `.act/`),
 *   - starts the real Act API (`startApiService` composition from
 *     `Act/impl/packages/api-v2/main.ts`) on loopback,
 *   - starts one live service-Router child against a local script model so submitted
 *     requests can actually move from accepted to settled in this demo,
 *   - exposes a small `/v1/act/*` proxy for the browser and keeps an attempt journal.
 *
 * It does not change the frozen Act contract. The adapter is transport only.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { acquireActDataOwner } from './act-data-owner.mjs'
import { SystemClock } from '../../Act/impl/packages/contracts/clock.ts'
import { openDatabase } from '../../Act/impl/packages/contracts/sql/migrate.ts'
import { ControlHost } from '../../Act/impl/packages/control-v2/host.ts'
import { F1C_ROUTER_TOOLS } from '../../Act/impl/packages/control-v2/host.ts'
import { PowerShellIdentity } from '../../Act/impl/packages/runner-v2/identity.ts'
import { startApiServer } from '../../Act/impl/packages/api-v2/server.ts'
import { ApiClient, ApiClientError } from '../../Act/impl/packages/api-v2/client.ts'
import {
  CLI_POLICY_SCHEMA_PATH,
  CLI_SPACE,
  cliApiConfig,
  cliCredentials,
} from '../../Act/impl/tests/helpers/cli-api-fixture.ts'
import { f1bFixture } from '../../Act/impl/tests/helpers/f1b-fixture.ts'
import { analyzeInput } from '../src/demo/superagent/engine.ts'
import { AGENT_PROMPT_VERSION, agentLabel, materialLines, normalizeMaterial, readAgentConfig, segmentMaterial } from '../src/demo/superagent/agent-bridge.ts'

const lab = fileURLToPath(new URL('../', import.meta.url))
const dataRoot = path.resolve(process.env.SAP_ACT_DATA ?? path.join(lab, '.act'))
const dbDir = path.join(dataRoot, 'db')
const dbFile = path.join(dbDir, 'fixture-v10.sqlite')
const hostRoot = path.join(dbDir, 'host-root')
const identityDir = path.join(dataRoot, 'identity')
const modelDir = path.join(dataRoot, 'model')
const logDir = path.join(dataRoot, 'logs')
const journalFile = path.join(dataRoot, 'submissions.jsonl')
const agentDir = path.join(dataRoot, 'agent')
const draftDir = path.join(agentDir, 'drafts')
const pendingDir = path.join(agentDir, 'pending')
const deliveryDir = path.join(dataRoot, 'deliveries')
const AGENT = readAgentConfig(process.env)
const AGENT_EXTERNAL = AGENT.enabled && !/^http:\/\/127\.0\.0\.1(?::\d+)?\//.test(AGENT.baseUrl) && !/^http:\/\/\[::1\](?::\d+)?\//.test(AGENT.baseUrl)
let actResultReader = null
const publicPort = Number(process.env.SAP_ACT_PORT ?? 8899)
const READY_FILE = argValue('--ready-file')
const SHUTDOWN_FILE = argValue('--shutdown-file')
const ACTOR_ID = 'u1'
const MODEL_ID = 'mock-router'
const MODEL_VERSION = 1
const POLICY_VERSION = 1
const SCOPE_VERSION = 1
const MAX_TEXT = 8000
// The workbench talks to one durable chat activity. A restarted service replaces the Router on that
// activity at a new owner epoch instead of claiming the old run id again.
const SERVICE_ACTIVITY_ID = 'act-chat-f1b'
const SERVICE_RUN_PREFIX = 'svc-act'
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const startedAt = new Date().toISOString()
const TEST_MODE = process.env.SAP_ACT_TEST === '1' || process.argv.includes('--test-mode')
const realStart = Date.now()
// The reviewed fixture is dated 2026-11-03 and its service activity deadline is three days
// later. Use an offset clock that starts at that fixture time and advances with real time, so
// policy/deadline checks pass while timestamps stay in the fixture's window.
const clock = {
  now: () => Date.parse('2026-11-03T03:30:00.000Z') + (Date.now() - realStart),
  sleep: (ms, signal) => new SystemClock().sleep(ms, signal),
}

let dataOwner
try {
  dataOwner = acquireActDataOwner(dataRoot)
} catch (error) {
  process.stderr.write(`[s6-act] ${String(error?.message ?? error)}\n`)
  process.exit(1)
}
// Recovery and fixture bootstrap may modify old run facts. Hold ownership across
// both, the serving lifetime and shutdown; the OS releases it on a hard exit.
process.once('exit', () => dataOwner.close())

for (const dir of [dbDir, identityDir, modelDir, logDir, agentDir, draftDir, pendingDir, deliveryDir]) fs.mkdirSync(dir, { recursive: true })
fs.appendFileSync(journalFile, Buffer.alloc(0))

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? path.resolve(process.argv[index + 1] ?? '') : undefined
}

function log(line) {
  const text = `[s6-act] ${line}\n`
  fs.appendFileSync(path.join(logDir, 'act.stdout.log'), text, 'utf8')
  process.stdout.write(text)
}

function json(res, status, body) {
  const text = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(text.length),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/* --------------------------------------------------------------- delivery store ---- */

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function writeJsonAtomic(file, value) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  fs.renameSync(temp, file)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function draftPath(textHash) {
  return path.join(draftDir, `${textHash}.json`)
}

function pendingPath(operationId) {
  return path.join(pendingDir, `${encodeURIComponent(operationId)}.json`)
}

function deliveryPath(operationId) {
  return path.join(deliveryDir, `${encodeURIComponent(operationId)}.json`)
}

function readDraft(textHash) {
  return readJson(draftPath(textHash))
}

/** Reuse the exact verified reply for the same submitted material (retry/restart). */
async function ensureAgentDraft(text) {
  const material = normalizeMaterial(text)
  const textHash = sha256(material)
  const cached = readDraft(textHash)
  if (cached !== null && typeof cached.body === 'string') return { ...cached, cacheHit: true }
  const result = await segmentMaterial(text, AGENT)
  const draft = {
    schemaVersion: 'workbench.act.agent-draft.v1',
    textHash,
    material,
    bytes: result.bytes,
    lineCount: materialLines(material).length,
    agent: { ...result.agent, promptVersion: result.promptVersion, external: AGENT_EXTERNAL },
    output: result.output,
    verification: result.verification,
    body: result.body,
    attempts: result.attempts,
    usage: result.usage,
    modelCalls: result.modelCalls,
    parseError: result.parseError,
    createdAt: new Date().toISOString(),
    cacheHit: false,
  }
  writeJsonAtomic(draftPath(textHash), draft)
  log(`agent draft ${textHash.slice(0, 12)} · ${draft.verification.findings.length} findings · ${draft.verification.fragmentsVerified}/${draft.verification.fragmentsTotal} citations · ${draft.modelCalls} model call(s)`)
  return draft
}

function publicDelivery(seal) {
  return {
    schemaVersion: seal.schemaVersion,
    deliveryId: seal.deliveryId,
    operationId: seal.operationId,
    requestId: seal.requestId,
    itemId: seal.itemId,
    material: seal.material,
    agent: seal.agent,
    findings: seal.findings,
    ignored: seal.ignored,
    verification: seal.verification,
    body: seal.body,
    source: seal.source,
    act: seal.act,
    sealedAt: seal.sealedAt,
    matchedBy: seal.matchedBy,
  }
}

/**
 * Seal the verified draft to this operation and its real Act source run. The
 * body returned by Act is checked byte-for-byte against the draft that was
 * verified before sealing; a mismatch is kept visible instead of hidden.
 */
async function sealOperation(operationId, knownResult = null) {
  const file = deliveryPath(operationId)
  const existing = readJson(file)
  if (existing !== null) return existing
  let result = knownResult
  if (result === null) {
    if (actResultReader === null) return null
    try {
      const read = await actResultReader.readOperationResult(operationId)
      if (read.status !== 200 || read.result?.state !== 'ready') return null
      result = read.result
    } catch (error) {
      log(`seal read failed for ${operationId}: ${String(error?.message ?? error)}`)
      return null
    }
  }
  if (result?.state !== 'ready' || typeof result.body !== 'string') return null
  const bodyHash = sha256(result.body)
  const pending = readJson(pendingPath(operationId))
  // Content-addressed drafts may be reused, but they cannot identify a request or operation.
  if (!pending || pending.operationId !== operationId || pending.requestId !== result.operation?.requestId) return null
  const draft = readDraft(pending.textHash)
  if (draft === null) {
    log(`no verified draft found for operation ${operationId}; result stays unsealed`)
    return null
  }
  const submitted = typeof pending?.text === 'string' ? pending.text : draft.material
  const source = result.source ?? null
  const seal = {
    schemaVersion: 'workbench.act.delivery.v1',
    deliveryId: `dlv-${operationId}`,
    operationId,
    requestId: pending?.requestId ?? null,
    itemId: pending?.itemId ?? null,
    material: {
      submitted,
      normalized: draft.material,
      textHash: draft.textHash,
      bytes: Buffer.byteLength(draft.material, 'utf8'),
      lineCount: materialLines(draft.material).length,
      lines: materialLines(draft.material).map((text, index) => ({ number: index + 1, text })),
    },
    agent: draft.agent,
    findings: draft.verification.findings,
    ignored: draft.verification.ignored,
    verification: {
      ...draft.verification,
      bodyMatchesDraft: draft.body === result.body,
      bodyDigestMatches: typeof result.digest === 'string' ? result.digest.toLowerCase() === bodyHash : null,
    },
    body: {
      markdown: result.body,
      bytes: Buffer.byteLength(result.body, 'utf8'),
      sha256: bodyHash,
    },
    act: {
      bodyDigest: typeof result.digest === 'string' ? result.digest : null,
      bodyBytes: typeof result.bytes === 'number' ? result.bytes : null,
      deliveryId: result.deliveryId ?? null,
      source,
    },
    source,
    sealedAt: new Date().toISOString(),
    matchedBy: 'pending',
    draftCreatedAt: draft.createdAt,
  }
  writeJsonAtomic(file, seal)
  log(`sealed operation ${operationId} · source run ${source?.runId ?? '(none)'} · ${seal.verification.fragmentsVerified}/${seal.verification.fragmentsTotal} citations · bodyMatches=${seal.verification.bodyMatchesDraft}`)
  return seal
}

/* ------------------------------------------------------------------ model endpoint ---- */

/** Minimal OpenAI-compatible streaming endpoint; uses the configured agent when enabled. */
function startScriptModel() {
  let served = 0
  const server = http.createServer((req, res) => {
    void (async () => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
        json(res, 200, { ok: true, service: 'workbench-script-model', served })
        return
      }
      if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
        json(res, 400, { error: { code: 'E_VALIDATION', message: 'unsupported model route' } })
        return
      }
      let body
      try {
        body = JSON.parse(await readBody(req, 4 * 1024 * 1024))
      } catch {
        json(res, 400, { error: { code: 'E_VALIDATION', message: 'invalid JSON' } })
        return
      }
      if (body.stream !== true) {
        json(res, 400, { error: { code: 'E_VALIDATION', message: 'stream=true required' } })
        return
      }
      const messages = Array.isArray(body.messages) ? body.messages : []
      const lastUser = [...messages].reverse().find((message) => message?.role === 'user')
      const text = contentText(lastUser?.content).trim()
      const reply = AGENT.enabled ? (await ensureAgentDraft(text)).body : feedbackBody(text)
      served += 1
      const id = `chatcmpl-${randomUUID()}`
      const created = Math.floor(Date.now() / 1000)
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const head = reply.slice(0, Math.max(1, Math.ceil(reply.length / 2)))
      const tail = reply.slice(head.length)
      const frames = [
        { choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: head }, finish_reason: null }] },
        ...(tail === '' ? [] : [{ choices: [{ index: 0, delta: { content: tail }, finish_reason: null }] }]),
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]
      if (body.stream_options?.include_usage === true) {
        frames.push({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } })
      }
      for (const frame of frames) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: MODEL_ID, ...frame })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })().catch((error) => {
      if (!res.headersSent) json(res, 500, { error: { code: 'E_INTERNAL', message: String(error?.message ?? error) } })
      else res.end()
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        served: () => served,
        close: () => new Promise((done, fail) => server.close((error) => (error ? fail(error) : done()))),
      })
    })
  })
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (part !== null && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
    .join('\n')
}

/**
 * Real local task execution: reuse the workbench feedback engine to turn the user's material into
 * a Markdown report with source line citations. This is the actual output of this turn; it is not
 * an echo of the request and it never reads earlier turns.
 */
function feedbackBody(text) {
  const analysis = analyzeInput(text, new Date().toISOString())
  const findings = [...analysis.findings].sort((a, b) => b.impact - a.impact || a.order - b.order)
  if (findings.length === 0) {
    return `# 需求处理结果\n\n已收到你的需求，但本机反馈整理引擎没有从材料中识别出「现象 + 影响」条目。\n\n请把要整理的反馈原文贴进来（每行一条，或一段一段），我会按原文行号给出引用。\n`
  }
  const lines = [
    '# 试用反馈改进清单',
    '',
    `- 输入摘要：${analysis.receipt.digest}`,
    `- 原文条目：${analysis.receipt.entries} 条；合并后 ${findings.length} 条；引用回查 ${analysis.selfCheck.quotesOk}/${analysis.selfCheck.quotesChecked} ${analysis.selfCheck.quotesOk === analysis.selfCheck.quotesChecked ? '通过' : '，未全部通过'}`,
    `- 执行来源：Act service-Router · 本机反馈整理引擎（rule-table-v1，非真实模型）`,
    '',
  ]
  findings.forEach((finding, index) => {
    lines.push(`## ${index + 1}. [${finding.category} · 影响 ${finding.impact}] ${finding.problem}`)
    lines.push(`- 建议：${finding.action}`)
    for (const evidence of finding.evidence) {
      lines.push(`- 原文第 ${evidence.line} 行：「${evidence.quote}」`)
    }
    lines.push('')
  })
  return lines.join('\n')
}

function executorPorts() {
  return {
    authenticate: () => ({ kind: 'human', id: 'system:s5-act-host' }),
    authorize: () => ({ allowed: true, scopeVersion: SCOPE_VERSION }),
    authorizeProducer: () => ({ allowed: true, scopeVersion: SCOPE_VERSION }),
  }
}

function serviceStartInput(runId, ownerEpoch) {
  return {
    protocol: 'pisa.runner.v2',
    runNamespace: 'service',
    runId,
    spaceId: CLI_SPACE,
    role: 'router',
    modelProfileId: MODEL_ID,
    modelProfileVersion: MODEL_VERSION,
    historyMode: 'fresh',
    expected: { policyVersion: POLICY_VERSION, scopeVersion: SCOPE_VERSION },
    binding: { kind: 'service', activityId: SERVICE_ACTIVITY_ID, ownerEpoch, activityKind: 'router_chat' },
    budgetBinding: { kind: 'service', activityId: SERVICE_ACTIVITY_ID },
    tools: [...F1C_ROUTER_TOOLS],
  }
}

/* -------------------------------------------------------------------- adapter ---- */

async function main() {
  let model
  let host
  let api
  let db
  let adapter
  let serviceRunId = null
  let serviceActivityEpoch = null
  let serviceRestart = null
  let stopping = false
  let stage = 'starting'
  let stageReason = null
  const journal = []

  // One-time bootstrap on the reviewed v10 fixture; later starts reopen the same bytes.
  if (!fs.existsSync(dbFile)) {
    const fixture = f1bFixture(dbDir)
    db = fixture.db
    log(`bootstrapped fixture database ${dbFile}`)
  } else {
    db = openDatabase(dbFile)
    log(`reopened fixture database ${dbFile}`)
  }
  model = await startScriptModel()
  host = await ControlHost.create({
    db,
    clock,
    rootDir: hostRoot,
    upstreamBaseUrl: model.baseUrl,
    policySchemaPath: CLI_POLICY_SCHEMA_PATH,
    ports: executorPorts(),
    identity: new PowerShellIdentity(identityDir),
    workbenchTurns: true,
    childEntryPath: fileURLToPath(new URL('../../Act/impl/packages/control-v2/child-entry-workbench.ts', import.meta.url)),
    slots: { worker: 4, router: 1 },
  })
  if (!host.e010.systemReadScope()) throw new Error('ControlHost was composed without the trusted system-read capability')
  try {
    await host.recover()
  } catch (error) {
    log(`recover skipped: ${String(error?.message ?? error)}`)
  }
  const credentials = cliCredentials()
  api = await startApiServer({
    host,
    clock,
    port: 0,
    api: cliApiConfig(credentials.credentials),
    dispatchTimeoutMs: 15_000,
    resultDir: hostRoot,
  })
  const client = new ApiClient({ baseUrl: api.baseUrl, token: credentials.tokens.primary, timeoutMs: 125_000 })
  actResultReader = client
  stage = 'accepted-only'
  try {
    // A restart keeps the durable activity but never the run: recover() has just reconciled the
    // previous child to `stopped`, and prepareServiceRestart() advances the activity owner epoch.
    // The replacement then registers a *new* run id at that epoch, so the same data directory can
    // execute new tasks instead of failing with "Service run id is already registered".
    serviceRestart = host.host.prepareServiceRestart(SERVICE_ACTIVITY_ID)
    serviceActivityEpoch = serviceRestart.ownerEpoch
    serviceRunId = `${SERVICE_RUN_PREFIX}-${startedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`
    await host.host.start(serviceStartInput(serviceRunId, serviceActivityEpoch))
    await host.host.awaitStarted({ runNamespace: 'service', runId: serviceRunId })
    stage = 'executor-ready'
    log(`service router ready run=${serviceRunId} activity=${SERVICE_ACTIVITY_ID} epoch=${serviceActivityEpoch}`
      + ` replaced=${serviceRestart.replaced} previousRuns=${serviceRestart.runs}`)
  } catch (error) {
    serviceRunId = null
    stageReason = String(error?.message ?? error)
    log(`service router unavailable; accepting only: ${stageReason}`)
  }

  const adapterState = { fault: 'off' }
  adapter = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void (async () => {
        const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
        const requestHost = String(req.headers.host ?? '').toLowerCase()
        const hostOk = requestHost === `127.0.0.1:${publicPort}` || requestHost === `localhost:${publicPort}`
          || requestHost === '127.0.0.1' || requestHost === 'localhost'
        const originOk = requestOrigin === ''
          ? TEST_MODE
          : requestOrigin === 'null'
            || requestOrigin === 'file://'
            || requestOrigin === `http://127.0.0.1:${publicPort}`
            || requestOrigin === `http://localhost:${publicPort}`
        if (!hostOk || !originOk) {
          log(`forbidden host=${requestHost} origin=${requestOrigin || '(none)'}`)
          res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: false, code: 'E_FORBIDDEN', message: 'Host/Origin is not allowed by the normal Act adapter' }))
          return
        }
        // The origin allowlist above is the access decision; ACAO is only the browser handshake.
        res.setHeader('access-control-allow-origin', '*')
        res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS')
        res.setHeader('access-control-allow-headers', 'content-type')
        res.setHeader('vary', 'Origin')
        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method === 'GET' && url.pathname === '/v1/act/health') {
          json(res, 200, {
            ok: true,
            schemaVersion: 'workbench.act.adapter.v1',
            executor: {
              kind: 'act-api-v2',
              service: 'Act/impl/packages/api-v2/main.ts',
              model: `${MODEL_ID}/${MODEL_VERSION}`,
              actModelProfile: `${MODEL_ID}/${MODEL_VERSION}`,
              modelKind: AGENT.enabled ? 'configured-agent' : 'workbench-script-model',
              spaceId: CLI_SPACE,
              actorId: ACTOR_ID,
              serviceRunId,
              serviceActivityId: SERVICE_ACTIVITY_ID,
              serviceActivityEpoch,
              serviceReplaced: serviceRestart?.replaced ?? null,
              serviceRunCount: serviceRestart?.runs ?? null,
            },
            agent: {
              enabled: AGENT.enabled,
              provider: AGENT.provider,
              model: AGENT.model,
              label: agentLabel(AGENT),
              baseUrl: AGENT.baseUrl,
              external: AGENT_EXTERNAL,
              promptVersion: AGENT_PROMPT_VERSION,
            },
            stage,
            stageReason,
            testMode: TEST_MODE,
            dataDir: dataRoot,
            startedAt,
            servedModelRequests: model.served(),
          })
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/act/journal') {
          if (!TEST_MODE) {
            json(res, 404, { ok: false, code: 'E_NOT_FOUND', message: 'debug route is only available in test mode' })
            return
          }
          json(res, 200, { ok: true, entries: journal })
          return
        }
        if (req.method === 'POST' && url.pathname === '/__fault') {
          if (!TEST_MODE) {
            json(res, 404, { ok: false, code: 'E_NOT_FOUND', message: 'fault injection is only available in test mode' })
            return
          }
          const body = JSON.parse(await readBody(req))
          adapterState.fault = body?.mode === 'drop-after-submit' ? 'drop-after-submit' : 'off'
          json(res, 200, { mode: adapterState.fault })
          return
        }
        if (req.method === 'POST' && url.pathname === '/__auth-probe') {
          if (!TEST_MODE) {
            json(res, 404, { ok: false, code: 'E_NOT_FOUND', message: 'auth probe is only available in test mode' })
            return
          }
          const body = JSON.parse(await readBody(req))
          const operationId = typeof body?.operationId === 'string' ? body.operationId : ''
          if (!operationId || operationId.length > 128) {
            json(res, 400, { ok: false, code: 'E_VALIDATION', message: 'operationId is required' })
            return
          }
          const probe = async (token) => {
            const headers = token ? { authorization: `Bearer ${token}` } : {}
            try {
              const response = await fetch(`${api.baseUrl}/v1/operations/${encodeURIComponent(operationId)}/result`, { headers })
              return response.status
            } catch {
              return 0
            }
          }
          json(res, 200, {
            ok: true,
            otherActor: await probe(credentials.tokens.otherActor),
            otherSpace: await probe(credentials.tokens.otherSpace),
            anonymous: await probe(''),
          })
          return
        }
        if (req.method === 'POST' && url.pathname === '/v1/act/inputs') {
          let body
          try {
            body = JSON.parse(await readBody(req))
          } catch {
            json(res, 400, { ok: false, code: 'E_VALIDATION', message: 'invalid JSON body' })
            return
          }
          const requestId = typeof body?.requestId === 'string' ? body.requestId : ''
          const text = typeof body?.text === 'string' ? body.text.trim() : ''
          const itemId = typeof body?.itemId === 'string' ? body.itemId : undefined
          if (!REQUEST_ID_RE.test(requestId) || text.length === 0 || text.length > MAX_TEXT) {
            json(res, 400, { ok: false, code: 'E_VALIDATION', message: 'requestId/text are outside their bounds' })
            return
          }
          const input = {
            schemaVersion: 'pisa.input.v2',
            kind: 'message',
            requestId,
            spaceId: CLI_SPACE,
            text,
            attachmentRefs: [],
            mode: 'append',
            target: { kind: 'router' },
            expected: { policyVersion: POLICY_VERSION, scopeVersion: SCOPE_VERSION },
          }
          try {
            const result = await client.submitInput(input)
            const entry = {
              at: new Date().toISOString(),
              requestId,
              itemId: itemId ?? null,
              operationId: result.operation.operationId,
              httpStatus: result.status,
              receipt: result.operation.receipt,
              effect: result.operation.effect,
              dispatch: { ran: result.dispatch.ran, blocked: result.dispatch.blocked, timedOut: result.dispatch.timedOut },
            }
            journal.push(entry)
            fs.appendFileSync(journalFile, JSON.stringify(entry) + '\n', 'utf8')
            if (AGENT.enabled) {
              const identityFile = pendingPath(entry.operationId)
              if (!fs.existsSync(identityFile)) writeJsonAtomic(identityFile, {
                schemaVersion: 'workbench.act.agent-pending.v1',
                operationId: entry.operationId,
                requestId,
                itemId: itemId ?? null,
                text,
                textHash: sha256(normalizeMaterial(text)),
                createdAt: new Date().toISOString(),
              })
              try {
                await sealOperation(entry.operationId)
              } catch (error) {
                log(`seal after submit failed for ${entry.operationId}: ${String(error?.message ?? error)}`)
              }
            }
            if (adapterState.fault === 'drop-after-submit') {
              log(`dropping receipt for request=${requestId} operation=${entry.operationId}`)
              req.socket.destroy()
              return
            }
            json(res, result.status, { ok: true, requestId, operationId: entry.operationId, operation: result.operation, dispatch: result.dispatch })
          } catch (error) {
            const status = error instanceof ApiClientError ? error.status : 0
            const code = error?.code ?? 'E_ACT'
            const message = error?.message ?? String(error)
            json(res, status >= 400 ? status : 503, { ok: false, code, message, retryable: true, requestId })
          }
          return
        }
        if (req.method === 'GET' && url.pathname.startsWith('/v1/act/operations/') && url.pathname.endsWith('/result')) {
          const operationId = decodeURIComponent(url.pathname.slice('/v1/act/operations/'.length, -'/result'.length))
          if (!operationId || operationId.includes('/') || operationId.length > 128) {
            json(res, 400, { ok: false, code: 'E_VALIDATION', message: 'operationId is outside its bounds' })
            return
          }
          try {
            const result = await client.readOperationResult(operationId)
            const payload = { ...result.result }
            let seal = readJson(deliveryPath(operationId))
            if (seal === null && result.result?.state === 'ready') {
              try {
                seal = await sealOperation(operationId, result.result)
              } catch (error) {
                log(`seal on result read failed for ${operationId}: ${String(error?.message ?? error)}`)
              }
            }
            if (seal !== null) {
              payload.deliveryId = seal.deliveryId
              payload.delivery = publicDelivery(seal)
              if (seal.verification?.bodyMatchesDraft === true && typeof seal.body?.markdown === 'string') {
                // Display and download read the same sealed delivery bytes.
                payload.body = seal.body.markdown
                payload.digest = seal.body.sha256
                payload.bytes = seal.body.bytes
              }
            } else if (AGENT.enabled && payload.state === 'missing') {
              // Act has settled but its delivery result can lag the page's first read. The
              // pending record proves this operation expects an agent body; keep the page
              // polling instead of declaring a terminal "missing" too early.
              const pending = readJson(pendingPath(operationId))
              const age = pending === null ? Number.NaN : Date.now() - Date.parse(pending.createdAt)
              if (Number.isFinite(age) && age >= 0 && age < 60_000) {
                payload.state = 'pending'
                payload.code = 'E_RESULT_PENDING'
                payload.message = 'Act 已结算，语义正文仍在写入；请稍后再读。'
              }
            }
            json(res, result.status, { ok: true, ...payload })
          } catch (error) {
            const status = error instanceof ApiClientError ? error.status : 0
            json(res, status >= 400 ? status : 503, { ok: false, code: error?.code ?? 'E_ACT', message: error?.message ?? String(error) })
          }
          return
        }
        if (req.method === 'GET' && url.pathname.startsWith('/v1/act/operations/')) {
          const operationId = decodeURIComponent(url.pathname.slice('/v1/act/operations/'.length))
          if (!operationId || operationId.includes('/') || operationId.length > 128) {
            json(res, 400, { ok: false, code: 'E_VALIDATION', message: 'operationId is outside its bounds' })
            return
          }
          try {
            const result = await client.readOperation(operationId)
            json(res, 200, { ok: true, operationId, operation: result.operation, httpStatus: result.status })
          } catch (error) {
            const status = error instanceof ApiClientError ? error.status : 0
            json(res, status >= 400 ? status : 503, { ok: false, code: error?.code ?? 'E_ACT', message: error?.message ?? String(error) })
          }
          return
        }
        json(res, 404, { ok: false, code: 'E_NOT_FOUND', message: 'unknown adapter route' })
      })().catch((error) => {
        if (!res.headersSent) json(res, 500, { ok: false, code: 'E_INTERNAL', message: String(error?.message ?? error) })
        else res.end()
      })
    })
    server.once('error', reject)
    server.listen(publicPort, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })

  const baseUrl = `http://127.0.0.1:${adapter.port}`
  log(`adapter listening ${baseUrl} · data ${dataRoot} · stage ${stage}`)
  if (AGENT.enabled) log(`semantic agent ${agentLabel(AGENT)} · prompt ${AGENT_PROMPT_VERSION} · external=${AGENT_EXTERNAL}`)
  else log('semantic agent disabled; deterministic script model only')
  if (READY_FILE !== undefined) {
    fs.writeFileSync(READY_FILE, JSON.stringify({
      schemaVersion: 'workbench.act.ready.v1',
      event: 'ready',
      baseUrl,
      port: adapter.port,
      spaceId: CLI_SPACE,
      actorId: ACTOR_ID,
      model: `${MODEL_ID}/${MODEL_VERSION}`,
      actModelProfile: `${MODEL_ID}/${MODEL_VERSION}`,
      modelKind: AGENT.enabled ? 'configured-agent' : 'workbench-script-model',
      agent: {
        enabled: AGENT.enabled,
        provider: AGENT.provider,
        model: AGENT.model,
        label: agentLabel(AGENT),
        baseUrl: AGENT.baseUrl,
        external: AGENT_EXTERNAL,
        promptVersion: AGENT_PROMPT_VERSION,
      },
      executor: 'act-api-v2',
      serviceRunId,
      serviceActivityId: SERVICE_ACTIVITY_ID,
      serviceActivityEpoch,
      serviceReplaced: serviceRestart?.replaced ?? null,
      serviceRunCount: serviceRestart?.runs ?? null,
      stage,
      stageReason,
      testMode: TEST_MODE,
      dataDir: dataRoot,
      startedAt,
    }, null, 2) + '\n', 'utf8')
  }

  const stop = async (reason) => {
    if (stopping) return
    stopping = true
    log(`stopping (${reason})`)
    try { await new Promise((resolve) => adapter.server.close(() => resolve())) } catch { /* already closed */ }
    if (serviceRunId !== null) {
      try { await host.host.stop({ runNamespace: 'service', runId: serviceRunId }) } catch (error) { log(`service stop: ${String(error?.message ?? error)}`) }
    }
    try { await api.close() } catch (error) { log(`api close: ${String(error?.message ?? error)}`) }
    try { await host.dispose() } catch (error) { log(`host dispose: ${String(error?.message ?? error)}`) }
    try { await model.close() } catch (error) { log(`model close: ${String(error?.message ?? error)}`) }
    try { db.close() } catch (error) { log(`db close: ${String(error?.message ?? error)}`) }
    process.exit(reason === 'error' ? 1 : 0)
  }
  process.on('SIGTERM', () => void stop('sigterm'))
  process.on('SIGINT', () => void stop('sigint'))
  if (SHUTDOWN_FILE !== undefined) {
    const timer = setInterval(() => {
      if (fs.existsSync(SHUTDOWN_FILE)) {
        clearInterval(timer)
        void stop('shutdown-file')
      }
    }, 100)
    timer.unref()
  }
}

main().catch((error) => {
  log(`fatal: ${String(error?.stack ?? error)}`)
  process.exit(1)
})
