import type { SessionArchiveResult } from '../shared/api.ts'
import { archiveTaskSessions } from './archive-sessions.ts'
import { assertNotReferenced, dependenciesEnabled, dependencyError, dependencyState, gateEnabled, referencingTasks, validateDependencies } from '../shared/dependencies.ts'
import { applyHumanWaitingPatch, humanWaiting } from '../shared/human-wait.ts'
/**
 * The ten `taskboard_*` agent tools. All writes require a calling agent
 * session (ownership audit), carry optimistic-version checks, and enforce
 * the protocol gates in CODE, not in prompt text:
 *
 * - `move → done` is rejected for agent callers (user confirmation only)
 * - `move todo → in_progress` requires the calling session's workspace to
 *   match the task's project (claim boundary)
 * - moving or deleting a task held by another session is rejected
 * - `delete` for agent callers only sets the soft-delete marker
 * - checklist items may be added/checked by agents, but checking never
 *   completes the task (done stays user-only)
 *
 * OUTPUT CONTRACT (lesson: registry `createSuccessResult` renders
 * `output.render(args, value)` into `result.content`, and the loop feeds
 * exactly that content to the model — the raw JSON `value` never reaches
 * the model): render() IS the model-facing tool result. Every render must
 * carry the complete facts an agent needs to act (ids, versions, statuses);
 * a "terse UI summary" here starves the agent.
 *
 * @module dsh-taskboard/host/tools
 */
import { isAbsolute } from 'node:path'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { defineTool } from './sdk.ts'
import {
  MAX_CHECKLIST_ITEMS,
  allowClaimFromLinkedRootsOf,
  asIsolation,
  asPermission,
  asStatus,
  asUrgency,
  canTransition,
  checklistFromTexts,
  defaultIsolationOf,
  defaultPermissionOf,
  effectivePrompt,
  isClaim,
  acceptArchiveOnMove,
  isClaimedBy,
  newChecklistItemId,
  newCommentId,
  newTaskId,
  normalizeBody,
  normalizeExecution,
  normalizeExecutionReport,
  normalizeModel,
  normalizePrompt,
  normalizeTitle,
  sanitizeCustomBranchName,
  summarize,
  syncClaim,
  type Actor,
  type ChecklistItem,
  type TaskLedger,
  type TaskModel,
  type TaskRecord,
} from '../shared/protocol.ts'
import type { TaskStore } from './store.ts'

/** Render side: one compact task line (id/status/version are load-bearing). */
function taskLine(t: {
  id: string
  title: string
  status: string
  urgency: string
  version: number
  workspaceId: string
  blocked: boolean
  waitingForHuman?: boolean
  waitingReason?: string
  executionMode: string
  commentCount?: number
  lastExecutionOutcome?: string
  checklist?: { done: number; total: number }
  trashed?: boolean
  dependencies?: ReturnType<typeof dependencyState>
}): string {
  const parts = [
    `- ${t.id} [${t.status}] v${t.version} · ${t.urgency} · 项目 ${t.workspaceId}`,
    `「${t.title}」`,
  ]
  if (t.blocked) parts.push('·受阻')
  if (t.dependencies?.length) parts.push(`·前置 ${t.dependencies.map(d => `${d.title}(${d.id},${d.status}${d.satisfied ? ',已满足' : ',等待中'})`).join(', ')}`)
  if (t.waitingForHuman === true) parts.push(`·待人工${t.waitingReason ? `：${t.waitingReason}` : ''}`)
  if (t.executionMode === 'scheduled') parts.push('·定时')
  if (t.commentCount !== undefined && t.commentCount > 0) parts.push(`·评论${t.commentCount}`)
  if (t.checklist !== undefined && t.checklist.total > 0) parts.push(`·清单${t.checklist.done}/${t.checklist.total}`)
  if (t.lastExecutionOutcome !== undefined) parts.push(`·上次执行${t.lastExecutionOutcome}`)
  if (t.trashed === true) parts.push('·已删')
  return parts.join(' ')
}

/** Render side: the full task detail block (everything an executor needs). */
function taskDetail(t: TaskRecord & { effectivePrompt?: string; dependencies?: ReturnType<typeof dependencyState> }): string {
  const lines: string[] = [
    `任务 ${t.id} 「${t.title}」`,
    `状态: ${t.status} (v${t.version}) · 紧急度: ${t.urgency} · 项目: ${t.workspaceId}${t.blocked ? ' · 受阻' : ''}`,
    `执行方式: ${t.execution.mode}${t.execution.cron !== undefined ? ` 定期 cron=${t.execution.cron}` : ''}${t.execution.runAt !== undefined ? ` 定时(一次) runAt=${new Date(t.execution.runAt).toISOString()}` : ''}`,
    `隔离: ${t.isolation === 'none' ? '关闭（原目录执行）' : 'Git Worktree'}${t.branch !== undefined ? `（分支 ${t.branch}）` : ''}${t.branches !== undefined ? `（多仓库镜像 ${Object.keys(t.branches).length + (t.branch !== undefined ? 1 : 0)} 个仓库）` : ''}`,
  ]
  const holder = isClaimedBy(t)
  if (t.dependencies?.length) lines.push(`前置任务: ${t.dependencies.map(d => `${d.title} (${d.id}, ${d.status}, ${d.satisfied ? '已满足' : '等待中'})`).join('; ')}`)
  const waiting = humanWaiting(t)
  if (waiting.needs) lines.push(`人工等待: ${waiting.source === 'inferred' ? '疑似，需确认' : '已标记'}${waiting.reason ? ` · ${waiting.reason}` : ''}`)
  else if (t.waitingForHuman === false) lines.push('人工等待: 已明确解除（不自动识别）')
  if (holder !== undefined) lines.push(`认领: agent ${String(holder).slice(0, 24)}（持有期间其他会话不可移动或删除）`)
  if (t.execution.nextRunAt !== undefined) lines.push(`下次触发: ${new Date(t.execution.nextRunAt).toISOString()}`)
  if (t.model !== undefined) lines.push(`固定模型: ${t.model.provider}/${t.model.model}${t.model.reasoningEffort !== undefined ? ` (思考强度: ${t.model.reasoningEffort})` : ''}`)
  if (t.presetId !== undefined) lines.push(`执行模式: ${t.presetId}（未指定时为部署默认 preset）`)
  lines.push(`描述: ${t.description.length > 0 ? t.description : '（无）'}`)
  lines.push(`执行 Prompt: ${t.effectivePrompt ?? effectivePrompt(t)}`)
  if (t.checklist !== undefined && t.checklist.length > 0) {
    const done = t.checklist.filter(i => i.checked).length
    lines.push(`验收清单 (${done}/${t.checklist.length}):`)
    for (const [index, item] of t.checklist.entries()) {
      const mark = item.checked ? '☑' : '☐'
      const who = item.checkedBy === undefined ? '' : item.checkedBy === 'user' ? ' ·用户勾选' : ` ·agent ${String(item.checkedBy).slice(0, 24)}勾选`
      const note = item.note !== undefined ? ` ·证据: ${item.note}` : ''
      // Carry the checklist item id so `taskboard_checklist check/uncheck` can
      // address it without guessing — a terse render starves the agent (render
      // is fed to the model as result.content). Mirrors the index+id carried
      // by the taskboard_checklist tool output.
      lines.push(`  ${mark} [${index + 1}] ${item.text}${who}${note} id=${item.id}`)
    }
  }
  if (t.comments.length > 0) {
    lines.push(`评论 (${t.comments.length}):`)
    for (const c of t.comments) {
      const who = c.threadId !== undefined ? `agent ${String(c.threadId).slice(0, 24)}` : 'user'
      lines.push(`  - [${who} ${new Date(c.createdAt).toISOString()}] ${c.body}`)
    }
  } else {
    lines.push('评论: 无')
  }
  if (t.executions.length > 0) {
    lines.push(`执行记录 (${t.executions.length}):`)
    for (const e of t.executions) {
      const at = e.startedAt !== undefined ? new Date(e.startedAt).toISOString() : '?'
      const err = e.error !== undefined ? ` 错误: ${e.error}` : ''
      const report = e.report !== undefined ? ' [已交报告]' : ''
      lines.push(`  - [${e.trigger} ${at}] ${e.outcome}${report}${err}`)
    }
  } else {
    lines.push('执行记录: 无')
  }
  const updatedBy = t.updatedBy.kind === 'agent' ? `agent ${String(t.updatedBy.sessionId).slice(0, 24)}` : t.updatedBy.kind === 'system' ? 'system' : 'user'
  lines.push(`更新: ${new Date(t.updatedAt).toISOString()} 由 ${updatedBy}`)
  return lines.join('\n')
}

