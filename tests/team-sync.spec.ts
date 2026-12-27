import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamAuthority, startTeamServer } from '../src/host/team/server.ts'
import { TeamRuntime } from '../src/host/team/runtime.ts'
import { TeamSyncCursors, applyTeamSync, type TeamSyncReply } from '../src/host/team/sync.ts'
import { atomicJson, editJson } from '../src/host/team/persistence.ts'
import type { TaskStore } from '../src/host/store.ts'
import type { ExecutionService } from '../src/host/execution.ts'
import type { WorkspaceFace } from '../src/host/tools.ts'
import type { TeamCard, TeamLocalState, TeamState } from '../src/shared/team.ts'

let dir: string, file: string, authority: TeamAuthority
type Actor = { id: string; token: string; deviceId: string }
let a: Actor, b: Actor
const invite = async (name: string): Promise<Actor> => ({ ...await authority.admin('invite', { name }) as Omit<Actor, 'deviceId'>, deviceId: randomUUID() })
const create = (lane = 'public', extra = {}) => authority.admin('create', {
  title: 'Team task', project: 'app', lane, checklist: ['test'], requestId: randomUUID(), ...extra,
}) as Promise<TeamCard>
const state = (who: Actor) => authority.member('state', who.token, { deviceId: who.deviceId }) as Promise<TeamState>
const poll = (who: Actor, cursor?: unknown) => authority.member('state', who.token, {
  deviceId: who.deviceId, sync: 1, ...(cursor === undefined ? {} : { cursor }),
}) as Promise<TeamSyncReply>
const editCards = (fn: (cards: TeamCard[]) => void) => editJson(file, () => { throw Error('missing') }, (l: { cards: TeamCard[] }) => fn(l.cards))
const changed = (c: TeamCard) => { c.version++; c.updatedAt++ }
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-team-sync-'))
  file = join(dir, 'server.json')
  authority = new TeamAuthority(file)
  await authority.initialize()
  a = await invite('A'); b = await invite('B')
})
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }) })

