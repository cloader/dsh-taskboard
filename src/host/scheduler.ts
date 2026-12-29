/**
 * Host-side cron scheduler: one tick per minute over the ledger's scheduled
 * tasks. Due tasks are first durably queued, then dispatched FIFO as global
 * capacity becomes available. A queued window remains eligible across a host
 * restart; only a window that was never queued can be classified as missed.
 *
 * @module dsh-taskboard/host/scheduler
 */
import { DEFAULT_DISPATCH_INTERVAL_MS, DEFAULT_MAX_CONCURRENT, isSpentOneShot, newCommentId, nextCronTime, normalizeBody, parseCron, type TaskLedger } from '../shared/protocol.ts'
import type { SchedulerDiagnostics, SchedulerPhase } from '../shared/api.ts'
import type { ExecutionService } from './execution.ts'
import type { TaskStore } from './store.ts'

/** Tick cadence. */
const TICK_MS = 60_000

/** Everything the scheduler needs. */
export interface SchedulerDeps {
  store: TaskStore
  execution: Pick<ExecutionService, 'run' | 'inFlight'> & Partial<Pick<ExecutionService, 'diagnostics'>>
  now: () => number
  /** Max concurrently running executions (default 3; must match the execution service). */
  maxConcurrent?: number | (() => number)
  /** Offline missed-window threshold in milliseconds. Queued work never uses it. */
  skipAfterMs?: number | (() => number)
  /** Optional shelf life for a durable queue entry in milliseconds; zero keeps it indefinitely. */
  queueMaxAgeMs?: number | (() => number)
  /** Minimum time between scheduler-created sessions; zero explicitly disables throttling. */
  dispatchIntervalMs?: number | (() => number)
  /** Timer face (injectable for tests). The timeout pair is optional so
   *  older injections keep working; gaps fall back to the globals. */
  timers?: {
    setInterval(fn: () => void, ms: number): unknown
    clearInterval(handle: unknown): void
    setTimeout?(fn: () => void, ms: number): unknown
    clearTimeout?(handle: unknown): void
  }
}

type SchedulerTimers = NonNullable<SchedulerDeps['timers']>

const DEFAULT_TIMERS: Required<SchedulerTimers> = {
  setInterval: (fn: () => void, ms: number): unknown => setInterval(fn, ms),
  clearInterval: (handle: unknown): void => { clearInterval(handle as Parameters<typeof clearInterval>[0]) },
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (handle: unknown): void => { clearTimeout(handle as Parameters<typeof clearTimeout>[0]) },
}

/**
 * The cron scheduler.
 */
export class SchedulerService {
  private handle: unknown
  private catchup: unknown
  private timers: Required<SchedulerTimers> = DEFAULT_TIMERS
  /** Reservations actively being handed to this scheduler instance's gate. */
  private readonly dispatching = new Set<string>()
  /** The one active pass: interval and catchup must never dispatch in parallel. */
  private ticking: Promise<void> | undefined
  /** Earliest time a new scheduled session may be opened. */
  private nextDispatchAt = 0
  private disposed = false
  private dispatchWait: { handle: unknown; resolve: () => void } | undefined

  private phase: SchedulerPhase = 'idle'
  private phaseAt = 0
  private taskId?: string
  private dispatched = 0
  private reservationMisses = 0
  private lastDispatchAt?: number
  private capacityGate?: SchedulerDiagnostics['capacityGate']
  private watchdog?: unknown
  private readonly warnings = new Map<string, number>()

  diagnostics(): SchedulerDiagnostics {
    return {
      phase: this.phase, phaseMs: this.phase === 'idle' ? 0 : Math.max(0, this.deps.now() - this.phaseAt),
      taskId: this.taskId, dispatched: this.dispatched, reservationMisses: this.reservationMisses,
      lastDispatchAt: this.lastDispatchAt, capacityGate: this.capacityGate,
    }
  }

  private enter(phase: SchedulerPhase, taskId?: string): void {
    this.phase = phase
    this.phaseAt = this.deps.now()
    this.taskId = taskId
  }

