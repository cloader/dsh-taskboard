/**
 * Lifecycle tests for the host cron scheduler (`SchedulerService`): the
 * start()/dispose() timer wiring (60s interval + 3s catchup setTimeout) and
 * the tick() semantics around due / not-due / running / trashed / missed
 * scheduled tasks — previously zero coverage.
 *
 * Fake timers drive the scheduler's OWN clock (setInterval face + global
 * setTimeout catchup + the injected `now`), while the ledger stays a REAL
 * TaskStore over a mkdtemp file. Because tick()'s async chain awaits real
 * fs IO, observe and await the actual timer-triggered tick promise before
 * asserting or advancing into another due window. Never sleep to guess when
 * a durable write has finished.
 *
 * @module dsh-taskboard/tests/scheduler-lifecycle
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as realSetTimeout } from 'node:timers'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionService } from '../src/host/execution.ts'
import { SchedulerService } from '../src/host/scheduler.ts'
import { TaskStore } from '../src/host/store.ts'
import type { ExecutionConfig, TaskRecord } from '../src/shared/protocol.ts'

/**
 * Deterministic epoch base: a whole UTC minute (1_700_000_040_000 ms), and
 * since every real timezone offset is a whole number of minutes, also a whole
 * LOCAL minute — nextCronTime for '* * * * *' therefore lands exactly on
 * T0 + 60_000, T0 + 120_000, ... regardless of the machine's timezone.
 */
const T0 = 1_700_000_040_000

let dir: string
let storeSeq = 0
let store: InstanceType<typeof TaskStore>
let scheduler: SchedulerService
let runs: Array<{ id: string; trigger: 'manual' | 'scheduled' | 'comment' }>
let timerPasses: Promise<void>[]

/** Real-event-loop delay — immune to vi.useFakeTimers (builtin module ref). */
function realDelay(ms: number): Promise<void> {
  return new Promise(resolve => { realSetTimeout(resolve, ms) })
}

/** Wait for a specific phase, not a guessed delay after run() is called. */
async function waitFor(predicate: () => boolean, budgetMs = 2_000): Promise<boolean> {
  const deadline = performance.now() + budgetMs
  while (!predicate() && performance.now() < deadline) await realDelay(5)
  return predicate()
}

/** Capture the real promises returned by start()'s timer callbacks. */
function startTrackedScheduler(): void {
  const tick = scheduler.tick.bind(scheduler)
  vi.spyOn(scheduler, 'tick').mockImplementation(() => {
    const pass = tick()
    timerPasses.push(pass)
    return pass
  })
  scheduler.start()
}

/** Fire exactly the expected callbacks and drain their real filesystem IO.
 * A direct scheduler.tick() here would mask a missing timer by starting a
 * new pass. Await the observed pass instead, without advancing fake time.
 */
async function advanceAndDrain(ms: number, expectedTicks = 1): Promise<void> {
  const before = timerPasses.length
  await vi.advanceTimersByTimeAsync(ms)
  expect(timerPasses).toHaveLength(before + expectedTicks)
  await Promise.all(timerPasses.slice(before))
}

/** A complete, plausible scheduled task record for the ledger file. */
function scheduledTask(id: string, execution: ExecutionConfig, extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    title: `scheduled ${id}`,
    description: '',
    prompt: '',
    workspaceId: 'ws-sched',
    urgency: 'normal',
    status: 'todo',
    blocked: false,
    execution,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    createdBy: { kind: 'user' },
    updatedBy: { kind: 'user' },
    comments: [],
    executions: [],
    ...extra,
  }
}

/**
 * Seed a ledger FILE directly and hand back a fresh, not-yet-loaded store —
 * tick() must call store.load() itself to ever see these tasks.
 */
async function seed(tasks: TaskRecord[]): Promise<InstanceType<typeof TaskStore>> {
  storeSeq += 1
  const file = join(dir, `ledger-${storeSeq}.json`)
  await writeFile(file, JSON.stringify({ schemaVersion: 1, revision: 1, tasks }, null, 2))
  return new TaskStore({ file })
}