describe('scoped team sync revisions', () => {
  it('opt-in full then empty delta reuses cursor; legacy state unchanged; wrong-member cursor never leaks private or hidden IDs', async () => {
    const privateA = await create(a.id), privateB = await create(b.id), publicCard = await create()
    const draft = await create('public', { backlog: true })
    const full = await poll(a)
    expect(full.kind).toBe('full')
    expect(full.cards.map(c => c.id)).toEqual([privateA.id, publicCard.id])
    const legacy = await state(a)
    expect(Object.keys(legacy).sort()).toEqual(['cards','memberId','members','serverId'])
    expect(legacy.cards).toEqual(full.cards)
    const empty = await poll(a, full.cursor)
    expect(empty).toMatchObject({ kind: 'delta', cursor: full.cursor, baseCursor: full.cursor, cards: [], removed: [] })
    const base = applyTeamSync(full)
    expect(applyTeamSync(empty, base).state.cards).toBe(base.state.cards)
    expect(() => applyTeamSync({ ...empty, cursor: '' }, base)).toThrow()
    expect(() => applyTeamSync({ ...empty, baseCursor: randomUUID() }, base)).toThrow()
    const other = await poll(b, full.cursor)
    expect(other.kind).toBe('full')
    expect(other.cards.map(c => c.id)).toEqual([privateB.id, publicCard.id])
    const own = JSON.stringify(empty), wrong = JSON.stringify(other)
    expect(own).not.toContain(privateB.id)
    expect(own).not.toContain(draft.id)
    expect(wrong).not.toContain(privateA.id)
    expect(wrong).not.toContain(a.token)
    expect(wrong).not.toContain(b.token)
  })
  it('coalesces several version advances, handles removal and visibility transitions, and preserves publication order', async () => {
    const draft = await create('public', { backlog: true })
    const p = await create('public'), q = await create(a.id), extra = await create('public')
    const fullA = await poll(a), fullB = await poll(b)
    const first = await authority.admin('publish', { id: draft.id, ifVersion: draft.version }) as TeamCard
    // Independent writer shares the durable ledger, not the cursor cache.
    const other = new TeamAuthority(file)
    const update = await other.admin('edit', { id: p.id, ifVersion: p.version, title: 'new', project: p.project, checklist: p.checklist }) as TeamCard
    await other.admin('comment', { id: p.id, requestId: 'comment', text: 'changed again' })
    // Future storage deletion/visibility changes must not retain stale data.
    await editCards(cards => {
      cards.splice(cards.findIndex(c => c.id === q.id), 1)
      const moving = cards.find(c => c.id === extra.id)!
      moving.lane = b.id; moving.assignee = b.id; changed(moving)
    })
    const deltaA = await poll(a, fullA.cursor), deltaB = await poll(b, fullB.cursor)
    expect(deltaA.kind).toBe('delta')
    expect(deltaA.cards.map(c => c.id)).toEqual([first.id, update.id])
    expect(deltaA.cards[1]!.version).toBe(update.version + 1)
    if (deltaA.kind !== 'delta') throw Error('expected delta')
    expect(deltaA.removed).toEqual([q.id, extra.id])
    expect(deltaA.order).toEqual([draft.id, p.id])
    expect(JSON.stringify(deltaA)).not.toContain('"' + b.token + '"')
    expect(deltaB.kind).toBe('delta')
    expect(deltaB.cards.map(c => c.id)).toEqual([draft.id, p.id, extra.id])
    const appliedA = applyTeamSync(deltaA, applyTeamSync(fullA))
    const appliedB = applyTeamSync(deltaB, applyTeamSync(fullB))
    expect(appliedA.state.cards).toEqual((await state(a)).cards)
    expect(appliedB.state.cards).toEqual((await state(b)).cards)
    // A racing/late client retaining its old cursor can retry the same view.
    const lostAck = await poll(a, fullA.cursor)
    expect(lostAck.kind).toBe('delta')
    expect(applyTeamSync(lostAck, applyTeamSync(fullA)).state.cards).toEqual(appliedA.state.cards)
    expect(fullA.cards.map(c => c.id)).toEqual([p.id, q.id, extra.id])
  })
  it('forces full fallback on roster change, rotation, unknown cursor, restart or rolled back card version', async () => {
    const c = await create(a.id)
    const v1 = await poll(a)
    const update = await authority.admin('comment', { id: c.id, requestId: 'c1', text: 'x' }) as TeamCard
    const v2 = await poll(a, v1.cursor)
    expect(v2.kind).toBe('delta')
    await editCards(cards => { cards[0]!.version = update.version - 1 })
    const rollback = await poll(a, v2.cursor)
    expect(rollback.kind).toBe('full')
    expect(rollback.cards[0]!.version).toBe(c.version)
    const newMember = await invite('C')
    const rosterChanged = await poll(a, rollback.cursor)
    expect(rosterChanged.kind).toBe('full')
    expect(rosterChanged.members.map(m => m.id)).toContain(newMember.id)
    await authority.admin('revoke', { memberId: newMember.id })
    const revoked = await poll(a, rosterChanged.cursor)
    expect(revoked.kind).toBe('full')
    expect(revoked.members.map(m => m.id)).not.toContain(newMember.id)
    const rotated = await authority.admin('rotate', { memberId: a.id }) as Omit<Actor, 'deviceId'>
    await expect(poll(a, revoked.cursor)).rejects.toMatchObject({ status: 401 })
    a = { ...a, token: rotated.token }
    const rot = await poll(a, revoked.cursor)
    expect(rot.kind).toBe('full')
    expect(rot.memberId).toBe(a.id)
    expect((await poll(a, 'nonsense')).kind).toBe('full')
    expect((await poll(a, randomUUID())).kind).toBe('full')
    expect((await poll(a, { cursor: rot.cursor })).kind).toBe('full')
    authority = new TeamAuthority(file)
    expect((await poll(a, rot.cursor)).kind).toBe('full')
    await expect(authority.member('state', a.token, { deviceId: randomUUID(), sync: 1, cursor: rot.cursor })).rejects.toMatchObject({ status: 403 })
  })
  it('canceling unpublished drafts does not disclose them through full, delta or guessed-ID operations', async () => {
    const draft = await create('public', { backlog: true, title: 'Secret draft' })
    const privateDraft = await create(a.id, { backlog: true, title: 'Secret private draft' })
    const published = await create('public')
    const initialA = await poll(a), initialB = await poll(b)
    await authority.admin('cancel', { id: draft.id, ifVersion: draft.version })
    await authority.admin('cancel', { id: privateDraft.id, ifVersion: privateDraft.version })
    await authority.admin('cancel', { id: published.id, ifVersion: published.version })
    for (const [who, cursor] of [[a, initialA.cursor], [b, initialB.cursor]] as const) {
      const delta = await poll(who, cursor)
      expect(delta.kind).toBe('delta')
      expect(delta.cards.map(c => c.id)).toEqual([published.id])
      expect(delta.cards[0]?.status).toBe('canceled')
      const full = await state(who)
      expect(full.cards.map(c => c.id)).toEqual([published.id])
      for (const hidden of [draft, privateDraft]) for (const action of ['claim', 'report', 'progress', 'comment', 'begin', 'release']) {
        await expect(authority.member(action, who.token, { deviceId: who.deviceId, id: hidden.id,
          ifVersion: hidden.version, requestId: 'guess', text: 'bad' })).rejects.toMatchObject({ status: 404 })
      }
    }
    expect((await authority.state()).cards.filter(c=>c.unpublishedCanceled).map(c=>c.id)).toEqual([draft.id, privateDraft.id])
    authority = new TeamAuthority(file)
    expect((await poll(a)).cards.map(c=>c.id)).toEqual([published.id])
  })
  it('real HTTP opt-in delta preserves old clients and rejects anonymous requests', async () => {
    await create(a.id)
    const listener = await startTeamServer(authority, 0)
    try {
      const url = 'http://127.0.0.1:' + (listener.address() as { port: number }).port + '/v1/state'
      const fetchState = (body: object, token?: string) => fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ deviceId: a.deviceId, ...body }),
      })
      expect((await fetchState({ sync: 1 })).status).toBe(401)
      const initial = (await (await fetchState({ sync: 1 }, a.token)).json()).value
      const legacy = (await (await fetchState({}, a.token)).json()).value
      expect(legacy).not.toHaveProperty('kind')
      expect(legacy.cards).toEqual(initial.cards)
      const noChange = (await (await fetchState({ sync: 1, cursor: initial.cursor }, a.token)).json()).value
      expect(noChange).toMatchObject({ kind: 'delta', cursor: initial.cursor, cards: [], removed: [] })
    } finally {
      listener.closeAllConnections(); await new Promise<void>(resolve => listener.close(() => resolve()))
    }
  })
})

