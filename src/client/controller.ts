import type { SessionArchiveResult } from '../shared/api.ts'
/**
 * The board controller: framework-free state holder the React views render
 * from. Owns the ledger snapshot, workspace listing, view state (open,
 * filters, selection, modals), and the SSE subscription with gap-triggered
 * full refetch. Every mutation goes through the route client and lands in the
 * snapshot through the SSE change stream or the explicit refetch.
 *
 * @module dsh-taskboard/client/controller
 */
import type { AttachmentUpload, ChangeEvent, DiagnosticsResponse, QueueClearResponse, QueueSummary, DiffResponse, ImportCommitResponse, ImportPreviewResponse, MergeRepoResult, PromptCompletionsResponse, StorageStatus, TaskTemplate, TaskTemplateSpec, UpdateTaskBody, WorkspaceView } from '../shared/api.ts'
import type { BoardLedger } from '../shared/board-card.ts'
import type { ChecklistItem, TaskRecord, Urgency } from '../shared/protocol.ts'
import { emptyLedger, isArchivedAccepted } from '../shared/protocol.ts'
import type { TaskboardClient } from './api.ts'
import type { SessionJumper, SessionJumpResult } from './session-jump.ts'
import { translate } from './i18n/runtime.ts'

/** View filters over the ledger. */
export interface BoardFilters {
  /** Selected project id; undefined = all projects. */
  workspaceId?: string
  /** Selected urgency chips (empty = all). */
  urgencies: Urgency[]
}

/** Column sort orders. */
export type SortBy = 'default' | 'updated' | 'urgency' | 'created' | 'title'

/** localStorage key for persisted view state (filters + sort). */
const VIEW_KEY = 'dsh-taskboard-view-v1'

/** Load the persisted view state (never throws; fresh on any parse error). */
function loadView(): { workspaceId?: string; urgencies: Urgency[]; sortBy: SortBy; doneCollapsed: boolean; backlogCollapsed: boolean; todoCollapsed: boolean; collapsedWorkspaceGroups?: string[] } {
  try {
    const raw = localStorage.getItem(VIEW_KEY)
    if (raw === null) return { urgencies: [], sortBy: 'default', doneCollapsed: false, backlogCollapsed: false, todoCollapsed: false }
    const parsed = JSON.parse(raw) as { workspaceId?: string; urgencies?: Urgency[]; sortBy?: SortBy; doneCollapsed?: boolean; backlogCollapsed?: boolean; todoCollapsed?: boolean; collapsedWorkspaceGroups?: unknown }
    const sortBy = parsed.sortBy === 'updated' || parsed.sortBy === 'urgency' || parsed.sortBy === 'created' || parsed.sortBy === 'title' ? parsed.sortBy : 'default'
    return {
      workspaceId: typeof parsed.workspaceId === 'string' ? parsed.workspaceId : undefined,
      urgencies: Array.isArray(parsed.urgencies) ? parsed.urgencies.filter(u => u === 'urgent' || u === 'normal' || u === 'relaxed') : [],
      sortBy,
      doneCollapsed: parsed.doneCollapsed === true,
      backlogCollapsed: parsed.backlogCollapsed === true,
      todoCollapsed: parsed.todoCollapsed === true,
      collapsedWorkspaceGroups: Array.isArray(parsed.collapsedWorkspaceGroups) ? parsed.collapsedWorkspaceGroups.filter((key): key is string => typeof key === 'string') : [],
    }
  } catch {
    return { urgencies: [], sortBy: 'default', doneCollapsed: false, backlogCollapsed: false, todoCollapsed: false }
  }
}

/** Controller snapshot the views render. */
export interface ControllerState {
  archiveSessionsSupported?: boolean
  sessionArchive?: { taskId: string; result: SessionArchiveResult }
  ledger: BoardLedger
  workspaces: WorkspaceView[]
  filters: BoardFilters
  /** Free-text search over title/id (case-insensitive). */
  search: string
  /** Column sort order. */
  sortBy: SortBy
  /** Completed (done) column collapsed state; persisted in localStorage. */
  doneCollapsed: boolean
  /** Backlog and todo column collapse states; persisted locally. */
  backlogCollapsed: boolean
  todoCollapsed: boolean
  /** Collapsed project groups, keyed by column and workspace; persisted locally. */
  collapsedWorkspaceGroups: string[]
  /** Total count of live completed tasks reported by the host. */
  doneCount?: number
  /** Selected task id (detail view); undefined closes the detail. */
  selectedId?: string
  selectedTask?: TaskRecord
  detailError?: string
  /** Task form modal visible (create when editingId is unset). */
  composerOpen: boolean
  /** Task being edited in the form modal; unset = create mode. */
  editingId?: string
  editingTask?: TaskRecord
  /** Secondary (canceled/archived/trashed) tab visible. */
  secondaryOpen: boolean
  /** Health-diagnostics panel (⚙) visible. */
  diagOpen: boolean
  /** Last fetched diagnostics payload (⚙ panel). */
  diagnostics?: DiagnosticsResponse
  /** Execution-queue popup (in-progress column chip) visible. */
  queueOpen: boolean
  /** Latest queue summary (refreshed on every state fetch). */
  queue?: QueueSummary
  queueStale?: boolean
  /** Task templates (0.4.0), lazy-loaded when the new-task menu opens. */
  templates: TaskTemplate[]
  /** Template manager modal visible. */
  tplManagerOpen: boolean
  /** Import modal visible (0.4.0). */
  importOpen: boolean
  /** Board-settings modal visible (0.5.0). */
  settingsOpen: boolean
  /** Current durable-data directory, loaded when settings opens. */
  storage?: StorageStatus
  /** Settled migration outcome (0.7.0): success path plus non-fatal warnings. */
  storageNotice?: { path: string; warnings: string[] }
  /** Fields a chosen template prefills into the create form (consumed on open). */
  templatePrefill?: TaskTemplateSpec
  /** Transient error surface (action failures); cleared on next success. */
  error?: string
}

