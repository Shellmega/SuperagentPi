import {
  CopyIcon,
  MinusIcon,
  MoonIcon,
  SidebarSimpleIcon,
  SquareIcon,
  SunIcon,
  XIcon,
} from '@phosphor-icons/react'

export type ThemeMode = 'light' | 'dark'
export type WindowAction = 'minimize' | 'toggle-maximize' | 'close'

interface ChromeBarProps {
  projectName: string
  theme: ThemeMode
  sidebarCollapsed: boolean
  panelCollapsed: boolean
  maximized: boolean
  onToggleTheme: () => void
  onToggleSidebar: () => void
  onTogglePanel: () => void
  onWindowAction: (action: WindowAction) => void
}

export function ChromeBar({
  projectName,
  theme,
  sidebarCollapsed,
  panelCollapsed,
  maximized,
  onToggleTheme,
  onToggleSidebar,
  onTogglePanel,
  onWindowAction,
}: ChromeBarProps) {
  return (
    <div className="app-chrome electron-drag">
      <div className="chrome-left electron-no-drag">
        <button
          type="button"
          className="chrome-btn"
          title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
          aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
          onClick={onToggleSidebar}
        >
          <SidebarSimpleIcon size={14} weight="regular" />
        </button>
        <div className="chrome-brand">
          <span className="chrome-mark" aria-hidden="true">
            S
          </span>
          <span className="chrome-app">SuperAgentPi</span>
          <span className="chrome-sep">/</span>
          <span className="chrome-project">{projectName}</span>
        </div>
      </div>

      <div className="chrome-right electron-no-drag">
        <span className="chrome-demo" title="全部任务、运行与候选均为离线演示数据">
          <span className="chrome-demo-dot" aria-hidden="true" />
          演示
        </span>
        <button
          type="button"
          className="chrome-btn"
          title={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
          aria-label={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
          onClick={onToggleTheme}
        >
          {theme === 'light' ? <MoonIcon size={14} /> : <SunIcon size={14} />}
        </button>
        <button
          type="button"
          className="chrome-btn"
          title={panelCollapsed ? '展开右侧面板' : '收起右侧面板'}
          aria-label={panelCollapsed ? '展开右侧面板' : '收起右侧面板'}
          aria-pressed={!panelCollapsed}
          onClick={onTogglePanel}
        >
          <span style={{ transform: 'scaleX(-1)', display: 'inline-flex' }}>
            <SidebarSimpleIcon size={14} />
          </span>
        </button>
        <div className="window-controls" aria-label="窗口控制">
          <button
            type="button"
            className="window-control"
            title="最小化"
            aria-label="最小化"
            onClick={() => onWindowAction('minimize')}
          >
            <MinusIcon size={13} />
          </button>
          <button
            type="button"
            className="window-control"
            title={maximized ? '还原' : '最大化'}
            aria-label={maximized ? '还原' : '最大化'}
            onClick={() => onWindowAction('toggle-maximize')}
          >
            {maximized ? (
              <span style={{ transform: 'rotate(180deg)', display: 'inline-flex' }}>
                <CopyIcon size={12} />
              </span>
            ) : (
              <SquareIcon size={11} />
            )}
          </button>
          <button
            type="button"
            className="window-control is-close"
            title="关闭"
            aria-label="关闭"
            onClick={() => onWindowAction('close')}
          >
            <XIcon size={13} />
          </button>
        </div>
      </div>
    </div>
  )
}
