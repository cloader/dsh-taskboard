import { createHash, randomUUID } from 'node:crypto'
import { mkdir, lstat, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import type { TeamCard, TeamMember } from '../../shared/team.ts'
import { TEAM_ATTACHMENT_MAX_BYTES, TEAM_ATTACHMENT_MAX_COUNT, TEAM_ATTACHMENT_TOTAL_BYTES, teamExportRows, teamExportCsv, type TeamAttachment } from '../../shared/team-assets.ts'

type Reject = (status: number, message: string) => never
export interface AssetLedger {
  cards: TeamCard[]
  members: TeamMember[]
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
// Cross-platform safe filenames. Never use these names as paths.
export function safeAttachmentName(input: unknown, reject: Reject): string {
  if (typeof input !== 'string') return reject(400, 'Invalid attachment filename')
  const s = input.normalize('NFC').trim()
  if (!s || s.length > 120 || /[\x00-\x1f\x7f-\x9f/\\:<>|"*?\u202a-\u202e\u2066-\u2069]/u.test(s)
    || s === '.' || s === '..' || /[. ]$/u.test(s) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(s)) return reject(400, 'Unsafe attachment filename')
  return s
}
async function readBody(directory: string, attachment: TeamAttachment, reject: Reject): Promise<Buffer> {
  if (!/^attachment-[a-f0-9]{32}$/.test(attachment.id) || !Number.isSafeInteger(attachment.size) ||
    attachment.size > TEAM_ATTACHMENT_MAX_BYTES || attachment.size < 1) return reject(500, 'Attachment storage unavailable')
  if (!(await lstat(directory)).isDirectory()) return reject(500, 'Attachment storage unavailable')
  const path = join(directory, attachment.id)
  if (!(await lstat(path)).isFile()) return reject(500, 'Attachment storage unavailable')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const f = await handle.stat()
    if (!f.isFile() || f.size !== attachment.size) return reject(500, 'Attachment storage unavailable')
    const blob = Buffer.alloc(attachment.size)
    let offset = 0
    while (offset < blob.length) {
      const { bytesRead } = await handle.read(blob, offset, blob.length - offset, offset)
      if (!bytesRead) return reject(500, 'Attachment storage unavailable')
      offset += bytesRead
    }
    return blob
  } finally { await handle.close() }
}
export async function uploadAttachment(directory: string, ledger: AssetLedger, card: TeamCard, actor: string, body: Record<string, unknown>, reject: Reject): Promise<TeamAttachment> {
  const name = safeAttachmentName(body.name, reject)
  const requestId = body.requestId
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(requestId)) return reject(400, 'Invalid attachment requestId')
  const encoded = body.base64
  if (typeof encoded !== 'string' || !encoded || encoded.length > Math.ceil(TEAM_ATTACHMENT_MAX_BYTES / 3) * 4) return reject(413, 'Attachment exceeds 1 MiB')
  const bytes = Buffer.from(encoded, 'base64')
  if (!bytes.length || bytes.length > TEAM_ATTACHMENT_MAX_BYTES || bytes.toString('base64') !== encoded) return reject(400, 'Invalid attachment bytes')
  const id = 'attachment-' + digest(JSON.stringify([card.id, actor, requestId])).slice(0, 32)
  const existing = card.attachments?.find(a => a.id === id)
  if (existing) {
    const blob = await readBody(directory, existing, reject)
    if (!blob.equals(bytes) || existing.name !== name) return reject(409, 'Attachment requestId already used for different input')
    return existing
  }
  if (card.status === 'done' || card.status === 'canceled') return reject(409, 'Closed card cannot accept attachments')
  if ((card.attachments?.length ?? 0) >= TEAM_ATTACHMENT_MAX_COUNT) return reject(413, 'Card attachment limit reached (5)')
  const listed = ledger.cards.flatMap(c => c.attachments ?? [])
  if (listed.reduce((sum, a) => sum + a.size, 0) + bytes.length > TEAM_ATTACHMENT_TOTAL_BYTES || listed.length >= 256)
    return reject(413, 'Team attachment storage limit reached (32 MiB or 256 files)')
  // Work under the same ledger write lock as card edits/revocations. Write
  // the durable body first, then commit only its metadata with the ledger.
  // A crash before metadata commit can leave an orphan, never a dangling
  // visible attachment. Reclaim only our own exact ID/temp names on upload.
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) return reject(500, 'Attachment storage unavailable')
  const known = new Set(listed.map(a => a.id))
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && /^(attachment-[a-f0-9]{32})(?:\.[a-f0-9-]{36}\.tmp)?$/.test(entry.name) && !known.has(entry.name))
      await unlink(join(directory, entry.name))
  }
  const attachment = { id, name, size: bytes.length, author: actor, at: Date.now() }
  const path = join(directory, id), temp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: 'wx', flush: true })
    await rename(temp, path)
  } finally { await unlink(temp).catch(() => {}) }
  ;(card.attachments ??= []).push(attachment)
  card.version++; card.updatedAt = attachment.at
  return attachment
}
export async function downloadAttachment(directory: string, card: TeamCard, attachmentId: unknown, reject: Reject) {
  const attachment = card.attachments?.find(a => a.id === attachmentId)
  if (!attachment || !/^attachment-[a-f0-9]{32}$/.test(attachment.id)) return reject(404, 'Attachment not found')
  const blob = await readBody(directory, attachment, reject)
  return { attachment, base64: blob.toString('base64') }
}
export function exportTeamCards(cards: TeamCard[], members: TeamMember[], body: Record<string, unknown>, reject: Reject) {
  if (!Array.isArray(body.ids) || body.ids.length > 5000 || body.ids.some(id => typeof id !== 'string' || id.length > 80)) return reject(400, 'Invalid export selection')
  if (body.format !== 'json' && body.format !== 'csv') return reject(400, 'Invalid export format')
  const ids = new Set(body.ids)
  const rows = teamExportRows(cards.filter(c => ids.has(c.id)), members)
  const content = body.format === 'csv' ? teamExportCsv(rows) : JSON.stringify(rows, null, 2)
  const result = { content, count: rows.length, format: body.format }
  // The outer JSON encodes the downloaded file as a string. Respect the
  // member transport's 8 MiB response limit including escaping/overhead.
  if (Buffer.byteLength(JSON.stringify(result)) > 7 * 1024 * 1024) return reject(413, 'Export response exceeds 7 MiB; narrow the search')
  return result
}
