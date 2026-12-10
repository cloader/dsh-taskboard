/**
 * The board card → Jira issue mapping.
 *
 * The board and Jira disagree about what a task is: the board has a local
 * project, an urgency class and images on disk, while Jira wants a project
 * id, an issue type, a summary and a description in its own format. This
 * module is the one place that decides how the board's fields become
 * Jira's fields, so a change to the board's model does not silently change
 * what lands in Jira.
 *
 * @module xmsme-taskboard/host/jira-mapping
 */
import { JiraClient } from './jira-client.ts'

/** The board's own field names, as the mapping reads them. */
export type BoardTask = {
  id: string
  title: string
  description: string
  prompt: string
  urgency: string
  status: string
  /** The acceptance checklist (the DoD). */
  checklist?: Array<{ text: string; checked: boolean; note?: string }>
  /** The image references inside the description and the comments. */
  images?: string[]
  /** The workspace the task belongs to. */
  workspaceId: string
}

/** One image the board holds locally. */
export type BoardImage = {
  /** The file name, e.g. `a1b2….png`. */
  name: string
  /** The MIME type, detected from the bytes. */
  mime: string
  /** The bytes. */
  bytes: Uint8Array
}

/**
 * The Jira description of a board card.
 *
 * What goes in: the description, the execution prompt and the acceptance
 * checklist — the checklist is the definition of done, so it is worth
 * carrying. The title is Jira's summary field, not part of the body.
 */
export function jiraDescription(task: BoardTask): string {
  const parts: string[] = []
  if (task.description.trim().length > 0) parts.push(task.description.trim())
  if (task.prompt.trim().length > 0) {
    parts.push(`执行 Prompt\n\n${task.prompt.trim()}`)
  }
  if (task.checklist !== undefined && task.checklist.length > 0) {
    const lines = task.checklist.map(item => {
      const mark = item.checked ? '[x]' : '[ ]'
      const note = item.note !== undefined && item.note.length > 0 ? ` — ${item.note}` : ''
      return `* ${mark} ${item.text}${note}`
    })
    parts.push(`验收清单\n\n${lines.join('\n')}`)
  }
  if (parts.length === 0) return ''
  // Preserve the board text. The client wraps it in ADF for Jira Cloud.
  return parts.join('\n\n')
}

/**
 * The urgency class as a Jira priority name.
 *
 * The priority id is opaque and deployment-specific, so the mapping names
 * a priority and the caller resolves it against the site's own list. The
 * names are the ones Jira ships by default; a site that renamed them
 * simply leaves the issue without a priority.
 */
export function jiraPriorityName(urgency: string): string | undefined {
  if (urgency === 'urgent') return 'High'
  if (urgency === 'relaxed') return 'Low'
  return undefined
}

/**
 * The image references inside a Markdown body.
 *
 * The board stores images as local files referenced by Markdown, so the
 * references are extracted from the body rather than tracked separately.
 */
export function extractImageRefs(markdown: string): string[] {
  const refs: string[] = []
  const pattern = /!\[[^\]]*\]\(([^)\s]+)\)/g
  let match = pattern.exec(markdown)
  while (match !== null) {
    refs.push(match[1]!)
    match = pattern.exec(markdown)
  }
  return refs
}

/** The local file name of an image reference. */
export function imageFileName(ref: string): string | undefined {
  const withoutQuery = ref.split('?')[0] ?? ref
  const name = withoutQuery.split('/').pop()
  return name !== undefined && name.length > 0 ? name : undefined
}

/**
 * Create the Jira issue of a board card.
 *
 * Local images are uploaded as attachments. The description names each
 * attachment without embedding a local path that Jira cannot access.
 */
export async function createJiraIssueForTask(
  client: JiraClient,
  input: {
    task: BoardTask
    projectId: string
    issueTypeId: string
    /** The priority name for new issues; absent leaves the priority unset. */
    priorityName?: string
    /** The board's images, by local file name. */
    images: Map<string, BoardImage>
    onCreated?: (issue: { id: string; key: string; url: string }) => Promise<void>
  }
): Promise<{ id: string; key: string; url: string; attachmentUrls: string[] }> {
  const task = input.task
  const storage = jiraDescription(task).replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, _alt: string, ref: string) => {
    const name = imageFileName(ref)
    return name && input.images.has(name) ? `[附件: ${name}]` : match
  })
  const fields: Record<string, unknown> = {}
  if (input.priorityName !== undefined) {
    // Jira identifies a priority by an opaque id, so the name has to be
    // resolved against the site's own list. A site that renamed its
    // priorities simply leaves the new issue without one.
    const priority = (await client.listPriorities()).find(
      candidate => candidate.name.trim().toLowerCase() === input.priorityName!.trim().toLowerCase()
    )
    if (priority !== undefined && priority.id.length > 0) fields.priority = { id: priority.id }
  }
  const created = await client.createIssue({
    projectId: input.projectId,
    issueTypeId: input.issueTypeId,
    title: task.title,
    description: storage,
    ...(Object.keys(fields).length === 0 ? {} : { fields })
  })
  try { await input.onCreated?.(created) }
  catch { throw new Error(`Jira issue ${created.key} was created, but the card link could not be saved. Inspect Jira before retrying.`) }

  const refs = task.images ?? extractImageRefs(jiraDescription(task))
  const attachmentUrls: string[] = []
  const uploaded = new Set<string>()
  for (const ref of refs) {
    const name = imageFileName(ref)
    if (name === undefined || uploaded.has(name)) continue
    const image = input.images.get(name)
    if (image === undefined) continue
    const url = await client.uploadAttachment(created.key, image)
    uploaded.add(name)
    if (url !== undefined) attachmentUrls.push(url)
  }
  return { ...created, attachmentUrls }
}
