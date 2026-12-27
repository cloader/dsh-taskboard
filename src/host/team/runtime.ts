import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { defaultTeamListener, parseTeamListener, preflightTeamListener, teamListenerPin, type TeamListenerServer } from './listener.ts'
import { isIPv4 } from 'node:net'
import { advertise, discover } from '../team-discovery.ts'
import { normalizePin, probeTeamPin, teamFetch } from './pin.ts'
import { join } from 'node:path'
import type { TeamAdmission, TeamCard, TeamLocalState, TeamMapping, TeamMode, TeamResult, TeamState, TeamListenerConfig } from '../../shared/team.ts'
import { checklistFromTexts, defaultIsolationOf, newCommentId, type TaskRecord } from '../../shared/protocol.ts'
import type { TaskStore } from '../store.ts'
import type { ExecutionService } from '../execution.ts'
import type { WorkspaceFace } from '../tools.ts'
import { LIVE_COMMENT_BATCH, teamChecklist, teamLiveUpdate } from './live.ts'
import { atomicJson, readJson } from './persistence.ts'
import { startTeamServer, closeTeamServer, TeamAuthority, TeamError } from './server.ts'
import { applyTeamSync, TEAM_SYNC_VERSION, type TeamSyncSnapshot } from './sync.ts'
import { collectTeamGitEvidence, previewTeamDelivery, normalizeDeliveryLinks } from './delivery.ts'
import { TeamEventClient, sameEventTarget, type TeamEventTarget, type TeamEventNotice } from './event-client.ts'
import { TeamOfflineSnapshot, type TeamOfflineIdentity } from './offline.ts'