/** Instantiate the default state (view state hydrated from localStorage). */
function initialState(): ControllerState {
  const view = loadView()
  return {
    ledger: emptyLedger(),
    workspaces: [],
    filters: { workspaceId: view.workspaceId, urgencies: view.urgencies },
    search: '',
    sortBy: view.sortBy,
    doneCollapsed: view.doneCollapsed,
    backlogCollapsed: view.backlogCollapsed,
    todoCollapsed: view.todoCollapsed,
    collapsedWorkspaceGroups: view.collapsedWorkspaceGroups ?? [],
    composerOpen: false,
    secondaryOpen: false,
    diagOpen: false,
    queueOpen: false,
    templates: [],
    tplManagerOpen: false,
    importOpen: false,
    settingsOpen: false,
  }
}

/**
 * The board controller.
 */
export class BoardController {
  private state: ControllerState = initialState()
  private readonly subscribers = new Set<() => void>()
  private disposed = false
  /** External close bridge (official panel mode); undefined in legacy mode. */
  private closeRequester: (() => void) | undefined
  private disposeStream: (() => void) | undefined
  private detailRequest = 0
  private editRequest = 0
  private refreshInFlight: Promise<void> | undefined
  private workspaceRequest = 0
  private healTimer: ReturnType<typeof setTimeout> | undefined
  private healAttempts = 0
  /** Newest change-frame revision seen on the SSE stream (S16 refresh chase). */
  private seenRevision: number | undefined
  private sessionJumper: SessionJumper | undefined
  private sessionTitles: (() => Record<string, { displayTitle?: string; title?: string }>) | undefined
  /** Composer catalog faces, installed formally by the client entry (T13). */
  private readonly catalogFaces: {
    models?: () => Promise<Array<{
      provider: string
      model: string
      name?: string
      reasoning?: {
        efforts: Array<{ id: string; name: string; description?: string }>
        defaultEffort?: string
      }
    }>>
    presets?: () => Promise<{ presets: Array<{ id: string; name?: string }>; defaultId?: string }>
  } = {}

  /** @param client - the route client. */
  constructor(private readonly client: TaskboardClient) {}

  /** Current snapshot (render input). */
  getSnapshot(): ControllerState {
    return this.state
  }

  /** Subscribe; returns unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.subscribers.add(fn)
    return () => this.subscribers.delete(fn)
  }

  private emit(): void {
    if (this.disposed) return
    for (const fn of this.subscribers) fn()
  }

  private setState(patch: Partial<ControllerState>): void {
    this.state = { ...this.state, ...patch }
    this.emit()
  }

  /** Start subscriptions; call once after construction. */
  start(): void {
    void this.refresh()
    this.disposeStream = this.client.stream(
      (change: ChangeEvent) => {
        this.seenRevision = change.revision
        // Any change invalidates the full snapshot; refetch (cheap, local).
        // No intermediate revision-only setState — the refresh result is the
        // single render a frame produces (review P2: frames rendered twice).
        void this.refresh()
      },
      () => { void this.refresh() },
    )
  }

  private workspacePatch(workspaces: WorkspaceView[]): Partial<ControllerState> {
    const { filters } = this.state
    if (filters.workspaceId !== undefined && !workspaces.some(ws => ws.id === filters.workspaceId)) {
      return { workspaces, filters: { ...filters, workspaceId: undefined } }
    }
    return { workspaces }
  }

  /** DSH project changes have no ledger revision. Don't wait for a pending
   * board read, or let its older list clear a newly selected project. */
  async refreshWorkspaces(): Promise<void> {
    const request = ++this.workspaceRequest
    try {
      const workspaces = await this.client.workspaces()
      if (this.disposed || request !== this.workspaceRequest) return
      const patch = this.workspacePatch(workspaces)
      if (this.state.error?.startsWith('workspaces: ')) patch.error = undefined
      this.setState(patch)
      if (patch.filters) this.persistView()
    } catch (error) {
      if (this.disposed || request !== this.workspaceRequest) return
      this.setState({ error: `workspaces: ${error instanceof Error ? error.message : String(error)}` })
    }
    this.scheduleWorkspaceHeal()
  }

