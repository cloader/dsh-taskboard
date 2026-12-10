/**
 * Reporting a finished card back to Jira.
 *
 * When a person accepts a card, the Jira issue behind it should end the
 * same way: the workflow transition that matches the column, and a comment
 * carrying the execution report. The order matters — the comment goes
 * first, so a transition that rejects the issue (a missing required
 * screen field) does not leave the report nowhere.
 *
 * @module xmsme-taskboard/host/jira-complete
 */
import type { JiraClient } from './jira-client.ts'
import type { JiraTransition } from '../shared/jira.ts'

/** The board column → Jira transition names, for one project mapping. */
export type JiraColumnTransitions = {
  /** The transition to apply when the card enters the review column. */
  inReview?: string
  /** The transition to apply when the card is accepted. */
  done?: string
}

/** The board column → Jira transition names, keyed by board workspace. */
export type JiraTransitionMap = Record<string, JiraColumnTransitions>

/** The execution report the card carries. */
export type CardReport = {
  summary: string
  changedFiles: string[]
  checks: string[]
  artifacts: string[]
  risk: string
}

/** The outcome of one completion report. */
export type JiraCompleteOutcome = {
  ok: boolean
  /** The transition that was applied, when one was. */
  transition?: string
  /** The failure reason, when the report did not succeed. */
  error?: string
}

/** What the completion service needs. */
export interface JiraCompleteDeps {
  /** The connected client, or undefined when no site is connected. */
  client: () => Promise<JiraClient | undefined>
  /** The column → transition names, keyed by board workspace. */
  transitions: () => JiraTransitionMap
}

/**
 * The comment that reports a finished card.
 *
 * It carries the execution report, so a reader of the issue sees what was
 * done, which files changed, how it was verified and what is still open —
 * without opening the board. The card's title is always there, so the
 * comment still means something when the card carries no report.
 */
export function completionComment(input: { title?: string; report?: CardReport; prUrl?: string }): string {
  const lines: string[] = []
  if (input.title !== undefined && input.title.length > 0) {
    lines.push(`完成任务：${input.title}`)
  }
  if (input.prUrl !== undefined && input.prUrl.length > 0) {
    lines.push(`变更已提交：${input.prUrl}`)
  }
  const report = input.report
  if (report !== undefined) {
    lines.push('', `完成摘要：${report.summary}`)
    if (report.changedFiles.length > 0) {
      lines.push('', `改动文件（${report.changedFiles.length}）：`, ...report.changedFiles.map(file => `- ${file}`))
    }
    if (report.checks.length > 0) {
      lines.push('', '自验：', ...report.checks.map(check => `- ${check}`))
    }
    if (report.artifacts.length > 0) {
      lines.push('', '产物：', ...report.artifacts.map(artifact => `- ${artifact}`))
    }
    if (report.risk.length > 0) {
      lines.push('', `剩余风险：${report.risk}`)
    }
  }
  return lines.join('\n')
}

/**
 * Apply the transition a column maps to.
 *
 * The transition is matched by name against the ones the issue offers
 * right now: a transition id is site-specific, while a name is what a
 * person recognizes in the mapping table.
 */
export async function applyTransitionByName(
  client: JiraClient,
  key: string,
  name: string
): Promise<{ applied: string } | { error: string }> {
  const transitions: JiraTransition[] = await client.listTransitions(key)
  const wanted = name.trim().toLowerCase()
  const match = transitions.find(
    transition => transition.name.trim().toLowerCase() === wanted || transition.to.name.trim().toLowerCase() === wanted
  )
  if (match === undefined) {
    return {
      error: `Jira does not offer the transition "${name}" on ${key}; available: ${
        transitions.map(transition => `${transition.name} → ${transition.to.name}`).join(', ') || 'none'
      }`
    }
  }
  await client.transition(key, match.id)
  return { applied: match.name }
}

/**
 * Report an accepted card back to Jira.
 *
 * The comment goes first and the transition second: a comment that fails
 * means the report was never recorded, and the status should not claim
 * otherwise. A transition that fails leaves the comment in place, which is
 * the honest outcome — the work is documented, the status did not move.
 */
export async function completeJiraIssue(
  deps: JiraCompleteDeps,
  input: { key: string; workspaceId: string; comment: string; column: 'inReview' | 'done' }
): Promise<JiraCompleteOutcome> {
  const client = await deps.client()
  if (client === undefined) {
    return { ok: false, error: 'Jira is not connected' }
  }
  const mapping = deps.transitions()[input.workspaceId]
  const transitionName = mapping?.[input.column]
  if (transitionName === undefined || transitionName.length === 0) {
    // No mapping means the board's column says nothing about Jira's
    // workflow; the comment still records the work.
    try {
      await client.addComment(input.key, input.comment)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    return { ok: true }
  }
  try {
    await client.addComment(input.key, input.comment)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  const applied = await applyTransitionByName(client, input.key, transitionName)
  if ('error' in applied) {
    return { ok: false, error: applied.error }
  }
  return { ok: true, transition: applied.applied }
}
