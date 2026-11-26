import { useLayoutEffect, useRef, useState } from 'react'
import { PaperPlaneTiltIcon, RobotIcon } from '@phosphor-icons/react'
import { DraftStore, MODE_LABELS, draftKey } from '../../lab/types'
import type { InputMode, InputTarget } from '../../lab/types'
import { resolveEnterAction } from '../lib/ime'

export function TargetComposer({ target, label, drafts, disabled, onSend, onClearAbout, onDraftChange }: {
  target: InputTarget; label: string; drafts: DraftStore; disabled?: string
  onSend: (text: string, mode: InputMode) => Promise<boolean>; onClearAbout?: () => void; onDraftChange?: () => void
}) {
  const [, redraw] = useState(0)
  const [busy, setBusy] = useState(false)
  const composing = useRef(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const value = drafts.read(target)
  const key = draftKey(target)
  useLayoutEffect(() => {
    const el = textarea.current
    if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 160)}px` }
  }, [value.text, key])
  const update = (patch: Partial<typeof value>) => { drafts.write(target, { ...value, ...patch }); redraw(n => n + 1); onDraftChange?.() }
  async function submit() {
    if (disabled || busy || !value.text.trim()) return
    setBusy(true)
    const sentTarget = target
    const sent = { ...value }
    try {
      if (await onSend(sent.text, sent.mode)) {
        // A slow receipt must not clear text entered later or a different object's draft.
        const now = drafts.read(sentTarget)
        if (now.text === sent.text && now.mode === sent.mode) drafts.clear(sentTarget)
        redraw(n => n + 1); onDraftChange?.()
      }
    } finally { setBusy(false) }
  }
  const modes: InputMode[] = target.kind === 'worker' ? ['supplement', 'next_turn', 'steer', 'pause_worker'] : target.workItemId ? ['supplement', 'next_turn', 'steer'] : ['supplement', 'next_turn']
  return <div className="composer-dock">
    <div className="target-line"><span className="target-chip" data-target-kind={target.kind} data-draft-key={key}><RobotIcon size={13} />{label}</span>
      {onClearAbout && <button className="panel-link" onClick={onClearAbout} aria-label="清除关于事项">×</button>}
    </div>
    <div className="composer-shell">
      <textarea id="composer-input" ref={textarea} className="composer-input" rows={2} value={value.text} disabled={!!disabled}
        maxLength={4000} aria-label={label} placeholder={disabled ?? (target.kind === 'worker' ? '给这个 Worker 的材料或指导…' : '说说你的目标、问题或新的想法…')}
        onChange={e => update({ text: e.target.value })} spellCheck={false}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onKeyDown={e => { if (resolveEnterAction({ key: e.key, shiftKey: e.shiftKey, isComposing: composing.current || e.nativeEvent.isComposing, keyCode: e.nativeEvent.keyCode }) === 'submit') { e.preventDefault(); void submit() } }} />
      <div className="composer-toolbar">
        <div className="intent-switch" role="radiogroup" aria-label="发送语义">{modes.map(mode => <button key={mode} disabled={!!disabled} role="radio" data-mode={mode} aria-checked={value.mode === mode} className={value.mode === mode ? 'is-active' : ''} onClick={() => update({ mode })}>{MODE_LABELS[mode]}</button>)}</div>
        <span className="composer-model">内存 mock · 模拟</span>
        <span className="composer-metrics">{value.text.length}/4000</span>
        <button id="send-button" className="composer-send" aria-label="模拟发送" title="模拟受理，不会投递或执行" disabled={!!disabled || busy || !value.text.trim()} onClick={() => void submit()}><PaperPlaneTiltIcon size={15} weight="fill" /></button>
      </div>
    </div>
    <div className="composer-hint"><span>Enter 发送 · Shift+Enter 换行 · 输入法组合中 Enter 只确认候选</span><span>仅内存模拟</span></div>
    {disabled && <div className="composer-disabled">{disabled}</div>}
  </div>
}
