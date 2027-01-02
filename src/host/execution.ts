/**
 * Host execution service: runs a task through dsh's REAL session machinery —
 * a fresh agent+session inside the task's project workspace (creation carries
 * the pinned model when the task has one), the session is attached to the
 * workspace so it appears in the GUI's project session list, the effective
 * prompt is submitted as an ordinary user message, and the turn settlement
 * (turn/end reason) is folded back into the task's execution record.
 *
 * Manual runs open fresh sessions; scheduled runs can resume their previous
 * session while keeping separate execution records and settlement watchers.
 *
 * @module dsh-taskboard/host/execution
 */
import { isAbsolute } from 'node:path'
import {
  branchNameModeOf,
  branchNamePrefixOf,
  buildBranchName,
  countRunningExecutions,
  DEFAULT_PERIODIC_COMPLETION,
  DEFAULT_PERMISSION,
  effectiveIsolation,
  DEFAULT_MAX_CONCURRENT,
  effectivePrompt,
  isSpentOneShot,
  manualRunsFollowPeriodicCompletionOf,
  newCommentId,
  newExecutionId,
  nextCronTime,
  normalizeBody,
  parseCron,
  spawnNextCycle,
  taskSessionId,
  isTaskSessionDeleted,
  type BoardSettings,
  type ExecutionRecord,
  type PeriodicCompletion,
  type ExecutionRepoEvidence,
  type IsolationMode,
  type PermissionMode,
  type TaskModel,
  type TaskRecord,
} from '../shared/protocol.ts'
import { worktreeReuseError, worktreePathOf, type GitFace, type SettlementFacts } from './git.ts'
import { isLegacySingle, prepareMirror, type PreparedMirror, type PreparedMirrorRepo } from './isolation.ts'
import { createRepoScanner, type RepoScanner } from './repos.ts'
import { MessageId } from './sdk.ts'
import type { ExecutionDiagnostics, StartupPhase } from '../shared/api.ts'
import type { TaskStore } from './store.ts'
import { dependencyError, gateEnabled } from '../shared/dependencies.ts'

/**
 * Producer-owned message source kind for the framing line dsh-taskboard injects
 * at the head of each execution turn (the "plugin context row"). dsh 0.1.7-rc.2
 * retired the generic `kind: 'plugin'` source — the v4 session format now
 * requires every durable message to carry a producer-owned source kind (a
 * non-empty string that is not `'plugin'`), declared here so the taskboard owns
 * its attribution instead of using the retired wrapper.
 */
import type {} from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-taskboard': { kind: 'dsh-taskboard' }
  }
}

/** Keep the agent's handoff instructions and host settlement on the same policy. */
function periodicCompletionFor(task: TaskRecord, trigger: ExecutionRecord['trigger'], settings?: BoardSettings): PeriodicCompletion | undefined {
  if (task.execution.cron === undefined) return undefined
  if (trigger === 'scheduled' || (trigger === 'manual' && manualRunsFollowPeriodicCompletionOf(settings))) {
    return task.execution.periodicCompletion ?? DEFAULT_PERIODIC_COMPLETION
  }
  return undefined
}

/** Why a scheduled conversation could not be continued. */
export type SessionReuseDegradeReason = 'archived' | 'busy' | 'incompatible' | 'unresumable' | 'unavailable'

/** Narrow agents face (the registry's create, structurally). */
export interface AgentsFace {
  /** Restore a compatible scheduled session; undefined means it is unavailable. */
  resumeScheduled?(sessionId: string, options: Parameters<AgentsFace['create']>[0], onDegrade?: (reason: SessionReuseDegradeReason) => void): Promise<Awaited<ReturnType<AgentsFace['create']>> | undefined>
  create(options: {
    sessionId: string
    meta?: { cwd?: string; agentPreset?: string }
    agentOptions?: { provider?: string; model?: string; reasoningEffort?: string }
    /** Preset composition callback: mounts tools/persona into the agent's scoped context. */
    setup?: (agentCtx: unknown) => Promise<void> | void
  }): Promise<{
    agent: {
      id: string
      /** Present on the real DSH agent; rechecked immediately before dispatch. */
      readonly status?: 'idle' | 'running'
      followup(message: unknown): void
      inject(message: unknown): void
      whenIdle(): Promise<void>
    }
    dispose(): Promise<void>
    /** Live sessions borrowed from another owner must survive cancelled startup. */
    borrowed?: boolean
  }>
}

/** A live agent retained by DSH across a plugin hot reload. */
export type LiveAgentFace = Awaited<ReturnType<AgentsFace['create']>>['agent'] & {
  cancel(cause: { kind: 'user' }): void
}

/**
 * The preset composition an execution session is built from — the shape
 * apiproxy's ensureSession produces: resolve → record on the session header,
 * mount → inside agents.create's setup callback.
 */
export interface AgentComposition {
  /** The resolved preset id recorded on the session header. */
  agentPreset: string
  /** Mounts the preset's plugins (tools, persona) into the agent's scope. */
  setup: (agentCtx: unknown) => Promise<void> | void
}

/** Narrow workspaces face for execution. */
export interface ExecutionWorkspaceFace {
  get(id: string): { id: string; path: string } | undefined
  attach(workspaceId: string, sessionId: string): Promise<void>
}

/** Narrow event-bus face for settlement listening. */
export interface EventsFace {
  onSessionEvent(listener: (sessionId: string, event: { type: string; data?: unknown }, sessionMeta?: { header?: { cwd?: string } }) => void | Promise<void>): () => void
}

/** Everything the execution service needs. */
export interface ExecutionDeps {
  store: TaskStore
  agents: AgentsFace
  workspaces: ExecutionWorkspaceFace
  events: EventsFace
  now: () => number
  /** The deployment default model (fills sessions of unpinned tasks). */
  defaultModel?: () => TaskModel | undefined
  /** Mint session ids (injectable for tests). */
  mintSessionId?: () => string
  /** Mint message ids (injectable for tests). */
  mintMessageId?: () => string
  /** Best-effort session rename (pins the session list title to the task title). */
  renameSession?: (sessionId: string, title: string) => void
  /** Max concurrently running executions across all tasks (default 3). */
  maxConcurrent?: number | (() => number)
  /** Fast retries before slow settlement recovery. An empty list disables both. */
  settlementRetryDelaysMs?: readonly number[]
  /** Resolve a still-live agent so reload reconciliation can adopt its run. */
  liveAgent?: (sessionId: string) => LiveAgentFace | undefined
  /** New DSH deletion can stop a claimed session during asynchronous startup. */
  sessionAvailable?: (sessionId: string) => boolean
  /**
   * Git face for worktree isolation (0.3.0). Absent → every worktree-mode
   * fresh run degrades to the original directory; reuse refuses to start.
   */
  git?: GitFace
  /**
   * Nested-repo scanner for multi-repo mirrors (0.6.3). Absent → a default
   * real-filesystem scanner is built on first use.
   */
  scanner?: RepoScanner
  /**
   * Resolve the preset composition for an execution session (0.3.3): hands
   * the session its tool set. Absent → sessions run on the bare host
   * composition (pre-preset behavior). A rejection fails the run through
   * the existing failure path — a broken preset never yields a half-composed
   * session (same rollback semantics as apiproxy).
   */
  composeAgent?: (presetId?: string) => Promise<AgentComposition | undefined>
  /**
   * Set execution session permission (0.5.5; 'workspace-write' | 'read-only' | 'danger-full-access').
   */
  setPermission?: (sessionId: string, permission: PermissionMode) => void
}

/** Outcome of a run request (immediate; the run settles asynchronously). */
export type RunRequestResult =
  | { ok: true; executionId: string; sessionId: string; consumedWindow?: number }
  | { ok: false; error: string; capacityGate?: 'memory' | 'ledger' }

/** Outcome of a cancel request. */
export type CancelRequestResult =
  | { ok: true; executionId: string }
  | { ok: false; error: string }

/**
 * Outcome of a comment-delivery request (issue #51 Plan A): 'live' appended
 * the comments to the still-running conversation, 'run' woke a fresh run;
 * count = comments delivered. Failures carry a user-facing error.
 */
export type DeliverCommentsResult =
  | { ok: true; delivered: 'live' | 'run'; count: number; executionId?: string; sessionId?: string }
  | { ok: false; error: string }

/**
 * Merge pending comment bodies into ONE user message (issue #51; user
 * decision 2026-10-23): N comments must never render as N conversation
 * bubbles. A lone comment stays verbatim; several join into a single message
 * separated by a markdown rule under a short count header.
 */
export function mergeCommentBodies(bodies: string[]): string {
  if (bodies.length === 0) return ''
  if (bodies.length === 1) return bodies[0]!
  return `（用户共留言 ${bodies.length} 条，请逐条处理）\n\n${bodies.join('\n\n----\n\n')}`
}

/** Whether a turn/end payload closed with an error reason. */
function isErrorTurnEnd(data: unknown): { message: string } | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const reason = (data as { reason?: unknown }).reason
  if (typeof reason !== 'object' || reason === null) return undefined
  const kind = (reason as { kind?: unknown }).kind
  if (kind !== 'error') return undefined
  const error = (reason as { error?: { message?: unknown } }).error
  const message = typeof error?.message === 'string' ? error.message : 'turn failed'
  console.error('[dsh-taskboard] turn error detail:', JSON.stringify(error)?.slice(0, 2000) ?? '')
  return { message }
}

/** Per-run options. */
export interface RunOptions {
  /**
   * 续跑: keep a live worktree/branch exactly as-is (the previous agent's
   * commits and uncommitted changes survive) instead of resetting to the
   * main HEAD. Refuses when the original worktree cannot be verified.
   */
  reuseWorktree?: boolean
  /**
   * Scheduler-only dispatch token. The execution gate consumes the matching
   * durable queue entry in the same mutation that creates the running record.
   */
  scheduledWindow?: number
  /** In-process progress only. Never persisted or forwarded to agents. */
  onPhase?: (phase: StartupPhase) => void
  /**
   * Comment wake (issue #51 Plan A): the pending user comments to deliver,
   * each as its own ordinary user message, in ascending createdAt order.
   * The caller reads them from the ledger; comment bodies are immutable once
   * written (append-only ledger), so the snapshot cannot go stale.
   */
  comments?: Array<{ id: string; body: string }>
}