/** Scheduler under a run-counting execution stub and faked global timers. */
function makeScheduler(options: { queueMaxAgeMs?: number; dispatchIntervalMs?: number } = {}): SchedulerService {
  const executionFace: Pick<ExecutionService, 'run' | 'inFlight'> = {
    run: async (taskId, trigger) => {
      runs.push({ id: taskId, trigger })
      return { ok: true, executionId: 'e-stub', sessionId: 's-stub' }
    },
    inFlight: () => 0,
  }
  return new SchedulerService({
    store,
    execution: executionFace,
    now: () => Date.now(),
    queueMaxAgeMs: options.queueMaxAgeMs,
    dispatchIntervalMs: options.dispatchIntervalMs,
    // Injectable timer face (exercised on purpose): delegates to the faked
    // globals, so vi.advanceTimersByTimeAsync drives the 60s interval.
    timers: {
      setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
      clearInterval: (handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>),
    },
  })
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tb-scheduler-'))
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(T0)
  runs = []
  timerPasses = []
})

afterEach(async () => {
  // Stop timers and drain observed passes before restoring clocks or deleting files.
  scheduler?.dispose()
  await Promise.allSettled(timerPasses)
  scheduler = undefined as unknown as SchedulerService
  vi.useRealTimers()
  vi.restoreAllMocks()
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('SchedulerService lifecycle', () => {
  it('warns independently of a hung dispatch, rate limits per reason and clears its watchdog', async () => {
    store = await seed([scheduledTask('held', { mode: 'scheduled', queuedRunAt: T0, queuedAt: T0 })])
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    scheduler = new SchedulerService({ store, now: Date.now, execution: {
      inFlight: () => 0,
      diagnostics: () => ({ inFlight: 0, starting: 1, settling: 0, exhausted: 0, recovering: 0, oldestSettlementMs: 0 }),
      run: async (_, __, options) => {
        options?.onPhase?.('session')
        await pending
        return { ok: true, executionId: 'e', sessionId: 's' }
      },
    } })
    scheduler.start()
    const pass = scheduler.tick()
    try {
      expect(await waitFor(() => scheduler.diagnostics().phase === 'session')).toBe(true)
      await vi.advanceTimersByTimeAsync(89_000)
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('slow scheduler phase'), expect.objectContaining({ phase: 'session', taskId: 'held' }))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(log).toHaveBeenCalledTimes(2)
    } finally {
      release()
      await pass
    }
    expect(store.get('held')!.execution.dispatchingRunAt).toBeUndefined()
    expect(scheduler.diagnostics()).toMatchObject({ phase: 'idle', dispatched: 1 })
    scheduler.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps alerting after settlement retries run out and stops on recovery', async () => {
    store = await seed([])
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let pending = 1
    scheduler = new SchedulerService({ store, now: Date.now, execution: {
      inFlight: () => pending, run: vi.fn(),
      diagnostics: () => ({ inFlight: pending, starting: 0, settling: pending, exhausted: pending, recovering: pending, oldestSettlementMs: 0 }),
    } })
    startTrackedScheduler()
    await advanceAndDrain(3_000)
    await advanceAndDrain(57_000)
    expect(log).toHaveBeenCalledTimes(1)
    await advanceAndDrain(10_000, 0)
    expect(log).toHaveBeenCalledTimes(2)
    pending = 0
    await advanceAndDrain(60_000)
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('distinguishes local capacity from a changed reservation and deduplicates warnings', async () => {
    store = await seed([scheduledTask('held', { mode: 'scheduled', queuedRunAt: T0, queuedAt: T0 })])
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let full = true
    const run = vi.fn()
    scheduler = new SchedulerService({ store, now: Date.now, maxConcurrent: 1, execution: { inFlight: () => full ? 1 : 0, run } })
    await scheduler.tick()
    await scheduler.tick()
    expect(log).toHaveBeenCalledTimes(1)
    expect(scheduler.diagnostics()).toMatchObject({ phase: 'blocked', capacityGate: 'memory' })
    full = false
    const mutate = store.mutate.bind(store)
    vi.spyOn(store, 'mutate').mockImplementationOnce((kind, fn) => mutate(kind, ledger => {
      ledger.tasks[0]!.status = 'done'
      return fn(ledger)
    }))
    await scheduler.tick()
    expect(run).not.toHaveBeenCalled()
    expect(scheduler.diagnostics()).toMatchObject({ phase: 'idle', reservationMisses: 1 })
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('spends a dependency-blocked one-shot and records the reason without retrying', async () => {
    store = await seed([scheduledTask('t-once', { mode: 'scheduled', runAt: T0, nextRunAt: T0 })])
    let calls = 0
    scheduler = new SchedulerService({ store, now: () => T0, dispatchIntervalMs: 0, execution: {
      inFlight: () => 0,
      run: async () => { calls++; return { ok: false, error: 'dependency_blocked: A' } },
    } })
    await scheduler.tick()
    await scheduler.tick()
    const task = store.get('t-once')!
    expect(calls).toBe(1)
    expect(task.execution.mode).toBe('claim')
    expect(task.execution.queuedRunAt).toBeUndefined()
    expect(task.comments.some(c => c.body.includes('dependency_blocked: A'))).toBe(true)
  })
  it('clearQueue(): drops every durable queue entry with a system comment, without running them', async () => {
    store = await seed(['q1', 'q2'].map(id => scheduledTask(id, {
      mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 + 60_000,
      queuedRunAt: T0, queuedAt: T0,
    })))
    scheduler = makeScheduler()

    let changes = 0
    const unsubscribe = store.subscribe(() => { changes += 1 })
    const cleared = await scheduler.clearQueue()
    unsubscribe()

    expect(cleared).toBe(2)
    expect(changes).toBe(1)
    expect(runs).toEqual([])
    for (const id of ['q1', 'q2']) {
      const task = store.get(id)
      expect(task?.execution.queuedRunAt).toBeUndefined()
      expect(task?.execution.queuedAt).toBeUndefined()
      expect(task?.comments.some(c => c.systemKey === 'sys.queueCleared')).toBe(true)
    }
    // A follow-up tick must not resurrect or dispatch anything.
    await scheduler.tick()
    expect(runs).toEqual([])
  })

  it('clearQueue(): returns 0 on an empty queue and leaves dispatching entries alone', async () => {
    store = await seed([scheduledTask('q-dispatching', {
      mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 + 60_000,
      dispatchingRunAt: T0, queuedAt: T0,
    })])
    scheduler = makeScheduler()

    expect(await scheduler.clearQueue()).toBe(0)
    expect(store.get('q-dispatching')?.execution.dispatchingRunAt).toBe(T0)
  })

  it('expires an old durable queue entry only when an explicit shelf life is configured', async () => {
    store = await seed([scheduledTask('t-expired', {
      mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 + 60_000,
      queuedRunAt: T0 - 120_000, queuedAt: T0 - 61_000,
    })])
    scheduler = makeScheduler({ queueMaxAgeMs: 60_000 })

    await scheduler.tick()

    expect(runs).toEqual([])
    const task = store.get('t-expired')
    expect(task?.execution.queuedRunAt).toBeUndefined()
    expect(task?.execution.queuedAt).toBeUndefined()
    expect(task?.comments.some(c => c.systemKey === 'sys.queuedExpired')).toBe(true)
  })

  it('spaces dispatches and serializes overlapping tick requests', async () => {
    store = await seed(['a', 'b', 'c'].map(id => scheduledTask(id, {
      mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 + 60_000,
      queuedRunAt: T0, queuedAt: T0,
    })))
    const startedAt: number[] = []
    const executionFace: Pick<ExecutionService, 'run' | 'inFlight'> = {
      run: async (taskId, trigger) => {
        runs.push({ id: taskId, trigger })
        startedAt.push(Date.now())
        return { ok: true, executionId: `e-${taskId}`, sessionId: `s-${taskId}` }
      },
      inFlight: () => 0,
    }
    scheduler = new SchedulerService({
      store,
      execution: executionFace,
      now: () => Date.now(),
      dispatchIntervalMs: 1_000,
      timers: {
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
    })

    const first = scheduler.tick()
    const overlapping = scheduler.tick()
    try {
      // The throttle timer is installed synchronously on entering this phase.
      // Completing run(a) alone does not mean its durable finalize has finished.
      expect(await waitFor(() => scheduler.diagnostics().phase === 'throttle'
        && scheduler.diagnostics().taskId === 'b')).toBe(true)
      expect(runs).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(999)
      expect(runs).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await waitFor(() => scheduler.diagnostics().phase === 'throttle'
        && scheduler.diagnostics().taskId === 'c')).toBe(true)
      expect(runs).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(999)
      expect(runs).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      await Promise.all([first, overlapping])
    } finally {
      scheduler.dispose()
      await Promise.allSettled([first, overlapping])
    }

    expect(runs.map(run => run.id)).toEqual(['a', 'b', 'c'])
    expect(startedAt).toEqual([T0, T0 + 1_000, T0 + 2_000])
  })

  it('start(): the 3s catchup tick runs a due task once and advances nextRunAt into the future', async () => {
    store = await seed([scheduledTask('t-due', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 30_000 })])
    scheduler = makeScheduler()
    startTrackedScheduler()

    // Only the catchup timer fires at 3s; don't accidentally run a manual tick.
    await advanceAndDrain(2_999, 0)
    expect(runs).toHaveLength(0)
    await advanceAndDrain(1)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toEqual({ id: 't-due', trigger: 'scheduled' })

    // '* * * * *' from T0 + 3s (a whole local minute) → next window T0 + 60s.
    const task = store.get('t-due')
    expect(task?.execution.nextRunAt).toBe(T0 + 60_000)
    expect(task?.execution.nextRunAt).toBeGreaterThan(Date.now())
    // The trigger instant recorded is the DUE time, not the tick time.
    expect(task?.execution.lastTriggeredAt).toBe(T0 - 30_000)
  })

  it('a timer tick does not settle until the final reservation mutation commits', async () => {
    const due = T0 - 30_000
    store = await seed([scheduledTask('t-due', { mode: 'scheduled', cron: '* * * * *', nextRunAt: due })])
    const originalMutate = store.mutate.bind(store)
    let signalEntered!: () => void
    let release!: () => void
    const entered = new Promise<void>(resolve => { signalEntered = resolve })
    const blocked = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(store, 'mutate').mockImplementation(async (kind, mutator, options) => {
      // The stub has accepted the dispatch, but the next mutation must still
      // persist lastTriggeredAt and clear the durable reservation.
      if (runs.length === 1) {
        signalEntered()
        await blocked
      }
      return originalMutate(kind, mutator, options)
    })
    scheduler = makeScheduler()
    startTrackedScheduler()
    try {
      await vi.advanceTimersByTimeAsync(3_000)
      expect(timerPasses).toHaveLength(1)
      let finished = false
      const pass = timerPasses[0]!.then(() => { finished = true })
      await Promise.race([entered, pass.then(() => { throw new Error('tick finished before finalization was blocked') })])
      expect(runs).toHaveLength(1)
      expect(finished).toBe(false)
      expect(store.get('t-due')?.execution.dispatchingRunAt).toBe(due)
      expect(store.get('t-due')?.execution.lastTriggeredAt).toBeUndefined()
      release()
      await pass
      const reopened = new TaskStore({ file: store.location() })
      await reopened.load()
      expect(reopened.get('t-due')?.execution).toMatchObject({
        lastTriggeredAt: due, nextRunAt: T0 + 60_000,
      })
      expect(reopened.get('t-due')?.execution.dispatchingRunAt).toBeUndefined()
      expect(runs).toHaveLength(1)
    } finally {
      release()
    }
  })

  it('the 60s interval keeps ticking: one more run per due window', async () => {
    store = await seed([scheduledTask('t-due', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 30_000 })])
    scheduler = makeScheduler()
    startTrackedScheduler()

    await advanceAndDrain(3_100) // catchup: run #1, nextRunAt → T0+60s
    expect(runs).toHaveLength(1)
    expect(store.get('t-due')?.execution.lastTriggeredAt).toBe(T0 - 30_000)

    // Crosses the interval's first firing at exactly T0 + 60s, where
    // nextRunAt (T0+60s) <= now makes the task due again: run #2.
    await advanceAndDrain(60_000)
    expect(runs).toHaveLength(2)
    expect(runs[1]).toEqual({ id: 't-due', trigger: 'scheduled' })

    const task = store.get('t-due')
    expect(task?.execution.nextRunAt).toBe(T0 + 120_000)
    expect(task?.execution.lastTriggeredAt).toBe(T0 + 60_000)
  })

  it('dispose() stops both timers: no further ticks after teardown', async () => {
    store = await seed([scheduledTask('t-due', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 30_000 })])
    scheduler = makeScheduler()
    startTrackedScheduler()
    await advanceAndDrain(3_100)
    expect(runs).toHaveLength(1)
    await advanceAndDrain(60_000)
    expect(runs).toHaveLength(2)

    scheduler.dispose()
    expect(vi.getTimerCount()).toBe(0)

    // Way past the next two interval windows — nothing may fire again.
    await advanceAndDrain(120_000, 0)
    expect(runs).toHaveLength(2)
  })

  it('dispose() before the catchup fires clears it too (never runs once)', async () => {
    store = await seed([scheduledTask('t-due', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 30_000 })])
    scheduler = makeScheduler()
    startTrackedScheduler()
    scheduler.dispose()
    expect(vi.getTimerCount()).toBe(0)

    await advanceAndDrain(120_000, 0)
    expect(runs).toHaveLength(0)
  })

  it('a not-yet-due task (future nextRunAt) is never triggered', async () => {
    store = await seed([scheduledTask('t-future', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 + 10 * 60_000 })])
    scheduler = makeScheduler()
    startTrackedScheduler()

    await advanceAndDrain(3_100) // catchup tick
    await advanceAndDrain(56_900) // first interval
    await advanceAndDrain(60_000) // second interval
    expect(runs).toHaveLength(0)
    expect(store.get('t-future')?.execution.nextRunAt).toBe(T0 + 10 * 60_000) // untouched
  })

  it('an in_progress task is skipped (and its schedule is NOT advanced)', async () => {
    store = await seed([scheduledTask('t-busy', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 30_000 }, { status: 'in_progress' })])
    scheduler = makeScheduler()
    startTrackedScheduler()

    await advanceAndDrain(3_100)
    expect(runs).toHaveLength(0)
    // Still in the past: the guard runs before advanceAndMark.
    expect(store.get('t-busy')?.execution.nextRunAt).toBe(T0 - 30_000)
  })

  it.each(['backlog', 'done', 'canceled', 'archived'] as const)(
    'a %s task is skipped without consuming its scheduled window',
    async status => {
      store = await seed([scheduledTask(`t-${status}`, { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 30_000 }, { status })])
      scheduler = makeScheduler()
      startTrackedScheduler()

      await advanceAndDrain(3_100)
      expect(runs).toHaveLength(0)
      expect(store.get(`t-${status}`)?.execution.nextRunAt).toBe(T0 - 30_000)
    },
  )

  it('a trashed task is skipped (and its schedule is NOT advanced)', async () => {
    store = await seed([scheduledTask('t-trashed', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 30_000 }, { trashedAt: T0 - 1_000 })])
    scheduler = makeScheduler()
    startTrackedScheduler()

    await advanceAndDrain(3_100)
    expect(runs).toHaveLength(0)
    expect(store.get('t-trashed')?.execution.nextRunAt).toBe(T0 - 30_000)
  })

  it('a window missed by more than 5 minutes is advanced but not caught up', async () => {
    // 6 minutes overdue: the scheduler moves on to the next window and does
    // NOT execute (missed-while-down semantics), recording no trigger.
    store = await seed([scheduledTask('t-missed', { mode: 'scheduled', cron: '* * * * *', nextRunAt: T0 - 6 * 60_000 })])
    scheduler = makeScheduler()
    startTrackedScheduler()

    await advanceAndDrain(3_100)
    expect(runs).toHaveLength(0)
    const task = store.get('t-missed')
    expect(task?.execution.nextRunAt).toBe(T0 + 60_000)
    expect(task?.execution.lastTriggeredAt).toBeUndefined()
    expect(task?.comments.some(c => c.systemKey === 'sys.cronMissed')).toBe(true)
  })
})
