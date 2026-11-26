import { useEffect, useRef, useState } from 'react'
import {
  CaretRightIcon,
  CheckCircleIcon,
  ClockIcon,
  CpuIcon,
  FileTextIcon,
  NotePencilIcon,
  RobotIcon,
  ShieldCheckIcon,
  WarningCircleIcon,
  WrenchIcon,
  XCircleIcon,
} from '@phosphor-icons/react'
import type { QuestionView, TaskDetail, TimelineEvent } from '../../shared/dto'
import { deliveryLabel } from '../../shared/states'
import { QuestionCard } from './QuestionCard'

interface TimelineProps {
  task: TaskDetail
  onAnswer: (questionId: string, optionId: string | undefined, text: string) => Promise<void>
  onOpenPanel: (tab: 'candidate' | 'evidence' | 'review' | 'run') => void
}

function toolIcon(name: string) {
  if (name.startsWith('workspace_') || name.startsWith('artifact_')) return FileTextIcon
  if (name.startsWith('job_')) return ClockIcon
  if (name === 'artifact_publish_candidate') return ShieldCheckIcon
  return WrenchIcon
}

function ActivityRow({
  icon: IconComponent,
  label,
  status,
  expandable,
  defaultOpen,
  children,
}: {
  icon: typeof WrenchIcon
  label: string
  status?: string
  expandable?: boolean
  defaultOpen?: boolean
  children?: React.ReactNode
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const RowTag = expandable ? 'button' : 'div'
  return (
    <div className="timeline-row">
      <RowTag
        type={expandable ? 'button' : undefined}
        className="timeline-activity-row"
        aria-expanded={expandable ? open : undefined}
        onClick={expandable ? () => setOpen((value) => !value) : undefined}
      >
        {expandable ? (
          <CaretRightIcon className="timeline-activity-chevron" size={12} aria-hidden="true" />
        ) : (
          <span style={{ width: 12, flex: 'none' }} aria-hidden="true" />
        )}
        <IconComponent className="timeline-activity-icon" size={12} aria-hidden="true" />
        <span className="timeline-activity-label">{label}</span>
        {status ? <span className="timeline-activity-status">{status}</span> : null}
      </RowTag>
      {expandable && open && children ? <div className="timeline-activity-body">{children}</div> : null}
    </div>
  )
}

function StatusLine({
  tone = 'default',
  title,
  text,
  action,
}: {
  tone?: 'default' | 'warn' | 'error'
  title?: string
  text: string
  action?: React.ReactNode
}) {
  return (
    <div className={`timeline-row timeline-status-line ${tone === 'warn' ? 'is-warn' : ''} ${tone === 'error' ? 'is-error' : ''}`}>
      <span>
        {title ? <strong>{title} · </strong> : null}
        {text}
      </span>
      {action}
    </div>
  )
}

function StateLine({ event }: { event: Extract<TimelineEvent, { kind: 'state' }> }) {
  const tone =
    event.state === 'unknown' || event.state === 'candidate_check_failed'
      ? 'error'
      : event.state === 'waiting_answer' || event.state === 'adopted_finalizing'
        ? 'warn'
        : 'default'
  return <StatusLine tone={tone} title={event.title} text={event.text} />
}

function renderEvent(
  event: TimelineEvent,
  question: QuestionView | undefined,
  onAnswer: (questionId: string, optionId: string | undefined, text: string) => Promise<void>,
) {
  switch (event.kind) {
    case 'user_message':
      return (
        <div className="timeline-row timeline-user-row" key={event.id}>
          <div>
            <div className="timeline-user-bubble">{event.text}</div>
            <div className="timeline-user-meta">
              {event.intent === 'steer' ? <span>立即调整</span> : null}
              <span>{deliveryLabel(event.delivery.state)}</span>
              {event.delivery.clientRequestId ? <span className="mono">{event.delivery.clientRequestId}</span> : null}
            </div>
          </div>
        </div>
      )

    case 'assistant_message':
      return (
        <div className="timeline-row" key={event.id}>
          <div className={`timeline-prose ${event.streaming ? 'streaming-caret' : ''}`}>{event.text}</div>
        </div>
      )

    case 'router_decision':
      return (
        <ActivityRow
          key={event.id}
          icon={RobotIcon}
          label={event.text}
          expandable
          status="决定"
        >
          <p>{event.detail}</p>
          <p className="panel-note">Router 决定只说明分派，不代表 Worker 已成功执行。</p>
        </ActivityRow>
      )

    case 'tool_call': {
      const ToolIcon = toolIcon(event.name)
      return (
        <ActivityRow
          key={event.id}
          icon={ToolIcon}
          label={event.summary}
          status={event.status === 'running' ? '运行中' : event.status === 'failed' ? '失败' : undefined}
          expandable={Boolean(event.detail)}
          defaultOpen={event.status !== 'done'}
        >
          <p>{event.detail}</p>
          <dl>
            <div>
              <dt>toolCallId</dt>
              <dd>{event.toolCallId}</dd>
            </div>
            {event.parentToolCallId ? (
              <div>
                <dt>父调用</dt>
                <dd>{event.parentToolCallId}</dd>
              </div>
            ) : null}
          </dl>
          <p className="panel-note">工具卡只展示脱敏摘要与详情引用，不执行模型提供的 UI。</p>
        </ActivityRow>
      )
    }

    case 'job':
      return (
        <ActivityRow
          key={event.id}
          icon={CpuIcon}
          label={`${event.jobId} · ${event.summary}`}
          status={event.state}
          expandable
        >
          <p>{event.note}</p>
          <dl>
            <div>
              <dt>开始</dt>
              <dd>{event.startedAt.replace('T', ' ').slice(0, 19)}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>{event.state}</dd>
            </div>
          </dl>
        </ActivityRow>
      )

    case 'state':
      return <StateLine key={event.id} event={event} />

    case 'question':
      return (
        <div className="timeline-row" key={event.id}>
          <QuestionCard event={event} question={question} onAnswer={onAnswer} />
        </div>
      )

    case 'validation':
      return (
        <div className="timeline-row" key={event.id}>
          <div className={`timeline-status-line ${event.result === 'failed' ? 'is-error' : ''}`}>
            {event.result === 'passed' ? (
              <CheckCircleIcon size={13} aria-hidden="true" style={{ flex: 'none', marginTop: 1 }} />
            ) : (
              <XCircleIcon size={13} aria-hidden="true" style={{ flex: 'none', marginTop: 1 }} />
            )}
            <span>
              {event.summary}（候选 v{event.candidateVersion}）
            </span>
          </div>
        </div>
      )

    case 'review':
      return (
        <div className="timeline-row" key={event.id}>
          <div className="timeline-status-line">
            <NotePencilIcon size={13} aria-hidden="true" style={{ flex: 'none', marginTop: 1 }} />
            <span>{event.summary}</span>
          </div>
        </div>
      )

    case 'acceptance':
      return (
        <div className="timeline-row" key={event.id}>
          <div className={`timeline-status-line ${event.canClose ? '' : 'is-warn'}`}>
            <CheckCircleIcon size={13} aria-hidden="true" style={{ flex: 'none', marginTop: 1 }} />
            <span>
              {event.summary}
              {event.canClose ? ' · 可关闭' : ' · 已采纳不等于可关闭'}
            </span>
          </div>
        </div>
      )

    default:
      return null
  }
}

export function Timeline({ task, onAnswer, onOpenPanel }: TimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const previous = useRef<{ id: string; revision: number } | null>(null)

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const prev = previous.current
    const revisionChanged = prev?.id === task.id && prev.revision !== task.revision
    previous.current = { id: task.id, revision: task.revision }

    if (task.state === 'waiting_answer' && !revisionChanged) {
      const question = element.querySelector<HTMLElement>('.question-card')
      if (question) {
        const offset =
          question.getBoundingClientRect().top -
          element.getBoundingClientRect().top +
          element.scrollTop -
          20
        element.scrollTop = Math.max(0, offset)
        return
      }
    }
    element.scrollTop = element.scrollHeight
  }, [task.id, task.revision, task.state])

  return (
    <div className="timeline-viewport" ref={scrollRef} aria-label="运行时间线">
      <div className="timeline-content">
        <div className="timeline-demo-banner">
          <WarningCircleIcon size={11} aria-hidden="true" />
          演示数据 · 以下任务、运行与工具步骤均为离线夹具，不是真实控制服务状态
        </div>
        {task.timeline.map((event) =>
          renderEvent(
            event,
            event.kind === 'question' ? task.question : undefined,
            onAnswer,
          ),
        )}

        {task.candidate ? (
          <div className="timeline-artifact-row">
            <FileTextIcon size={15} aria-hidden="true" />
            <div className="timeline-artifact-main">
              <strong>产物 · 候选 v{task.candidate.version}</strong>
              <span>
                {task.candidate.checks.filter((check) => check.state === 'passed').length}/
                {task.candidate.checks.length} 项检查 · {task.candidate.evidence.length} 条证据 ·
                {task.candidate.acceptance.state === 'recorded' ? ' 已采纳' : ' 未采纳'}
              </span>
            </div>
            <button type="button" className="panel-link" onClick={() => onOpenPanel('candidate')}>
              打开候选
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