/** Stable error codes surfaced at the head of tool error messages. */
export const ERR = {
  notReady: 'taskboard_not_ready',
  notFound: 'not_found',
  versionConflict: 'version_conflict',
  workspaceMismatch: 'workspace_mismatch',
  invalidTransition: 'invalid_transition',
  forbidden: 'forbidden',
  requiresAgent: 'unauthorized_actor',
  invalidInput: 'invalid_input',
} as const

/** Tool failure: an Error whose message starts with a stable code. The code
 *  is also carried structurally so the routes layer can map failures without
 *  re-parsing messages (review P2). */
export class ToolError extends Error {
  constructor(readonly code: string, detail: string) {
    super(`Error: ${code}: ${detail}`)
  }
}

/** The workspace face the tools need (narrow for tests). */
export interface WorkspaceFace {
  /** Resolve the workspace owning a canonical cwd, if any. */
  resolveByPath(path: string): Promise<{ id: string } | undefined>
  /** Get a workspace by id. */
  get(id: string): { id: string; path: string; title: string } | undefined
  /** List all workspaces. */
  list(): Array<{ id: string; path: string; title: string }>
  /** Unarchived sessions owned by this project, in registry order. */
  sessionIds?(workspaceId: string): string[] | undefined
  /** Archive one session durably (when supported by runtime workspaceRegistry). */
  archiveSession?(sessionId: string): Promise<void>
}

/** Adapt the real registry to the narrow face. */
export function workspaceFace(registry: WorkspaceRegistry): WorkspaceFace {
  // DSH 0.4 moved the project root from Workspace.path to its default
  // environment. Keep the older SDK as the compile-time baseline (#140).
  const { environments } = registry as WorkspaceRegistry & {
    environments?: { mainDirectory(id: string): string }
  }
  function project(ws: { id: string; title: string; path?: string; defaultEnvironmentId?: string }) {
    // Read the current primary directory on every lookup. A broken environment
    // must never send a session or Git operation to a stale or relative path.
    let path: string | undefined
    try {
      path = ws.defaultEnvironmentId === undefined
        ? ws.path
        : environments?.mainDirectory(ws.defaultEnvironmentId)
    } catch (error) {
      console.warn(`[dsh-taskboard] cannot resolve workspace path for ${ws.id}:`, error)
      return undefined
    }
    if (typeof path !== 'string' || !isAbsolute(path)) return undefined
    return { id: ws.id, path, title: ws.title }
  }
  return {
    resolveByPath: async (path) => {
      const ws = await registry.resolveByPath(path as never)
      return ws === undefined ? undefined : { id: ws.id }
    },
    get: id => {
      const ws = registry.get(id as never)
      return ws === undefined ? undefined : project(ws)
    },
    list: () => registry.list().map(project).filter(ws => ws !== undefined),
    sessionIds: id => {
      const ws = registry.get(id as never)
      if (ws === undefined) return undefined
      const archived = new Set<string>(registry.archivedSessionIds)
      return ws.sessionIds.filter(sessionId => !archived.has(sessionId))
    },
    ...(typeof registry.archiveSession === 'function'
      ? { archiveSession: (sessionId: string) => registry.archiveSession(sessionId as Parameters<WorkspaceRegistry['archiveSession']>[0]) }
      : {}),
  }
}

/** Everything the tool set needs. */
export interface ToolDeps {
  store: TaskStore
  workspaces: WorkspaceFace
  /** Current epoch ms (injectable for tests). */
  now: () => number
  /** Shared startup barrier; tool definitions stay registered while services initialize. */
  ready?: () => Promise<void>
  /**
   * Called after a card was created, so the board may give it a Jira issue.
   *
   * The hook runs AFTER the card is on the board, so a Jira failure never
   * undoes the creation: it is recorded on the card instead.
   */
  onTaskCreated?: (taskId: string) => void
  /**
   * Registered model provider routes (from the host llm runtime), for
   * advisory validation of pinned models; undefined = runtime unavailable,
   * in which case only the structural check applies.
   */
  modelProviders?: () => string[] | undefined
  /**
   * The session cwd's linked multi-root workspace roots (canonical paths), from
   * the optional `multiRootScope` service; undefined = the DSH build has no
   * multi-root support, so only the primary root can ever claim.
   */
  linkedRoots?: (cwd: string) => Promise<readonly string[] | undefined> | readonly string[] | undefined
}

/** Validate a pinned model: structural check always, provider route when known. */
function checkModel(deps: ToolDeps, raw: unknown): TaskModel {
  const model = normalizeModel(raw)
  const providers = deps.modelProviders?.()
  if (providers !== undefined && !providers.includes(model.provider)) {
    throw new ToolError(ERR.invalidInput, `model provider "${model.provider}" has no registered route (available: ${providers.join(', ')})`)
  }
  return model
}

/** Resolve the calling agent's actor and session id. */
function caller(exec: ToolRunContext): { actor: Actor & { kind: 'agent' }; sessionId: string } {
  if (!exec.agent) throw new ToolError(ERR.requiresAgent, 'taskboard tools require a calling agent session')
  const sessionId = exec.agent.id
  return { actor: { kind: 'agent', sessionId }, sessionId }
}

/** The calling session's workspace id (undefined when unaffiliated). */
async function callerWorkspace(deps: ToolDeps, exec: ToolRunContext): Promise<string | undefined> {
  const cwd = exec.agent?.session.header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const ws = await deps.workspaces.resolveByPath(cwd)
  return ws?.id
}