  private warn(reason: string, details: object): void {
    const now = this.deps.now()
    if (this.disposed || now - (this.warnings.get(reason) ?? -Infinity) < TICK_MS) return
    this.warnings.set(reason, now)
    console.warn('[dsh-taskboard] ' + reason, details)
  }

  /** Independent of tick(): diagnostics must still work while a host promise is pending. */
  private checkProgress(): void {
    const activity = this.diagnostics()
    if (this.ticking && activity.phase !== 'throttle' && activity.phaseMs >= 30_000) {
      this.warn('slow scheduler phase', activity)
    }
    const execution = this.deps.execution.diagnostics?.()
    if (execution && (execution.exhausted > 0 || execution.oldestSettlementMs >= TICK_MS)) {
      this.warn('settlement still pending', execution)
    }
  }

  private atCapacity(taskId: string): boolean {
    this.enter('capacity', taskId)
    const inFlight = this.deps.execution.inFlight()
    const max = this.maxConcurrent()
    if (inFlight < max) return false
    this.capacityGate = 'memory'
    this.warn('scheduler at memory capacity', { taskId, inFlight, max })
    return true
  }

  /** @param deps - store + execution + clock. */
  constructor(private readonly deps: SchedulerDeps) {}

  private maxConcurrent(): number {
    return typeof this.deps.maxConcurrent === 'function' ? this.deps.maxConcurrent() : this.deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
  }

  private skipAfterMs(): number {
    return typeof this.deps.skipAfterMs === 'function' ? this.deps.skipAfterMs() : this.deps.skipAfterMs ?? 5 * 60_000
  }

  private queueMaxAgeMs(): number {
    return typeof this.deps.queueMaxAgeMs === 'function' ? this.deps.queueMaxAgeMs() : this.deps.queueMaxAgeMs ?? 0
  }

  private dispatchIntervalMs(): number {
    return typeof this.deps.dispatchIntervalMs === 'function' ? this.deps.dispatchIntervalMs() : this.deps.dispatchIntervalMs ?? DEFAULT_DISPATCH_INTERVAL_MS
  }

  /** Start ticking. */
  start(): void {
    if (this.handle !== undefined) return
    this.disposed = false
    // Fill optional timer slots from the globals so a legacy injection that
    // only carries the interval pair still works end to end.
    this.timers = this.deps.timers === undefined ? DEFAULT_TIMERS : { ...DEFAULT_TIMERS, ...this.deps.timers }
    this.watchdog = this.timers.setInterval(() => this.checkProgress(), 10_000)
    // A tick rejection (disk error inside a mutation) must never surface as
    // an unhandled rejection — log it and keep the schedule alive.
    this.handle = this.timers.setInterval(() => { void this.tick().catch(error => {
      console.error('[dsh-taskboard] scheduler tick failed:', error)
    }) }, TICK_MS)
    // Catch up promptly on host restart: run one tick soon after start. The
    // handles are cleared on dispose so a torn-down scheduler never fires.
    this.catchup = this.timers.setTimeout(() => { void this.tick().catch(error => {
      console.error('[dsh-taskboard] scheduler tick failed:', error)
    }) }, 3_000)
  }

  /** Stop ticking. */
  dispose(): void {
    this.disposed = true
    if (this.watchdog !== undefined) this.timers.clearInterval(this.watchdog)
    this.watchdog = undefined
    if (this.dispatchWait !== undefined) {
      this.timers.clearTimeout(this.dispatchWait.handle)
      this.dispatchWait.resolve()
      this.dispatchWait = undefined
    }
    if (this.catchup !== undefined) {
      this.timers.clearTimeout(this.catchup)
      this.catchup = undefined
    }
    if (this.handle === undefined) return
    this.timers.clearInterval(this.handle)
    this.handle = undefined
  }

