/**
 * Reverse synchronization: a Jira status may move a board card.
 *
 * The board is the place where work is planned and accepted, so a Jira
 * status does not override a card that a person already moved. It only
 * applies where the board is silent: a card being worked on may follow its
 * issue into review. A human must always accept the card.
 *
 * The mapping is by transition name, the same names the board's own
 * write-back uses, so a deployment configures one table and both
 * directions agree.
 *
 * @module xmsme-taskboard/host/jira-reverse
 */
import type { TaskStatus } from '../shared/protocol.ts'
import type { JiraColumnTransitions } from './jira-complete.ts'

/** The board column a Jira status maps to. */
export type JiraColumn = 'inReview' | 'done'

/**
 * The board column a card should move to, given its issue's status.
 *
 * The status is matched against the transition names of the mapping, so the
 * board column follows the workflow the deployment actually configured.
 * An unmapped status leaves the card alone.
 */
export function jiraColumnFor(
  transitions: JiraColumnTransitions | undefined,
  statusName: string,
  statusCategoryKey: string
): JiraColumn | undefined {
  if (transitions === undefined) return undefined
  const wanted = statusName.trim().toLowerCase()
  if (transitions.done !== undefined && transitions.done.trim().toLowerCase() === wanted) return 'done'
  if (transitions.inReview !== undefined && transitions.inReview.trim().toLowerCase() === wanted) return 'inReview'
  // A closed issue belongs in the done column even when the workflow calls
  // that status something the mapping never named: the work is finished
  // either way, and the board's own done column is where finished work
  // lives.
  if (statusCategoryKey === 'done' && transitions.done !== undefined) return 'done'
  return undefined
}

/**
 * The board status a card may move to.
 *
 * Only the positions the board's state machine allows are offered: a card
 * may not jump backwards. Jira never completes a card; acceptance remains
 * a human action in the board.
 */
export function boardStatusFor(column: JiraColumn, current: TaskStatus): TaskStatus | undefined {
  if (column === 'done') {
    // Jira status changes never grant human acceptance.
    return undefined
  }
  // A card that is being worked on may go to review; a card that still
  // waits in the queue may not, because the board's own path to review
  // runs through an execution.
  return current === 'in_progress' ? 'in_review' : undefined
}
