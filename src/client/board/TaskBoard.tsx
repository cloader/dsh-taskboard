/**
 * The main board view: toolbar (project filter, urgency chips, secondary tab,
 * composer), five status columns, the detail pane, and the new-task modal.
 *
 * @module dsh-taskboard/client/board/TaskBoard
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { BoardController, ControllerState } from '../controller.ts'
import type { TaskStatus, Urgency } from '../../shared/protocol.ts'
import { MAIN_STATUSES, canTransition, completedDisplayLimitOf } from '../../shared/protocol.ts'
import { PLUGIN_VERSION } from '../../shared/version.ts'
import { COLUMN_KEYS, URGENCY_KEYS } from './labels.ts'
import type { TaskboardDict } from '../i18n/zh.ts'
import { useT } from '../i18n/runtime.ts'
import { localizeBuiltinName, localizeBuiltinTask } from '../i18n/templates.ts'
import { categoryLabel, groupTemplatesByCategory } from '../template-categories.ts'
import { fmtTime, isStaleClaim } from './format.ts'
import { boardHumanWaiting, type BoardTask } from '../../shared/board-card.ts'
import { DRAG_TYPE, TaskCard } from './TaskCard.tsx'
import { TaskDetail } from './TaskDetail.tsx'
import { TaskFormModal } from './TaskFormModal.tsx'
import { SettingsModal } from './SettingsModal.tsx'
import { TeamPanel } from './TeamPanel.tsx'
import { ImportModal } from './ImportModal.tsx'
import { TemplateManager } from './TemplateManager.tsx'
import { useAlert } from './AlertModal.tsx'

/** Urgency sort rank (urgent first). */
const URGENCY_RANK: Record<Urgency, number> = { urgent: 0, normal: 1, relaxed: 2 }

/** Apply the active filters + search + sort to a task list. */
export function filterTasks(state: ControllerState, tasks: BoardTask[]): BoardTask[] {
  const q = state.search.trim().toLowerCase()
  const filtered = tasks.filter(t =>
    (state.filters.workspaceId === undefined || t.workspaceId === state.filters.workspaceId)
    && (state.filters.urgencies.length === 0 || state.filters.urgencies.includes(t.urgency))
    && (q.length === 0 || t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q)))
  if (state.sortBy === 'default') return filtered
  const sorted = [...filtered]
  if (state.sortBy === 'updated') sorted.sort((a, b) => b.updatedAt - a.updatedAt)
  else if (state.sortBy === 'created') sorted.sort((a, b) => b.createdAt - a.createdAt)
  else if (state.sortBy === 'urgency') sorted.sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] || b.updatedAt - a.updatedAt)
  else if (state.sortBy === 'title') sorted.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }))
  return sorted
}

/** Sort completed tasks newest-first by update/settle time (fallback to created time, then id). */
export function sortDoneTasks(tasks: BoardTask[]): BoardTask[] {
  return [...tasks].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id))
}

export interface WorkspaceTaskGroup {
  workspaceId: string | undefined
  workspaceName: string
  tasks: BoardTask[]
}

/** Resolve display name for a workspace. */
export function resolveWorkspaceName(
  workspaceId: string | undefined,
  workspaces: Array<{ id: string; title?: string; path?: string }>,
  unassignedLabel: string,
): string {
  if (!workspaceId) return unassignedLabel
  const ws = workspaces.find(w => w.id === workspaceId)
  if (ws?.title && ws.title.trim().length > 0) return ws.title.trim()
  if (ws?.path && ws.path.trim().length > 0) {
    const trimmed = ws.path.trim().replace(/[/\\]+$/, '')
    const base = trimmed.split(/[/\\]/).filter(Boolean).pop()
    return base || trimmed
  }
  return workspaceId.slice(0, 8)
}

export type GroupSortOrder = 'name' | 'latestTask' | 'updated' | 'created' | 'urgency'

