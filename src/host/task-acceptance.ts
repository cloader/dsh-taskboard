import { randomUUID } from 'node:crypto'
import { acceptArchiveOnMove, canTransition, syncClaim, type Actor, type TaskRecord } from '../shared/protocol.ts'
import type { AcceptanceTarget } from '../shared/jira-link.ts'
import type { TaskStore } from './store.ts'

export interface TaskAcceptanceDeps {
  store: TaskStore
  now: () => number
  onTaskAccepted: (task: TaskRecord, signal: AbortSignal) => Promise<string | undefined>
}

/**
 * Move a task to done/archived after writing it back to Jira.
 *
 * Reserves the card while Jira runs. A failure leaves the card in place with
 * the reservation error so a person can inspect Jira and confirm the move.
 */
export async function moveTaskWithJiraAcceptance(
  deps: TaskAcceptanceDeps,
  taskId: string,
  ifVersion: number,
  to: AcceptanceTarget,
  actor: Actor = { kind: 'user' },
): Promise<TaskRecord> {
  const reservationId = randomUUID()
  let reserved: TaskRecord | undefined
  await deps.store.mutate('task-updated', ledger => {
    const index = ledger.tasks.findIndex(t => t.id === taskId)
    if (index < 0 || ledger.tasks[index]!.trashedAt !== undefined) throw new Error('Error: not_found: no such task')
    const current = ledger.tasks[index]!
    if (current.version !== ifVersion) throw new Error(`Error: version_conflict: stale version ${ifVersion} (current ${current.version})`)
    if (!canTransition(current.status, to)) throw new Error(`Error: invalid_transition: illegal transition ${current.status} → ${to}`)
    if (current.jiraAcceptance) throw new Error('Error: invalid_input: check Jira and clear the previous acceptance warning first')
    reserved = structuredClone(current)
    reserved.jiraAcceptance = { id: reservationId, startedAt: deps.now(), target: to }
    reserved.version += 1
    reserved.updatedAt = deps.now()
    ledger.tasks[index] = reserved
    return [reserved]
  })
  let rejection: string | undefined
  try { rejection = await deps.onTaskAccepted(reserved!, AbortSignal.timeout(30_000)) }
  catch (error) { rejection = error instanceof Error ? error.message : String(error) }
  if (rejection !== undefined) {
    await deps.store.mutate('task-updated', ledger => {
      const current = ledger.tasks.find(t => t.id === taskId)
      if (current === undefined || current.jiraAcceptance?.id !== reservationId) throw new Error('Error: version_conflict: Jira acceptance reservation changed')
      const failed = structuredClone(current)
      failed.jiraAcceptance!.error = rejection!.slice(0, 1000)
      failed.version += 1
      failed.updatedAt = deps.now()
      ledger.tasks[ledger.tasks.indexOf(current)] = failed
      return [failed]
    }, { jiraAcceptanceId: reservationId })
    throw new Error(`Error: jira_write_failed: ${rejection}. Check Jira before clearing the warning and retrying.`)
  }
  let completed: TaskRecord | undefined
  await deps.store.mutate('task-moved', ledger => {
    const current = ledger.tasks.find(t => t.id === taskId)
    if (current === undefined || current.jiraAcceptance?.id !== reservationId || !canTransition(current.status, to)) {
      throw new Error('Error: version_conflict: Jira acceptance reservation changed')
    }
    completed = structuredClone(current)
    delete completed.jiraAcceptance
    completed.status = to
    acceptArchiveOnMove(completed, current.status, to, deps.now())
    completed.version += 1
    completed.updatedAt = deps.now()
    completed.updatedBy = actor
    syncClaim(completed, to, deps.now())
    ledger.tasks[ledger.tasks.indexOf(current)] = completed
    return [completed]
  }, { jiraAcceptanceId: reservationId })
  return completed!
}
