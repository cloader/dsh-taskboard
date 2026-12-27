import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { closeTeamListener, makeTeamListener, validateTeamListener, type TeamListenerServer } from './listener.ts'
import { normalizeExecutionReport, normalizeTitle, normalizePrompt, checklistFromTexts, normalizeBody } from '../../shared/protocol.ts'
import type { TeamAdmission, TeamCard, TeamComment, TeamProgress, TeamDeliveryShare, TeamMember, TeamResult, TeamState, TeamTlsFiles } from '../../shared/team.ts'
import { editJson, readJson } from './persistence.ts'
import { TeamSyncCursors, TEAM_SYNC_VERSION } from './sync.ts'
import { normalizeGitEvidence, normalizeDeliveryLinks, normalizeSharedPatch } from './delivery.ts'
import { uploadAttachment, downloadAttachment, exportTeamCards } from './assets.ts'
import { TeamEventHub, type TeamEventBinding } from './events.ts'

type StoredMember = TeamMember & { tokenHash: string; deviceId?: string }
// Private receipts, never returned by view() or member APIs. The session is
// hashed to retain a local audit reference without exposing conversation IDs.
type AgentDispatchReceipt = { cardId: string; inputHash: string; actorHash: string; at: number }
type StoredAdmission = Omit<TeamAdmission,'pairingCode'> & { tokenHash: string; deviceId: string }
type Ledger = { admissions?: StoredAdmission[]; schema: 1; serverId: string; members: StoredMember[]; cards: TeamCard[]; agentDispatches?: Record<string, AgentDispatchReceipt>; deliveries?: Record<string, TeamDeliveryShare & { attempt: string; memberId: string }> }
const initial = (): Ledger => ({ schema: 1, serverId: randomUUID(), members: [], cards: [] })
export class TeamError extends Error {
  constructor(public readonly status: number, message: string) { super(message) }
}
const reject = (status: number, message: string): never => { throw new TeamError(status, message) }
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
function str(body: Record<string, unknown>, key: string, limit = 200): string {
  const x = body[key]
  if (typeof x !== 'string' || x.trim().length === 0 || x.length > limit) return reject(400, 'Invalid ' + key)
  return x.trim()
}
function optional(body: Record<string, unknown>, key: string, limit: number): string {
  if (body[key] === undefined || body[key] === '') return ''
  return str(body, key, limit)
}
const findCard = (ledger: Ledger, id: unknown): TeamCard => ledger.cards.find(c => c.id === id) ?? reject(404, 'Task not found')
const findMember = (ledger: Ledger, id: unknown): StoredMember =>
  ledger.members.find(m => m.id === id && !m.revoked) ?? reject(404, 'Member not found or revoked')
function validateLedger(ledger: Ledger): void {
  if (ledger.schema !== 1 || typeof ledger.serverId !== 'string' || !Array.isArray(ledger.members) || !Array.isArray(ledger.cards)) reject(500, 'Invalid team ledger')
  if (ledger.admissions !== undefined && (!Array.isArray(ledger.admissions) || ledger.admissions.length>500)) reject(500,'Invalid team admissions')
  if (ledger.agentDispatches !== undefined && (!ledger.agentDispatches || typeof ledger.agentDispatches !== 'object' || Array.isArray(ledger.agentDispatches))) reject(500, 'Invalid agent dispatch receipts')
}
const admissionView = ({tokenHash,deviceId:_deviceId,...value}: StoredAdmission): TeamAdmission => ({...value,pairingCode:tokenHash.slice(0,12).toUpperCase()})
function visible(card: TeamCard, member: string): boolean { return card.status !== 'backlog' && !card.unpublishedCanceled && (card.lane === 'public' || card.lane === member) }
function neverExecuted(c: TeamCard): boolean { return !c.attempt && !c.result && !c.previousResults.length && !c.reviewFeedback }
function memberCard(card: TeamCard, member: string): TeamCard {
  if (card.assignee === member) return card
  const redact = ({ gitEvidence: _ignored, ...result }: TeamResult) => result
  return { ...card, ...(card.result ? {result: redact(card.result)} : {}), previousResults: card.previousResults.map(redact) }
}
function view(ledger: Ledger, seen: ReadonlyMap<string, number>, member?: string): TeamState {
  return { serverId: ledger.serverId, ...(member ? { memberId: member } : {}),
    members: ledger.members.filter(m => !member || m.id === member || !m.revoked).map(({ id, name, revoked }) => ({ id, name, revoked, ...(seen.has(id) && !revoked ? { lastSeenAt: seen.get(id) } : {}) })),
    cards: ledger.cards.filter(c => !member || visible(c, member)).map(c => member ? memberCard(c, member) : c) }
}
function bump(c: TeamCard): void { c.version++; c.updatedAt = Date.now() }
function checkVersion(c: TeamCard, body: Record<string, unknown>): void {
  if (body.ifVersion !== c.version) reject(409, 'Task changed; refresh and retry')
}
function checkAttempt(c: TeamCard, member: string, body: Record<string, unknown>): void {
  if (!visible(c, member)) reject(404, 'Task not found')
  if (c.assignee !== member || !c.attempt || c.attempt !== body.attempt) reject(409, 'Execution is no longer authorized')
}
/** Canonicalize agent dispatch before hashing. No actor-supplied permission,
 * status, attempt, credentials or execution settings are accepted. */