/** The projects a claiming session may reach: its own plus every linked root's. */
type ClaimScope = {
  /** Project of the session's own workspace root, when affiliated. */
  wsId?: string
  /** Projects reached through the session's additional (multi-root) roots. */
  linkedWsIds: ReadonlySet<string>
}

/**
 * Resolve what the claiming session may reach. The linked part is only
 * computed when the host exposes `multiRootScope`; every failure degrades to
 * "no linked roots" so the historical primary-root rule still applies.
 */
async function callerClaimScope(deps: ToolDeps, exec: ToolRunContext): Promise<ClaimScope> {
  const wsId = await callerWorkspace(deps, exec)
  const linkedWsIds = new Set<string>()
  const cwd = exec.agent?.session.header.cwd
  if (deps.linkedRoots === undefined || typeof cwd !== 'string' || cwd.length === 0) return { wsId, linkedWsIds }
  let roots: readonly string[] | undefined
  try {
    roots = await deps.linkedRoots(cwd)
  } catch {
    return { wsId, linkedWsIds }
  }
  if (roots === undefined) return { wsId, linkedWsIds }
  for (const root of roots) {
    if (typeof root !== 'string' || root.length === 0) continue
    try {
      const ws = await deps.workspaces.resolveByPath(root)
      if (ws !== undefined) linkedWsIds.add(ws.id)
    } catch { /* an unresolvable root grants nothing */ }
  }
  return { wsId, linkedWsIds }
}

/** How many registered projects a not_found detail may enumerate. */
const KNOWN_PROJECTS_SHOWN = 8

/** Longest project title a tool error may inline (kept single-line). */
const TITLE_IN_ERROR_MAX = 60

/** Flatten and clip a user-editable project title so it cannot inject lines. */
function clipTitle(title: string): string {
  const flat = title.replace(/\s+/g, ' ').trim()
  return flat.length <= TITLE_IN_ERROR_MAX ? flat : `${flat.slice(0, TITLE_IN_ERROR_MAX - 1)}…`
}

/**
 * Resolve a `workspaceId` argument to a registered project id, also accepting
 * the project's directory path.
 *
 * A model knows its session cwd but the registry keys projects by uuid, and no
 * tool answers "which project am I in" — so passing a path is a rational guess,
 * not a typo. `resolveByPath` is the resolver the claim boundary already uses.
 * Returns undefined when the value is neither a registered id nor a project
 * directory.
 */
async function resolveWorkspaceArg(deps: ToolDeps, raw: string): Promise<string | undefined> {
  if (deps.workspaces.get(raw) !== undefined) return raw
  try {
    return (await deps.workspaces.resolveByPath(raw))?.id
  } catch {
    // resolveByPath realpaths its input, so a non-existent path rejects: that
    // means "not a project", not a tool failure.
    return undefined
  }
}

/**
 * Detail for an unresolvable workspaceId. Failing loudly without a correction
 * signal still strands the caller (it has no way to discover a valid id), so
 * name the expected shape, then hand back the calling session's own project —
 * enough to fix it in one round trip. The registry is only enumerated when the
 * caller is unaffiliated: with the caller's own project already named, a full
 * project list is noise. Read-only.
 *
 * The id is rendered as an assignment (`workspaceId=<id>`), never inside a
 * parenthesis: a detail whose only usable value reads `id (title)` is a spelling
 * no resolver accepts, so the caller that copies it verbatim fails again. The
 * title stays as an isolated quoted note — it keeps the detail readable for a
 * human (ids are uuids) without touching the value's recoverability.
 *
 * `own.path` is deliberately omitted. It is the caller's own cwd echoed back
 * (this branch only exists when `callerWorkspace()` resolved that cwd), it is
 * unbounded user-editable text that would undo the clipping above, and it would
 * recommend a value that starts failing the moment the directory is unreachable
 * — list filtering is ledger-only, so the id keeps working then and a path does
 * not.
 */
async function unknownWorkspaceDetail(
  deps: ToolDeps,
  exec: ToolRunContext | undefined,
  raw: string,
): Promise<string> {
  const parts = [`unknown workspaceId "${raw}" (expected a project id or its directory path)`]
  const ownId = exec === undefined
    ? undefined
    : await callerWorkspace(deps, exec).catch(() => undefined)
  const own = ownId === undefined ? undefined : deps.workspaces.get(ownId)
  if (own !== undefined) {
    const title = clipTitle(own.title)
    if (title.length > 0) parts.push(`this session's project is "${title}"`)
    parts.push(`retry with workspaceId=${own.id}`)
  } else {
    const known = deps.workspaces.list()
    const shown = known.slice(0, KNOWN_PROJECTS_SHOWN).map(ws => ws.id)
    const more = known.length - shown.length
    if (shown.length > 0) parts.push(`known projects: ${shown.join(', ')}${more > 0 ? `, +${more} more` : ''}`)
  }
  return parts.join('; ')
}

/** Guard: version match. */
function versionGuard(task: TaskRecord, ifVersion: number | undefined): void {
  if (ifVersion === undefined) {
    throw new ToolError(ERR.versionConflict, 'this write requires ifVersion; read the task first')
  }
  if (ifVersion !== task.version) {
    throw new ToolError(ERR.versionConflict, `stale version ${ifVersion} (current ${task.version}); re-read the task and retry once`)
  }
}

/** Prevent another session from moving or deleting an actively held task. */
function exclusiveHoldGuard(task: TaskRecord, sessionId: string): void {
  if (task.status === 'in_progress' && task.claimedBy !== undefined && task.claimedBy !== sessionId) {
    throw new ToolError(ERR.forbidden, `task is held by session ${task.claimedBy}; never take over another session's claim`)
  }
}

function projectionGuard(task: TaskRecord, sessionId: string): void {
  if (task.teamProjection && (!sessionId || !task.executions.some(e => e.sessionId === sessionId && e.outcome === 'running'))) {
    throw new ToolError(ERR.forbidden, 'team_projection_restricted')
  }
}

/**
 * Find a live (non-trashed) task INSIDE a mutator (R1: every guard must run
 * on the fresh draft the serial queue hands us, never on a pre-read clone —
 * a pre-read can pass its version check and then blind-overwrite a task that
 * changed while the caller awaited). Throws not_found for missing/trashed.
 */
function liveTaskAt(ledger: TaskLedger, id: string): { index: number; task: TaskRecord } {
  const index = ledger.tasks.findIndex(t => t.id === id)
  if (index < 0) throw new ToolError(ERR.notFound, `no task ${id}`)
  const task = ledger.tasks[index]!
  if (task.trashedAt !== undefined) throw new ToolError(ERR.notFound, `no task ${id}`)
  return { index, task }
}

/** Re-throw with a stable code; non-ToolErrors become invalid_input. */
function fail(error: unknown): never {
  if (error instanceof ToolError) throw error
  const message = error instanceof Error ? error.message : String(error)
  throw new ToolError(ERR.invalidInput, message)
}

/** Loose json output schema shared by every taskboard tool. */
const JSON_OUT = { type: 'json' } as const

