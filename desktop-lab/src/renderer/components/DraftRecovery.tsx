import { MODE_LABELS } from '../../lab/types'
import type { DraftStore, WorkerTarget } from '../../lab/types'

export function DraftRecovery({ target, drafts, onView, onChange }: {
  target: WorkerTarget; drafts: DraftStore
  onView: (target: WorkerTarget) => void; onChange: () => void
}) {
  const previous = drafts.previousWorkerDrafts(target)
  if (!previous.length) return null
  const occupied = drafts.read(target).text.length > 0
  return <details className="draft-recovery" id="previous-drafts">
    <summary>查看旧草稿 · {previous.length} 份</summary>
    <p>旧草稿保留在原分配下。复制需由你明确操作；复制后仍需编辑并手动发送。</p>
    {previous.map(({ target: source, value }) => <section key={source.assignmentRef}>
      <p className="panel-note">原分配：{source.assignmentRef} · {MODE_LABELS[value.mode]}<br />当前分配：{target.assignmentRef}</p>
      <textarea className="saved-draft-text" aria-label={`旧草稿 ${source.assignmentRef}`} value={value.text} readOnly rows={4} />
      <div className="lab-actions">
        <button className="panel-button" data-view-draft={source.assignmentRef} onClick={() => onView(source)}>只读查看旧分配</button>
        <button className="panel-button" data-copy-draft={source.assignmentRef} disabled={occupied} title={occupied ? '新目标已有草稿；先处理或清空，不能覆盖' : '复制全文和模式，不发送，不删除原草稿'} onClick={() => { if (drafts.copyToEmpty(source, target)) onChange() }}>明确复制到当前目标</button>
      </div>
      {occupied && <p className="panel-note">新目标已有草稿，不能覆盖；请先处理或清空当前草稿。</p>}
    </section>)}
  </details>
}