  /** Full refetch (state + workspaces + open detail). */
  async refresh(): Promise<void> {
    if (this.refreshInFlight !== undefined) return this.refreshInFlight
    this.refreshInFlight = (async () => {
      try {
        // S16: a change frame landing while a fetch is in flight used to
        // strand the board on a stale snapshot forever (the deduped request
        // predates the newest frame and no further event arrives). Chase the
        // newest seen revision — bounded rounds, then give up until the next
        // frame.
        for (let round = 0; round < 3; round++) {
          const request = ++this.workspaceRequest
          const [ledgerResult, workspacesResult] = await Promise.allSettled([
            Promise.resolve().then(() => (this.client.boardState?.({ excludeDone: this.state.doneCollapsed }) ?? this.client.state({ excludeDone: this.state.doneCollapsed }))),
            Promise.resolve().then(() => this.client.workspaces()),
          ])
          const patch: Partial<ControllerState> = {}
          const errors: string[] = []
          if (ledgerResult.status === 'fulfilled') {
            const ledger = ledgerResult.value
            const selected = ledger.tasks.find(t => t.id === this.state.selectedId)
            Object.assign(patch, {
              archiveSessionsSupported: ledger.capabilities?.archiveSessions === true,
              ledger,
              doneCount: typeof ledger.doneCount === 'number' ? ledger.doneCount : ledger.tasks.filter(t => t.trashedAt === undefined && (t.status === 'done' || isArchivedAccepted(t))).length,
              queue: ledger.queue,
              selectedId: selected === undefined ? undefined : this.state.selectedId,
              selectedTask: selected === undefined ? undefined : 'card' in selected ? (this.state.selectedTask?.id === selected.id ? this.state.selectedTask : undefined) : selected,
            })
          } else {
            errors.push(`state: ${ledgerResult.reason instanceof Error ? ledgerResult.reason.message : String(ledgerResult.reason)}`)
          }
          if (request === this.workspaceRequest) {
            if (workspacesResult.status === 'fulfilled') {
              Object.assign(patch, this.workspacePatch(workspacesResult.value))
            } else {
              errors.push(`workspaces: ${workspacesResult.reason instanceof Error ? workspacesResult.reason.message : String(workspacesResult.reason)}`)
            }
          }
          patch.error = errors.length > 0 ? errors.join('; ') : undefined
          this.setState(patch)
          if (ledgerResult.status === 'fulfilled' && this.state.selectedId !== undefined && this.state.ledger.tasks.some(t => t.id === this.state.selectedId && 'card' in t)) void this.loadDetail(this.state.selectedId)
          if (patch.filters) this.persistView()
          if (ledgerResult.status !== 'fulfilled' || this.seenRevision === undefined || ledgerResult.value.revision >= this.seenRevision) break
        }
      } catch (error) {
        this.setState({ error: error instanceof Error ? error.message : String(error) })
      } finally {
        this.refreshInFlight = undefined
        this.scheduleWorkspaceHeal()
      }
    })()
    return this.refreshInFlight
  }

  /**
   * Issue #111 self-heal: a startup refresh whose `/workspaces` fetch failed
   * (host route not ready yet, transient abort) used to strand the board on
   * an empty workspace list forever — hex-id names on cards and an empty
   * workspace dropdown, until a lucky full page reload. Any refresh that
   * still leaves the list empty now schedules bounded retries (1.5s × 20);
   * the first successful load clears the loop.
   */
  private scheduleWorkspaceHeal(): void {
    if (this.healTimer !== undefined) { clearTimeout(this.healTimer); this.healTimer = undefined }
    if (this.disposed) return
    if (this.state.workspaces.length > 0) {
      this.healAttempts = 0
      return
    }
    if (this.healAttempts >= 20) return
    this.healAttempts++
    this.healTimer = setTimeout(() => { void this.refresh() }, 1_500)
  }

  /** Stop everything. */
  dispose(): void {
    this.disposed = true
    if (this.healTimer !== undefined) { clearTimeout(this.healTimer); this.healTimer = undefined }
    this.disposeStream?.()
    this.subscribers.clear()
  }

  // ------------------------------------------------------------------ view
  /** Return to the conversation through the host layout. */
  closeBoard(): void { this.closeRequester?.() }

  /** Install or clear the host panel's close callback. */
  installCloseRequester(fn: (() => void) | undefined): void { this.closeRequester = fn }

  /** Set the project filter (persisted). */
  setWorkspaceFilter(workspaceId?: string): void {
    this.setState({ filters: { ...this.state.filters, workspaceId } })
    this.persistView()
  }

  /** Toggle one urgency chip (persisted). */
  toggleUrgency(urgency: Urgency): void {
    const set = new Set(this.state.filters.urgencies)
    if (set.has(urgency)) set.delete(urgency)
    else set.add(urgency)
    this.setState({ filters: { ...this.state.filters, urgencies: [...set] } })
    this.persistView()
  }

  /** Set the free-text search (transient — not persisted). */
  setSearch(search: string): void {
    this.setState({ search })
  }

  /** Set the column sort order (persisted). */
  setSortBy(sortBy: SortBy): void {
    this.setState({ sortBy })
    this.persistView()
  }

