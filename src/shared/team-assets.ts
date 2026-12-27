import type { TeamCard, TeamMember, TeamResult } from './team.ts'

export const TEAM_ATTACHMENT_MAX_BYTES = 1024 * 1024
export const TEAM_ATTACHMENT_MAX_COUNT = 5
export const TEAM_ATTACHMENT_TOTAL_BYTES = 32 * 1024 * 1024

export interface TeamAttachment {
  id: string
  name: string
  size: number
  author: string
  at: number
}
export interface TeamAttachmentDownload {
  attachment: TeamAttachment
  base64: string
}

export function validAttachmentMetadata(value: unknown): boolean {
  if (value === undefined) return true
  if (!Array.isArray(value) || value.length > TEAM_ATTACHMENT_MAX_COUNT) return false
  const ids = new Set<string>()
  return value.every(a => {
    if (!a || typeof a !== 'object' || Object.keys(a).some(k => !['id','name','size','author','at'].includes(k))
      || typeof a.id !== 'string' || !/^attachment-[a-f0-9]{32}$/.test(a.id) || ids.has(a.id)
      || typeof a.name !== 'string' || !a.name || a.name.length > 120 || !Number.isSafeInteger(a.size)
      || a.size < 1 || a.size > TEAM_ATTACHMENT_MAX_BYTES || typeof a.author !== 'string' || !a.author
      || !Number.isFinite(a.at)) return false
    ids.add(a.id); return true
  })
}
const reportTexts = (result: TeamResult) => [
  result.outcome, result.report?.summary ?? '', result.report?.risk ?? '',
  ...(result.report?.changedFiles ?? []), ...(result.report?.checks ?? []), ...(result.report?.artifacts ?? []),
  ...result.checklist.map(c => c.text),
]
/** Search only card content in the already scoped state (never attempt or token). */
export function teamCardMatches(card: TeamCard, query: string, memberName: (id?: string) => string): boolean {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return true
  return [card.title, card.description, card.prompt, card.project, memberName(card.assignee), memberName(card.lane),
    ...card.checklist, ...card.comments.flatMap(c => [c.text, memberName(c.author)]),
    card.reviewFeedback?.text ?? '', ...(card.attachments ?? []).map(a => a.name),
    ...(card.result ? reportTexts(card.result) : []), ...card.previousResults.flatMap(reportTexts)]
    .some(s => s.toLocaleLowerCase().includes(q))
}

// Explicit export allowlist. No raw cards, execution IDs, attempt tokens,
// worktree/local file paths, attachment payloads or member credentials.
// Free-form user content is shared as authored; users review before export.
export function teamExportRows(cards: TeamCard[], members: TeamMember[]) {
  const name = (id?: string) => id === 'Leader' ? 'Leader' : members.find(m => m.id === id)?.name ?? ''
  const result = (r: TeamResult) => ({
    outcome: r.outcome, checklist: r.checklist.map(({ text, checked }) => ({ text, checked })),
    ...(r.report ? { report: { summary: r.report.summary, risk: r.report.risk } } : {}),
  })
  return cards.map(c => ({
    id: c.id, title: c.title, description: c.description, prompt: c.prompt, project: c.project,
    lane: c.lane === 'public' ? 'public' : name(c.lane), assignee: name(c.assignee), status: c.status,
    checklist: [...c.checklist], comments: c.comments.map(({ author, text, at }) => ({ author: name(author), text, at })),
    ...(c.reviewFeedback ? { reviewFeedback: { author: name(c.reviewFeedback.author), text: c.reviewFeedback.text, at: c.reviewFeedback.at } } : {}),
    ...(c.result ? { result: result(c.result) } : {}), previousResults: c.previousResults.map(result),
    attachments: (c.attachments ?? []).map(({ name: filename, size, author, at }) => ({ name: filename, size, author: name(author), at })),
    createdAt: c.createdAt, updatedAt: c.updatedAt,
  }))
}
export type TeamExportRow = ReturnType<typeof teamExportRows>[number]

/** Always quote, normalize newlines and prefix formula-leading cells.
 * Also defend against formula after whitespace/control prefixes. */
export function teamExportCsv(rows: TeamExportRow[]): string {
  const header = ['id','title','description','prompt','project','lane','assignee','status','checklist','comments','reviewFeedback','result','previousResults','attachments','createdAt','updatedAt'] as const
  const cell = (value: unknown) => {
    let s = value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value)
    if (/^[\s\p{Cf}\u0000-\u001f\u007f]*[=+\-@＝＋－＠]/u.test(s) || /^\s*[\t\r\n]/u.test(s)) s = "'" + s
    return '"' + s.replace(/"/g, '""') + '"'
  }
  return '\uFEFF' + [header.join(','), ...rows.map(row => header.map(key => cell(key in row ? row[key as keyof TeamExportRow] : undefined)).join(','))].join('\r\n') + '\r\n'
}
