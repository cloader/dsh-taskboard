/**
 * Task domain model, state machine, urgency classes, and cron math — the
 * framework-free core shared verbatim by the host half (tools, store, routes,
 * scheduler) and, from P2 on, the browser half (board view).
 *
 * Everything here is a pure function over plain data: no imports beyond the
 * standard library, no I/O, no globals. Tests drive it directly.
 *
 * @module dsh-taskboard/shared/protocol
 */

import { normalizeExternalSource, normalizeExternalSyncRecords } from './external.ts'
import { jiraAcceptanceOf, jiraLinkOf } from './jira-link.ts'
import { applyHumanWaitingPatch } from './human-wait.ts'

// ---------------------------------------------------------------------------
// Status vocabulary
// ---------------------------------------------------------------------------

/**
 * Task lifecycle states. Main board columns render `backlog → todo →
 * in_progress → in_review → done`; `canceled` and `archived` are secondary
 * states collected under an "other tasks" tab. `blocked` is NOT a status —
 * it is a horizontal marker any non-terminal state may carry.
 */
export type TaskStatus =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'canceled'
  | 'archived'

/** Statuses shown as the five main board columns, in order. */
export const MAIN_STATUSES: readonly TaskStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
]

/** Statuses collected under the secondary tab. */
export const SECONDARY_STATUSES: readonly TaskStatus[] = ['canceled', 'archived']

/** Every valid status, main first. */
export const ALL_STATUSES: readonly TaskStatus[] = [...MAIN_STATUSES, ...SECONDARY_STATUSES]

/**
 * Legal forward/sideways transitions. Anything not listed is rejected with
 * `invalid_transition`. `archived` is terminal.
 */
const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  backlog: ['todo', 'canceled'],
  todo: ['in_progress', 'backlog', 'canceled'],
  in_progress: ['in_review', 'todo', 'canceled'],
  in_review: ['in_progress', 'todo', 'done', 'canceled', 'archived'],
  done: ['archived', 'todo'],
  canceled: ['archived', 'todo'],
  archived: [],
}

/**
 * Whether a status move is legal per the state machine.
 * @param from - current status.
 * @param to - requested status.
 * @returns true when the transition is allowed.
 */
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to)
}

/**
 * The claim move: the one transition that transfers ownership of a task to
 * the calling session. Guarded by the project (workspace) boundary in the
 * tool layer.
 */
export function isClaim(from: TaskStatus, to: TaskStatus): boolean {
  return from === 'todo' && to === 'in_progress'
}

/** Statuses a `done` move may depart from (user confirmation only). */
export function canCompleteFrom(from: TaskStatus): boolean {
  return from === 'in_review'
}

// ---------------------------------------------------------------------------
// Urgency
// ---------------------------------------------------------------------------

/** Urgency classes with fixed UI colors. */
export type Urgency = 'urgent' | 'normal' | 'relaxed'

/** All valid urgency values. */
export const URGENCIES: readonly Urgency[] = ['urgent', 'normal', 'relaxed']

