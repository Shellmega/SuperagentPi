import { XIcon } from '@phosphor-icons/react'

export interface ToastMessage {
  id: number
  tone: 'info' | 'danger' | 'success'
  title: string
  message: string
  code?: string
}

export function Toast({ toast, onClose }: { toast: ToastMessage; onClose: () => void }) {
  return (
    <aside
      className="toast"
      data-tone={toast.tone}
      role={toast.tone === 'danger' ? 'alert' : 'status'}
      aria-live={toast.tone === 'danger' ? 'assertive' : 'polite'}
    >
      <div className="toast-mark" aria-hidden="true">
        {toast.tone === 'danger' ? '!' : toast.tone === 'success' ? '✓' : 'i'}
      </div>
      <div className="toast-body">
        <strong>{toast.title}</strong>
        <p>{toast.message}</p>
        {toast.code ? <code>{toast.code}</code> : null}
      </div>
      <button type="button" className="toast-close" aria-label="关闭通知" onClick={onClose}>
        <XIcon size={12} />
      </button>
    </aside>
  )
}
