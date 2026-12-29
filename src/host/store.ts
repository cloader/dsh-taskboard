/**
 * Host-side task ledger: one JSON file under the active data directory, mutated through a
 * serial write queue, published as immutable snapshots with a global
 * monotonic revision. Change subscribers (P2: SSE route) observe every
 * committed mutation.
 *
 * @module dsh-taskboard/host/store
 */
import { projectBoardCard, type BoardLedger } from '../shared/board-card.ts'
import { watch as fsWatch, type FSWatcher } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, stat } from 'node:fs/promises'
import { LedgerLockTimeoutError, withLedgerWriteLock } from './ledger-lock.ts'
import { applyHumanWaitingPatch } from '../shared/human-wait.ts'
import { basename, dirname, join } from 'node:path'
import {
  LEDGER_SCHEMA_VERSION,
  asBoardSettings,
  emptyLedger,
  isPlausibleTaskRecord,
  pruneExecutions,
  type TaskLedger,
  type TaskRecord,
} from '../shared/protocol.ts'
import type { StorageQueue } from './storage-queue.ts'
import { normalizeExternalSource, normalizeExternalSyncRecords } from '../shared/external.ts'

/** One committed ledger mutation, handed to change subscribers. */
export interface LedgerChange {
  /** Revision after the mutation. */
  revision: number
  /** The mutated tasks, if any (a comment purge may touch none). */
  tasks: readonly TaskRecord[]
  /** What kind of mutation this was (for SSE event naming later). */
  kind: 'task-created' | 'task-updated' | 'task-moved' | 'task-deleted' | 'comment-added' | 'execution-recorded' | 'settings-updated' | 'ledger-replaced' | 'external-sync-updated'
}

/** Options for {@link TaskStore}. */
export interface TaskStoreOptions {
  /** Absolute ledger file path. */
  file: string
  /** Optional queue shared with templates/assets and storage migration. */
  queue?: StorageQueue
}

/** Options for {@link TaskStore.watch}. */
export interface TaskStoreWatchOptions {
  /** Debounce window in ms for coalescing bursts of filesystem events (default 150). */
  debounceMs?: number
  /** Optional callback fired only when an external disk change actually updates memory. */
  onExternalChange?: (change: LedgerChange) => void
}

interface FileSignature {
  ino: number
  size: number
  mtimeMs: number
}

function sameSignature(a: FileSignature | undefined, b: FileSignature | undefined): boolean {
  return a !== undefined && b !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
}