type Job = TeamLocalState['jobs'][number] & { serverId: string; workspaceId: string; payload?: Omit<TeamResult, 'checklist'> & { checklist: boolean[]; checklistNotes?: (string | null)[] } }
type Config = { pin?: string; discoverable?: boolean; pairRequest?: { name: string; device: string }; pairing?: TeamAdmission; schema: 1; deviceId: string; mode: TeamMode; port: number; listener?: TeamListenerConfig; url?: string; token?: string; serverId?: string; memberId?: string; mappings: Record<string, TeamMapping>; jobs: Job[]; offlineSnapshotBlocked?: true }
const initial = (): Config => ({ schema: 1, deviceId: randomUUID(), mode: 'local', port: 18680, mappings: {}, jobs: [] })
const hash = (x: string) => createHash('sha256').update(x).digest('hex')
const isPending = (j: Job) => j.phase === 'prepared' || j.phase === 'dispatched'
function checkUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 1000) throw new TeamError(400, 'Server URL required')
  const u = new URL(raw)
  if (u.username || u.password || u.search || u.hash || (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))))
    throw new TeamError(400, 'HTTPS required outside loopback; no URL credentials or query')
  return u.href.replace(/\/$/, '')
}
async function remote<T>(url: string, token: string, action: string, body: unknown, pin?: string): Promise<T> {
  const response = await teamFetch(url + '/v1/' + action, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, pin).catch(err => { throw new TeamError(502, err instanceof Error && /fingerprint|certificate/.test(err.message) ? err.message : 'Team connection unavailable') })
  const reader = response.body?.getReader()
  if (!reader) throw new TeamError(502, 'Empty team response')
  const chunks: Uint8Array[] = []; let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 8 * 1024 * 1024) throw new TeamError(502, 'Team response too large')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  let data: any
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new TeamError(response.ok ? 502 : response.status, 'Invalid team response') }
  if (!response.ok || data?.ok !== true) throw new TeamError(response.ok ? 502 : response.status, typeof data?.error?.message === 'string' ? data.error.message.slice(0, 200) : 'Team request failed')
  return data.value as T
}
/** Team IDs never share a namespace with ordinary IDs or local projects. */
const localId = (serverId: string, cardId: string) => 't-team-' + hash(serverId + ':' + cardId).slice(0, 32)
export class TeamRuntime {
  private config: Config = initial()
  private authority: TeamAuthority
  private file: string
  private server?: TeamListenerServer
  private advertisement?: () => void
  private advertisedKey?: string
  private discoveryError?: string
  private timer?: ReturnType<typeof setInterval>
  private lane: Promise<unknown> = Promise.resolve()
  private cache?: TeamState
  private cursor?: string
  private cachedAt?: number
  private readonly offline: TeamOfflineSnapshot
  private readonly events = new TeamEventClient((event, target) => this.onTeamEvent(event, target))
  private error?: string
  private disposed = false
  private polling = false
  private wakePending = false
  // A legacy peer may not yet understand /live. Re-probe after a minute or
  // explicit reconfiguration; do not flood it with unsupported calls.
  private liveRetryAt = 0
  private readonly leaderListeners = new Set<(enabled: boolean) => void>()
  private ready: Promise<void>
  constructor(directory: string, private store: TaskStore, private execution: ExecutionService, private workspaces: WorkspaceFace, ready: Promise<unknown>) {
    this.file = join(directory, 'dsh-taskboard-team-client.json')
    this.offline = new TeamOfflineSnapshot(join(directory, 'dsh-taskboard-team-snapshot.json'))
    this.authority = new TeamAuthority(join(directory, 'dsh-taskboard-team-server.json'))
    this.ready = ready.then(async () => {
      this.config = await readJson(this.file, initial)
      if (this.config.schema !== 1 || !['local','server','client'].includes(this.config.mode) || !Array.isArray(this.config.jobs)) throw new TeamError(500, 'Invalid team configuration')
      if (this.config.mode === 'server' && !this.disposed) {
        try {
          const listen = this.config.listener ?? defaultTeamListener()
          this.server = await startTeamServer(this.authority, this.config.port, listen.host, listen.tls)
          this.server.once('close', () => this.notifyLeaderAvailability())
        }
        catch { this.error = 'Team listener could not start; check port and re-save configuration' }
      }
      if (this.disposed) { closeTeamServer(this.server); return }
      const identity = this.offlineIdentity()
      if (identity && !this.config.offlineSnapshotBlocked) {
        const saved = await this.offline.restore(identity)
        if (saved) {
          this.cache = saved.state; this.cachedAt = saved.capturedAt
          this.error = 'Saved team snapshot (offline); reconnect to synchronize'
        }
      } else await this.offline.clear().catch(() => {})
      if (this.disposed) { closeTeamServer(this.server); return }
      this.timer = setInterval(() => this.wakeClient(), 2500)
      this.timer.unref?.()
      this.notifyLeaderAvailability(); await this.refreshDiscovery()
    })
    void this.ready.catch(() => { this.error = 'Team configuration or listener unavailable' })
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const call = this.lane.then(async () => { if (this.disposed) throw new TeamError(503, 'Team service stopped'); await this.ready; return fn() })
    this.lane = call.catch(() => {})
    return call
  }
  /** Only a listening local Leader has access to the dedicated agent tools.
   * The guard runs again inside the serial lane on every tool invocation:
   * an already-dispatched tool definition cannot outlive role changes. */
  private leaderAvailable(): boolean { return !this.disposed && this.config.mode === 'server' && this.server?.listening === true }
  watchLeaderAvailability(listener: (enabled: boolean) => void): () => void {
    this.leaderListeners.add(listener)
    listener(this.leaderAvailable())
    return () => { this.leaderListeners.delete(listener) }
  }
  private notifyLeaderAvailability(): void {
    for (const listener of this.leaderListeners) {
      try { listener(this.leaderAvailable()) }
      catch { console.warn('[dsh-taskboard] Leader agent tool registration unavailable') }
    }
  }
  private requireLeaderAgent(sessionId: string): void {
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TeamError(403, 'Leader agent session required')
    if (!this.leaderAvailable()) throw new TeamError(403, 'Leader agent tools require an active local Server mode')
  }
  leaderAgentState(sessionId: string): Promise<TeamState> {
    return this.serial(async () => { this.requireLeaderAgent(sessionId); return this.authority.state() })
  }
  leaderAgentDispatch(sessionId: string, body: Record<string, unknown>): Promise<{ card: TeamCard; replayed: boolean }> {
    return this.serial(async () => { this.requireLeaderAgent(sessionId); return this.authority.agentDispatch(sessionId, body) })
  }
  private async refreshDiscovery(): Promise<void> {
    const pin=teamListenerPin(this.server), host=this.config.listener?.host
    const enabled=!this.disposed && this.leaderAvailable() && this.config.discoverable && pin && host && isIPv4(host) && host!=='127.0.0.1'
    const key=enabled?host+':'+this.config.port+':'+pin:undefined
    if (key && key===this.advertisedKey) return
    this.advertisement?.();this.advertisement=undefined;this.advertisedKey=undefined;this.discoveryError=undefined
    if (!enabled) return
    try {
      const state=await this.authority.state()
      const stop=await advertise({serverId:state.serverId,name:'DSH Taskboard',proof:pin!,endpoint:'https://'+host+':'+this.config.port})
      if (this.disposed || !this.leaderAvailable()) stop()
      else {this.advertisement=stop;this.advertisedKey=key}
    } catch {this.discoveryError='LAN discovery unavailable; use manual HTTPS address'}
  }
  private async applyPair(body:Record<string,unknown>): Promise<void> {
    if (this.config.mode==='server' || this.config.jobs.some(isPending) || this.hasRunningLocalJob() || this.config.memberId && this.config.mode==='client') throw new TeamError(409,'Detach existing team before applying')
    if (body.confirm!==true) throw new TeamError(400,'Verify Leader fingerprint before applying')
    const url=checkUrl(body.url),pin=normalizePin(body.pin)
    if (!url.startsWith('https:')) throw new TeamError(400,'Pairing requires HTTPS')
    // A typo must not persist an unusable pending config. Recheck before save.
    if (await probeTeamPin(url)!==pin) throw new TeamError(400,'Team certificate fingerprint changed; verify with Leader')
    const name=body.name,device=body.device
    if (typeof name!=='string'||!name.trim()||name.length>64||typeof device!=='string'||!device.trim()||device.length>64) throw new TeamError(400,'Name and device required')
    if (this.config.pairRequest && (!this.config.pairing || this.config.pairing.status==='pending')) throw new TeamError(409,'Withdraw existing pairing request first')
    const next={...this.config,mode:'client' as const,url,pin,token:randomBytes(32).toString('base64url'),pairRequest:{name:name.trim(),device:device.trim()},pairing:undefined,serverId:undefined,memberId:undefined,mappings:{},jobs:[]}
    // Persist first so an acknowledged-lost request retries the same identity.
    await this.save(next);await this.clearCache();await this.tickPair()
  }
  private async tickPair(): Promise<void> {
    if (!this.config.pairRequest || !this.config.token || !this.config.url || !this.config.pin) return
    const old=this.config.pairing
    if (old && ['rejected','withdrawn','revoked'].includes(old.status)) return
    const pair=await this.call<TeamAdmission>(old?'pair-status':'pair-apply',this.config.pairRequest)
    if (pair.status==='approved') {
      await this.configure({mode:'client',url:this.config.url,token:this.config.token,pin:this.config.pin})
      return
    }
    if (JSON.stringify(old)!==JSON.stringify(pair)) await this.save({...this.config,pairing:pair})
    this.error=undefined
  }
  private async save(next: Config): Promise<void> { await atomicJson(this.file, next); this.config = next }
  private async patchJob(attempt: string, patch: Partial<Job>): Promise<void> {
    const next = structuredClone(this.config)
    const job = next.jobs.find(j => j.attempt === attempt)
    if (!job) throw new TeamError(409, 'Local execution link missing')
    Object.assign(job, patch); await this.save(next)
  }
  private async call<T>(action: string, body: unknown): Promise<T> {
    if (!this.config.url || !this.config.token) throw new TeamError(400, 'Client is not connected')
    return remote<T>(this.config.url, this.config.token, action, { ...(body as Record<string, unknown>), deviceId: this.config.deviceId }, this.config.pin)
  }
  private eventTarget(): TeamEventTarget | undefined {
    const { mode, url, token, deviceId } = this.config
    return mode === 'client' && url && token && deviceId ? { url, token, deviceId, pin: this.config.pin } : undefined
  }
  private offlineIdentity(): TeamOfflineIdentity | undefined {
    const target = this.eventTarget(), { serverId, memberId } = this.config
    return target && serverId && memberId ? { serverId, memberId, url: target.url, deviceId: target.deviceId, credentialHash: hash(target.token + (target.pin ? ':'+target.pin : '')) } : undefined
  }
  private wakeClient(fromEvent = false): void {
    if (this.disposed || this.config.mode !== 'client') return
    if (this.polling) { if (fromEvent) this.wakePending = true; return }
    this.polling = true
    void this.serial(() => this.tick()).catch(() => {}).finally(() => {
      this.polling = false
      if (this.wakePending) { this.wakePending = false; this.wakeClient() }
    })
  }
  private onTeamEvent(event: TeamEventNotice, target: TeamEventTarget): void {
    if (this.disposed || !sameEventTarget(target, this.eventTarget())) return
    if (event === 'wake') { this.wakeClient(true); return }
    // A scoped authenticated stream was explicitly revoked. Recheck the
    // target inside the lane: an old stream cannot clear a new credential.
    void this.serial(async () => {
      if (!sameEventTarget(target, this.eventTarget())) return
      await this.clearCache(true)
      this.error = 'Invalid or revoked member credential'
      await this.tick()
    }).catch(() => {})
  }
  private async discardOffline(block = false): Promise<void> {
    this.cachedAt = undefined
    // If a disk unlink fails (or the host crashes between invalidation and
    // removal), the durable config blocker prevents showing revoked data.
    if (block && this.config.mode === 'client' && !this.config.offlineSnapshotBlocked) {
      try { await this.save({ ...this.config, offlineSnapshotBlocked: true }) }
      catch { console.warn('[dsh-taskboard] Team snapshot invalidation config unavailable') }
    }
    try { await this.offline.clear() }
    catch { console.warn('[dsh-taskboard] Team snapshot removal unavailable') }
  }
  private async clearCache(block = false): Promise<void> {
    this.cache = undefined; this.cursor = undefined; this.events.stop(); this.wakePending = false
    await this.discardOffline(block)
  }
  private async rememberOffline(state: TeamState): Promise<void> {
    const identity = this.offlineIdentity()
    if (!identity) return
    try {
      this.cachedAt = await this.offline.remember(identity, state)
      // Unblock only after a NEW, identity-matched durable snapshot exists.
      if (this.cachedAt !== undefined && this.config.offlineSnapshotBlocked) {
        const next = { ...this.config }; delete next.offlineSnapshotBlocked; await this.save(next)
      }
    } catch {
      await this.discardOffline(true)
    }
  }
  private async checkIdentity(raw: unknown): Promise<void> {
    const state = raw as Partial<TeamState> | null
    if (state?.serverId !== this.config.serverId || state?.memberId !== this.config.memberId) {
      await this.clearCache(true)
      throw new TeamError(409, 'Server/member identity changed; execution is blocked')
    }
  }
  private async readSnapshot(): Promise<TeamSyncSnapshot> {
    const base = this.cache && this.cursor ? { state: this.cache, cursor: this.cursor } : undefined
    const raw = await this.call<unknown>('state', { sync: TEAM_SYNC_VERSION, ...(base ? { cursor: base.cursor } : {}) })
    await this.checkIdentity(raw)
    try { return applyTeamSync(raw, base) }
    catch {
      // A missing/mismatched delta base or malformed delta cannot modify the
      // committed cache. Invalidate its cursor and ask once for a full view.
      this.cursor = undefined
      if (base) {
        const full = await this.call<unknown>('state', { sync: TEAM_SYNC_VERSION })
        await this.checkIdentity(full)
        try { return applyTeamSync(full) } catch { /* fail closed */ }
      }
      throw new TeamError(502, 'Invalid team synchronization response')
    }
  }
  private async commitSnapshot(snapshot: TeamSyncSnapshot): Promise<TeamState> {
    // Nothing advances until the mandatory local reconciliation has run.
    // An unhandled disk/transport failure retains the previous base. A
    // per-card conflict durably recorded by reconcile remains pending and
    // is retried on every tick, even for an empty delta.
    await this.store.syncFromDisk()
    await this.reconcile(snapshot.state)
    this.cache = snapshot.state; this.cursor = snapshot.cursor; this.error = undefined
    await this.rememberOffline(snapshot.state)
    const target = this.eventTarget()
    if (target && !this.disposed) this.events.start(target)
    return snapshot.state
  }
  private async refresh(): Promise<TeamState> {
    try { return await this.commitSnapshot(await this.readSnapshot()) }
    catch (err) {
      if (err instanceof TeamError && [401, 403].includes(err.status)) await this.clearCache(true)
      throw err
    }
  }
  private hasRunningLocalJob(): boolean {
    return this.config.jobs.some(j => this.store.get(j.localId)?.executions.some(e => e.outcome === 'running'))
  }
  private async configure(body: Record<string, unknown>): Promise<void> {
    this.liveRetryAt = 0
    const mode = body.mode
    if (mode !== 'local' && mode !== 'server' && mode !== 'client') throw new TeamError(400, 'Invalid team mode')
    const next = structuredClone(this.config)
    let initialSnapshot: TeamSyncSnapshot | undefined
    const pending = next.jobs.some(isPending)
    await this.store.syncFromDisk()
    const active = this.hasRunningLocalJob()
    if (active && mode !== 'client') throw new TeamError(409, 'Stop local running tasks before changing mode')
    if ((pending || active) && (mode !== 'client' || (body.url !== undefined && checkUrl(body.url) !== next.url))) throw new TeamError(409, 'Pending team executions must synchronize before changing identity or mode')
    next.mode = mode
    if (mode === 'client') {
      const url = checkUrl(body.url ?? next.url)
      const token = body.token || next.token
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new TeamError(400, 'Invalid invitation credential')
      // Durably choose the device identity before binding an invitation remotely.
      await this.save(this.config)
      const pin = body.pin===undefined ? next.pin : normalizePin(body.pin)
      const raw = await remote<unknown>(url, token, 'state', { deviceId: next.deviceId, sync: TEAM_SYNC_VERSION }, pin)
      try { initialSnapshot = applyTeamSync(raw) } catch { throw new TeamError(502, 'Invalid team state') }
      const state = initialSnapshot.state
      if (next.serverId !== state.serverId || next.memberId !== state.memberId) {
        if (pending || active) throw new TeamError(409, 'Pending jobs require the same server/member identity')
        next.jobs = []; next.mappings = {}
      }
      next.url = url; next.token = token; next.pin=pin; next.serverId = state.serverId; next.memberId = state.memberId
      delete next.pairRequest; delete next.pairing
    }
    if (mode === 'server') {
      const port = Number(body.port ?? next.port)
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new TeamError(400, 'Port must be 1024..65535')
      next.port = port
      const previous = this.config.listener ?? defaultTeamListener()
      try { next.listener = parseTeamListener(body, previous); await preflightTeamListener(next.listener) }
      catch (err) { throw new TeamError(400, err instanceof Error ? err.message : 'Invalid team listener settings') }
      if (body.discoverable!==undefined && typeof body.discoverable!=='boolean') throw new TeamError(400,'Invalid discovery setting')
      next.discoverable=body.discoverable===undefined?next.discoverable:body.discoverable
      if (next.discoverable && (!next.listener.tls || !isIPv4(next.listener.host) || next.listener.host==='127.0.0.1')) throw new TeamError(400,'LAN discovery requires direct HTTPS on LAN IPv4 address')
      const changed = port !== this.config.port || JSON.stringify(next.listener) !== JSON.stringify(previous)
      if (!this.server?.listening || changed) {
        // Same-port address/TLS changes may overlap the previous socket. Preflight
        // before stopping it, and restore the old listener on any startup/save
        // failure. On a different port, keep the old socket until save succeeds.
        const oldServer = this.server
        const oldPort = this.config.port
        const mustClose = oldServer?.listening === true && port === oldPort
        let newServer: TeamListenerServer | undefined
        if (mustClose && oldServer) {
          this.server = undefined; this.notifyLeaderAvailability()
          await closeTeamServer(oldServer)
        }
        try {
          newServer = await startTeamServer(this.authority, port, next.listener.host, next.listener.tls)
          await this.save(next)
        } catch (err) {
          if (newServer) await closeTeamServer(newServer)
          if (mustClose) {
            try {
              this.server = await startTeamServer(this.authority, oldPort, previous.host, previous.tls)
              this.server.once('close', () => this.notifyLeaderAvailability())
            } catch { this.error = 'Could not restore previous team listener; re-save configuration' }
          }
          throw err instanceof TeamError ? err : new TeamError(409, 'Could not start or save the team listener; check address, port and TLS files')
        }
        this.server = newServer; newServer.once('close', () => this.notifyLeaderAvailability())
        if (!mustClose && oldServer) await closeTeamServer(oldServer)
        this.error = undefined; await this.clearCache(); return
      }
    }
    await this.save(next)
    if (mode !== 'server') { const old = this.server; this.server = undefined; if (old) await closeTeamServer(old) }
    await this.clearCache()
    this.error = undefined
    if (initialSnapshot) {
      try { await this.commitSnapshot(initialSnapshot) }
      catch (err) { this.error = err instanceof TeamError ? err.message : 'Team connection unavailable; local work retained' }
      // localState/tick retries reconciliation immediately if the initial
      // attempt failed; no cursor or foreign member data was committed.
    }
  }
  private async start(card: TeamCard, workspaceId: string): Promise<Job> {
    if (!this.config.serverId || !this.config.memberId || card.assignee !== this.config.memberId || !card.attempt || card.status !== 'in_progress') throw new TeamError(409, 'No active team grant')
    if (!this.workspaces.get(workspaceId)) throw new TeamError(400, 'Unknown local workspace')
    const attempt = card.attempt
    let job = this.config.jobs.find(j => j.attempt === attempt)
    if (job) {
      if (job.workspaceId !== workspaceId) throw new TeamError(409, 'This attempt is bound to another local workspace')
      if (job.phase !== 'prepared') return job
    } else {
      const id = localId(this.config.serverId, card.id)
      job = { serverId: this.config.serverId, cardId: card.id, attempt, localId: id, workspaceId, phase: 'prepared' }
      await this.save({ ...this.config, jobs: [...this.config.jobs.filter(j => j.cardId !== card.id || isPending(j)), job] })
    }
    const existing = this.store.get(job.localId)
    if (existing && (existing.workspaceId !== workspaceId || existing.teamLink?.cardId !== card.id || existing.teamLink.serverId !== job.serverId))
      throw new TeamError(409, 'Local card identity or workspace mismatch')
    const now = Date.now()
    // Creation and durable attempt binding happen in the same local ledger transaction.
    const id = job.localId
    await this.store.mutate(existing ? 'task-updated' : 'task-created', ledger => {
      const old = ledger.tasks.find(t => t.id === id)
      if (old) {
        if (old.workspaceId !== workspaceId || old.teamLink?.cardId !== card.id || old.teamLink.serverId !== job!.serverId || old.trashedAt !== undefined) throw new TeamError(409, 'Local team card is unavailable')
        if (old.teamLink.attempt === attempt) return undefined
        if (old.executions.some(e => e.outcome === 'running')) throw new TeamError(409, 'Previous local execution is still running')
        old.teamLink = { serverId: job!.serverId, cardId: card.id, attempt }
        old.status = 'todo'; delete old.claimedBy; delete old.claimedAt
        old.blocked = false; delete old.waitingForHuman; delete old.waitingReason
        old.title = card.title; old.description = card.description; old.prompt = card.prompt
        old.checklist = checklistFromTexts(card.checklist)
        old.permission = 'workspace-write'
        const review = card.reviewFeedback ?? (card.previousResults.length ? card.comments.filter(c => c.author === 'Leader').at(-1) : undefined)
        if (review) {
          if (!old.comments.some(c => c.body === review.text)) old.comments.push({ id: newCommentId(), body: review.text, version: 1, createdAt: now })
          old.description += '\n\nLeader review feedback:\n' + review.text
        }
        old.updatedAt = now; old.updatedBy = { kind: 'user' }; old.version++
        return [old]
      }
      const task: TaskRecord = { id, title: card.title, description: card.description, prompt: card.prompt,
        workspaceId, urgency: 'normal', status: 'todo', blocked: false, execution: { mode: 'claim' },
        isolation: defaultIsolationOf(ledger.settings), permission: 'workspace-write',
        checklist: checklistFromTexts(card.checklist), version: 1, createdAt: now, updatedAt: now,
        createdBy: { kind: 'user' }, updatedBy: { kind: 'user' }, comments: [], executions: [],
        teamLink: { serverId: job!.serverId, cardId: card.id, attempt } }
      ledger.tasks.push(task); return [task]
    })
    const task = this.store.get(id)!
    const prior = task.executions.some(e => e.worktreePath !== undefined || e.repos?.length)
    // ExecutionService also atomically records the single execution ID for this grant.
    // If the host died after dispatch but before the client phase update, never rerun.
    if (!task.teamLink?.executionId) {
      // Recheck server grant immediately before local execution. Off-line = no new work.
      const fresh = await this.refresh()
      const grant = fresh.cards.find(c => c.id === card.id)
      if (grant?.attempt !== attempt || grant.status !== 'in_progress' || grant.assignee !== fresh.memberId) throw new TeamError(409, 'Team grant no longer active')
      // Fence release before local dispatch; a lost begin ACK is retryable
      // for this same attempt. Nothing starts if the server is unreachable.
      await this.call('begin', { id: card.id, attempt })
      const result = await this.execution.run(id, 'manual', { teamAttempt: attempt, ...(prior ? { reuseWorktree: true } : {}) })
      if (!result.ok && !this.store.get(id)?.teamLink?.executionId) {
        await this.patchJob(attempt, { error: result.error.slice(0, 200) })
        throw new TeamError(409, result.error)
      }
    }
    await this.patchJob(attempt, { phase: 'dispatched', error: undefined })
    return this.config.jobs.find(j => j.attempt === attempt)!
  }
  private async claimAndRun(id: unknown, version: unknown, workspaceId: unknown): Promise<Job> {
    if (typeof workspaceId !== 'string' || !this.workspaces.get(workspaceId)) throw new TeamError(400, 'Select a registered local workspace')
    const state = await this.refresh()
    const card = state.cards.find(c => c.id === id)
    if (!card) throw new TeamError(404, 'Unknown team task')
    const prior = this.store.get(localId(state.serverId, card.id))
    if (prior && prior.workspaceId !== workspaceId) throw new TeamError(409, 'Use the original local workspace for continuation')
    const grant = await this.call<TeamCard>('claim', { id, ifVersion: version })
    return this.start(grant, workspaceId)
  }
  /** Attempt-scoped replay from the durable mirror ledger. A transient failure
   * aborts reconciliation before the cursor advances; an unsupported peer or
   * rejected live payload cannot starve final report/other cards. */
  private async syncLive(card: TeamCard, job: Job, task: TaskRecord, execution: TaskRecord['executions'][number], memberId: string): Promise<boolean> {
    const update = teamLiveUpdate(task, execution, card, memberId)
    const running = execution.outcome === 'running'
    // Settled local executions only need to flush remaining explicit comments;
    // the final report, not this provisional snapshot, owns final check flags.
    if (!execution.sessionId) return false
    if (!running && !update.pending) {
      if (job.liveError && !update.needsLive && card.progress?.localVersion !== undefined) await this.patchJob(job.attempt, { liveError: undefined })
      return false
    }
    if (update.needsLive && Date.now() >= this.liveRetryAt) {
      try {
        await this.call('live', update.body)
        if (job.liveError) await this.patchJob(job.attempt, { liveError: undefined })
        // At most one bounded batch per tick. Re-read the authoritative card
        // next tick before sending the remainder or committing a final report.
        return update.pending > LIVE_COMMENT_BATCH
      } catch (err) {
        if (!(err instanceof TeamError) || ![400,404,409,413,422].includes(err.status)) throw err
        // Only an unknown-operation response proves a legacy endpoint.
        // A disappeared card/visibility change is a per-card failure.
        if (err.status === 404 && /^(unknown|unknown team operation)$/i.test(err.message)) this.liveRetryAt = Date.now() + 60_000
        const error = err.status === 404 ? 'Peer does not support live updates, or grant ended; local comments retained' : err.message.slice(0, 200)
        if (job.liveError !== error) await this.patchJob(job.attempt, { liveError: error })
      }
    } else if (update.needsLive && !job.liveError) {
      await this.patchJob(job.attempt, { liveError: 'Peer does not support live updates; local comments retained' })
    } else if (!update.needsLive && job.liveError && update.pending === 0 && card.progress?.localVersion !== undefined) {
      await this.patchJob(job.attempt, { liveError: undefined })
    }
    // Compatibility: existing peers still get the original two flags.
    if (running && (card.dispatch !== 'running' || card.progress?.blocked !== update.flags.blocked
      || card.progress?.waitingForHuman !== update.flags.waitingForHuman)) {
      await this.call('progress', { id: job.cardId, attempt: job.attempt, ...update.flags })
    }
    return false
  }
  private async reconcile(state: TeamState): Promise<void> {
    for (const card of state.cards.filter(c => c.status === 'done' && c.assignee === state.memberId)) {
      const mirror = this.store.get(localId(state.serverId, card.id))
      if (!mirror || mirror.teamLink?.attempt !== card.attempt || mirror.status !== 'in_review') continue
      await this.store.mutate('task-moved', ledger => {
        const current = ledger.tasks.find(t => t.id === mirror.id)
        if (!current || current.teamLink?.attempt !== card.attempt || current.status !== 'in_review' || current.executions.some(e => e.outcome === 'running')) return undefined
        current.status = 'done'; current.updatedAt = Date.now(); current.updatedBy = { kind: 'system' }; current.version++
        return [current]
      })
    }
    for (const job of [...this.config.jobs].filter(isPending)) {
      try {
        const card = state.cards.find(c => c.id === job.cardId)
        if (!card || job.serverId !== state.serverId || card.attempt !== job.attempt || card.assignee !== state.memberId) {
          await this.patchJob(job.attempt, { phase: 'stale', error: 'Grant ended or was reassigned; local work retained' }); continue
        }
        const task = this.store.get(job.localId)
        const execution = task?.teamLink?.serverId === job.serverId && task.teamLink.cardId === job.cardId && task.teamLink.attempt === job.attempt && task.teamLink.executionId
          ? task.executions.find(e => e.id === task.teamLink!.executionId) : undefined
        if (!execution && !job.payload) continue // prepared grant: explicit click to continue
        // Upgrade safety: a preview client may have dispatched before the begin fence existed.
        if (card.status === 'in_progress' && card.dispatch === 'claimed') await this.call('begin', { id: job.cardId, attempt: job.attempt })
        if (!job.payload && execution && task && card.status === 'in_progress' && await this.syncLive(card, job, task, execution, state.memberId!)) continue
        if (!job.payload && execution?.outcome === 'running') {
          if (job.phase === 'prepared') await this.patchJob(job.attempt, { phase: 'dispatched' })
          continue
        }
        if (!job.payload && execution && execution.outcome !== 'running') {
          // Shared structured report + canonical check flags and explicit
          // evidence. No session IDs, raw conversation or host/system comments.
          const gitEvidence = await collectTeamGitEvidence(execution)
          const items = teamChecklist(task!, execution, card)
          const notes = items.map(item => item.note ?? null)
          const payload: Job['payload'] = { executionId: execution.id, outcome: execution.outcome === 'succeeded' && task?.status === 'todo' ? 'failed' : execution.outcome,
            ...(execution.report ? { report: execution.report } : {}),
            ...(gitEvidence ? {gitEvidence} : {}),
            checklist: items.map(item => item.checked),
            ...(notes.some(note => note !== null) ? { checklistNotes: notes } : {}) }
          await this.patchJob(job.attempt, { phase: 'dispatched', payload })
          job.payload = payload
        }
        if (job.payload) {
          await this.call('report', { id: job.cardId, attempt: job.attempt, ...job.payload })
          await this.patchJob(job.attempt, { phase: 'synced', error: undefined })
        }
      } catch (err) {
        // A race or rejected payload for one card must never starve other
        // independent outbox entries. Authentication/transport failures
        // still stop the tick and preserve the entire outbox for reconnect.
        if (!(err instanceof TeamError) || ![400, 404, 409, 413, 422].includes(err.status)) throw err
        await this.patchJob(job.attempt, { error: err.message.slice(0, 200) })
      }
    }
  }
  private async tick(): Promise<void> {
    if (this.config.mode !== 'client') return
    try {
      if (this.config.pairRequest) {await this.tickPair();return}
      const state = await this.refresh()
      // Auto dispatch is deliberately single-slot per member. Manual runs
      // are still explicit. Don't start a wave of agents on reconnect.
      if (this.hasRunningLocalJob() || state.cards.some(c => c.assignee === state.memberId && c.status === 'in_progress' && (c.dispatch === 'starting' || c.dispatch === 'running'))) return
      for (const card of state.cards) {
        const mapping = Object.hasOwn(this.config.mappings, card.project) ? this.config.mappings[card.project] : undefined
        // Auto-run only preauthorized assigned first deliveries, never race to
        // claim shared/unassigned tasks or retry failed/rejected work silently.
        if (card.status !== 'todo' || card.assignee !== state.memberId || card.result || card.previousResults.length || !mapping?.auto || !this.workspaces.get(mapping.workspaceId)) continue
        try { await this.claimAndRun(card.id, card.version, mapping.workspaceId) } catch { /* explicit retry via UI */ }
        break // at most one auto dispatch attempt per tick
      }
    } catch (err) {
      if (err instanceof TeamError && [401, 403].includes(err.status)) await this.clearCache(true)
      this.error = err instanceof TeamError ? err.message : 'Team connection unavailable; local work retained'
    }
  }
  private async localState(): Promise<TeamLocalState> {
    if (this.config.mode === 'server' && this.server?.listening) this.cache = await this.authority.state()
    if (this.config.mode === 'client') await this.tick()
    return { mode: this.config.mode, port: this.config.port, fingerprint:teamListenerPin(this.server), discoverable:!!this.advertisedKey, pinned:this.config.pin, pairing:this.config.pairing, admissions:this.config.mode==='server'&&this.server?.listening?await this.authority.admissions():undefined, listener: this.config.listener ?? defaultTeamListener(), serverUrl: this.config.url,
      connected: this.config.mode === 'server' ? this.server?.listening === true : this.config.mode === 'client' && this.cache !== undefined && this.error === undefined,
      error: this.error ?? this.discoveryError, state: this.cache, cachedAt: this.cachedAt, eventsConnected: this.config.mode === 'client' && this.events.connected, mappings: this.config.mappings,
      workspaces: this.workspaces.list().map(({ id, title }) => ({ id, title })),
      jobs: this.config.jobs.map(({ cardId, attempt, localId, phase, error, liveError }) => ({ cardId, attempt, localId, phase, error, liveError })) }
  }
  request(action: string, body: Record<string, unknown> = {}): Promise<unknown> {
    return this.serial(async () => {
      if (action==='discover') return discover()
      if (action==='pair-probe') return probeTeamPin(checkUrl(body.url))
      if (action==='pair-apply') {await this.applyPair(body);return this.localState()}
      if (action==='pair-abandon') {
        if (!this.config.pairRequest || body.confirm!==true) throw new TeamError(400,'Explicit pending pairing abandonment required')
        // Offline escape hatch: do not claim remote withdrawal. Leader must
        // reject/revoke any orphan request; the local secret is discarded.
        const next={...this.config,mode:'local' as const};delete next.pairing;delete next.pairRequest;delete next.pin;delete next.token;delete next.url;delete next.memberId;delete next.serverId
        await this.save(next);await this.clearCache();this.error=undefined;return this.localState()
      }
      if (action==='pair-withdraw') {
        if (!this.config.pairRequest) throw new TeamError(409,'No pending pairing')
        // Apply then withdraw same durable identity if initial reply was lost.
        if (!this.config.pairing) await this.call('pair-apply',this.config.pairRequest)
        const pairing=await this.call<TeamAdmission>('pair-withdraw',{})
        await this.save({...this.config,pairing});return this.localState()
      }
      if (action === 'config') {
        if (this.config.pairRequest && (!this.config.pairing || this.config.pairing.status==='pending')) throw new TeamError(409,'Withdraw pending pairing before changing mode')
        try { await this.configure(body) } finally { this.notifyLeaderAvailability();await this.refreshDiscovery() }
        return this.localState()
      }
      if (action === 'state') return this.localState()
      if (action === 'detach') {
        if (this.config.pairRequest && (!this.config.pairing || this.config.pairing.status==='pending')) throw new TeamError(409,'Withdraw pending pairing before detaching')
        if (this.config.mode !== 'client' || body.confirm !== true) throw new TeamError(400, 'Explicit client detach confirmation required')
        await this.store.syncFromDisk()
        if (this.hasRunningLocalJob()) throw new TeamError(409, 'Stop local running tasks before detaching')
        const next = structuredClone(this.config)
        for (const job of next.jobs.filter(isPending)) { job.phase = 'stale'; job.error = 'Locally detached by owner; unsent result retained' }
        next.mode = 'local'; delete next.pairRequest;delete next.pairing;delete next.pin;delete next.token;delete next.memberId;delete next.serverId;await this.save(next); await this.clearCache(); this.error = undefined
        return this.localState()
      }
      if (this.config.mode === 'server') {
        if (!this.server?.listening) throw new TeamError(503, 'Team server is not listening')
        return this.authority.admin(action, body)
      }
      if (this.config.mode !== 'client') throw new TeamError(409, 'Team mode is off')
      if (action === 'delivery-preview' || action === 'delivery-share') {
        const state = await this.refresh()
        const card = state.cards.find(c => c.id === body.id)
        if (!card || card.assignee !== state.memberId || card.status !== 'in_review' || card.attempt !== body.attempt ||
            !card.result || card.result.executionId !== body.executionId || card.version !== body.ifVersion)
          throw new TeamError(409, 'Delivery no longer current; refresh')
        const job = this.config.jobs.find(j => j.cardId === card.id && j.serverId === state.serverId && j.attempt === card.attempt)
        const task = job && this.store.get(job.localId)
        const execution = task?.teamLink?.serverId === state.serverId && task.teamLink.cardId === card.id &&
          task.teamLink.attempt === card.attempt && task.teamLink.executionId === card.result.executionId
          ? task.executions.find(e => e.id === card.result!.executionId && e.outcome !== 'running') : undefined
        if (!execution) throw new TeamError(409, 'Local execution unavailable')
        if (action === 'delivery-preview') return previewTeamDelivery(execution, card.result.gitEvidence)
        if (body.confirm !== true) throw new TeamError(400, 'Explicit delivery sharing required')
        let links: string[]
        try { links = normalizeDeliveryLinks(body.links) } catch { throw new TeamError(400, 'Invalid HTTPS Git/PR link') }
        let patch: string | undefined
        if (body.includePatch === true) {
          const preview = await previewTeamDelivery(execution, card.result.gitEvidence)
          if (!preview.patch || preview.digest !== body.digest) throw new TeamError(409, 'Patch preview changed or unavailable; review again')
          patch = preview.patch
        }
        return this.call('delivery-share', {id: card.id, attempt: card.attempt, executionId: card.result.executionId, ifVersion: card.version,
          confirm: true, links, ...(patch ? {patch} : {})})
      }
      if (action === 'mapping') {
        if (typeof body.project !== 'string' || !body.project.trim() || body.project.length > 200 || typeof body.workspaceId !== 'string' || !this.workspaces.get(body.workspaceId)) throw new TeamError(400, 'Invalid project mapping')
        await this.save({ ...this.config, mappings: { ...this.config.mappings, [body.project]: { workspaceId: body.workspaceId, auto: body.auto === true } } })
        return this.localState()
      }
      if (action === 'unmap') {
        if (typeof body.project !== 'string' || !Object.hasOwn(this.config.mappings, body.project)) throw new TeamError(400, 'Unknown project mapping')
        const next = structuredClone(this.config); delete next.mappings[body.project]
        await this.save(next); return this.localState()
      }
      if (action === 'release') {
        const state = await this.refresh()
        const card = state.cards.find(c => c.id === body.id)
        if (!card || card.assignee !== state.memberId || card.lane !== 'public' || !card.attempt || card.dispatch !== 'claimed')
          throw new TeamError(409, 'Only a claimed, not-started public task can be released')
        await this.store.syncFromDisk()
        const local = this.store.get(localId(state.serverId, card.id))
        const job = this.config.jobs.find(j => j.attempt === card.attempt)
        if ((job && job.phase !== 'prepared') || (local?.teamLink?.attempt === card.attempt && local.teamLink.executionId) || local?.executions.length)
          throw new TeamError(409, 'Local execution evidence exists; cannot release')
        const released = await this.call<TeamCard>('release', { id: card.id, attempt: card.attempt, ifVersion: body.ifVersion })
        if (job) await this.patchJob(job.attempt, { phase: 'stale', error: 'Released before local execution' })
        return released
      }
      if (action === 'run') return this.claimAndRun(body.id, body.ifVersion, body.workspaceId)
      if (['comment','attachment-upload','attachment-download','export'].includes(action)) return this.call(action, body)
      if (action === 'sync') return this.localState()
      throw new TeamError(403, 'Leader-only operation')
    })
  }
  dispose(): void { this.disposed = true;this.advertisement?.();this.advertisement=undefined; this.notifyLeaderAvailability(); this.leaderListeners.clear(); if (this.timer) clearInterval(this.timer); this.events.stop(); closeTeamServer(this.server); this.server?.closeAllConnections() }
}