describe('bounded cursor bookkeeping and delta validation', () => {
  it('limits cursor count, retained card references and per-member history; expires abandoned cursors but not active unchanged poll', async () => {
    let now = 0
    const feed = new TeamSyncCursors({ maxCursors: 3, maxCardRefs: 4, maxPerScope: 2, ttlMs: 100 }, () => now)
    await create(a.id); await create()
    const s = await state(a)
    const init = feed.reply(s, 'A', undefined)
    now = 75
    expect(feed.reply(s, 'A', init.cursor)).toMatchObject({kind:'delta', cursor:init.cursor})
    now = 149
    expect(feed.reply(s, 'A', init.cursor)).toMatchObject({kind:'delta', cursor:init.cursor})
    const s2 = structuredClone(s); changed(s2.cards[0]!)
    const c2 = feed.reply(s2, 'A', init.cursor)
    expect(c2.kind).toBe('delta')
    const s3 = structuredClone(s2); changed(s3.cards[0]!)
    const c3 = feed.reply(s3, 'A', c2.cursor)
    expect(c3.kind).toBe('delta')
    const unknown = feed.reply(s3, 'A', init.cursor)
    expect(unknown.kind).toBe('full')
    // A 2-card new scope evicts an old pair under the card-reference budget.
    const bFull = feed.reply(s, 'B', undefined)
    expect(bFull.kind).toBe('full')
    now = 250
    expect(feed.reply(s, 'B', bFull.cursor).kind).toBe('full')
  })
  it('rejects malformed deltas rather than corrupting a committed snapshot and accepts legacy full response', async () => {
    const c = await create()
    const first = await poll(a)
    const base = applyTeamSync(first)
    await authority.admin('comment', { id: c.id, requestId: 'x', text: 'x' })
    const delta = await poll(a, first.cursor)
    if (delta.kind !== 'delta') throw Error('expected delta')
    for (const malformed of [
      { ...delta, baseCursor: randomUUID() },
      { ...delta, memberId: b.id },
      { ...delta, removed: [randomUUID()] },
      { ...delta, removed: [c.id] },
      { ...delta, cards: [base.state.cards[0]] },
      { ...delta, cards: [delta.cards[0], delta.cards[0]] },
      { ...delta, cards: [{ ...delta.cards[0], lane: b.id }] },
      { ...delta, order: [] },
      { ...delta, cursor: base.cursor },
    ]) expect(() => applyTeamSync(malformed, base)).toThrow('Invalid team synchronization response')
    expect(() => applyTeamSync(delta)).toThrow()
    expect(base.state.cards[0]!.version).toBe(c.version)
    const legacy = applyTeamSync(await state(a), base)
    expect(legacy.cursor).toBeUndefined()
    expect(legacy.state.cards).toEqual(applyTeamSync(delta, base).state.cards)
  })
  it('496 realistic cards benchmark: empty delta and one edit avoid resending unchanged payloads', async () => {
    const card = await create('public', { description: 'details '.repeat(450), prompt: 'prompt '.repeat(180) })
    await editCards(cards => {
      for (let i = 1; i < 496; i++) cards.push({ ...structuredClone(card), id: 'card-' + i, title: 'Team task ' + i, comments: [
        { id: 'note', author: 'Leader', text: 'validation feedback '.repeat(20), at: card.createdAt },
      ] })
    })
    const size = (x: unknown) => Buffer.byteLength(JSON.stringify({ ok: true, value: x }))
    const full = await poll(a)
    expect(full.cards.length).toBe(496)
    const empty = await poll(a, full.cursor)
    await authority.admin('comment', { id: card.id, requestId: 'one', text: 'One change' })
    const one = await poll(a, empty.cursor)
    expect(one.kind).toBe('delta'); expect(one.cards).toHaveLength(1)
    expect(size(empty)).toBeLessThan(size(full) / 1000)
    expect(size(one)).toBeLessThan(size(full) / 100)
    console.info('496-card team-sync bytes:', { full: size(full), unchanged: size(empty), oneChange: size(one) })
  })
})

