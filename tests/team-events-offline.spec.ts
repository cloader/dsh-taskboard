import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TeamAuthority, closeTeamServer, startTeamServer, teamBody, teamFailure, teamJson } from '../src/host/team/server.ts'
import { TeamRuntime } from '../src/host/team/runtime.ts'
import { TeamOfflineSnapshot, MAX_TEAM_OFFLINE_BYTES, type TeamOfflineIdentity } from '../src/host/team/offline.ts'
import { editJson } from '../src/host/team/persistence.ts'
import type { TaskStore } from '../src/host/store.ts'
import type { ExecutionService } from '../src/host/execution.ts'
import type { WorkspaceFace } from '../src/host/tools.ts'
import type { TeamCard, TeamLocalState, TeamState } from '../src/shared/team.ts'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (fn: () => boolean | Promise<boolean>, ms = 2500) => {
  const until = Date.now() + ms
  while (Date.now() < until) { if (await fn()) return; await sleep(20) }
  expect(await fn()).toBe(true)
}
let dir: string, file: string, authority: TeamAuthority, server: Server | undefined
let fullReads: number, stateCalls: number
type Actor = { id: string; token: string; deviceId: string }
let a: Actor, b: Actor
const closed = (s: Server | undefined) => {
  if (!s?.listening) return Promise.resolve()
  return new Promise<void>(resolve => { s.once('close', resolve); closeTeamServer(s); s.closeAllConnections() })
}
const invite = async (name: string): Promise<Actor> => ({ ...await authority.admin('invite', {name}) as Omit<Actor,'deviceId'>, deviceId: randomUUID() })
const create = (lane = 'public', extra = {}) => authority.admin('create', { title: 'Task', project: 'app', lane, checklist: [], requestId: randomUUID(), ...extra }) as Promise<TeamCard>
const state = (who: Actor) => authority.member('state', who.token, { deviceId: who.deviceId }) as Promise<TeamState>
const urlOf = (s: Server) => 'http://127.0.0.1:' + (s.address() as {port:number}).port
let streams: AbortController[], runtimes: TeamRuntime[]
class ObservedAuthority extends TeamAuthority {
  async member(action: string, token: string, body: Record<string, unknown>): Promise<unknown> {
    const value = await super.member(action, token, body)
    if (action === 'state') {
      stateCalls++
      if ((value as {kind?:string}).kind === 'full') fullReads++
    }
    return value
  }
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(),'dsh-team-events-')); file = join(dir,'server.json')
  authority = new ObservedAuthority(file); await authority.initialize()
  a = await invite('A'); b = await invite('B')
  streams = []; runtimes = []; stateCalls = fullReads = 0
})
afterEach(async () => {
  for (const runtime of runtimes) runtime.dispose()
  for (const stream of streams) stream.abort()
  await closed(server); server = undefined
  await rm(dir,{recursive:true,force:true})
})
const fetchEvents = (url: string, actor: Actor, overrides: {token?:string;deviceId?:string;method?:string;signal?:AbortSignal} = {}) => fetch(url+'/v1/events',{
  method:overrides.method ?? 'GET', headers:{ authorization:'Bearer '+(overrides.token ?? actor.token), 'x-team-device-id':overrides.deviceId ?? actor.deviceId, accept:'text/event-stream' }, signal:overrides.signal,
})
async function subscribe(url: string, actor: Actor) {
  const abort = new AbortController(); streams.push(abort)
  const response = await fetchEvents(url,actor,{signal:abort.signal})
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  expect(response.headers.get('x-accel-buffering')).toBe('no')
  const notices: string[] = []; let text = '', ended = false
  const reader = response.body!.getReader(), decoder = new TextDecoder()
  void (async () => {
    try {
      while (true) { const {value,done} = await reader.read(); if (done) break; text += decoder.decode(value,{stream:true})
        let nl: number
        while ((nl=text.indexOf('\n\n')) >= 0) {
          const next=text.slice(0,nl); text=text.slice(nl+2)
          if (next.startsWith('event:')) notices.push(next)
        }
      }
    } catch { /* explicit abort */ } finally { ended=true; await reader.cancel().catch(()=>{}) }
  })()
  await waitFor(() => notices.length === 1)
  expect(notices[0]).toBe('event: ready\ndata: {}')
  return {notices, abort, ended:()=>ended}
}
describe('member-scoped event stream over real HTTP', () => {
  it('requires bearer and already bound device, limits duplicate connections, then cleans up on disconnect', async () => {
    server = await startTeamServer(authority,0); const url=urlOf(server)
    const anonymous=await fetch(url+'/v1/events')
    expect(anonymous.status).toBe(401); await anonymous.text()
    for (const [who,opts,status] of [
      [a,{token:'x'.repeat(43)},401],
      [a,{},403], // unbound invitation must call /state first
      [a,{deviceId:'invalid'},400],
      [a,{method:'POST'},405],
    ] as const) { const response=await fetchEvents(url,who,opts); expect(response.status).toBe(status); await response.text() }
    await state(a); await state(b)
    const wrong=await fetchEvents(url,a,{deviceId:b.deviceId});expect(wrong.status).toBe(403);await wrong.text()
    const stream=await subscribe(url,a)
    const duplicate=await fetchEvents(url,a);expect(duplicate.status).toBe(409);await duplicate.text()
    stream.abort.abort();await waitFor(stream.ended)
    // Let the server observe close (distinct from the client's aborted read).
    await sleep(50)
    const next=await subscribe(url,a);expect(next.notices).toHaveLength(1)
    await closed(server)
    await waitFor(next.ended)
  })
  it('wakes only visible card/roster changes, handles cross-instance mutations, and closes revoked/rotated identity', async () => {
    await state(a);await state(b)
    server=await startTeamServer(authority,0);const url=urlOf(server)
    const sa=await subscribe(url,a), sb=await subscribe(url,b)
    const privateCard=await create(a.id,{title:'Private A'})
    await waitFor(()=>sa.notices.length===2)
    await sleep(1200);expect(sb.notices).toHaveLength(1)
    const hidden=await create('public',{backlog:true,title:'Hidden'})
    await authority.admin('cancel',{id:hidden.id,ifVersion:hidden.version})
    await sleep(100)
    expect(sa.notices).toHaveLength(2);expect(sb.notices).toHaveLength(1)
    const publicCard=await create();await waitFor(()=>sa.notices.length===3&&sb.notices.length===2)
    const another=new TeamAuthority(file)
    await another.admin('comment',{id:privateCard.id,requestId:'note',text:'private edit'})
    await waitFor(()=>sa.notices.length===4)
    expect(sb.notices).toHaveLength(2)
    // Public card changing visibility invalidates A's old view, not content.
    await editJson(file,()=>{throw Error('missing')},(ledger:{cards:TeamCard[]})=>{
      const c=ledger.cards.find(x=>x.id===publicCard.id)!;c.lane=b.id;c.assignee=b.id;c.version++
    })
    await waitFor(()=>sa.notices.length===5&&sb.notices.length===3)
    expect(sa.notices.slice(1).every(n=>n==='event: change\ndata: {}')).toBe(true)
    expect(sb.notices.slice(1).every(n=>n==='event: change\ndata: {}')).toBe(true)
    await authority.admin('revoke',{memberId:a.id})
    await waitFor(()=>sa.ended()&&sb.notices.length===4)
    expect(sa.notices.at(-1)).toBe('event: revoked\ndata: {}')
    const revoked=await fetchEvents(url,a);expect(revoked.status).toBe(401);await revoked.text()
    const rotated=await authority.admin('rotate',{memberId:b.id}) as {token:string}
    await waitFor(sb.ended);expect(sb.notices.at(-1)).toBe('event: revoked\ndata: {}')
    const fresh=await subscribe(url,{...b,token:rotated.token});expect(fresh.notices).toHaveLength(1)
  },10_000)
})