/** CSS color token per urgency: red / purple / blue. */
export const URGENCY_COLOR: Readonly<Record<Urgency, string>> = {
  urgent: '#e5484d',
  normal: '#8e4ec6',
  relaxed: '#3e63dd',
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/**
 * Per-task code isolation mode (0.3.0).
 * - `worktree`: each execution runs in a fresh `git worktree` on a dedicated
 *   task branch (`task/<标题>+<taskId>`) under `<workspace>/.dsh-worktrees/`.
 * - `none`: run in the workspace directory as before, zero git interaction.
 * Omitted = {@link DEFAULT_ISOLATION}; since 0.5.0 creation materializes the
 * board default onto the record (看板设置 → 执行隔离), and non-git projects
 * still auto-degrade at run time (the execution record carries an
 * `isolationNote` explaining why).
 */
export type IsolationMode = 'worktree' | 'none'

/**
 * Factory-default isolation (0.5.0): 原目录执行. Applies when neither the
 * task record nor the board setting (`BoardSettings.defaultIsolation`)
 * says otherwise. Before 0.5.0 the implicit default was 'worktree'.
 */
export const DEFAULT_ISOLATION: IsolationMode = 'none'

/** Factory default and safe UI/API range for concurrent task executions. */
export const DEFAULT_MAX_CONCURRENT = 3
export const MIN_MAX_CONCURRENT = 1
export const MAX_MAX_CONCURRENT = 100
/** Factory default and safe UI/API range for offline missed-window handling. */
export const DEFAULT_SCHEDULE_MISSED_AFTER_MINUTES = 5
export const MIN_SCHEDULE_MISSED_AFTER_MINUTES = 1
export const MAX_SCHEDULE_MISSED_AFTER_MINUTES = 1_440
/** A queued entry's optional shelf life. Zero deliberately preserves durable replay. */
export const DEFAULT_QUEUE_MAX_AGE_MINUTES = 0
export const MAX_QUEUE_MAX_AGE_MINUTES = 10_080
/** Smallest user-selectable delay; zero explicitly disables dispatch throttling. */
export const MIN_DISPATCH_INTERVAL_MS = 0
/** Default spacing between scheduler-created sessions. */
export const DEFAULT_DISPATCH_INTERVAL_MS = 1_000
export const MAX_DISPATCH_INTERVAL_MS = 60_000

/** Factory default and safe UI/API range for completed tasks displayed on the board. */
export const DEFAULT_COMPLETED_DISPLAY_LIMIT = 50
export const MIN_COMPLETED_DISPLAY_LIMIT = 10
export const MAX_COMPLETED_DISPLAY_LIMIT = 500

/** Validate an isolation value. */
export function asIsolation(raw: string): IsolationMode {
  if (raw !== 'worktree' && raw !== 'none') {
    throw new Error("isolation must be 'worktree' or 'none'")
  }
  return raw
}

/** Resolve a task's effective isolation (omitted → the factory default). */
export function effectiveIsolation(task: Pick<TaskRecord, 'isolation'>): IsolationMode {
  return task.isolation === undefined ? DEFAULT_ISOLATION : task.isolation
}

/**
 * Branch naming preset for worktree task branches (issue #98):
 * - `title-id`: `task/<标题>+<taskId>` — the factory default, byte-identical
 *   to the pre-#98 format.
 * - `id`: `task/<taskId>` (pure ASCII).
 * - `prefix-id`: `<prefix>/<taskId>`.
 * - `prefix-title-id`: `<prefix>/<标题>+<taskId>`.
 */
export type BranchNameMode = 'title-id' | 'id' | 'prefix-id' | 'prefix-title-id'

/** Canonical list of supported branch naming presets. */
export const BRANCH_NAME_MODES: readonly BranchNameMode[] = ['title-id', 'id', 'prefix-id', 'prefix-title-id']

/** Factory-default branch naming preset: the pre-#98 `task/<标题>+<taskId>`. */
export const DEFAULT_BRANCH_NAME_MODE: BranchNameMode = 'title-id'

/** Factory-default branch prefix for the `prefix-*` presets. */
export const DEFAULT_BRANCH_NAME_PREFIX = 'task'

/** Factory-default and hard cap (code points) for a generated branch segment. */
const BRANCH_SEGMENT_CAP = 20

/**
 * Sanitize ONE branch name segment (issue #98): whitespace runs collapse to
 * `-`; git-illegal characters (`~ ^ : ? * [ \ / @ { }` and friends) are
 * stripped; `..` collapses; the segment is trimmed of leading/trailing `.-`
 * and truncated to {@link BRANCH_SEGMENT_CAP} code points. Pure — shared by
 * the board preset builder and prefix validation.
 * @param segment - the raw segment (a task title or a board prefix).
 * @returns the sanitized segment; possibly empty (caller falls back).
 */
export function sanitizeBranchSegment(segment: string): string {
  const s = segment.trim()
    .replace(/\s+/g, '-')
    .replace(/[/\\~^:?*[\]@{}"'<>|#%&;$!`'=,;()]+/g, '')
    .replace(/\.\.+/g, '.')
    .replace(/^[-.\s]+|[-.\s]+$/g, '')
  return Array.from(s).slice(0, BRANCH_SEGMENT_CAP).join('').replace(/^[-.]+|[-.]+$/g, '')
}

/**
 * Build a task branch name under a board naming preset (issue #98). The
 * `title-id` preset reproduces the legacy `task/<标题>+<taskId>` byte for
 * byte (empty sanitized title → bare `task/<taskId>`).
 * @param title - the task title (already normalized 1..200 chars).
 * @param taskId - the task id (stable suffix).
 * @param mode - the board naming preset.
 * @param prefix - the board prefix for `prefix-*` presets (pre-sanitized).
 * @returns the branch name.
 */
export function buildBranchName(title: string, taskId: string,
  mode: BranchNameMode = DEFAULT_BRANCH_NAME_MODE, prefix: string = DEFAULT_BRANCH_NAME_PREFIX): string {
  if (mode === 'id') return `task/${taskId}`
  const head = sanitizeBranchSegment(title)
  if (mode === 'prefix-id') return `${prefix}/${taskId}`
  if (mode === 'prefix-title-id') return head.length === 0 ? `${prefix}/${taskId}` : `${prefix}/${head}+${taskId}`
  return head.length === 0 ? `task/${taskId}` : `task/${head}+${taskId}`
}

/** Hard cap (code points) for a user-supplied full branch name. */
const BRANCH_NAME_CAP = 60

/**
 * Sanitize a user-supplied FULL branch name (issue #98 task-level override).
 * Unlike {@link sanitizeBranchSegment} the `/` separator is KEPT so users may
 * express multi-level names (`feat/login`). Git-illegal characters are
 * stripped, whitespace collapses to `-`, `..` collapses, and every component
 * must be non-empty, must not start with `.-`, and must not end with
 * `.-` or `.lock`; the whole name is capped at {@link BRANCH_NAME_CAP} code
 * points.
 * @param raw - the raw user input.
 * @returns the sanitized name, or undefined when nothing legal remains
 *   (the caller falls back to the board naming preset).
 */
export function sanitizeCustomBranchName(raw: string): string | undefined {
  const cleaned = raw.trim()
    .replace(/\s+/g, '-')
    .replace(/[\\~^:?*[\]@{}"'<>|#%&;$!`'=,;()]+/g, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\.\.+/g, '.')
  const parts = cleaned.split('/')
    .map(p => p.replace(/^[.\s-]+|[.\s-]+$/g, '').replace(/\.lock$/, ''))
    .filter(p => p.length > 0)
  if (parts.length === 0) return undefined
  const capped = Array.from(parts.join('/')).slice(0, BRANCH_NAME_CAP).join('')
    .replace(/^[-.]+/, '').replace(/[.\s-]+$/, '')
  return capped.length > 0 ? capped : undefined
}

/** Validate a board branch naming preset value. */
export function asBranchNameMode(raw: string): BranchNameMode {
  if (!(BRANCH_NAME_MODES as readonly string[]).includes(raw)) {
    throw new Error(`branchNameMode must be one of: ${BRANCH_NAME_MODES.join(', ')}`)
  }
  return raw as BranchNameMode
}

/** The effective branch naming preset (board setting → factory default). */
export function branchNameModeOf(settings?: BoardSettings): BranchNameMode {
  return settings?.branchNameMode ?? DEFAULT_BRANCH_NAME_MODE
}

/** The effective branch prefix for `prefix-*` presets (board setting → factory default). */
export function branchNamePrefixOf(settings?: BoardSettings): string {
  return settings?.branchNamePrefix ?? DEFAULT_BRANCH_NAME_PREFIX
}

/**
 * Execution permission preset (0.5.5). Matches DSH permission presets:
 * - 'workspace-write': 可写入工作区 (factory default)
 * - 'read-only': 仅可查看
 * - 'danger-full-access': 完全权限
 */
export type PermissionMode = 'workspace-write' | 'read-only' | 'danger-full-access'

/** Factory default permission preset (0.5.5). */
export const DEFAULT_PERMISSION: PermissionMode = 'workspace-write'

/** Canonical list of supported permission modes. */
export const ALL_PERMISSIONS: readonly PermissionMode[] = ['workspace-write', 'read-only', 'danger-full-access']

/** Validate and normalize a permission string into a valid {@link PermissionMode}. */
export function asPermission(raw: unknown): PermissionMode {
  if (typeof raw !== 'string') return DEFAULT_PERMISSION
  const normalized = raw.trim()
  if (normalized === 'workspace-write' || normalized === 'workspaceWrite') return 'workspace-write'
  if (normalized === 'read-only' || normalized === 'readOnly') return 'read-only'
  if (normalized === 'danger-full-access' || normalized === 'fullAccess') return 'danger-full-access'
  throw new Error("permission must be 'workspace-write', 'read-only', or 'danger-full-access'")
}

/**
 * Board-level settings persisted with the ledger (0.5.0). Only fields the
 * user explicitly set are present; absent fields follow factory defaults.
 */
export type BoardSettings = {
  /** Register the Jira agent tools and their prompt section (default: false). */
  jiraToolsEnabled?: boolean
  /** Enable task dependencies (default: false). */
  dependenciesEnabled?: boolean
  /** Dependency gates default to enabled when omitted. */
  dependencyGates?: Partial<Record<'agent' | 'manual' | 'scheduled' | 'review', boolean>>
  /** Default code isolation applied when a NEW task is created without an explicit choice. */
  defaultIsolation?: IsolationMode
  /** Branch naming preset for worktree task branches (issue #98; default 'title-id' = the pre-#98 format). */
  branchNameMode?: BranchNameMode
  /** Branch prefix for the `prefix-*` presets (issue #98; sanitized single segment, default 'task'). */
  branchNamePrefix?: string
  /** Automatically capture external workspace sessions into the taskboard (default: false). */
  syncExternalSessions?: boolean
  /**
   * Allow an agent session to CLAIM a task of a project it reaches only through
   * a linked (multi-root) workspace root instead of its own workspace root
   * (default: false — the primary-root-only rule).
   */
  allowClaimFromLinkedRoots?: boolean
  /** Default permission preset applied when a NEW task is created without an explicit choice (0.5.5, default: 'workspace-write'). */
  defaultPermission?: PermissionMode
  /** Model and optional reasoning effort materialized onto NEW tasks; absent = deployment default. */
  defaultModel?: TaskModel
  /** Agent preset materialized onto NEW tasks; absent = deployment default. */
  defaultPresetId?: string
  /** Workspace the NEW-task form starts from when the board has no project filter (0.9.3, #56); absent = first registered workspace. */
  defaultWorkspaceId?: string
  /** Global cap for simultaneously running taskboard executions. */
  maxConcurrent?: number
  /** Only never-queued windows older than this are classified as offline misses. */
  scheduleMissedAfterMinutes?: number
  /** Drop an already queued window after this many minutes; zero keeps it indefinitely. */
  queueMaxAgeMinutes?: number
  /** Minimum delay between scheduled session starts; zero explicitly disables throttling. */
  dispatchIntervalMs?: number
  /**
   * When true, a successful MANUAL execution of a periodic cron task also applies
   * that task's {@link ExecutionConfig.periodicCompletion} policy (rearm/spawn).
   * Default false: manual runs keep the ordinary review settlement.
   */
  manualRunsFollowPeriodicCompletion?: boolean
  /** Maximum number of completed (done) tasks displayed on the board (default: 50). */
  completedDisplayLimit?: number
  /**
   * The Jira project each board workspace creates its issues in.
   *
   * Keyed by the board workspace id. A workspace without an entry creates
   * no Jira issue, which is the normal state for a workspace nobody asked
   * to mirror.
   */
  jiraTargets?: Record<string, {
    /** The Jira project id or key. */
    projectId: string
    /** The Jira issue type id. */
    issueTypeId: string
    /** The priority name for new issues; absent leaves the priority unset. */
    priorityName?: string
  }>
  /**
   * The Jira workflow transition each board column maps to.
   *
   * Keyed by the board workspace id, and named by the transition's name
   * rather than its id — an id is site-specific, while a name is what a
   * person recognizes.
   */
  jiraTransitions?: Record<string, {
    /** The transition for the review column (in_review). */
    inReview?: string
    /** The transition for the accepted column (done). */
    done?: string
  }>
}

/** Validate raw input into sanitized {@link BoardSettings} (unknown fields dropped). */
export function asBoardSettings(raw: unknown): BoardSettings {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('board settings must be an object')
  }
  const e = raw as Record<string, unknown>
  const out: BoardSettings = {}
  if (e.jiraToolsEnabled !== undefined) {
    if (typeof e.jiraToolsEnabled !== 'boolean') throw new Error('jiraToolsEnabled must be a boolean')
    out.jiraToolsEnabled = e.jiraToolsEnabled
  }
  if (e.dependenciesEnabled !== undefined) {
    if (typeof e.dependenciesEnabled !== 'boolean') throw new Error('dependenciesEnabled must be a boolean')
    out.dependenciesEnabled = e.dependenciesEnabled
  }
  if (e.dependencyGates !== undefined) {
    if (typeof e.dependencyGates !== 'object' || e.dependencyGates === null || Array.isArray(e.dependencyGates)) throw new Error('dependencyGates must be an object')
    const gates = e.dependencyGates as Record<string, unknown>
    const result: NonNullable<BoardSettings['dependencyGates']> = {}
    for (const key of ['agent', 'manual', 'scheduled', 'review'] as const) {
      if (gates[key] !== undefined) {
        if (typeof gates[key] !== 'boolean') throw new Error(`dependencyGates.${key} must be a boolean`)
        result[key] = gates[key]
      }
    }
    out.dependencyGates = result
  }
  if (e.defaultIsolation !== undefined) {
    if (typeof e.defaultIsolation !== 'string') {
      throw new Error("defaultIsolation must be 'worktree' or 'none'")
    }
    out.defaultIsolation = asIsolation(e.defaultIsolation)
  }
  if (e.branchNameMode !== undefined) {
    if (typeof e.branchNameMode !== 'string') {
      throw new Error(`branchNameMode must be one of: ${BRANCH_NAME_MODES.join(', ')}`)
    }
    out.branchNameMode = asBranchNameMode(e.branchNameMode)
  }
  if (e.branchNamePrefix !== undefined) {
    if (typeof e.branchNamePrefix !== 'string') throw new Error('branchNamePrefix must be a string')
    // Fail-soft: an all-illegal prefix is dropped (the accessor falls back
    // to 'task') instead of failing the whole settings write.
    const prefix = sanitizeBranchSegment(e.branchNamePrefix)
    if (prefix.length > 0) out.branchNamePrefix = prefix
  }
  if (e.syncExternalSessions !== undefined) {
    if (typeof e.syncExternalSessions !== 'boolean') {
      throw new Error('syncExternalSessions must be a boolean')
    }
    out.syncExternalSessions = e.syncExternalSessions
  }
  if (e.allowClaimFromLinkedRoots !== undefined) {
    if (typeof e.allowClaimFromLinkedRoots !== 'boolean') {
      throw new Error('allowClaimFromLinkedRoots must be a boolean')
    }
    out.allowClaimFromLinkedRoots = e.allowClaimFromLinkedRoots
  }
  if (e.manualRunsFollowPeriodicCompletion !== undefined) {
    if (typeof e.manualRunsFollowPeriodicCompletion !== 'boolean') {
      throw new Error('manualRunsFollowPeriodicCompletion must be a boolean')
    }
    out.manualRunsFollowPeriodicCompletion = e.manualRunsFollowPeriodicCompletion
  }
  if (e.defaultPermission !== undefined) {
    out.defaultPermission = asPermission(e.defaultPermission)
  }
  if (e.defaultModel !== undefined) {
    out.defaultModel = normalizeModel(e.defaultModel)
  }
  if (e.defaultPresetId !== undefined) {
    if (typeof e.defaultPresetId !== 'string') throw new Error('defaultPresetId must be a string')
    const id = e.defaultPresetId.trim()
    if (id.length > 0) out.defaultPresetId = id
  }
  if (e.defaultWorkspaceId !== undefined) {
    if (typeof e.defaultWorkspaceId !== 'string') throw new Error('defaultWorkspaceId must be a string')
    const id = e.defaultWorkspaceId.trim()
    if (id.length > 0) out.defaultWorkspaceId = id
  }
  if (e.maxConcurrent !== undefined) {
    if (typeof e.maxConcurrent !== 'number' || !Number.isSafeInteger(e.maxConcurrent)
      || e.maxConcurrent < MIN_MAX_CONCURRENT || e.maxConcurrent > MAX_MAX_CONCURRENT) {
      throw new Error(`maxConcurrent must be an integer from ${MIN_MAX_CONCURRENT} to ${MAX_MAX_CONCURRENT}`)
    }
    out.maxConcurrent = e.maxConcurrent
  }
  if (e.scheduleMissedAfterMinutes !== undefined) {
    if (typeof e.scheduleMissedAfterMinutes !== 'number' || !Number.isSafeInteger(e.scheduleMissedAfterMinutes)
      || e.scheduleMissedAfterMinutes < MIN_SCHEDULE_MISSED_AFTER_MINUTES || e.scheduleMissedAfterMinutes > MAX_SCHEDULE_MISSED_AFTER_MINUTES) {
      throw new Error(`scheduleMissedAfterMinutes must be an integer from ${MIN_SCHEDULE_MISSED_AFTER_MINUTES} to ${MAX_SCHEDULE_MISSED_AFTER_MINUTES}`)
    }
    out.scheduleMissedAfterMinutes = e.scheduleMissedAfterMinutes
  }
  if (e.queueMaxAgeMinutes !== undefined) {
    if (typeof e.queueMaxAgeMinutes !== 'number' || !Number.isSafeInteger(e.queueMaxAgeMinutes)
      || e.queueMaxAgeMinutes < DEFAULT_QUEUE_MAX_AGE_MINUTES || e.queueMaxAgeMinutes > MAX_QUEUE_MAX_AGE_MINUTES) {
      throw new Error(`queueMaxAgeMinutes must be an integer from ${DEFAULT_QUEUE_MAX_AGE_MINUTES} to ${MAX_QUEUE_MAX_AGE_MINUTES}`)
    }
    out.queueMaxAgeMinutes = e.queueMaxAgeMinutes
  }
  if (e.dispatchIntervalMs !== undefined) {
    if (typeof e.dispatchIntervalMs !== 'number' || !Number.isSafeInteger(e.dispatchIntervalMs)
      || e.dispatchIntervalMs < MIN_DISPATCH_INTERVAL_MS || e.dispatchIntervalMs > MAX_DISPATCH_INTERVAL_MS) {
      throw new Error(`dispatchIntervalMs must be an integer from ${MIN_DISPATCH_INTERVAL_MS} to ${MAX_DISPATCH_INTERVAL_MS}`)
    }
    out.dispatchIntervalMs = e.dispatchIntervalMs
  }
  if (e.completedDisplayLimit !== undefined) {
    if (typeof e.completedDisplayLimit !== 'number' || !Number.isSafeInteger(e.completedDisplayLimit)
      || e.completedDisplayLimit < MIN_COMPLETED_DISPLAY_LIMIT || e.completedDisplayLimit > MAX_COMPLETED_DISPLAY_LIMIT) {
      throw new Error(`completedDisplayLimit must be an integer from ${MIN_COMPLETED_DISPLAY_LIMIT} to ${MAX_COMPLETED_DISPLAY_LIMIT}`)
    }
    out.completedDisplayLimit = e.completedDisplayLimit
  }
  if (e.jiraTargets !== undefined) {
    out.jiraTargets = asJiraTargets(e.jiraTargets)
  }
  if (e.jiraTransitions !== undefined) {
    out.jiraTransitions = asJiraTransitions(e.jiraTransitions)
  }
  return out
}

/** Validate the per-workspace Jira project targets. */
function asJiraTargets(raw: unknown): NonNullable<BoardSettings['jiraTargets']> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('jiraTargets must be an object')
  }
  const result: NonNullable<BoardSettings['jiraTargets']> = {}
  for (const [workspaceId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`jiraTargets.${workspaceId} must be an object`)
    }
    const entry = value as Record<string, unknown>
    if (typeof entry.projectId !== 'string' || entry.projectId.trim().length === 0) {
      throw new Error(`jiraTargets.${workspaceId}.projectId must be a nonempty string`)
    }
    if (typeof entry.issueTypeId !== 'string' || entry.issueTypeId.trim().length === 0) {
      throw new Error(`jiraTargets.${workspaceId}.issueTypeId must be a nonempty string`)
    }
    const priorityName = typeof entry.priorityName === 'string' ? entry.priorityName.trim() : ''
    result[workspaceId] = {
      projectId: entry.projectId.trim(),
      issueTypeId: entry.issueTypeId.trim(),
      ...(priorityName.length > 0 ? { priorityName } : {})
    }
  }
  return result
}

/** Validate the per-workspace column → transition names. */
function asJiraTransitions(raw: unknown): NonNullable<BoardSettings['jiraTransitions']> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('jiraTransitions must be an object')
  }
  const result: NonNullable<BoardSettings['jiraTransitions']> = {}
  for (const [workspaceId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`jiraTransitions.${workspaceId} must be an object`)
    }
    const entry = value as Record<string, unknown>
    const inReview = typeof entry.inReview === 'string' ? entry.inReview.trim() : ''
    const done = typeof entry.done === 'string' ? entry.done.trim() : ''
    if (inReview.length === 0 && done.length === 0) continue
    result[workspaceId] = {
      ...(inReview.length > 0 ? { inReview } : {}),
      ...(done.length > 0 ? { done } : {})
    }
  }
  return result
}

