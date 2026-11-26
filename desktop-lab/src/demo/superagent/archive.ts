import type { ArchivePhase, ArchiveState, WorkItem } from './types'

/**
 * S4b: one place decides what the delivery card and the item page say about the
 * local archive, so both always describe the same confirmed facts:
 *  - the highest version the worker confirmed (`archive.archivedVersion`),
 *  - the browser's own latest delivered version,
 *  - whether a recovery code has been shown to the user.
 *
 * Only facts this browser can see belong here. `unknown` never means "not
 * saved": an interrupted request or a 5xx may still have written the archive.
 * `failed` is the one phase where the worker answered and explicitly refused.
 */
export interface ArchiveView {
  latestVersion: number
  archivedVersion: number
  upToDate: boolean
  codeIssued: boolean
  /** False when this item was delivered without ever starting an archive write. */
  attempted: boolean
  saving: boolean
  phase: ArchivePhase | 'offline'
  statusLabel: string
  scopeLabel: string
  headline: string
  detail: string
}

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

/** How the worker last answered, or how the last attempt ended without an answer. */
function failureLine(phase: ArchivePhase | 'offline', failure: ArchiveState['failure']) {
  if (!failure) return ''
  if (phase === 'failed') return `服务返回 ${failure.code}。`
  if (failure.code === 'E_ARCHIVE_INTERRUPTED') return '上次保存时页面关闭了，没有收到回执。'
  return `上次保存没有收到回执：${failure.code}。`
}

/** The code is only a fact once it has actually been shown in this browser. */
function codeLine(codeIssued: boolean, archivedVersion: number) {
  if (!codeIssued) return '恢复码还没有显示，补存确认后才会显示。'
  return archivedVersion > 0
    ? `恢复码已显示：空浏览器可用它找回 v${archivedVersion}。`
    : '恢复码已显示；空浏览器能找回的版本还没核对。'
}

export function archiveView(item: WorkItem, serviceMode: boolean): ArchiveView {
  const latestVersion = item.versions.at(-1)?.version ?? 0
  const archive = item.archive
  const archivedVersion = archive?.archivedVersion ?? 0
  const codeIssued = Boolean(item.recoveryCode)
  const attempted = Boolean(archive)
  const rawPhase: ArchivePhase = archive?.phase ?? 'unknown'
  const phase: ArchiveView['phase'] = !serviceMode ? 'offline' : rawPhase
  const upToDate = latestVersion > 0 && archivedVersion >= latestVersion
  const saving = phase === 'pending'
  const failure = archive?.failure
  const failureNote = failureLine(rawPhase, failure)
  const latest = `v${latestVersion}`
  const scope = (): string => {
    if (phase === 'offline') return '离线模式'
    if (saving && !upToDate) return '正在保存…'
    if (upToDate) return saving ? '正在保存…' : '已在服务档案'
    if (phase === 'failed') return '服务拒绝本次归档'
    if (archivedVersion > 0) return `最后确认到 v${archivedVersion}`
    if (attempted) return '归档结果未确认'
    return '还没有补存'
  }

  if (phase === 'offline') {
    const headline =
      archivedVersion > 0
        ? `本浏览器已交付 ${latest}，可导出。最后确认到 v${archivedVersion}。`
        : attempted
          ? `本浏览器已交付 ${latest}，可导出。当前离线，Worker 的归档结果无法核对。`
          : `本浏览器已交付 ${latest}，可导出。当前离线，还没有补存到本机 Worker。`
    return {
      latestVersion,
      archivedVersion,
      upToDate,
      codeIssued,
      attempted,
      saving,
      phase,
      statusLabel: '离线',
      scopeLabel: scope(),
      headline,
      detail: `${codeIssued ? '恢复码已显示。' : '补存后可查看恢复码。恢复码还没有显示。'}切到「服务 · 本机 Worker」后才能补存或核对；离线不会改动已保存的档案。`,
    }
  }

  if (saving && !upToDate) {
    return {
      latestVersion,
      archivedVersion,
      upToDate,
      codeIssued,
      attempted,
      saving,
      phase,
      statusLabel: `正在保存 ${latest}`,
      scopeLabel: scope(),
      headline: `本浏览器已交付 ${latest}，可导出。正在把这一版保存到本机 Worker。`,
      detail: '等 Worker 回执后才会确认结果；恢复码确认后才会显示。补存只写这一份已交付内容，不新增运行、消息或版本。',
    }
  }

  if (upToDate) {
    return {
      latestVersion,
      archivedVersion,
      upToDate,
      codeIssued,
      attempted,
      saving,
      phase: 'archived',
      statusLabel: `已归档 v${archivedVersion}`,
      scopeLabel: scope(),
      headline: `本机归档：v${latestVersion} 已保存到本机 Worker${archive?.archivedAt ? `（${time(archive.archivedAt)}）` : ''}。`,
      detail: codeIssued
        ? `恢复码已显示：空浏览器可用它找回 v${archivedVersion}。`
        : '恢复码没有在本浏览器显示；空浏览器暂时无法用它找回。',
    }
  }

  if (phase === 'failed') {
    const headline =
      archivedVersion > 0
        ? `本浏览器已交付 ${latest}，可导出。最后确认到 v${archivedVersion}，${latest} 归档被服务拒绝。`
        : `本浏览器已交付 ${latest}，可导出。服务明确拒绝了这次归档。`
    return {
      latestVersion,
      archivedVersion,
      upToDate,
      codeIssued,
      attempted,
      saving,
      phase,
      statusLabel: `归档被拒 ${latest}`,
      scopeLabel: scope(),
      headline,
      detail: `${codeLine(codeIssued, archivedVersion)}这次请求没有写入档案。补存可重试同一份内容。${failureNote}`,
    }
  }

  if (archivedVersion > 0) {
    return {
      latestVersion,
      archivedVersion,
      upToDate,
      codeIssued,
      attempted,
      saving,
      phase,
      statusLabel: `待确认 ${latest}`,
      scopeLabel: scope(),
      headline: `本浏览器已交付 ${latest}，可导出。最后确认到 v${archivedVersion}，${latest} 待确认。`,
      detail: `${failureNote}${codeLine(codeIssued, archivedVersion)}补存后同一恢复码可找回 ${latest}；补存只核对，不新增版本或换码。`,
    }
  }

  if (attempted) {
    return {
      latestVersion,
      archivedVersion,
      upToDate,
      codeIssued,
      attempted,
      saving,
      phase,
      statusLabel: `待确认 ${latest}`,
      scopeLabel: scope(),
      headline: `本浏览器已交付 ${latest}，可导出。Worker 的归档结果尚未确认。`,
      detail: `${codeIssued ? '恢复码已显示；空浏览器能找回的版本还没核对。' : '补存后可查看恢复码。恢复码还没有显示。'}${failureNote}档案可能已经写入；补存会核对实际版本，不新增版本或换码。`,
    }
  }

  return {
    latestVersion,
    archivedVersion,
    upToDate,
    codeIssued,
    attempted,
    saving,
    phase,
    statusLabel: `未补存 ${latest}`,
    scopeLabel: scope(),
    headline: `本浏览器已交付 ${latest}，可导出。这一版还没有补存到本机 Worker。`,
    detail: '补存后可查看恢复码。补存只写这一份已交付内容，不新增运行、消息或版本。',
  }
}
