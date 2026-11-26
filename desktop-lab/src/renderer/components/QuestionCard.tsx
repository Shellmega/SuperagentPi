import { CheckCircleIcon, QuestionIcon } from '@phosphor-icons/react'
import { useState } from 'react'
import type { QuestionEvent, QuestionView } from '../../shared/dto'

interface QuestionCardProps {
  readOnlyReason?: string
  event: QuestionEvent
  question?: QuestionView
  onAnswer: (questionId: string, optionId: string | undefined, text: string) => Promise<void>
}

export function QuestionCard({ event, question, onAnswer, readOnlyReason }: QuestionCardProps) {
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)

  const answered = question?.answered ?? event.answered
  const answer = question?.answer
  const selectedAnswer = answer?.optionId
    ? question?.options.find((option) => option.id === answer.optionId)
    : undefined

  if (answered) {
    return (
      <div className="question-card is-answered">
        <div className="question-head">
          <CheckCircleIcon size={12} aria-hidden="true" />
          <span className="question-badge">已回答</span>
          <span className="question-required">必答</span>
          <span className="question-id mono">{event.questionId}</span>
        </div>
        <p className="question-text">{question?.text ?? event.text}</p>
        <div className="question-answer">
          <span>你的回答（演示）</span>
          <strong>{selectedAnswer?.label ?? answer?.text ?? '已登记回答'}</strong>
          {selectedAnswer && answer?.text ? <em>{answer.text}</em> : null}
        </div>
        <p className="question-note">
          演示夹具只更新内存；真实服务会先持久化答案，再由宿主决定是否唤醒模型。
        </p>
      </div>
    )
  }

  const canSubmit = Boolean(selected || text.trim()) && !busy && !readOnlyReason

  return (
    <div className="question-card">
      <div className="question-head">
        <QuestionIcon size={12} aria-hidden="true" />
        <span className="question-badge">需要你回答</span>
        <span className="question-required">必答</span>
        <span className="question-id mono">{event.questionId}</span>
      </div>
      <p className="question-text">{question?.text ?? event.text}</p>
      <p className="question-asked">来自 {question?.askedBy ?? 'Reviewer'}</p>

      <div className="question-options" role="radiogroup" aria-label="选择一个回答">
        {(question?.options ?? []).map((option) => (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={selected === option.id}
            disabled={!!readOnlyReason}
            className={`question-option ${selected === option.id ? 'is-selected' : ''}`}
            onClick={() => setSelected(option.id === selected ? undefined : option.id)}
          >
            <span className="question-radio" aria-hidden="true" />
            <span>
              <strong>{option.label}</strong>
              <small>{option.detail}</small>
            </span>
          </button>
        ))}
      </div>

      <label className="question-freeform">
        <span>补充说明（可选）</span>
        <textarea
          value={text}
          disabled={!!readOnlyReason}
          onChange={(event) => setText(event.target.value)}
          rows={2}
          placeholder="例如：先引用固定快照，等新契约冻结后再迁移。"
        />
      </label>

      {readOnlyReason && <p className="question-note">{readOnlyReason}</p>}
      <div className="question-actions">
        <button
          type="button"
          id="question-submit"
          className="panel-button is-primary"
          disabled={!canSubmit}
          onClick={async () => {
            setBusy(true)
            try {
              await onAnswer(event.questionId, selected, text)
            } finally {
              setBusy(false)
            }
          }}
        >
          {busy ? '登记中…' : '提交回答（演示）'}
        </button>
        <span className="question-hint">不会直接采纳候选，也不会绕过服务端门禁。</span>
      </div>
    </div>
  )
}