/** The effective default isolation for NEW tasks (board setting → factory default). */
export function defaultIsolationOf(settings?: BoardSettings): IsolationMode {
  return settings?.defaultIsolation ?? DEFAULT_ISOLATION
}

/** The effective external session sync switch (board setting → factory default false). */
export function defaultSyncExternalSessionsOf(settings?: BoardSettings): boolean {
  return settings?.syncExternalSessions ?? false
}

/** The effective linked-root claim switch (board setting → factory default false). */
export function allowClaimFromLinkedRootsOf(settings?: BoardSettings): boolean {
  return settings?.allowClaimFromLinkedRoots ?? false
}

/** The effective default permission preset for NEW tasks (board setting → factory default 'workspace-write'). */
export function defaultPermissionOf(settings?: BoardSettings): PermissionMode {
  return settings?.defaultPermission ?? DEFAULT_PERMISSION
}

/** Effective global execution cap (board setting → supplied deployment default). */
export function maxConcurrentOf(settings: BoardSettings | undefined, fallback = DEFAULT_MAX_CONCURRENT): number {
  return settings?.maxConcurrent ?? fallback
}

/** Effective offline missed-window threshold in minutes (board setting → factory default). */
export function scheduleMissedAfterMinutesOf(settings?: BoardSettings): number {
  return settings?.scheduleMissedAfterMinutes ?? DEFAULT_SCHEDULE_MISSED_AFTER_MINUTES
}

/** Effective queued-work shelf life in minutes; zero means durable replay. */
export function queueMaxAgeMinutesOf(settings?: BoardSettings): number {
  return settings?.queueMaxAgeMinutes ?? DEFAULT_QUEUE_MAX_AGE_MINUTES
}

/** Effective minimum spacing between scheduled session starts. */
export function dispatchIntervalMsOf(settings?: BoardSettings): number {
  return settings?.dispatchIntervalMs ?? DEFAULT_DISPATCH_INTERVAL_MS
}

/** Whether successful manual runs of periodic tasks also apply periodicCompletion (default false). */
export function manualRunsFollowPeriodicCompletionOf(settings?: BoardSettings): boolean {
  return settings?.manualRunsFollowPeriodicCompletion ?? false
}

/** Effective completed tasks display limit (board setting → factory default 50). */
export function completedDisplayLimitOf(settings?: BoardSettings): number {
  return settings?.completedDisplayLimit ?? DEFAULT_COMPLETED_DISPLAY_LIMIT
}

/** How a task may run. */
export type ExecutionMode = 'claim' | 'scheduled'

/** How a periodic cron task continues after a successful scheduled run. */
export type PeriodicCompletion = 'rearm' | 'spawn'
/** Default periodic behavior: keep this round for review and create the next todo card. */
export const DEFAULT_PERIODIC_COMPLETION: PeriodicCompletion = 'spawn'

/** How a scheduled task obtains its conversation when no existing session is selected. */
export type ScheduledSessionReuseMode = 'fresh' | 'reuse'

/**
 * Per-task execution configuration. `claim` tasks wait for an in-project
 * session to claim them; `scheduled` tasks run on the host cron scheduler.
 */
export interface ExecutionConfig {
  mode: ExecutionMode
  /** Explicit existing project session to continue on scheduled runs. This is a mandatory selection. */
  reuseSessionId?: string
  /**
   * Periodic-cron-only policy: `fresh` creates a conversation for every
   * trigger; `reuse` creates one on the first trigger then continues it.
   * Omitted is the legacy `reuse` behavior, retained for already-saved tasks.
   */
  sessionReuseMode?: ScheduledSessionReuseMode
  /** Host-owned continuation pointer for `sessionReuseMode: 'reuse'`. */
  autoReuseSessionId?: string
  /** Effective configuration paired with {@link autoReuseSessionId}. */
  autoReuseSessionKey?: string
  /**
   * Five-field cron expression (minute hour day month weekday). Present on
   * PERIODIC scheduled tasks (定期执行): the scheduler refires the task each
   * time it comes due while the card sits in todo.
   */
  cron?: string
  /**
   * Optional host-owned completion policy for periodic cron tasks. `rearm`
   * returns this card to todo; `spawn` preserves it for review and creates a
   * fresh todo successor. Omitted records use the {@link DEFAULT_PERIODIC_COMPLETION}.
   */
  periodicCompletion?: PeriodicCompletion
  /**
   * One-shot trigger time (epoch ms). Present on ONE-SHOT scheduled tasks
   * (定时执行): the scheduler fires the task once when due and consumes the
   * field. Mutually exclusive with {@link cron}.
   */
  runAt?: number
  /** Next due time (epoch ms); maintained by the host scheduler. */
  nextRunAt?: number
  /**
   * Original due window of a scheduled dispatch waiting for global capacity.
   * Its presence is durable: a host restart must not reclassify an already
   * online-and-queued run as a window missed while the host was down.
   */
  queuedRunAt?: number
  /** When the scheduler put {@link queuedRunAt} into its durable FIFO queue. */
  queuedAt?: number
  /** A queue entry reserved for an execution gate but not yet running. */
  dispatchingRunAt?: number
  /** Last time the scheduler triggered this task (epoch ms). */
  lastTriggeredAt?: number
}

/**
 * True when a scheduled task's trigger is fully spent: one-shot (定时一次)
 * with its {@link ExecutionConfig.runAt} consumed — fired and settled, missed
 * while the host was down, or dropped from the dispatch queue — or a cron
 * whose expression died (cron cleared, nothing queued/dispatching). A runAt
 * still present, even in the past, remains eligible for the scheduler's
 * next tick and must not be mistaken for a consumed trigger. The host
 * normalizes `mode` back to `'claim'` so it stays manually runnable and the
 * edit form never renders an unsaveable one-shot demanding a new future
 * time (issue #95).
 * @param exec - the execution config to inspect.
 */
export function isSpentOneShot(exec: ExecutionConfig): boolean {
  return exec.mode === 'scheduled' && exec.cron === undefined
    && exec.runAt === undefined
    && exec.queuedRunAt === undefined
    && exec.dispatchingRunAt === undefined
}

/**
 * Parse a five-field cron expression. Supported field syntax: star, star/step
 * (`* / n` without spaces), a single number, an `a-b` range, and comma lists
 * of those. Day-of-week accepts both 0 and 7 as Sunday (normalized to 0).
 *
 * @param expr - the expression to parse.
 * @returns the match sets per field, or null when invalid.
 */
export function parseCron(expr: string): CronMatch | null {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const ranges: ReadonlyArray<readonly [number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ]
  const sets: Array<Set<number>> = []
  for (let i = 0; i < 5; i++) {
    const [min, max] = ranges[i]!
    const set = new Set<number>()
    if (!parseCronField(fields[i]!, min, max, set)) return null
    sets.push(set)
  }
  const weekdays = new Set<number>()
  for (const day of sets[4]!) weekdays.add(day === 7 ? 0 : day)
  return { minutes: sets[0]!, hours: sets[1]!, days: sets[2]!, months: sets[3]!, weekdays }
}

/** Parsed cron field match sets. */
export type CronMatch = {
  minutes: ReadonlySet<number>
  hours: ReadonlySet<number>
  days: ReadonlySet<number>
  months: ReadonlySet<number>
  weekdays: ReadonlySet<number>
}