describe('runtime incremental synchronization', () => {
  it('commits cursor only after reconciliation, retries failed base and requests full on malformed delta; old peer interoperates', async () => {
    const c = await create()
    const appliedBodies: Array<Record<string, unknown>> = []
    let failSync = false, corrupt = false, oldPeer = false
    const syncFromDisk = vi.fn(async () => { if (failSync) { failSync = false; throw new Error('local disk unavailable') } })
    const store = { syncFromDisk, get: () => undefined } as unknown as TaskStore
    const execution = {} as ExecutionService
    const workspaces = { list: () => [], get: () => undefined } as unknown as WorkspaceFace
    // Exercise runtime.request entry point and actual authority while simulating
    // an old web host, corrupted base, and a local reconciliation failure.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const incoming = JSON.parse(String(options?.body))
      const token = (options?.headers as Record<string, string>).authorization!.slice(7)
      appliedBodies.push(incoming)
      const body = oldPeer ? { deviceId: incoming.deviceId } : incoming
      let value = await authority.member('state', token, body)
      if (corrupt && incoming.cursor) {
        value = { ...(value as object), baseCursor: randomUUID() }
        corrupt = false
      }
      return Response.json({ ok: true, value })
    })
    const runtime = new TeamRuntime(join(dir, 'runtime'), store, execution, workspaces, Promise.resolve())
    try {
      const initial = await runtime.request('config', { mode: 'client', url: 'http://127.0.0.1:12345', token: a.token }) as TeamLocalState
      expect(initial.state?.cards[0]?.title).toBe(c.title)
      const cursor = appliedBodies.at(-1)!.cursor
      expect(typeof cursor).toBe('string')
      const edit = await authority.admin('edit', { id: c.id, ifVersion: c.version, title: 'updated', project: c.project, checklist: c.checklist }) as TeamCard
      failSync = true
      const failed = await runtime.request('sync') as TeamLocalState
      expect(failed.connected).toBe(false)
      expect(failed.state?.cards[0]?.title).toBe(c.title)
      expect(appliedBodies.at(-1)!.cursor).toBe(cursor)
      const caughtUp = await runtime.request('sync') as TeamLocalState
      expect(appliedBodies.at(-1)!.cursor).toBe(cursor) // failed reconciliation did not commit new cursor
      expect(caughtUp.state?.cards[0]?.version).toBe(edit.version)
      expect(caughtUp.connected).toBe(true)
      corrupt = true
      const before = appliedBodies.length
      const fallback = await runtime.request('sync') as TeamLocalState
      expect(appliedBodies.length).toBe(before + 2)
      expect(typeof appliedBodies.at(-2)!.cursor).toBe('string')
      expect(appliedBodies.at(-1)!.cursor).toBeUndefined()
      expect(fallback.connected).toBe(true)
      oldPeer = true
      const legacy = await runtime.request('sync') as TeamLocalState
      expect(legacy.connected).toBe(true)
      expect(legacy.state?.cards[0]?.title).toBe('updated')
      await runtime.request('sync')
      expect(appliedBodies.at(-1)!.cursor).toBeUndefined()
    } finally { runtime.dispose() }
  })
})

