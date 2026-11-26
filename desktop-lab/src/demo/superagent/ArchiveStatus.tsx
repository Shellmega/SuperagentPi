import { CheckCircleIcon, CloudArrowUpIcon, WarningCircleIcon } from '@phosphor-icons/react'
import { archiveView } from './archive'
import type { WorkItem } from './types'

/**
 * S4b: the delivery card and the item page render the same `archiveView()` so
 * both always describe the same confirmed facts. See `archive.ts` for the rules.
 */
export function ArchiveStatus({
  item,
  serviceMode,
  onRetry,
  retrying,
  failing,
  testId = 'archive-status',
}: {
  item: WorkItem
  serviceMode: boolean
  onRetry: () => void
  retrying: boolean
  failing?: string
  testId?: string
}) {
  const view = archiveView(item, serviceMode)
  if (item.versions.length === 0) return null
  return (
    <section
      className={`sa-archive sa-archive-${view.upToDate ? 'ok' : 'warn'}`}
      data-testid={testId}
      data-phase={view.phase}
      data-archived-version={view.archivedVersion}
      data-latest-version={view.latestVersion}
      data-code-issued={view.codeIssued ? '1' : '0'}
      data-attempted={view.attempted ? '1' : '0'}
    >
      <header>
        {view.upToDate ? <CheckCircleIcon size={14} /> : <WarningCircleIcon size={14} />}
        <strong data-testid={`${testId}-label`}>{view.statusLabel}</strong>
        <span className="sa-muted" data-testid={`${testId}-scope`}>
          {view.scopeLabel}
        </span>
      </header>
      <p className="sa-archive-headline" data-testid={`${testId}-headline`}>
        {view.headline}
      </p>
      <p className="sa-archive-detail" data-testid={`${testId}-detail`}>
        {view.detail}
      </p>
      {!view.upToDate && !view.saving && view.phase !== 'offline' && (
        <div className="sa-actions">
          <button
            className="sa-btn sa-archive-retry"
            data-testid="archive-retry"
            disabled={retrying}
            onClick={onRetry}
          >
            <CloudArrowUpIcon size={14} /> {retrying ? '正在补存…' : '补存本机档案（重试保存）'}
          </button>
          <span className="sa-muted">补存的是同一份已交付内容：不新增运行、消息或版本，也不换恢复码。</span>
        </div>
      )}
      {failing && <p className="sa-error">{failing}</p>}
    </section>
  )
}