/** Parse one cron field into a match set; false on any syntax error. */
function parseCronField(field: string, min: number, max: number, out: Set<number>): boolean {
  for (const part of field.split(',')) {
    const [range, stepRaw] = part.split('/')
    const step = stepRaw === undefined ? 1 : Number.parseInt(stepRaw, 10)
    if (!Number.isInteger(step) || step < 1) return false
    let lo: number
    let hi: number
    if (range === undefined || range === '') return false
    if (range === '*') {
      lo = min
      hi = max
    } else if (range.includes('-')) {
      const [a, b] = range.split('-')
      lo = Number.parseInt(a ?? '', 10)
      hi = Number.parseInt(b ?? '', 10)
      if (!Number.isInteger(lo) || !Number.isInteger(hi)) return false
    } else {
      lo = Number.parseInt(range, 10)
      if (!Number.isInteger(lo)) return false
      hi = stepRaw === undefined ? lo : max
    }
    if (lo < min || hi > max || lo > hi) return false
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out.size > 0
}

/**
 * The next time at or after `from` matching the cron sets (local time),
 * or null when no match exists within four years (e.g. Feb 30).
 * @param match - parsed cron sets.
 * @param from - epoch ms start point (inclusive match candidate).
 * @returns the next match's epoch ms, or null.
 */
export function nextCronTime(match: CronMatch, from: number): number | null {
  // Walk minute by minute from the next whole minute, capped at ~4 years.
  const start = new Date(from)
  start.setSeconds(0, 0)
  start.setMinutes(start.getMinutes() + 1)
  const cap = from + 4 * 366 * 24 * 60 * 60 * 1000
  let t = start.getTime()
  while (t <= cap) {
    const d = new Date(t)
    if (
      match.months.has(d.getMonth() + 1)
      && match.days.has(d.getDate())
      && match.weekdays.has(d.getDay())
      && match.hours.has(d.getHours())
      && match.minutes.has(d.getMinutes())
    ) {
      return t
    }
    t += 60_000
  }
  return null
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** Who performed a write. */
export type Actor =
  | { kind: 'user' }
  | { kind: 'agent'; sessionId: string }
  | { kind: 'system' }

/** Structured row of a multi-repo merge system comment (0.6.4). */
export type SystemCommentRow = {
  /** Repo path relative to the workspace ('' = the workspace root repo). */
  repo: string
  outcome: 'merged' | 'noop' | 'failed'
  /** Failure reason (verbatim) when outcome = 'failed'. */
  error?: string
}

/** A progress/report comment on a task. */
export type CommentRecord = {
  id: string
  /** Comment body (plain text; UI renders as pre-wrapped). */
  body: string
  /** Optimistic-concurrency version of this comment. */
  version: number
  createdAt: number
  /**
   * The session that wrote this comment; absent for user-written ones. Host
   * system comments carry the acting session id, or a stable source tag
   * ('sched' / 'host') when no session is involved.
   */
  threadId?: string
  /**
   * i18n key of a host-generated system message (0.6.4). The GUI localizes it
   * at render time; `body` stays a zh fallback for agent tools / CSV / raw
   * JSON views.
   */
  systemKey?: string
  /** Flat {name} interpolation params for the system message. */
  systemParams?: Record<string, string>
  /** Structured per-repo rows for the multi-repo merge summary (0.6.4). */
  systemRows?: SystemCommentRow[]
  /**
   * When this comment was delivered to the task's conversation as a user
   * message (issue #51 Plan A explicit delivery); absent = still pending.
   * Only user comments (no threadId, no systemKey) are ever delivered.
   */
  deliveredAt?: number
  /** The execution that carried the delivery (live followup or the wake run). */
  deliveredExecutionId?: string
}

/** One commit produced by an isolated execution (hash + subject). */
export type CommitInfo = { hash: string; subject: string }

// ---------------------------------------------------------------------------
// Multi-repo mirror isolation (0.6.3)
// ---------------------------------------------------------------------------

/**
 * Max repos ONE task mirror may cover (0.6.3): the workspace root repo plus
 * its parallel nested repos. A workspace discovering more degrades the whole
 * worktree run to the original directory (plan §4.1 — predictable, and never
 * a half-built mirror).
 */
export const MAX_MIRROR_REPOS = 8

/**
 * Whether `rel` is a legal repo-path key (0.6.3): `''` = the workspace root
 * repo; otherwise a relative forward-slash path with no traversal/absolute
 * shape and no dot segments. These keys ride into filesystem joins
 * (`<workspace>/<rel>`) and ledger maps — the same R4 paranoia as task ids.
 */
export function isValidRelRepoPath(rel: string): boolean {
  if (rel === '') return true
  if (rel.length === 0 || rel.length > 300) return false
  if (/^[A-Za-z]:[\\/]/.test(rel) || rel.startsWith('\\\\') || rel.startsWith('/')) return false
  const parts = rel.split('/')
  return parts.every(p =>
    p.length > 0 && p !== '.' && p !== '..' && !p.startsWith('.') && !/[\\:*?"<>|]/.test(p))
}

/**
 * Per-repo isolation + evidence facts for one execution (0.6.3 multi-repo
 * mirror). Present only when the mirror covers MORE than the workspace root
 * repo alone (or has skipped repos) — a plain single-repo run keeps the
 * legacy flat fields above, untouched, so old ledgers/clients stay blind to
 * this. The root repo (when mirrored) ALSO dual-writes the flat fields.
 */
export type ExecutionRepoEvidence = {
  /** Repo path relative to the workspace ('' = the workspace root repo). */
  repo: string
  /** The task branch checked out in this repo's worktree. */
  branch: string
  /** Absolute path of the repo's worktree inside the task mirror. */
  worktreePath: string
  /** HEAD of the task branch before the execution started. */
  baseCommit?: string
  /** HEAD at settlement. */
  headCommit?: string
  /** Commits between baseCommit and headCommit (capped, newest first). */
  commits?: CommitInfo[]
  commitsTotal?: number
  /** Uncommitted changes at settlement (`status --porcelain` lines, capped). */
  dirtyFiles?: string[]
  dirtyFilesTotal?: number
  diffStat?: string
  changedFiles?: number
}

/**
 * The structured execution report an agent submits at handoff (0.4.0).
 * Commits/dirty/diff facts are host-collected git evidence — the report
 * covers the BUSINESS side the host cannot see.
 */
export type ExecutionReport = {
  /** What was done (1..2000 chars, required). */
  summary: string
  /** Files the agent changed (paths, ≤50 × 300 chars). */
  changedFiles: string[]
  /** How the work was self-verified (≤50 × 300 chars). */
  checks: string[]
  /** Produced artifacts worth reviewing (≤30 × 300 chars). */
  artifacts: string[]
  /** Known remaining risks / follow-ups (≤2000 chars, '' allowed). */
  risk: string
}

/** One Definition-of-Done checklist item (0.4.0). */
export type ChecklistItem = {
  id: string
  /** What must be true for acceptance (1..200 chars). */
  text: string
  checked: boolean
  /** Who checked it: an agent session id, or 'user' for GUI toggles. */
  checkedBy?: string
  /** When it was checked (epoch ms). */
  checkedAt?: number
  /** Evidence note attached when checking (≤400 chars). */
  note?: string
}

/** One execution attempt of a task. */
export type ExecutionRecord = {
  id: string
  /** The session this execution ran in; set once the session is really started. */
  sessionId?: string
  /** Effective configuration of a scheduled session; used only for compatible reuse. */
  sessionReuseKey?: string
  /** Why a bound scheduled session was replaced with a fresh conversation. */
  reuseFallbackNote?: string
  /** Trigger: manual button, the host scheduler, or a user comment wake (issue #51). */
  trigger: 'manual' | 'scheduled' | 'comment'
  startedAt?: number
  /** Most recent observed session activity, throttled by the host. */
  lastActivityAt?: number
  endedAt?: number
  outcome: 'running' | 'succeeded' | 'failed' | 'cancelled'
  error?: string
  /** Code isolation actually used (`none` also covers degraded worktree runs). */
  isolation?: IsolationMode
  /** Why worktree isolation degraded to running in the original directory. */
  isolationNote?: string
  /** The task branch this execution worked on (worktree runs only). */
  branch?: string
  /** Absolute path of the dedicated worktree (worktree runs only). */
  worktreePath?: string
  /** HEAD of the task branch before the execution started. */
  baseCommit?: string
  /** HEAD at settlement. */
  headCommit?: string
  /** Commits between baseCommit and headCommit (hash + subject; capped at 50, newest first). */
  commits?: CommitInfo[]
  /** Total commits before the evidence cap (equals commits.length when under it). */
  commitsTotal?: number
  /** Uncommitted changes present at settlement (`git status --porcelain` lines; capped at 100). */
  dirtyFiles?: string[]
  /** Total uncommitted lines before the evidence cap. */
  dirtyFilesTotal?: number
  /** Aggregate diff stat between baseCommit and headCommit. */
  diffStat?: string
  /** How many files differ between baseCommit and headCommit. */
  changedFiles?: number
  /** Per-repo facts of a multi-repo mirror run (0.6.3; absent on single-repo runs). */
  repos?: ExecutionRepoEvidence[]
  /** The agent's structured report, submitted via taskboard_execution_report. */
  report?: ExecutionReport
}

/** The per-model override a task may carry; absent = session default model. */
export type TaskModel = {
  provider: string
  model: string
  /** Thinking intensity / reasoning effort (optional; e.g. 'low', 'medium', 'high', 'none'). */
  reasoningEffort?: string
}

/** One task on the board. */
export function normalizeBlockedBy(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || id.length === 0)) throw new Error('blockedBy must be an array of task ids')
  if (new Set(value).size !== value.length) throw new Error('duplicate dependency')
  return [...value] as string[]
}

export type TaskRecord = {
  /** Local execution mirror owned by TeamRunner. Never claim or rerun as a board task. */
  teamProjection?: true
  /** Same-workspace prerequisite task ids. */
  blockedBy?: string[]
  /** External tracker provenance; local execution state remains independent. */
  external?: import('./external.ts').ExternalSource
  /**
   * The Jira issue this card owns, when the card created one.
   *
   * Distinct from `external`: `external` is provenance for an issue that
   * IMPORTED this card, and its sync engine owns it. This field is the
   * other direction — the card created the issue and owns it, so the
   * write-back path may update it.
   */
  jira?: import('./jira-link.ts').JiraLink
  /** A human acceptance waiting for Jira confirmation or manual recovery. */
  jiraAcceptance?: import('./jira-link.ts').JiraAcceptance
  id: string
  title: string
  description: string
  /** Extra execution prompt; the execution session receives title+description+prompt. */
  prompt: string
  /** Owning project: a DSH workspace id. */
  workspaceId: string
  urgency: Urgency
  status: TaskStatus
  /** Horizontal marker: work cannot continue right now (any non-terminal status). */
  blocked: boolean
  /** Omitted = infer; true = explicit human wait; false = suppress inference. */
  waitingForHuman?: boolean
  /** Explanation only; never put credentials or secret values here. */
  waitingReason?: string
  execution: ExecutionConfig
  model?: TaskModel
  /** Code isolation for executions (omitted = the worktree default; see {@link IsolationMode}). */
  isolation?: IsolationMode
  /**
   * The agent preset execution sessions are composed from (omitted = the
   * deployment default preset). Recorded on the session header and mounted
   * via the presets service at creation — this is what hands the session its
   * tool set. Editable any time (each run composes fresh).
   */
  presetId?: string
  /**
   * Execution permission preset (0.5.5; see {@link PermissionMode}).
   */
  permission?: PermissionMode
  /**
   * Definition-of-Done acceptance checklist (0.4.0). Agents may append items
   * and check/uncheck them (with evidence); the GUI may edit the whole list.
   * Unchecked items highlight at review time; done stays user-only.
   */
  checklist?: ChecklistItem[]
  /**
   * The task branch fixed at the FIRST worktree creation. When the user (or
   * an agent tool, issue #98) supplied an explicit branch it is used as-is
   * (sanitized); otherwise it is generated from the board naming preset
   * (`buildBranchName`, default the legacy `task/<标题>+<taskId>`).
   * Renaming the task afterwards never changes it (history preservation).
   * If preparation must use a fallback because another worktree holds this
   * branch, the actual fallback replaces the pin for merge and continuation.
   * Multi-repo mirror runs (0.6.3): this stays the WORKSPACE ROOT repo's
   * branch; every nested repo pins its own under {@link branches}.
   */
  branch?: string
  /**
   * Per-repo task branches of a multi-repo mirror task (0.6.3): repo path
   * relative to the workspace (never `''` — the root uses {@link branch})
   * → branch name. Pinned at the repo's FIRST successful worktree creation,
   * same rename-proof and collision-fallback semantics as {@link branch}.
   */
  branches?: Record<string, string>
  /**
   * The session currently holding the in-progress claim (explicit claim or a
   * live execution). Present only while `status === 'in_progress'`: any move
   * out of in_progress releases it. `updatedBy` is audit-only — user edits no
   * longer erase the holder.
   */
  claimedBy?: string
  /** When the current holder claimed the task (epoch ms). */
  claimedAt?: number
  version: number
  createdAt: number
  updatedAt: number
  createdBy: Actor
  updatedBy: Actor
  comments: CommentRecord[]
  executions: ExecutionRecord[]
  /** Confirmed permanent DSH deletions; retain audit IDs but never open or reuse them. */
  deletedSessionIds?: string[]
  /** How many older execution records were pruned by the retention cap. */
  executionsPruned?: number
  /**
   * Id of the task this card continues (0.7.x periodic execution): when a
   * PERIODIC scheduled task succeeds, the finished card moves to in_review
   * and a fresh todo card carrying the cron is minted to keep the cycle
   * going. Absent on originally created tasks.
   */
  spawnedFrom?: string
  /** Soft-delete marker set by agent `taskboard_delete`; user confirms the purge. */
  trashedAt?: number
}

/** Retention cap: how many execution records each task keeps (oldest pruned). */
export const MAX_EXECUTIONS = 20

/**
 * Enforce the execution-record retention cap on one task (in place): keep the
 * newest {@link MAX_EXECUTIONS} records, count the dropped ones in
 * `executionsPruned`. Running records are always the newest, never dropped.
 * @param task - the task to prune.
 */
export function pruneExecutions(task: TaskRecord): void {
  if (task.executions.length <= MAX_EXECUTIONS) return
  const dropped = task.executions.length - MAX_EXECUTIONS
  task.executions = task.executions.slice(-MAX_EXECUTIONS)
  task.executionsPruned = (task.executionsPruned ?? 0) + dropped
}

/**
 * Mint the successor card of a PERIODIC scheduled task that just succeeded
 * (0.7.x): the finished card goes to in_review for acceptance while this
 * fresh todo card carries the cron onward, keeping the cycle alive. The
 * next run is recomputed from `now` (no compensating catch-up burst).
 * Task branches are NOT carried over (#94): each cycle pins its own
 * `task/<标题>+<taskId>` on its first run, because the predecessor's live
 * in_review worktree holds its branch checked out until acceptance.
 * Pure: the caller pushes the returned record into the ledger.
 * @param source - the finished periodic task (still carrying its cron).
 * @param prevExecutionId - id of the execution that just succeeded.
 * @param now - current epoch ms.
 * @returns the successor task record.
 */
export function spawnNextCycle(source: TaskRecord, prevExecutionId: string | undefined, now: number): TaskRecord {
  const cron = source.execution.cron
  if (cron === undefined) throw new Error('spawnNextCycle: source task has no cron')
  const match = parseCron(cron)
  const next = match === null ? undefined : nextCronTime(match, now) ?? undefined
  if (next === undefined) throw new Error('spawnNextCycle: cron has no upcoming match within 4 years')
  return {
    id: newTaskId(),
    title: source.title,
    description: source.description,
    prompt: source.prompt,
    workspaceId: source.workspaceId,
    urgency: source.urgency,
    status: 'todo',
    blocked: false,
    ...(source.blockedBy !== undefined ? { blockedBy: [...source.blockedBy] } : {}),
    execution: { mode: 'scheduled', cron, nextRunAt: next, periodicCompletion: source.execution.periodicCompletion ?? DEFAULT_PERIODIC_COMPLETION,
      ...(source.execution.reuseSessionId !== undefined ? { reuseSessionId: source.execution.reuseSessionId } : {}),
      ...(source.execution.sessionReuseMode !== undefined ? { sessionReuseMode: source.execution.sessionReuseMode } : {}),
      ...(source.execution.autoReuseSessionId !== undefined ? { autoReuseSessionId: source.execution.autoReuseSessionId } : {}),
      ...(source.execution.autoReuseSessionKey !== undefined ? { autoReuseSessionKey: source.execution.autoReuseSessionKey } : {}) },
    ...(source.model !== undefined ? { model: structuredClone(source.model) } : {}),
    ...(source.isolation !== undefined ? { isolation: source.isolation } : {}),
    ...(source.presetId !== undefined ? { presetId: source.presetId } : {}),
    ...(source.permission !== undefined ? { permission: source.permission } : {}),
    ...(source.checklist !== undefined
      ? { checklist: source.checklist.map(item => ({ ...item, checked: false, checkedBy: undefined, checkedAt: undefined, note: undefined })) }
      : {}),
    // Issue #94: branch/branches are deliberately NOT inherited. The
    // predecessor's in_review card keeps its live worktree (holding the
    // branch checked out) until a human accepts it; a successor pinned to
    // the same branch could never `git branch -f` it and would silently
    // degrade to in-place execution from cycle 2 on. The successor derives
    // its own `task/<标题>+<新taskId>` on its first run instead.
    spawnedFrom: source.id,
    version: 1,
    createdAt: now,
    updatedAt: now,
    createdBy: { kind: 'system' },
    updatedBy: { kind: 'system' },
    comments: [{
      id: newCommentId(),
      body: normalizeBody(`[系统] 定期任务上一轮执行完毕（执行 ${prevExecutionId ?? '未知'}），本卡承接定时继续下一轮；上一轮成果见 ${source.id} 的待验收。`),
      systemKey: 'sys.spawnedFrom',
      systemParams: { sourceId: source.id, executionId: prevExecutionId ?? '' },
      version: 1,
      createdAt: now,
    }],
    executions: [],
  }
}

/** The whole durable ledger. */
export type TaskLedger = {
  /** Non-secret sync metadata commits atomically with imported tasks. */
  externalSync?: Record<string, import('./external.ts').ExternalSyncRecord>
  schemaVersion: number
  /** Global monotonic revision; every mutation bumps it. */
  revision: number
  tasks: TaskRecord[]
  /** Board-level settings (0.5.0); absent on ledgers never touched by 设置. */
  settings?: BoardSettings
}

/** The same per-task contribution to both the admission gate and queue diagnostics. */
export function countRunningExecutions(task: Pick<TaskRecord, 'executions'>): number {
  let count = 0
  for (const execution of task.executions) if (execution.outcome === 'running') count++
  return count
}

/** Current ledger format version. */
export const LEDGER_SCHEMA_VERSION = 1

/** An empty ledger. */
export function emptyLedger(): TaskLedger {
  return { schemaVersion: LEDGER_SCHEMA_VERSION, revision: 0, tasks: [] }
}

// ---------------------------------------------------------------------------
// ids
// ---------------------------------------------------------------------------

/** Random base36 suffix. */
function suffix(): string {
  return Math.random().toString(36).slice(2, 8)
}

/**
 * Legal task id charset (R4): `t-<base36>-<base36>` from {@link newTaskId},
 * and the ONLY shape accepted from the outside (import) or used to build
 * filesystem paths (worktree dirs). Ids ride into `join(ws, '.dsh-worktrees',
 * id)` — a lax charset here is an arbitrary-directory delete primitive.
 */
export function isValidTaskId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id)
}