/** One live execution tracked for settlement and cancellation. */
interface RunEntry {
  sessionId: string
  /** Task mirror prepared for this run (evidence collection at ANY settlement). */
  prepared?: PreparedMirror
  dispose: () => Promise<void>
  /** The card status before a cancelled, not-yet-dispatched startup. */
  startupPreviousStatus?: TaskRecord['status']
  stopping?: Promise<void>
  stopped?: boolean
  settlement?: PendingSettlement
  commentDelivery?: { taskId: string; commentIds: string[]; announce: boolean }
  deliveryWriting?: Promise<void>
}

interface PendingSettlement {
  outcome: 'succeeded' | 'failed' | 'cancelled'
  error?: string
  endedAt: number
  attempts: number
  exhausted?: boolean
  retry?: { timer: ReturnType<typeof setTimeout>; at: number }
  writing?: Promise<boolean>
  evidenceReady?: boolean
  evidence?: Array<{ repo: PreparedMirrorRepo; facts: SettlementFacts }>
}

const SETTLEMENT_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000] as const
const RECOVERY_DELAYS_MS = [60_000, 120_000, 240_000, 300_000] as const

/** Spread retries after a shared outage without exceeding the five-minute cap. */
function recoveryDelayMs(index: number): number {
  const ceiling = RECOVERY_DELAYS_MS[Math.min(index, RECOVERY_DELAYS_MS.length - 1)]!
  return ceiling - Math.floor(Math.random() * ceiling * 0.1)
}

const ACTIVITY_PERSIST_MS = 60_000
const ACTIVITY_EVENTS = new Set(['turn/start', 'turn/step', 'turn/progress', 'agent/step', 'agent/thought', 'user/message'])

/**
 * The execution service.
 */
export class ExecutionService {
  /** Live executions by execution id (settles and cancels remove entries). */
  private readonly runs = new Map<string, RunEntry>()
  // Keep a cancelled startup from racing a subsequent run's preparation
  // or cleanup in this host, even after the ledger claim has been released.
  private readonly starting = new Map<string, { previousStatus?: TaskRecord['status'] }>()
  private disposed = false

  /** Detaches the turn/end listener (plugin teardown — review P1). */
  private readonly unsubscribeEvents: () => void

  /** Last activity persistence attempt per live session (avoid per-event disk writes). */
  private readonly lastActivityAt = new Map<string, number>()

  /** @param deps - store + agents + workspaces + events + clock. */
  constructor(private readonly deps: ExecutionDeps) {
    this.unsubscribeEvents = deps.events.onSessionEvent((sessionId, event) => {
      if (ACTIVITY_EVENTS.has(event.type)) {
        this.noteActivity(sessionId).catch(error => {
          console.error('[dsh-taskboard] activity persistence error:', error)
        })
      }
      if (event.type !== 'turn/end') return
      // S7 (open question): ANY turn/end with an error reason fails the whole
      // execution and hands the task back. Whether the DSH session loop can
      // produce recoverable per-turn errors (and keep the session alive) needs
      // host-side confirmation; if it can, this should count consecutive
      // errors or wait for an explicit termination signal instead.
      const failure = isErrorTurnEnd(event.data)
      if (failure !== undefined) {
        this.noteFailure(sessionId, failure.message).catch(error => {
          console.error('[dsh-taskboard] failure settlement error:', error)
        })
      }
    })
  }

  /** Detach the settlement listener; safe to call once at plugin teardown. */
  dispose(): void {
    this.disposed = true
    this.unsubscribeEvents()
    for (const entry of this.runs.values()) {
      if (entry.settlement?.retry !== undefined) clearTimeout(entry.settlement.retry.timer)
    }
    this.runs.clear()
    this.lastActivityAt.clear()
  }

  /** Record execution activity at most once per minute for an accurate stale badge. */
  private async noteActivity(sessionId: string): Promise<void> {
    const now = this.deps.now()
    const previous = this.lastActivityAt.get(sessionId)
    if (previous !== undefined && now - previous < ACTIVITY_PERSIST_MS) return
    const entry = [...this.runs.entries()].find(([, run]) => run.sessionId === sessionId)
    if (entry === undefined) return
    this.lastActivityAt.set(sessionId, now)
    const [executionId] = entry
    await this.deps.store.mutate('execution-recorded', ledger => {
      for (const task of ledger.tasks) {
        const execution = task.executions.find(current => current.id === executionId)
        if (execution?.outcome !== 'running') continue
        if (execution.lastActivityAt !== undefined && now - execution.lastActivityAt < ACTIVITY_PERSIST_MS) return undefined
        execution.lastActivityAt = now
        return [task]
      }
      return undefined
    })
  }

  /** Recreate enough mirror metadata from the durable start record to collect settlement facts. */
  private preparedFromExecution(execution: ExecutionRecord): PreparedMirror | undefined {
    if (execution.repos !== undefined && execution.repos.length > 0
      && execution.repos.every(repo => repo.baseCommit !== undefined)) {
      const repos = execution.repos.map(repo => ({
        repo: repo.repo,
        branch: repo.branch,
        worktreePath: repo.worktreePath,
        baseCommit: repo.baseCommit!,
        reused: true,
      }))
      return { root: repos.find(repo => repo.repo === '')?.worktreePath ?? repos[0]!.worktreePath, repos, skipped: [], allReused: true }
    }
    if (execution.branch !== undefined && execution.worktreePath !== undefined && execution.baseCommit !== undefined) {
      return {
        root: execution.worktreePath,
        repos: [{ repo: '', branch: execution.branch, worktreePath: execution.worktreePath, baseCommit: execution.baseCommit, reused: true }],
        skipped: [],
        allReused: true,
      }
    }
    return undefined
  }

  /** Attach a new-generation settlement watcher without taking ownership of the live agent. */
  private adoptLiveRun(executionId: string, sessionId: string, agent: LiveAgentFace, prepared: PreparedMirror | undefined): void {
    if (this.runs.has(executionId)) return
    this.watchRun(executionId, agent, {
      sessionId,
      ...(prepared !== undefined ? { prepared } : {}),
      // The hot-reloaded service did not create this agent, but it can still
      // honor the existing stop button through the live registry face.
      dispose: async () => { agent.cancel({ kind: 'user' }); await agent.whenIdle() },
    })
  }

  /** Every watcher keeps its entry until the terminal ledger write succeeds. */
  private watchRun(executionId: string, agent: Awaited<ReturnType<AgentsFace['create']>>['agent'], entry: RunEntry): void {
    if (this.disposed) return
    this.runs.set(executionId, entry)
    this.lastActivityAt.set(entry.sessionId, this.deps.now())
    void agent.whenIdle().then(
      () => this.requestSettlement(executionId, 'succeeded'),
      () => this.requestSettlement(executionId, 'failed', 'agent did not reach quiescence'),
    ).catch(error => { console.error('[dsh-taskboard] settlement watcher failed:', error) })
  }

  /** Cancellation wins over an uncommitted failure, which wins over success. */
  private requestSettlement(executionId: string, outcome: PendingSettlement['outcome'], error?: string, retryNow = false): Promise<boolean> {
    const entry = this.runs.get(executionId)
    if (this.disposed || entry === undefined) return Promise.resolve(false)
    const priority = { succeeded: 0, failed: 1, cancelled: 2 }
    let pending = entry.settlement
    if (pending === undefined) {
      pending = { outcome, error, endedAt: this.deps.now(), attempts: 0 }
      entry.settlement = pending
    } else if (priority[outcome] > priority[pending.outcome]) {
      pending.outcome = outcome
      pending.error = error
      pending.endedAt = this.deps.now()
      retryNow = true
    }
    if (retryNow && pending.retry !== undefined) {
      clearTimeout(pending.retry.timer)
      pending.retry = undefined
    }
    if (pending.writing !== undefined) return pending.writing
    if (retryNow) {
      pending.attempts = 0
      pending.exhausted = false
    }
    if (pending.retry !== undefined || (!retryNow && pending.attempts > 0)) return Promise.resolve(false)
    return this.writeSettlement(executionId, entry, pending)
  }

  /** One writer and at most one retry timer per execution, including slow recovery. */
  private writeSettlement(executionId: string, entry: RunEntry, pending: PendingSettlement): Promise<boolean> {
    const write = async (): Promise<boolean> => {
      pending.attempts += 1
      try {
        if (pending.outcome === 'cancelled') await this.stopRun(entry)
        else await entry.stopping
        if (this.disposed || this.runs.get(executionId) !== entry) return false
        await this.flushCommentDelivery(executionId, entry)
        let settled = await this.settleExecution(executionId, entry.sessionId, entry.prepared, pending)
        // Cancellation may arrive after this attempt entered the store queue.
        // A skipped write waits for the agent stop before trying its new intent.
        if (!settled && !this.disposed) {
          await entry.stopping
          settled = await this.settleExecution(executionId, entry.sessionId, entry.prepared, pending)
        }
        if (this.disposed || this.runs.get(executionId) !== entry) return false
        // A skipped write is still pending. Leaving it without a timer would strand the slot.
        if (!settled) throw new Error('execution still running after settlement')
        if (pending.exhausted) {
          console.info('[dsh-taskboard] settlement recovered', {
            executionId, attempts: pending.attempts, pendingMs: Math.max(0, this.deps.now() - pending.endedAt),
          })
        }
        this.runs.delete(executionId)
        this.lastActivityAt.delete(entry.sessionId)
        return true
      } catch (error) {
        if (this.disposed || this.runs.get(executionId) !== entry) return false
        const delays = this.deps.settlementRetryDelaysMs ?? SETTLEMENT_RETRY_DELAYS_MS
        const index = pending.attempts - 1
        pending.exhausted = index >= delays.length
        const delay = !pending.exhausted ? delays[index]
          : delays.length ? recoveryDelayMs(index - delays.length) : undefined
        const now = this.deps.now()
        const action = delay === undefined ? 'retries disabled' : `retrying in ${delay}ms`
        console.error(`[dsh-taskboard] settlement ${executionId} (${pending.outcome}, ${this.deps.store.location()}) write failed; ${pending.exhausted ? 'fast retries exhausted; ' : ''}${action}`,
          { attempts: pending.attempts, pendingMs: Math.max(0, now - pending.endedAt) }, error)
        if (delay !== undefined) {
          const timer = setTimeout(() => {
            pending.retry = undefined
            if (this.disposed || this.runs.get(executionId) !== entry) return
            void this.writeSettlement(executionId, entry, pending).catch(error => {
              console.error('[dsh-taskboard] settlement retry failed:', error)
            })
          }, delay)
          timer.unref?.()
          pending.retry = { timer, at: now + delay }
        }
        return false
      } finally {
        pending.writing = undefined
      }
    }
    pending.writing = write()
    return pending.writing
  }