  /** One scheduler pass (exported for tests). */
  async tick(): Promise<void> {
    if (this.ticking !== undefined) return this.ticking
    this.dispatched = 0
    this.reservationMisses = 0
    this.capacityGate = undefined
    this.enter('sync')
    let pass: Promise<void>
    pass = this.tickOnce().then(() => {
      if (this.capacityGate) this.enter('blocked', this.taskId)
      else this.enter('idle')
    }, error => {
      this.enter('error', this.taskId)
      throw error
    }).finally(() => {
      if (this.ticking === pass) this.ticking = undefined
    })
    this.ticking = pass
    return pass
  }

  private async tickOnce(): Promise<void> {
    // Sync from disk before reading: picks up initial startup state as well as
    // any cards written externally by another process (even if fs.watch misses).
    if (typeof this.deps.store.syncFromDisk === 'function') await this.deps.store.syncFromDisk()
    else await this.deps.store.load()
    const now = this.deps.now()
    this.enter('enqueue')
    const ledger: TaskLedger = this.deps.store.snapshot()
    for (const task of ledger.tasks) {
      if (task.execution.mode !== 'scheduled' || task.trashedAt !== undefined) continue
      // Only todo fires. A finished periodic run settles in review (its cron
      // moves to a freshly minted successor todo card), and terminal/parked
      // states retain their config so an explicit reopen can resume — none
      // of these ever refire from here.
      if (task.status !== 'todo') continue
      // Already queued while this host was online: do not apply the offline
      // missed-window policy to it. Dispatch happens in the FIFO pass below.
      if (task.execution.queuedRunAt !== undefined) continue
      if (task.execution.dispatchingRunAt !== undefined) {
        // A prior host died after reserving but before opening the execution.
        // Live reservations are protected by the in-memory guard; stale ones
        // are returned to the durable queue on the first tick after restart.
        const key = `${task.id}:${task.execution.dispatchingRunAt}`
        if (!this.dispatching.has(key)) {
          this.enter('restore', task.id)
          await this.restoreQueued(task.id, task.execution.dispatchingRunAt)
        }
        continue
      }

      if (task.execution.cron !== undefined) {
        // Periodic (定期执行): refire at every cron match.
        if (task.execution.nextRunAt === undefined) continue
        if (task.execution.nextRunAt > now) continue
        this.enter('enqueue', task.id)
        const missed = now - task.execution.nextRunAt > this.skipAfterMs()

        if (missed) await this.advanceAndMark(task.id, now, undefined, task.execution.nextRunAt)
        else await this.queueCron(task.id, now, task.execution.nextRunAt)
      } else if (task.execution.runAt !== undefined) {
        // One-shot (定时执行): fire once at the instant, then consume it.
        const due = task.execution.runAt
        if (due > now) continue
        this.enter('enqueue', task.id)
        const missed = now - due > this.skipAfterMs()

        if (missed) await this.consumeRunAt(task.id, now, due)
        else await this.queueRunAt(task.id, now, due)
      }
    }

    // Re-read after the queue mutations. Stable due-time order prevents cards
    // later in the ledger from starving behind a fixed snapshot order.
    this.enter('enqueue')
    const queued = this.deps.store.snapshot().tasks
      .filter(task => task.execution.mode === 'scheduled' && task.status === 'todo'
        && task.trashedAt === undefined && task.execution.queuedRunAt !== undefined)
      .sort((a, b) => (a.execution.queuedRunAt! - b.execution.queuedRunAt!)
        || ((a.execution.queuedAt ?? 0) - (b.execution.queuedAt ?? 0)) || a.id.localeCompare(b.id))
    for (const task of queued) {
      const queuedWindow = task.execution.queuedRunAt!
      if (this.isExpired(task.execution.queuedAt, now)) {
        this.enter('finalize', task.id)
        await this.expireQueued(task.id, queuedWindow)
        continue
      }
      if (this.atCapacity(task.id)) break
      this.enter('throttle', task.id)
      await this.waitForDispatchSlot()
      if (this.disposed || this.atCapacity(task.id)) break
      // Time may have advanced while waiting for a rate slot.
      if (this.isExpired(task.execution.queuedAt, this.deps.now())) {
        this.enter('finalize', task.id)
        await this.expireQueued(task.id, queuedWindow)
        continue
      }
      this.enter('reserve', task.id)
      const started = this.deps.now()
      if (!await this.reserveDispatch(task.id, queuedWindow)) {
        this.reservationMisses++
        this.warn('scheduler reservation skipped', { taskId: task.id, queuedWindow })
        continue
      }
      this.nextDispatchAt = this.deps.now() + this.dispatchIntervalMs()
      const key = `${task.id}:${queuedWindow}`
      this.dispatching.add(key)
      try {
        this.enter('gate', task.id)
        const result = await this.deps.execution.run(task.id, 'scheduled', {
          scheduledWindow: queuedWindow, onPhase: phase => this.enter(phase, task.id),
        }).catch(error => {
          console.error('[dsh-taskboard] scheduled run failed:', error)
          return undefined
        })
        if (result?.ok) {
          this.lastDispatchAt = this.deps.now()
          this.dispatched++
          this.capacityGate = undefined
          // Production consumed this window atomically. Adapters may leave it for us.
          if (result.consumedWindow !== queuedWindow) {
            this.enter('finalize', task.id)
            await this.markDispatched(task.id, queuedWindow)
          }
        } else {
          const gate = result?.capacityGate
          if (gate) {
            this.capacityGate = gate
            this.warn('scheduler at ' + gate + ' capacity', { taskId: task.id, reason: result.error })
          } else if (result) {
            console.error('[dsh-taskboard] scheduled dispatch rejected:', result.error)
          }
          if (result?.error.startsWith('dependency_blocked:')) {
            this.enter('finalize', task.id)
            await this.skipDependencyBlocked(task.id, queuedWindow, result.error)
          } else {
            this.enter('restore', task.id)
            await this.restoreQueued(task.id, queuedWindow)
          }
          // A full ledger would otherwise force reserve + restore writes for every card.
          if (gate) break
        }
      } finally {
        const elapsedMs = this.deps.now() - started
        if (elapsedMs >= 30_000) this.warn('slow scheduled dispatch', { taskId: task.id, elapsedMs })
        this.dispatching.delete(key)
      }
    }
  }

