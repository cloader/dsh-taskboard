/**
 * The link between a board card and the Jira issue it owns.
 *
 * The card created the issue, so the card owns it: the write-back path
 * may transition it and comment on it. That is the opposite direction from
 * the external-sync provenance, where Jira owns the issue and the board
 * mirrors it.
 *
 * @module xmsme-taskboard/shared/jira-link
 */

/** The Jira issue a card owns. */
export type JiraLink = {
  /** The issue key, e.g. ENG-123. */
  key: string
  /** The issue's browse URL. */
  url: string
  /** When the issue was created (epoch ms). */
  createdAt: number
  /**
   * The failure of the last write-back, when one failed.
   *
   * Kept on the card so the board can show that Jira did not confirm a
   * change, rather than the card claiming a completion that Jira never
   * received.
   */
  error?: string
  /** When the failure was recorded (epoch ms). */
  errorAt?: number
}

/** The card's Jira link, when it has one. */
export function jiraLinkOf(value: unknown): JiraLink | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.key !== 'string' || !record.key) return undefined
  if (typeof record.url !== 'string') return undefined
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) return undefined
  return {
    key: record.key,
    url: record.url,
    createdAt: record.createdAt,
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
    ...(typeof record.errorAt === 'number' && Number.isFinite(record.errorAt) ? { errorAt: record.errorAt } : {})
  }
}