/** Mint a task id. */
export function newTaskId(): string {
  return `t-${Date.now().toString(36)}-${suffix()}`
}

/** Mint a comment id. */
export function newCommentId(): string {
  return `c-${Date.now().toString(36)}-${suffix()}`
}

/** Mint a checklist item id. */
export function newChecklistItemId(): string {
  return `k-${Date.now().toString(36)}-${suffix()}`
}

/** Mint an execution id. */
export function newExecutionId(): string {
  return `e-${Date.now().toString(36)}-${suffix()}`
}

// ---------------------------------------------------------------------------
// validation helpers (input shaping for tools and routes)
// ---------------------------------------------------------------------------

/**
 * Validate and normalize a title: trimmed, 1..200 chars.
 * @param raw - the raw input.
 * @returns the normalized title.
 * @throws when empty or too long.
 */
export function normalizeTitle(raw: string): string {
  const t = raw.trim()
  if (t.length === 0 || t.length > 200) {
    throw new Error('title must be 1..200 characters')
  }
  return t
}

/**
 * Validate a task prompt: trimmed, at most 8000 chars; empty becomes ''.
 * @param raw - the raw input.
 */
export function normalizePrompt(raw: string | undefined): string {
  const t = (raw ?? '').trim()
  if (t.length > 8000) throw new Error('prompt must be at most 8000 characters')
  return t
}

/**
 * Validate and normalize a comment body: trimmed, 1..4000 chars.
 * @param raw - the raw input.
 */
export function normalizeBody(raw: string): string {
  const t = raw.trim()
  if (t.length === 0 || t.length > 4000) {
    throw new Error('comment body must be 1..4000 characters')
  }
  return t
}

/**
 * Validate an urgency value.
 * @param raw - the raw input.
 */
export function asUrgency(raw: string): Urgency {
  if (!URGENCIES.includes(raw as Urgency)) {
    throw new Error(`urgency must be one of: ${URGENCIES.join(', ')}`)
  }
  return raw as Urgency
}

/**
 * Validate a status value.
 * @param raw - the raw input.
 */
export function asStatus(raw: string): TaskStatus {
  if (!ALL_STATUSES.includes(raw as TaskStatus)) {
    throw new Error(`status must be one of: ${ALL_STATUSES.join(', ')}`)
  }
  return raw as TaskStatus
}

/**
 * Parse a raw runAt input: epoch ms number or ISO date string → epoch ms.
 * @param raw - untyped runAt value.
 * @returns the epoch ms, or undefined when absent.
 */
function normalizeRunAt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw)
  if (typeof raw === 'string') {
    const t = Date.parse(raw)
    if (Number.isNaN(t)) throw new Error('execution.runAt is not a valid time (epoch ms or ISO string)')
    return t
  }
  throw new Error('execution.runAt must be an epoch ms number or an ISO date string')
}

/**
 * Validate an execution config request from raw tool/route input.
 * `scheduled` requires either a valid cron (periodic, 定期执行) or a runAt
 * instant (one-shot, 定时执行); the two are mutually exclusive. A cron's
 * first `nextRunAt` is computed from `now`.
 * @param raw - raw execution input ({@link ExecutionConfig} fields, untyped).
 * @param now - current epoch ms.
 * @param opts - `allowPastRunAt` lets the import path keep a historical
 *   one-shot instant instead of rejecting it.
 * @returns the normalized config.
 */
export function normalizeExecution(
  raw: { mode?: string; cron?: string; runAt?: unknown; periodicCompletion?: unknown; reuseSessionId?: unknown; sessionReuseMode?: unknown },
  now: number,
  opts?: { allowPastRunAt?: boolean },
): ExecutionConfig {
  const mode = raw.mode ?? 'claim'
  if (mode !== 'claim' && mode !== 'scheduled') {
    throw new Error("execution.mode must be 'claim' or 'scheduled'")
  }
  if (mode === 'claim') {
    if (raw.periodicCompletion !== undefined) throw new Error('execution.periodicCompletion requires a cron schedule')
    if (raw.reuseSessionId !== undefined) throw new Error('execution.reuseSessionId requires a scheduled task')
    if (raw.sessionReuseMode !== undefined) throw new Error('execution.sessionReuseMode requires a scheduled task')
    return { mode }
  }
  if (raw.reuseSessionId !== undefined && (typeof raw.reuseSessionId !== 'string' || raw.reuseSessionId.length === 0
    || raw.reuseSessionId.length > 256 || raw.reuseSessionId.trim() !== raw.reuseSessionId || /[\x00-\x1f\x7f]/.test(raw.reuseSessionId))) {
    throw new Error('execution.reuseSessionId must be a valid session id')
  }
  const reuseSession = raw.reuseSessionId === undefined ? {} : { reuseSessionId: raw.reuseSessionId as string }
  if (raw.sessionReuseMode !== undefined && raw.sessionReuseMode !== 'fresh' && raw.sessionReuseMode !== 'reuse') {
    throw new Error("execution.sessionReuseMode must be 'fresh' or 'reuse'")
  }
  const sessionReuseMode = raw.sessionReuseMode === undefined ? {} : { sessionReuseMode: raw.sessionReuseMode as ScheduledSessionReuseMode }
  const runAt = normalizeRunAt(raw.runAt)
  const cron = (raw.cron ?? '').trim()
  if (cron.length > 0 && runAt !== undefined) {
    throw new Error('execution: cron and runAt are mutually exclusive (periodic vs one-shot)')
  }
  if (runAt !== undefined) {
    if (raw.periodicCompletion !== undefined) throw new Error('execution.periodicCompletion requires a cron schedule')
    if (raw.sessionReuseMode !== undefined) throw new Error('execution.sessionReuseMode requires a cron schedule')
    if (!opts?.allowPastRunAt && runAt <= now) throw new Error('execution.runAt must be in the future')
    return { mode, runAt, nextRunAt: runAt, ...reuseSession }
  }
  const match = parseCron(cron)
  if (match === null) throw new Error('execution.cron is not a valid 5-field cron expression')
  const next = nextCronTime(match, now)
  if (next === null) throw new Error('execution.cron never matches within 4 years')
  const periodicCompletion = raw.periodicCompletion ?? DEFAULT_PERIODIC_COMPLETION
  if (periodicCompletion !== 'rearm' && periodicCompletion !== 'spawn') {
    throw new Error("execution.periodicCompletion must be 'rearm' or 'spawn'")
  }
  return { mode, cron, nextRunAt: next, periodicCompletion, ...reuseSession, ...sessionReuseMode }
}