  /** A blocked window is spent, never automatically awakened by later changes. */
  private async skipDependencyBlocked(taskId: string, window: number, reason: string): Promise<void> {
    await this.deps.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (!task || task.execution.dispatchingRunAt !== window) return undefined
      delete task.execution.dispatchingRunAt
      delete task.execution.queuedAt
      if (isSpentOneShot(task.execution)) task.execution.mode = 'claim'
      task.comments.push({ id: newCommentId(), body: normalizeBody(`[系统] 定时执行因前置任务未满足而跳过；一次性任务需重新安排。${reason}`),
        threadId: 'sched', version: 1, createdAt: this.deps.now() })
      return [task]
    })
  }

  private isExpired(queuedAt: number | undefined, now: number): boolean {
    const maxAge = this.queueMaxAgeMs()
    return maxAge > 0 && queuedAt !== undefined && now - queuedAt >= maxAge
  }

  /** Yield until the scheduler-wide dispatch rate gate opens; never block Node's event loop. */
  private async waitForDispatchSlot(): Promise<void> {
    const wait = this.nextDispatchAt - this.deps.now()
    if (wait <= 0 || this.disposed) return
    await new Promise<void>(resolve => {
      const handle = this.timers.setTimeout(() => {
        if (this.dispatchWait?.handle === handle) this.dispatchWait = undefined
        resolve()
      }, wait)
      this.dispatchWait = { handle, resolve }
    })
  }

  /** Queue one periodic window and advance its next cron time atomically. */
  private async queueCron(taskId: string, now: number, due: number): Promise<void> {
    await this.deps.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.cron === undefined || task.execution.queuedRunAt !== undefined) return undefined
      if (task.status !== 'todo' || task.trashedAt !== undefined || task.execution.nextRunAt !== due) return undefined
      const match = parseCron(task.execution.cron)
      const next = match === null ? undefined : nextCronTime(match, now) ?? undefined
      if (next === undefined) return undefined
      task.execution.nextRunAt = next
      task.execution.queuedRunAt = due
      task.execution.queuedAt = now
      return [task]
    })
  }

  /** Queue a one-shot window atomically, consuming its public runAt field. */
  private async queueRunAt(taskId: string, now: number, due: number): Promise<void> {
    await this.deps.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.runAt !== due || task.execution.queuedRunAt !== undefined) return undefined
      if (task.status !== 'todo' || task.trashedAt !== undefined) return undefined
      delete task.execution.runAt
      task.execution.nextRunAt = undefined
      task.execution.queuedRunAt = due
      task.execution.queuedAt = now
      return [task]
    })
  }

  /** Consume a durable queue entry without creating an execution: either an
   *  overdue shelf-life drop or a manual queue clear from the board. */
  private async expireQueued(taskId: string, queuedWindow: number, reason: 'expired' | 'cleared' = 'expired'): Promise<void> {
    const now = this.deps.now()
    await this.deps.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.queuedRunAt !== queuedWindow) return undefined
      if (reason !== 'cleared' && !this.isExpired(task.execution.queuedAt, now)) return undefined
      delete task.execution.queuedRunAt
      delete task.execution.queuedAt
      // A dropped queue entry spends a one-shot (its runAt was already
      // consumed at queue time): normalize to claim (#95).
      if (isSpentOneShot(task.execution)) task.execution.mode = 'claim'
      task.comments.push({
        id: newCommentId(),
        body: normalizeBody(reason === 'cleared'
          ? '[系统] 已被手动清出执行队列，本次不再补跑；可手动执行或修改定时。'
          : '[系统] 排队中的定时执行已超过保留时长，本次不再补跑；可手动执行或修改定时。'),
        systemKey: reason === 'cleared' ? 'sys.queueCleared' : 'sys.queuedExpired',
        threadId: 'sched',
        version: 1,
        createdAt: now,
      })
      return [task]
    })
  }

  /** Drop every currently queued entry in one durable mutation; dispatching work is untouched. */
  async clearQueue(): Promise<number> {
    if (typeof this.deps.store.syncFromDisk === 'function') await this.deps.store.syncFromDisk()
    else await this.deps.store.load()
    let cleared = 0
    const now = this.deps.now()
    await this.deps.store.mutate('task-updated', ledger => {
      const changed = []
      for (const task of ledger.tasks) {
        if (task.execution.queuedRunAt === undefined) continue
        delete task.execution.queuedRunAt
        delete task.execution.queuedAt
        if (isSpentOneShot(task.execution)) task.execution.mode = 'claim'
        task.comments.push({
          id: newCommentId(),
          body: normalizeBody('[系统] 已被手动清出执行队列，本次不再补跑；可手动执行或修改定时。'),
          systemKey: 'sys.queueCleared',
          threadId: 'sched',
          version: 1,
          createdAt: now,
        })
        changed.push(task)
        cleared += 1
      }
      return changed.length === 0 ? undefined : changed
    })
    return cleared
  }

  /** Finalize a queue entry when a lightweight execution adapter accepted it. */
  private async markDispatched(taskId: string, queuedWindow: number): Promise<void> {
    await this.deps.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.dispatchingRunAt !== queuedWindow) return undefined
      delete task.execution.dispatchingRunAt
      delete task.execution.queuedAt
      task.execution.lastTriggeredAt = queuedWindow
      return [task]
    })
  }

  /** Reserve one FIFO entry before calling an execution face. */
  private async reserveDispatch(taskId: string, queuedWindow: number): Promise<boolean> {
    let reserved = false
    await this.deps.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.queuedRunAt !== queuedWindow) return undefined
      if (task.status !== 'todo' || task.trashedAt !== undefined) return undefined
      delete task.execution.queuedRunAt
      task.execution.dispatchingRunAt = queuedWindow
      reserved = true
      return [task]
    })
    return reserved
  }

  /** Return an execution-gate rejection to the durable FIFO queue. */
  private async restoreQueued(taskId: string, queuedWindow: number): Promise<void> {
    await this.deps.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.dispatchingRunAt !== queuedWindow) return undefined
      delete task.execution.dispatchingRunAt
      task.execution.queuedRunAt = queuedWindow
      return [task]
    })
  }

  /**
   * Consume a one-shot task's runAt in one serial-queue mutation: the field
   * and nextRunAt are cleared the moment the trigger fires, so the task can
   * never fire twice. A window missed while the host was down is consumed
   * too, with a system comment instead of a silent drop.
   */
  private async consumeRunAt(taskId: string, now: number, missedDue: number | undefined): Promise<void> {
    await this.deps.store.mutate('task-updated', (ledger) => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.runAt === undefined) return undefined
      if (task.status !== 'todo' || task.trashedAt !== undefined) return undefined
      delete task.execution.runAt
      task.execution.nextRunAt = undefined
      task.execution.lastTriggeredAt = now
      // Missed window ⇒ the one-shot is spent: fall back to a plain claim
      // card (manual run / re-schedule via edit) instead of a scheduled
      // ghost with no trigger (#95).
      if (isSpentOneShot(task.execution)) task.execution.mode = 'claim'
      if (missedDue !== undefined) {
        task.comments.push({
          id: newCommentId(),
          body: normalizeBody('[系统] 定时执行错过触发时间（主机当时未运行），本次不再补跑；可手动执行或修改定时。'),
          systemKey: 'sys.runAtMissed',
          threadId: 'sched',
          version: 1,
          createdAt: now,
        })
      }
      return [task]
    })
  }

  /**
   * Recompute the next run and record the trigger instant for one scheduled
   * task, in one serial-queue mutation. S12: a cron that can no longer match
   * anything within the 4-year scan window (only reachable through a
   * hand-edited ledger — every normal entry point validates) would otherwise
   * leave nextRunAt in the past and spin a full ~2M-iteration scan every
   * tick; it is cleared with a system comment instead of dying silently.
   */
  private async advanceAndMark(taskId: string, now: number, triggeredAt: number | undefined, missedDue?: number): Promise<void> {
    await this.deps.store.mutate('task-updated', (ledger) => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (task === undefined || task.execution.cron === undefined) return undefined
      if (task.status !== 'todo' || task.trashedAt !== undefined) return undefined
      const match = parseCron(task.execution.cron)
      const next = match === null ? undefined : nextCronTime(match, now) ?? undefined
      if (next === undefined) {
        const deadCron = task.execution.cron
        task.execution.cron = undefined
        task.execution.nextRunAt = undefined
        // Dead cron ⇒ scheduling is over: same spent-card normalization as
        // a consumed one-shot (#95).
        if (isSpentOneShot(task.execution)) task.execution.mode = 'claim'
        task.comments.push({
          id: newCommentId(),
          body: normalizeBody(`[系统] 定时表达式 ${deadCron} 在 4 年内没有可触发时间，已停用定时；请修正 cron 后重新开启。`),
          systemKey: 'sys.cronDead',
          systemParams: { cron: deadCron },
          threadId: 'sched',
          version: 1,
          createdAt: now,
        })
        return [task]
      }
      task.execution.nextRunAt = next
      if (triggeredAt !== undefined) task.execution.lastTriggeredAt = triggeredAt
      if (missedDue !== undefined) {
        task.comments.push({
          id: newCommentId(),
          body: normalizeBody('[系统] 定期执行错过触发时间（主机当时未运行），本次不再补跑；可手动执行或修改定时。'),
          systemKey: 'sys.cronMissed',
          threadId: 'sched',
          version: 1,
          createdAt: now,
        })
      }
      return [task]
    })
  }
}
