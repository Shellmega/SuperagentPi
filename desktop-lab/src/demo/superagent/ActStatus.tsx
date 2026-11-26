import { useEffect, useMemo, useState } from 'react'
import { CheckCircleIcon, CloudArrowUpIcon, WarningCircleIcon } from '@phosphor-icons/react'
import { actView } from './act-view'
import { CitationLocator } from './CitationLocator'
import { scanCitations } from './citation-locate'
import { scanSealedCitations } from './sealed-citation-locate'
import { DeliveryReview } from './DeliveryReview'
import type { RunRecord, WorkItem } from './types'

/**
 * S5: show the facts Act actually returns for one submission. See `act-view.ts` for the wording.
 * S7: each citation in the result can open the material submitted for this item, jump to the
 * cited line and mark the quoted fragment. The sealed body and the download path stay untouched.
 */
export function ActStatus({
  item,
  run,
  onRetry,
  retrying,
  failing,
  testId = 'act-status',
}: {
  item: WorkItem | undefined
  run: RunRecord | undefined
  onRetry: () => void
  retrying: boolean
  failing?: string
  testId?: string
}) {
  const view = actView(item, run)
  const [seal, setSeal] = useState<{ body: string; sha256: string; bytes: number; matches: boolean } | null>(null)
  const [downloaded, setDownloaded] = useState(false)
  const ok = view?.terminal && view.label === 'Act 已交付'
  const submission = run?.act ?? item?.act
  const result = run?.act?.result ?? (item?.act?.requestId === submission?.requestId ? item?.act?.result : undefined)
  const resultBody = result?.state === 'ready' && typeof result.body === 'string' ? result.body : null
  // The submission bound to this result, not a later rewrite of the item input.
  const material = submission?.text ?? item?.input?.text ?? ''
  const scan = useMemo(() => {
    if (!result || resultBody === null) return null
    return result.delivery
      ? scanSealedCitations(result, submission, item?.id)
      : scanCitations(resultBody, material)
  }, [result, resultBody, submission, item?.id, material])
  const currentSeal = seal?.body === resultBody ? seal : null
  const mappingVerified = currentSeal?.matches === true && currentSeal.sha256 === result?.digest?.toLowerCase() && scan !== null

  useEffect(() => {
    setDownloaded(false)
    if (resultBody === null) {
      setSeal(null)
      return
    }
    const bytes = new TextEncoder().encode(resultBody)
    const subtle = globalThis.crypto?.subtle
    if (!subtle?.digest) {
      setSeal({ body: resultBody, sha256: '', bytes: bytes.length, matches: false })
      return
    }
    let alive = true
    void subtle
      .digest('SHA-256', bytes)
      .then((digest) => {
        if (!alive) return
        const sha256 = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
        const digestMatches =
          typeof result?.digest === 'string' && result.digest.toLowerCase() === sha256.toLowerCase()
        const bytesMatch = typeof result?.bytes !== 'number' || result.bytes === bytes.length
        setSeal({ body: resultBody, sha256, bytes: bytes.length, matches: digestMatches && bytesMatch })
      })
      .catch(() => {
        if (alive) setSeal({ body: resultBody, sha256: '', bytes: bytes.length, matches: false })
      })
    return () => {
      alive = false
    }
  }, [resultBody, result?.digest, result?.bytes])

  if (!view) return null

  const downloadResult = () => {
    if (result?.state !== 'ready' || typeof result.body !== 'string') return
    const blob = new Blob([result.body], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `SuperAgentPi-Act-${(item?.id ?? 'item').replace(/[^A-Za-z0-9-]/g, '-')}-${result.operationId.slice(0, 8)}.md`
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setDownloaded(true)
  }

  return (
    <section
      className={`sa-archive ${ok ? 'sa-archive-ok' : 'sa-archive-warn'} sa-act`}
      data-testid={testId}
      data-act-effect={run?.act?.effect ?? item?.act?.effect ?? ''}
      data-act-operation-id={run?.act?.operationId ?? item?.act?.operationId ?? ''}
      data-act-receipt={run?.act?.receipt?.state ?? item?.act?.receipt?.state ?? ''}
      data-act-terminal={view.terminal ? '1' : '0'}
    >
      <header>
        {ok ? <CheckCircleIcon size={14} /> : <WarningCircleIcon size={14} />}
        <strong data-testid={`${testId}-label`}>{view.label}</strong>
        <span className="sa-muted" data-testid={`${testId}-scope`}>
          {view.scope}
        </span>
      </header>
      <p className="sa-archive-headline" data-testid={`${testId}-headline`}>
        {view.headline}
      </p>
      <p className="sa-archive-detail" data-testid={`${testId}-detail`} style={{ whiteSpace: 'pre-line' }}>
        {view.detail}
      </p>
      {result?.state === 'ready' && typeof result.body === 'string' && (
        <div className="sa-act-result" data-testid="act-result">
          <div className="sa-actions">
            <button className="sa-btn" data-testid="act-result-download" onClick={downloadResult}>
              下载结果 Markdown（{result.bytes ?? 0} 字节）
            </button>
            <span className="sa-muted" data-testid="act-result-digest">
              执行来源：Act service-Router{result.source?.runId ? ` · ${result.source.runId}` : ''} · digest{' '}
              {String(result.digest ?? '').slice(0, 12)}…
            </span>
          </div>
          {currentSeal && (
            <p
              className={`sa-sealed-line${currentSeal.matches ? ' is-sealed' : ''}`}
              data-testid="act-result-sealed"
              data-sealed={currentSeal.matches ? '1' : '0'}
              data-sealed-bytes={currentSeal.bytes}
            >
              {currentSeal.matches ? '封存正文已核对' : '封存正文'} · {currentSeal.bytes} 字节
              {currentSeal.sha256 ? ` · SHA-256 ${currentSeal.sha256.slice(0, 12)}…` : ' · 本页未计算 SHA-256'}
              {downloaded && currentSeal.matches ? ' · 下载内容与封存正文逐字节一致' : ''}
            </p>
          )}
          {result.delivery && (mappingVerified
            ? <DeliveryReview delivery={result.delivery} testId={`${testId}-delivery`} />
            : <p className="sa-citation-warning" data-testid={`${testId}-delivery-status`}>
                {currentSeal ? '封存映射与本次结果或提交材料无法核对，引用定位不可用。' : '正在核对本次结果的封存映射。'}
              </p>)}
          {scan && (!result.delivery || mappingVerified) &&
            <CitationLocator key={result.operationId} scan={scan} testId={`${testId}-citations`} />}
          <div className="sa-act-result-raw">
            <p className="sa-muted sa-act-result-raw-label">结果正文（封存 Markdown；下载按原字节输出）</p>
            <pre className="sa-act-result-body" data-testid="act-result-body">
              {result.body}
            </pre>
          </div>
        </div>
      )}
      {view.canRetry && (
        <div className="sa-actions">
          <button className="sa-btn" data-testid="act-retry" disabled={retrying} onClick={onRetry}>
            <CloudArrowUpIcon size={14} /> {retrying ? '正在重试…' : '重试（同一 requestId）'}
          </button>
          <span className="sa-muted">只查询或重发这一次请求；不会新建事项、运行或 Act operation。</span>
        </div>
      )}
      {failing && <p className="sa-error">{failing}</p>}
    </section>
  )
}