/** Group a list of tasks by workspace and sort the groups according to the given order. */
export function groupAndSortTasksByWorkspace(
  tasks: BoardTask[],
  workspaces: Array<{ id: string; title?: string; path?: string }>,
  unassignedLabel: string,
  sortOrder: GroupSortOrder = 'name',
): WorkspaceTaskGroup[] {
  const map = new Map<string, WorkspaceTaskGroup>()

  for (const task of tasks) {
    const key = task.workspaceId || ''
    let group = map.get(key)
    if (group === undefined) {
      const name = resolveWorkspaceName(task.workspaceId, workspaces, unassignedLabel)
      group = {
        workspaceId: task.workspaceId,
        workspaceName: name,
        tasks: [],
      }
      map.set(key, group)
    }
    group.tasks.push(task)
  }

  const list = Array.from(map.values())

  // Ensure tasks inside each group are properly sorted according to sortOrder
  if (sortOrder === 'latestTask' || sortOrder === 'updated') {
    for (const group of list) {
      group.tasks.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    }
  } else if (sortOrder === 'created') {
    for (const group of list) {
      group.tasks.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
    }
  }

  list.sort((a, b) => {
    if (sortOrder === 'latestTask' || sortOrder === 'updated') {
      const aTime = a.tasks.length > 0 ? Math.max(...a.tasks.map(t => t.updatedAt)) : 0
      const bTime = b.tasks.length > 0 ? Math.max(...b.tasks.map(t => t.updatedAt)) : 0
      if (bTime !== aTime) return bTime - aTime
      if (!a.workspaceId && b.workspaceId) return 1
      if (a.workspaceId && !b.workspaceId) return -1
      return a.workspaceName.localeCompare(b.workspaceName, undefined, { numeric: true, sensitivity: 'base' })
    }

    if (sortOrder === 'created') {
      const aTime = a.tasks.length > 0 ? Math.max(...a.tasks.map(t => t.createdAt)) : 0
      const bTime = b.tasks.length > 0 ? Math.max(...b.tasks.map(t => t.createdAt)) : 0
      if (bTime !== aTime) return bTime - aTime
      if (!a.workspaceId && b.workspaceId) return 1
      if (a.workspaceId && !b.workspaceId) return -1
      return a.workspaceName.localeCompare(b.workspaceName, undefined, { numeric: true, sensitivity: 'base' })
    }

    if (sortOrder === 'urgency') {
      const aRank = a.tasks.length > 0 ? Math.min(...a.tasks.map(t => URGENCY_RANK[t.urgency])) : 999
      const bRank = b.tasks.length > 0 ? Math.min(...b.tasks.map(t => URGENCY_RANK[t.urgency])) : 999
      if (aRank !== bRank) return aRank - bRank
      const aTime = a.tasks.length > 0 ? Math.max(...a.tasks.map(t => t.updatedAt)) : 0
      const bTime = b.tasks.length > 0 ? Math.max(...b.tasks.map(t => t.updatedAt)) : 0
      if (bTime !== aTime) return bTime - aTime
      if (!a.workspaceId && b.workspaceId) return 1
      if (a.workspaceId && !b.workspaceId) return -1
      return a.workspaceName.localeCompare(b.workspaceName, undefined, { numeric: true, sensitivity: 'base' })
    }

    // Default 'name' sort: alphabetical by workspace name, unassigned pinned to the bottom
    if (!a.workspaceId && b.workspaceId) return 1
    if (a.workspaceId && !b.workspaceId) return -1
    return a.workspaceName.localeCompare(b.workspaceName, undefined, { numeric: true, sensitivity: 'base' })
  })

  return list
}

/**
 * The board view root.
 * @param controller - the controller.
 */
