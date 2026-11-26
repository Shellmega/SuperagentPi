import { ArrowSquareOutIcon, WarningCircleIcon } from '@phosphor-icons/react'
import type { ActionKind, TaskDetail } from '../../shared/dto'
import { stateMeta } from '../../shared/states'

interface TaskHeaderProps {
  task: TaskDetail
  onAction: (kind: ActionKind) => void
  onOpenPanel: () => void
  onOpenRun: () => void
}

export function TaskHeader({ task, onAction, onOpenPanel, onOpenRun }: TaskHeaderProps) {
  const meta = stateMeta(task.state)
  const enabledActions = task.actions.filter(
    (action) => action.enabled && action.kind !== 'review' && action.kind !== 'adopt',
  )

  return (
    <header className="task-bar">
      <div className="task-bar-main">
        <div className="task-breadcrumb">
          <span>{task.project}</span>
          <span className="task-breadcrumb-sep">/</span>
          <span className="mono">{task.id}</span>
          <span className="task-breadcrumb-sep">·</span>
          <span>演示数据</span>
        </div>
        <div className="task-heading-line">
          <h1 className="task-heading">{task.title}</h1>
          <span className="task-state" data-tone={meta.tone} title={meta.description}>
            <span className={`task-state-dot`} data-tone={meta.tone} aria-hidden="true" />
            {meta.label}
          </span>
        </div>
        <div className="task-subline">
          <span>{task.runStatus}</span>
          <span className="task-breadcrumb-sep">·</span>
          <span>{task.updatedLabel}更新</span>
          {task.blockers.length > 0 ? (
            <>
              <span className="task-breadcrumb-sep">·</span>
              <button type="button" className="panel-link" onClick={onOpenRun}>
                {task.blockers.length} 项阻塞
              </button>
            </>
          ) : null}
        </div>
        {task.blockers.length > 0 ? (
          <p className="task-blocker-line">
            <WarningCircleIcon size={13} aria-hidden="true" />
            <span>{task.blockers[0].label}</span>
            <button type="button" onClick={onOpenRun}>
              查看阻塞
            </button>
          </p>
        ) : null}
      </div>

      <div className="task-actions">
        {enabledActions.map((action) => (
          <button
            key={action.kind}
            type="button"
            className={`task-action ${action.kind === 'cancel' ? 'is-danger' : ''}`}
            title={action.reason ?? `${action.label}（演示操作）`}
            onClick={() => onAction(action.kind)}
          >
            {action.label}
          </button>
        ))}
        <button type="button" className="task-action" onClick={onOpenPanel}>
          <ArrowSquareOutIcon size={13} aria-hidden="true" />
          面板
        </button>
      </div>
    </header>
  )
}
