import type { ActState, RunRecord, WorkItem } from './types'

/**
 * S5: the words for one Act submission, kept free of React so it can be unit tested.
 *
 * Acceptance, execution and delivery are three different facts; nothing is inferred from the
 * local rule engine. `operation.v2` exposes receipt state, effect domains and delivery evidence
 * references, but no result text and no question text. The view says that explicitly.
 */
export interface ActView {
  label: string
  scope: string
  headline: string
  detail: string
  canRetry: boolean
  terminal: boolean
}

export function actView(item: WorkItem | undefined, run: RunRecord | undefined): ActView | null {
  const act: ActState | undefined = item?.act ?? run?.act
  if (!act) return null
  const receipt = act.receipt?.state
  const effect = act.effect
  const delivery = act.effects?.delivery
  const deliveryItem = delivery?.items[0]
  const terminal = receipt === 'rejected' || receipt === 'blocked' || effect === 'settled' || effect === 'failed'
  // A complete 4xx is an explicit refusal. A 2xx whose receipt cannot be read, a retryable
  // 5xx, or a legacy item without the HTTP status cannot prove that outcome, so the card says
  // the acceptance is unconfirmed instead of claiming the operation was never created.
  const unconfirmedWithoutOperation = Boolean(act.lastError) && !act.lastError?.transport && !act.operationId
  const explicitRejection = Boolean(
    unconfirmedWithoutOperation &&
      typeof act.lastError?.status === 'number' &&
      act.lastError.status >= 400 &&
      act.lastError.status < 500 &&
      act.lastError.retryable === false,
  )
  const acceptanceUnknown = unconfirmedWithoutOperation && !explicitRejection
  const label = act.lastError?.transport
    ? 'Act 回执中断'
    : explicitRejection
      ? 'Act 拒绝受理'
      : acceptanceUnknown
        ? 'Act 受理状态待确认'
        : !act.operationId
          ? 'Act 受理中'
          : receipt === 'rejected'
            ? 'Act 拒绝受理'
            : receipt === 'blocked'
              ? 'Act 需要补充'
              : effect === 'settled'
                ? 'Act 已交付'
                : effect === 'failed'
                  ? 'Act 执行失败'
                  : effect === 'unknown'
                    ? 'Act 结果未确认'
                    : effect === 'running' || effect === 'queued'
                      ? 'Act 执行中'
                      : 'Act 已受理'
  const scope = act.operationId ? `operation ${act.operationId}` : `request ${act.requestId}`
  const lines: string[] = []
  lines.push(`你发送的需求：${act.text}`)
  lines.push(`requestId ${act.requestId}${act.spaceId ? ` · Space ${act.spaceId}` : ''}`)
  if (act.operationId) lines.push(`operationId ${act.operationId}`)
  if (receipt) lines.push(`Act 回执：${receipt}${act.receipt?.code ? `（${act.receipt.code}）` : ''}`)
  if (effect) lines.push(`处理状态：${effect}`)
  if (delivery) {
    lines.push(
      `交付域：${delivery.disposition} · ${delivery.complete ? '已封存' : '未完成'} · ${delivery.items.length} 个条目`,
    )
    if (deliveryItem) {
      lines.push(`交付条目：${deliveryItem.goal} / ${deliveryItem.state}`)
      if (deliveryItem.evidence) {
        lines.push(`证据 ${deliveryItem.evidence.artifactRef} · digest ${deliveryItem.evidence.digest.slice(0, 12)}…`)
      }
    }
  }
  if (act.dispatch?.steps.length) lines.push(`dispatch：${act.dispatch.steps.join(' → ')}`)
  if (act.lastError) lines.push(`上次查询/受理没有完成：${act.lastError.code} · ${act.lastError.message}`)
  const result = act.result
  if (result?.state === 'ready' && typeof result.body === 'string') {
    const source = result.source
    lines.push(
      `结果正文：${result.bytes ?? 0} 字节 · ${result.mediaType ?? 'text/markdown'} · digest ${String(result.digest ?? '').slice(0, 12)}…`,
    )
    if (source) {
      lines.push(
        `执行来源：Act service-Router · run ${source.runId}${source.modelProfileId ? ` · model ${source.modelProfileId}` : ''}${source.assistantEntryId ? ` · assistant ${source.assistantEntryId}` : ''}`,
      )
    }
  } else if (result?.state === 'pending') {
    lines.push('结果正文：Act 已交付，正在读取正文；还没拿到可下载的文件。')
  } else if (result?.state === 'missing') {
    lines.push('结果正文：这个 operation 已结算，但没有保存用户可见正文（历史 operation 或执行器未提供）。')
  } else if (result?.state === 'unavailable') {
    lines.push(`结果正文：不可用（${result.code ?? 'E_ACT_RESULT'}）。${result.message ?? ''}`)
  }
  if (effect === 'settled' && !result) {
    lines.push('Act 已确认交付。正在读取用户可见正文与执行来源。')
  }
  if (receipt === 'blocked' || effect === 'failed') {
    lines.push('Act 停在了需要补充/失败的状态；operation.v2 没有携带问题正文或失败细节字段，不能在本页生成补充项。')
  }
  if (act.question !== undefined) lines.push(`需要补充（扩展字段）：${String(act.question)}`)
  const headline = act.operationId
    ? act.effect === 'settled'
      ? act.result?.state === 'ready'
        ? 'Act 已完成这次任务，结果正文可阅读和下载。'
        : act.result?.state === 'missing'
          ? 'Act 已交付，但这个 operation 没有保存正文。'
          : 'Act 已交付，正在读取结果正文。'
      : `Act 已受理${act.spaceId ? `（Space ${act.spaceId}）` : ''}，当前状态：${effect ?? receipt ?? '未知'}。`
    : acceptanceUnknown
      ? 'Act 已把这次提交交给本机服务，但回执无法核对；不能据此断定被拒绝。'
      : explicitRejection
        ? 'Act 本机服务拒绝了这次请求；没有生成 operationId。'
        : 'Act 请求已交到本机受信进程；还没有拿到 operationId。'
  return {
    label,
    scope,
    headline,
    detail: lines.join('\n'),
    canRetry: Boolean(act.operationId) || Boolean(act.lastError),
    terminal,
  }
}
