/**
 * ADF (Atlassian Document Format) to Markdown.
 *
 * Jira Cloud stores an issue description as an ADF document; Server/DC stores
 * a plain string. The board and the agent tools read Markdown either way, so
 * this converter is the Cloud half of the normalization.
 *
 * Only the node kinds Jira's own editor produces are handled. An unknown node
 * contributes its text children rather than being dropped: losing a paragraph
 * silently is worse than rendering it as plain text.
 *
 * @module xmsme-taskboard/host/jira-adf
 */

type AdfNode = Record<string, unknown>
type AdfMark = { type: string; attrs?: Record<string, unknown> }

/** Escape the characters that would otherwise start Markdown syntax. */
function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_[\]])/g, '\\$1')
}

/** Read a record field as a string, with a fallback. */
function fieldString(record: Record<string, unknown>, key: string, fallback = ''): string {
  const value = record[key]
  return typeof value === 'string' ? value : fallback
}

/** Read a record field as a record. */
function fieldRecord(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key]
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** The text of a text node. ADF text nodes carry `text`, not `value`. */
function textOf(node: Record<string, unknown>): string {
  return fieldString(node, 'text') || fieldString(node, 'value')
}

/** The marks applied to a text node, as Markdown markers. */
function markMarkers(marks: unknown): { open: string; close: string } {
  const list = Array.isArray(marks) ? (marks as AdfMark[]) : []
  let open = ''
  let close = ''
  for (const mark of list) {
    switch (mark.type) {
      case 'strong':
        open = `**${open}`
        close = `${close}**`
        break
      case 'em':
        open = `*${open}`
        close = `${close}*`
        break
      case 'code':
        open = `\`${open}`
        close = `${close}\``
        break
      case 'strike':
        open = `~~${open}`
        close = `${close}~~`
        break
      case 'link': {
        const href = fieldString(mark.attrs ?? {}, 'href')
        if (!href) break
        open = `[${open}`
        close = `](${href})${close}`
        break
      }
      default:
        break
    }
  }
  return { open, close }
}

/** Render a text node with its marks. */
function renderText(node: AdfNode): string {
  const value = textOf(node)
  if (!value) return ''
  const { open, close } = markMarkers(node.marks)
  return `${open}${escapeMarkdown(value)}${close}`
}

/** Render the inline children of a block node. */
function renderInline(nodes: unknown): string {
  if (!Array.isArray(nodes)) return ''
  return nodes
    .map(node => {
      if (!node || typeof node !== 'object') return ''
      const record = node as AdfNode
      if (record.type === 'text') return renderText(record)
      if (record.type === 'hardBreak') return '\n'
      if (record.type === 'mention' || record.type === 'emoji') {
        // A mention carries no free text; its display name lives in attrs.
        const attrs = fieldRecord(record, 'attrs')
        const text = fieldString(attrs, 'text')
        return text ? escapeMarkdown(text) : ''
      }
      if (record.type === 'inlineCard') {
        const url = fieldString(fieldRecord(record, 'attrs'), 'url')
        return url ? `[${url}](${url})` : ''
      }
      return renderInline(record.content)
    })
    .join('')
}

/** Render the list items of a list node. */
function renderList(node: AdfNode, ordered: boolean): string {
  const items = Array.isArray(node.content) ? node.content : []
  const lines: string[] = []
  let index = 1
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const blocks = renderBlocks((item as AdfNode).content)
    const text = blocks.join('\n').trim()
    if (!text) continue
    const marker = ordered ? `${index}.` : '-'
    index += 1
    // A multi-block item keeps its first line on the marker and indents the rest.
    const [first = '', ...rest] = text.split('\n')
    lines.push(`${marker} ${first}`)
    for (const line of rest) lines.push(line ? `  ${line}` : '')
  }
  return lines.join('\n')
}

/** Render one block node. */
function renderBlock(node: AdfNode): string {
  switch (node.type) {
    case 'paragraph':
      return renderInline(node.content)
    case 'heading': {
      const level = Number(fieldRecord(node, 'attrs').level)
      const hashes = '#'.repeat(Math.min(Math.max(Number.isFinite(level) ? level : 1, 1), 6))
      return `${hashes} ${renderInline(node.content)}`
    }
    case 'blockquote':
      return renderBlocks(node.content)
        .join('\n')
        .split('\n')
        .map(line => (line ? `> ${line}` : '>'))
        .join('\n')
    case 'codeBlock': {
      const language = fieldString(fieldRecord(node, 'attrs'), 'language')
      const body = renderInline(node.content)
      return `\`\`\`${language}\n${body}\n\`\`\``
    }
    case 'bulletList':
      return renderList(node, false)
    case 'orderedList':
      return renderList(node, true)
    case 'rule':
      return '---'
    case 'table': {
      const rows = Array.isArray(node.content) ? node.content : []
      const cells = rows.map(row => {
        const columns = Array.isArray((row as AdfNode).content) ? ((row as AdfNode).content as AdfNode[]) : []
        return `| ${columns.map(cell => renderInline(cell.content).replace(/\|/g, '\\|')).join(' | ')} |`
      })
      const header = cells[0] ?? '| |'
      const firstRow = rows[0] && typeof rows[0] === 'object' ? rows[0] as AdfNode : {}
      const columnCount = Array.isArray(firstRow.content) ? firstRow.content.length : 1
      const divider = `| ${Array(Math.max(1, columnCount)).fill('---').join(' | ')} |`
      return [header, divider, ...cells.slice(1)].join('\n')
    }
    case 'mediaSingle':
    case 'mediaGroup':
      return collectMediaUrls(node).join('\n')
    default:
      return renderInline(node.content)
  }
}

/** The media URLs of a media node, as Markdown images. */
function collectMediaUrls(node: AdfNode): string[] {
  const urls: string[] = []
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    const record = value as AdfNode
    if (record.type === 'media') {
      const attrs = fieldRecord(record, 'attrs')
      const url = fieldString(attrs, 'url')
      if (/^https?:\/\//i.test(url)) urls.push(`![${fieldString(attrs, 'alt').replace(/[[\]]/g, '')}](${url})`)
      else if (fieldString(attrs, 'id')) urls.push(`[Jira attachment: ${fieldString(attrs, 'id')}]`)
    }
    for (const child of Array.isArray(record.content) ? record.content : []) walk(child)
  }
  walk(node)
  return urls
}

/** Render a list of block nodes. */
function renderBlocks(nodes: unknown): string[] {
  if (!Array.isArray(nodes)) return []
  const blocks: string[] = []
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const text = renderBlock(node as AdfNode).trim()
    if (text) blocks.push(text)
  }
  return blocks
}

/**
 * Convert an ADF document to Markdown.
 *
 * A plain string is returned unchanged: Server/DC descriptions are strings,
 * and Cloud's own editor also emits a string for a body with no formatting.
 */
export function adfToMarkdown(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return undefined
  const blocks = renderBlocks((value as AdfNode).content)
  if (!blocks.length) return undefined
  return blocks.join('\n\n')
}