  /**
   * Best-effort evidence collection for a prepared mirror: a repo whose git
   * collect fails is SKIPPED (missing pieces stay unset — settlement NEVER
   * blocks on git); all-fail resolves undefined.
   */
  private async collectEvidence(prepared: PreparedMirror | undefined): Promise<Array<{ repo: PreparedMirrorRepo; facts: SettlementFacts }> | undefined> {
    if (prepared === undefined || this.deps.git === undefined || prepared.repos.length === 0) return undefined
    const out: Array<{ repo: PreparedMirrorRepo; facts: SettlementFacts }> = []
    // The root worktree's status lists its nested child worktrees as untracked
    // noise — exclude them so a fully committed mirror doesn't report fake
    // dirty evidence (0.6.3 review fix).
    const nestedRels = prepared.repos.filter(r => r.repo !== '').map(r => r.repo)
    for (const repo of prepared.repos) {
      try {
        const facts = await this.deps.git.collect(
          repo.worktreePath,
          repo.baseCommit,
          repo.repo === '' && nestedRels.length > 0 ? nestedRels : undefined,
        )
        out.push({ repo, facts })
      } catch {
        /* fail-soft: this repo contributes no evidence */
      }
    }
    return out.length > 0 ? out : undefined
  }

  /** Map one repo's settlement facts onto evidence record fields. */
  private factsFields(facts: SettlementFacts): Omit<ExecutionRepoEvidence, 'repo' | 'branch' | 'worktreePath' | 'baseCommit'> {
    return {
      ...(facts.headCommit !== undefined ? { headCommit: facts.headCommit } : {}),
      commits: facts.commits,
      commitsTotal: facts.commitsTotal,
      dirtyFiles: facts.dirtyFiles,
      dirtyFilesTotal: facts.dirtyFilesTotal,
      changedFiles: facts.changedFiles,
      ...(facts.diffStat !== undefined ? { diffStat: facts.diffStat } : {}),
    }
  }

  /**
   * Copy collected facts onto an execution record (in place). The legacy
   * flat fields always carry the FIRST repo (the workspace root when it has
   * one) so single-repo records stay byte-identical to the pre-mirror shape;
   * non-legacy mirrors additionally fill the per-repo `repos` evidence.
   */
  private applyFacts(
    execution: ExecutionRecord,
    prepared: PreparedMirror | undefined,
    evidence: Array<{ repo: PreparedMirrorRepo; facts: SettlementFacts }> | undefined,
  ): void {
    if (evidence === undefined || evidence.length === 0) return
    const first = evidence[0]!.facts
    if (first.headCommit !== undefined) execution.headCommit = first.headCommit
    execution.commits = first.commits
    execution.commitsTotal = first.commitsTotal
    execution.dirtyFiles = first.dirtyFiles
    execution.dirtyFilesTotal = first.dirtyFilesTotal
    execution.changedFiles = first.changedFiles
    if (first.diffStat !== undefined) execution.diffStat = first.diffStat
    if (prepared !== undefined && !isLegacySingle(prepared)) {
      execution.repos = evidence.map(({ repo, facts }) => ({
        repo: repo.repo,
        branch: repo.branch,
        worktreePath: repo.worktreePath,
        baseCommit: repo.baseCommit,
        ...this.factsFields(facts),
      }))
    }
  }

  /** Request failure settlement without letting a later idle success replace it. */
  private noteFailure(sessionId: string, message: string, executionId?: string): Promise<boolean> {
    const match = [...this.runs.entries()].find(([id, entry]) => entry.sessionId === sessionId && (executionId === undefined || id === executionId))
    return match === undefined ? Promise.resolve(false) : this.requestSettlement(match[0], 'failed', message)
  }

  /**
   * Patch one task's execution record in the ledger. R3 depth: a record that
   * already settled (cancelled/failed/succeeded) is never resurrected — the
   * startup path patches sessionId long after the gate opened, and a cancel
   * may have committed in between.
   */
  private async patchExecution(executionId: string, patch: Partial<ExecutionRecord>): Promise<void> {
    await this.deps.store.mutate('execution-recorded', (ledger) => {
      for (const task of ledger.tasks) {
        const execution = task.executions.find(e => e.id === executionId)
        if (execution !== undefined) {
          if (execution.outcome !== 'running') return undefined
          Object.assign(execution, patch)
          return [task]
        }
      }
      return undefined
    })
  }

  /**
   * Run one task now (manual button or scheduler tick).
   *
   * The in-progress gate and the execution-open write happen inside ONE
   * serial-queue mutation, so two overlapping run() calls (double click,
   * overlapping scheduler ticks) can never both pass — exactly one session
   * is opened per task.
   * @param taskId - the task to run.
   * @param trigger - what started it.
   * @param options - per-run options (`reuseWorktree` = 续跑).
   * @returns the immediate result; settlement lands in the ledger.
   */
  async run(taskId: string, trigger: ExecutionRecord['trigger'], options?: RunOptions): Promise<RunRequestResult> {
    return this.dispatch(taskId, trigger, options, false)
  }

  /** Internal host entry. Network and tool callers only reach run(). */
  runTeamProjection(taskId: string, authorize: () => Promise<boolean> = async () => true): Promise<RunRequestResult> {
    return this.dispatch(taskId, 'manual', undefined, true, authorize)
  }

  private async dispatch(taskId: string, trigger: ExecutionRecord['trigger'], options: RunOptions | undefined, team: boolean, authorize?: () => Promise<boolean>): Promise<RunRequestResult> {
    if (this.starting.has(taskId)) return { ok: false, error: 'task startup is already in progress' }
    const startup: { previousStatus?: TaskRecord['status'] } = {}
    this.starting.set(taskId, startup)
    try {
      return await this.startRun(taskId, trigger, options, startup, team, authorize)
    } finally {
      this.starting.delete(taskId)
    }
  }