function agentDispatchInput(body: Record<string, unknown>) {
  const action = body.action
  if (action !== 'create' && action !== 'publish' && action !== 'assign') return reject(400, 'Invalid agent dispatch action')
  const allowed = ['action','target','memberId','requestId', ...(action === 'create' ? ['title','description','prompt','project','checklist'] : ['id','ifVersion'])]
  if (Object.keys(body).some(key => !allowed.includes(key))) return reject(400, 'Unexpected agent dispatch field')
  const requestId = str(body, 'requestId', 100)
  const target = body.target
  if (target !== 'member' && target !== 'public') return reject(400, 'Explicit target member or public required')
  if (target === 'public' && body.memberId !== undefined) return reject(400, 'Public pool dispatch must not specify a member')
  const memberId = target === 'member' ? str(body, 'memberId', 200) : undefined
  const common = { action, target, memberId, requestId }
  if (action === 'create') {
    if (!Array.isArray(body.checklist) || body.checklist.length > 30 || body.checklist.some(x => typeof x !== 'string')) return reject(400, 'Invalid checklist')
    let checklist: string[]
    try { checklist = checklistFromTexts(body.checklist as string[]).map(c => c.text) }
    catch { return reject(400, 'Invalid checklist (at most 30 nonempty items, each up to 200 characters)') }
    return { ...common, action, title: normalizeTitle(str(body,'title')), project: str(body,'project'),
      description: optional(body,'description',16000), prompt: normalizePrompt(optional(body,'prompt',8000)), checklist } as const
  }
  if (typeof body.ifVersion !== 'number' || !Number.isSafeInteger(body.ifVersion) || body.ifVersion < 1) return reject(400, 'Read card and supply its ifVersion')
  return { ...common, action, id: str(body,'id'), ifVersion: body.ifVersion } as const
}
function normalizeResult(body: Record<string, unknown>, c: TeamCard): TeamResult {
  const executionId = str(body, 'executionId', 200)
  const outcome = body.outcome
  if (outcome !== 'succeeded' && outcome !== 'failed' && outcome !== 'cancelled') return reject(400, 'Invalid outcome')
  if (!Array.isArray(body.checklist) || body.checklist.length !== c.checklist.length) return reject(400, 'Invalid checklist')
  const checked = body.checklist as unknown[]
  if (checked.some(v => typeof v !== 'boolean')) return reject(400, 'Invalid checklist')
  let gitEvidence
  try { if (body.gitEvidence !== undefined) gitEvidence = normalizeGitEvidence(body.gitEvidence) }
  catch { return reject(400, 'Invalid Git evidence') }
  const notes = body.checklistNotes
  if (notes !== undefined && (!Array.isArray(notes) || notes.length !== c.checklist.length)) return reject(400, 'Invalid checklist notes')
  return { executionId, outcome, ...(gitEvidence ? {gitEvidence} : {}), ...(body.report === undefined ? {} : { report: normalizeExecutionReport(body.report) }),
    checklist: c.checklist.map((text, i) => {
      const note = checklistNote(Array.isArray(notes) ? notes[i] : undefined, checked[i] === true)
      return { text, checked: checked[i] === true, ...(note !== undefined ? { note } : {}) }
    }) }
}

function checklistNote(raw: unknown, checked: boolean): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (!checked || typeof raw !== 'string' || !raw.trim() || raw.length > 400) return reject(400, 'Invalid checklist note')
  return raw.trim()
}

/** Accept only a complete DoD snapshot of the authoritative checklist.
 * Text/index alignment is by the fixed server-owned list, never by local
 * checklist IDs. New fields are absent from legacy progress requests. */
function liveProgress(c: TeamCard, body: Record<string, unknown>): TeamProgress {
  if (typeof body.localVersion !== 'number' || !Number.isSafeInteger(body.localVersion) || body.localVersion < 1) return reject(400, 'Invalid local progress version')
  if (typeof body.blocked !== 'boolean' || typeof body.waitingForHuman !== 'boolean') return reject(400, 'Invalid progress flags')
  const waitingReason = body.waitingReason
  if (waitingReason !== undefined && (!body.waitingForHuman || typeof waitingReason !== 'string' || !waitingReason.trim() || waitingReason.length > 500)) return reject(400, 'Invalid human wait reason')
  if (!Array.isArray(body.checklist) || body.checklist.length !== c.checklist.length) return reject(400, 'Invalid live checklist')
  const checklist = body.checklist
  return { blocked: body.blocked, waitingForHuman: body.waitingForHuman,
    ...(typeof waitingReason === 'string' ? { waitingReason: waitingReason.trim() } : {}),
    checklist: c.checklist.map((text, i) => {
      const item = checklist[i] as Record<string, unknown> | null
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.checked !== 'boolean'
        || Object.keys(item).some(k => k !== 'checked' && k !== 'note')) return reject(400, 'Invalid live checklist item')
      const note = checklistNote(item.note, item.checked)
      return { text, checked: item.checked, ...(note !== undefined ? { note } : {}) }
    }),
    localVersion: body.localVersion,
  }
}

