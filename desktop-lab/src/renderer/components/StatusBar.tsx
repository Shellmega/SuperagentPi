import type { RuntimeView, ShellInfo, TaskDetail, WorkspaceSnapshot } from '../../shared/dto'

interface StatusBarProps {
  snapshot: WorkspaceSnapshot
  task: TaskDetail | null
  runtime: RuntimeView | null
  shellInfo: ShellInfo | null
}

export function StatusBar({ snapshot, task, runtime, shellInfo }: StatusBarProps) {
  const running = snapshot.counts.running
  const attention = snapshot.counts.attention

  return (
    <footer className="statusbar" aria-label="应用状态">
      <div className="statusbar-group">
        <span className="statusbar-trigger">
          <span className="statusbar-dot is-live" aria-hidden="true" />
          就绪
        </span>
        <span className="statusbar-sep">·</span>
        <span>离线演示</span>
      </div>

      <div className="statusbar-group" style={{ marginLeft: 8 }}>
        <span>{running} 个运行中</span>
        <span className="statusbar-sep">·</span>
        <span>{attention} 个待处理</span>
        {task ? (
          <>
            <span className="statusbar-sep">·</span>
            <span className="statusbar-mono">{task.id}</span>
          </>
        ) : null}
      </div>

      <div className="statusbar-right">
        <span className="statusbar-mono">
          {runtime?.backendName ?? 'MockSuperAgentBackend'} · watermark {snapshot.watermark}
        </span>
        <span className="statusbar-sep">·</span>
        <span className="statusbar-mono">
          {shellInfo ? `Electron ${shellInfo.electron}` : 'Electron'} · app://pisa
        </span>
      </div>
    </footer>
  )
}
