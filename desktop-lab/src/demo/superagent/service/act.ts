/**
 * S5: browser-side client for the local Act adapter.
 *
 * The browser never sees the Act bearer credential; the trusted adapter process holds it and
 * exposes only these two loopback calls. Failures keep a code/status/transport flag so the store
 * can keep the input and retry with the same request identity.
 */
import type {
  ActDelivery,
  ActDispatchFacts,
  ActEffectSet,
  ActOperationFacts,
  ActReceipt,
} from '../types'

const TIMEOUT_SUBMIT_MS = 25_000
const TIMEOUT_READ_MS = 20_000

export interface ActHealth {
  ok: boolean
  detail: string
  stage: string
  stageReason: string
  externalAgent?: Pick<ActDelivery['agent'], 'provider' | 'model' | 'baseUrl'>
}

export interface ActClientTimeouts {
  submitMs?: number
  readMs?: number
}

export class ActRequestError extends Error {
  code: string
  status: number
  transport: boolean
  retryable: boolean

  constructor(input: {
    code: string
    message: string
    status?: number
    transport?: boolean
    retryable?: boolean
  }) {
    super(input.message)
    this.name = 'ActRequestError'
    this.code = input.code
    this.status = input.status ?? 0
    this.transport = input.transport ?? false
    this.retryable = input.retryable ?? this.transport
  }
}

export interface ActSubmitResult {
  status: number
  operation: ActOperationFacts
  dispatch: ActDispatchFacts
}

export interface ActReadResult {
  status: number
  operation: ActOperationFacts
}

export interface ActResultRead {
  status: number
  result: {
    state: 'ready' | 'pending' | 'missing' | 'unavailable'
    operationId: string
    deliveryId?: string
    source?: {
      kind: 'service-router'
      runNamespace: 'service'
      runId: string
      sessionId?: string
      assistantEntryId?: string
      modelProfileId?: string
      modelProfileVersion?: number
    }
    mediaType?: string
    encoding?: string
    body?: string
    digest?: string
    bytes?: number
    createdAt?: string
    code?: string
    message?: string
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function boundedString(value: unknown, label: string, max = 128): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new ActRequestError({ code: 'E_ACT_PROTOCOL', message: `Act response has an invalid ${label}`, transport: false, retryable: false })
  }
  return value
}

function receiptOf(value: unknown): ActReceipt {
  const record = asRecord(value)
  const state = record?.state
  if (state !== 'pending' && state !== 'applied' && state !== 'rejected' && state !== 'blocked') {
    throw new ActRequestError({ code: 'E_ACT_PROTOCOL', message: 'Act response has an invalid receipt state', retryable: false })
  }
  return {
    state,
    ...(typeof record?.code === 'string' ? { code: record.code } : {}),
    ...(typeof record?.completedAt === 'string' ? { completedAt: record.completedAt } : {}),
  }
}

function effectsOf(value: unknown): Record<string, ActEffectSet> {
  const record = asRecord(value) ?? {}
  const out: Record<string, ActEffectSet> = {}
  for (const [domain, raw] of Object.entries(record)) {
    const set = asRecord(raw)
    if (!set) continue
    const items = Array.isArray(set.items)
      ? set.items.flatMap((entry) => {
          const item = asRecord(entry)
          if (!item || typeof item.id !== 'string' || typeof item.state !== 'string') return []
          const evidence = asRecord(item.evidence)
          return [{
            id: item.id,
            goal: (item.goal === 'delivered' || item.goal === 'stopped' || item.goal === 'ready' || item.goal === 'adopted' ? item.goal : 'delivered') as ActEffectSet['items'][number]['goal'],
            target: (asRecord(item.target) ?? {}) as Record<string, unknown>,
            state: item.state,
            ...(evidence === null ? {} : {
              evidence: {
                sequence: Number(evidence.sequence ?? 0),
                producer: String(evidence.producer ?? ''),
                kind: String(evidence.kind ?? ''),
                artifactRef: String(evidence.artifactRef ?? ''),
                digest: String(evidence.digest ?? ''),
                observedAt: String(evidence.observedAt ?? ''),
                ...(typeof evidence.adoptedRevision === 'number' ? { adoptedRevision: evidence.adoptedRevision } : {}),
              },
            }),
          }]
        })
      : []
    out[domain] = {
      disposition: String(set.disposition ?? 'undetermined'),
      complete: set.complete === true,
      version: Number(set.version ?? 0),
      ...(typeof set.inventoryRef === 'string' ? { inventoryRef: set.inventoryRef } : {}),
      items,
    }
  }
  return out
}