/** Bounded append-only batch; validate the entire operation before mutating.
 * Prefix and source+attempt distinguish auto-replayed comments from normal
 * member/Leader comments. Stable IDs are derived locally, never session IDs. */
function liveComments(c: TeamCard, member: string, value: unknown): TeamComment[] {
  if (!Array.isArray(value) || value.length > 16) return reject(400, 'Invalid live comment batch (max 16)')
  const ids = new Set<string>(), novel: TeamComment[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(k => k !== 'requestId' && k !== 'text')) return reject(400, 'Invalid live comment')
    const id = str(item, 'requestId', 100)
    if (!/^agent-[a-f0-9]{64}$/.test(id) || ids.has(id)) return reject(400, 'Invalid live comment ID')
    ids.add(id)
    const text = normalizeBody(str(item, 'text', 4000))
    const prior = c.comments.find(x => x.id === id && x.author === member)
    if (prior) {
      if (prior.text !== text || prior.source !== 'agent' || prior.attempt !== c.attempt) return reject(409, 'Different live comment already recorded')
      continue
    }
    novel.push({ id, author: member, text, at: Date.now(), source: 'agent', attempt: c.attempt })
  }
  if (c.comments.length + novel.length > 500) return reject(400, 'Comment limit reached; explicit local comments retained')
  return novel
}

/** Admin commands are only exposed through the existing authenticated local DSH route.
 * Network API accepts member tokens exclusively; token hashes never leave this class. */
