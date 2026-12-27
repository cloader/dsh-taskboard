import { createHash } from 'node:crypto'
import { open, unlink } from 'node:fs/promises'
import type { TeamCard, TeamState } from '../../shared/team.ts'
import { atomicJson } from './persistence.ts'
import { applyTeamSync } from './sync.ts'

export const MAX_TEAM_OFFLINE_BYTES = 8 * 1024 * 1024
export interface TeamOfflineIdentity { serverId: string; memberId: string; deviceId: string; url: string; credentialHash: string }
type OfflineRecord = { schema: 1; identity: TeamOfflineIdentity; capturedAt: number; state: TeamState }
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const identityKey = (identity: TeamOfflineIdentity): string =>
  JSON.stringify([identity.serverId, identity.memberId, identity.deviceId, identity.url, identity.credentialHash])
/** A bounded display-only cache, never the durable task/outbox authority.
 * Presence and protocol cursors are intentionally not persisted. */
export class TeamOfflineSnapshot {
  private saved?: { stamp: string; capturedAt: number }
  private oversizedStamp?: string
  // Delta application reuses unchanged card objects. Hash their full wire
  // contents only once, avoiding whole-board serialization on each poll.
  private fingerprints = new WeakMap<TeamCard, { hash: string; bytes: number }>()
  private cardFingerprint(card: TeamCard): { hash: string; bytes: number } {
    let info = this.fingerprints.get(card)
    if (!info) {
      const json = JSON.stringify(card)
      info = { hash: digest(json), bytes: Buffer.byteLength(json) }
      this.fingerprints.set(card, info)
    }
    return info
  }
  private stamp(identity: TeamOfflineIdentity, state: TeamState): { hash: string; cardBytes: number } {
    const cards = state.cards.map(card => this.cardFingerprint(card))
    return { hash: digest(JSON.stringify([identityKey(identity), state.members.map(m => [m.id,m.name,m.revoked]), cards.map(c => c.hash)])),
      cardBytes: cards.reduce((total, c) => total + c.bytes, 0) + Math.max(0, cards.length - 1) }
  }
  constructor(private file: string, private maxBytes = MAX_TEAM_OFFLINE_BYTES) {}
  private async read(): Promise<unknown> {
    const handle = await open(this.file, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size <= 0 || stat.size > this.maxBytes) throw new Error('Invalid offline snapshot size')
      const buffer = Buffer.alloc(stat.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== stat.size) throw new Error('Offline snapshot changed while reading')
      return JSON.parse(buffer.subarray(0, offset).toString('utf8')) as unknown
    } finally { await handle.close() }
  }
  async restore(identity: TeamOfflineIdentity): Promise<{ state: TeamState; capturedAt: number } | undefined> {
    try {
      const data = await this.read() as Partial<OfflineRecord> | undefined
      if (data?.schema !== 1 || !data.identity || identityKey(data.identity) !== identityKey(identity) ||
        !Number.isFinite(data.capturedAt) || (data.capturedAt ?? 0) <= 0 || data.capturedAt! > Date.now() + 60_000)
        throw new Error('Invalid offline snapshot identity')
      const decoded = applyTeamSync(data.state)
      if (decoded.cursor || decoded.state.serverId !== identity.serverId || decoded.state.memberId !== identity.memberId)
        throw new Error('Invalid offline snapshot state')
      const state = this.withoutPresence(decoded.state)
      this.saved = { stamp: this.stamp(identity, state).hash, capturedAt: data.capturedAt! }
      return { state, capturedAt: data.capturedAt! }
    } catch {
      // Missing, malformed, foreign, or huge snapshot is never displayed.
      await this.clear().catch(() => {}); return undefined
    }
  }
  private withoutPresence(state: TeamState): TeamState {
    return { ...state, members: state.members.map(({ id, name, revoked }) => ({ id, name, revoked })) }
  }
  /** Returns saved timestamp, or undefined when the bounded cache cannot
   * hold the view. Avoid full JSON writes on presence-only/unchanged polls. */
  async remember(identity: TeamOfflineIdentity, state: TeamState): Promise<number | undefined> {
    if (state.serverId !== identity.serverId || state.memberId !== identity.memberId) throw new Error('Offline snapshot identity changed')
    const info = this.stamp(identity, state), current = info.hash
    if (this.saved?.stamp === current) return this.saved.capturedAt
    if (this.oversizedStamp === current) return undefined
    const capturedAt = Date.now()
    const data: OfflineRecord = { schema: 1, identity, capturedAt, state: this.withoutPresence(state) }
    // Exact array length from per-card byte sizes; never serialize an
    // accumulated over-limit merged board into an enormous temporary JSON.
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ ...data, state: { ...data.state, cards: [] } }))
    if (envelopeBytes + info.cardBytes > this.maxBytes) {
      await this.clear(); this.oversizedStamp = current; return undefined
    }
    await atomicJson(this.file, data)
    this.saved = { stamp: current, capturedAt }; this.oversizedStamp = undefined
    return capturedAt
  }
  async clear(): Promise<void> {
    this.saved = undefined; this.oversizedStamp = undefined; this.fingerprints = new WeakMap()
    await unlink(this.file).catch(err => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err })
  }
}
