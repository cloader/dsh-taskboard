/**
 * Read-only card projection. Never use it as a durable TaskRecord or as an
 * editing/backup payload. Derived values are calculated from the full task
 * on the host, so hiding history cannot change card behavior.
 */
import { isArchivedAccepted, taskSessionId, type TaskRecord, type TaskLedger, type ExecutionRecord, type ExecutionConfig } from './protocol.ts'
import { humanWaiting, type HumanWaiting } from './human-wait.ts'

export type BoardCard = Pick<TaskRecord, 'id' | 'title' | 'workspaceId' | 'urgency' | 'status' | 'blocked' | 'blockedBy' | 'version' | 'createdAt' | 'updatedAt' | 'model' | 'permission' | 'trashedAt'> & {
  card: true
  teamMirror?: true
  execution: Pick<ExecutionConfig, 'mode' | 'nextRunAt' | 'queuedRunAt' | 'runAt' | 'queuedAt' | 'dispatchingRunAt'>
  archivedAccepted: boolean
  human: HumanWaiting
  sessionId?: string
  running: boolean
  lastActivityAt?: number
  lastOutcome?: ExecutionRecord['outcome']
  commentCount: number
  checklist?: { done: number; total: number }
  report?: { summary: string; fileCount: number; firstFile?: string; checkCount: number }
  gitFileCount?: number
  external?: { provider: string; providerName?: string; item: { type: string; id: string }; hasConflicts: boolean }
  jiraKey?: string
  jiraAcceptancePending: boolean
}
/** Full records remain accepted by the view for older hosts. */
export type BoardTask = BoardCard | TaskRecord
export type BoardLedger = Pick<TaskLedger, 'schemaVersion' | 'revision' | 'settings'> & { tasks: BoardTask[] }

export function toBoardCard(task: BoardTask): BoardCard {
  return 'card' in task ? task : projectBoardCard(task)
}

/** Project a durable record even if imported data carries unknown properties. */
export function projectBoardCard(task: TaskRecord): BoardCard {
  const last = task.executions.at(-1)
  const running = task.executions.filter(ex => ex.outcome === 'running')
  const activity = Math.max(...running.map(ex => ex.lastActivityAt ?? task.claimedAt ?? -Infinity))
  const report = last?.report
  const e = task.execution
  return {
    card: true,
    ...(task.teamLink ? { teamMirror: true as const } : {}),
    id: task.id, title: task.title, workspaceId: task.workspaceId, urgency: task.urgency,
    status: task.status, blocked: task.blocked, blockedBy: task.blockedBy, version: task.version,
    createdAt: task.createdAt, updatedAt: task.updatedAt, model: task.model, permission: task.permission,
    trashedAt: task.trashedAt,
    execution: { mode: e.mode, nextRunAt: e.nextRunAt, queuedRunAt: e.queuedRunAt, runAt: e.runAt, queuedAt: e.queuedAt, dispatchingRunAt: e.dispatchingRunAt },
    archivedAccepted: isArchivedAccepted(task),
    human: humanWaiting(task),
    sessionId: taskSessionId(task),
    running: running.length > 0,
    lastActivityAt: Number.isFinite(activity) ? activity : undefined,
    lastOutcome: last?.outcome,
    commentCount: task.comments.length,
    checklist: task.checklist?.length ? { done: task.checklist.filter(i => i.checked).length, total: task.checklist.length } : undefined,
    report: report === undefined ? undefined : {
      // Only a bounded preview goes on the card; the complete report is in detail.
      summary: Array.from(report.summary).slice(0, 200).join(''),
      fileCount: report.changedFiles.length,
      firstFile: report.changedFiles[0]?.split(/[\\/]/).pop(),
      checkCount: report.checks.length,
    },
    gitFileCount: last?.changedFiles,
    external: task.external === undefined ? undefined : {
      provider: task.external.provider, providerName: task.external.providerName,
      item: { type: task.external.item.type, id: task.external.item.id },
      hasConflicts: task.external.conflicts.length > 0,
    },
    jiraKey: task.jira?.key,
    jiraAcceptancePending: task.jiraAcceptance !== undefined,
  }
}
export function boardHumanWaiting(task: BoardTask): HumanWaiting {
  return 'card' in task ? task.human : humanWaiting(task)
}