export class TeamAuthority {
  private readonly seen = new Map<string, number>()
  private readonly syncCursors = new TeamSyncCursors()
  private readonly eventListeners = new Set<() => void>()
  constructor(private file: string) {}
  async initialize(): Promise<void> { await editJson(this.file, initial, l => { validateLedger(l) }) }
  async state(): Promise<TeamState> {
    const ledger = await readJson(this.file, initial)
    validateLedger(ledger)
    return view(ledger, this.seen)
  }
  watchEventChanges(wake: () => void): () => void {
    this.eventListeners.add(wake)
    return () => { this.eventListeners.delete(wake) }
  }
  private async write<R>(edit: (ledger: Ledger) => R | Promise<R>): Promise<R> {
    const result = await editJson(this.file, initial, edit)
    // The listener only schedules a scoped read; never leak the mutation
    // itself and never emit before the atomic ledger rename succeeded.
    for (const wake of this.eventListeners) { try { wake() } catch { /* poll fallback */ } }
    return result
  }
  private eventStamp(ledger: Ledger, memberId: string): string {
    return digest(JSON.stringify([
      ledger.members.filter(m => !m.revoked).map(m => [m.id, m.name]),
      ledger.cards.filter(c => visible(c, memberId)).map(c => [c.id, c.version]),
    ]))
  }
  async authorizeEvent(token: string, deviceId: unknown): Promise<{ binding: TeamEventBinding; stamp: string }> {
    const ledger = await readJson(this.file, initial)
    validateLedger(ledger)
    const tokenHash = digest(token)
    const m = ledger.members.find(m => !m.revoked && m.tokenHash === tokenHash) ?? reject(401, 'Invalid or revoked member credential')
    if (typeof deviceId !== 'string' || !/^[a-f0-9-]{36}$/.test(deviceId)) return reject(400, 'Invalid device identity')
    // Streaming never binds a new invitation: state API establishes identity.
    if (!m.deviceId || m.deviceId !== deviceId) return reject(403, 'Connect and bind the member device first')
    return { binding: { serverId: ledger.serverId, memberId: m.id, deviceId, tokenHash }, stamp: this.eventStamp(ledger, m.id) }
  }
  async eventStamps(bindings: TeamEventBinding[]): Promise<Array<string | undefined>> {
    const ledger = await readJson(this.file, initial)
    validateLedger(ledger)
    return bindings.map(binding => {
      const valid = ledger.serverId === binding.serverId && ledger.members.some(m =>
        !m.revoked && m.id === binding.memberId && m.deviceId === binding.deviceId && m.tokenHash === binding.tokenHash)
      return valid ? this.eventStamp(ledger, binding.memberId) : undefined
    })
  }
  private authenticate(ledger: Ledger, token: string, body: Record<string, unknown>): string {
    const m = ledger.members.find(m => !m.revoked && m.tokenHash === digest(token)) ?? reject(401, 'Invalid or revoked member credential')
    const deviceId = str(body, 'deviceId', 100)
    if (!/^[a-f0-9-]{36}$/.test(deviceId)) reject(400, 'Invalid device identity')
    if (m.deviceId && m.deviceId !== deviceId) reject(403, 'Invitation already bound to another client')
    m.deviceId = deviceId
    this.seen.set(m.id, Date.now())
    return m.id
  }
  async admissions(): Promise<TeamAdmission[]> {
    const ledger = await readJson(this.file, initial); validateLedger(ledger)
    return (ledger.admissions ?? []).map(admissionView)
  }
  async pair(action: string, token: string, body: Record<string, unknown>): Promise<TeamAdmission> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return reject(401,'Invalid pairing credential')
    const tokenHash = digest(token), deviceId = str(body,'deviceId',100)
    if (!/^[a-f0-9-]{36}$/.test(deviceId)) return reject(400,'Invalid device identity')
    if (action==='pair-status') {
      const ledger=await readJson(this.file,initial);validateLedger(ledger)
      const existing=(ledger.admissions??[]).find(a=>a.tokenHash===tokenHash)
      if (!existing || existing.deviceId!==deviceId) return reject(404,'Pair request not found')
      return admissionView(existing)
    }
    return this.write(ledger => {
      validateLedger(ledger)
      const list = ledger.admissions ??= []
      const existing = list.find(a=>a.tokenHash===tokenHash)
      if (existing && existing.deviceId!==deviceId) return reject(403,'Pairing device mismatch')
      if (action==='pair-apply') {
        if (existing) return admissionView(existing)
        if (list.length>=500 || list.filter(a=>a.status==='pending').length>=100) return reject(409,'Pairing request limit reached')
        // Non-active identity has no task API access. The token stays hashed.
        const name=str(body,'name',64),device=str(body,'device',64)
        if (/[\x00-\x1f\x7f]/.test(name+device)) return reject(400,'Invalid pairing name')
        const item:StoredAdmission={id:randomUUID(),name,device,tokenHash,deviceId,status:'pending',submittedAt:Date.now()}
        list.push(item);return admissionView(item)
      }
      if (!existing) return reject(404,'Pair request not found')
      if (action==='pair-withdraw' && existing.status==='pending') existing.status='withdrawn'
      if (action==='pair-withdraw' && existing.status!=='withdrawn') return reject(409,'Pairing no longer pending')
      return admissionView(existing)
    })
  }
  async admin(action: string, body: Record<string, unknown>): Promise<unknown> {
    if (action === 'delivery-review') {
      const ledger = await readJson(this.file, initial)
      validateLedger(ledger)
      const c = findCard(ledger, body.id)
      if (!c.attempt || c.attempt !== body.attempt || !c.result || c.result.executionId !== body.executionId || !['in_review','done'].includes(c.status))
        return reject(409, 'Delivery no longer current')
      const d = ledger.deliveries?.[c.id]
      if (!d || d.attempt !== c.attempt || d.executionId !== c.result.executionId || d.memberId !== c.assignee) return null
      const {executionId, links, patch, sharedAt} = d
      return {executionId, links, ...(patch ? {patch} : {}), sharedAt}
    }
    return this.write(async ledger => {
      validateLedger(ledger)
      if (action === 'export') return exportTeamCards(ledger.cards, ledger.members, body, reject)
      if (action === 'pair-approve' || action === 'pair-reject') {
        const a=(ledger.admissions??[]).find(x=>x.id===body.id) ?? reject(404,'Pair request not found')
        const status=action==='pair-approve'?'approved':'rejected'
        if (a.status===status) return admissionView(a)
        if (a.status!=='pending') return reject(409,'Pairing decision conflict')
        if (action==='pair-approve') {
          if (body.confirm !== true || typeof body.pairingCode !== 'string' || body.pairingCode.toUpperCase()!==a.tokenHash.slice(0,12).toUpperCase()) return reject(400,'Compare pairing code before approving')
          if (ledger.members.length>=200 || ledger.members.some(m=>m.tokenHash===a.tokenHash)) return reject(409,'Member limit or duplicate credential')
          a.memberId=randomUUID()
          ledger.members.push({id:a.memberId,name:a.name,revoked:false,tokenHash:a.tokenHash,deviceId:a.deviceId})
        }
        a.status=status;return admissionView(a)
      }
      if (action === 'invite') {
        const name = str(body, 'name')
        if (ledger.members.length >= 200) reject(400, 'Member limit reached')
        const token = randomBytes(32).toString('base64url')
        const m = { id: randomUUID(), name, revoked: false, tokenHash: digest(token) }
        ledger.members.push(m)
        return { id: m.id, name, token }
      }
      if (action === 'rotate') {
        const m = findMember(ledger, body.memberId)
        const token = randomBytes(32).toString('base64url')
        m.tokenHash = digest(token)
        this.seen.delete(m.id)
        // Preserve member and device identity (including in-flight grants).
        return { id: m.id, name: m.name, token }
      }
      if (action === 'revoke') {
        const m = findMember(ledger, body.memberId)
        m.revoked = true
        this.seen.delete(m.id)
        // Freeze possibly running grants. A human must verify the execution
        // is stopped before releasing the public card or canceling it.
        for (const a of ledger.admissions??[]) if (a.memberId===m.id) a.status='revoked'
        for (const c of ledger.cards) if (c.assignee===m.id && !['done','canceled','backlog'].includes(c.status)) {c.frozen='revoked';bump(c)}
        return { revoked: true }
      }
      if (action === 'create') {
        if (ledger.cards.length >= 5000) reject(400, 'Team task limit reached')
        const lane = body.lane === 'public' ? 'public' : findMember(ledger, body.lane).id
        const assignee = lane !== 'public' ? lane : body.assignee ? findMember(ledger, body.assignee).id : undefined
        if (!Array.isArray(body.checklist) || body.checklist.some(x => typeof x !== 'string')) reject(400, 'Invalid checklist')
        const checklist = checklistFromTexts(body.checklist as string[]).map(c => c.text)
        const requestId = str(body, 'requestId', 100)
        const id = 'team-' + digest(ledger.serverId + ':' + requestId).slice(0, 32)
        const existing = ledger.cards.find(c => c.id === id)
        if (existing) return existing
        const now = Date.now()
        const card: TeamCard = { id, title: normalizeTitle(str(body, 'title')), description: optional(body, 'description', 16000),
          prompt: normalizePrompt(optional(body, 'prompt', 8000)), project: str(body, 'project'),
          lane, assignee, status: body.backlog === true ? 'backlog' : 'todo', checklist, version: 1,
          previousResults: [], comments: [], createdAt: now, updatedAt: now }
        ledger.cards.push(card)
        return card
      }
      const c = findCard(ledger, body.id)
      if (action === 'attachment-upload') return uploadAttachment(this.file + '.attachments', ledger, c, 'Leader', body, reject)
      if (action === 'attachment-download') return downloadAttachment(this.file + '.attachments', c, body.attachmentId, reject)
      if (action === 'comment') { this.comment(c, 'Leader', body); return c }
      checkVersion(c, body)
      if (action === 'verify-stop') {
        if (c.frozen !== 'revoked' || body.confirm !== true || !c.assignee) return reject(409,'Explicit stop verification required')
        const reason = str(body,'text',2000)
        this.comment(c,'Leader',{...body,text:reason})
        // Private work stays private; only a public lane can return to pool.
        if (body.target==='pool' && c.lane==='public') {
          if (c.result) c.previousResults.push(c.result)
          if (c.previousResults.length>20) c.previousResults.shift()
          c.status='todo';c.assignee=undefined;c.result=undefined
        } else if (body.target==='cancel') c.status='canceled'
        else return reject(400,'Invalid verified stop target')
        delete c.frozen;delete c.attempt;delete c.dispatch;delete c.progress
        if (ledger.deliveries) delete ledger.deliveries[c.id]
        bump(c);return c
      }
      if (c.frozen) return reject(409,'Task frozen until human verifies stop')
      if (action === 'edit' && ['backlog','todo'].includes(c.status) && neverExecuted(c)) {
        // Preserve visibility/assignment and ID; edit only before the first grant.
        c.title = normalizeTitle(str(body, 'title'))
        c.description = optional(body, 'description', 16000)
        c.prompt = normalizePrompt(optional(body, 'prompt', 8000))
        c.project = str(body, 'project')
        if (!Array.isArray(body.checklist) || body.checklist.some(x => typeof x !== 'string')) reject(400, 'Invalid checklist')
        c.checklist = checklistFromTexts(body.checklist as string[]).map(x => x.text)
      } else if (action === 'publish' && c.status === 'backlog') {
        if (c.assignee) findMember(ledger, c.assignee)
        c.status = 'todo'
      }
      else if (action === 'accept' && c.status === 'in_review' && c.result?.outcome === 'succeeded') c.status = 'done'
      else if (action === 'reject' && c.status === 'in_review') {
        this.comment(c, 'Leader', body)
        c.reviewFeedback = c.comments.find(x => x.id === body.requestId && x.author === 'Leader')
        if (c.result) c.previousResults.push(c.result); if (c.previousResults.length > 20) c.previousResults.shift()
        c.result = undefined; c.attempt = undefined; c.dispatch = undefined; c.status = 'todo'; c.progress = undefined
        if (ledger.deliveries) delete ledger.deliveries[c.id]
      } else if (action === 'assign' && (c.status === 'todo' || c.status === 'backlog') && c.lane === 'public' && neverExecuted(c)) {
        c.assignee = body.assignee ? findMember(ledger, body.assignee).id : undefined
      } else if (action === 'cancel' && c.status !== 'done' && c.status !== 'canceled') {
        // Canceling a draft must not accidentally publish its private content.
        // Old canceled cards are not reclassified (their provenance is unknown).
        if (c.status === 'backlog') c.unpublishedCanceled = true
        c.status = 'canceled'; c.attempt = undefined; c.dispatch = undefined; c.progress = undefined
        if (ledger.deliveries) delete ledger.deliveries[c.id]
      } else return reject(409, 'Invalid Leader transition')
      bump(c)
      return c
    })
  }
  /** Called ONLY by the Leader runtime's guarded local-agent entrypoint.
   * This is deliberately not an admin action or a member HTTP operation.
   * A durable receipt and the card change are committed in the same lock /
   * rename, so a timeout/restart cannot duplicate a logical dispatch. */
  async agentDispatch(sessionId: string, body: Record<string, unknown>): Promise<{ card: TeamCard; replayed: boolean }> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return reject(403, 'Leader agent session required')
    const input = agentDispatchInput(body)
    const requestKey = digest(input.requestId)
    const inputHash = digest(JSON.stringify(input))
    return this.write(ledger => {
      validateLedger(ledger)
      const prior = ledger.agentDispatches?.[requestKey]
      if (prior) {
        if (prior.inputHash !== inputHash) return reject(409, 'Dispatch requestId already used for different input; do not overwrite or create a duplicate')
        return { card: findCard(ledger, prior.cardId), replayed: true }
      }
      if (Object.keys(ledger.agentDispatches ?? {}).length >= 20000) return reject(409, 'Agent dispatch receipt limit reached')
      const assignee = input.memberId === undefined ? undefined : findMember(ledger, input.memberId).id
      let card: TeamCard
      if (input.action === 'create') {
        if (ledger.cards.length >= 5000) return reject(400, 'Team task limit reached')
        const now = Date.now()
        card = { id: 'team-agent-' + digest(ledger.serverId + ':' + input.requestId).slice(0,32),
          title: input.title, description: input.description, prompt: input.prompt, project: input.project, checklist: input.checklist,
          lane: assignee ?? 'public', assignee, status: 'todo', version: 1,
          previousResults: [], comments: [], createdAt: now, updatedAt: now }
        // The separate ID prefix cannot collide with GUI request-derived IDs.
        if (ledger.cards.some(c => c.id === card.id)) return reject(409, 'Dispatch identity conflict; refresh before retrying')
        ledger.cards.push(card)
      } else {
        card = findCard(ledger, input.id)
        checkVersion(card, input)
        if (!neverExecuted(card)) return reject(409, 'Agent cannot reassign or retry work with execution history')
        if (input.action === 'publish' && card.status !== 'backlog') return reject(409, 'Only unpublished backlog may be published')
        if (input.action === 'assign' && (card.status !== 'todo' || card.lane !== 'public')) return reject(409, 'Only a never-started public todo may be assigned')
        if (card.lane !== 'public' && card.lane !== assignee) return reject(409, 'Private lane must retain its original member')
        // Publishing/assigning an existing public card retains public visibility.
        // Never silently turn an existing public task private or move a private one.
        const changed = card.assignee !== assignee || card.status === 'backlog'
        card.assignee = assignee
        card.status = 'todo'
        if (changed) bump(card)
      }
      ledger.agentDispatches ??= {}
      ledger.agentDispatches[requestKey] = { cardId: card.id, inputHash, actorHash: digest(ledger.serverId + ':' + sessionId), at: Date.now() }
      return { card, replayed: false }
    })
  }

  private comment(c: TeamCard, author: string, body: Record<string, unknown>): void {
    const id = str(body, 'requestId', 100)
    if (/^agent-[a-f0-9]{64}$/.test(id)) return reject(400, 'Reserved live comment ID')
    if (c.comments.some(x => x.id === id && x.author === author)) return
    if (c.comments.length >= 500) reject(400, 'Comment limit reached')
    c.comments.push({ id, author, text: normalizeBody(str(body, 'text', 4000)), at: Date.now() })
    bump(c)
  }
  private memberView(ledger: Ledger, member: string, body: Record<string, unknown>): unknown {
    const state = view(ledger, this.seen, member)
    if (body.sync !== TEAM_SYNC_VERSION) return state
    const m = findMember(ledger, member)
    const scope = digest(JSON.stringify([ledger.serverId, m.id, m.tokenHash, m.deviceId]))
    return this.syncCursors.reply(state, scope, body.cursor)
  }
  async member(action: string, token: string, body: Record<string, unknown>): Promise<unknown> {
    if (action === 'state') {
      const ledger = await readJson(this.file, initial)
      validateLedger(ledger)
      const bound = ledger.members.find(m => !m.revoked && m.tokenHash === digest(token))
      if (bound?.deviceId && bound.deviceId === body.deviceId) {
        this.seen.set(bound.id, Date.now())
        return this.memberView(ledger, bound.id, body)
      }
    }
    return this.write(async ledger => {
      validateLedger(ledger)
      const member = this.authenticate(ledger, token, body)
      if (action === 'state') return this.memberView(ledger, member, body)
      if (action === 'export') { const state = view(ledger, this.seen, member); return exportTeamCards(state.cards, state.members, body, reject) }
      const c = findCard(ledger, body.id)
      if (!visible(c, member)) return reject(404, 'Task not found')
      if (c.frozen && action!=='attachment-download') return reject(409,'Task frozen until human verifies stop')
      if (action === 'attachment-upload') {
        if (c.assignee !== member) return reject(403, 'Only the assigned member or Leader may upload attachments')
        return uploadAttachment(this.file + '.attachments', ledger, c, member, body, reject)
      }
      if (action === 'attachment-download') return downloadAttachment(this.file + '.attachments', c, body.attachmentId, reject)
      if (action === 'comment') { this.comment(c, member, body); return memberCard(c, member) }
      if (action === 'claim') {
        // Retry of a lost response recovers the same grant, never a new attempt.
        if (c.status === 'in_progress' && c.assignee === member && c.attempt) return c
        checkVersion(c, body)
        if (c.status !== 'todo' || (c.assignee !== undefined && c.assignee !== member)) return reject(409, 'Task unavailable')
        c.assignee = member; c.attempt = randomUUID(); c.dispatch = 'claimed'; c.status = 'in_progress'
        if (c.result) { c.previousResults.push(c.result); if (c.previousResults.length > 20) c.previousResults.shift(); c.result = undefined }
        c.progress = undefined; bump(c); return c
      }
      checkAttempt(c, member, body)
      if (action === 'delivery-share') {
        if (body.confirm !== true || c.status !== 'in_review' || c.result?.executionId !== body.executionId)
          return reject(409, 'Explicit share of the current submitted delivery required')
        let links: string[], patch: string | undefined
        try { links = normalizeDeliveryLinks(body.links); patch = normalizeSharedPatch(body.patch) }
        catch { return reject(400, 'Invalid links or text patch') }
        if ((!links.length && !patch) || (patch && !c.result?.gitEvidence)) return reject(400, 'No shareable delivery')
        const existing = ledger.deliveries?.[c.id]
        if (existing && existing.attempt === c.attempt && JSON.stringify(existing.links) === JSON.stringify(links) && existing.patch === patch) return {shared: true}
        checkVersion(c, body)
        ledger.deliveries ??= {}
        if (!existing && Object.keys(ledger.deliveries).length >= 100) return reject(400, 'Shared delivery storage limit reached')
        ledger.deliveries[c.id] = {attempt: c.attempt!, memberId: member, executionId: c.result!.executionId, links, ...(patch ? {patch} : {}), sharedAt: Date.now()}
        if (Buffer.byteLength(JSON.stringify(ledger.deliveries)) > 4 * 1024 * 1024) return reject(413, 'Shared delivery storage byte limit reached')
        bump(c)
        return {shared: true}
      }
      if (action === 'begin') {
        // A server-side start fence is set BEFORE invoking local DSH. A
        // lost response can be retried for the same grant, but not released.
        if (c.status !== 'in_progress') reject(409, 'Task no longer running')
        if (c.dispatch === 'claimed') { c.dispatch = 'starting'; bump(c) }
        else if (c.dispatch !== 'starting' && c.dispatch !== 'running') reject(409, 'Invalid dispatch state')
        return c
      }
      if (action === 'release') {
        // Only first grants that have never started can return to the pool.
        checkVersion(c, body)
        if (c.lane !== 'public' || c.status !== 'in_progress' || c.dispatch !== 'claimed' || c.result || c.previousResults.length || c.reviewFeedback)
          reject(409, 'Execution may have started; cannot release this grant')
        c.status = 'todo'; c.attempt = undefined; c.dispatch = undefined; c.progress = undefined
        if (c.lane === 'public') c.assignee = undefined
        bump(c); return c
      }
      if (action === 'live') {
        // checkAttempt ran above: no new input after cancel/review/reassignment,
        // or before begin fences the grant. The server owns acceptance.
        if (c.status !== 'in_progress' || !['starting','running'].includes(c.dispatch ?? '')) return reject(409, 'Execution has not begun or is no longer running')
        if (Object.keys(body).some(k => !['deviceId','id','attempt','localVersion','blocked','waitingForHuman','waitingReason','checklist','comments'].includes(k))) return reject(400, 'Unexpected live field')
        const progress = liveProgress(c, body)
        if (c.progress?.localVersion !== undefined && (progress.localVersion! < c.progress.localVersion
          || (progress.localVersion === c.progress.localVersion && JSON.stringify(progress) !== JSON.stringify(c.progress)))) return reject(409, 'Stale or conflicting local progress version')
        const comments = liveComments(c, member, body.comments)
        if (comments.length || c.dispatch !== 'running' || JSON.stringify(progress) !== JSON.stringify(c.progress)) {
          c.progress = progress; c.comments.push(...comments); c.dispatch = 'running'; bump(c)
        }
        return c
      }
      if (action === 'report') {
        const result = normalizeResult(body, c)
        if (c.result) {
          if (JSON.stringify(c.result) !== JSON.stringify(result)) return reject(409, 'Different report already recorded')
          return c
        }
        if (c.status !== 'in_progress' || !['starting','running'].includes(c.dispatch ?? '')) return reject(409, 'Execution has not begun or is no longer running')
        c.result = result; c.dispatch = 'settled'
        // A failed/aborted run is never accepted. The same member can explicitly retry.
        c.status = result.outcome === 'succeeded' ? 'in_review' : 'todo'
        c.progress = undefined; bump(c); return c
      }
      if (action === 'progress') {
        if (c.status !== 'in_progress' || !['starting','running'].includes(c.dispatch ?? '')) return reject(409, 'Execution has not begun or is no longer running')
        // Legacy clients can still update both flags on grants without a live
        // snapshot; an older request must not overwrite a versioned one.
        if (c.progress?.localVersion !== undefined) return c
        const progress = { blocked: body.blocked === true, waitingForHuman: body.waitingForHuman === true }
        if (c.dispatch !== 'running' || JSON.stringify(progress) !== JSON.stringify(c.progress)) { c.dispatch = 'running'; c.progress = progress; bump(c) }
        return c
      }
      return reject(404, 'Unknown team operation')
    })
  }
}