export function TaskBoard({ controller }: { controller: BoardController }) {
  const t = useT()
  const [teamOpen, setTeamOpen] = useState(false)
  const state = useSyncExternalStore(
    cb => controller.subscribe(cb),
    () => controller.getSnapshot(),
  )
  // Minute ticker: re-renders stale-claim highlights even without ledger changes.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const [onlyNeedsHuman, setOnlyNeedsHuman] = useState(false)
  const allLive = filterTasks(state, state.ledger.tasks.filter(t => t.trashedAt === undefined))
  const needsHumanCount = allLive.filter(task => boardHumanWaiting(task).needs).length
  const live = onlyNeedsHuman ? allLive.filter(task => boardHumanWaiting(task).needs) : allLive
  const selected = state.selectedTask
  const detailPanelRef = useRef<HTMLDivElement>(null)

  // Click-outside-to-dismiss: clicking outside the detail panel deselects the task.
  useEffect(() => {
    if (state.selectedId === undefined) return

    const onPointerDown = (e: PointerEvent | MouseEvent): void => {
      const panel = detailPanelRef.current
      if (panel === null) return

      const target = e.target as HTMLElement | null
      if (target === null) return

      // Inside detail panel: never dismiss
      if (panel.contains(target)) return

      // Clicking another task card: let card's onClick handle selection switch directly
      if (target.closest('.dsh-atb-card')) return

      // Modals, dropdown menus, context menus: keep existing modal behaviors untouched
      if (target.closest('.dsh-atb-modal, .dsh-atb-modal-backdrop, .dsh-atb-alert-backdrop, .dsh-atb-newmenu-backdrop, .dsh-atb-newmenu, .dsh-atb-dropdown, .dsh-atb-btn-menu')) return

      controller.select(undefined)
    }

    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [state.selectedId, controller])
  const { alert: showAlert, el: alertEl } = useAlert()
  // + 新建任务 ▼ dropdown: blank / templates / manage.
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const newMenuRef = useRef<HTMLDivElement>(null)
  const closeMenu = (): void => setNewMenuOpen(false)
  useLayoutEffect(() => {
    const menu = newMenuRef.current
    const board = menu?.closest('.dsh-atb-board')
    const toolbar = menu?.closest('.dsh-atb-toolbar')
    if (menu == null || board == null || toolbar == null) return
    const fitMenu = () => {
      const bottom = Math.min(window.innerHeight, board.getBoundingClientRect().bottom)
      const available = Math.max(0, bottom - menu.getBoundingClientRect().top - 8)
      menu.style.maxHeight = `${available}px`
    }
    fitMenu()
    window.addEventListener('resize', fitMenu)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fitMenu)
    observer?.observe(board)
    observer?.observe(toolbar)
    return () => {
      window.removeEventListener('resize', fitMenu)
      observer?.disconnect()
    }
  }, [newMenuOpen])
  // ⬇ 导出 ▼ dropdown (0.5.1): whole-ledger JSON backup or task-list CSV.
  const [exportOpen, setExportOpen] = useState(false)
  const closeExport = (): void => setExportOpen(false)
  // Fold/expand toggle for completed tasks (0.8.8)
  const [doneExpanded, setDoneExpanded] = useState(false)

  return (
    <div className="dsh-atb-board">
      <div className="dsh-atb-toolbar">
        <h2 className="dsh-atb-title">{t('board.title')}</h2>
        <button type="button" className="dsh-atb-btn" onClick={() => setTeamOpen(true)}>{t('board.team')}</button>
        <span className="dsh-atb-count">{t('board.count.tasks', { n: live.length, rev: state.ledger.revision })}</span>
        <div className="dsh-atb-newmenu">
          <button
            type="button"
            className="dsh-atb-btn"
            data-primary="true"
            onClick={() => {
              const next = !newMenuOpen
              setNewMenuOpen(next)
              if (next) controller.prepareTemplateMenu()
            }}
          >
            {t('board.action.newTask')}
          </button>
          {newMenuOpen && (
            <>
              <div className="dsh-atb-newmenu-backdrop" onClick={closeMenu} />
              <div className="dsh-atb-newmenu-list dsh-atb-newmenu-list-tasks" ref={newMenuRef}>
                <button type="button" className="dsh-atb-newmenu-opt" onClick={() => { closeMenu(); controller.setComposer(true) }}>{t('board.action.blankTask')}</button>
                <div className="dsh-atb-newmenu-templates">
                  {groupTemplatesByCategory(state.templates).map(group => (
                    <div key={group.category ?? '\u0000'} className="dsh-atb-newmenu-catgroup">
                      <div className="dsh-atb-newmenu-cat">{categoryLabel(group.category, t)} ({group.templates.length})</div>
                      {group.templates.map(tpl => {
                        const name = localizeBuiltinName(tpl)
                        const spec = localizeBuiltinTask(tpl)
                        return (
                          <button
                            key={tpl.id}
                            type="button"
                            className="dsh-atb-newmenu-opt"
                            title={spec.description !== undefined && spec.description.length > 0 ? spec.description.slice(0, 120) : name}
                            onClick={() => { closeMenu(); controller.newFromTemplate(spec) }}
                          >
                            {name}
                          </button>
                        )
                      })}
                    </div>
                  ))}
                </div>
                <div className="dsh-atb-newmenu-sep" />
                <button type="button" className="dsh-atb-newmenu-opt" onClick={() => { closeMenu(); controller.openTemplateManager() }}>{t('board.action.manageTemplates')}</button>
              </div>
            </>
          )}
        </div>
        <div className="dsh-atb-spacer" />
        <input
          className="dsh-atb-input dsh-atb-search"
          value={state.search}
          placeholder={t('board.search.placeholder')}
          spellCheck={false}
          onChange={e => controller.setSearch(e.target.value)}
        />
        <select
          className="dsh-atb-select"
          value={state.filters.workspaceId ?? ''}
          onChange={e => controller.setWorkspaceFilter(e.target.value === '' ? undefined : e.target.value)}
        >
          <option value="">{t('board.filter.allProjects')}</option>
          {state.workspaces.map(ws => <option key={ws.id} value={ws.id}>{ws.title || ws.path}</option>)}
        </select>
        <select
          className="dsh-atb-select"
          value={state.sortBy}
          title={t('board.sort.title')}
          onChange={e => controller.setSortBy(e.target.value as typeof state.sortBy)}
        >
          <option value="default">{t('board.sort.default')}</option>
          <option value="updated">{t('board.sort.updated')}</option>
          <option value="urgency">{t('board.sort.urgency')}</option>
          <option value="created">{t('board.sort.created')}</option>
          <option value="title">{t('board.sort.byTitle')}</option>
        </select>
        {(['urgent', 'normal', 'relaxed'] as const).map(u => (
          <button
            key={u}
            type="button"
            className="dsh-atb-chip"
            data-urgency={u}
            data-on={state.filters.urgencies.includes(u)}
            onClick={() => controller.toggleUrgency(u)}
          >
            <span className="dsh-atb-dot" data-urgency={u} />
            {t(URGENCY_KEYS[u])}
          </button>
        ))}
        <button
          type="button"
          className="dsh-atb-chip"
          data-kind="needs-human-filter"
          data-on={onlyNeedsHuman}
          aria-pressed={onlyNeedsHuman}
          style={onlyNeedsHuman ? { background: "#f59e0b", color: "#fff", borderColor: "#d97706", fontWeight: 600 } : undefined}
          title={t("board.filter.needsHumanTitle")}
          onClick={() => {
            if (!onlyNeedsHuman && state.secondaryOpen) controller.toggleSecondary()
            setOnlyNeedsHuman(!onlyNeedsHuman)
          }}
        >
          🙋 {t("board.filter.needsHuman")} {needsHumanCount > 0 ? `(${needsHumanCount})` : ""}
        </button>
        <button type="button" className="dsh-atb-btn" onClick={() => controller.toggleSecondary()}>
          {state.secondaryOpen ? t('board.action.backToBoard') : t('board.action.otherTasks')}
        </button>
        <button type="button" className="dsh-atb-btn" title={t('board.action.settingsTitle')} onClick={() => controller.openSettings()}>{t('board.action.settings')}</button>
        <button type="button" className="dsh-atb-btn" title={t('board.action.diagTitle')} onClick={() => controller.openDiagnostics()}>{t('board.action.diag')}</button>
        <button type="button" className="dsh-atb-btn" title={t('board.action.importTitle')} onClick={() => controller.openImport()}>{t('board.action.import')}</button>
        <div className="dsh-atb-newmenu">
          <button
            type="button"
            className="dsh-atb-btn"
            title={t('board.action.exportTitle')}
            onClick={() => setExportOpen(!exportOpen)}
          >
            {t('board.action.export')}
          </button>
          {exportOpen && (
            <>
              <div className="dsh-atb-newmenu-backdrop" onClick={closeExport} />
              <div className="dsh-atb-newmenu-list">
                <button
                  type="button"
                  className="dsh-atb-newmenu-opt"
                  title={t('board.export.jsonTitle')}
                  onClick={() => { closeExport(); void controller.exportJson() }}
                >
                  {t('board.export.json')}
                </button>
                <button
                  type="button"
                  className="dsh-atb-newmenu-opt"
                  title={t('board.export.csvTitle')}
                  onClick={() => { closeExport(); void controller.exportCsv() }}
                >
                  {t('board.export.csv')}
                </button>
              </div>
            </>
          )}
        </div>
        <a
          className="dsh-atb-ver"
          href="https://github.com/cloader/dsh-taskboard"
          target="_blank"
          rel="noopener noreferrer"
        >
          V{PLUGIN_VERSION}
        </a>
      </div>

      {state.error !== undefined && <div className="dsh-atb-error">{state.error}</div>}

      {state.secondaryOpen
        ? <SecondaryTab controller={controller} tasks={filterTasks(state, state.ledger.tasks)} />
        : (
          <div className="dsh-atb-columns">
            {MAIN_STATUSES.map(status => {
              const rawColumnTasks = live.filter(t => t.status === status)
              const isBacklog = status === 'backlog'
              const isTodo = status === 'todo'
              const isDone = status === 'done'
              const columnTasks = isDone && state.sortBy !== 'title'
                ? sortDoneTasks(rawColumnTasks)
                : rawColumnTasks

              const onDragOver = (e: React.DragEvent<HTMLElement>) => {
                if (e.dataTransfer.types.includes(DRAG_TYPE)) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  e.currentTarget.dataset.dragover = 'true'
                }
              }
              const onDragLeave = (e: React.DragEvent<HTMLElement>) => {
                delete e.currentTarget.dataset.dragover
              }
              const onDrop = (e: React.DragEvent<HTMLElement>) => {
                e.preventDefault()
                delete e.currentTarget.dataset.dragover
                const id = e.dataTransfer.getData(DRAG_TYPE)
                if (id.length === 0) return
                const task = state.ledger.tasks.find(t => t.id === id)
                if (task === undefined || task.status === status) return
                if (!canTransition(task.status, status)) {
                  showAlert(t('board.drag.forbidden', { from: t(COLUMN_KEYS[task.status]), to: t(COLUMN_KEYS[status]) }))
                  return
                }
                void controller.move(id, task.version, status)
              }

              const isCollapsed = (isBacklog && state.backlogCollapsed)
                || (isTodo && state.todoCollapsed)
                || (isDone && state.doneCollapsed)
              if (isCollapsed) {
                const expandTitle = isBacklog ? t('board.column.expandBacklog')
                  : isTodo ? t('board.column.expandTodo')
                  : t('board.column.expandDone')
                const onExpand = () => {
                  if (isBacklog) controller.setBacklogCollapsed(false)
                  else if (isTodo) controller.setTodoCollapsed(false)
                  else controller.setDoneCollapsed(false)
                }
                const count = isDone ? (state.doneCount ?? columnTasks.length) : columnTasks.length

                return (
                  <div
                    className="dsh-atb-column"
                    key={status}
                    data-collapsed="true"
                    onDragOver={onDragOver}
                    onDragLeave={onDragLeave}
                    onDrop={onDrop}
                  >
                    <div
                      className="dsh-atb-col-collapsed-bar"
                      title={expandTitle}
                      onClick={onExpand}
                    >
                      <button
                        type="button"
                        className="dsh-atb-colfoldbtn"
                        title={expandTitle}
                        onClick={(e) => {
                          e.stopPropagation()
                          onExpand()
                        }}
                      >
                        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
                          <path d="M6 3.5a.5.5 0 0 1 .854-.354l4 4a.5.5 0 0 1 0 .708l-4 4A.5.5 0 0 1 6 11.5v-8z" />
                        </svg>
                      </button>
                      <div className="dsh-atb-col-collapsed-title">
                        <span className="dsh-atb-dot" data-status={status} />
                        <span className="dsh-atb-col-collapsed-text">{t(COLUMN_KEYS[status])}</span>
                      </div>
                      <span className="dsh-atb-colcount">{count}</span>
                    </div>
                  </div>
                )
              }

              const doneLimit = completedDisplayLimitOf(state.ledger.settings)
              const isSearching = state.search.trim().length > 0
              const isFolded = isDone && !isSearching && !doneExpanded && columnTasks.length > doneLimit
              const visibleTasks = isFolded ? columnTasks.slice(0, doneLimit) : columnTasks
              const foldedCount = columnTasks.length - visibleTasks.length
              const groupSortOrder: GroupSortOrder = isDone
                ? (state.sortBy === 'title' ? 'name' : 'latestTask')
                : (state.sortBy === 'updated' ? 'updated'
                    : state.sortBy === 'created' ? 'created'
                    : state.sortBy === 'urgency' ? 'urgency'
                    : 'name')
              const workspaceGroups = groupAndSortTasksByWorkspace(
                visibleTasks,
                state.workspaces,
                t('board.workspace.unassigned'),
                groupSortOrder,
              )

              return (
                <div
                  className="dsh-atb-column"
                  key={status}
                  onDragOver={onDragOver}
                  onDragLeave={onDragLeave}
                  onDrop={onDrop}
                >
                  <div className="dsh-atb-colhead">
                    <span className="dsh-atb-dot" data-status={status} />
                    {t(COLUMN_KEYS[status])}
                    <span className="dsh-atb-colcount">{columnTasks.length}</span>
                    {status === 'in_progress' && (
                      <button
                        type="button"
                        className="dsh-atb-queuechip"
                        title={t('queue.panel.title')}
                        data-bad={(state.queue?.depth ?? 0) > 0 ? 'true' : undefined}
                        onClick={() => controller.openQueuePanel()}
                      >{t('board.queue.chip', { n: state.queue?.depth ?? 0 })}</button>
                    )}
                    {isBacklog && (
                      <button
                        type="button"
                        className="dsh-atb-colfoldbtn"
                        title={t('board.column.collapseBacklog')}
                        onClick={() => controller.setBacklogCollapsed(true)}
                      >
                        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
                          <path d="M10 3.5a.5.5 0 0 0-.854-.354l-4 4a.5.5 0 0 0 0 .708l4 4a.5.5 0 0 0 .854-.354v-8z" />
                        </svg>
                      </button>
                    )}
                    {isTodo && (
                      <button
                        type="button"
                        className="dsh-atb-colfoldbtn"
                        title={t('board.column.collapseTodo')}
                        onClick={() => controller.setTodoCollapsed(true)}
                      >
                        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
                          <path d="M10 3.5a.5.5 0 0 0-.854-.354l-4 4a.5.5 0 0 0 0 .708l4 4a.5.5 0 0 0 .854-.354v-8z" />
                        </svg>
                      </button>
                    )}
                    {isDone && (
                      <button
                        type="button"
                        className="dsh-atb-colfoldbtn"
                        title={t('board.column.collapseDone')}
                        onClick={() => controller.setDoneCollapsed(true)}
                      >
                        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
                          <path d="M10 3.5a.5.5 0 0 0-.854-.354l-4 4a.5.5 0 0 0 0 .708l4 4a.5.5 0 0 0 .854-.354v-8z" />
                        </svg>
                      </button>
                    )}
                  </div>
                  <div className="dsh-atb-cards">
                    {workspaceGroups.map(group => (
                      <div className="dsh-atb-ws-group" key={group.workspaceId ?? 'unassigned'}>
                        <button type="button" className="dsh-atb-ws-group-head"
                          aria-expanded={!controller.isWorkspaceGroupCollapsed(status, group.workspaceId)}
                          aria-label={t(controller.isWorkspaceGroupCollapsed(status, group.workspaceId) ? 'board.workspace.expand' : 'board.workspace.collapse', { name: group.workspaceName })}
                          title={group.workspaceName}
                          onClick={() => controller.toggleWorkspaceGroup(status, group.workspaceId)}>
                          <svg className="dsh-atb-ws-group-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m5 3 5 5-5 5" /></svg>
                          <span className="dsh-atb-ws-group-icon">
                            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M1.5 3.5a1 1 0 0 1 1-1h3.5a1 1 0 0 1 .8.4L8 4.5h5.5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-8z" />
                            </svg>
                          </span>
                          <span className="dsh-atb-ws-group-name">{group.workspaceName}</span>
                          <span className="dsh-atb-ws-group-count">{group.tasks.length}</span>
                        </button>
                        <div className="dsh-atb-ws-group-cards" hidden={controller.isWorkspaceGroupCollapsed(status, group.workspaceId)}>
                          {group.tasks.map(task => (
                            <TaskCard
                              key={task.id}
                              task={task}
                              controller={controller}
                              draggable
                              now={now}
                              onAlert={showAlert}
                            />
                          ))}
                        </div>
                      </div>
                    ))}
                    {columnTasks.length === 0 && <div className="dsh-atb-empty">{t('board.empty')}</div>}
                    {isDone && !isSearching && columnTasks.length > doneLimit && (
                      <div className="dsh-atb-done-foldbar">
                        {!doneExpanded ? (
                          <>
                            <span className="dsh-atb-done-foldtip">{t('board.done.folded', { n: foldedCount })}</span>
                            <button
                              type="button"
                              className="dsh-atb-btn dsh-atb-done-foldbtn"
                              onClick={() => setDoneExpanded(true)}
                            >
                              {t('board.done.expandAll')}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="dsh-atb-btn dsh-atb-done-foldbtn"
                            onClick={() => setDoneExpanded(false)}
                          >
                            {t('board.done.collapse')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

      {state.selectedId !== undefined && (
        <div ref={detailPanelRef} className="dsh-atb-detailpanel">
          {/* key: remount per task — without it, confirm states and comment
              drafts leak across task switches (review P0). */}
          {state.detailError && <div className="dsh-atb-error">{state.detailError} <button type="button" onClick={() => controller.select(state.selectedId)}>{t('shared.retry')}</button></div>}
          {selected !== undefined ? <TaskDetail key={selected.id} task={selected} controller={controller} now={now} /> : !state.detailError && <div>{t('shared.loading')}</div>}
        </div>
      )}

      {state.composerOpen && (state.editingId === undefined || state.editingTask !== undefined) && (
        <TaskFormModal
          controller={controller}
          task={state.editingTask}
        />
      )}

      {state.diagOpen && <DiagnosticsPanel controller={controller} />}

      {state.queueOpen && <QueuePanel controller={controller} onAlert={showAlert} />}

      {teamOpen && <TeamPanel workspaces={state.workspaces.map(ws => ({ id: ws.id, name: ws.title || ws.path }))} onClose={() => setTeamOpen(false)} />}
      {state.settingsOpen && <SettingsModal controller={controller} />}

      {state.importOpen && <ImportModal controller={controller} />}

      {state.tplManagerOpen && <TemplateManager controller={controller} />}

      {alertEl}
    </div>
  )
}

/** 📋 Execution-queue popup (in-progress column chip): depth, oldest wait, and a
 *  double-confirm "clear queue" that drops every durable queue entry. */
function QueuePanel({ controller, onAlert }: { controller: BoardController; onAlert: (msg: string) => void }) {
  const t = useT()
  const state = controller.getSnapshot()
  const queue = state.queue
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const depth = queue?.depth ?? 0
  const wait = queue?.oldestWaitMinutes
  useEffect(() => controller.watchQueue(), [controller])
  const runtime = queue?.runtime
  const retriesDisabled = runtime && runtime.exhausted > 0 && !runtime.recovering
  const task = runtime?.taskId && state.ledger.tasks.find(item => item.id === runtime.taskId)
  const phaseKey: keyof TaskboardDict = runtime?.capacityGate && runtime.phase === 'blocked'
    ? `queue.${runtime.capacityGate}` : `queue.phase.${runtime?.phase ?? 'idle'}`
  const clear = async (): Promise<void> => {
    if (!armed) { setArmed(true); return }
    setBusy(true)
    const result = await controller.clearQueue()
    setBusy(false)
    setArmed(false)
    if (result !== undefined) {
      onAlert(t('queue.cleared', { n: result.cleared }))
      controller.closeQueuePanel()
    }
  }
  return (
    <div className="dsh-atb-modal-backdrop" onClick={e => { if (e.target === e.currentTarget) controller.closeQueuePanel() }}>
      <div className="dsh-atb-modal dsh-atb-queuepanel" role="dialog" aria-modal="true" aria-label={t('queue.panel.title')}>
        <div className="dsh-atb-modal-head">
          <span className="dsh-atb-modal-headicon">📋</span>
          <div className="dsh-atb-modal-headtext">
            <h3>{t('queue.panel.title')}</h3>
          </div>
          <button type="button" className="dsh-atb-modal-close" aria-label={t('shared.close')} onClick={() => controller.closeQueuePanel()}>✕</button>
        </div>
        <div className="dsh-atb-modal-body">
          <div className="dsh-atb-diag-grid">
            <div className="dsh-atb-diag-item" data-bad={depth > 0 ? 'true' : undefined}><b>{depth}</b><span>{t('queue.depth')}</span></div>
            <div className="dsh-atb-diag-item" data-bad={wait !== undefined && wait > 5 ? 'true' : undefined}><b>{wait ?? 0}m</b><span>{t('queue.wait')}</span></div>
            {runtime && <>
              <div className="dsh-atb-diag-item" data-bad={runtime.inFlight >= queue.maxConcurrent}><b>{runtime.inFlight} / {queue.maxConcurrent}</b><span>{t('queue.usage')}</span></div>
              <div className="dsh-atb-diag-item" data-bad={runtime.ledgerRunning >= queue.maxConcurrent}><b>{runtime.ledgerRunning}</b><span>{t('queue.running')}</span></div>
              <div className="dsh-atb-diag-item"><b>{runtime.starting}</b><span>{t('queue.starting')}</span></div>
              <div className="dsh-atb-diag-item"><b>{runtime.settling}</b><span>{t('queue.settling')}</span></div>
              <div className="dsh-atb-diag-item" data-bad={runtime.exhausted > 0}>
                <b>{retriesDisabled ? runtime.exhausted : runtime.recovering ?? 0}</b>
                <span>{retriesDisabled ? t('queue.exhausted') : t('queue.recovering')}</span>
              </div>
              <div className="dsh-atb-diag-item" data-bad={runtime.oldestSettlementMs >= 60_000}><b>{Math.floor(runtime.oldestSettlementMs / 1000)}s</b><span>{t('queue.oldest')}</span></div>
            </>}
          </div>
          {runtime && <>
            <dl className="dsh-atb-queue-status">
              <dt>{t('queue.phase')}</dt><dd>{t(phaseKey)}{runtime.phase !== 'idle' && ` · ${Math.floor(runtime.phaseMs / 1000)}s`}</dd>
              {runtime.taskId && <><dt>{t('queue.current')}</dt><dd title={runtime.taskId}>{task ? task.title : runtime.taskId}</dd></>}
              {runtime.nextRecoveryAt !== undefined && <>
                <dt>{t('queue.nextRecovery')}</dt>
                <dd><time dateTime={new Date(runtime.nextRecoveryAt).toISOString()}>{new Date(runtime.nextRecoveryAt).toLocaleTimeString()}</time></dd>
              </>}
              <dt>{t('queue.last')}</dt><dd>{fmtTime(runtime.lastDispatchAt) || '—'}</dd>
              <dt>{t('queue.pass')}</dt><dd>{runtime.dispatched} / {runtime.reservationMisses}</dd>
            </dl>
            <small>{t('queue.hint')}</small>
          </>}
          {state.queueStale && <div role="alert">{t('queue.stale')}</div>}
          <div className="dsh-atb-queuepanel-actions">
            <button
              type="button"
              className="dsh-atb-btn"
              disabled={depth === 0 || busy}
              data-armed={armed ? 'true' : undefined}
              onClick={() => { void clear() }}
            >{armed ? t('queue.confirm') : t('queue.clear')}</button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** ⚙ Health-diagnostics panel (plan §3.6): ledger basics + orphan worktrees + one-click cleanup. */
function DiagnosticsPanel({ controller }: { controller: BoardController }) {
  const t = useT()
  const state = controller.getSnapshot()
  const diag = state.diagnostics
  const wsName = (id: string): string => {
    const ws = state.workspaces.find(w => w.id === id)
    return ws?.title ?? ws?.path ?? id.slice(0, 8)
  }
  return (
    <div className="dsh-atb-modal-backdrop" onClick={e => { if (e.target === e.currentTarget) controller.closeDiagnostics() }}>
      <div className="dsh-atb-modal dsh-atb-diag" role="dialog" aria-modal="true" aria-label={t('diag.title')}>
        <div className="dsh-atb-modal-head">
          <span className="dsh-atb-modal-headicon">⚙</span>
          <div className="dsh-atb-modal-headtext">
            <h3>{t('diag.title')}</h3>
            <p>{t('diag.subtitle')}</p>
          </div>
          <button type="button" className="dsh-atb-modal-close" aria-label={t('shared.close')} onClick={() => controller.closeDiagnostics()}>✕</button>
        </div>
        <div className="dsh-atb-modal-body">
          {diag === undefined
            ? <div className="dsh-atb-empty2">{t('shared.loading')}</div>
            : (
              <>
                <div className="dsh-atb-diag-grid">
                  <div className="dsh-atb-diag-item"><b>{diag.revision}</b><span>{t('diag.revision')}</span></div>
                  <div className="dsh-atb-diag-item"><b>{diag.tasks}</b><span>{t('diag.tasks')}</span></div>
                  <div className="dsh-atb-diag-item" data-bad={diag.staleRunning > 0 ? 'true' : undefined}><b>{diag.staleRunning}</b><span>{t('diag.running')}</span></div>
                  <div className="dsh-atb-diag-item" data-bad={diag.orphanWorktrees.length > 0 ? 'true' : undefined}><b>{diag.orphanWorktrees.length}</b><span>{t('diag.orphans')}</span></div>
                </div>
                <div className="dsh-atb-diag-sec">
                  <h4>{t('diag.orphans.heading')}</h4>
                  {diag.orphanWorktrees.length === 0
                    ? <div className="dsh-atb-empty2">{t('diag.orphans.none')}</div>
                    : (
                        <div className="dsh-atb-diag-orphans">
                          {diag.orphanWorktrees.map(o => (
                            <div key={o.path} className="dsh-atb-diag-orphan">
                              <span className="dsh-atb-diag-orphan-path" title={o.path}>{wsName(o.workspaceId)} · {o.taskId}</span>
                              <button type="button" className="dsh-atb-btn" data-danger="true" onClick={() => void controller.cleanupOrphan(o.workspaceId, o.taskId)}>{t('diag.orphans.cleanup')}</button>
                            </div>
                          ))}
                        </div>
                      )}
                  <div className="dsh-atb-empty2">{t('diag.orphans.hint')}</div>
                </div>
                <div className="dsh-atb-diag-sec">
                  <h4>{t('diag.gitignore.heading')}</h4>
                  {(diag.gitIgnoreSuggestions ?? []).length === 0
                    ? <div className="dsh-atb-empty2">{t('diag.gitignore.none')}</div>
                    : (
                        <div className="dsh-atb-diag-orphans">
                          {diag.gitIgnoreSuggestions.map(s => (
                            <div key={s.workspaceId} className="dsh-atb-diag-orphan">
                              <span className="dsh-atb-diag-orphan-path" title={s.workspacePath}>
                                {wsName(s.workspaceId)} · {t('diag.gitignore.suggestA')} <code>.dsh-worktrees/</code>{t('diag.gitignore.suggestB')}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                </div>
              </>
            )}
        </div>
      </div>
    </div>
  )
}

/** Secondary tab: tasks grouped into canceled / archived / trashed columns. */
function SecondaryTab({ controller, tasks }: { controller: BoardController; tasks: BoardTask[] }) {
  const t = useT()
  /** Which column is in card-selection mode ('none' = checkboxes hidden everywhere). */
  const [selecting, setSelecting] = useState<'none' | 'trashArchived' | 'purgeTrashed'>('none')
  const [batchBusy, setBatchBusy] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  // Trashed takes precedence (a trashed task still carries its old status,
  // but what matters to the user is the pending purge).
  const trashed = tasks.filter(t => t.trashedAt !== undefined)
  const archived = tasks.filter(t => t.trashedAt === undefined && t.status === 'archived')
  const canceled = tasks.filter(t => t.trashedAt === undefined && t.status === 'canceled')

  const toggleSelected = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** Select-all toggle for one column: if everything is selected, clear the column; otherwise add all. */
  const toggleAll = (rows: BoardTask[]) => {
    setSelected(prev => {
      const allSelected = rows.length > 0 && rows.every(r => prev.has(r.id))
      const next = new Set(prev)
      for (const r of rows) {
        if (allSelected) next.delete(r.id)
        else next.add(r.id)
      }
      return next
    })
  }

  /** Run a batch action on the selected tasks of the column; failures are skipped one by one. */
  const runBatch = async (kind: 'trashArchived' | 'purgeTrashed') => {
    const source = kind === 'trashArchived' ? archived : trashed
    const targets = source.filter(task => selected.has(task.id))
    setBatchBusy(true)
    try {
      for (const task of targets) {
        try { await controller.remove(task.id, task.version, kind === 'purgeTrashed') } catch { /* skip stale/conflicting/purge-refused card */ }
        setSelected(prev => {
          const next = new Set(prev)
          next.delete(task.id)
          return next
        })
      }
    } finally {
      setBatchBusy(false)
      setSelecting('none')
      setSelected(new Set())
    }
  }

  /** Exit selection mode and drop the current selection. */
  const cancelSelecting = () => {
    setSelecting('none')
    setSelected(new Set())
  }

  const groups: { label: string; dot: string; rows: BoardTask[]; action?: 'trashArchived' | 'purgeTrashed' }[] = [
    { label: t('status.column.canceled'), dot: 'canceled', rows: canceled },
    { label: t('status.column.archived'), dot: 'archived', rows: archived, action: 'trashArchived' },
    { label: t('board.group.trashed'), dot: 'trashed', rows: trashed, action: 'purgeTrashed' },
  ]
  if (trashed.length + archived.length + canceled.length === 0) {
    return (
      <div className="dsh-atb-secondary">
        <div className="dsh-atb-empty">{t('board.secondary.empty')}</div>
      </div>
    )
  }
  return (
    <div className="dsh-atb-columns">
      {groups.map(group => {
        const selectingThis = selecting === group.action
        const selectedCount = selectingThis ? group.rows.filter(r => selected.has(r.id)).length : 0
        const allSelected = group.rows.length > 0 && selectedCount === group.rows.length
        return (
        <div className="dsh-atb-column" key={group.label}>
          <div className="dsh-atb-colhead">
            <span className="dsh-atb-dot" data-status={group.dot} />
            {group.label}
            <span className="dsh-atb-colcount">{group.rows.length}</span>
            {group.action && group.rows.length > 0 && (
              selectingThis ? (
                <>
                  <button
                    type="button"
                    className="dsh-atb-btn"
                    disabled={batchBusy}
                    title={t('board.batch.confirmCancelTip')}
                    onClick={cancelSelecting}
                  >{t('board.batch.cancel')}</button>
                  <button
                    type="button"
                    className="dsh-atb-btn"
                    data-danger="true"
                    disabled={batchBusy || selectedCount === 0}
                    title={selectedCount === 0 ? t('board.batch.noneSelected') : t('board.batch.confirmTip')}
                    onClick={() => { void runBatch(group.action!) }}
                  >{t('board.batch.confirm')}({selectedCount})</button>
                  <input
                    type="checkbox"
                    className="dsh-atb-selectall"
                    checked={allSelected}
                    disabled={batchBusy}
                    title={t('board.batch.selectAll')}
                    onClick={e => e.stopPropagation()}
                    onChange={() => toggleAll(group.rows)}
                  />
                </>
              ) : (
                <button
                  type="button"
                  className="dsh-atb-btn"
                  disabled={batchBusy}
                  title={group.action === 'trashArchived' ? t('board.batch.trashArchivedTip') : t('board.batch.purgeTrashedTip')}
                  onClick={() => { setSelecting(group.action!); setSelected(new Set()) }}
                >{group.action === 'trashArchived' ? t('board.batch.trashArchived') : t('board.batch.purgeTrashed')}</button>
              )
            )}
          </div>
          <div className="dsh-atb-cards">
            {(() => {
              const secSortBy = controller.getSnapshot().sortBy
              const secGroupSortOrder: GroupSortOrder = secSortBy === 'updated' ? 'updated'
                : secSortBy === 'created' ? 'created'
                : secSortBy === 'urgency' ? 'urgency'
                : 'name'
              return groupAndSortTasksByWorkspace(
                group.rows,
                controller.getSnapshot().workspaces,
                t('board.workspace.unassigned'),
                secGroupSortOrder,
              )
            })().map(wsGroup => (
              <div className="dsh-atb-ws-group" key={wsGroup.workspaceId ?? 'unassigned'}>
                <button type="button" className="dsh-atb-ws-group-head"
                          aria-expanded={!controller.isWorkspaceGroupCollapsed(group.dot, wsGroup.workspaceId)}
                          aria-label={t(controller.isWorkspaceGroupCollapsed(group.dot, wsGroup.workspaceId) ? 'board.workspace.expand' : 'board.workspace.collapse', { name: wsGroup.workspaceName })}
                          title={wsGroup.workspaceName}
                          onClick={() => controller.toggleWorkspaceGroup(group.dot, wsGroup.workspaceId)}>
                          <svg className="dsh-atb-ws-group-chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m5 3 5 5-5 5" /></svg>
                  <span className="dsh-atb-ws-group-icon">
                    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M1.5 3.5a1 1 0 0 1 1-1h3.5a1 1 0 0 1 .8.4L8 4.5h5.5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-8z" />
                    </svg>
                  </span>
                  <span className="dsh-atb-ws-group-name">{wsGroup.workspaceName}</span>
                  <span className="dsh-atb-ws-group-count">{wsGroup.tasks.length}</span>
                </button>
                <div className="dsh-atb-ws-group-cards" hidden={controller.isWorkspaceGroupCollapsed(group.dot, wsGroup.workspaceId)}>
                  {wsGroup.tasks.map(task => (
                    group.action && selectingThis ? (
                      <div className="dsh-atb-selrow" key={task.id}>
                        <input
                          type="checkbox"
                          className="dsh-atb-selbox"
                          checked={selected.has(task.id)}
                          disabled={batchBusy}
                          onClick={e => e.stopPropagation()}
                          onChange={() => toggleSelected(task.id)}
                        />
                        <TaskCard task={task} controller={controller} />
                      </div>
                    ) : (
                      <TaskCard key={task.id} task={task} controller={controller} />
                    )
                  ))}
                </div>
              </div>
            ))}
            {group.rows.length === 0 && <div className="dsh-atb-empty">{t('board.empty')}</div>}
          </div>
        </div>
        )
      })}
    </div>
  )
}
