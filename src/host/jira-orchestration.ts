/**
 * The Jira orchestration the board runs around a card's lifecycle.
 *
 * Two moments matter: the card was created (so it may need an issue behind
 * it), and the card was accepted (so the issue should end the same way).
 * Both are driven from here, so the GUI route and the agent tool share one
 * implementation.
 *
 * @module xmsme-taskboard/host/jira-orchestration
 */
import { completeJiraIssue, completionComment, type CardReport, type JiraTransitionMap } from './jira-complete.ts'
import { createIssueForCard, type JiraTargets, type JiraWritebackDeps } from './jira-writeback.ts'
import type { JiraClient } from './jira-client.ts'
import type { TaskRecord } from '../shared/protocol.ts'
import { jiraIssueBelongsToSite, taskJiraIssue } from '../shared/jira-link.ts'

/** What the orchestration needs from the board. */
export interface JiraOrchestrationDeps extends JiraWritebackDeps {
  /** The column → transition names, keyed by board workspace. */
  transitions: () => JiraTransitionMap
  /** The current time. */
  now: () => number
  /** Read a card. */
  read: (taskId: string) => TaskRecord | undefined
  /** The PR/MR URL of the card's latest execution, when it has one. */
  prUrl?: (task: TaskRecord) => string | undefined
}

/** The board task shape the mapping reads. */
function boardTaskOf(task: TaskRecord): {
  id: string
  title: string
  description: string
  prompt: string
  urgency: string
  status: string
  checklist?: Array<{ text: string; checked: boolean; note?: string }>
  images?: string[]
  workspaceId: string
} {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    prompt: task.prompt,
    urgency: task.urgency,
    status: task.status,
    ...(task.checklist !== undefined
      ? { checklist: task.checklist.map(item => ({ text: item.text, checked: item.checked, ...(item.note === undefined ? {} : { note: item.note }) })) }
      : {}),
    images: imageRefsOf(task),
    workspaceId: task.workspaceId
  }
}

/** The board's local image references in a card's text. */
function imageRefsOf(task: TaskRecord): string[] {
  const refs: string[] = []
  const pattern = /!\[[^\]]*\]\(([^)\s]+)\)/g
  for (const text of [task.description, task.prompt, ...task.comments.map(comment => comment.body)]) {
    let match = pattern.exec(text)
    while (match !== null) {
      refs.push(match[1]!)
      match = pattern.exec(text)
    }
  }
  return refs
}

/**
 * Create the Jira issue of a freshly created card.
 *
 * The card is already on the board, so a Jira failure does not undo the
 * creation: the card stays usable and carries the reason.
 */
export async function onCardCreated(deps: JiraOrchestrationDeps, taskId: string): Promise<void> {
  const task = deps.read(taskId)
  if (task === undefined) return
  // A card that came FROM Jira already has its issue; it must not get a second.
  if (task.jira?.key || task.external?.provider === 'jira') return
  await createIssueForCard(deps, boardTaskOf(task))
}

/**
 * Report an accepted card back to Jira.
 *
 * The trigger is the human acceptance of the card, because that is the
 * moment the work is genuinely done. The report runs BEFORE the card is
 * marked done: an issue that could not be closed or commented on is still
 * open, and a card may not claim otherwise. The failure reason is
 * returned so the caller can keep the card in review.
 */
export async function onCardAccepted(deps: JiraOrchestrationDeps, taskId: string, signal?: AbortSignal, acceptedTask?: TaskRecord): Promise<string | undefined> {
  const task = acceptedTask ?? deps.read(taskId)
  if (task === undefined) return undefined
  const issue = taskJiraIssue(task)
  // A card without a Jira issue has nothing to report to; it is a board
  // card that was never linked, not a failure.
  if (issue === undefined) return undefined
  const report = latestReportOf(task)
  const prUrl = deps.prUrl?.(task)
  const comment = completionComment({
    title: task.title,
    ...(report === undefined ? {} : { report }),
    ...(prUrl === undefined ? {} : { prUrl })
  })
  const client = await deps.client()
  signal?.throwIfAborted()
  if (client === undefined) return 'Jira is not connected'
  if (!jiraIssueBelongsToSite(client.siteUrl, issue)) return 'The linked issue belongs to a different Jira site.'
  const outcome = await completeJiraIssue(
    { client: async () => client, transitions: deps.transitions },
    { key: issue.key, workspaceId: task.workspaceId, comment, column: 'done', signal }
  )
  if (outcome.ok) return undefined
  return outcome.error ?? 'Jira did not confirm the change'
}

/** The card's latest execution report. */
function latestReportOf(task: TaskRecord): CardReport | undefined {
  for (let index = task.executions.length - 1; index >= 0; index -= 1) {
    const report = task.executions[index]?.report
    if (report !== undefined) {
      return {
        summary: report.summary,
        changedFiles: [...report.changedFiles],
        checks: [...report.checks],
        artifacts: [...report.artifacts],
        risk: report.risk
      }
    }
  }
  return undefined
}

export type { JiraClient, JiraTargets }