function operationOf(value: unknown): ActOperationFacts {
  const operation = asRecord(value)
  if (!operation) throw new ActRequestError({ code: 'E_ACT_PROTOCOL', message: 'Act response has no operation', retryable: false })
  if (operation.schemaVersion !== 'pisa.operation.v2') {
    throw new ActRequestError({ code: 'E_ACT_PROTOCOL', message: 'Act operation schema is unknown', retryable: false })
  }
  return {
    operationId: boundedString(operation.operationId, 'operationId'),
    requestId: boundedString(operation.requestId, 'requestId'),
    spaceId: boundedString(operation.spaceId, 'spaceId'),
    kind: String(operation.kind ?? ''),
    target: operation.target,
    expected: operation.expected,
    receipt: receiptOf(operation.receipt),
    effect: String(operation.effect ?? 'not_started'),
    effects: effectsOf(operation.effects),
    ...('result' in operation ? { result: operation.result } : {}),
    ...('question' in operation ? { question: operation.question } : {}),
  }
}

function dispatchOf(value: unknown): ActDispatchFacts {
  const dispatch = asRecord(value) ?? {}
  return {
    ran: dispatch.ran === true,
    blocked: dispatch.blocked === true,
    timedOut: dispatch.timedOut === true,
    steps: Array.isArray(dispatch.steps) ? dispatch.steps.map((step) => String(step)) : [],
    ...(typeof dispatch.code === 'string' ? { code: dispatch.code } : {}),
    ...(typeof dispatch.message === 'string' ? { message: dispatch.message } : {}),
  }
}

export class ActClient {
  readonly baseUrl: string
  private readonly submitTimeoutMs: number
  private readonly readTimeoutMs: number

  constructor(baseUrl: string, timeouts: ActClientTimeouts = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.submitTimeoutMs = timeouts.submitMs ?? TIMEOUT_SUBMIT_MS
    this.readTimeoutMs = timeouts.readMs ?? TIMEOUT_READ_MS
  }