  /** Set the completed (done) column collapsed state (persisted). */
  setDoneCollapsed(collapsed: boolean): void {
    const prev = this.state.doneCollapsed
    this.setState({ doneCollapsed: collapsed })
    this.persistView()
    if (prev && !collapsed) {
      void this.refresh()
    }
  }

  setBacklogCollapsed(collapsed: boolean): void {
    if (this.state.backlogCollapsed === collapsed) return
    this.setState({ backlogCollapsed: collapsed })
    this.persistView()
  }

  setTodoCollapsed(collapsed: boolean): void {
    if (this.state.todoCollapsed === collapsed) return
    this.setState({ todoCollapsed: collapsed })
    this.persistView()
  }

  isWorkspaceGroupCollapsed(column: string, workspaceId?: string): boolean {
    return this.state.collapsedWorkspaceGroups.includes(JSON.stringify([column, workspaceId ?? null]))
  }

  toggleWorkspaceGroup(column: string, workspaceId?: string): void {
    const key = JSON.stringify([column, workspaceId ?? null])
    const groups = this.state.collapsedWorkspaceGroups
    this.setState({ collapsedWorkspaceGroups: groups.includes(key) ? groups.filter(item => item !== key) : [...groups, key] })
    this.persistView()
  }

  /** Write the current view state to localStorage (best effort). */
  private persistView(): void {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify({
        workspaceId: this.state.filters.workspaceId,
        urgencies: this.state.filters.urgencies,
        sortBy: this.state.sortBy,
        doneCollapsed: this.state.doneCollapsed,
        backlogCollapsed: this.state.backlogCollapsed,
        todoCollapsed: this.state.todoCollapsed,
        collapsedWorkspaceGroups: this.state.collapsedWorkspaceGroups,
      }))
    } catch { /* storage unavailable (private mode etc.) — view just won't persist */ }
  }

  /** Select a task (open detail). */
  select(id?: string): void {
    this.detailRequest++
    const task = this.state.ledger.tasks.find(t => t.id === id)
    this.setState({ selectedId: id, selectedTask: task && !('card' in task) ? task : this.state.selectedTask?.id === id ? this.state.selectedTask : undefined, detailError: undefined })
    if (id !== undefined && (task === undefined || 'card' in task)) void this.loadDetail(id)
  }

  private async loadDetail(id: string): Promise<void> {
    const request = ++this.detailRequest
    try {
      const task = await this.client.get(id)
      if (request === this.detailRequest && this.state.selectedId === id && !this.disposed) {
        this.setState({ selectedTask: task, detailError: undefined })
      }
    } catch (error) {
      if (request === this.detailRequest && this.state.selectedId === id && !this.disposed) {
        this.setState({ detailError: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  /** Show/hide the task form (create mode when opening); always blank (no template prefill). */
  setComposer(open: boolean): void { this.editRequest++; this.setState({ composerOpen: open, editingId: undefined, editingTask: undefined, templatePrefill: undefined }) }

  /** Open the create form prefilled from a chosen template (0.4.0). */
  newFromTemplate(spec: TaskTemplateSpec): void {
    this.editRequest++
    this.setState({ composerOpen: true, editingId: undefined, editingTask: undefined, templatePrefill: spec })
  }

  /** Open the form modal editing an existing task (clears any template prefill). */
  openEditor(id: string): void {
    const request = ++this.editRequest
    const card = this.state.ledger.tasks.find(t => t.id === id)
    const task = this.state.selectedTask?.id === id ? this.state.selectedTask : card && !('card' in card) ? card : undefined
    this.setState({ composerOpen: true, editingId: id, editingTask: task, templatePrefill: undefined })
    if (task !== undefined) return
    void Promise.resolve().then(() => this.client.get(id)).then(record => {
      if (request === this.editRequest && this.state.editingId === id && !this.disposed) this.setState({ editingTask: record })
    }).catch(error => {
      if (request === this.editRequest && this.state.editingId === id && !this.disposed) this.setState({ composerOpen: false, editingId: undefined, error: error instanceof Error ? error.message : String(error) })
    })
  }

  /** Close the form modal whatever its mode. */
  closeForm(): void { this.editRequest++; this.setState({ composerOpen: false, editingId: undefined, editingTask: undefined, templatePrefill: undefined }) }

  /** Toggle the secondary tab. */
  toggleSecondary(): void { this.setState({ secondaryOpen: !this.state.secondaryOpen }) }

  /** Whether a workspace passed git detection (form toggle enablement). */
  gitAvailable(workspaceId: string | undefined): boolean {
    if (workspaceId === undefined) return true
    return this.state.workspaces.find(w => w.id === workspaceId)?.gitAvailable === true
  }

  /** How many repos a task mirror of this workspace would cover (0.6.3 mirror badge). */
  repoCount(workspaceId: string | undefined): number {
    if (workspaceId === undefined) return 1
    return this.state.workspaces.find(w => w.id === workspaceId)?.repoCount ?? 1
  }

  /**
   * Install the session-jump bridge (built from the runtime sessions service
   * by the client entry). Without it openSession reports 'unavailable'.
   * @param jumper - the jump function from createSessionJumper.
   */
  installSessionJumper(jumper: SessionJumper): void {
    this.sessionJumper = jumper
  }

  installSessionTitles(reader: () => Record<string, { displayTitle?: string; title?: string }>): void {
    this.sessionTitles = reader
  }

  /** Get the display title of a session if known. */
  getSessionTitle(sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) return undefined
    const titles = this.sessionTitles?.() ?? {}
    return titles[sessionId]?.displayTitle ?? titles[sessionId]?.title
  }

  /** T13: formal installers for the composer catalog faces (was a monkeypatch from the client entry). */
  installModelCatalog(fn: () => Promise<Array<{
    provider: string
    model: string
    name?: string
    reasoning?: {
      efforts: Array<{ id: string; name: string; description?: string }>
      defaultEffort?: string
    }
  }>>): void {
    this.catalogFaces.models = fn
  }

  /** T13: formal installer for the preset roster face. */
  installPresetRoster(fn: () => Promise<{ presets: Array<{ id: string; name?: string }>; defaultId?: string }>): void {
    this.catalogFaces.presets = fn
  }

  /** The installed model catalog face, when the runtime provides one. */
  get modelCatalog(): (() => Promise<Array<{
    provider: string
    model: string
    name?: string
    reasoning?: {
      efforts: Array<{ id: string; name: string; description?: string }>
      defaultEffort?: string
    }
  }>>) | undefined {
    return this.catalogFaces.models
  }

  /** The installed preset roster face, when the runtime provides one. */
  get presetCatalog(): (() => Promise<{ presets: Array<{ id: string; name?: string }>; defaultId?: string }>) | undefined {
    return this.catalogFaces.presets
  }

  /**
   * Fetch model catalog: prefers installed runtime face, falls back to Taskboard client API (0.5.5).
   */
  /** Sessions owned by a project, for the scheduled-run session picker. */
  async fetchProjectSessions(workspaceId: string): Promise<Array<{ id: string; title?: string }>> {
    const sessions = (await this.client.projectSessions(workspaceId)).sessions
    const titles = this.sessionTitles?.() ?? {}
    return sessions.map(session => ({ ...session, title: titles[session.id]?.displayTitle ?? titles[session.id]?.title }))
  }

  async fetchModelCatalog(): Promise<Array<{
    provider: string
    model: string
    name?: string
    description?: string
    reasoning?: {
      efforts: Array<{ id: string; name: string; description?: string }>
      defaultEffort?: string
    }
  }>> {
    if (this.catalogFaces.models !== undefined) {
      try {
        const list = await this.catalogFaces.models()
        if (list !== undefined && list.length > 0) return list
      } catch { /* fallback to client */ }
    }
    try {
      const res = await this.client.modelCatalog()
      return res.models ?? []
    } catch {
      return []
    }
  }

  /**
   * Fetch preset roster: prefers installed runtime face, falls back to Taskboard client API (0.5.5).
   */
  async fetchPresetCatalog(): Promise<{ presets: Array<{ id: string; name?: string }>; defaultId?: string }> {
    if (this.catalogFaces.presets !== undefined) {
      try {
        const roster = await this.catalogFaces.presets()
        if (roster !== undefined && roster.presets !== undefined && roster.presets.length > 0) return roster
      } catch { /* fallback to client */ }
    }
    try {
      const res = await this.client.modelCatalog()
      return {
        presets: res.presets ?? [],
        ...(res.defaultPresetId !== undefined ? { defaultId: res.defaultPresetId } : {}),
      }
    } catch {
      return { presets: [] }
    }
  }

  /**
   * Jump to an execution's session (open it in the GUI). On success the board
   * closes so the conversation shows. Archived sessions require explicit confirmation.
   * @param sessionId - the execution's session id.
   * @param options - whether the user confirmed restoring an archived session.
   * @returns the jump outcome.
   */
  async openSession(sessionId: string, options?: Parameters<SessionJumper>[1]): Promise<SessionJumpResult> {
    if (this.sessionJumper === undefined) return 'unavailable'
    let result: SessionJumpResult
    try {
      result = await this.sessionJumper(sessionId, options)
    } catch {
      return 'unavailable'
    }
    if (result === 'opened') this.closeBoard()
    return result
  }

  // ---------------------------------------------------------------- writes
  /** Create a task (composer submit); returns the new task id, undefined on failure. */
  async create(body: Parameters<TaskboardClient['create']>[0]): Promise<string | undefined> {
    try {
      const summary = await this.client.create(body)
      this.setState({ composerOpen: false, error: undefined })
      await this.refresh()
      return summary.id
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  /** Edit task fields (form modal submit; the GUI is the owner surface). */
  async update(id: string, ifVersion: number, body: Omit<UpdateTaskBody, 'ifVersion'>): Promise<boolean> {
    try {
      await this.client.update(id, { ifVersion, ...body })
      this.setState({ composerOpen: false, editingId: undefined, editingTask: undefined, error: undefined })
      await this.refresh()
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /** Retry session archiving without repeating the task's terminal transition. */
  async retryArchiveSessions(id: string): Promise<void> {
    try {
      if (this.client.archiveSessions === undefined) return
      const result = await this.client.archiveSessions(id)
      this.setState({ sessionArchive: { taskId: id, result } })
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Move a task (user surface: done allowed). */
  async move(id: string, ifVersion: number, status: string, options?: { archiveSessions?: boolean }): Promise<void> {
    try {
      const result = await this.client.move(id, {
        ifVersion,
        status,
        ...(options?.archiveSessions !== undefined ? { archiveSessions: options.archiveSessions } : {}),
      })
      if (result.sessionArchive !== undefined) this.setState({ sessionArchive: { taskId: id, result: result.sessionArchive } })
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Quick-reject (card ✗ button): move back to todo with an optional user
   * comment, committed atomically host-side. Returns whether the task moved.
   * @param id - task id.
   * @param ifVersion - optimistic version (captured at click time).
   * @param comment - optional comment text; blank = move only.
   */
  async reject(id: string, ifVersion: number, comment?: string): Promise<boolean> {
    const body = comment !== undefined && comment.trim().length > 0 ? comment.trim() : undefined
    try {
      await this.client.reject(id, body === undefined ? { ifVersion } : { ifVersion, body })
      await this.refresh()
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /** Toggle the blocked marker. */
  async toggleBlocked(task: TaskRecord): Promise<void> {
    try {
      await this.client.update(task.id, { ifVersion: task.version, blocked: !task.blocked })
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Toggle one checklist item as the USER (0.4.0): flips the item, records
   * `checkedBy: 'user'`, keeps other items as they are (one update call).
   */
  async toggleChecklistItem(task: TaskRecord, itemId: string): Promise<void> {
    const items: ChecklistItem[] = (task.checklist ?? []).map(item => item.id === itemId
      ? (item.checked
          ? { id: item.id, text: item.text, checked: false }
          : { id: item.id, text: item.text, checked: true, checkedBy: 'user', checkedAt: Date.now(), ...(item.note !== undefined ? { note: item.note } : {}) })
      : item)
    try {
      await this.client.update(task.id, { ifVersion: task.version, checklist: items })
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Diff view (0.4.0): one execution's commit or changed path; `repo` picks a mirror repo (0.6.3). */
  async fetchDiff(taskId: string, query: { execution: string; commit?: string; path?: string; repo?: string }): Promise<DiffResponse | undefined> {
    try {
      return await this.client.diff(taskId, query)
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  /**
   * Append a user comment. Returns whether it landed — the composer keeps its
   * text on failure (T13: it used to clear unconditionally and lose the draft).
   */
  async comment(id: string, body: string): Promise<boolean> {
    try {
      await this.client.comment(id, body)
      await this.refresh()
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /**
   * Issue #51 Plan A: post the composer comment (optional) and deliver every
   * pending user comment to the task's conversation. Returns whether it
   * landed — the composer keeps its text on failure (same T13 semantics as
   * a plain comment).
   */
  async commentRun(id: string, body: string): Promise<boolean> {
    try {
      await this.client.commentRun(id, body)
      await this.refresh()
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /** Upload an image without putting its bytes in the ledger or agent context. */
  async uploadImage(file: Blob): Promise<AttachmentUpload | undefined> {
    try {
      return await this.client.uploadImage(file)
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  /** Trigger a manual run (fresh in-project session, pinned model); `reuse` = 续跑. */
  async run(id: string, reuse = false): Promise<void> {
    try {
      await this.client.run(id, reuse ? { reuse: true } : {})
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Cancel the running execution (stops the agent session; task returns to todo). */
  async cancel(id: string): Promise<void> {
    try {
      await this.client.cancel(id)
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * ⇥ 合并 (detail page): merge the task branch into the main worktree.
   * @returns the outcome; `noop` means the branch had no new commits (nothing
   * merged); multi-repo tasks (0.6.3) additionally carry per-repo `results`.
   */
  async mergeBranch(id: string): Promise<{ ok: true; noop?: boolean; results?: MergeRepoResult[] } | { ok: false; error: string }> {
    try {
      const value = await this.client.mergeBranch(id)
      await this.refresh()
      return value.noop === true
        ? { ok: true, noop: true }
        : value.results !== undefined ? { ok: true, results: value.results } : { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 🗑 删除 worktree (detail page), optionally deleting the task branch too.
   * @returns the outcome; failures carry the git message for an alert.
   */
  async removeWorktree(id: string, deleteBranch: boolean): Promise<{ ok: true; branchError?: string } | { ok: false; error: string }> {
    try {
      const value = await this.client.worktreeRemove(id, { deleteBranch })
      await this.refresh()
      return value.branchError !== undefined ? { ok: true, branchError: value.branchError } : { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Open the ⚙ diagnostics panel and fetch a fresh snapshot. */
  openDiagnostics(): void {
    this.setState({ diagOpen: true })
    void this.client.diagnostics()
      .then(diagnostics => this.setState({ diagnostics }))
      .catch(error => this.setState({ error: error instanceof Error ? error.message : String(error) }))
  }

  /** Close the ⚙ diagnostics panel. */
  closeDiagnostics(): void { this.setState({ diagOpen: false }) }

  /** Open the execution-queue popup (in-progress column chip). */
  openQueuePanel(): void {
    this.setState({ queueOpen: true, queueStale: false })
  }

  /** Poll only while the popup is mounted, even if no ledger events arrive. */
  watchQueue(): () => void {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      if (stopped || this.disposed) return
      try {
        const queue = await this.client.queue()
        if (!stopped && !this.disposed) this.setState({ queue, queueStale: false })
      } catch {
        if (!stopped && !this.disposed) this.setState({ queueStale: true })
      }
      if (!stopped && !this.disposed) timer = setTimeout(poll, 5_000)
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }

  /** Close the execution-queue popup. */
  closeQueuePanel(): void { this.setState({ queueOpen: false }) }

  /**
   * Drop every durable queue entry (board queue panel, double-confirm gated).
   * @returns the clear result, or undefined on failure.
   */
  async clearQueue(): Promise<QueueClearResponse | undefined> {
    try {
      const value = await this.client.clearQueue()
      await this.refresh()
      return value
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  /** Open the board-settings modal (0.5.0). */
  openSettings(): void {
    this.setState({ settingsOpen: true })
    void this.client.storage()
      .then(storage => this.setState({ storage, error: undefined }))
      .catch(error => this.setState({ error: error instanceof Error ? error.message : String(error) }))
  }

  /** Close the board-settings modal. */
  closeSettings(): void { this.setState({ settingsOpen: false, storageNotice: undefined }) }

  /**
   * Replace board settings (0.5.0). The host broadcasts a settings-updated
   * frame; refresh() pulls ledger.settings so every open view follows.
   * @returns whether the write succeeded.
   */
  async updateSettings(body: Parameters<TaskboardClient['updateSettings']>[0]): Promise<boolean> {
    try {
      await this.client.updateSettings(body)
      await this.refresh()
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /** Validate a candidate host directory without changing the active store. */
  async checkStorage(directory: string): Promise<boolean> {
    try {
      const storage = await this.client.checkStorage(directory)
      this.setState({ storage, error: undefined })
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /** Atomically migrate all three stores and refresh the displayed location. */
  async migrateStorage(directory: string): Promise<boolean> {
    try {
      const storage = await this.client.migrateStorage(directory)
      // Success is surfaced as a dedicated notice (not the error banner);
      // cleanup warnings render beneath it as warnings, never as errors.
      this.setState({ storage, storageNotice: { path: storage.currentDirectory, warnings: storage.warnings }, error: undefined })
      await this.refresh()
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /** Clear the settled migration notice (next user edit in the storage section). */
  dismissStorageNotice(): void {
    if (this.state.storageNotice !== undefined) this.setState({ storageNotice: undefined })
  }

  /** Clean one orphan worktree (⚙ panel); refreshes the diagnostics payload. */
  async cleanupOrphan(workspaceId: string, taskId: string): Promise<void> {
    try {
      await this.client.worktreeCleanup(workspaceId, taskId)
      const diagnostics = await this.client.diagnostics()
      this.setState({ diagnostics, error: undefined })
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Soft-delete (agent parity) then optional purge. */
  async remove(id: string, ifVersion: number, purge: boolean): Promise<void> {
    try {
      await this.client.remove(id, purge ? { purge: true } : { ifVersion })
      if (purge) this.select(undefined)
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Duplicate a task into a fresh todo card (same project/urgency/prompt/execution/model/isolation/checklist). */
  async duplicate(task: TaskRecord): Promise<void> {
    try {
      await this.client.create({
        // Keep the suffix under the host's 200-char title cap (review P1).
        title: task.title.slice(0, 196) + translate('shared.duplicate.suffix'),
        workspaceId: task.workspaceId,
        urgency: task.urgency,
        description: task.description.length > 0 ? task.description : undefined,
        prompt: task.prompt.length > 0 ? task.prompt : undefined,
        execution: task.execution.mode === 'scheduled' && task.execution.cron !== undefined
          ? { mode: 'scheduled', cron: task.execution.cron }
          : task.execution.mode === 'scheduled' && task.execution.runAt !== undefined && task.execution.runAt > Date.now()
            ? { mode: 'scheduled', runAt: new Date(task.execution.runAt).toISOString() }
            : { mode: 'claim' },
        model: task.model,
        isolation: task.isolation,
        ...(task.presetId !== undefined ? { presetId: task.presetId } : {}),
        ...(task.permission !== undefined ? { permission: task.permission } : {}),
        ...(task.checklist !== undefined && task.checklist.length > 0 ? { checklist: task.checklist.map(i => i.text) } : {}),
      })
      await this.refresh()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  // ------------------------------------------------ templates (0.4.0)
  /** Load the template list (best effort; errors surface). */
  async loadTemplates(): Promise<TaskTemplate[]> {
    try {
      const value = await this.client.templates()
      this.setState({ templates: value.templates, error: undefined })
      return value.templates
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return []
    }
  }

  /** Open the + 新建任务 dropdown's template list fresh (called on menu open). */
  prepareTemplateMenu(): void {
    if (this.state.templates.length === 0) void this.loadTemplates()
  }

  /** Open the template manager modal. */
  openTemplateManager(): void {
    this.setState({ tplManagerOpen: true })
    void this.loadTemplates()
  }

  /** Close the template manager modal. */
  closeTemplateManager(): void { this.setState({ tplManagerOpen: false }) }

  /** Create or replace a template; refreshes the list. */
  async upsertTemplate(body: { id?: string; name: string; category?: string; task: TaskTemplateSpec }): Promise<boolean> {
    try {
      await this.client.templateUpsert(body)
      await this.loadTemplates()
      return true
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  /** Delete a template by id; refreshes the list. */
  async deleteTemplate(id: string): Promise<void> {
    try {
      await this.client.templateDelete(id)
      await this.loadTemplates()
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** 存为模板 from a task card: carries every configurable field incl. checklist texts. */
  async saveAsTemplate(task: TaskRecord): Promise<boolean> {
    return this.upsertTemplate({
      name: task.title.slice(0, 60),
      task: {
        title: task.title,
        description: task.description.length > 0 ? task.description : undefined,
        prompt: task.prompt.length > 0 ? task.prompt : undefined,
        urgency: task.urgency,
        execution: task.execution.mode === 'scheduled' && task.execution.cron !== undefined
          ? { mode: 'scheduled', cron: task.execution.cron }
          : task.execution.mode === 'scheduled' && task.execution.runAt !== undefined
            ? { mode: 'scheduled', runAt: new Date(task.execution.runAt).toISOString() }
            : { mode: 'claim' },
        model: task.model,
        isolation: task.isolation,
        ...(task.presetId !== undefined ? { presetId: task.presetId } : {}),
        ...(task.permission !== undefined ? { permission: task.permission } : {}),
        ...(task.checklist !== undefined && task.checklist.length > 0 ? { checklist: task.checklist.map(i => i.text) } : {}),
      },
    })
  }

  /** Load prompt completions (skills + slash commands) from host (0.5.5). */
  async fetchPromptCompletions(): Promise<PromptCompletionsResponse | undefined> {
    try {
      return await this.client.promptCompletions()
    } catch {
      return undefined
    }
  }

  // ------------------------------------------------ import (0.4.0)
  /** Open the import modal. */
  openImport(): void { this.setState({ importOpen: true }) }

  /** Close the import modal. */
  closeImport(): void { this.setState({ importOpen: false }) }

  /** Dry-run an import file: classify its tasks against the live ledger. */
  async importPreview(file: unknown): Promise<ImportPreviewResponse['plan'] | undefined> {
    try {
      const value = await this.client.importPreview(file)
      return value.plan
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  /** Commit an import; refreshes the ledger afterwards. */
  async importCommit(mode: 'merge' | 'replace', ledger: unknown): Promise<ImportCommitResponse | undefined> {
    try {
      const value = await this.client.importCommit(mode, ledger)
      await this.refresh()
      return value
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
      return undefined
    }
  }

  /** Download the whole ledger as a JSON backup file. */
  async exportJson(): Promise<void> {
    try {
      const ledger = await this.client.state({ excludeDone: false })
      const stamp = new Date()
      const pad = (n: number) => String(n).padStart(2, '0')
      const name = `dsh-taskboard-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.json`
      const body = JSON.stringify(ledger, null, 2)
      this.download(name, body, 'application/json')
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Download the task list as a CSV (BOM-prefixed for Excel + Chinese text). */
  async exportCsv(): Promise<void> {
    try {
      const ledger = await this.client.state({ excludeDone: false })
      const esc = (v: unknown): string => {
        let s = String(v ?? '')
        // S17: formula-injection guard — title/description are agent-controllable
        // and a cell starting with = + - @ would be EXECUTED as a formula by
        // Excel; neutralize with a leading apostrophe.
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
      }
      const header = ['id', 'title', 'status', 'urgency', 'blocked', 'project', 'claimedBy', 'mode', 'cron', 'nextRunAt', 'model', 'createdAt', 'updatedAt', 'comments', 'executions', 'waitingForHuman', 'waitingReason']
      const rows = ledger.tasks.map(t => [
        t.id, t.title, t.status, t.urgency, t.blocked ? 'yes' : 'no', t.workspaceId,
        t.claimedBy ?? '', t.execution.mode, t.execution.cron ?? '',
        t.execution.nextRunAt !== undefined ? new Date(t.execution.nextRunAt).toISOString() : '',
        t.model !== undefined ? `${t.model.provider}/${t.model.model}` : '',
        new Date(t.createdAt).toISOString(), new Date(t.updatedAt).toISOString(),
        t.comments.length, t.executions.length, t.waitingForHuman === undefined ? 'auto' : t.waitingForHuman ? 'yes' : 'no', t.waitingReason ?? '',
      ].map(esc).join(','))
      const stamp = new Date()
      const pad = (n: number) => String(n).padStart(2, '0')
      const name = `dsh-taskboard-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}.csv`
      this.download(name, `\uFEFF${[header.join(','), ...rows].join('\r\n')}`, 'text/csv')
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Trigger a browser download (no-op when the DOM is unavailable). */
  private download(filename: string, body: string, type: string): void {
    try {
      const blob = new Blob([body], { type })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 5_000)
    } catch (error) {
      this.setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }
}