/**
 * The effective prompt of a task: title+description, with the explicit
 * prompt appended when set — title+description+prompt.
 * @param task - the task.
 */
export function effectivePrompt(task: TaskRecord): string {
  const head = task.title
  const body = task.description.length > 0 ? `${head}\n\n${task.description}` : head
  return task.prompt.length > 0 ? `${body}\n\n${task.prompt}` : body
}

/**
 * Whether the task is currently claimed by a session (running state).
 * @param task - the task.
 */
export function isClaimedBy(task: TaskRecord): string | undefined {
  return task.status === 'in_progress' && task.claimedBy !== undefined ? task.claimedBy : undefined
}

/**
 * Maintain the explicit claim fields around a status change: entering
 * in_progress under a session records the holder (an execution-start or an
 * agent claim); every move out of in_progress releases the claim (handoff,
 * give-back, cancel). A user-driven move into in_progress records no holder —
 * no session works on it yet.
 * @param task - the task being written (mutated in place).
 * @param to - the target status.
 * @param now - current epoch ms.
 * @param holder - the session id claiming the task, when applicable.
 */
export function syncClaim(task: TaskRecord, to: TaskStatus, now: number, holder?: string): void {
  if (to !== 'in_progress') {
    delete task.claimedBy
    delete task.claimedAt
  } else if (holder !== undefined) {
    task.claimedBy = holder
    task.claimedAt = now
  }
}

/** System comment marker for an archived task that was accepted on archive. */
const ARCHIVED_ACCEPTED_SYSTEM_KEY = 'sys.acceptedArchive'

/** Whether a task is an archived task that was accepted when archived. */
export function isArchivedAccepted(task: Pick<TaskRecord, 'status' | 'comments'> | { status: TaskStatus; archivedAccepted: boolean }): boolean {
  if ('archivedAccepted' in task) return task.status === 'archived' && task.archivedAccepted
  return task.status === 'archived'
    && task.comments.some(comment => comment.systemKey === ARCHIVED_ACCEPTED_SYSTEM_KEY)
}

/** Record acceptance on an archived task once (idempotent). */
export function markArchivedAccepted(task: TaskRecord, now: number): void {
  if (task.comments.some(comment => comment.systemKey === ARCHIVED_ACCEPTED_SYSTEM_KEY)) return
  task.comments.push({
    id: newCommentId(),
    body: normalizeBody('[系统] 归档时视为验收通过。'),
    threadId: 'host',
    systemKey: ARCHIVED_ACCEPTED_SYSTEM_KEY,
    version: 1,
    createdAt: now,
  })
}

/** Record acceptance when a move into archived comes from an accepted state. */
export function acceptArchiveOnMove(task: TaskRecord, from: TaskStatus, to: TaskStatus, now: number): void {
  if (to === 'archived' && (from === 'done' || from === 'in_review')) markArchivedAccepted(task, now)
}

/**
 * Collect unique execution session IDs associated with a task:
 * - executions with a non-empty `sessionId`
 * Creator and claim sessions may serve other tasks and are never included.
 * Bulk ARCHIVE semantics: only sessions this task owns are listed, so the
 * user's originating conversation is never swept up. For UI navigation and
 * follow-up routing use {@link taskSessionId} instead.
 * @param task - the task record to inspect.
 * @returns an array of distinct session IDs in stable discovery order.
 */
export function taskAssociatedSessionIds(task: TaskRecord): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const push = (raw: unknown) => {
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (trimmed.length > 0 && !seen.has(trimmed) && !isTaskSessionDeleted(task, trimmed)) {
        seen.add(trimmed)
        result.push(trimmed)
      }
    }
  }

  if (Array.isArray(task.executions)) {
    for (const ex of task.executions) {
      if (ex !== null && typeof ex === 'object') {
        push((ex as { sessionId?: unknown }).sessionId)
      }
    }
  }
  return result
}

export function isTaskSessionDeleted(task: TaskRecord, id: string | undefined): boolean {
  return id !== undefined && (task.deletedSessionIds?.includes(id) ?? false)
}

/**
 * The ONE conversation a card points at for navigation and follow-up, by
 * descending priority:
 *
 * 1. the running execution's session;
 * 2. the most recent execution that recorded a session;
 * 3. the session holding the claim (only meaningful while in progress);
 * 4. a scheduled binding (`autoReuseSessionId` / `reuseSessionId`);
 * 5. the AGENT session that created the card — the conversation the work was
 *    asked for in — then the last agent editor as a final fallback.
 *
 * Rules 1–4 cover work the board itself executed. Rule 5 exists because a card
 * created in a conversation and worked on in that same conversation records NO
 * execution (nothing spawned a session), so without it five of six cards could
 * not be navigated back to the conversation they came from.
 *
 * Deliberately NOT {@link taskAssociatedSessionIds}: that one answers "which
 * sessions does this task OWN" for archiving and must stay execution-only,
 * while this one answers "where does the human talk to this task".
 * @param task - the task record to inspect.
 * @returns the session id, or undefined when the card has no conversation yet.
 */
export function taskSessionId(task: TaskRecord): string | undefined {
  // Preserve the existing priority while omitting confirmed-deleted targets.
  const live = (id: string | undefined): id is string => !!id && !isTaskSessionDeleted(task, id)
  const running = task.executions?.find(ex => ex.outcome === 'running' && live(ex.sessionId))
  if (running?.sessionId !== undefined) return running.sessionId
  const sessionExecution = [...(task.executions ?? [])].reverse().find(ex => live(ex.sessionId))
  if (sessionExecution?.sessionId !== undefined) return sessionExecution.sessionId
  if (live(task.claimedBy) && task.claimedBy.startsWith('session-')) return task.claimedBy
  if (live(task.execution?.autoReuseSessionId)) return task.execution.autoReuseSessionId
  if (live(task.execution?.reuseSessionId)) return task.execution.reuseSessionId
  if (task.createdBy?.kind === 'agent' && live(task.createdBy.sessionId)) return task.createdBy.sessionId
  if (task.updatedBy?.kind === 'agent' && live(task.updatedBy.sessionId)) return task.updatedBy.sessionId
  return undefined
}

/**
 * Validate and normalize a pinned model: `{ provider, model, reasoningEffort? }`,
 * provider and model must be non-empty trimmed strings.
 * @param raw - the raw input.
 * @returns the normalized model.
 * @throws when the shape or the fields are invalid.
 */
export function normalizeModel(raw: unknown): TaskModel {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('model must be { provider: string, model: string }')
  }
  const { provider, model, reasoningEffort } = raw as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (typeof provider !== 'string' || typeof model !== 'string') {
    throw new Error('model must be { provider: string, model: string }')
  }
  const p = provider.trim()
  const m = model.trim()
  if (p.length === 0 || m.length === 0) {
    throw new Error('model.provider and model.model must be non-empty strings')
  }
  const eff = typeof reasoningEffort === 'string' && reasoningEffort.trim().length > 0 ? reasoningEffort.trim() : undefined
  return { provider: p, model: m, ...(eff !== undefined ? { reasoningEffort: eff } : {}) }
}

// ---------------------------------------------------------------------------
// template category validation (0.8.8)
// ---------------------------------------------------------------------------

/** Length cap for a user-defined template category label. */
export const MAX_TEMPLATE_CATEGORY_LENGTH = 30

/**
 * Normalize a template category label: trimmed; empty means the default
 * bucket (undefined, not a stored empty string).
 * @param raw - the raw category value.
 * @throws when the value is not a string or exceeds the length cap.
 */
export function normalizeTemplateCategory(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw new Error('template category must be a string')
  const category = raw.trim()
  if (category.length === 0) return undefined
  if (category.length > MAX_TEMPLATE_CATEGORY_LENGTH) {
    throw new Error(`template category must be 1..${MAX_TEMPLATE_CATEGORY_LENGTH} characters`)
  }
  return category
}

// ---------------------------------------------------------------------------
// checklist + report validation (0.4.0)
// ---------------------------------------------------------------------------

/** Checklist size cap per task. */
export const MAX_CHECKLIST_ITEMS = 30

/** Checklist item text cap (chars). */
export const MAX_CHECKLIST_TEXT = 200

/**
 * Validate and normalize one checklist text line: trimmed, 1..200 chars.
 * @param raw - the raw text.
 * @throws when empty or too long.
 */
export function normalizeChecklistText(raw: string): string {
  const t = raw.trim()
  if (t.length === 0 || t.length > MAX_CHECKLIST_TEXT) {
    throw new Error(`checklist item text must be 1..${MAX_CHECKLIST_TEXT} characters`)
  }
  return t
}

/**
 * Build a fresh unchecked checklist from plain text lines (create route /
 * templates / tool adds).
 * @param texts - the item texts (validated individually).
 */
export function checklistFromTexts(texts: readonly string[]): ChecklistItem[] {
  const items = texts.map(text => ({ id: newChecklistItemId(), text: normalizeChecklistText(text), checked: false }))
  if (items.length > MAX_CHECKLIST_ITEMS) {
    throw new Error(`checklist may hold at most ${MAX_CHECKLIST_ITEMS} items`)
  }
  return items
}

/**
 * Validate and normalize a full checklist array (GUI update route, import):
 * missing ids are minted, text is checked, checked flags must be booleans,
 * checkedBy/checkedAt are kept only on checked items.
 * @param raw - untyped array from the wire.
 * @throws with a readable reason on any invalid entry.
 */
export function normalizeChecklist(raw: unknown): ChecklistItem[] {
  if (!Array.isArray(raw)) throw new Error('checklist must be an array')
  if (raw.length > MAX_CHECKLIST_ITEMS) {
    throw new Error(`checklist may hold at most ${MAX_CHECKLIST_ITEMS} items`)
  }
  return raw.map((entry): ChecklistItem => {
    if (typeof entry !== 'object' || entry === null) throw new Error('checklist item must be an object')
    const e = entry as Record<string, unknown>
    const text = normalizeChecklistText(typeof e.text === 'string' ? e.text : '')
    const id = typeof e.id === 'string' && e.id.trim().length > 0 ? e.id.trim() : newChecklistItemId()
    const checked = e.checked === true
    const checkedBy = typeof e.checkedBy === 'string' ? e.checkedBy.trim().slice(0, 100) : undefined
    const checkedAt = typeof e.checkedAt === 'number' && Number.isFinite(e.checkedAt) ? e.checkedAt : undefined
    const note = typeof e.note === 'string' && e.note.trim().length > 0 ? e.note.trim().slice(0, 400) : undefined
    if (!checked) return { id, text, checked: false }
    return {
      id,
      text,
      checked: true,
      ...(checkedBy !== undefined && checkedBy.length > 0 ? { checkedBy } : {}),
      ...(checkedAt !== undefined ? { checkedAt } : {}),
      ...(note !== undefined ? { note } : {}),
    }
  })
}

/** Checklist progress: how many items are checked (absent checklist → 0/0). */
export function checklistProgress(task: Pick<TaskRecord, 'checklist'>): { done: number; total: number } {
  const items = task.checklist ?? []
  return { done: items.filter(i => i.checked).length, total: items.length }
}

/** Report string-list caps. */
const REPORT_LIST_CAPS = { changedFiles: 50, checks: 50, artifacts: 30 } as const

