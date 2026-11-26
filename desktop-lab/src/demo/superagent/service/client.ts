import {
  DEFAULT_SERVICE_URL,
  PROTOCOL,
  type ArchivePayload,
  type ArchiveReceipt,
  type GuidanceReceipt,
  type GuidanceRequest,
  type HealthView,
  type RecoveredArchive,
  type RunAccepted,
  type RunRequest,
  type ServiceRunView,
} from './protocol'

export class ServiceRequestError extends Error {
  code: string
  status: number

  constructor(code: string, message: string, status = 0) {
    super(message)
    this.name = 'ServiceRequestError'
    this.code = code
    this.status = status
  }
}

async function fetchJson(url: string, init: RequestInit = {}, timeoutMs = 2500): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    const text = await response.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (!response.ok) {
      const record = (body ?? {}) as Record<string, unknown>
      throw new ServiceRequestError(
        typeof record.code === 'string' ? record.code : 'E_SERVICE_HTTP',
        typeof record.error === 'string' ? record.error : `service responded ${response.status}`,
        response.status,
      )
    }
    return body
  } catch (error) {
    if (error instanceof ServiceRequestError) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new ServiceRequestError('E_SERVICE_UNAVAILABLE', `无法连接本机 Worker：${message}`)
  } finally {
    clearTimeout(timer)
  }
}

export function normalizeServiceUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const trimmed = url.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  if (!/^https?:\/\//.test(trimmed)) return `http://${trimmed}`
  return trimmed
}

export class ServiceClient {
  readonly baseUrl: string

  constructor(baseUrl: string = DEFAULT_SERVICE_URL) {
    this.baseUrl = normalizeServiceUrl(baseUrl) ?? DEFAULT_SERVICE_URL
  }

  async health(timeoutMs = 1500): Promise<HealthView> {
    const body = (await fetchJson(`${this.baseUrl}/v1/health`, {}, timeoutMs)) as HealthView
    if (body.protocol !== PROTOCOL) throw new ServiceRequestError('E_PROTOCOL', 'health protocol mismatch')
    return body
  }

  async accept(request: RunRequest, timeoutMs = 4000): Promise<RunAccepted> {
    const body = (await fetchJson(
      `${this.baseUrl}/v1/runs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      },
      timeoutMs,
    )) as RunAccepted
    if (body.protocol !== PROTOCOL) throw new ServiceRequestError('E_PROTOCOL', 'accept protocol mismatch')
    return body
  }

  async run(serviceRunId: string, timeoutMs = 2500): Promise<ServiceRunView> {
    const body = (await fetchJson(
      `${this.baseUrl}/v1/runs/${encodeURIComponent(serviceRunId)}`,
      {},
      timeoutMs,
    )) as ServiceRunView
    if (body.protocol !== PROTOCOL) throw new ServiceRequestError('E_PROTOCOL', 'run protocol mismatch')
    return body
  }

  async release(serviceRunId: string): Promise<void> {
    await fetchJson(`${this.baseUrl}/v1/runs/${encodeURIComponent(serviceRunId)}/release`, { method: 'POST' }, 3000)
  }

  async guide(serviceRunId: string, request: GuidanceRequest): Promise<GuidanceReceipt> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4000)
    try {
      const response = await fetch(`${this.baseUrl}/v1/runs/${encodeURIComponent(serviceRunId)}/guidance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      })
      const body = (await response.json()) as GuidanceReceipt
      if (body.protocol !== PROTOCOL) throw new ServiceRequestError('E_PROTOCOL', 'guidance protocol mismatch', response.status)
      return body
    } catch (error) {
      if (error instanceof ServiceRequestError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ServiceRequestError('E_SERVICE_UNAVAILABLE', `无法连接本机 Worker：${message}`)
    } finally {
      clearTimeout(timer)
    }
  }

  async fault(step: string): Promise<void> {
    await fetchJson(
      `${this.baseUrl}/v1/test/fault`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ step, times: 1 }),
      },
      3000,
    )
  }

  async archive(itemId: string, payload: ArchivePayload, code?: string): Promise<ArchiveReceipt> {
    const body = (await fetchJson(
      `${this.baseUrl}/v1/items/${encodeURIComponent(itemId)}/archive`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, code }),
      },
      5000,
    )) as ArchiveReceipt
    if (body.protocol !== PROTOCOL) throw new ServiceRequestError('E_PROTOCOL', 'archive protocol mismatch')
    return body
  }

  async recover(code: string): Promise<RecoveredArchive> {
    const body = (await fetchJson(
      `${this.baseUrl}/v1/recover`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      },
      5000,
    )) as RecoveredArchive
    if (body.protocol !== PROTOCOL) throw new ServiceRequestError('E_PROTOCOL', 'recovery protocol mismatch')
    return body
  }
}