  async submitInput(input: { requestId: string; text: string; itemId?: string }): Promise<ActSubmitResult> {
    const body = await this.#request('/v1/act/inputs', {
      method: 'POST',
      body: JSON.stringify(input),
      timeoutMs: this.submitTimeoutMs,
    })
    const record = asRecord(body)
    if (record?.ok !== true) {
      throw new ActRequestError({ code: String(record?.code ?? 'E_ACT'), message: String(record?.message ?? 'Act 受理没有完成'), status: 0 })
    }
    const status = Number(record.httpStatus ?? record.status ?? 200)
    let operation: ActOperationFacts
    try {
      operation = operationOf(record.operation)
    } catch (error) {
      if (!(error instanceof ActRequestError)) throw error
      // The HTTP exchange succeeded but its receipt cannot be read. That proves neither an
      // acceptance nor a refusal; keep the status so the card can say so and retry the same
      // requestId instead of claiming an operation was never created.
      throw new ActRequestError({
        code: error.code,
        message: error.message,
        status: error.status || status,
        transport: false,
        retryable: true,
      })
    }
    return {
      status,
      operation,
      dispatch: dispatchOf(record.dispatch),
    }
  }

  async readOperation(operationId: string): Promise<ActReadResult> {
    const body = await this.#request(`/v1/act/operations/${encodeURIComponent(operationId)}`, {
      method: 'GET',
      timeoutMs: this.readTimeoutMs,
    })
    const record = asRecord(body)
    if (record?.ok !== true) {
      throw new ActRequestError({ code: String(record?.code ?? 'E_ACT'), message: String(record?.message ?? 'Act 查询没有完成'), status: 0 })
    }
    return { status: Number(record.httpStatus ?? record.status ?? 200), operation: operationOf(record.operation) }
  }

  /** Read the user-visible result; pending/missing/unavailable are normal, understandable states. */
  async readOperationResult(operationId: string): Promise<ActResultRead> {
    const body = await this.#request(`/v1/act/operations/${encodeURIComponent(operationId)}/result`, {
      method: 'GET',
      timeoutMs: this.readTimeoutMs,
    })
    const record = asRecord(body)
    if (record?.ok !== true) {
      throw new ActRequestError({ code: String(record?.code ?? 'E_ACT'), message: String(record?.message ?? 'Act 结果查询没有完成'), status: 0 })
    }
    const state = record.state
    if (state !== 'ready' && state !== 'pending' && state !== 'missing' && state !== 'unavailable') {
      throw new ActRequestError({ code: 'E_ACT_PROTOCOL', message: 'Act result has an unknown state', retryable: false })
    }
    const source = asRecord(record.source)
    return {
      status: Number(record.httpStatus ?? record.status ?? 200),
      result: {
        state,
        operationId: String(record.operationId ?? operationId),
        ...(typeof record.deliveryId === 'string' ? { deliveryId: record.deliveryId } : {}),
        ...(source === null ? {} : {
          source: {
            kind: 'service-router',
            runNamespace: 'service',
            runId: String(source.runId ?? ''),
            ...(typeof source.sessionId === 'string' ? { sessionId: source.sessionId } : {}),
            ...(typeof source.assistantEntryId === 'string' ? { assistantEntryId: source.assistantEntryId } : {}),
            ...(typeof source.modelProfileId === 'string' ? { modelProfileId: source.modelProfileId } : {}),
            ...(typeof source.modelProfileVersion === 'number' ? { modelProfileVersion: source.modelProfileVersion } : {}),
          },
        }),
        ...(typeof record.mediaType === 'string' ? { mediaType: record.mediaType } : {}),
        ...(typeof record.encoding === 'string' ? { encoding: record.encoding } : {}),
        ...(typeof record.body === 'string' ? { body: record.body } : {}),
        ...(typeof record.digest === 'string' ? { digest: record.digest } : {}),
        ...(typeof record.bytes === 'number' ? { bytes: record.bytes } : {}),
        ...(record.delivery !== null && typeof record.delivery === 'object' ? { delivery: record.delivery as ActDelivery } : {}),
        ...(typeof record.createdAt === 'string' ? { createdAt: record.createdAt } : {}),
        ...(typeof record.code === 'string' ? { code: record.code } : {}),
        ...(typeof record.message === 'string' ? { message: record.message } : {}),
      },
    }
  }

  async health(): Promise<ActHealth> {
    try {
      const body = await this.#request('/v1/act/health', { method: 'GET', timeoutMs: 4000 })
      const record = asRecord(body)
      const agent = asRecord(record?.agent)
      const stage = String(record?.stage ?? 'unknown')
      const stageReason = String(record?.stageReason ?? '')
      return {
        ok: record?.ok === true,
        detail: stage === 'executor-ready' ? 'Act 执行器就绪' : stageReason || 'Act 仅受理',
        stage,
        stageReason,
        ...(agent?.external === true ? {
          externalAgent: {
            provider: String(agent.provider || '外部提供方'),
            model: String(agent.model || '未报告模型'),
            baseUrl: String(agent.baseUrl || '未报告端点'),
          },
        } : {}),
      }
    } catch (error) {
      return { ok: false, detail: error instanceof ActRequestError ? error.message : String(error), stage: 'unreachable', stageReason: '' }
    }
  }

  async #request(path: string, init: { method: 'GET' | 'POST'; body?: string; timeoutMs: number }): Promise<unknown> {
    // The deadline covers the whole exchange, not only the wait for response headers. A receipt
    // is only usable once its body has arrived; a body that stalls or is cut off is a transport
    // failure and must stay retryable with the same request identity.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), init.timeoutMs)
    try {
      let response: Response
      try {
        response = await fetch(`${this.baseUrl}${path}`, {
          method: init.method,
          headers: init.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
          ...(init.body === undefined ? {} : { body: init.body }),
          signal: controller.signal,
        })
      } catch (error) {
        throw this.#transportFailure(error, controller.signal, false)
      }
      let text: string
      try {
        text = await response.text()
      } catch (error) {
        throw this.#transportFailure(error, controller.signal, true, response.status)
      }
      let body: unknown = null
      try {
        body = text === '' ? null : JSON.parse(text)
      } catch {
        throw new ActRequestError({ code: 'E_ACT_PROTOCOL', message: 'Act 本机服务返回了非 JSON 响应', status: response.status, retryable: false })
      }
      if (!response.ok) {
        const record = asRecord(body)
        throw new ActRequestError({
          code: String(record?.code ?? 'E_ACT_HTTP'),
          message: String(record?.message ?? `Act 本机服务返回 HTTP ${response.status}`),
          status: response.status,
          transport: false,
          retryable: response.status >= 500 || record?.retryable === true,
        })
      }
      return body
    } finally {
      clearTimeout(timer)
    }
  }

  /** Map a fetch/body failure; only our own deadline is a timeout, everything else is transport. */
  #transportFailure(error: unknown, signal: AbortSignal, duringBody: boolean, status = 0): ActRequestError {
    const name = (error as { name?: string } | null)?.name ?? ''
    if (signal.aborted || name === 'AbortError') {
      return new ActRequestError({
        code: 'E_ACT_TIMEOUT',
        message: duringBody ? 'Act 本机服务响应正文超时' : 'Act 本机服务响应超时',
        status,
        transport: true,
        retryable: true,
      })
    }
    return new ActRequestError({
      code: 'E_ACT_TRANSPORT',
      message: duringBody ? 'Act 本机服务回执正文没有传完' : '无法连接 Act 本机服务',
      status,
      transport: true,
      retryable: true,
    })
  }
}