  private async startRun(taskId: string, trigger: ExecutionRecord['trigger'], options: RunOptions | undefined,
    startup: { previousStatus?: TaskRecord['status'] }, team: boolean, authorize?: () => Promise<boolean>): Promise<RunRequestResult> {
    if (this.disposed) return { ok: false, error: 'execution service is disposed' }
    const max = typeof this.deps.maxConcurrent === 'function' ? this.deps.maxConcurrent() : this.deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
    if (this.runs.size >= max) {
      return { ok: false, capacityGate: 'memory', error: `execution concurrency limit reached (${this.runs.size}/${max} running)` }
    }
    const task = this.deps.store.get(taskId)
    if (task === undefined || task.trashedAt !== undefined) {
      return { ok: false, error: `no task ${taskId}` }
    }
    const workspace = this.deps.workspaces.get(task.workspaceId)
    // History rejects sessions without a cwd. Fail before claiming the task,
    // preparing a worktree or trying to reuse a session (#140).
    if (workspace === undefined || typeof workspace.path !== 'string' || !isAbsolute(workspace.path)) {
      return { ok: false, error: `unknown workspace or invalid workspace path: ${task.workspaceId}` }
    }

    const executionId = newExecutionId()
    const initialClaim = this.deps.mintSessionId?.() ?? `session-taskboard-${crypto.randomUUID()}`
    let sessionId = initialClaim

    // 0. Resolve code isolation (plan §3.2): explicit 'none' → zero git calls;
    //    'worktree' → prepare below; only fresh runs may degrade to the
    //    original directory. A requested reuse has to prove its boundary.
    const previous = [...task.executions].reverse().find(e => e.outcome === 'succeeded')
    // A comment on a run explicitly recorded as in-place stays in-place,
    // rather than unexpectedly creating or resetting a checkout.
    const isolation: IsolationMode = trigger === 'comment' && previous?.isolation === 'none'
      && !task.executions.some(e => e.worktreePath !== undefined || e.repos?.length)
      ? 'none' : effectiveIsolation(task)
    const reuse = options?.reuseWorktree === true || trigger === 'comment'
    const lastMirror = [...task.executions].reverse().find(e => e.worktreePath !== undefined || e.repos?.length)
    const expectedRepos = lastMirror?.repos?.map(r => r.repo) ?? (lastMirror?.worktreePath !== undefined ? [''] : [])
    if (isolation === 'none' && (options?.reuseWorktree === true || (trigger === 'comment' && lastMirror !== undefined))) {
      return { ok: false, error: '无法安全续跑 Worktree：任务未启用 Worktree 隔离，请恢复隔离设置后重试。' }
    }
    // Issue #98: an explicit branch (task-level override, possibly pinned
    // earlier) wins; otherwise the board naming preset decides. Either way
    // the FIRST worktree creation pins the result for merge/continuation.
    const settings = this.deps.store.settingsSnapshot()
    const branch = task.branch ?? buildBranchName(task.title, task.id, branchNameModeOf(settings), branchNamePrefixOf(settings))

    // 1. Open the execution record, flip the card to in_progress, and record
    //    the executing session as the claim holder — atomically.
    let atCapacity = false
    let gate: string | undefined
    await this.deps.store.mutate('execution-recorded', (ledger) => {
      const target = ledger.tasks.find(t => t.id === taskId)
      if (target === undefined || target.trashedAt !== undefined) {
        gate = `no task ${taskId}`
        return undefined
      }
      if (team !== !!target.teamProjection || team !== !!task.teamProjection
        || (team && (target.status !== 'todo' || target.executions.length !== 0 || target.workspaceId !== task.workspaceId || target.version !== task.version))) {
        gate = 'team_projection_restricted'
        return undefined
      }
      const dependencyGate = trigger === 'scheduled' ? 'scheduled' : trigger === 'comment' || target.status === 'in_review' ? 'review' : 'manual'
      const blocked = gateEnabled(ledger.settings, dependencyGate) && dependencyError(ledger.tasks, target)
      if (blocked) {
        gate = blocked
        return undefined
      }
      // A status may change after the scheduler selected/advanced the task.
      // Recheck at the atomic execution gate so terminal tasks cannot be
      // revived by that race. Only todo fires scheduled (periodic or one-
      // shot); an in_review card is finished work and never refires — a
      // periodic run's successor todo card carries the schedule onward.
      // Manual reruns keep their existing semantics.
      if (trigger === 'scheduled' && target.status !== 'todo') {
        gate = `scheduled task is not actionable (${target.status})`
        return undefined
      }
      if (trigger === 'scheduled' && options?.scheduledWindow !== undefined
        && target.execution.dispatchingRunAt !== options.scheduledWindow) {
        gate = 'scheduled dispatch is no longer queued'
        return undefined
      }
      // Issue #51 Plan A: a comment wake is the acceptance-review loop — it
      // only fires on an in_review card. Rechecked INSIDE the gate (not just
      // at the route) so a card that moved between route check and this
      // mutation can never be woken by a stale delivery.
      if (trigger === 'comment' && target.status !== 'in_review') {
        gate = `comment wake requires in_review (current ${target.status})`
        return undefined
      }
      // Refuse while work is IN FLIGHT: a live execution, or a session holding
      // the claim. Status alone is not the test — a card moved back to
      // in progress by the user, or left behind by a run whose host died,
      // is in progress with nothing holding it, and refusing that made the
      // card unrunnable until it was pushed back through todo (issue #50).
      // A run that passes this gate re-claims the card, so the orphan state
      // repairs itself instead of persisting.
      if (target.executions.some(e => e.outcome === 'running') || target.claimedBy !== undefined) {
        gate = 'task is already in progress'
        return undefined
      }
      // S4: authoritative capacity check INSIDE the gate — counts ledger-wide
      // running executions, immune to the startup window (`runs` registers
      // only after agent creation, seconds later).
      const running = ledger.tasks.reduce((n, task) => n + countRunningExecutions(task), 0)
      if (running >= max) {
        atCapacity = true
        gate = `execution concurrency limit reached (${running}/${max} running)`
        return undefined
      }
      target.executions.push({
        id: executionId,
        trigger,
        startedAt: this.deps.now(),
        lastActivityAt: this.deps.now(),
        outcome: 'running',
        ...(isolation === 'none' ? { isolation: 'none' as const } : { isolation: 'worktree' as const, branch }),
      })
      if (options?.scheduledWindow !== undefined) {
        delete target.execution.dispatchingRunAt
        delete target.execution.queuedAt
        target.execution.lastTriggeredAt = options.scheduledWindow
      }
      startup.previousStatus = target.status
      target.status = 'in_progress'
      target.updatedAt = this.deps.now()
      target.updatedBy = { kind: 'system' }
      target.claimedBy = initialClaim
      target.claimedAt = this.deps.now()
      return [target]
    })
    if (gate !== undefined) return { ok: false, error: gate, ...(atCapacity ? { capacityGate: 'ledger' as const } : {}) }

    let isolationNote: string | undefined
    let prepared: PreparedMirror | undefined

    // Check reusable sessions before resetting any scheduled worktree.
    const prepareIsolation = async (): Promise<void> => {
      if (isolation === 'worktree') {
        if (this.deps.git === undefined) {
          if (reuse) throw worktreeReuseError(worktreePathOf(workspace.path, task.id), 'git 集成不可用')
          isolationNote = 'git 集成不可用，已在原目录执行'
          await this.patchExecution(executionId, { isolation: 'none', isolationNote, branch: undefined, worktreePath: undefined, baseCommit: undefined })
        } else {
          const outcome = await prepareMirror(
            { git: this.deps.git, scanner: this.deps.scanner ?? createRepoScanner() },
            // Comment wake NEVER resets the mirror: the comments review the
            // PREVIOUS run's work, so a fresh checkout would destroy it.
            { workspacePath: workspace.path, taskId: task.id, branch, branches: task.branches, reuse, expectedRepos },
          )
          if ('mirror' in outcome) {
            prepared = outcome.mirror
            await this.pinBranches(task, prepared)
            // Persist the actual branch too: preparation may have selected a
            // fallback when the pinned branch is occupied. The root keeps
            // the legacy flat fields; other mirrors also record each repo.
            const root = prepared.repos[0]
            await this.patchExecution(executionId, {
              branch: root?.branch,
              worktreePath: root?.worktreePath,
              baseCommit: root?.baseCommit,
              ...(!isLegacySingle(prepared)
                ? { repos: prepared.repos.map(r => ({ repo: r.repo, branch: r.branch, worktreePath: r.worktreePath, baseCommit: r.baseCommit })) }
                : {}),
            })
          } else {
            if (reuse) throw worktreeReuseError(worktreePathOf(workspace.path, task.id), outcome.note)
            isolationNote = outcome.note
            // Degraded run: clear the optimistic worktree markers.
            await this.patchExecution(executionId, { isolation: 'none', isolationNote, branch: undefined, worktreePath: undefined, baseCommit: undefined })
          }
        }
      }
    }
    const failStart = async (message: string, recordError = message): Promise<RunRequestResult> => {
      options?.onPhase?.('rollback')
      // Cleanup only this startup's new worktrees while the claim still
      // prevents another execution. Never roll back a settled/newer run.
      await this.cleanupMirror(prepared, workspace.path)
      await this.failStartup(taskId, executionId, sessionId, initialClaim, startup.previousStatus ?? 'todo', recordError)
      return { ok: false, error: message }
    }
    if (trigger !== 'scheduled') {
      try { await prepareIsolation() }
      catch (error) { return failStart(error instanceof Error ? error.message : String(error)) }
    }

    // 2. Create or resume the agent+session inside the task's project, carrying
    //    the pinned model — or the deployment default when unpinned (the
    //    persona template renders {{model}}, so the session always needs one).
    //    Use the project root as cwd (the default environment's main directory
    //    on DSH 0.4+). Older hosts validate it on attach. The worktree is
    //    handed to the agent explicitly in the framing line below.
    //    Preset composition (0.3.3): resolve BEFORE creation so the header
    //    snapshots `agentPreset` and the setup callback mounts the preset's
    //    tools/persona into the agent's scope. undefined composeAgent (or an
    //    absent preset roster) keeps the bare host composition.
    options?.onPhase?.('preset')
    let composition: AgentComposition | undefined
    try {
      composition = this.deps.composeAgent === undefined ? undefined : await this.deps.composeAgent(task.presetId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failStart(`preset composition failed: ${message}`, `preset 组合失败：${message.slice(0, 400)}`)
    }
    options?.onPhase?.('session')
    let handle: Awaited<ReturnType<AgentsFace['create']>>
    let reuseFallbackNote: string | undefined
    let sessionReuseKey: string | undefined
    try {
      const model = task.model ?? this.deps.defaultModel?.()
      const createOptions: Parameters<AgentsFace['create']>[0] = {
        sessionId,
        meta: {
          cwd: workspace.path,
          ...(composition !== undefined ? { agentPreset: composition.agentPreset } : {}),
        },
        ...(model !== undefined ? {
          agentOptions: {
            provider: model.provider,
            model: model.model,
            ...(model.reasoningEffort !== undefined ? { reasoningEffort: model.reasoningEffort } : {}),
          },
        } : {}),
        ...(composition !== undefined ? { setup: composition.setup } : {}),
      }
      // Persist the effective settings, including resolved defaults. Never
      // continue history under a different project, model, preset or boundary.
      sessionReuseKey = JSON.stringify([
        task.workspaceId, workspace.path, composition?.agentPreset ?? null,
        model?.provider ?? null, model?.model ?? null, model?.reasoningEffort ?? null,
        task.permission ?? DEFAULT_PERMISSION, isolation,
      ])
      // Session continuation candidate: scheduled uses its explicit binding;
      // a comment wake (issue #51) continues the ONE conversation the card
      // points at (shared taskSessionId resolution — running execution is
      // impossible here, the gate refused it). resumeScheduled's compatibility
      // check downgrades to a fresh session when cwd/preset/model drifted.
      const selectedSessionId = trigger === 'scheduled'
        ? (isTaskSessionDeleted(task, task.execution.reuseSessionId) ? undefined : task.execution.reuseSessionId)
        : trigger === 'comment'
          ? taskSessionId(task)
          : undefined
      if (selectedSessionId !== undefined) {
        let reason: SessionReuseDegradeReason = 'unavailable'
        const resumed = await this.deps.agents.resumeScheduled?.(selectedSessionId, createOptions, value => { reason = value })
        if (resumed === undefined) {
          reuseFallbackNote = `bound session ${selectedSessionId} could not be reused (${reason}); starting a fresh conversation without previous context`
          await this.patchExecution(executionId, { reuseFallbackNote })
        }
        handle = resumed ?? await this.deps.agents.create(createOptions)
      } else {
        // A task can explicitly require a fresh conversation every time. Old
        // ledgers omit sessionReuseMode and deliberately retain #26's legacy
        // auto-reuse behavior.
        const reuseCreatedSession = trigger === 'scheduled' && task.execution.cron !== undefined
          && task.execution.sessionReuseMode !== 'fresh'
        const previous = trigger === 'scheduled'
          ? [...task.executions].reverse().find(e => e.trigger === 'scheduled' && e.sessionId !== undefined && !isTaskSessionDeleted(task, e.sessionId))
          : undefined
        const automaticSessionId = task.execution.autoReuseSessionId
          ?? (previous?.sessionReuseKey === sessionReuseKey ? previous.sessionId : undefined)
        const automaticSessionKey = task.execution.autoReuseSessionId !== undefined
          ? task.execution.autoReuseSessionKey
          : previous?.sessionReuseKey
        const resumed = reuseCreatedSession && automaticSessionKey === sessionReuseKey && automaticSessionId !== undefined && !isTaskSessionDeleted(task, automaticSessionId)
          ? await this.deps.agents.resumeScheduled?.(automaticSessionId, createOptions)
          : undefined
        handle = resumed ?? await this.deps.agents.create(createOptions)
      }
      sessionId = handle.agent.id
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return failStart(message)
    }

    if (trigger === 'scheduled') {
      options?.onPhase?.('worktree')
      try { await prepareIsolation() }
      catch (error) {
        if (!handle.borrowed) await handle.dispose().catch(() => { /* best effort */ })
        return failStart(error instanceof Error ? error.message : String(error))
      }
    }

    // R3: the startup path above awaited seconds of git + agent work. A
    // cancel() that landed inside that window already settled the execution
    // (cancelled + task back to todo) — with nothing registered in `runs`,
    // it could not dispose the agent this path was about to create. Re-verify
    // INSIDE the queue (after any enqueued cancel committed) BEFORE injecting:
    // a cancelled card must not gain a zombie session that burns tokens and
    // edits files while the task sits in todo, re-runnable by anyone.
    options?.onPhase?.('verify')
    const stillRunning = await this.deps.store.read(ledger =>
      ledger.tasks.some(t => t.executions.some(e => e.id === executionId && e.outcome === 'running')))
    if (this.deps.sessionAvailable?.(sessionId) === false) {
      if (!handle.borrowed) await handle.dispose().catch(() => {})
      return failStart('session stopped during startup')
    }
    if (!stillRunning || this.runs.get(executionId)?.settlement?.outcome === 'cancelled' || this.disposed) {
      if (!handle.borrowed) await handle.dispose().catch(() => { /* best effort */ })
      // S1: do not leave the startup artifacts behind a cancelled run either.
      await this.cleanupMirror(prepared, workspace.path)
      return { ok: false, error: 'cancelled during startup' }
    }

    // 3. Attach the session to the workspace (GUI project session list).
    options?.onPhase?.('attach')
    await this.deps.workspaces.attach(task.workspaceId, sessionId).catch(() => { /* cosmetic */ })

    // 3a. Apply execution session permission (0.5.5; 'workspace-write' | 'read-only' | 'danger-full-access').
    try {
      if (team && !this.deps.setPermission) throw new Error('Session permissions unavailable')
      await this.deps.setPermission?.(sessionId, task.permission ?? DEFAULT_PERMISSION)
    } catch {
      if (team) {
        if (!handle.borrowed) await handle.dispose().catch(() => {})
        return failStart('Could not apply local team execution permission')
      }
    }

    // 3b. Best-effort rename: pin the session title to the task title so the
    //     session list shows the task name (a user-sourced title also stops
    //     automatic first-prompt retitling).
    try {
      if (task.execution.reuseSessionId !== sessionId) this.deps.renameSession?.(sessionId, task.title)
    } catch { /* cosmetic */ }

    options?.onPhase?.('persist')
    // 4. Record the session id (execution is really started now).
    await this.deps.store.mutate('execution-recorded', ledger => {
      const target = ledger.tasks.find(t => t.id === taskId)
      const execution = target?.executions.find(e => e.id === executionId && e.outcome === 'running')
      if (target === undefined || execution === undefined || this.deps.sessionAvailable?.(sessionId) === false) return undefined
      Object.assign(execution, { sessionId, ...(trigger === 'scheduled' ? { sessionReuseKey } : {}) })
      // `reuse` is independent of periodic completion: once the first run
      // creates a session, successor cards inherit this pointer and continue
      // it; `fresh` never records a continuation target.
      if (trigger === 'scheduled' && target.execution.cron !== undefined && target.execution.reuseSessionId === undefined
        && target.execution.sessionReuseMode !== 'fresh') {
        target.execution.autoReuseSessionId = sessionId
        target.execution.autoReuseSessionKey = sessionReuseKey
      }
      // Session creation may have yielded to a move or a new claim.
      if (target.status === 'in_progress' && target.claimedBy === initialClaim) target.claimedBy = sessionId
      return [target]
    })

    if (authorize && !await authorize().catch(() => false)) {
      if (!handle.borrowed) await handle.dispose().catch(() => {})
      return failStart('Team claim is no longer authorized')
    }

    // Attach/ledger writes above may yield to manual activity or cancellation.
    // Do not inject a scheduled prompt into an already running conversation.
    const current = this.deps.store.get(taskId)?.executions.find(e => e.id === executionId)
    const cancellationPending = this.runs.get(executionId)?.settlement?.outcome === 'cancelled' || this.disposed
    if (this.deps.sessionAvailable?.(sessionId) === false) {
      if (!handle.borrowed) await handle.dispose().catch(() => {})
      return failStart('session stopped during startup')
    }
    if (current?.outcome !== 'running' || cancellationPending || handle.agent.status === 'running') {
      if (!handle.borrowed) await handle.dispose().catch(() => { /* best effort */ })
      if (current?.outcome === 'running' && !cancellationPending) {
        return failStart('scheduled session is busy')
      }
      await this.cleanupMirror(prepared, workspace.path)
      return { ok: false, error: 'cancelled during startup' }
    }

    options?.onPhase?.('submit')
    // 5. Submit the opening pair and settle on quiescence (turn/end errors
    //    were already folded by the listener). Two messages, ONE turn:
    //    - inject() queues the plugin framing line (next-step, no wake); it
    //      renders as a plugin context row in the conversation.
    //    - followup() queues the card body as a normal user message
    //      (next-turn, wakes the driver). At claim time the loop drains ALL
    //      next-step messages plus the one next-turn message into a single
    //    turn — framing first, then the user bubble.
    //    Comment wake (issue #51): the framing changes to the review variant
    //    and ALL pending comments go in as ONE merged user message (never N
    //    bubbles; lone comment stays verbatim) — user decision 2026-10-23.
    const commentWake = trigger === 'comment' && (options?.comments?.length ?? 0) > 0
    const framing = commentWake
      ? this.commentFraming(task, prepared, isolationNote)
      : this.pluginFraming(task, periodicCompletionFor(task, trigger, settings), prepared, isolationNote)
    handle.agent.inject({
      id: this.deps.mintMessageId?.() ?? MessageId(`msg-taskboard-${crypto.randomUUID()}`),
      role: 'user' as const,
      content: [{ type: 'text' as const, text: framing + (reuseFallbackNote !== undefined ? `\n⚠ ${reuseFallbackNote}` : '') }],
      source: { kind: 'dsh-taskboard' as const },
    })
    if (commentWake) {
      handle.agent.followup({
        id: this.deps.mintMessageId?.() ?? MessageId(`msg-taskboard-${crypto.randomUUID()}`),
        role: 'user' as const,
        content: [{ type: 'text' as const, text: mergeCommentBodies(options!.comments!.map(c => c.body)) }],
        source: { kind: 'user' as const },
      })
    } else {
      handle.agent.followup({
        id: this.deps.mintMessageId?.() ?? MessageId(`msg-taskboard-${crypto.randomUUID()}`),
        role: 'user' as const,
        content: [{ type: 'text' as const, text: this.userBody(task) }],
        source: { kind: 'user' as const },
      })
    }
    // Track the live agent before any post-dispatch write can fail. Delivery
    // metadata shares the settlement retry path, so a disk error cannot orphan
    // the agent or make the already queued comments eligible for redelivery.
    const entry: RunEntry = {
      sessionId,
      ...(prepared !== undefined ? { prepared } : {}),
      dispose: () => handle.dispose(),
      ...(commentWake ? { commentDelivery: { taskId, commentIds: options!.comments!.map(c => c.id), announce: true } } : {}),
    }
    // 6. Settlement watcher: mark succeeded, release the executing session's
    //    hold, collect the worktree evidence (commits / dirty / diff), and —
    //    when the session did NOT follow the handoff protocol — auto-move the
    //    card to in_review with a system comment.
    this.watchRun(executionId, handle.agent, entry)
    if (commentWake) {
      try { await this.flushCommentDelivery(executionId, entry) } catch (error) {
        console.error('[dsh-taskboard] comment delivery metadata write failed; execution remains tracked and settlement will retry:', error)
      }
    }

    // The gate above removed this exact reservation in the running-record commit.
    return { ok: true, executionId, sessionId, ...(options?.scheduledWindow !== undefined ? { consumedWindow: options.scheduledWindow } : {}) }
  }

  /**
   * Settle one execution: collect worktree facts first (fail-soft — git
   * problems never block settlement), then commit outcome + release + the
   * protocol-auto-review move in ONE ledger mutation.
   */
  private async settleExecution(
    executionId: string,
    sessionId: string,
    prepared: PreparedMirror | undefined,
    pending: PendingSettlement,
  ): Promise<boolean> {
    if (!pending.evidenceReady) {
      pending.evidence = await this.collectEvidence(prepared)
      pending.evidenceReady = true
    }
    const evidence = pending.evidence
    await this.runs.get(executionId)?.stopping
    if (this.disposed) return false
    const result = await this.deps.store.mutate('execution-recorded', (ledger) => {
      if (this.disposed) return undefined
      if (pending.outcome === 'cancelled' && !this.runs.get(executionId)?.stopped) return undefined
      for (const t of ledger.tasks) {
        const execution = t.executions.find(e => e.id === executionId)
        if (execution !== undefined && execution.outcome === 'running') {
          const now = pending.endedAt
          execution.outcome = pending.outcome
          execution.endedAt = now
          this.applyFacts(execution, prepared, evidence)
          // A settled scheduled run leaves a one-shot (定时一次) spent: its
          // runAt was consumed at queue time and the cron path below hands
          // the schedule to a successor — a one-shot has neither. Normalize
          // the mode so the card stays a plain claim task (runnable and
          // editable) instead of a scheduled ghost with no trigger (#95).
          // A re-arm mid-run keeps its fields even if its new trigger time
          // passes before this run settles; the scheduler still owns it.
          if (isSpentOneShot(t.execution)) {
            t.execution.mode = 'claim'
            delete t.execution.runAt
            t.execution.nextRunAt = undefined
          }
          if (pending.outcome !== 'succeeded') {
            if (pending.outcome === 'failed') execution.error = (pending.error ?? 'execution failed').slice(0, 500)
            const priorStatus = this.runs.get(executionId)?.startupPreviousStatus
            if (t.status === 'in_progress' && (t.claimedBy === sessionId
              || (priorStatus !== undefined && execution.sessionId !== undefined && t.claimedBy === execution.sessionId)
              || (pending.outcome === 'cancelled' && priorStatus === undefined))) {
              t.status = priorStatus !== undefined && priorStatus !== 'in_progress' ? priorStatus : 'todo'
              t.updatedAt = now
              delete t.claimedBy
              delete t.claimedAt
              if (pending.outcome === 'failed') {
                const error = (pending.error ?? 'execution failed').slice(0, 300)
                t.comments.push({
                  id: newCommentId(),
                  body: normalizeBody(`[系统] 执行失败：${error}；任务已退回待办。`),
                  systemKey: 'sys.execFailed', systemParams: { error },
                  threadId: sessionId, version: 1, createdAt: now,
                })
              }
            }
            return [t]
          }
          // Record success even if a move or reassignment superseded this run.
          // An agent may already have handed off to review and released its claim.
          if (t.status === 'in_progress') {
            if (t.claimedBy !== sessionId) return [t]
            delete t.claimedBy
            delete t.claimedAt
          } else if (t.status !== 'in_review') {
            return [t]
          }
          const periodicCompletion = periodicCompletionFor(t, execution.trigger, ledger.settings)
          const cron = t.execution.cron
          if (periodicCompletion !== undefined && cron !== undefined) {
            const manual = execution.trigger === 'manual'
            // A successful catch-up covers windows through the end of the run.
            // Scheduled rearm keeps the scheduler's own advancement unchanged.
            if (periodicCompletion === 'spawn' || (manual && (t.execution.nextRunAt ?? 0) <= now)) {
              const match = parseCron(cron)
              const next = match === null ? null : nextCronTime(match, now)
              if (next === null) {
                t.execution = { mode: 'claim' }
                t.status = 'in_review'
                t.updatedAt = now
                t.updatedBy = { kind: 'system' }
                t.comments.push({
                  id: newCommentId(),
                  body: normalizeBody('[系统] 定期表达式已无未来触发时间，本轮结束后定时停用；如需继续请重新设置。'),
                  systemKey: 'sys.cronDead', systemParams: { cron },
                  threadId: sessionId, version: 1, createdAt: now,
                })
                return [t]
              }
              t.execution.nextRunAt = next
            }
            if (periodicCompletion === 'spawn') {
              const successor = spawnNextCycle(t, executionId, now)
              t.execution = { mode: 'claim' }
              t.status = 'in_review'
              t.updatedAt = now
              t.updatedBy = { kind: 'system' }
              t.comments.push({
                id: newCommentId(),
                body: normalizeBody(`[系统] 定期任务本轮执行完毕，已按设置新建待办卡 ${successor.id} 承接下一轮，请审查本卡后验收。`),
                systemKey: 'sys.periodicHandoff',
                systemParams: { nextTaskId: successor.id },
                threadId: sessionId,
                version: 1,
                createdAt: now,
              })
              ledger.tasks.push(successor)
              return [t, successor]
            }
            if (manual) {
              delete t.execution.queuedRunAt
              delete t.execution.queuedAt
              delete t.execution.dispatchingRunAt
            }
            t.status = 'todo'
            t.updatedAt = now
            t.updatedBy = { kind: 'system' }
            t.comments.push({
              id: newCommentId(),
              body: normalizeBody('[系统] 定期任务本轮执行完成，已按设置自动回到待办，等待下一次触发。'),
              systemKey: 'sys.periodicRearmed',
              threadId: sessionId,
              version: 1,
              createdAt: now,
            })
            return [t]
          }
          if (t.status === 'in_progress') {
            // Host system comments carry threadId too — only a real agent
            // comment (no systemKey) proves the session handed off.
            const commented = t.comments.some(c => c.threadId === sessionId && c.systemKey === undefined && c.createdAt >= (execution.startedAt ?? 0))
            t.comments.push({
              id: newCommentId(),
              body: normalizeBody(commented
                ? '[系统] 执行会话已结束并留有评论，但未移至待验收；系统自动移入待验收。'
                : '[系统] 执行会话已结束，但未按协议交接（无评论、未移至待验收）；系统自动移入待验收，请审查后退回或验收。'),
              systemKey: commented ? 'sys.endedWithComment' : 'sys.endedNoHandoff',
              threadId: sessionId,
              version: 1,
              createdAt: now,
            })
            t.status = 'in_review'
            t.updatedAt = now
            t.updatedBy = { kind: 'system' }
          }
          return [t]
        }
      }
      return undefined
    })
    return !result.ledger.tasks.some(task => task.executions.some(execution => execution.id === executionId && execution.outcome === 'running'))
  }

  /**
   * Pin actual prepared branches, including collision fallbacks. A rename
   * keeps the pinned name; preparation alone can replace it. Compare against
   * the original snapshot so concurrent edits cannot be overwritten.
   */
  private async pinBranches(task: TaskRecord, mirror: PreparedMirror): Promise<void> {
    const wanted: Array<{ repo: string; branch: string; previous?: string }> = []
    for (const repo of mirror.repos) {
      if (repo.repo === '') {
        if (task.branch !== repo.branch) wanted.push({ repo: '', branch: repo.branch, previous: task.branch })
      } else if (task.branches?.[repo.repo] !== repo.branch) {
        wanted.push({ repo: repo.repo, branch: repo.branch, previous: task.branches?.[repo.repo] })
      }
    }
    if (wanted.length === 0) return
    await this.deps.store.mutate('task-updated', (ledger) => {
      const target = ledger.tasks.find(t => t.id === task.id)
      if (target === undefined) return undefined
      let touched = false
      for (const w of wanted) {
        if (w.repo === '') {
          if (target.branch === w.previous) {
            target.branch = w.branch
            touched = true
          }
        } else if (target.branches?.[w.repo] === w.previous) {
          target.branches = { ...target.branches, [w.repo]: w.branch }
          touched = true
        }
      }
      return touched ? [target] : undefined
    })
  }

  /**
   * Best-effort mirror teardown after a failed start (S1): each repo's
   * worktree is removed through its OWN repo root; dirty worktrees are kept
   * — never a data-loss primitive.
   */
  private async cleanupMirror(mirror: PreparedMirror | undefined, workspacePath: string): Promise<void> {
    if (mirror === undefined || this.deps.git === undefined) return
    // Only worktrees created during THIS startup can be rolled back. A
    // clean reused checkout can still contain unmerged commits. Never remove
    // a parent containing a retained child, and never force-remove anything.
    const retained: string[] = []
    for (const repo of [...mirror.repos].reverse()) {
      if (repo.reused === true || retained.some(path => path.startsWith(repo.worktreePath + '/'))) {
        retained.push(repo.worktreePath)
        continue
      }
      const root = repo.repo === '' ? workspacePath : workspacePath + '/' + repo.repo
      try {
        const removed = await this.deps.git.removeWorktree(root, repo.worktreePath)
        if (removed !== 'removed') retained.push(repo.worktreePath)
      } catch { retained.push(repo.worktreePath) }
    }
  }

  /** Running or awaiting durable settlement; both reserve concurrency capacity. */
  inFlight(): number {
    return this.runs.size
  }

  /** Settling and exhausted executions still own their capacity until committed. */
  diagnostics(): ExecutionDiagnostics {
    const now = this.deps.now()
    let settling = 0
    let exhausted = 0
    let recovering = 0
    let nextRecoveryAt: number | undefined
    let oldestSettlementMs = 0
    for (const { settlement } of this.runs.values()) {
      if (!settlement) continue
      settling++
      if (settlement.exhausted) {
        exhausted++
        if (settlement.retry || settlement.writing) recovering++
        const at = settlement.retry?.at
        if (at !== undefined && (nextRecoveryAt === undefined || at < nextRecoveryAt)) nextRecoveryAt = at
      }
      oldestSettlementMs = Math.max(oldestSettlementMs, now - settlement.endedAt)
    }
    return {
      inFlight: this.inFlight(), starting: this.starting.size, settling, exhausted, recovering,
      oldestSettlementMs, ...(nextRecoveryAt !== undefined ? { nextRecoveryAt } : {}),
    }
  }

  /** Register cancellation synchronously before the owner releases the
   * handle, so an idle watcher cannot report success for a stopped turn.
   * Do not wait on ledger/evidence I/O in the DSH release deadline. */
  stopSessions(ids: readonly string[]): Promise<void> {
    const set = new Set(ids)
    const stops: Promise<void>[] = []
    for (const [id, entry] of this.runs) {
      if (!set.has(entry.sessionId)) continue
      void this.requestSettlement(id, 'cancelled', undefined, true).catch(error =>
        console.error('[dsh-taskboard] session stop settlement failed:', error))
      stops.push(this.stopRun(entry))
    }
    return Promise.all(stops).then(() => undefined)
  }

  /** Managed sessions must not also be settled by external-session sync. */
  managesSession(sessionId: string): boolean {
    return [...this.runs.values()].some(entry => entry.sessionId === sessionId)
  }

  private stopRun(entry: RunEntry): Promise<void> {
    entry.stopping ??= Promise.resolve().then(() => entry.dispose()).then(() => {
      entry.stopped = true
    }).catch(error => {
      entry.stopping = undefined
      throw error
    })
    return entry.stopping
  }

  /**
   * Cancel the running execution of a task (user action): stop the agent
   * session, mark the execution cancelled, and hand the task back to todo.
   * @param taskId - the task whose execution should be stopped.
   * @returns the immediate result.
   */
  async cancel(taskId: string): Promise<CancelRequestResult> {
    const task = this.deps.store.get(taskId)
    if (task === undefined) return { ok: false, error: `no task ${taskId}` }
    const running = [...task.executions].reverse().find(e => e.outcome === 'running')
    if (running === undefined) return { ok: false, error: 'no running execution' }

    let entry = this.runs.get(running.id)
    if (entry === undefined) {
      const sessionId = running.sessionId ?? task.claimedBy ?? ''
      const live = this.deps.liveAgent?.(sessionId)
      // External-session sync records executions without owning their agents.
      // Borrow the live registry handle to stop activity without disposing it.
      // Startup cancellation can still precede creation of any live agent.
      entry = {
        sessionId,
        prepared: this.preparedFromExecution(running),
        startupPreviousStatus: this.starting.get(taskId)?.previousStatus,
        dispose: async () => {
          if (live !== undefined) { live.cancel({ kind: 'user' }); await live.whenIdle() }
        },
      }
      this.runs.set(running.id, entry)
    }
    // Register cancellation before dispose can resolve the idle watcher.
    // Repeated Stop requests share the same agent stop and in-progress write.
    // Start stopping even when a prior success write already owns the lane;
    // that writer must await this stop before retrying with cancellation.
    void this.stopRun(entry).catch(() => { /* settlement owns stop retries */ })
    const written = await this.requestSettlement(running.id, 'cancelled', undefined, true)
    const outcome = this.deps.store.get(taskId)?.executions.find(e => e.id === running.id)?.outcome
    if (written && outcome === 'cancelled') return { ok: true, executionId: running.id }
    return { ok: false, error: written ? 'execution already settled' : 'cancellation could not be persisted; execution remains tracked for retry' }
  }

  /**
   * Reconcile running records after load. A real process restart leaves no
   * live agent, but a plugin hot reload does; retain and adopt those runs
   * instead of recording a false "interrupted by host restart" failure.
   */
  async reconcile(): Promise<void> {
    if (this.disposed) return
    await this.deps.store.load()
    // A clean startup needs no write lane or cross-process lock at all.
    if (!this.deps.store.snapshot().tasks.some(task => task.executions.some(execution => execution.outcome === 'running'))) return
    const adopted = new Map<string, { sessionId: string; agent: LiveAgentFace; prepared: PreparedMirror | undefined }>()
    for (const task of this.deps.store.snapshot().tasks) {
      for (const execution of task.executions) {
        if (execution.outcome !== 'running' || execution.sessionId === undefined) continue
        const agent = this.deps.liveAgent?.(execution.sessionId)
        if (agent !== undefined) adopted.set(execution.id, {
          sessionId: execution.sessionId,
          agent,
          prepared: this.preparedFromExecution(execution),
        })
      }
    }
    await this.deps.store.mutate('execution-recorded', (ledger) => {
      if (this.disposed) return undefined
      const now = this.deps.now()
      const touched: TaskRecord[] = []
      for (const task of ledger.tasks) {
        let dirty = false
        for (const execution of task.executions) {
          if (execution.outcome === 'running' && !task.teamProjection && !adopted.has(execution.id)) {
            execution.outcome = 'failed'
            execution.error = 'interrupted by host restart'
            execution.endedAt = now
            dirty = true
          }
        }
        if (!dirty) continue
        if (task.status === 'in_progress') {
          task.status = 'todo'
          task.updatedAt = now
          delete task.claimedBy
          delete task.claimedAt
        }
        touched.push(task)
      }
      return touched.length > 0 ? touched : undefined
    })
    for (const [executionId, entry] of adopted) {
      // A concurrent old-generation settlement may already have finished it;
      // the idempotent settlement mutation below then becomes a no-op.
      const stillRunning = this.deps.store.snapshot().tasks.some(task =>
        task.executions.some(execution => execution.id === executionId && execution.outcome === 'running'))
      if (!stillRunning) continue
      this.adoptLiveRun(executionId, entry.sessionId, entry.agent, entry.prepared)
    }
  }

  /**
   * Deliver a task's pending user comments to its conversation (issue #51
   * Plan A explicit delivery). The route validates the card and writes the
   * composer comment; this picks the channel:
   * - live: the previous run is STILL settling (agent self-moved the card to
   *   in_review before going idle) and this host tracks its watcher → append
   *   each comment as a user message, no new execution;
   * - run: otherwise a comment-triggered run that continues the card's
   *   conversation (taskSessionId candidate, compatibility-checked) or
   *   degrades to a fresh one — comments appended verbatim by run().
   * Agent comments and host system messages are never delivered; already-
  * delivered ones never repeat.
   */
  async deliverComments(taskId: string): Promise<DeliverCommentsResult> {
    const task = this.deps.store.get(taskId)
    if (task?.teamProjection) return { ok: false, error: 'team_projection_restricted' }
    if (task === undefined || task.trashedAt !== undefined) return { ok: false, error: `no task ${taskId}` }
    if (task.status !== 'in_review') return { ok: false, error: `comment wake requires in_review (current ${task.status})` }
    const pending = task.comments
      .filter(c => c.systemKey === undefined && c.threadId === undefined && c.deliveredAt === undefined
        && ![...this.runs.values()].some(entry => entry.commentDelivery?.taskId === taskId && entry.commentDelivery.commentIds.includes(c.id)))
      .sort((a, b) => a.createdAt - b.createdAt)
    if (pending.length === 0) return { ok: false, error: '没有待投递的留言' }
    const running = task.executions.find(e => e.outcome === 'running')
    if (running !== undefined) {
      const liveSessionId = running.sessionId
      const tracked = liveSessionId !== undefined
        && [...this.runs.values()].some(entry => entry.sessionId === liveSessionId)
      const live = tracked && liveSessionId !== undefined ? this.deps.liveAgent?.(liveSessionId) : undefined
      if (liveSessionId === undefined || live === undefined) {
        // A running record this host does not track (restart leftover) gets
        // the manual-run treatment: refuse with a clear message instead of
        // firing messages into an orphaned conversation.
        return { ok: false, error: '执行会话状态不明（宿主可能重启过），请先停止执行再投递留言' }
      }
      // Same ONE-message rule as the run channel (user decision 2026-10-23):
      // the pending backlog joins into a single user message bubble.
      live.followup({
        id: this.deps.mintMessageId?.() ?? MessageId(`msg-taskboard-${crypto.randomUUID()}`),
        role: 'user' as const,
        content: [{ type: 'text' as const, text: mergeCommentBodies(pending.map(c => c.body)) }],
        source: { kind: 'user' as const },
      })
      await this.markCommentsDelivered(taskId, pending.map(c => c.id), running.id, liveSessionId, false)
      return { ok: true, delivered: 'live', count: pending.length, executionId: running.id, sessionId: liveSessionId }
    }
    const result = await this.run(taskId, 'comment', { comments: pending.map(c => ({ id: c.id, body: c.body })) })
    if (!result.ok) return { ok: false, error: result.error }
    return { ok: true, delivered: 'run', count: pending.length, executionId: result.executionId, sessionId: result.sessionId }
  }

  /** Serialize immediate delivery writes with settlement retries. */
  private flushCommentDelivery(executionId: string, entry: RunEntry): Promise<void> {
    if (entry.deliveryWriting !== undefined) return entry.deliveryWriting
    const delivery = entry.commentDelivery
    if (delivery === undefined) return Promise.resolve()
    entry.deliveryWriting = this.markCommentsDelivered(delivery.taskId, delivery.commentIds, executionId, entry.sessionId, delivery.announce)
      .then(() => { entry.commentDelivery = undefined })
      .finally(() => { entry.deliveryWriting = undefined })
    return entry.deliveryWriting
  }

  /**
   * Mark comments delivered (idempotent per comment) and — for the run
   * channel — leave the wake trace as a system comment, in ONE mutation.
   * A failed run never marks: pending comments stay pending for a retry.
   */
  private async markCommentsDelivered(taskId: string, commentIds: string[], executionId: string, sessionId: string, announce: boolean): Promise<void> {
    await this.deps.store.mutate('comment-added', (ledger) => {
      const target = ledger.tasks.find(t => t.id === taskId)
      if (target === undefined) return undefined
      const now = this.deps.now()
      let touched = false
      for (const c of target.comments) {
        if (commentIds.includes(c.id) && c.deliveredAt === undefined) {
          c.deliveredAt = now
          c.deliveredExecutionId = executionId
          touched = true
        }
      }
      if (!touched) return undefined
      if (announce) {
        target.comments.push({
          id: newCommentId(),
          body: normalizeBody(`[系统] 用户留言已投递，唤醒会话 ${sessionId} 处理。`),
          systemKey: 'sys.commentWoke',
          systemParams: { id: sessionId },
          threadId: sessionId,
          version: 1,
          createdAt: now,
        })
        target.updatedAt = now
      }
      return [target]
    })
  }

  /**
   * The plugin framing line (rendered as a plugin context row): task head,
   * already-claimed state, and the handoff protocol — everything the session
   * must know about the board. The task id appears exactly once (here); the
   * protocol steps below refer to it as 本任务. Isolated runs add one line
   * steering the session onto its dedicated branch (commits are the evidence
   * the user reviews at merge time); 续跑 and degraded runs each add their
   * own steering line (0.3.1).
   * @param task - the task.
   * @param periodicCompletion - host policy for this trigger, if applicable.
   * @param prepared - the task mirror when this run is isolated.
   * @param degradeNote - why a worktree task degraded to the main directory.
   */
  private pluginFraming(task: TaskRecord, periodicCompletion: PeriodicCompletion | undefined, prepared?: PreparedMirror, degradeNote?: string): string {
    if (task.teamProjection) {
      return `【团队任务】${task.title}（本机任务 ID: ${task.id}）\n`
        + '请提交可共享的结构化执行报告，并使用任务评论和验收清单记录进度。宿主会在本轮执行结束后向团队看板回传结算。\n'
        + '报告、评论和清单证据请使用项目相对路径，避免包含本机绝对路径或凭据。'
        + this.checklistFraming(task) + this.isolationFraming(prepared, degradeNote)
    }
    let text = `【任务看板】${task.title}（ID: ${task.id}）\n`
      + `本会话由任务看板执行服务启动，任务已置为进行中——无需认领；「已完成」仅限用户在界面操作（代码已限制，移了会被拒）。\n`
      + `完成后按序交接：\n`
      + `1. taskboard_get 读取本任务，取得最新 version\n`
      + `2. taskboard_execution_report 提交结构化执行报告（做了什么/改了哪些文件/如何验证/剩余风险；提交与评论不冲突，都会展示给验收人）\n`
      + `3. taskboard_comment_add 留评论：做了什么改动 / 如何验证 / 剩余风险\n`
      + `${periodicCompletion === 'rearm'
        ? '4. 本任务设为“完成后移回待办”：完成报告和评论后无需改变状态，宿主会在会话结束时自动回到待办。\n'
        : periodicCompletion === 'spawn'
          ? '4. 本任务设为“完成后新建待办”：完成报告和评论后无需改变状态，宿主会保留本卡待验收并新建下一轮待办卡。\n'
          : '4. taskboard_move 将本任务移至待验收 in_review（带 ifVersion）\n'}`
      + `若无法完成：留评论说明原因，将任务移回待办 todo。`
    text += this.checklistFraming(task)
    text += this.isolationFraming(prepared, degradeNote)
    return text
  }

  /**
   * The comment-wake framing line (issue #51 Plan A): the review-loop variant
   * of {@link pluginFraming} — same handoff protocol, shared DoD and isolation
   * sections — but the opening tells the agent the conversation was woken by
   * user comments, which arrive verbatim as the following user messages.
   */
  private commentFraming(task: TaskRecord, prepared?: PreparedMirror, degradeNote?: string): string {
    let text = `【任务看板】${task.title}（ID: ${task.id}）\n`
      + `本会话由任务看板的「用户留言」触发：用户在本卡待验收时留言，留言已合并为下方的一条用户消息（多条之间以分隔线隔开、保持原文）——请逐条处理，不要遗漏。\n`
      + `处理完成后仍按序交接：\n`
      + `1. taskboard_get 读取本任务，取得最新 version\n`
      + `2. taskboard_execution_report 提交结构化执行报告（做了什么/改了哪些文件/如何验证/剩余风险）\n`
      + `3. taskboard_comment_add 留评论说明本轮留言的处理结果\n`
      + `4. taskboard_move 将本任务移至待验收 in_review（带 ifVersion）\n`
      + `若某条留言无法处理：留评论说明原因，任务保持待验收，交回用户决定。`
    text += this.checklistFraming(task)
    text += this.isolationFraming(prepared, degradeNote)
    return text
  }

  /** The shared DoD section of a framing line (extracted for the comment wake variant, issue #51). */
  private checklistFraming(task: TaskRecord): string {
    if (task.checklist === undefined || task.checklist.length === 0) return ''
    const items = task.checklist
      .map((item, index) => `${item.checked ? '☑' : '☐'} ${index + 1}. ${item.text}${item.note !== undefined ? `（证据: ${item.note}）` : ''}`)
      .join('\n')
    const done = task.checklist.filter(i => i.checked).length
    return `\n本任务有验收清单（DoD，${done}/${task.checklist.length} 已完成）——按清单干活：\n${items}\n完成一项就用 taskboard_checklist（action=check，附 note 证据）勾选；未完成项会在验收时高亮，全部完成再移待验收。需要补充验收项也可用 action=add 追加。`
  }

  /** The shared isolation/degrade section of a framing line (issue #51 extraction). */
  private isolationFraming(prepared: PreparedMirror | undefined, degradeNote?: string): string {
    if (prepared !== undefined) {
      if (isLegacySingle(prepared)) {
        // Byte-identical legacy single-repo steering (0.3.0–0.6.2 wording).
        const only = prepared.repos[0]!
        if (only.reused === true) {
          return `\n本任务启用了 Git Worktree 隔离，且本次为续跑：任务工作目录是独立分支 ${only.branch} 的 worktree——\n${only.worktreePath}\n上一次执行的改动与提交都保留在原处——请先查看已有改动（git status / git log）再继续，避免重复劳动，并把新完成的工作提交到该分支。`
        }
        return `\n本任务启用了 Git Worktree 隔离：任务工作目录是独立分支 ${only.branch} 的全新 worktree——\n${only.worktreePath}\n（全新检出，不含 node_modules/构建产物，构建或测试前可能需要先安装依赖）。\n⚠ 边界纪律：你的会话根目录是整个项目，但本任务的全部改动必须只发生在上述 worktree 目录内——命令用 workdir 指向它、文件读写用它的绝对路径；不要改动主工作区的任何其它文件；把完成的工作提交（git commit）到该分支，验收将基于该分支的提交记录合并。`
      }
      return this.mirrorFraming(prepared)
    }
    if (degradeNote !== undefined) {
      return `\n⚠ 本次执行未能建立隔离，正在主项目目录中工作（原因：${degradeNote}）。该目录可能有他人未提交的改动：动手前先 git status 检查现状，改动尽量集中，结束时在评论中说明动了哪些文件；避免把未经验证的改动直接提交到主分支。`
    }
    return ''
  }

  /**
   * The multi-repo mirror section of the framing line (0.6.3): per-repo
   * checkout list, the (possibly partial) coverage boundary, per-repo commit
   * discipline, and the 禁改 list for repos that failed to mirror.
   */
  private mirrorFraming(mirror: PreparedMirror): string {
    const mode = mirror.allReused ? '续跑' : '全新'
    const lines = mirror.repos
      .map(r => `- ${r.repo === '' ? '根仓库' : r.repo} → ${r.worktreePath}（分支 ${r.branch}${r.reused === true ? '，续跑' : ''}）`)
      .join('\n')
    let text = `\n本任务启用了 Git Worktree 隔离（多仓库镜像模式，本次${mode}）：整个工作区已镜像到任务目录——\n${mirror.root}\n各仓库检出位置与各自任务分支：\n${lines}\n（全新检出的镜像不含 node_modules/构建产物，构建或测试前可能需要先安装依赖）。\n⚠ 边界纪律：你的会话根目录是整个项目，但本任务的全部改动必须只发生在上述任务目录内对应仓库的镜像里——命令用 workdir 指向它、文件读写用它的绝对路径；不要改动镜像之外的任何文件；改动发生在哪个仓库，就把完成的工作提交（git commit）到那个仓库的任务分支，验收将按仓库合并各分支的提交记录。`
    if (mirror.skipped.length > 0) {
      const skipped = mirror.skipped.map(s => `- ${s.repo}（原因：${s.reason}）`).join('\n')
      text += `\n⚠ 以下仓库未能建立镜像：\n${skipped}\n本次执行严禁改动这些仓库的主目录。`
    }
    if (mirror.allReused) {
      text += `\n本次为续跑：各仓库上一次执行的改动与提交都保留在镜像原处——动手前先在各仓库镜像里查看已有改动（git status / git log），避免重复劳动。`
    }
    return text
  }

  /**
   * The card body as a normal user bubble: the effective prompt (title+
   * description, with the explicit prompt appended when set) with template
   * variables resolved from
   * the task's own history at submit time (valuable for recurring patrols):
   * `{{lastExecution}}` → the previous execution's trigger/outcome/error;
   * `{{lastComments}}` → the last three comments (who + body).
   */
  private userBody(task: TaskRecord): string {
    const lastExec = [...task.executions].reverse().find(e => e.outcome !== 'running')
    const lastExecText = lastExec === undefined
      ? '（无）'
      : `${lastExec.trigger} · ${lastExec.outcome}${lastExec.error !== undefined ? ` · ${lastExec.error.slice(0, 200)}` : ''} · ${lastExec.startedAt !== undefined ? new Date(lastExec.startedAt).toISOString() : '?'}`
    const lastCommentsText = task.comments.slice(-3)
      .map(c => `[${c.threadId !== undefined ? 'agent' : 'user'}] ${c.body}`)
      .join('\n') || '（无）'
    return effectivePrompt(task)
      .replace(/\{\{lastExecution\}\}/g, lastExecText)
      .replace(/\{\{lastComments\}\}/g, lastCommentsText)
  }

  /** Fail an unstarted execution and restore only the claim it acquired. */
  private async failStartup(taskId: string, executionId: string, sessionId: string, initialClaim: string,
    previousStatus: TaskRecord['status'], error: string): Promise<void> {
    await this.deps.store.mutate('execution-recorded', ledger => {
      const target = ledger.tasks.find(t => t.id === taskId)
      const execution = target?.executions.find(e => e.id === executionId && e.outcome === 'running')
      if (target === undefined || execution === undefined) return undefined
      execution.outcome = 'failed'
      execution.error = error.slice(0, 500)
      execution.endedAt = this.deps.now()
      if (target.claimedBy === initialClaim || target.claimedBy === sessionId) {
        if (target.status === 'in_progress') {
          target.status = previousStatus === 'in_progress' ? 'todo' : previousStatus
          target.updatedAt = this.deps.now()
        }
        delete target.claimedBy
        delete target.claimedAt
      }
      return [target]
    })
  }
}
