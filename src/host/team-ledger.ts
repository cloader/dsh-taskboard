import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { TeamCommand, TeamRequest, TeamTask, TeamView } from '../shared/team.ts'
import { withLedgerWriteLock } from './ledger-lock.ts'
import { changeTask, freezeMember, visibleTasks } from './team-domain.ts'
import { MAX_WIRE } from './team-wire.ts'

type Application = TeamRequest & { deviceHash: string }
type TeamState = {
  serverId: string
  requests: Application[]
  members: TeamView['members']
  tasks: TeamTask[]
}

export function display(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 64 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('invalid_name')
  return value.trim()
}

export async function readState<T>(file: string, initial: () => T): Promise<T> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return initial()
    throw new Error('team_storage_unavailable')
  }
}

export async function saveState(file: string, value: unknown): Promise<void> {
  const draft = file + '.' + randomUUID() + '.tmp'
  const data = JSON.stringify(value)
  if (Buffer.byteLength(data) > MAX_WIRE - 65536) throw new Error('board_too_large')
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  try {
    await writeFile(draft, data, { mode: 0o600, flag: 'wx', flush: true })
    await rename(draft, file)
  } finally { await unlink(draft).catch(() => {}) }
}

const clientActions = new Set(['claim', 'start', 'progress', 'freeze', 'submit', 'comment', 'check', 'release'])
const leaderActions = new Set(['draft', 'publish', 'assign', 'comment', 'check', 'accept', 'return', 'cancel', 'archive', 'delete', 'reopen', 'verifyStop', 'release'])

/** Server-side log. A single locked transaction owns every membership decision and claim. */
export class TeamLedger {
  constructor(private readonly file: string, readonly serverId: string) {}

  async perform(command: TeamCommand, key?: string): Promise<TeamView> {
    const leader = key === undefined
    const hash = leader ? '' : createHash('sha256').update(key).digest('hex')
    const load = async (): Promise<TeamState> => {
      const state = await readState<TeamState>(this.file, () => ({ serverId: this.serverId, requests: [], members: [], tasks: [] }))
      if (state.serverId !== this.serverId || !Array.isArray(state.tasks) || !Array.isArray(state.members) || !Array.isArray(state.requests)) throw new Error('team_storage_unavailable')
      return state
    }
    const view = (s: TeamState): TeamView => {
      const own = leader ? undefined : s.requests.slice().reverse().find(r => r.deviceHash === hash)
      const identity = leader ? 'leader' : s.members.find(m => m.active && m.id === own?.member)?.id ?? ''
      const requests = (leader ? s.requests : own ? [own] : []).map(({ deviceHash, ...record }) => ({
        ...record, pairingCode: deviceHash.slice(0, 12).toUpperCase(),
      }))
      return {
        name: '', mode: leader ? 'server' : 'client', serverId: s.serverId, identity,
        requests, tasks: identity ? visibleTasks(s.tasks, identity).map(({ deliveredComments: _private, ...task }) => task) : [],
        members: leader ? s.members : s.members.filter(m => m.id === identity),
        endpoint: '', discoverable: false, bindings: [], online: true, pending: 0,
      }
    }
    if (command.op === 'snapshot') return view(await load())
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    return withLedgerWriteLock(this.file, async () => {
      const s = await load()
      const { op, id } = command
      const now = Date.now()
      const own = leader ? undefined : s.requests.slice().reverse().find(r => r.deviceHash === hash)
      const active = s.members.filter(m => m.active).map(m => m.id)
      const actor = leader ? 'leader' : own?.member && active.includes(own.member) ? own.member : ''
      if (!leader && op === 'apply') {
        if (actor || own?.status === 'pending') return view(s)
        if (s.requests.filter(r => r.status === 'pending').length >= 100) throw new Error('requests_full')
        s.requests.push({ id: randomUUID(), deviceHash: hash, name: display(command.name), device: display(command.device),
          source: ['address', 'invite', 'discovery'].includes(command.source ?? '') ? command.source! : 'address',
          status: 'pending', submittedAt: now })
      } else if (op === 'withdraw' || op === 'approve' || op === 'reject') {
        const req = leader ? s.requests.find(r => r.id === id) : own
        if (!req || req.id !== id || (op === 'withdraw') === leader) throw new Error('unauthorized')
        const decision = op === 'approve' ? 'approved' : op === 'reject' ? 'rejected' : 'withdrawn'
        if (req.status === decision) return view(s)
        if (req.status !== 'pending') throw new Error('decision_conflict')
        req.status = decision
        req.decidedAt = now
        if (op === 'approve') {
          req.member = randomUUID()
          // Personal spaces are keyed directly by the grant, never by a display name.
          s.members.push({ id: req.member, name: req.name, active: true })
        }
      } else if (leader && op === 'revoke') {
        const member = s.members.find(m => m.id === id)
        if (!member) throw new Error('unknown_member')
        if (!member.active) return view(s)
        member.active = false
        freezeMember(s.tasks, member.id)
      } else {
        if (!actor || !(leader ? leaderActions : clientActions).has(op)) throw new Error('unauthorized')
        changeTask(s.tasks, command, actor, active, now)
      }
      const result = view(s)
      await saveState(this.file, s)
      return result
    })
  }
}
