/**
 * The reverse sync service: a Jira status may move a board card.
 *
 * The board owns the work, so this is deliberately conservative. A card
 * that a person already moved keeps its column; only a card that is still
 * waiting in the queue follows its issue. The completion column is never
 * entered from here — the board's acceptance gate belongs to a human, and
 * a Jira status must not bypass it.
 *
 * @module xmsme-taskboard/host/jira-reverse-sync
 */
import type { TaskRecord, TaskStatus } from '../shared/protocol.ts'
import { canTransition, syncClaim } from '../shared/protocol.ts'
import type { JiraClient } from './jira-client.ts'
import { boardStatusFor, jiraColumnFor, type JiraColumn } from './jira-reverse.ts'
import type { JiraTransitionMap } from './jira-complete.ts'
import { jiraIssueBelongsToSite, taskJiraIssue } from '../shared/jira-link.ts'

/** What the reverse sync needs from the board. */
export interface JiraReverseSyncDeps {
  /** The connected client, or undefined when no site is connected. */
  client: () => Promise<JiraClient | undefined>
  /** The column → transition names, keyed by board workspace. */
  transitions: () => JiraTransitionMap
  /** The cards that carry a Jira issue. */
  candidates: () => TaskRecord[]
  /** Move a card to a column. */
  move: (taskId: string, to: TaskStatus, expectedVersion: number) => Promise<void>
  /** The current time. */
  now: () => number
}

/** The outcome of one reverse sync pass. */
export type JiraReverseOutcome = {
  /** The cards that moved. */
  moved: Array<{ taskId: string; key: string; from: TaskStatus; to: TaskStatus }>
  /** The failures, with the card they belong to. */
  failures: Array<{ taskId: string; key: string; error: string }>
}

/**
 * Move the cards whose Jira issue moved on.
 *
 * The read happens outside the ledger's lock: a Jira round trip must not
 * hold the write lock, and the write-back is a single mutation per card.
 */
export async function syncJiraStatuses(deps: JiraReverseSyncDeps): Promise<JiraReverseOutcome> {
  const outcome: JiraReverseOutcome = { moved: [], failures: [] }
  const client = await deps.client()
  if (client === undefined) throw new Error('Jira is not connected')
  const transitions = deps.transitions()
  for (const task of deps.candidates()) {
    const linked = taskJiraIssue(task)
    if (linked === undefined) continue
    const key = linked.key
    if (!jiraIssueBelongsToSite(client.siteUrl, linked)) {
      outcome.failures.push({ taskId: task.id, key, error: 'The linked issue belongs to a different Jira site.' })
      continue
    }
    const mapping = transitions[task.workspaceId]
    if (mapping === undefined) continue
    let column: JiraColumn | undefined
    try {
      const issue = await client.getIssue(key)
      if (issue === undefined) continue
      column = jiraColumnFor(mapping, issue.status.name, issue.status.categoryKey)
    } catch (error) {
      outcome.failures.push({ taskId: task.id, key, error: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (column === undefined) continue
    const to = boardStatusFor(column, task.status)
    if (to === undefined) continue
    if (!canTransition(task.status, to)) continue
    try {
      await deps.move(task.id, to, task.version)
      outcome.moved.push({ taskId: task.id, key, from: task.status, to })
    } catch (error) {
      outcome.failures.push({ taskId: task.id, key, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return outcome
}

/**
 * Move a card to a column, releasing any claim.
 *
 * The move is a plain board move: the card's version and timestamps move
 * with it, and a card that leaves `in_progress` releases its holder.
 */
export function jiraReverseMove(task: TaskRecord, to: TaskStatus, now: number): TaskRecord {
  const next = structuredClone(task)
  next.status = to
  next.version = task.version + 1
  next.updatedAt = now
  next.updatedBy = { kind: 'user' }
  syncClaim(next, to, now)
  return next
}
