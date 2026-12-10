/**
 * The Jira write-back service: creating an issue for a new card, and
 * reporting a finished one.
 *
 * The two-phase shape is forced by the ledger: `TaskStore.mutate()` holds
 * the ledger file's write lock, and a network call inside it would hold
 * that lock for the length of a round trip to Jira. So the network work
 * happens outside the lock, and only the resulting key is written back
 * inside it.
 *
 * @module xmsme-taskboard/host/jira-writeback
 */
import type { JiraClient } from './jira-client.ts'
import { createJiraIssueForTask, imageFileName, type BoardImage, type BoardTask } from './jira-mapping.ts'

/** The Jira project a board workspace creates issues in. */
export type JiraProjectTarget = {
  /** The Jira project id or key. */
  projectId: string
  /** The Jira issue type id. */
  issueTypeId: string
  /** The priority name for new issues; absent leaves the priority unset. */
  priorityName?: string
}

/** The board → Jira project targets, keyed by workspace. */
export type JiraTargets = Record<string, JiraProjectTarget>

/** The outcome of one create attempt. */
export type JiraCreateOutcome = {
  ok: boolean
  /** The created issue's key. */
  key?: string
  /** The created issue's URL. */
  url?: string
  /** The failure reason, when the attempt did not succeed. */
  error?: string
}

/** What the service needs to create an issue. */
export interface JiraWritebackDeps {
  /** The connected client, or undefined when no site is connected. */
  client: () => Promise<JiraClient | undefined>
  /** The board's targets, keyed by workspace. */
  targets: () => JiraTargets
  /** The board's images, by local file name. */
  image: (name: string) => Promise<BoardImage | undefined>
  /** Write the issue key back onto the card. */
  attach: (taskId: string, key: string, url: string) => Promise<void>
  /** Record that the attempt failed, so the card shows why. */
  fail: (taskId: string, error: string) => Promise<void>
}

/**
 * Create the Jira issue of a card.
 *
 * The card is already on the board when this runs — the board stays
 * usable even when Jira is unreachable, and the card then carries the
 * failure for a person to act on.
 */
export async function createIssueForCard(
  deps: JiraWritebackDeps,
  task: BoardTask
): Promise<JiraCreateOutcome> {
  const target = deps.targets()[task.workspaceId]
  if (target === undefined) {
    // A workspace without a Jira target is a normal configuration state,
    // not a failure worth showing on the card — and it stays that way
    // whether Jira is connected or not.
    return { ok: false, error: 'no Jira project is configured for this workspace' }
  }
  const client = await deps.client()
  if (client === undefined) {
    const error = 'Jira is not connected'
    await deps.fail(task.id, error)
    return { ok: false, error }
  }
  try {
    const created = await createJiraIssueForTask(client, {
      task,
      projectId: target.projectId,
      issueTypeId: target.issueTypeId,
      ...(target.priorityName === undefined ? {} : { priorityName: target.priorityName }),
      images: await collectImages(deps, task),
      onCreated: async created => deps.attach(task.id, created.key, created.url)
    })
    return { ok: true, key: created.key, url: created.url }
  } catch (error) {
    const message = `${error instanceof Error ? error.message : String(error)} Check Jira before retrying issue creation.`
    await deps.fail(task.id, message)
    return { ok: false, error: message }
  }
}

/** The board images a card's body references. */
async function collectImages(deps: JiraWritebackDeps, task: BoardTask): Promise<Map<string, BoardImage>> {
  const images = new Map<string, BoardImage>()
  for (const ref of task.images ?? []) {
    const name = imageFileName(ref)
    if (name === undefined || name.length === 0) continue
    const image = await deps.image(name)
    if (image !== undefined) images.set(name, image)
  }
  return images
}
