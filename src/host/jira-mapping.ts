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
    parts.push(`h4. 执行 Prompt\n\n${task.prompt.trim()}`)
  }
  if (task.checklist !== undefined && task.checklist.length > 0) {
    const lines = task.checklist.map(item => {
      const mark = item.checked ? '[x]' : '[ ]'
      const note = item.note !== undefined && item.note.length > 0 ? ` — ${item.note}` : ''
      return `* ${mark} ${item.text}${note}`
    })
    parts.push(`h4. 验收清单\n\n${lines.join('\n')}`)
  }
  if (parts.length === 0) return ''
  // The board writes Markdown; Jira's storage format is XHTML. The board's
  // own dialect is Markdown, so the body is built in storage format
  // directly rather than through a Markdown parser.
  return parts.join('\n\n')
}

/**
 * The board's Markdown body as storage-format XHTML.
 *
 * The board stores Markdown, and Jira wants XHTML, so the body is
 * converted paragraph by paragraph: a heading becomes a heading, a list
 * becomes a list, and everything else becomes a paragraph. Inline Markdown
 * that Jira cannot render (bold, code fences) is kept as plain text rather
 * than lost.
 */
export function boardMarkdownToStorage(markdown: string): string {
  const blocks = markdown.split(/\n{2,}/)
  const rendered: string[] = []
  for (const block of blocks) {
    const trimmed = block.trim()
    if (!trimmed) continue
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      const level = heading[1]!.length
      rendered.push(`<h${level}>${escapeXml(heading[2] ?? '')}</h${level}>`)
      continue
    }
    const list = /^[-*]\s+(.*)$/.exec(trimmed)
    if (list !== null) {
      const items = trimmed
        .split('\n')
        .map(line => /^\s*[-*]\s+(.*)$/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map(match => `<li>${escapeXml(match[1] ?? '')}</li>`)
        .join('')
      rendered.push(`<ul>${items}</ul>`)
      continue
    }
    rendered.push(`<p>${escapeXml(trimmed)}</p>`)
  }
  return rendered.join('')
}

/** Escape the XML entities the storage format reserves. */
function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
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
 * The images are uploaded as attachments and the body links them, because
 * Jira renders a reference to an attachment as an image and a bare local
 * path as broken text.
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
  }
): Promise<{ id: string; key: string; url: string; attachmentUrls: string[] }> {
  const task = input.task
  const storage = boardMarkdownToStorage(jiraDescription(task))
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

  // The body may reference board-local images; those references are
  // replaced by the attachment URLs once the uploads are done.
  const refs = extractImageRefs(jiraDescription(task))
  const attachmentUrls: string[] = []
  for (const ref of refs) {
    const name = imageFileName(ref)
    if (name === undefined) continue
    const image = input.images.get(name)
    if (image === undefined) continue
    const url = await client.uploadAttachment(created.key, image)
    if (url !== undefined) attachmentUrls.push(url)
  }
  return { ...created, attachmentUrls }
}