/** Per-entry cap for report lists (chars). */
const REPORT_ENTRY_MAX = 300

/** Validate one report string list: strings trimmed 1..300 chars. */
function normalizeReportList(raw: unknown, field: keyof typeof REPORT_LIST_CAPS): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error(`report.${field} must be an array of strings`)
  const out = raw.map(entry => {
    if (typeof entry !== 'string') throw new Error(`report.${field} must be an array of strings`)
    const t = entry.trim()
    if (t.length === 0 || t.length > REPORT_ENTRY_MAX) {
      throw new Error(`report.${field} entries must be 1..${REPORT_ENTRY_MAX} characters`)
    }
    return t
  })
  if (out.length > REPORT_LIST_CAPS[field]) {
    throw new Error(`report.${field} may hold at most ${REPORT_LIST_CAPS[field]} entries`)
  }
  return out
}

/**
 * Validate and normalize a structured execution report.
 * @param raw - untyped tool/route input.
 * @throws with a readable reason on any invalid field.
 */
export function normalizeExecutionReport(raw: unknown): ExecutionReport {
  if (typeof raw !== 'object' || raw === null) throw new Error('report must be an object')
  const e = raw as Record<string, unknown>
  const summary = typeof e.summary === 'string' ? e.summary.trim() : ''
  if (summary.length === 0 || summary.length > 2000) {
    throw new Error('report.summary must be 1..2000 characters')
  }
  const risk = typeof e.risk === 'string' ? e.risk.trim().slice(0, 2000) : ''
  return {
    summary,
    changedFiles: normalizeReportList(e.changedFiles, 'changedFiles'),
    checks: normalizeReportList(e.checks, 'checks'),
    artifacts: normalizeReportList(e.artifacts, 'artifacts'),
    risk,
  }
}

// ---------------------------------------------------------------------------
// ledger import validation (0.4.0)
// ---------------------------------------------------------------------------

/** Result classifying every task in an import file against the live ledger. */
export type ImportPlan = {
  externalSync?: Record<string, import('./external.ts').ExternalSyncRecord>
  /** Structurally valid tasks whose ids are new (merge adds them). */
  create: TaskRecord[]
  /** Structurally valid tasks whose ids already exist (merge replaces them). */
  overwrite: TaskRecord[]
  /** Invalid entries with a human-readable reason (never imported). */
  invalid: Array<{ id?: string; reason: string }>
  /** The file's board settings (0.5.0); replace-mode swaps them, merge keeps the live ones. */
  settings?: BoardSettings
}

/** One unknown-value read helper: string fields with defaults. */
function strOr(raw: Record<string, unknown>, key: string, fallback: string): string {
  const v = raw[key]
  return typeof v === 'string' ? v : fallback
}

/** One unknown-value read helper: finite numbers with defaults. */
function numOr(raw: Record<string, unknown>, key: string, fallback: number): number {
  const v = raw[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** Evidence caps for imported per-repo facts (aligns the host's collect caps). */
const IMPORT_COMMIT_CAP = 50
const IMPORT_DIRTY_CAP = 100

/**
 * Sanitize an imported per-task branches map (0.6.3): legal repo keys only,
 * non-empty branch strings, capped at {@link MAX_MIRROR_REPOS} entries.
 * @returns undefined when nothing legal remains.
 */
export function normalizeBranchesMap(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_MIRROR_REPOS) break
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) continue
    if (key === '' || !isValidRelRepoPath(key)) continue
    out[key] = value.trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Sanitize ONE imported per-repo evidence entry (0.6.3): rebuilds the record
 * field by field, capping evidence arrays like the host's own collection.
 * @returns undefined for a structurally illegal entry (dropped, not fatal).
 */
export function normalizeRepoEvidence(raw: unknown): ExecutionRepoEvidence | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const e = raw as Record<string, unknown>
  if (typeof e.repo !== 'string' || !isValidRelRepoPath(e.repo)) return undefined
  if (typeof e.branch !== 'string' || e.branch.length === 0 || e.branch.length > 200) return undefined
  if (typeof e.worktreePath !== 'string' || e.worktreePath.length === 0 || e.worktreePath.length > 1000) return undefined
  const commits = Array.isArray(e.commits)
    ? e.commits.filter((c): c is CommitInfo =>
        typeof c === 'object' && c !== null && typeof (c as CommitInfo).hash === 'string'
          && typeof (c as CommitInfo).subject === 'string').slice(0, IMPORT_COMMIT_CAP)
    : undefined
  const dirtyFiles = Array.isArray(e.dirtyFiles)
    ? e.dirtyFiles.filter((l): l is string => typeof l === 'string').slice(0, IMPORT_DIRTY_CAP)
    : undefined
  return {
    repo: e.repo,
    branch: e.branch,
    worktreePath: e.worktreePath,
    ...(typeof e.baseCommit === 'string' ? { baseCommit: e.baseCommit.slice(0, 100) } : {}),
    ...(typeof e.headCommit === 'string' ? { headCommit: e.headCommit.slice(0, 100) } : {}),
    ...(commits !== undefined && commits.length > 0 ? { commits } : {}),
    ...(typeof e.commitsTotal === 'number' && Number.isFinite(e.commitsTotal) ? { commitsTotal: e.commitsTotal } : {}),
    ...(dirtyFiles !== undefined && dirtyFiles.length > 0 ? { dirtyFiles } : {}),
    ...(typeof e.dirtyFilesTotal === 'number' && Number.isFinite(e.dirtyFilesTotal) ? { dirtyFilesTotal: e.dirtyFilesTotal } : {}),
    ...(typeof e.diffStat === 'string' ? { diffStat: e.diffStat.slice(0, 500) } : {}),
    ...(typeof e.changedFiles === 'number' && Number.isFinite(e.changedFiles) ? { changedFiles: e.changedFiles } : {}),
  }
}

/**
 * Validate ONE imported task record (pure): rebuilds it field by field with
 * the normal validators, minting missing ids and re-arming cron. Executions
 * left `running` by the exporting machine are marked failed — their
 * settlement watchers died there and can never settle here.
 * @param raw - the untyped record.
 * @param now - current epoch ms (defaults for timestamps).
 * @returns the rebuilt record, or a rejection reason.
 */
export function validateImportedTask(raw: unknown, now: number): { ok: true; task: TaskRecord } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'not an object' }
  const e = raw as Record<string, unknown>
  const id = typeof e.id === 'string' ? e.id.trim() : ''
  const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })
  // R4①: length alone let traversal-shaped ids (`../../x`, `..\..\x`) into
  // the ledger; the charset gate is the primary defense for every downstream
  // filesystem use of a task id.
  if (!isValidTaskId(id)) return fail('missing/invalid id (must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$)')
  try {
    const rawExecution = typeof e.execution === 'object' && e.execution !== null
      ? e.execution as { mode?: string; cron?: string; runAt?: unknown; periodicCompletion?: unknown; reuseSessionId?: unknown; sessionReuseMode?: unknown; autoReuseSessionId?: unknown; autoReuseSessionKey?: unknown; queuedRunAt?: unknown; queuedAt?: unknown; dispatchingRunAt?: unknown }
      : {}
    const execution = normalizeExecution(
      rawExecution,
      now,
      { allowPastRunAt: true },
    )
    // These pointers are host-owned runtime state. Retain only well-formed
    // values from an exported ledger; a stale pointer merely falls back to a
    // fresh conversation when the next scheduled run starts.
    if (execution.sessionReuseMode !== 'fresh' && typeof rawExecution.autoReuseSessionId === 'string'
      && rawExecution.autoReuseSessionId.length > 0 && rawExecution.autoReuseSessionId.length <= 256) {
      execution.autoReuseSessionId = rawExecution.autoReuseSessionId
      if (typeof rawExecution.autoReuseSessionKey === 'string' && rawExecution.autoReuseSessionKey.length <= 1024) {
        execution.autoReuseSessionKey = rawExecution.autoReuseSessionKey
      }
    }
    // Queue markers are scheduler-owned, but must survive export/import: an
    // online-and-queued window is not equivalent to an offline missed window.
    const queuedWindow = typeof rawExecution.queuedRunAt === 'number' && Number.isFinite(rawExecution.queuedRunAt)
      ? rawExecution.queuedRunAt
      : typeof rawExecution.dispatchingRunAt === 'number' && Number.isFinite(rawExecution.dispatchingRunAt)
        ? rawExecution.dispatchingRunAt
        : undefined
    if (execution.mode === 'scheduled' && queuedWindow !== undefined && typeof rawExecution.queuedAt === 'number'
      && Number.isFinite(rawExecution.queuedAt)) {
      execution.queuedRunAt = queuedWindow
      execution.queuedAt = rawExecution.queuedAt
    }
    const comments: CommentRecord[] = []
    if (Array.isArray(e.comments)) {
      for (const c of e.comments) {
        if (typeof c !== 'object' || c === null) return fail('invalid comment entry')
        const ce = c as Record<string, unknown>
        const body = typeof ce.body === 'string' ? ce.body : ''
        if (body.trim().length === 0 || body.length > 4000) return fail('invalid comment body')
        comments.push({
          id: typeof ce.id === 'string' && ce.id.length > 0 ? ce.id : newCommentId(),
          body,
          version: numOr(ce, 'version', 1),
          createdAt: numOr(ce, 'createdAt', now),
          ...(typeof ce.threadId === 'string' ? { threadId: ce.threadId } : {}),
          // Delivery markers survive export/import (issue #51): a delivered
          // comment must never re-deliver after a ledger round-trip.
          ...(typeof ce.deliveredAt === 'number' && Number.isFinite(ce.deliveredAt)
            ? { deliveredAt: ce.deliveredAt, ...(typeof ce.deliveredExecutionId === 'string' ? { deliveredExecutionId: ce.deliveredExecutionId } : {}) }
            : {}),
          ...(typeof ce.systemKey === 'string' && /^sys\.[A-Za-z0-9]+$/.test(ce.systemKey) && ce.systemKey.length <= 100
            ? {
                systemKey: ce.systemKey,
                ...(typeof ce.systemParams === 'object' && ce.systemParams !== null && !Array.isArray(ce.systemParams)
                  ? { systemParams: Object.fromEntries(Object.entries(ce.systemParams).filter(([key, value]) => key.length <= 100 && typeof value === 'string' && value.length <= 4000).slice(0, 20)) as Record<string, string> }
                  : {}),
                ...(Array.isArray(ce.systemRows)
                  ? { systemRows: ce.systemRows.filter((row): row is SystemCommentRow => typeof row === 'object' && row !== null
                      && typeof row.repo === 'string' && (row.repo === '' || isValidRelRepoPath(row.repo))
                      && ['merged', 'noop', 'failed'].includes(row.outcome)
                      && (row.error === undefined || typeof row.error === 'string'))
                    .slice(0, MAX_MIRROR_REPOS).map(row => ({ repo: row.repo, outcome: row.outcome, ...(row.error !== undefined ? { error: row.error.slice(0, 4000) } : {}) })) }
                  : {}),
              }
            : {}),
        })
      }
    } else return fail('comments must be an array')
    const executions: ExecutionRecord[] = []
    if (Array.isArray(e.executions)) {
      for (const x of e.executions) {
        if (typeof x !== 'object' || x === null) return fail('invalid execution entry')
        const xe = x as Record<string, unknown>
        const trigger = xe.trigger === 'scheduled' ? 'scheduled' : xe.trigger === 'comment' ? 'comment' : 'manual'
        const outcomeRaw = xe.outcome
        if (outcomeRaw !== 'running' && outcomeRaw !== 'succeeded' && outcomeRaw !== 'failed' && outcomeRaw !== 'cancelled') {
          return fail('invalid execution outcome')
        }
        // A running execution from the exporting machine can never settle
        // here — import it as failed with the reason recorded.
        const outcome = outcomeRaw === 'running' ? 'failed' as const : outcomeRaw
        executions.push({
          id: typeof xe.id === 'string' && xe.id.length > 0 ? xe.id : newExecutionId(),
          ...(typeof xe.sessionId === 'string' ? { sessionId: xe.sessionId } : {}),
          ...(typeof xe.reuseFallbackNote === 'string' ? { reuseFallbackNote: xe.reuseFallbackNote.slice(0, 1000) } : {}),
          trigger,
          ...(typeof xe.startedAt === 'number' ? { startedAt: xe.startedAt } : {}),
          ...(typeof xe.lastActivityAt === 'number' ? { lastActivityAt: xe.lastActivityAt } : {}),
          ...(typeof xe.endedAt === 'number' ? { endedAt: xe.endedAt } : {}),
          outcome,
          ...(outcomeRaw === 'running' ? { error: 'imported while still running (settlement watcher died with the exporting host)' } : (typeof xe.error === 'string' ? { error: xe.error } : {})),
          ...(typeof xe.isolation === 'string' && (xe.isolation === 'worktree' || xe.isolation === 'none') ? { isolation: xe.isolation } : {}),
          ...(typeof xe.isolationNote === 'string' ? { isolationNote: xe.isolationNote } : {}),
          ...(typeof xe.branch === 'string' ? { branch: xe.branch } : {}),
          ...(typeof xe.worktreePath === 'string' ? { worktreePath: xe.worktreePath } : {}),
          ...(typeof xe.baseCommit === 'string' ? { baseCommit: xe.baseCommit } : {}),
          ...(typeof xe.headCommit === 'string' ? { headCommit: xe.headCommit } : {}),
          ...(Array.isArray(xe.commits) ? { commits: xe.commits.filter((c): c is CommitInfo =>
            typeof c === 'object' && c !== null && typeof (c as CommitInfo).hash === 'string' && typeof (c as CommitInfo).subject === 'string') } : {}),
          ...(typeof xe.commitsTotal === 'number' ? { commitsTotal: xe.commitsTotal } : {}),
          ...(Array.isArray(xe.dirtyFiles) ? { dirtyFiles: xe.dirtyFiles.filter((l): l is string => typeof l === 'string') } : {}),
          ...(typeof xe.dirtyFilesTotal === 'number' ? { dirtyFilesTotal: xe.dirtyFilesTotal } : {}),
          ...(typeof xe.diffStat === 'string' ? { diffStat: xe.diffStat } : {}),
          ...(typeof xe.changedFiles === 'number' ? { changedFiles: xe.changedFiles } : {}),
          ...(Array.isArray(xe.repos) ? { repos: xe.repos.slice(0, MAX_MIRROR_REPOS).map(normalizeRepoEvidence).filter((r): r is ExecutionRepoEvidence => r !== undefined) } : {}),
          ...(typeof xe.report === 'object' && xe.report !== null ? { report: normalizeExecutionReport(xe.report) } : {}),
        })
      }
    } else return fail('executions must be an array')
    const status = asStatus(strOr(e, 'status', 'todo'))
    const actorOf = (v: unknown): Actor => (typeof v === 'object' && v !== null && (v as Actor).kind === 'agent' && typeof (v as { sessionId?: unknown }).sessionId === 'string'
      ? { kind: 'agent', sessionId: (v as { sessionId: string }).sessionId }
      : { kind: 'user' })
    const branchesMap = normalizeBranchesMap(e.branches)
    const task: TaskRecord = {
      id,
      ...(e.teamProjection === true ? { teamProjection: true as const } : {}),
      title: normalizeTitle(strOr(e, 'title', '')),
      ...(normalizeExternalSource(e.external) !== undefined ? { external: normalizeExternalSource(e.external) } : {}),
      ...(jiraLinkOf(e.jira) !== undefined ? { jira: jiraLinkOf(e.jira) } : {}),
      ...(jiraAcceptanceOf(e.jiraAcceptance) !== undefined ? { jiraAcceptance: jiraAcceptanceOf(e.jiraAcceptance) } : {}),
      description: strOr(e, 'description', '').trim(),
      prompt: normalizePrompt(strOr(e, 'prompt', '')),
      workspaceId: strOr(e, 'workspaceId', ''),
      urgency: asUrgency(strOr(e, 'urgency', 'normal')),
      status,
      blocked: e.blocked === true,
      ...(e.blockedBy !== undefined ? { blockedBy: normalizeBlockedBy(e.blockedBy) } : {}),
      execution,
      ...(typeof e.model === 'object' && e.model !== null ? { model: normalizeModel(e.model) } : {}),
      ...(typeof e.isolation === 'string' && (e.isolation === 'worktree' || e.isolation === 'none') ? { isolation: e.isolation } : {}),
      ...(typeof e.presetId === 'string' && e.presetId.trim().length > 0 ? { presetId: e.presetId.trim() } : {}),
      ...(typeof e.permission === 'string' ? { permission: asPermission(e.permission) } : {}),
      ...(Array.isArray(e.checklist) ? { checklist: normalizeChecklist(e.checklist) } : {}),
      ...(typeof e.branch === 'string' ? { branch: e.branch } : {}),
      ...(branchesMap !== undefined ? { branches: branchesMap } : {}),
      ...(status === 'in_progress' && typeof e.claimedBy === 'string' ? { claimedBy: e.claimedBy } : {}),
      ...(status === 'in_progress' && typeof e.claimedAt === 'number' ? { claimedAt: e.claimedAt } : {}),
      version: Math.max(1, Math.trunc(numOr(e, 'version', 1))),
      createdAt: numOr(e, 'createdAt', now),
      updatedAt: numOr(e, 'updatedAt', now),
      createdBy: actorOf(e.createdBy),
      updatedBy: actorOf(e.updatedBy),
      comments,
      executions,
      ...(Array.isArray(e.deletedSessionIds) ? { deletedSessionIds: [...new Set(e.deletedSessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256))] } : {}),
      ...(typeof e.executionsPruned === 'number' ? { executionsPruned: e.executionsPruned } : {}),
      ...(typeof e.trashedAt === 'number' ? { trashedAt: e.trashedAt } : {}),
    }
    applyHumanWaitingPatch(task, e)
    if (task.workspaceId.length === 0 && task.external?.provider !== 'zentao') return fail('missing workspaceId')
    return { ok: true, task }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Minimal structural check for ONE ledger record at load time (S11): unlike
 * {@link validateImportedTask} this REBUILDS NOTHING (cron state, ids and
 * timestamps must survive a load untouched) — it only rejects entries whose
 * shape would break downstream consumers, including the R4 id charset.
 * @param raw - the untyped record.
 */
