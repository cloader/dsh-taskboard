import { acceptArchiveOnMove, syncClaim, taskSessionId, type TaskRecord, type TaskStatus } from '../shared/protocol.ts'
import { taskJiraIssue } from '../shared/jira-link.ts'
import { moveTaskWithJiraAcceptance } from './task-acceptance.ts'
import type { TaskStore } from './store.ts'

const ARCHIVEABLE_STATUSES: readonly TaskStatus[] = ['in_review', 'done', 'canceled']

export interface SessionArchiveDeps {
  store: TaskStore
  now: () => number
  onTaskAccepted?: (task: TaskRecord, signal: AbortSignal) => Promise<string | undefined>
  onError?: (error: unknown, taskId: string) => void
}

/**
 * Archive the task(s) whose current conversation is the archived session.
 * Only in_review/done/canceled tasks move; in_review becomes accepted and
 * done keeps its acceptance via the archive marker comment.
 */
export async function archiveTasksForArchivedSession(sessionId: string, deps: SessionArchiveDeps): Promise<void> {
  const candidates = deps.store.snapshot().tasks.filter(task => eligible(task, sessionId))
  for (const candidate of candidates) {
    try {
      await archiveTask(candidate.id, sessionId, deps)
    } catch (error) {
      deps.onError?.(error, candidate.id)
    }
  }
}

async function archiveTask(taskId: string, sessionId: string, deps: SessionArchiveDeps): Promise<void> {
  const task = deps.store.get(taskId)
  if (task === undefined || !eligible(task, sessionId)) return
  if (task.status === 'in_review' && deps.onTaskAccepted !== undefined && taskJiraIssue(task)) {
    await moveTaskWithJiraAcceptance({
      store: deps.store,
      now: deps.now,
      onTaskAccepted: deps.onTaskAccepted,
    }, task.id, task.version, 'archived', { kind: 'system' })
    return
  }
  await deps.store.mutate('task-moved', ledger => {
    const current = ledger.tasks.find(t => t.id === taskId)
    if (current === undefined || !eligible(current, sessionId)) return undefined
    const next = structuredClone(current)
    next.status = 'archived'
    next.version += 1
    next.updatedAt = deps.now()
    next.updatedBy = { kind: 'system' }
    acceptArchiveOnMove(next, current.status, 'archived', deps.now())
    syncClaim(next, 'archived', deps.now())
    ledger.tasks[ledger.tasks.indexOf(current)] = next
    return [next]
  })
}

function eligible(task: TaskRecord, sessionId: string): boolean {
  return !(task.teamLink && task.status === 'in_review') && task.trashedAt === undefined
    && ARCHIVEABLE_STATUSES.includes(task.status)
    && taskSessionId(task) === sessionId
}
