import { CpuIcon, PaperPlaneTiltIcon, PlusIcon } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import type { ComposerIntent, TaskDetail } from '../../shared/dto'
import { resolveEnterAction } from '../lib/ime'

interface ComposerProps {
  task: TaskDetail
  onSend: (text: string, intent: ComposerIntent) => Promise<boolean>
}

export function Composer({ task, onSend }: ComposerProps) {
  const [text, setText] = useState('')
  const [intent, setIntent] = useState<ComposerIntent>('follow_up')
  const [submitting, setSubmitting] = useState(false)
  const [focused, setFocused] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const drafts = useRef(new Map<string, string>())
  const previousTask = useRef(task.id)

  useEffect(() => {
    if (previousTask.current === task.id) return
    drafts.current.set(previousTask.current, text)
    setText(drafts.current.get(task.id) ?? '')
    setIntent('follow_up')
    previousTask.current = task.id
    const element = textareaRef.current
    if (element) element.style.height = 'auto'
  }, [task.id, text])

  function resize() {
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`
  }

  async function submit() {
    const trimmed = text.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    try {
      const accepted = await onSend(trimmed, intent)
      if (accepted) {
        setText('')
        drafts.current.delete(task.id)
        const element = textareaRef.current
        if (element) element.style.height = 'auto'
      }
    } finally {
      setSubmitting(false)
      textareaRef.current?.focus()
    }
  }

  return (
    <div className="composer-dock">
      <div className={`composer-shell ${focused ? 'is-focused' : ''}`}>
        <textarea
          ref={textareaRef}
          id="composer-input"
          data-shortcut-target="composer"
          className="composer-input"
          value={text}
          rows={2}
          placeholder="消息或命令"
          onChange={(event) => {
            setText(event.target.value)
            resize()
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onKeyDown={(event) => {
            const action = resolveEnterAction({
              key: event.key,
              shiftKey: event.shiftKey,
              isComposing: composingRef.current || event.nativeEvent.isComposing,
              keyCode: event.nativeEvent.keyCode,
            })
            if (action === 'submit') {
              event.preventDefault()
              void submit()
            }
          }}
          aria-label="任务输入"
          spellCheck={false}
        />

        <div className="composer-toolbar">
          <button
            type="button"
            className="composer-toolbar-btn"
            disabled
            title="G0.1 未接文件导入服务：不选择、不复制、不读取本地文件"
            aria-label="添加附件（未接线）"
          >
            <PlusIcon size={15} />
          </button>

          <div className="intent-switch" role="radiogroup" aria-label="发送语义">
            <button
              type="button"
              role="radio"
              aria-checked={intent === 'follow_up'}
              className={intent === 'follow_up' ? 'is-active' : ''}
              onClick={() => setIntent('follow_up')}
              title="等待当前轮结束再投递；不打断正在输出的内容"
            >
              下一轮
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={intent === 'steer'}
              className={intent === 'steer' ? 'is-active' : ''}
              onClick={() => setIntent('steer')}
              title="先登记修订，再尝试调整当前轮；旧输出可能失效"
            >
              立即调整
            </button>
          </div>

          <span className="composer-model" title="离线 MockSuperAgentBackend；未连接真实模型">
            <CpuIcon size={12} />
            本地 mock · 演示
          </span>

          <span className="composer-metrics">
            <span>{text.length}/4000</span>
          </span>

          <button
            type="button"
            id="send-button"
            className="composer-send"
            disabled={!text.trim() || submitting}
            onClick={() => void submit()}
            title="Enter 发送；Shift+Enter 换行"
            aria-label="发送"
          >
            <PaperPlaneTiltIcon size={15} weight="fill" />
          </button>
        </div>
      </div>

      <div className="composer-hint">
        <span className="hint-left">
          Enter 发送 · Shift+Enter 换行 · <span className="composer-ime">输入法组合中 Enter 只确认候选</span>
        </span>
        <span className="hint-right">
          {intent === 'steer' ? '立即调整会先登记修订 · ' : ''}
          仅登记内存事件，不调用 Pi
        </span>
      </div>
    </div>
  )
}