export function isPlausibleTaskRecord(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const t = raw as Record<string, unknown>
  return (t.blockedBy === undefined || (Array.isArray(t.blockedBy) && t.blockedBy.every(id => typeof id === 'string')))
    && typeof t.id === 'string' && isValidTaskId(t.id)
    && typeof t.title === 'string' && t.title.length > 0
    && typeof t.workspaceId === 'string' && (t.workspaceId.length > 0 || normalizeExternalSource(t.external)?.provider === 'zentao')
    && ALL_STATUSES.includes(t.status as TaskStatus)
    && typeof t.version === 'number' && Number.isFinite(t.version) && t.version >= 1
    && Array.isArray(t.comments) && Array.isArray(t.executions)
    && (t.deletedSessionIds === undefined || (Array.isArray(t.deletedSessionIds) && t.deletedSessionIds.every(id => typeof id === 'string')))
    && typeof t.execution === 'object' && t.execution !== null
    && (t.execution as { mode?: unknown }).mode !== undefined
}

/**
 * Validate a whole imported ledger and classify its tasks against the live
 * one (pure). Duplicate ids INSIDE the file are invalid (first wins, later
 * copies reported); schemaVersion must match {@link LEDGER_SCHEMA_VERSION}.
 * @param raw - the parsed import file.
 * @param knownIds - live ledger task ids.
 * @param now - current epoch ms.
 * @throws when the file is not a ledger or the schemaVersion is unsupported.
 */
export function validateLedgerImport(raw: unknown, knownIds: ReadonlySet<string>, now: number): ImportPlan {
  if (typeof raw !== 'object' || raw === null) throw new Error('导入文件不是 JSON 对象')
  const e = raw as Record<string, unknown>
  if (e.schemaVersion !== LEDGER_SCHEMA_VERSION) {
    throw new Error(`不支持的 schemaVersion ${String(e.schemaVersion)}（当前支持 ${LEDGER_SCHEMA_VERSION}）`)
  }
  if (!Array.isArray(e.tasks)) throw new Error('导入文件的 tasks 不是数组')
  const plan: ImportPlan = { create: [], overwrite: [], invalid: [], ...(e.settings !== undefined ? { settings: asBoardSettings(e.settings) } : {}),
    ...(e.externalSync !== undefined ? { externalSync: normalizeExternalSyncRecords(e.externalSync) } : {}) }
  const seen = new Set<string>()
  for (const entry of e.tasks) {
    const id = typeof (entry as { id?: unknown })?.id === 'string' ? (entry as { id: string }).id : undefined
    const result = validateImportedTask(entry, now)
    if (!result.ok) {
      plan.invalid.push({ ...(id !== undefined ? { id } : {}), reason: result.reason })
      continue
    }
    if (seen.has(result.task.id)) {
      plan.invalid.push({ id: result.task.id, reason: '文件内重复 id' })
      continue
    }
    seen.add(result.task.id)
    if (knownIds.has(result.task.id)) plan.overwrite.push(result.task)
    else plan.create.push(result.task)
  }
  return plan
}

/**
 * Compact list-projection of a task (token-friendly for `taskboard_list`).
 * @param task - the task.
 */
export type TaskSummary = {
  id: string
  title: string
  workspaceId: string
  urgency: Urgency
  status: TaskStatus
  blocked: boolean
  waitingForHuman?: boolean
  waitingReason?: string
  executionMode: ExecutionMode
  nextRunAt?: number
  model?: TaskModel
  permission?: PermissionMode
  version: number
  claimOwner?: string
  commentCount: number
  lastExecutionOutcome?: ExecutionRecord['outcome']
  /** Checklist progress (present only when the task has a checklist). */
  checklist?: { done: number; total: number }
  /** The Jira issue this card owns, when it has one. */
  jira?: import('./jira-link.ts').JiraLink
  jiraAcceptance?: import('./jira-link.ts').JiraAcceptance
  trashed: boolean
}

/**
 * Build the compact summary of a task.
 * @param task - the task.
 */
export function summarize(task: TaskRecord): TaskSummary {
  const last = task.executions.length > 0 ? task.executions[task.executions.length - 1] : undefined
  const checklist = task.checklist !== undefined && task.checklist.length > 0 ? checklistProgress(task) : undefined
  return {
    id: task.id,
    title: task.title,
    workspaceId: task.workspaceId,
    urgency: task.urgency,
    status: task.status,
    blocked: task.blocked,
    ...(typeof task.waitingForHuman === 'boolean' ? { waitingForHuman: task.waitingForHuman } : {}),
    ...(task.waitingForHuman === true && task.waitingReason ? { waitingReason: task.waitingReason } : {}),
    executionMode: task.execution.mode,
    nextRunAt: task.execution.nextRunAt,
    model: task.model,
    permission: task.permission,
    version: task.version,
    claimOwner: isClaimedBy(task),
    commentCount: task.comments.length,
    lastExecutionOutcome: last?.outcome,
    ...(checklist !== undefined ? { checklist } : {}),
    ...(task.jira !== undefined ? { jira: task.jira } : {}),
    ...(task.jiraAcceptance !== undefined ? { jiraAcceptance: task.jiraAcceptance } : {}),
    trashed: task.trashedAt !== undefined,
  }
}
