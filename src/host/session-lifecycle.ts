import type { AgentsFace } from './execution.ts'
import type { TaskStore } from './store.ts'
import { isSpentOneShot, type TaskRecord } from '../shared/protocol.ts'

type Handle = Awaited<ReturnType<AgentsFace['create']>>

/** A DSH registry lookup is not ownership. Keep only handles created/resumed
 * by this plugin, even after an execution settles. The owner must dispose
 * them on workspace/session-stop, before DSH acquires deletion write locks. */
export class OwnedSessionHandles {
  private readonly handles = new Map<string, Handle>()
  private readonly starting = new Map<string, Promise<Handle>>()
  private readonly stopping = new Map<string, Promise<void>>()

  start(id: string, create: () => Promise<Handle>): Promise<Handle> {
    if (this.stopping.has(id) || this.starting.has(id)) return Promise.reject(new Error('session is stopping or starting'))
    const pending = Promise.resolve().then(create).then(raw => {
      let disposing: Promise<void> | undefined
      const handle: Handle = {
        ...raw,
        dispose: () => disposing ??= Promise.resolve().then(() => raw.dispose()).then(() => {
          if (this.handles.get(id) === handle) this.handles.delete(id)
        }).catch(error => { disposing = undefined; throw error }),
      }
      if (!raw.borrowed) this.handles.set(id, handle)
      return handle
    }).finally(() => { if (this.starting.get(id) === pending) this.starting.delete(id) })
    this.starting.set(id, pending)
    return pending
  }

  isStopping(id: string): boolean { return this.stopping.has(id) }

  private releaseOne(id: string): Promise<void> {
    const existing = this.stopping.get(id)
    if (existing) return existing
    const release = Promise.resolve().then(async () => {
      await this.starting.get(id)?.catch(() => undefined)
      await this.handles.get(id)?.dispose()
    }).finally(() => { if (this.stopping.get(id) === release) this.stopping.delete(id) })
    this.stopping.set(id, release)
    return release
  }

  async release(ids: readonly string[]): Promise<void> {
    const results = await Promise.allSettled([...new Set(ids)].map(id => this.releaseOne(id)))
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(r => r.reason), 'Taskboard session release failed')
  }
}

/** DSH alpha.2 uses sessionIds (deletion may include descendants); old
 * hosts use sessionId for archive-only stops. Only the new array contract
 * requires releasing the owned writer. Never infer deletion from a stop. */
export function deletionSessionIds(request: unknown): string[] {
  const ids = (request as { sessionIds?: unknown } | undefined)?.sessionIds
  return Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))] : []
}

/** Keep the task and its evidence; only invalidate confirmed-deleted session
 * references. Audit IDs/comments/reports remain intact. No acceptance, Jira
 * transition, archive, worktree cleanup or task deletion is implied. */
export async function detachDeletedSessions(store: TaskStore, ids: readonly string[], now: () => number): Promise<void> {
  if (!ids.length) return
  const deleted = new Set(ids)
  const detach = (tasks: TaskRecord[]): TaskRecord[] | undefined => {
    const touched: TaskRecord[] = []
    for (const task of tasks) {
      const references = new Set<string>()
      const record = (id: string | undefined) => { if (id !== undefined && deleted.has(id)) references.add(id) }
      for (const e of task.executions) record(e.sessionId)
      for (const c of task.comments) record(c.threadId)
      if (task.createdBy.kind === 'agent') record(task.createdBy.sessionId)
      if (task.updatedBy.kind === 'agent') record(task.updatedBy.sessionId)
      record(task.claimedBy)
      record(task.execution.autoReuseSessionId)
      record(task.execution.reuseSessionId)
      if (!references.size) continue
      const previous = new Set(task.deletedSessionIds)
      let changed = false
      for (const id of references) if (!previous.has(id)) { previous.add(id); changed = true }
      // An ordinary stop may have already settled an active run. The fallback
      // below handles cold/externally managed records without rewriting success.
      const time = now()
      let cancelled = false
      for (const execution of task.executions) {
        if (execution.outcome !== 'running' || !execution.sessionId || !deleted.has(execution.sessionId)) continue
        execution.outcome = 'cancelled'
        execution.endedAt = time
        execution.error = 'DSH session permanently deleted'
        cancelled = changed = true
      }
      if (cancelled && isSpentOneShot(task.execution)) {
        task.execution.mode = 'claim'
        delete task.execution.runAt
        delete task.execution.nextRunAt
      }
      if (task.claimedBy !== undefined && deleted.has(task.claimedBy)) {
        delete task.claimedBy
        delete task.claimedAt
        if (task.status === 'in_progress') task.status = 'todo'
        changed = true
      }
      if (task.execution.autoReuseSessionId !== undefined && deleted.has(task.execution.autoReuseSessionId)) {
        delete task.execution.autoReuseSessionId
        delete task.execution.autoReuseSessionKey
        changed = true
      }
      if (task.execution.reuseSessionId !== undefined && deleted.has(task.execution.reuseSessionId)) {
        delete task.execution.reuseSessionId
        changed = true
      }
      if (!changed) continue
      task.deletedSessionIds = [...previous]
      task.version += 1
      task.updatedAt = time
      touched.push(task)
    }
    return touched.length ? touched : undefined
  }
  // Ordinary cards can share one atomic write. A pending Jira reservation
  // belongs to one card; detach its dead links without changing its reserved
  // acceptance state, using the same reservation fence as its own writer.
  await store.mutate('execution-recorded', ledger => detach(ledger.tasks.filter(t => !t.jiraAcceptance)))
  for (const task of store.snapshot().tasks) {
    const reservation = task.jiraAcceptance
    if (!reservation) continue
    await store.mutate('execution-recorded', ledger => detach(ledger.tasks.filter(t =>
      t.id === task.id && (!t.jiraAcceptance || t.jiraAcceptance.id === reservation.id))), { jiraAcceptanceId: reservation.id })
  }
}
