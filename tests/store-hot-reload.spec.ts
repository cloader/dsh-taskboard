import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SchedulerService } from '../src/host/scheduler.ts'
import { TaskStore, type LedgerChange } from '../src/host/store.ts'
import type { TaskRecord } from '../src/shared/protocol.ts'

function task(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    title: `task ${id}`,
    description: '',
    prompt: 'Execute task',
    workspaceId: 'project',
    urgency: 'normal',
    status: 'todo',
    blocked: false,
    isolation: 'none',
    execution: { mode: 'claim' },
    version: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    createdBy: { kind: 'user' },
    updatedBy: { kind: 'user' },
    comments: [],
    executions: [],
    ...overrides,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`condition not met within ${timeoutMs}ms`)
}

describe('TaskStore external ledger hot-reload', () => {
  it('publishes an external update discovered by a no-op mutation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskboard-noop-'))
    const file = join(dir, 'dsh-taskboard.json')
    const host = new TaskStore({ file })
    const external = new TaskStore({ file })
    await host.load()
    const changes: LedgerChange[] = []
    const events: LedgerChange[] = []
    host.subscribe(change => changes.push(change))
    const dispose = host.watch({ onExternalChange: change => events.push(change) })
    try {
      const added = task('external-noop')
      await external.mutate('task-created', ledger => { ledger.tasks.push(added); return [added] })
      await host.mutate('task-updated', () => undefined)
      expect(host.get(added.id)).toBeDefined()
      expect(changes.map(change => change.kind)).toEqual(['ledger-replaced'])
      expect(events).toHaveLength(1)
      expect(await host.syncFromDisk()).toBe(false)
    } finally { dispose() }
  })

  it('returns the last good snapshot promptly when an external writer holds the lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskboard-locked-'))
    const file = join(dir, 'dsh-taskboard.json')
    const host = new TaskStore({ file })
    await host.load()
    const old = task('old')
    await host.mutate('task-created', ledger => { ledger.tasks.push(old); return [old] })
    const next = { ...host.snapshot(), revision: 2, tasks: [old, task('new')] }
    await writeFile(file, JSON.stringify(next))
    await mkdir(file + '.lock')
    await writeFile(join(file + '.lock', `owner-${process.pid}-1-test`), '')
    try {
      const started = Date.now()
      expect(await host.syncFromDisk()).toBe(false)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(host.get('new')).toBeUndefined()
    } finally { await rm(file + '.lock', { recursive: true, force: true }) }
    expect(await host.syncFromDisk()).toBe(true)
    expect(host.get('new')).toBeDefined()
  })

  it('throttles repeated parsing of a damaged file and retries a repaired file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskboard-throttle-'))
    const file = join(dir, 'dsh-taskboard.json')
    const host = new TaskStore({ file })
    await host.load()
    const seed = task('safe')
    await host.mutate('task-created', ledger => { ledger.tasks.push(seed); return [seed] })
    const good = JSON.stringify(host.snapshot())
    await writeFile(file, '{ broken')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await host.syncFromDisk()).toBe(false)
      expect(await host.syncFromDisk()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      await writeFile(file, good)
      expect(await host.syncFromDisk()).toBe(false)
      expect(host.get(seed.id)).toBeDefined()
    } finally { warn.mockRestore() }
  })
  it('syncFromDisk picks up external writes, updates snapshot, and broadcasts ledger-replaced once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskboard-hot-'))
    const file = join(dir, 'dsh-taskboard.json')
    const host = new TaskStore({ file })
    const external = new TaskStore({ file })

    await host.load()
    const seed = task('t-seed')
    await host.mutate('task-created', ledger => { ledger.tasks.push(seed); return [seed] })

    const changes: LedgerChange[] = []
    host.subscribe(change => changes.push(change))

    // Self-write already recorded its post-rename stat signature -> no-op.
    expect(await host.syncFromDisk()).toBe(false)
    expect(changes).toHaveLength(0)

    // Another process (separate TaskStore instance) commits a new task.
    const added = task('t-external-1')
    await external.mutate('task-created', ledger => { ledger.tasks.push(added); return [added] })

    expect(await host.syncFromDisk()).toBe(true)
    expect(host.get('t-external-1')?.title).toBe('task t-external-1')
    expect(host.snapshot().revision).toBe(2)
    expect(changes).toHaveLength(1)
    expect(changes[0]?.kind).toBe('ledger-replaced')
    expect(changes[0]?.tasks.map(t => t.id)).toEqual(['t-external-1'])

    // Subsequent sync with no new external writes is a fast no-op.
    expect(await host.syncFromDisk()).toBe(false)
    expect(changes).toHaveLength(1)
  })

  it('watch automatically reloads after external atomic writes and ignores sibling files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskboard-watch-'))
    const file = join(dir, 'dsh-taskboard.json')
    const host = new TaskStore({ file })
    const external = new TaskStore({ file })

    await host.load()
    const seed = task('t-initial')
    await host.mutate('task-created', ledger => { ledger.tasks.push(seed); return [seed] })

    const seen: LedgerChange[] = []
    const externalEvents: LedgerChange[] = []
    host.subscribe(c => seen.push(c))
    const dispose = host.watch({
      debounceMs: 30,
      onExternalChange: c => externalEvents.push(c),
    })

    try {
      // Unrelated sibling file in the same directory must not emit changes.
      await writeFile(join(dir, 'unrelated.tmp'), 'noise', 'utf8')
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(seen).toHaveLength(0)
      expect(externalEvents).toHaveLength(0)

      // External atomic write should trigger reload within a few hundred ms.
      const card = task('t-watched-1')
      await external.mutate('task-created', ledger => { ledger.tasks.push(card); return [card] })

      await waitFor(() => host.get('t-watched-1') !== undefined)
      expect(seen).toHaveLength(1)
      expect(externalEvents).toHaveLength(1)
      expect(externalEvents[0]?.tasks.map(t => t.id)).toEqual(['t-watched-1'])
    } finally {
      dispose()
    }
  })

  it('ignores unreadable external edits without poisoning live reads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskboard-bad-'))
    const file = join(dir, 'dsh-taskboard.json')
    const host = new TaskStore({ file })

    await host.load()
    const seed = task('t-good')
    await host.mutate('task-created', ledger => { ledger.tasks.push(seed); return [seed] })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await writeFile(file, '{ truncated json', 'utf8')
      expect(await host.syncFromDisk()).toBe(false)
      expect(host.get('t-good')?.id).toBe('t-good')
    } finally {
      warn.mockRestore()
    }
  })

  it('re-attaches watcher cleanly after setLocation directory migration', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'taskboard-mig-a-'))
    const dirB = await mkdtemp(join(tmpdir(), 'taskboard-mig-b-'))
    const fileA = join(dirA, 'dsh-taskboard.json')
    const fileB = join(dirB, 'dsh-taskboard.json')

    const host = new TaskStore({ file: fileA })
    await host.load()
    const seed = task('t-a')
    await host.mutate('task-created', ledger => { ledger.tasks.push(seed); return [seed] })

    const dispose = host.watch({ debounceMs: 30 })
    try {
      await host.writeCopy(fileB)
      host.setLocation(fileB)

      const externalB = new TaskStore({ file: fileB })
      const migratedCard = task('t-b')
      await externalB.mutate('task-created', ledger => { ledger.tasks.push(migratedCard); return [migratedCard] })

      await waitFor(() => host.get('t-b') !== undefined)
      expect(host.get('t-b')?.title).toBe('task t-b')
    } finally {
      dispose()
    }
  })

  it('SchedulerService.tick discovers and dispatches due scheduled tasks written externally', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskboard-sched-'))
    const file = join(dir, 'dsh-taskboard.json')
    const host = new TaskStore({ file })
    const external = new TaskStore({ file })

    await host.load()
    let now = 1_700_000_000_000
    const dispatched: string[] = []
    const scheduler = new SchedulerService({
      store: host,
      execution: {
        inFlight: () => 0,
        run: async (taskId: string) => {
          dispatched.push(taskId)
          return { ok: true, executionId: `exec-${taskId}`, sessionId: `sess-${taskId}` }
        },
      },
      now: () => now,
      dispatchIntervalMs: 0,
    })

    // Initial tick sees empty board.
    await scheduler.tick()
    expect(dispatched).toEqual([])

    // External writer adds a due one-shot scheduled task while host is running.
    const due = task('t-ext-due', {
      execution: { mode: 'scheduled', runAt: now - 1_000 },
    })
    await external.mutate('task-created', ledger => { ledger.tasks.push(due); return [due] })

    // Next tick automatically syncs from disk and dispatches without restart.
    await scheduler.tick()
    expect(dispatched).toEqual(['t-ext-due'])
  })
})