/** Deep-JSON a value for a json-rooted tool output (spread results lose implicit index signatures). */
function json<T>(value: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>
}

/** The exec context face the tools read (agent identity + session cwd). */
export interface ToolRunContext {
  agent?: { id: string; session: { header: { cwd?: string } } }
}

/** Registry-like context face (tests stub this). */
export interface ToolContextFace {
  tools: { register(tool: { name: string }): unknown }
}

/**
 * Register all ten tools.
 * @param ctx - a context exposing `tools.register`.
 * @param deps - store + workspaces + clock.
 * @returns dispose functions, one per tool.
 */
export function registerTaskboardTools(ctx: ToolContextFace, deps: ToolDeps): Array<() => void> {
  const disposers: Array<() => void> = []
  const { store, workspaces } = deps

  // Env-gated tool-call tracing (ATB_TRACE=1) — evidence for protocol E2E.
  const register = (tool: { name: string; execute?: unknown }) => {
    if (typeof tool.execute === 'function') {
      const orig = tool.execute as (args: unknown, exec: unknown) => Promise<unknown>
      tool.execute = async (args: unknown, exec: unknown) => {
        await deps.ready?.()
        if (process.env.ATB_TRACE === '1') console.error(`[atb ▶] ${tool.name}`, JSON.stringify(args).slice(0, 300))
        try {
          const result = await orig(args, exec)
          if (process.env.ATB_TRACE === '1') console.error(`[atb ✓] ${tool.name}`, JSON.stringify(result).slice(0, 300))
          return result
        } catch (error) {
          if (process.env.ATB_TRACE === '1') console.error(`[atb ✗] ${tool.name}`, String(error).slice(0, 400))
          throw error
        }
      }
    }
    return ctx.tools.register(tool as { name: string })
  }

  // ------------------------------------------------------------------ list
  disposers.push(register(defineTool({
    name: 'taskboard_list',
    description:
      'List task-board tasks. Filter by project (workspaceId), status, or urgency. '
      + 'Returns compact summaries (id, title, status, urgency, version, claim owner). '
      + 'Check this before starting work to find claimable todo tasks in your project.',
    parameters: {
      workspaceId: { type: 'string', description: 'Filter by project: DSH workspace id, or that project\'s directory path.' },
      status: { type: 'string', description: 'Filter by exact status (backlog/todo/in_progress/in_review/done/canceled/archived).' },
      urgency: { type: 'string', description: 'Filter by urgency (urgent/normal/relaxed).' },
      includeTrashed: { type: 'boolean', description: 'Include soft-deleted tasks (default false).' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { revision?: number; tasks?: Array<Record<string, unknown>> }
        const tasks = v.tasks ?? []
        const head = `任务 ${tasks.length} 条（台账 rev ${v.revision ?? '?'}）`
        if (tasks.length === 0) return [{ type: 'text', text: `${head}：无匹配任务。` }]
        return [{ type: 'text', text: [head, ...tasks.map(t => taskLine(t as never))].join('\n') }]
      },
    },
    async execute(args, exec) {
      try {
        const a = args as { workspaceId?: string; status?: string; urgency?: string; includeTrashed?: boolean }
        const workspaceId = a.workspaceId === undefined ? undefined : await resolveWorkspaceArg(deps, a.workspaceId)
        if (a.workspaceId !== undefined && workspaceId === undefined) {
          throw new ToolError(ERR.notFound, await unknownWorkspaceDetail(deps, exec as ToolRunContext, a.workspaceId))
        }
        if (a.status !== undefined) asStatus(a.status)
        if (a.urgency !== undefined) asUrgency(a.urgency)
        const tasks = store.snapshot().tasks.filter(t =>
          !t.teamProjection && (workspaceId === undefined || t.workspaceId === workspaceId)
          && (a.status === undefined || t.status === a.status)
          && (a.urgency === undefined || t.urgency === a.urgency)
          && (a.includeTrashed === true || t.trashedAt === undefined))
        const snapshot = store.snapshot()
        return json({ revision: snapshot.revision, tasks: tasks.map(t => ({ ...summarize(t), ...(dependenciesEnabled(snapshot.settings) ? { dependencies: dependencyState(snapshot.tasks, t) } : {}) })) })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // ------------------------------------------------------------------- get
  disposers.push(register(defineTool({
    name: 'taskboard_get',
    description:
      'Read one task in full: description, prompt, project, urgency, status, comments, executions, version. '
      + 'Read this (and the comments) BEFORE claiming or starting work on a task.',
    parameters: {
      id: { type: 'string', required: true, description: 'Task id from the board.' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { task?: TaskRecord & { effectivePrompt?: string; dependencies?: ReturnType<typeof dependencyState> } }
        return [{ type: 'text', text: v.task === undefined ? '任务不存在。' : taskDetail(v.task) }]
      },
    },
    async execute(args: { id: string }, exec: unknown) {
      try {
        const { id } = args
        const task = store.get(id)
        if (task === undefined || task.trashedAt !== undefined) throw new ToolError(ERR.notFound, `no task ${id}`)
        if (task.teamProjection) projectionGuard(task, caller(exec as ToolRunContext).sessionId)
        const snapshot = store.snapshot()
        return json({ task: { ...task, ...(dependenciesEnabled(snapshot.settings) ? { dependencies: dependencyState(snapshot.tasks, task) } : {}), effectivePrompt: effectivePrompt(task) } })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // ---------------------------------------------------------------- create
  disposers.push(register(defineTool({
    name: 'taskboard_create',
    description:
      'Create a task on the board. Required: title, workspaceId (project), urgency (urgent/normal/relaxed). '
      + 'Optional: description, prompt (sent to a fresh session on execution), status (default todo), '
      + 'execution mode (claim | scheduled+cron 定期重复 | scheduled+runAt 定时一次), model {provider, model} to pin executions to a model. '
      + 'Do not track trivial requests as tasks.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short imperative line (1..200 chars).' },
      workspaceId: { type: 'string', required: true, description: 'Project this task belongs to: DSH workspace id, or that project\'s directory path.' },
      urgency: { type: 'string', required: true, description: 'urgent (red) | normal (purple) | relaxed (blue).' },
      description: { type: 'string', description: 'What the task involves (plain text).' },
      prompt: { type: 'string', description: 'Extra execution instructions; the session receives title+description+this prompt.' },
      blockedBy: { type: 'array', items: { type: 'string' }, description: 'Same-project prerequisite task IDs.' },
      status: { type: 'string', description: 'Initial status; default todo. backlog = not approved for execution.' },
      execution: {
        type: 'object',
        additionalProperties: false,
        description: 'Execution config: { mode: "claim" } (default) | { mode: "scheduled", cron } periodic (定期, repeats) | { mode: "scheduled", runAt } one-shot (定时, fires once).',
        properties: {
          mode: { type: 'string', description: 'claim | scheduled.' },
          cron: { type: 'string', description: 'Five-field cron expression (scheduled periodic only).' },
          runAt: { type: 'string', description: 'One-shot trigger time: epoch ms or ISO string (scheduled one-shot only; must be in the future).' },
        },
      },
      model: {
        type: 'object',
        additionalProperties: false,
        description: 'Pin executions to one configured model: { provider, model, reasoningEffort? }. Omitted → board default model and effort, then deployment default.',
        properties: {
          provider: { type: 'string', description: 'Provider route id.' },
          model: { type: 'string', description: 'Provider-owned model id.' },
          reasoningEffort: { type: 'string', description: 'Optional thinking intensity / reasoning effort (e.g. low, medium, high).' },
        },
      },
      isolation: {
        type: 'string',
        description: 'Code isolation for executions: "worktree" (each run gets a fresh git worktree on a task branch named per the board preset — default task/<标题>+<taskId>) or "none" (run in the project directory, zero git interaction). Omitted → the board default (看板设置 → 默认执行隔离; factory default "none").',
      },
      branch: {
        type: 'string',
        description: 'Explicit task branch for worktree isolation (issue #98): a full git branch name, multi-level "/" allowed (e.g. "feat/login"). Sanitized by the host; garbage/empty → the board naming preset. The branch is PINNED by the first execution and cannot change afterwards.',
      },
      permission: {
        type: 'string',
        description: 'Execution permission: "read-only", "workspace-write", or "danger-full-access". Omitted → the board default (看板设置 → 默认权限; factory default "workspace-write").',
      },
      presetId: {
        type: 'string',
        description: 'Agent preset for execution sessions (tool set / persona). Omitted → board default, then deployment default; empty string follows deployment default.',
      },
      checklist: {
        type: 'array',
        description: `Acceptance checklist (DoD) item texts (≤${MAX_CHECKLIST_ITEMS} × 200 chars); agents check them off at handoff, the user reviews.`,
        items: { type: 'string' },
      },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { task?: { id?: string; status?: string; version?: number }; sessionArchive?: SessionArchiveResult }
        const t = v.task
        return [{ type: 'text', text: t === undefined ? '创建失败。' : `已创建任务 ${t.id} [${t.status}] v${t.version}。写入前先 taskboard_get 读取。` }]
      },
    },
    async execute(args: {
      title: string
      workspaceId: string
      urgency: string
      status?: string
      description?: string
      prompt?: string
      execution?: { mode?: string; cron?: string; runAt?: string | number }
      model?: { provider?: string; model?: string; reasoningEffort?: string }
      isolation?: string
      branch?: string
      permission?: string
      presetId?: string
      checklist?: string[]
      blockedBy?: string[]
    }, exec: unknown) {
      try {
        const { actor } = caller(exec as ToolRunContext)
        const title = normalizeTitle(args.title)
        const workspaceId = await resolveWorkspaceArg(deps, args.workspaceId)
        if (workspaceId === undefined) {
          throw new ToolError(ERR.notFound, await unknownWorkspaceDetail(deps, exec as ToolRunContext, args.workspaceId))
        }
        const urgency = asUrgency(args.urgency)
        const status = args.status === undefined ? 'todo' as const : asStatus(args.status)
        if (status !== 'backlog' && status !== 'todo') {
          throw new ToolError(ERR.invalidTransition, 'a new task must start as backlog or todo (in_progress requires claiming the task)')
        }
        const execution = normalizeExecution(args.execution ?? {}, deps.now())
        const settings = store.settingsSnapshot()
        const modelRaw = args.model ?? settings?.defaultModel
        const model = modelRaw !== undefined ? checkModel(deps, modelRaw) : undefined
        // 0.5.0: an omitted isolation is MATERIALIZED from the board setting
        // (看板设置) at creation, so later setting changes never rewrite
        // existing tasks.
        const isolation = args.isolation === undefined ? defaultIsolationOf(settings) : asIsolation(args.isolation)
        // Issue #98: explicit task branch. Fail-soft — garbage/empty input
        // stores no override (the board naming preset applies at first run).
        const branchOverride = args.branch === undefined ? undefined : sanitizeCustomBranchName(args.branch)
        // Match the GUI create route: freeze the current board default onto
        // the task so later settings changes do not silently alter a schedule.
        const permission = args.permission === undefined ? defaultPermissionOf(settings) : asPermission(args.permission)
        const presetId = args.presetId === undefined ? settings?.defaultPresetId : args.presetId.trim() || undefined
        // T9: match the GUI create route — trim and drop blank lines instead
        // of failing the whole call over one empty string.
        const checklistTexts = args.checklist?.map(c => c.trim()).filter(c => c.length > 0)
        const checklist = checklistTexts !== undefined && checklistTexts.length > 0 ? checklistFromTexts(checklistTexts) : undefined
        const now = deps.now()
        const task: TaskRecord = {
          id: newTaskId(),
          title,
          description: (args.description ?? '').trim(),
          prompt: normalizePrompt(args.prompt),
          workspaceId,
          urgency,
          status,
          blocked: false,
          execution,
          model,
          isolation,
          ...(branchOverride !== undefined ? { branch: branchOverride } : {}),
          permission,
          ...(presetId !== undefined ? { presetId } : {}),
          ...(checklist !== undefined ? { checklist } : {}),
          version: 1,
          createdAt: now,
          updatedAt: now,
          createdBy: actor,
          updatedBy: actor,
          comments: [],
          executions: [],
        }
        await store.mutate('task-created', ledger => {
          if (dependenciesEnabled(ledger.settings)) task.blockedBy = validateDependencies(ledger.tasks, task, args.blockedBy ?? [])
          ledger.tasks.push(task)
          return [task]
        })
        // The card is on the board now; the Jira issue is created after
        // that, so a Jira failure cannot undo the creation.
        deps.onTaskCreated?.(task.id)
        return json({ task: summarize(task) })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // ---------------------------------------------------------------- update
  disposers.push(register(defineTool({
    name: 'taskboard_update',
    description:
      'Update a task\'s title/description/prompt/urgency/blocked/waitingForHuman/waitingReason/permission. Requires ifVersion (read first). '
      + 'The model and execution config are read-only through this tool (they belong to the task owner/user).',
    parameters: {
      id: { type: 'string', required: true, description: 'Task id.' },
      ifVersion: { type: 'number', required: true, description: 'The task version you read; the write fails on mismatch.' },
      title: { type: 'string', description: 'New title.' },
      description: { type: 'string', description: 'New description.' },
      prompt: { type: 'string', description: 'New execution prompt.' },
      urgency: { type: 'string', description: 'urgent | normal | relaxed.' },
      blocked: { type: 'boolean', description: 'Blocked marker (work cannot continue right now).' },
      blockedBy: { type: 'array', items: { type: 'string' }, description: 'Replace same-project prerequisite task IDs.' },
      waitingForHuman: { type: 'boolean', description: 'True to wait for human action; false to explicitly clear the wait and suppress inference. Independent of blocked.' },
      waitingReason: { type: 'string', description: 'Why human input/action is needed (max 500 characters). Never include credentials or secret values. Empty clears the reason.' },
      permission: { type: 'string', description: 'Execution permission: read-only | workspace-write | danger-full-access.' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { task?: { id?: string; status?: string; version?: number }; sessionArchive?: SessionArchiveResult }
        const t = v.task
        return [{ type: 'text', text: t === undefined ? '更新失败。' : `已更新任务 ${t.id}，当前 v${t.version} [${t.status}]。` }]
      },
    },
    async execute(args: {
      id: string
      ifVersion: number
      title?: string
      description?: string
      prompt?: string
      urgency?: string
      blocked?: boolean
      blockedBy?: string[]
      waitingForHuman?: boolean
      waitingReason?: string
      permission?: string
    }, exec: unknown) {
      try {
        const { actor } = caller(exec as ToolRunContext)
        // R1: lookup + version guard + write run inside the serial-queue
        // mutation, on the fresh draft — a pre-read clone could pass its
        // version check and then blind-overwrite a concurrent writer.
        let next: TaskRecord | undefined
        await store.mutate('task-updated', ledger => {
          const { index, task } = liveTaskAt(ledger, args.id)
          projectionGuard(task, actor.sessionId)
          if (task.teamProjection && args.permission !== undefined) throw new ToolError(ERR.forbidden, 'team_projection_restricted')
          versionGuard(task, args.ifVersion)
          if (task.status === 'archived') throw new ToolError(ERR.invalidTransition, 'archived tasks are immutable')
          next = structuredClone(task)
          if (args.title !== undefined) next.title = normalizeTitle(args.title)
          if (args.description !== undefined) next.description = args.description.trim()
          if (args.prompt !== undefined) next.prompt = normalizePrompt(args.prompt)
          if (args.urgency !== undefined) next.urgency = asUrgency(args.urgency)
          if (args.blocked !== undefined) next.blocked = args.blocked
          if (dependenciesEnabled(ledger.settings) && args.blockedBy !== undefined) next.blockedBy = validateDependencies(ledger.tasks, next, args.blockedBy)
          applyHumanWaitingPatch(next, args)
          if (args.permission !== undefined) next.permission = asPermission(args.permission)
          next.version = task.version + 1
          next.updatedAt = deps.now()
          next.updatedBy = actor
          ledger.tasks[index] = next
          return [next]
        })
        return json({ task: summarize(next!) })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // ------------------------------------------------------------------ move
  disposers.push(register(defineTool({
    name: 'taskboard_move',
    description:
      'Move a task between statuses (requires ifVersion). Claim = todo→in_progress (only a session '
      + 'inside the task\'s project may claim; never take over a task held by another session). '
      + 'After implementing and self-verifying: comment, then in_progress→in_review. '
      + 'You can NEVER move a task to done — that requires explicit user confirmation.',
    parameters: {
      id: { type: 'string', required: true, description: 'Task id.' },
      status: { type: 'string', required: true, description: 'Target status.' },
      ifVersion: { type: 'number', required: true, description: 'Task version you read; fails on mismatch.' },
      archiveSessions: { type: 'boolean', description: 'When moving to archived: whether to archive associated execution sessions as well. Defaults to false.' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { task?: { id?: string; status?: string; version?: number }; sessionArchive?: SessionArchiveResult; affectedDependents?: Array<{ id: string; title: string }> }
        const t = v.task
        return [{ type: 'text', text: t === undefined ? '移动失败。' : `任务 ${t.id} 已移到 ${t.status}，当前 v${t.version}。${v.affectedDependents?.length ? ` 以下任务的依赖未满足，请调整依赖：${v.affectedDependents.map(d => `${d.title} (${d.id})`).join(', ')}。` : ''}${v.sessionArchive === undefined ? '' : ` 会话归档结果：${JSON.stringify(v.sessionArchive)}`}` }]
      },
    },
    async execute(args: { id: string; status: string; ifVersion: number; archiveSessions?: boolean }, exec: unknown) {
      try {
        const { actor } = caller(exec as ToolRunContext)
        const to = asStatus(args.status)
        // Claim boundary (policy gate): resolving the caller's workspace is
        // async, so it happens BEFORE the mutation — the comparison runs INSIDE
        // against the FRESH task (stronger than the old stale-clone compare).
        const claimScope = to === 'in_progress'
          ? await callerClaimScope(deps, exec as ToolRunContext)
          : undefined
        // R1: every state guard + the write itself run inside the mutation.
        let next: TaskRecord | undefined
        let beforeTask: TaskRecord | undefined
        let affectedDependents: Array<{ id: string; title: string }> = []
        await store.mutate('task-moved', ledger => {
          const { index, task } = liveTaskAt(ledger, args.id)
          if (task.teamProjection && (task.claimedBy !== actor.sessionId || to !== 'in_review')) {
            throw new ToolError(ERR.forbidden, 'team_projection_restricted')
          }
          versionGuard(task, args.ifVersion)
          beforeTask = task
          if (dependenciesEnabled(ledger.settings) && (to === 'canceled' || (to === 'archived' && task.status === 'canceled'))) affectedDependents = referencingTasks(ledger.tasks, task.id).map(({ id, title }) => ({ id, title }))

          // Code-level gate: agents never complete a task.
          if (to === 'done') {
            throw new ToolError(ERR.forbidden, 'moving a task to done requires explicit user confirmation (GUI); agents cannot do it')
          }
          if (to === 'archived' && task.status === 'in_review') {
            throw new ToolError(ERR.forbidden, 'archiving an in_review task requires the session archive flow; agents cannot accept a task')
          }
          if (!canTransition(task.status, to)) {
            throw new ToolError(ERR.invalidTransition, `illegal transition ${task.status} → ${to}`)
          }
          if (task.status === 'in_review' && to === 'in_progress' && gateEnabled(ledger.settings, 'review')) {
            const blocked = dependencyError(ledger.tasks, task)
            if (blocked) throw new ToolError(ERR.invalidInput, blocked)
          }
          // Exclusive hold: while a task is in_progress under a session
          // (explicit claimedBy — an agent claim or a live execution), no other
          // session may move it (that would be a takeover).
          exclusiveHoldGuard(task, actor.sessionId)
          // Claim boundary: the calling session must belong to the task's
          // project — either through its own workspace root (historical rule)
          // or, when the board enables it, through one of its linked multi-root
          // workspace roots.
          if (isClaim(task.status, to)) {
            const blocked = gateEnabled(ledger.settings, 'agent') && dependencyError(ledger.tasks, task)
            if (blocked) throw new ToolError(ERR.invalidInput, blocked)
            const linkedClaim = allowClaimFromLinkedRootsOf(ledger.settings) && claimScope !== undefined
            const reached = claimScope?.wsId === task.workspaceId
              || (linkedClaim && claimScope!.linkedWsIds.has(task.workspaceId))
            if (!reached) {
              throw new ToolError(
                ERR.workspaceMismatch,
                allowClaimFromLinkedRootsOf(ledger.settings)
                  ? 'only a session inside this task\'s project (or one of its linked workspace roots) may claim it'
                  : 'only a session inside this task\'s project may claim it',
              )
            }
          }
          next = structuredClone(task)
          next.status = to
          next.version = task.version + 1
          next.updatedAt = deps.now()
          next.updatedBy = actor
          if (isClaim(task.status, to)) next.blocked = false
          // Record the holder on a claim; every move out of in_progress releases it.
          syncClaim(next, to, deps.now(), isClaim(task.status, to) ? actor.sessionId : undefined)
          acceptArchiveOnMove(next, task.status, to, deps.now())
          ledger.tasks[index] = next
          return [next]
        })
        const sessionArchive = to === 'archived' && args.archiveSessions === true
          ? await archiveTaskSessions(beforeTask ?? next!, deps.workspaces.archiveSession)
          : undefined
        return json({ task: summarize(next!), ...(affectedDependents.length ? { affectedDependents } : {}), ...(sessionArchive !== undefined ? { sessionArchive } : {}) })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // ----------------------------------------------------------- comment_add
  disposers.push(register(defineTool({
    name: 'taskboard_comment_add',
    description:
      'Append a progress/report comment to a task. When handing off to review, the comment should cover: '
      + 'what changed, how it was verified, outcome, and remaining risks.',
    parameters: {
      id: { type: 'string', required: true, description: 'Task id.' },
      body: { type: 'string', required: true, description: 'Comment text (1..4000 chars).' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { comment?: { id?: string }; task?: { id?: string; version?: number; status?: string } }
        const c = v.comment
        const t = v.task
        if (c === undefined || t === undefined) return [{ type: 'text', text: '评论失败。' }]
        // The comment bumped the version — echo it so the agent can chain the
        // next write (e.g. move → in_review) WITHOUT re-reading.
        return [{
          type: 'text',
          text: `评论 ${c.id} 已添加；任务 ${t.id} 当前 v${t.version} [${t.status}]（后续写操作用此版本号）.`,
        }]
      },
    },
    async execute(args: { id: string; body: string }, exec: unknown) {
      try {
        const { sessionId } = caller(exec as ToolRunContext)
        const comment = {
          id: newCommentId(),
          body: normalizeBody(args.body),
          version: 1,
          createdAt: deps.now(),
          threadId: sessionId,
        }
        // R1: find + append inside the mutation (no ifVersion by design —
        // comments are append-only — but the write must not clobber a task
        // that changed while we were queued).
        let next: TaskRecord | undefined
        await store.mutate('comment-added', ledger => {
          const { index, task } = liveTaskAt(ledger, args.id)
          projectionGuard(task, sessionId)
          if (task.status === 'archived') throw new ToolError(ERR.invalidTransition, 'archived tasks are immutable')
          next = structuredClone(task)
          next.comments.push(comment)
          next.version = task.version + 1
          next.updatedAt = deps.now()
          ledger.tasks[index] = next
          return [next]
        })
        return json({ comment, task: { id: next!.id, version: next!.version, status: next!.status } })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // -------------------------------------------------------------- comments
  disposers.push(register(defineTool({
    name: 'taskboard_comments',
    description: 'List a task\'s comments, oldest first. Read them before deciding to start work.',
    parameters: {
      id: { type: 'string', required: true, description: 'Task id.' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { comments?: unknown[] }
        const list = v.comments as Array<{ body: string; createdAt: number; threadId?: string }> | undefined
        if (list === undefined || list.length === 0) return [{ type: 'text', text: '无评论。' }]
        const lines = list.map(c => {
          const who = c.threadId !== undefined ? `agent ${String(c.threadId).slice(0, 24)}` : 'user'
          return `- [${who} ${new Date(c.createdAt).toISOString()}] ${c.body}`
        })
        return [{ type: 'text', text: `评论 ${list.length} 条：\n${lines.join('\n')}` }]
      },
    },
    async execute(args: { id: string }, exec: unknown) {
      try {
        const task = store.get(args.id)
        if (task === undefined || task.trashedAt !== undefined) throw new ToolError(ERR.notFound, `no task ${args.id}`)
        if (task.teamProjection) projectionGuard(task, caller(exec as ToolRunContext).sessionId)
        return json({ comments: task.comments })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // ---------------------------------------------------------------- delete
  disposers.push(register(defineTool({
    name: 'taskboard_delete',
    description:
      'Soft-delete a task (marks it trashed; the user confirms the purge in the GUI). '
      + 'Requires ifVersion. Never delete a task held by another session; running executions must stop first. '
      + 'Prefer canceled/archived over delete unless the task was a mistake.',
    parameters: {
      id: { type: 'string', required: true, description: 'Task id.' },
      ifVersion: { type: 'number', required: true, description: 'Task version you read.' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { trashed?: boolean }
        return [{ type: 'text', text: v.trashed === true ? '任务已标记删除（等待用户在 GUI 清除）。' : '删除失败。' }]
      },
    },
    async execute(args: { id: string; ifVersion: number }, exec: unknown) {
      try {
        const { actor } = caller(exec as ToolRunContext)
        // R1: guards inside the mutation. S5: a running execution keeps
        // writing to the task (report, settlement) — refuse the soft-delete
        // until it is cancelled or settled. T8: clear claim residue.
        let next: TaskRecord | undefined
        await store.mutate('task-deleted', ledger => {
          const { index, task } = liveTaskAt(ledger, args.id)
          if (task.teamProjection) throw new ToolError(ERR.forbidden, 'team_projection_restricted')
          versionGuard(task, args.ifVersion)
          assertNotReferenced(ledger, task.id)
          exclusiveHoldGuard(task, actor.sessionId)
          if (task.executions.some(e => e.outcome === 'running')) {
            throw new ToolError(ERR.invalidInput, '任务有正在运行的执行（先在 GUI 取消或等它结束再删除）')
          }
          next = structuredClone(task)
          next.trashedAt = deps.now()
          next.version = task.version + 1
          delete next.claimedBy
          delete next.claimedAt
          next.blocked = false
          ledger.tasks[index] = next
          return [next]
        })
        return { trashed: true }
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // -------------------------------------------------------------- checklist
  disposers.push(register(defineTool({
    name: 'taskboard_checklist',
    description:
      `Manage the task's acceptance checklist (DoD). Actions: "add" (append item texts, ≤10 per call), `
      + '"check" (mark an item done, with an optional evidence note), "uncheck" (reopen an item). '
      + 'Checking items NEVER completes the task — done stays a user-only action. Requires ifVersion.',
    parameters: {
      id: { type: 'string', required: true, description: 'Task id.' },
      action: { type: 'string', required: true, description: 'add | check | uncheck.' },
      ifVersion: { type: 'number', required: true, description: 'Task version you read; fails on mismatch.' },
      items: {
        type: 'array',
        description: 'Item texts to append (action=add only; 1..10 per call, 200 chars each).',
        items: { type: 'string' },
      },
      itemId: { type: 'string', description: 'The checklist item id (action=check/uncheck).' },
      note: { type: 'string', description: 'Evidence note recorded with the check (≤400 chars).' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { task?: { id?: string; version?: number }; checklist?: Array<Record<string, unknown>>; done?: number; total?: number }
        if (v.task === undefined || v.checklist === undefined) return [{ type: 'text', text: '清单操作失败。' }]
        const lines = v.checklist.map((i, index) => `${i.checked === true ? '☑' : '☐'} [${index + 1}] ${String(i.text)}${i.note !== undefined ? `（证据: ${String(i.note)}）` : ''} id=${String(i.id)}`)
        return [{
          type: 'text',
          text: `任务 ${v.task.id} 验收清单 ${v.done ?? 0}/${v.total ?? 0} 已完成，当前 v${v.task.version}：\n${lines.join('\n')}`,
        }]
      },
    },
    async execute(args: {
      id: string
      action: string
      ifVersion: number
      items?: string[]
      itemId?: string
      note?: string
    }, exec: unknown) {
      try {
        const { actor } = caller(exec as ToolRunContext)
        // R1: guards + the checklist edit itself run inside the mutation.
        let next: TaskRecord | undefined
        await store.mutate('task-updated', ledger => {
          const { index, task } = liveTaskAt(ledger, args.id)
          projectionGuard(task, actor.sessionId)
          versionGuard(task, args.ifVersion)
          if (task.status === 'archived') throw new ToolError(ERR.invalidTransition, 'archived tasks are immutable')
          next = structuredClone(task)
          const checklist: ChecklistItem[] = next.checklist === undefined ? [] : [...next.checklist]

          if (args.action === 'add') {
            const texts = args.items ?? []
            if (texts.length === 0 || texts.length > 10) {
              throw new ToolError(ERR.invalidInput, 'items must carry 1..10 texts per add call')
            }
            if (checklist.length + texts.length > MAX_CHECKLIST_ITEMS) {
              throw new ToolError(ERR.invalidInput, `checklist may hold at most ${MAX_CHECKLIST_ITEMS} items (currently ${checklist.length})`)
            }
            checklist.push(...checklistFromTexts(texts))
          } else if (args.action === 'check') {
            if (args.itemId === undefined) throw new ToolError(ERR.invalidInput, 'itemId is required for check')
            const item = checklist.find(i => i.id === args.itemId)
            if (item === undefined) throw new ToolError(ERR.notFound, `no checklist item ${args.itemId} (task ${args.id})`)
            const note = args.note !== undefined && args.note.trim().length > 0 ? args.note.trim().slice(0, 400) : undefined
            item.checked = true
            item.checkedBy = actor.sessionId
            item.checkedAt = deps.now()
            if (note !== undefined) item.note = note
          } else if (args.action === 'uncheck') {
            if (args.itemId === undefined) throw new ToolError(ERR.invalidInput, 'itemId is required for uncheck')
            const item = checklist.find(i => i.id === args.itemId)
            if (item === undefined) throw new ToolError(ERR.notFound, `no checklist item ${args.itemId} (task ${args.id})`)
            item.checked = false
            delete item.checkedBy
            delete item.checkedAt
            delete item.note
          } else {
            throw new ToolError(ERR.invalidInput, `action must be add | check | uncheck (got "${args.action}")`)
          }

          if (checklist.length > 0) next.checklist = checklist
          else delete next.checklist
          next.version = task.version + 1
          next.updatedAt = deps.now()
          next.updatedBy = actor
          ledger.tasks[index] = next
          return [next]
        })
        const progress = next!.checklist !== undefined
          ? { done: next!.checklist.filter(i => i.checked).length, total: next!.checklist.length }
          : { done: 0, total: 0 }
        return json({ task: { id: next!.id, version: next!.version }, checklist: next!.checklist ?? [], ...progress })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  // ------------------------------------------------------- execution report
  disposers.push(register(defineTool({
    name: 'taskboard_execution_report',
    description:
      'Submit the structured execution report for the task you are currently executing (summary / changed '
      + 'files / how you verified / artifacts / remaining risk). Submit BEFORE moving the task to in_review; '
      + 'a later submission overwrites the previous report. If your run already settled, you may back-submit '
      + 'onto your latest succeeded execution while you still hold the task. Commits and diffs are host-collected.',
    parameters: {
      summary: { type: 'string', required: true, description: 'What was done (1..2000 chars).' },
      changedFiles: {
        type: 'array',
        description: 'Files you changed (paths, ≤50 × 300 chars).',
        items: { type: 'string' },
      },
      checks: {
        type: 'array',
        description: 'How the work was verified (e.g. test commands + outcomes, ≤50 entries).',
        items: { type: 'string' },
      },
      artifacts: {
        type: 'array',
        description: 'Artifacts worth reviewing (build outputs, screenshots, docs, ≤30 entries).',
        items: { type: 'string' },
      },
      risk: { type: 'string', description: 'Known remaining risks or follow-ups (≤2000 chars, optional).' },
    },
    output: {
      schema: JSON_OUT,
      render: (_args, value) => {
        const v = value as { taskId?: string; executionId?: string; report?: { summary?: string } }
        if (v.taskId === undefined || v.report === undefined) return [{ type: 'text', text: '报告提交失败。' }]
        return [{
          type: 'text',
          text: `执行报告已记录到任务 ${v.taskId}（执行 ${v.executionId}）：${v.report.summary?.slice(0, 120) ?? ''}\n`
            + '接下来：taskboard_comment_add 留交接评论，然后 taskboard_move 移至待验收 in_review。',
        }]
      },
    },
    async execute(args: {
      summary: string
      changedFiles?: string[]
      checks?: string[]
      artifacts?: string[]
      risk?: string
    }, exec: unknown) {
      try {
        const { sessionId } = caller(exec as ToolRunContext)
        const report = normalizeExecutionReport(args)
        // Path 1 (unchanged): attach to the RUNNING execution this session
        // owns — reports ride the live run, so the agent never needs ids.
        let taskId: string | undefined
        let executionId: string | undefined
        await store.mutate('execution-recorded', ledger => {
          for (const task of ledger.tasks) {
            const execution = task.executions.find(e => e.sessionId === sessionId && e.outcome === 'running')
            if (execution !== undefined) {
              execution.report = report
              taskId = task.id
              executionId = execution.id
              return [task]
            }
          }
          return undefined
        })
        // Path 2 (review follow-up, P2): back-submit onto a session-owned
        // SETTLED execution — the main conversation claims tasks directly and
        // has no live run. Allowed when the session holds the task or owns
        // its latest successful execution; never touches anyone else's runs.
        if (taskId === undefined || executionId === undefined) {
          await store.mutate('execution-recorded', ledger => {
            for (const task of ledger.tasks) {
              if (task.trashedAt !== undefined || task.status === 'archived') continue
              const last = task.executions[task.executions.length - 1]
              const owned = last !== undefined && last.sessionId === sessionId && last.outcome === 'succeeded'
              const holds = task.claimedBy === sessionId && last !== undefined && last.sessionId === sessionId
              if (!owned && !holds) continue
              last!.report = report
              taskId = task.id
              executionId = last!.id
              return [task]
            }
            return undefined
          })
        }
        if (taskId === undefined || executionId === undefined) {
          throw new ToolError(ERR.forbidden, 'no running execution and no settled execution of yours to report on — reports attach to your running execution, or back-submit onto your latest succeeded one while you hold the task')
        }
        return json({ taskId, executionId, report })
      } catch (error) { fail(error) }
    },
  })) as () => void)

  return disposers
}
