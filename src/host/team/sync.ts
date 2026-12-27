import { randomUUID } from 'node:crypto'
import type { TeamCard, TeamMember, TeamState } from '../../shared/team.ts'
import { validAttachmentMetadata } from '../../shared/team-assets.ts'

/** Versioned opt-in over /v1/state. A legacy peer still returns plain TeamState. */
export const TEAM_SYNC_VERSION = 1 as const
type FullSync = TeamState & { sync: 1; kind: 'full'; cursor: string }
type DeltaSync = TeamState & { sync: 1; kind: 'delta'; cursor: string; baseCursor: string; removed: string[]; order?: string[] }
export type TeamSyncReply = FullSync | DeltaSync
export type TeamSyncSnapshot = { state: TeamState; cursor?: string }

const isCursor = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)
const roster = (members: TeamMember[]) => JSON.stringify(members.map(({ id, name, revoked }) => [id, name, revoked]))
type Cursor = {
  scope: string
  roster: string
  versions: Map<string, number>
  touchedAt: number
}
type Limits = { maxCursors: number; maxCardRefs: number; maxPerScope: number; ttlMs: number }
const defaultLimits: Limits = { maxCursors: 256, maxCardRefs: 250_000, maxPerScope: 2, ttlMs: 10 * 60_000 }

/** Opaque bounded, process-local view revisions. Only IDs and versions from
 * the authenticated member's filtered view are retained, not task bodies.
 * Comparing immutable old view metadata against a freshly read atomic ledger
 * also works when another authority instance writes the same ledger file.
 * No durable history, shared global revisions or client-provided ID/version
 * lists to leak private card activity. A missing/expired revision is normal. */
export class TeamSyncCursors {
  private cursors = new Map<string, Cursor>()
  private cardRefs = 0
  constructor(private limits: Limits = defaultLimits, private now = Date.now) {}

  private drop(id: string): void {
    const old = this.cursors.get(id)
    if (old) { this.cardRefs -= old.versions.size; this.cursors.delete(id) }
  }
  private prune(now: number): void {
    for (const [id, old] of this.cursors) if (now - old.touchedAt >= this.limits.ttlMs) this.drop(id)
  }
  private touch(id: string, cursor: Cursor, now: number): void {
    this.cursors.delete(id)
    cursor.touchedAt = now
    this.cursors.set(id, cursor)
  }
  private remember(scope: string, memberRoster: string, versions: Map<string, number>, now: number): string {
    const id = randomUUID()
    const sameScope = [...this.cursors].filter(([, old]) => old.scope === scope)
    while (sameScope.length >= this.limits.maxPerScope && sameScope.length) this.drop(sameScope.shift()![0])
    // Never let expensive snapshots grow without bound. If a single view
    // cannot fit, issue a full response without retaining a reusable cursor.
    if (this.limits.maxCursors < 1 || this.limits.maxPerScope < 1 || versions.size > this.limits.maxCardRefs) return id
    while (this.cursors.size >= this.limits.maxCursors || this.cardRefs + versions.size > this.limits.maxCardRefs) {
      const oldest = this.cursors.keys().next()
      if (oldest.done) break
      this.drop(oldest.value)
    }
    this.cursors.set(id, { scope, roster: memberRoster, versions, touchedAt: now })
    this.cardRefs += versions.size
    return id
  }

  /** Scope binds server, member, credential generation and device, prepared
   * only by the authenticated server. Presence changes do not change roster. */
  reply(state: TeamState, scope: string, requested: unknown): TeamSyncReply {
    const now = this.now()
    this.prune(now)
    const versions = new Map(state.cards.map(c => [c.id, c.version]))
    const memberRoster = roster(state.members)
    const old = isCursor(requested) ? this.cursors.get(requested) : undefined
    // A membership change, rollback or unknown cursor requires a full snapshot.
    // A forward version jump is fine: send the complete latest card, not patches.
    if (!old || old.scope !== scope || old.roster !== memberRoster ||
       state.cards.some(c => old.versions.has(c.id) && c.version < old.versions.get(c.id)!)) {
      return { ...state, sync: 1, kind: 'full', cursor: this.remember(scope, memberRoster, versions, now) }
    }
    const baseCursor = requested as string
    this.touch(baseCursor, old, now)
    const cards = state.cards.filter(c => old.versions.get(c.id) !== c.version)
    const removed = [...old.versions.keys()].filter(id => !versions.has(id))
    // Preserve authoritative ledger order (e.g. publishing an earlier hidden
    // backlog card). Usually old positions + appended cards reconstruct it;
    // send a scoped order vector only when that is not enough.
    const expectedOrder = [...old.versions.keys()].filter(id => versions.has(id))
      .concat(cards.filter(c => !old.versions.has(c.id)).map(c => c.id))
    const order = state.cards.map(c => c.id)
    const reordered = expectedOrder.length !== order.length || order.some((id, i) => id !== expectedOrder[i])
    const cursor = cards.length || removed.length || reordered ? this.remember(scope, memberRoster, versions, now) : baseCursor
    return { serverId: state.serverId, memberId: state.memberId, members: state.members, sync: 1, kind: 'delta', cursor,
      baseCursor, cards, removed, ...(reordered ? { order } : {}) }
  }
}

