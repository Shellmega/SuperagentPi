import { useMemo, useRef, useState } from 'react'
import {
  CaretDownIcon,
  FolderSimpleIcon,
  GearIcon,
  MagnifyingGlassIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react'
import type { TaskSummary, WorkspaceSnapshot } from '../../shared/dto'
import {
  TASK_FILTERS,
  countFilters,
  formatTime,
  matchesFilter,
  matchesSearch,
  stateMeta,
  type TaskFilterId,
} from '../../shared/states'

interface SidebarProps {
  snapshot: WorkspaceSnapshot
  selectedTaskId: string | null
  onSelect: (taskId: string) => void
  filter: TaskFilterId
  onFilterChange: (filter: TaskFilterId) => void
  search: string
  onSearchChange: (value: string) => void
  onSettings: () => void
}

interface ProjectGroup {
  project: string
  tasks: TaskSummary[]
}

export function Sidebar({
  snapshot,
  selectedTaskId,
  onSelect,
  filter,
  onFilterChange,
  search,
  onSearchChange,
  onSettings,
}: SidebarProps) {
  const searchRef = useRef<HTMLInputElement>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())
  const counts = useMemo(() => countFilters(snapshot.tasks), [snapshot.tasks])

  const visible = useMemo(
    () =>
      snapshot.tasks.filter(
        (task) => matchesFilter(task, filter) && matchesSearch(task, search),
      ),
    [snapshot.tasks, filter, search],
  )

  const groups = useMemo<ProjectGroup[]>(() => {
    const map = new Map<string, TaskSummary[]>()
    for (const task of visible) {
      const list = map.get(task.project) ?? []
      list.push(task)
      map.set(task.project, list)
    }
    return [...map.entries()].map(([project, tasks]) => ({ project, tasks }))
  }, [visible])

  const focusTask = (taskId: string) => {
    requestAnimationFrame(() => document.getElementById(`task-${taskId}`)?.focus())
  }

  const navigate = (taskId: string, delta: -1 | 1) => {
    const index = visible.findIndex((task) => task.id === taskId)
    if (index < 0) return
    const next = visible[Math.min(visible.length - 1, Math.max(0, index + delta))]
    if (!next || next.id === taskId) return
    onSelect(next.id)
    focusTask(next.id)
  }

  const filterDef = TASK_FILTERS.find((item) => item.id === filter)

  return (
    <aside className="sidebar" aria-label="项目与任务" tabIndex={-1}>
      <div className="sidebar-search-block">
        <div className="sidebar-search">
          <MagnifyingGlassIcon size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              if (search) onSearchChange('')
              else event.currentTarget.blur()
            }}
            placeholder="搜索任务或项目"
            aria-label="搜索任务或项目"
            spellCheck={false}
          />
          {search ? (
            <button
              type="button"
              className="sidebar-clear"
              aria-label="清空搜索"
              onClick={() => {
                onSearchChange('')
                searchRef.current?.focus()
              }}
            >
              <XIcon size={12} />
            </button>
          ) : null}
        </div>
      </div>

      <div className="sidebar-scroll">
        <section className="sidebar-section" aria-label="收件箱">
          <div className="sidebar-section-head">
            <span className="sidebar-section-title">收件箱</span>
            <span className="sidebar-section-count">{counts.attention}</span>
          </div>
          <button
            type="button"
            className={`sidebar-attention-row ${filter === 'attention' ? 'is-active' : ''}`}
            aria-pressed={filter === 'attention'}
            onClick={() => onFilterChange(filter === 'attention' ? 'all' : 'attention')}
          >
            <WarningCircleIcon size={14} aria-hidden="true" />
            <span className="sidebar-attention-label">需要我处理</span>
            <span className="sidebar-attention-count">{counts.attention}</span>
          </button>
        </section>

        <section className="sidebar-section" aria-label="项目任务">
          <div className="sidebar-section-head">
            <span className="sidebar-section-title">项目</span>
            <span className="sidebar-section-spacer" />
            <select
              className="sidebar-filter"
              value={filter}
              onChange={(event) => onFilterChange(event.target.value as TaskFilterId)}
              aria-label="任务筛选"
              title={filterDef?.title}
            >
              {TASK_FILTERS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>

          {groups.length === 0 ? (
            <div className="sidebar-empty">
              <p>没有匹配的演示任务。</p>
              <button
                type="button"
                className="panel-link"
                onClick={() => {
                  onFilterChange('all')
                  onSearchChange('')
                }}
              >
                清除筛选
              </button>
            </div>
          ) : (
            groups.map((group) => (
              <div className="sidebar-project" key={group.project}>
                <button
                  type="button"
                  className="sidebar-project-head"
                  aria-expanded={!collapsedGroups.has(group.project)}
                  onClick={() =>
                    setCollapsedGroups((current) => {
                      const next = new Set(current)
                      if (next.has(group.project)) next.delete(group.project)
                      else next.add(group.project)
                      return next
                    })
                  }
                >
                  <CaretDownIcon
                    size={11}
                    aria-hidden="true"
                    style={{
                      transform: collapsedGroups.has(group.project) ? 'rotate(-90deg)' : undefined,
                      transition: 'transform 160ms var(--motion-ease)',
                    }}
                  />
                  <FolderSimpleIcon size={13} aria-hidden="true" />
                  <span className="sidebar-project-name">{group.project}</span>
                  <span className="sidebar-project-count">{group.tasks.length}</span>
                </button>
                {collapsedGroups.has(group.project) ? null : (
                  <div role="listbox" aria-label={`${group.project} 任务`} className="task-list">
                    {group.tasks.map((task) => {
                      const meta = stateMeta(task.state)
                      return (
                        <button
                          key={task.id}
                          id={`task-${task.id}`}
                          type="button"
                          role="option"
                          aria-selected={task.id === selectedTaskId}
                          tabIndex={task.id === selectedTaskId ? 0 : -1}
                          className={`task-row ${task.id === selectedTaskId ? 'is-selected' : ''}`}
                          title={task.goal}
                          onClick={() => onSelect(task.id)}
                          onKeyDown={(event) => {
                            if (event.key === 'ArrowDown') {
                              event.preventDefault()
                              navigate(task.id, 1)
                            } else if (event.key === 'ArrowUp') {
                              event.preventDefault()
                              navigate(task.id, -1)
                            } else if (event.key === 'Home' && visible[0]) {
                              event.preventDefault()
                              onSelect(visible[0].id)
                              focusTask(visible[0].id)
                            } else if (event.key === 'End' && visible.length > 0) {
                              event.preventDefault()
                              const last = visible[visible.length - 1]
                              onSelect(last.id)
                              focusTask(last.id)
                            }
                          }}
                        >
                          <span
                            className="task-state-dot"
                            data-tone={meta.tone}
                            aria-hidden="true"
                          />
                          <span className="task-main">
                            <span className="task-title">{task.title}</span>
                            <span className="task-meta">
                              {meta.shortLabel}
                              {task.candidateVersion ? ` · 候选 v${task.candidateVersion}` : ''}
                              {` · ${formatTime(task.updatedAt)}`}
                            </span>
                          </span>
                          {task.needsAttention ? (
                            <span
                              className="task-attention"
                              title={task.attentionLabel ?? '需要处理'}
                              aria-label={task.attentionLabel ?? '需要处理'}
                            />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            ))
          )}
        </section>
      </div>

      <div className="sidebar-footer">
        <button type="button" className="sidebar-settings" onClick={onSettings}>
          <GearIcon size={14} aria-hidden="true" />
          设置
        </button>
        <div className="sidebar-footer-note">离线演示夹具 · 不读取任务数据库</div>
      </div>
    </aside>
  )
}