const limit = 256 * 1024
export async function teamBody(req: IncomingMessage, action?: string): Promise<Record<string, unknown>> {
  if (req.method !== 'POST' || !/^application\/json(?:;|$)/i.test(String(req.headers['content-type']))) return reject(415, 'JSON POST required')
  let length = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const b = Buffer.from(chunk); length += b.length
    if (length > (action === 'attachment-upload' ? 1536 * 1024 : limit)) return reject(413, 'Body too large')
    chunks.push(b)
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) return reject(400, 'Invalid JSON object')
  return data
}
export function teamJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(status < 400 ? { ok: true, value } : { ok: false, error: { code: 'team_error', message: value } }))
}
export function teamFailure(res: ServerResponse, error: unknown): void {
  const status = error instanceof TeamError ? error.status : error instanceof SyntaxError ? 400 : 500
  // Don't serialize unexpected filesystem/transport paths or stack traces.
  const message = error instanceof TeamError ? error.message : 'Invalid request or team storage unavailable'
  if (!res.headersSent) teamJson(res, status, message)
  else res.end()
}
const teamEventHubs = new WeakMap<TeamListenerServer, TeamEventHub>()
/** End authenticated event streams before closing a listener, including HTTPS. */
export async function closeTeamServer(server: TeamListenerServer | undefined): Promise<void> {
  if (!server) return
  teamEventHubs.get(server)?.close()
  await closeTeamListener(server)
}
export async function startTeamServer(authority: TeamAuthority, port: number, host = '127.0.0.1', tls?: TeamTlsFiles): Promise<TeamListenerServer> {
  let config: ReturnType<typeof validateTeamListener>
  try { config = validateTeamListener(host, tls) } catch (err) { return reject(400, (err as Error).message) }
  await authority.initialize()
  const events = new TeamEventHub(authority, reject)
  const pairBuckets=new Map<string,{at:number,count:number}>()
  let server: TeamListenerServer
  try { server = await makeTeamListener(config, (req, res) => {
    void (async () => {
      const match = /^\/v1\/(state|claim|begin|release|report|progress|live|comment|delivery-share|attachment-upload|attachment-download|export|events|pair-apply|pair-status|pair-withdraw)$/.exec(req.url ?? '')
      if (!match) return reject(404, 'Unknown team operation')
      if (req.headers.origin) return reject(403,'Peer API is host-to-host only')
      if (match[1]!.startsWith('pair-')) {
        const now=Date.now(),ip=req.socket.remoteAddress??''
        for (const [key,bucket] of pairBuckets) if (now-bucket.at>60000) pairBuckets.delete(key)
        if (!pairBuckets.has(ip)) {
          if (pairBuckets.size>=512) return reject(429,'Pairing temporarily busy')
          pairBuckets.set(ip,{at:now,count:0})
        }
        if (++pairBuckets.get(ip)!.count>120) return reject(429,'Pairing temporarily busy')
      }
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
      if (!token) return reject(401, 'Member credential required')
      if (match[1] === 'events') return events.open(req, res, token)
      if (match[1]!.startsWith('pair-') && !config.tls) return reject(403,'Direct HTTPS required for pairing')
      const body=await teamBody(req,match[1]!)
      const value = match[1]!.startsWith('pair-') ? await authority.pair(match[1]!,token,body) : await authority.member(match[1]!,token,body)
      teamJson(res, 200, value)
    })().catch(error => teamFailure(res, error))
  }) } catch (err) { events.close(); throw err }
  server.maxConnections = 100
  teamEventHubs.set(server, events)
  server.once('close', () => events.close())
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, config.host, () => { server.off('error', reject); resolve() }) })
  } catch (err) { events.close(); throw err }
  return server
}