function validMembers(value: unknown, memberId: string): value is TeamMember[] {
  if (!Array.isArray(value) || value.length > 200) return false
  const ids = new Set<string>()
  for (const m of value) {
    if (!m || typeof m.id !== 'string' || !m.id || ids.has(m.id) || typeof m.name !== 'string' || m.revoked !== false ||
      (m.lastSeenAt !== undefined && !Number.isFinite(m.lastSeenAt))) return false
    ids.add(m.id)
  }
  return ids.has(memberId)
}
/** Validate the optional live snapshot before committing a member cache.
 * Legacy peers send just the two booleans. New snapshots must match the
 * authoritative DoD text/order and cannot carry malformed UI values. */
function validProgress(card: TeamCard): boolean {
  const progress = card.progress
  if (progress === undefined) return true
  if (!progress || typeof progress !== 'object' || typeof progress.blocked !== 'boolean' || typeof progress.waitingForHuman !== 'boolean') return false
  if (progress.waitingReason !== undefined && (!progress.waitingForHuman || typeof progress.waitingReason !== 'string' || progress.waitingReason.length > 500)) return false
  if (progress.localVersion === undefined) return progress.checklist === undefined && progress.waitingReason === undefined
  if (!Number.isSafeInteger(progress.localVersion) || progress.localVersion < 1 || !Array.isArray(progress.checklist) || progress.checklist.length !== card.checklist.length) return false
  return progress.checklist.every((item, i) => !!item && typeof item === 'object' && item.text === card.checklist[i]
    && typeof item.checked === 'boolean' && (item.note === undefined || (item.checked && typeof item.note === 'string' && item.note.length <= 400)))
}
function validCards(value: unknown, memberId: string): value is TeamCard[] {
  if (!Array.isArray(value) || value.length > 5000) return false
  const ids = new Set<string>()
  for (const c of value) {
    if (!c || typeof c.id !== 'string' || !c.id || ids.has(c.id) ||
      !Number.isSafeInteger(c.version) || c.version < 1 || (c.lane !== 'public' && c.lane !== memberId) ||
      !['todo', 'in_progress', 'in_review', 'done', 'canceled'].includes(c.status) || c.unpublishedCanceled === true || (c.frozen!==undefined&&c.frozen!=='revoked') ||
      typeof c.title !== 'string' || typeof c.description !== 'string' || typeof c.prompt !== 'string' ||
      typeof c.project !== 'string' || !Array.isArray(c.checklist) || c.checklist.length > 30 || c.checklist.some((text: unknown) => typeof text !== 'string' || text.length > 200)
      || !Array.isArray(c.comments) || c.comments.some((comment: { id?: unknown; author?: unknown; text?: unknown; at?: unknown } | null | undefined) => !comment || typeof comment.id !== 'string' || typeof comment.author !== 'string' || typeof comment.text !== 'string' || !Number.isFinite(comment.at))
      || !validProgress(c) ||
      !Array.isArray(c.previousResults) || !validAttachmentMetadata(c.attachments)) return false
    ids.add(c.id)
  }
  return true
}
const invalid = (): never => { throw new Error('Invalid team synchronization response') }

/** Apply one staged member view without modifying the old cache. Never apply
 * a delta to a different or missing base, even if the server sent valid cards.
 * Runtime commits this snapshot only after local optimistic reconciliation. */
export function applyTeamSync(raw: unknown, base?: TeamSyncSnapshot): TeamSyncSnapshot {
  if (!raw || typeof raw !== 'object') return invalid()
  const data = raw as Partial<TeamSyncReply>
  const { serverId, memberId, members, cards } = data
  if (typeof serverId !== 'string' || !serverId || typeof memberId !== 'string' || !memberId ||
      !validMembers(members, memberId) || !validCards(cards, memberId)) return invalid()
  if (data.sync === undefined) {
    // Older server ignores the opt-in body and answers with a full state.
    return { state: { serverId, memberId, members, cards } }
  }
  if (data.sync !== 1 || !isCursor(data.cursor)) return invalid()
  if (data.kind === 'full') return { state: { serverId, memberId, members, cards }, cursor: data.cursor }
  if (data.kind !== 'delta' || !base || !base.cursor || data.baseCursor !== base.cursor ||
      serverId !== base.state.serverId || memberId !== base.state.memberId ||
      roster(members) !== roster(base.state.members) || !Array.isArray(data.removed) ||
      data.removed.length > 5000 || (data.order !== undefined && (!Array.isArray(data.order) || data.order.length > 5000))) return invalid()

  if (!cards.length && !data.removed.length && data.order === undefined) {
    // Presence-only heartbeat: retain the existing ordered card references.
    return { state: { serverId, memberId, members, cards: base.state.cards }, cursor: data.cursor }
  }
  const merged = new Map(base.state.cards.map(c => [c.id, c]))
  const replaced = new Set(cards.map(c => c.id))
  // Never allow a delta to silently remove unknown cards or rewrite the same
  // revision. Multi-version advances deliberately replace the whole card.
  for (const id of data.removed) {
    if (typeof id !== 'string' || replaced.has(id) || !merged.delete(id)) return invalid()
  }
  for (const card of cards) {
    const old = merged.get(card.id)
    if (old && old.version >= card.version) return invalid()
    merged.set(card.id, card)
  }
  if (merged.size > 5000 ||
      (data.cursor === base.cursor && (cards.length || data.removed.length || data.order !== undefined))) return invalid()
  let result = [...merged.values()]
  if (data.order !== undefined) {
    if (new Set(data.order).size !== merged.size || data.order.length !== merged.size || data.order.some(id => !merged.has(id))) return invalid()
    result = data.order.map(id => merged.get(id)!)
  }
  return { state: { serverId, memberId, members, cards: result }, cursor: data.cursor }
}