describe('runtime local outbox with empty deltas', () => {
  it('reports new local completion on no-op state, survives a lost report ACK, and mirrors explicit Leader acceptance', async () => {
    const c = await create(a.id)
    const bound = await state(a)
    const grant = await authority.member('claim', a.token, { deviceId: a.deviceId, id: c.id, ifVersion: c.version }) as TeamCard
    await authority.member('begin', a.token, { deviceId: a.deviceId, id: c.id, attempt: grant.attempt })
    await authority.member('progress', a.token, { deviceId: a.deviceId, id: c.id, attempt: grant.attempt, blocked: false, waitingForHuman: false })
    const id = 't-team-' + createHash('sha256').update(bound.serverId + ':' + c.id).digest('hex').slice(0, 32)
    const runtimeDir = join(dir, 'local')
    await atomicJson(join(runtimeDir, 'dsh-taskboard-team-client.json'), {
      schema: 1, deviceId: a.deviceId, mode: 'client', port: 18680, url: 'http://127.0.0.1:12345',
      token: a.token, serverId: bound.serverId, memberId: a.id, mappings: {}, jobs: [
        { serverId: bound.serverId, cardId: c.id, attempt: grant.attempt, localId: id, workspaceId: 'workspace', phase: 'dispatched' },
      ],
    })
    const task = { id, title: 'task', description: '', prompt: '', blocked: false, waitingForHuman: false,
      version: 1, status: 'in_progress', teamLink: { serverId: bound.serverId, cardId: c.id, attempt: grant.attempt, executionId: 'execution' },
      executions: [{ id: 'execution', outcome: 'running', sessionId: 'local-only' }], comments: [], checklist: [{ text: 'test', checked: true }],
    }
    const events: Array<{ action: string; body: Record<string, unknown>; kind?: string }> = []
    let loseReportAck = true
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const action = String(url).split('/').at(-1)!
      const body = JSON.parse(String(options?.body))
      const token = (options?.headers as Record<string, string>).authorization!.slice(7)
      const value = await authority.member(action, token, body)
      const kind = (value as { kind?: string }).kind
      events.push({ action, body, kind })
      if (action === 'report' && loseReportAck) { loseReportAck = false; throw new Error('response lost') }
      return Response.json({ ok: true, value })
    })
    const store = {
      syncFromDisk: async () => {}, get: (x: string) => x === task.id ? task : undefined,
      mutate: async (_event: string, update: (ledger: {tasks: typeof task[]}) => unknown) => update({tasks:[task]}),
    } as unknown as TaskStore
    const runtime = new TeamRuntime(runtimeDir, store, {} as ExecutionService, { list: () => [], get: () => undefined } as unknown as WorkspaceFace, Promise.resolve())
    try {
      expect((await runtime.request('sync') as TeamLocalState).connected).toBe(true)
      expect(events[0]?.kind).toBe('full')
      task.executions[0]!.outcome = 'succeeded'; task.status = 'in_review'
      const lost = await runtime.request('sync') as TeamLocalState
      expect(lost.connected).toBe(false)
      expect(lost.jobs[0]?.phase).toBe('dispatched')
      expect(events[1]?.kind).toBe('delta')
      expect(events[2]?.action).toBe('report')
      expect(events[2]?.body).not.toHaveProperty('sessionId')
      const recovered = await runtime.request('sync') as TeamLocalState
      expect(recovered.connected).toBe(true)
      expect(recovered.jobs[0]?.phase).toBe('synced')
      expect(events[3]?.body.cursor).toBe(events[1]?.body.cursor)
      expect(events[4]?.body).toEqual(events[2]?.body)
      const review = recovered.state!.cards[0]!
      expect(review.status).toBe('in_review')
      expect(task.status).toBe('in_review') // no automatic leader acceptance
      await authority.admin('accept', { id: c.id, ifVersion: review.version })
      const accepted = await runtime.request('sync') as TeamLocalState
      expect(accepted.state!.cards[0]?.status).toBe('done')
      expect(task.status).toBe('done')
    } finally { runtime.dispose() }
  })
})