async function statSignature(file: string): Promise<FileSignature | undefined> {
  try {
    const info = await stat(file)
    return { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function parseAndNormalizeLedger(raw: string): TaskLedger {
  const parsed = JSON.parse(raw) as TaskLedger
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
    || !Number.isSafeInteger(parsed.revision) || parsed.revision < 0 || !Array.isArray(parsed.tasks)
    || (parsed.schemaVersion !== undefined && parsed.schemaVersion !== LEDGER_SCHEMA_VERSION)) {
    throw new Error('invalid ledger structure or unsupported schema version')
  }
  // S11: never expose broken records to path-building layers. Refuse
  // the whole document: dropping entries would lose their image refs.
  const plausible: TaskRecord[] = []
  const ids = new Set<string>()
  for (const entry of parsed.tasks as unknown[]) {
    if (!isPlausibleTaskRecord(entry)) {
      throw new Error('ledger contains an invalid task record')
    }
    const task = entry as TaskRecord
    if (ids.has(task.id)) throw new Error('ledger contains duplicate task ids')
    ids.add(task.id)
    plausible.push(task)
  }
  const tasks = plausible
  // Migration from pre-claim-field ledgers: an agent-held in_progress
  // task carried its holder in updatedBy — backfill the explicit claim
  // fields so the hold survives user edits (updatedBy is audit-only).
  for (const task of tasks) {
    try { applyHumanWaitingPatch(task, task) } catch {
      delete task.waitingForHuman
      delete task.waitingReason
      console.warn('[dsh-taskboard] dropping invalid human-wait fields on load:', task.id)
    }
    if (task.external !== undefined) {
      const external = normalizeExternalSource(task.external)
      if (external === undefined) delete task.external
      else task.external = external
    }
    if (task.status === 'in_progress' && task.claimedBy === undefined
      && task.updatedBy?.kind === 'agent' && typeof task.updatedBy.sessionId === 'string') {
      task.claimedBy = task.updatedBy.sessionId
      task.claimedAt = task.updatedAt
    }
  }
  let settings = undefined
  if (parsed.settings !== undefined) {
    try {
      settings = asBoardSettings(parsed.settings)
    } catch {
      console.warn('[dsh-taskboard] dropping invalid board settings on load')
    }
  }
  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    revision: parsed.revision,
    tasks,
    ...(parsed.externalSync !== undefined ? { externalSync: normalizeExternalSyncRecords(parsed.externalSync) } : {}),
    ...(settings !== undefined ? { settings } : {}),
  }
}

function diffExternalTasks(previous: readonly TaskRecord[], next: readonly TaskRecord[]): TaskRecord[] {
  const prevById = new Map<string, string>()
  for (const task of previous) prevById.set(task.id, JSON.stringify(task))
  const changed: TaskRecord[] = []
  for (const task of next) {
    const prev = prevById.get(task.id)
    if (prev === undefined || prev !== JSON.stringify(task)) changed.push(task)
  }
  return changed
}

/**
 * The durable ledger. All mutations run through {@link mutate}, which:
 * validates the resulting document, bumps the global revision, persists
 * atomically (temp file + rename), and only then notifies subscribers.
 */
export class TaskStore {
  /** Stores from old and new plugin generations share one write lane per file. */
  private static readonly fileQueues = new Map<string, Promise<unknown>>()

  private file: string
  private readonly storageQueue?: StorageQueue
  private ledger: TaskLedger = emptyLedger()
  private readonly subscribers = new Set<(change: LedgerChange) => void>()
  private readonly externalListeners = new Set<(change: LedgerChange) => void>()
  private queue: Promise<unknown> = Promise.resolve()
  private loaded = false
  private loadPromise: Promise<void> | undefined
  private loadFailure?: Error
  private hasReadLedger = false
  private diskSignature?: FileSignature
  private failedSignature?: FileSignature
  private failedRetryAt = 0
  private watcher?: FSWatcher
  private watchTimer?: ReturnType<typeof setTimeout>
  private watchCount = 0
  private watchDebounceMs = 150

  /** @param options - file location. */
  constructor(options: TaskStoreOptions) {
    this.file = options.file
    this.storageQueue = options.queue
  }

  /** Current absolute ledger path. */
  location(): string { return this.file }

  /** A failed load keeps every reader/writer closed until repair and restart. */
  loadError(): string | undefined { return this.loadFailure?.message }

  private assertReadable(): void {
    if (this.loadFailure !== undefined) throw this.loadFailure
  }

  /** Only a successfully loaded ledger may authorize attachment deletion. */
  assetReferences(): string {
    this.assertReadable()
    if (!this.loaded) throw new Error('taskboard_ledger_unavailable: load the ledger before cleaning attachments')
    return JSON.stringify(this.ledger)
  }

  /** Persist the live in-memory ledger to another file without switching. */
  async writeCopy(file: string): Promise<void> {
    await this.load()
    await persistAtomic(file, JSON.stringify(this.ledger))
  }

  /** Re-read through the normalizer while holding the cross-instance write lock. */
  private async reload(): Promise<void> {
    this.loaded = false
    this.loadPromise = undefined
    await this.load()
  }

  /** Switch future writes after a prepared migration commits. */
  setLocation(file: string): void {
    this.file = file
    this.diskSignature = undefined
    this.failedSignature = undefined
    if (this.watchCount > 0) this.restartWatcher()
  }

  /** Serialize one operation with every TaskStore in this host for this file. */
  private inProcessWriteLane<T>(file: string, run: () => Promise<T>): Promise<T> {
    const previous = TaskStore.fileQueues.get(file) ?? Promise.resolve()
    const next = previous.then(run, run)
    TaskStore.fileQueues.set(file, next)
    void next.finally(() => {
      if (TaskStore.fileQueues.get(file) === next) TaskStore.fileQueues.delete(file)
    }).catch(() => { /* the caller receives the original rejection */ })
    return next
  }

  /** Load once; only a genuinely new ledger starts empty. Failures retain the original file. */
  load(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    if (this.loadPromise !== undefined) return this.loadPromise
    this.loadPromise = this.loadOnce()
    return this.loadPromise
  }

  /** Perform the single physical ledger read shared by all startup callers. */
  private async loadOnce(): Promise<void> {
    try {
      let raw: string
      let signature: FileSignature | undefined
      try {
        // Stat before reading: if an atomic replacement races with the read,
        // the old signature forces the next sync to examine the new file.
        try { signature = await statSignature(this.file) } catch {
          // A signature is only a cache hint; a readable ledger can still be
          // loaded, and an unknown signature forces a later disk sync.
          signature = undefined
        }
        raw = await readFile(this.file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        // Older versions renamed damaged ledgers away. A restart must not
        // mistake that missing live file for a new board and erase its images.
        let entries: string[] = []
        try { entries = await readdir(dirname(this.file)) } catch (scanError) {
          if ((scanError as NodeJS.ErrnoException).code !== 'ENOENT') throw scanError
        }
        const quarantined = entries.filter(name => name.startsWith(`${basename(this.file)}.corrupt-`))
        if (quarantined.length > 0) {
          throw new Error(`ledger is missing; recovery files: ${quarantined.map(name => join(dirname(this.file), name)).join(', ')}`)
        }
        if (this.hasReadLedger) throw new Error('previously loaded ledger is now missing')
        this.ledger = emptyLedger()
        this.diskSignature = undefined
        this.loaded = true
        return
      }
      this.ledger = parseAndNormalizeLedger(raw)
      this.diskSignature = signature
      this.hasReadLedger = true
      this.loaded = true
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.loadFailure = new Error(`taskboard_ledger_unavailable: cannot load ${this.file}: ${reason}. `
        + 'Original files retained; writes and attachment cleanup are blocked. '
        + 'Repair or restore the ledger at this path, then restart DSH.', { cause: error })
      console.warn('[dsh-taskboard] ledger load failed; recovery required:', this.loadFailure.message, error)
      throw this.loadFailure
    }
  }

  /**
   * The current snapshot — a deep-frozen clone. Mutating the returned value
   * throws (strict mode) instead of silently bypassing the revision/persist
   * path; internal state is never handed out.
   */
  snapshot(): TaskLedger {
    this.assertReadable()
    return deepFreeze(structuredClone(this.ledger))
  }

  /** Reading a setting must never copy task bodies, comments or execution histories. */
  settingsSnapshot(): TaskLedger['settings'] {
    this.assertReadable()
    return deepFreeze(structuredClone(this.ledger.settings))
  }

  /** Sample the last committed state without joining a blocked write queue. */
  queueSnapshot(now: number) {
    this.assertReadable()
    let depth = 0
    let dispatching = 0
    let ledgerRunning = 0
    let oldestQueuedAt: number | undefined
    for (const task of this.ledger.tasks) {
      // The execution gate counts the entire ledger, including team executions.
      for (const execution of task.executions) if (execution.outcome === 'running') ledgerRunning++
      if (task.teamProjection) continue
      const { queuedRunAt, queuedAt, dispatchingRunAt } = task.execution
      if (queuedRunAt !== undefined) {
        depth++
        if (queuedAt !== undefined && (oldestQueuedAt === undefined || queuedAt < oldestQueuedAt)) oldestQueuedAt = queuedAt
      }
      if (dispatchingRunAt !== undefined) dispatching++
    }
    return {
      depth, dispatching, ledgerRunning,
      ...(oldestQueuedAt === undefined ? {} : { oldestQueuedAt, oldestWaitMinutes: Math.max(0, Math.floor((now - oldestQueuedAt) / 60_000)) }),
    }
  }

  /** Project before cloning: do not copy execution histories/comments for the board. */
  boardSnapshot(): BoardLedger {
    this.assertReadable()
    const { schemaVersion, revision, settings, tasks } = this.ledger
    return deepFreeze(structuredClone({ schemaVersion, revision, settings, tasks: tasks.filter(t => !t.teamProjection).map(projectBoardCard) }))
  }

  /** Find a task by id (frozen clone; internal state is never handed out). */
  get(id: string): TaskRecord | undefined {
    this.assertReadable()
    const task = this.ledger.tasks.find(t => t.id === id)
    return task === undefined ? undefined : deepFreeze(structuredClone(task))
  }

  /** Subscribe to committed changes; returns the unsubscribe. */
  subscribe(fn: (change: LedgerChange) => void): () => void {
    this.subscribers.add(fn)
    return () => this.subscribers.delete(fn)
  }

  private notifyExternal(previous: TaskLedger): boolean {
    if (JSON.stringify(previous) === JSON.stringify(this.ledger)) return false
    const change: LedgerChange = {
      revision: this.ledger.revision,
      tasks: diffExternalTasks(previous.tasks, this.ledger.tasks),
      kind: 'ledger-replaced',
    }
    for (const fn of this.subscribers) {
      try { fn(change) } catch { /* subscriber errors never abort sync */ }
    }
    for (const fn of this.externalListeners) {
      try { fn(change) } catch { /* listener errors never abort sync */ }
    }
    return true
  }

  /**
   * Write a timestamped backup copy of the current ledger next to the live
   * file (import-replace safety, 0.4.0). Never throws the caller's flow —
   * a backup failure fails the import itself.
   * @returns the backup file path.
   */
  async backup(): Promise<string> {
    const run = async (): Promise<string> => {
      await this.load()
      const target = `${this.file}.backup-${Date.now()}`
      await persistAtomic(target, JSON.stringify(this.ledger, null, 2))
      return target
    }
    return this.storageQueue === undefined ? run() : this.storageQueue.run(run)
  }

  /**
   * Run one mutation inside the serial queue. The mutator works on a
   * structured clone; returning `undefined` aborts with no write.
   * @param kind - change kind for subscribers.
   * @param mutator - receives the cloned ledger; mutate tasks in place; return the touched tasks.
   */
  async mutate(
    kind: LedgerChange['kind'],
    mutator: (ledger: TaskLedger) => TaskRecord[] | undefined,
    options?: { jiraAcceptanceId?: string },
  ): Promise<{ ledger: TaskLedger; changed: readonly TaskRecord[] }> {
    const run = async (): Promise<{ ledger: TaskLedger; changed: readonly TaskRecord[] }> => {
      await this.load()
      const file = this.file
      return this.inProcessWriteLane(file, async () => withLedgerWriteLock(file, async () => {
        // A different TaskStore may have committed while this instance waited.
        // Reload under the lock: a cached-revision check before it leaves a
        // TOCTOU window in which two writers emit the same next revision.
        const previous = this.ledger
        const previousSignature = this.diskSignature
        await this.reload()
        if (!sameSignature(previousSignature, this.diskSignature)) this.notifyExternal(previous)
        const draft: TaskLedger = structuredClone(this.ledger)
        const changed = mutator(draft)
        if (changed === undefined) return { ledger: deepFreeze(structuredClone(this.ledger)), changed: [] }
        // A Jira acceptance reserves only its own card while the remote write
        // runs. Other cards remain writable, including from other host processes.
        for (const previousTask of this.ledger.tasks) {
          const reservation = previousTask.jiraAcceptance
          if (!reservation || reservation.id === options?.jiraAcceptanceId) continue
          const nextTask = draft.tasks.find(task => task.id === previousTask.id)
          if (JSON.stringify(nextTask) !== JSON.stringify(previousTask)) {
            throw new Error('Error: invalid_input: Jira acceptance is pending; check Jira before changing this task')
          }
        }
        for (const task of changed) pruneExecutions(task)
        draft.revision += 1
        await persistAtomic(file, JSON.stringify(draft))
        try { this.diskSignature = await statSignature(file) } catch {
          // The atomic write already committed; a failed optimization must not
          // turn it into a reported failure and invite a duplicate retry.
          this.diskSignature = undefined
        }
        this.failedSignature = undefined
        this.hasReadLedger = true
        this.ledger = draft
        const change: LedgerChange = { revision: draft.revision, tasks: changed, kind }
        for (const fn of this.subscribers) {
          try {
            fn(change)
          } catch { /* subscriber errors never abort the write */ }
        }
        return {
          ledger: deepFreeze(structuredClone(draft)),
          changed: changed.map(t => deepFreeze(structuredClone(t))),
        }
      }))
    }
    if (this.storageQueue !== undefined) return this.storageQueue.run(run)
    return (this.queue = this.queue.then(run, run)) as ReturnType<typeof run>
  }

  /**
   * Check whether another process replaced the ledger file on disk since our
   * last read/write; if so, reload under the cross-process lock and broadcast
   * a `ledger-replaced` change to SSE subscribers and external watchers.
   *
   * Self-writes record their post-rename stat signature inside `mutate()`, so
   * they short-circuit at `stat()` without locking, parsing, or double-broadcasting.
   */
  async syncFromDisk(): Promise<boolean> {
    this.assertReadable()
    if (!this.loaded) {
      await this.load()
      return false
    }
    let fastSig: FileSignature | undefined
    try { fastSig = await statSignature(this.file) } catch (error) {
      console.warn('[dsh-taskboard] unable to stat external ledger update:', error)
      if (this.watchCount > 0) this.scheduleWatchSync(1_000)
      return false
    }
    if (fastSig === undefined || sameSignature(fastSig, this.diskSignature)) return false
    if (sameSignature(fastSig, this.failedSignature) && Date.now() < this.failedRetryAt) return false

    const run = async (): Promise<boolean> => {
      this.assertReadable()
      const file = this.file
      try { return await this.inProcessWriteLane(file, async () => withLedgerWriteLock(file, async () => {
        const liveSig = await statSignature(file)
        if (liveSig === undefined || sameSignature(liveSig, this.diskSignature)) return false
        if (sameSignature(liveSig, this.failedSignature) && Date.now() < this.failedRetryAt) return false
        let nextLedger: TaskLedger
        try {
          const raw = await readFile(file, 'utf8')
          nextLedger = parseAndNormalizeLedger(raw)
        } catch (error) {
          console.warn('[dsh-taskboard] ignoring unreadable external ledger update:', error)
          this.failedSignature = liveSig
          this.failedRetryAt = Date.now() + 1_000
          if (this.watchCount > 0) this.scheduleWatchSync(1_000)
          return false
        }
        this.diskSignature = liveSig
        this.failedSignature = undefined
        const previous = this.ledger
        this.ledger = nextLedger
        this.hasReadLedger = true
        return this.notifyExternal(previous)
      }, { timeoutMs: 300 })) } catch (error) {
        if (!(error instanceof LedgerLockTimeoutError)) {
          console.warn('[dsh-taskboard] unable to sync external ledger update:', error)
        }
        // Retry even when no further filesystem event arrives.
        if (this.watchCount > 0) this.scheduleWatchSync(1_000)
        return false
      }
    }
    if (this.storageQueue !== undefined) return this.storageQueue.run(run)
    return (this.queue = this.queue.then(run, run)) as Promise<boolean>
  }

  /**
   * Watch the ledger's parent directory for atomic external updates and
   * automatically invoke {@link syncFromDisk} (debounced). Watching the parent
   * directory survives atomic `temp -> rename` inode replacements on macOS/Linux.
   */
  watch(options?: TaskStoreWatchOptions): () => void {
    const debounceMs = Math.max(20, options?.debounceMs ?? 150)
    if (options?.onExternalChange !== undefined) {
      this.externalListeners.add(options.onExternalChange)
    }
    this.watchCount += 1
    if (this.watchCount === 1) {
      this.watchDebounceMs = debounceMs
      this.restartWatcher()
    } else if (debounceMs < this.watchDebounceMs) {
      this.watchDebounceMs = debounceMs
    }
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (options?.onExternalChange !== undefined) {
        this.externalListeners.delete(options.onExternalChange)
      }
      this.watchCount = Math.max(0, this.watchCount - 1)
      if (this.watchCount === 0) this.stopWatcher()
    }
  }

  private stopWatcher(): void {
    if (this.watchTimer !== undefined) {
      clearTimeout(this.watchTimer)
      this.watchTimer = undefined
    }
    if (this.watcher !== undefined) {
      try { this.watcher.close() } catch { /* best effort */ }
      this.watcher = undefined
    }
  }

  private restartWatcher(): void {
    this.stopWatcher()
    const targetName = basename(this.file)
    const dir = dirname(this.file)
    try {
      const watcher = fsWatch(dir, { persistent: false }, (_eventType, filename) => {
        if (filename !== null && filename !== undefined && String(filename) !== targetName) return
        this.scheduleWatchSync(this.watchDebounceMs)
      })
      watcher.on('error', error => {
        console.warn('[dsh-taskboard] ledger directory watcher error:', error)
      })
      this.watcher = watcher
    } catch (error) {
      console.warn('[dsh-taskboard] unable to watch ledger directory; falling back to periodic sync:', error)
    }
  }

  private scheduleWatchSync(delay: number): void {
    if (this.watchTimer !== undefined) clearTimeout(this.watchTimer)
    this.watchTimer = setTimeout(() => {
      this.watchTimer = undefined
      void this.syncFromDisk().catch(error => {
        console.warn('[dsh-taskboard] external ledger watch sync failed:', error)
      })
    }, delay)
    this.watchTimer.unref?.()
  }

  /**
   * Run a read INSIDE the serial queue (R3): observes exactly the ledger
   * state after all previously enqueued mutations — immune to the
   * write-then-publish window around `mutate`'s persistence. Read-only: the
   * callback receives a frozen deep clone and nothing is written.
   */
  async read<T>(fn: (ledger: TaskLedger) => T): Promise<T> {
    const run = async (): Promise<T> => {
      await this.load()
      return fn(deepFreeze(structuredClone(this.ledger)))
    }
    if (this.storageQueue !== undefined) return this.storageQueue.run(run)
    return (this.queue = this.queue.then(run, run)) as Promise<T>
  }
}

/** Recursively freeze a plain-data value (defense in depth for handed-out snapshots). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    if (!Object.isFrozen(value)) Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/**
 * Atomic file persist: write temp, fsync, then rename over the target (S10:
 * without the sync, a power loss after rename can leave a zero-length file —
 * the next load would refuse the damaged ledger).
 */
async function persistAtomic(file: string, contents: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = join(dirname(file), `.${Math.random().toString(36).slice(2)}.tmp`)
  const fh = await open(temp, 'w')
  try {
    await fh.writeFile(contents, 'utf8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  await rename(temp, file)
}
