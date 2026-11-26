import { CheckCircleIcon, DownloadSimpleIcon, WarningCircleIcon } from '@phosphor-icons/react'
import type { ActDelivery } from './types'

/**
 * S8: show the host-sealed semantic delivery for one operation: which agent read
 * the material, how the feedback was split/merged, which physical lines each
 * citation points at, and whether every quote was located verbatim.
 *
 * The Markdown body and its download stay untouched; this panel adds the
 * reviewable grouping map and a JSON download of the same sealed delivery.
 */
export function DeliveryReview({ delivery, testId = 'act-delivery' }: { delivery: ActDelivery; testId?: string }) {
  const verification = delivery.verification
  const ok = verification.ok && verification.failures.length === 0
  const downloadJson = () => {
    const text = JSON.stringify(delivery, null, 2) + '\n'
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `SuperAgentPi-delivery-${delivery.operationId.slice(0, 12)}.json`
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const ignoredRanges = delivery.ignored.map((item) =>
    item.startLine === item.endLine ? `第 ${item.startLine} 行` : `第 ${item.startLine}–${item.endLine} 行`,
  )
  const failureByKey = new Map(
    verification.failures.map((failure) => [`${failure.findingIndex}:${failure.citationIndex}`, failure]),
  )
  return (
    <section
      className={`sa-delivery ${ok ? 'is-ok' : 'is-warn'}`}
      data-testid={testId}
      data-delivery-verified={ok ? '1' : '0'}
      data-delivery-findings={delivery.findings.length}
      data-delivery-fragments={verification.fragmentsTotal}
      data-delivery-agent={delivery.agent.label}
      data-delivery-external={delivery.agent.external ? '1' : '0'}
      data-delivery-body-sha256={delivery.body.sha256}
    >
      <header className="sa-delivery-head">
        <strong>
          {ok ? <CheckCircleIcon size={14} /> : <WarningCircleIcon size={14} />} 语义整理 · {delivery.agent.label}
        </strong>
        <span className="sa-muted" data-testid={`${testId}-summary`}>
          {delivery.findings.length} 条问题 · 引用 {verification.fragmentsVerified}/{verification.fragmentsTotal}
          {ok ? ' 已逐字定位' : ` · ${verification.failures.length} 条未验证`}
        </span>
      </header>
      <p className="sa-delivery-meta" data-testid={`${testId}-meta`}>
        原文 {delivery.material.lineCount} 行 / {delivery.material.bytes} B · 执行 agent{' '}
        {delivery.agent.provider}/{delivery.agent.model} · 提示词 {delivery.agent.promptVersion} · 封存{' '}
        {delivery.sealedAt}
      </p>
      {delivery.agent.external && (
        <p className="sa-delivery-note" data-testid={`${testId}-external`}>
          材料已发送给本机已配置的 {delivery.agent.provider} 端点（{delivery.agent.baseUrl}）。
        </p>
      )}
      {delivery.findings.length === 0 ? (
        <p className="sa-delivery-empty">没有从材料中整理出反馈问题。</p>
      ) : (
        <ol className="sa-delivery-list">
          {delivery.findings.map((finding, findingIndex) => (
            <li key={finding.id} className="sa-delivery-finding" data-testid={`${testId}-finding-${findingIndex}`}>
              <strong>
                {findingIndex + 1}. {finding.summary}
              </strong>
              <ul className="sa-delivery-citations">
                {finding.citations.map((citation, citationIndex) => {
                  const failure = failureByKey.get(`${findingIndex}:${citationIndex}`)
                  if (citation.fragments.length === 0) {
                    return (
                      <li
                        key={`${citationIndex}-unlocated`}
                        className="sa-delivery-citation is-unlocated"
                        data-testid={`${testId}-citation-${findingIndex}-${citationIndex}`}
                        data-citation-line={citation.startLine}
                        data-citation-status="unlocated"
                      >
                        第 {citation.startLine} 行「{citation.quote}」 · 未验证{failure ? `：${failure.detail}` : ''}
                      </li>
                    )
                  }
                  return citation.fragments.map((fragment, fragmentIndex) => (
                    <li
                      key={`${citationIndex}-${fragment.line}-${fragmentIndex}`}
                      className="sa-delivery-citation"
                      data-testid={`${testId}-citation-${findingIndex}-${citationIndex}-${fragmentIndex}`}
                      data-citation-line={fragment.line}
                      data-citation-status="located"
                    >
                      第 {fragment.line} 行「{fragment.quote}」
                    </li>
                  ))
                })}
              </ul>
            </li>
          ))}
        </ol>
      )}
      {ignoredRanges.length > 0 && (
        <p className="sa-delivery-meta" data-testid={`${testId}-ignored`}>
          已跳过说明：{ignoredRanges.join('、')}
        </p>
      )}
      {verification.uncoveredLines.length > 0 && (
        <p className="sa-delivery-warn" data-testid={`${testId}-uncovered`}>
          未覆盖的非空行：第 {verification.uncoveredLines.join('、')} 行，请复核是否漏项。
        </p>
      )}
      {verification.duplicateFindings.length > 0 && (
        <p className="sa-delivery-warn" data-testid={`${testId}-duplicates`}>
          可能重复的问题：第 {verification.duplicateFindings.map((index) => index + 1).join('、')} 条。
        </p>
      )}
      {verification.conflictingLines.length > 0 && (
        <p className="sa-delivery-warn" data-testid={`${testId}-conflicts`}>
          同时被引用和跳过的行：第 {verification.conflictingLines.join('、')} 行。
        </p>
      )}
      {verification.bodyMatchesDraft === false && (
        <p className="sa-delivery-warn" data-testid={`${testId}-body-mismatch`}>
          Act 回报的正文与本地验证的草稿不一致；当前展示的是 Act 正文，引用状态需要复核。
        </p>
      )}
      <div className="sa-delivery-actions">
        <button className="sa-btn" data-testid={`${testId}-download`} onClick={downloadJson}>
          <DownloadSimpleIcon size={14} /> 下载分组与原文映射 JSON（{delivery.body.bytes} B 正文）
        </button>
        <span className="sa-muted">封存 {delivery.deliveryId} · source run {delivery.source?.runId ?? '未知'}</span>
      </div>
    </section>
  )
}