const store = { syncFromDisk: async()=>{}, get:()=>undefined } as unknown as TaskStore
const execution = { run: async () => { throw new Error('Unexpected offline execution') } } as unknown as ExecutionService
const workspaces = {list:()=>[{id:'fixture',title:'Fixture'}],get:(id:string)=>id==='fixture'?{id}:undefined} as unknown as WorkspaceFace
function runtime(path: string) {
  const result=new TeamRuntime(path,store,execution,workspaces,Promise.resolve());runtimes.push(result);return result
}
const snapshotFile=(path:string)=>join(path,'dsh-taskboard-team-snapshot.json')
const readSaved=async(path:string)=>JSON.parse(await readFile(snapshotFile(path),'utf8'))
const exists=async(path:string)=>!!await stat(path).catch(()=>null)
describe('real runtime SSE wake and offline display',()=>{
  it('wakes authoritative incremental polling promptly, restores same identity offline, reconnects full and detaches cleanly',async()=>{
    const first=await create(a.id)
    server=await startTeamServer(authority,0);const url=urlOf(server), port=(server.address() as {port:number}).port
    const path=join(dir,'client'), r=runtime(path)
    const config=await r.request('config',{mode:'client',url,token:a.token}) as TeamLocalState
    expect(config.state?.cards.map(c=>c.id)).toEqual([first.id]);expect(config.cachedAt).toBeGreaterThan(0)
    await waitFor(()=>stateCalls>=3) // config, immediate poll, SSE ready wake
    const before=stateCalls, start=Date.now()
    const second=await create(a.id,{title:'SSE delivered'})
    await waitFor(async()=>stateCalls>before&&(await readSaved(path)).state.cards.some((c:TeamCard)=>c.id===second.id),1400)
    expect(Date.now()-start).toBeLessThan(2000) // existing 2.5s interval is not needed
    const saved=await readSaved(path)
    expect(saved).not.toHaveProperty('cursor')
    expect(JSON.stringify(saved)).not.toContain(a.token)
    expect(saved.identity.memberId).toBe(a.id)
    expect((await stat(snapshotFile(path))).mode & 0o777).toBe(0o600)
    r.dispose();await closed(server);server=undefined
    const restarted=runtime(path)
    const offline=await restarted.request('sync') as TeamLocalState
    expect(offline.connected).toBe(false)
    expect(offline.state?.cards.map(c=>c.id)).toEqual([first.id,second.id])
    expect(offline.cachedAt).toBe(saved.capturedAt)
    await expect(restarted.request('run',{id:second.id,ifVersion:1,workspaceId:'fixture'})).rejects.toThrow('Team connection unavailable')
    // Process-local cursor cache intentionally does not survive restart.
    authority=new ObservedAuthority(file);server=await startTeamServer(authority,port)
    const priorFull=fullReads
    const reconnected=await restarted.request('sync') as TeamLocalState
    expect(reconnected.connected).toBe(true);expect(fullReads).toBeGreaterThan(priorFull)
    await restarted.request('detach',{confirm:true})
    expect(await exists(snapshotFile(path))).toBe(false)
    restarted.dispose()
    const detached=runtime(path);expect((await detached.request('state') as TeamLocalState).state).toBeUndefined()
  },10_000)
  it('revocation clears persisted view and blocker survives offline restart; reconfigure identity does not leak old card',async()=>{
    const privateA=await create(a.id),privateB=await create(b.id)
    server=await startTeamServer(authority,0);const url=urlOf(server),path=join(dir,'client')
    const r=runtime(path)
    const first=await r.request('config',{mode:'client',url,token:a.token}) as TeamLocalState
    expect(first.state?.cards.map(c=>c.id)).toEqual([privateA.id])
    const switched=await r.request('config',{mode:'client',url,token:b.token}) as TeamLocalState
    expect(switched.state?.cards.map(c=>c.id)).toEqual([privateB.id])
    const saved=await readSaved(path)
    expect(saved.state.cards.map((c:TeamCard)=>c.id)).toEqual([privateB.id]);expect(saved.identity.memberId).toBe(b.id)
    await authority.admin('revoke',{memberId:b.id})
    await waitFor(async()=>!(await exists(snapshotFile(path))),3500)
    const denied=await r.request('sync') as TeamLocalState
    expect(denied.connected).toBe(false);expect(denied.state).toBeUndefined()
    const durable=JSON.parse(await readFile(join(path,'dsh-taskboard-team-client.json'),'utf8'))
    expect(durable.offlineSnapshotBlocked).toBe(true)
    // Simulate a stale file restored by local backup after revocation.
    await writeFile(snapshotFile(path),JSON.stringify(saved),{mode:0o600})
    r.dispose();await closed(server);server=undefined
    const restarted=runtime(path)
    const offline=await restarted.request('sync') as TeamLocalState
    expect(offline.state).toBeUndefined();expect(offline.connected).toBe(false)
    expect(await exists(snapshotFile(path))).toBe(false)
  },10_000)
  it('older peer rejects SSE and ignores sync opt-in but ordinary state polling works',async()=>{
    const card=await create(a.id)
    let rejectedEvents=0,legacyReads=0
    server=createServer((req,res)=>{
      void(async()=>{
        if(req.url==='/v1/events'){rejectedEvents++;res.writeHead(404);res.end('not found');return}
        const body=await teamBody(req)
        delete body.sync;delete body.cursor
        const value=await authority.member('state',String(req.headers.authorization).slice(7),body)
        legacyReads++;teamJson(res,200,value)
      })().catch(err=>teamFailure(res,err))
    })
    await new Promise<void>(resolve=>server!.listen(0,'127.0.0.1',resolve))
    const r=runtime(join(dir,'legacy'))
    expect((await r.request('config',{mode:'client',url:urlOf(server),token:a.token}) as TeamLocalState).state?.cards[0]?.id).toBe(card.id)
    await waitFor(()=>rejectedEvents>0)
    const prior=legacyReads
    await waitFor(()=>legacyReads>prior,3500)
    const current=await r.request('sync') as TeamLocalState
    expect(current.connected).toBe(true);expect(current.eventsConnected).toBe(false)
  },10_000)
})
describe('offline snapshot size and identity bounds',()=>{
  it('persists realistic 496-card view, skips no-op writes, rejects foreign or oversized snapshot',async()=>{
    const card=await create(a.id,{description:'details '.repeat(450),prompt:'prompt '.repeat(180)})
    await editJson(file,()=>{throw Error('missing')},(ledger:{cards:TeamCard[]})=>{
      for(let i=1;i<496;i++)ledger.cards.push({...structuredClone(card),id:'card-'+i,comments:[{id:'note',author:'Leader',text:'validation feedback '.repeat(20),at:card.createdAt}]})
    })
    const view=await state(a), identity:TeamOfflineIdentity={serverId:view.serverId,memberId:a.id,deviceId:a.deviceId,url:'http://127.0.0.1:18680',credentialHash:createHash('sha256').update(a.token).digest('hex')}
    const path=join(dir,'cache.json'), cache=new TeamOfflineSnapshot(path)
    const savedAt=await cache.remember(identity,view);expect(savedAt).toBeGreaterThan(0)
    const size=(await stat(path)).size
    expect(size).toBeGreaterThan(2_000_000);expect(size).toBeLessThan(MAX_TEAM_OFFLINE_BYTES)
    const previous=await stat(path)
    await sleep(5)
    expect(await cache.remember(identity,await state(a))).toBe(savedAt)
    expect((await stat(path)).mtimeMs).toBe(previous.mtimeMs)
    const restored=await new TeamOfflineSnapshot(path).restore(identity)
    expect(restored?.state.cards.length).toBe(496)
    expect(restored?.state.members.every(m=>m.lastSeenAt===undefined)).toBe(true)
    expect(await new TeamOfflineSnapshot(path).restore({...identity,memberId:b.id})).toBeUndefined()
    expect(await exists(path)).toBe(false)
    const tooSmall=new TeamOfflineSnapshot(path,1000)
    expect(await tooSmall.remember(identity,view)).toBeUndefined()
    expect(await exists(path)).toBe(false)
    await writeFile(path,'x'.repeat(1001))
    expect(await tooSmall.restore(identity)).toBeUndefined();expect(await exists(path)).toBe(false)
  })
})
