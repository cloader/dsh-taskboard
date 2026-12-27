import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamAuthority, startTeamServer } from '../src/host/team/server.ts'
import { TeamRuntime } from '../src/host/team/runtime.ts'
import { applyTeamSync } from '../src/host/team/sync.ts'
import { TaskStore } from '../src/host/store.ts'
import { registerTaskboardTools, type WorkspaceFace } from '../src/host/tools.ts'
import type { ExecutionService } from '../src/host/execution.ts'
import type { TeamCard, TeamLocalState } from '../src/shared/team.ts'

let dir: string, a: TeamAuthority
const stops: Array<() => void> = []
type Member = {id:string;token:string;deviceId:string}
let alice: Member, bob: Member
const invite = async (name:string):Promise<Member> => ({...await a.admin('invite',{name}) as Omit<Member,'deviceId'>, deviceId:randomUUID()})
const create = (lane:string=alice.id) => a.admin('create',{lane,title:'Synthetic task',project:'app',checklist:['one','two'],requestId:randomUUID()}) as Promise<TeamCard>
const ask = (who:Member,action:string,body:object={}) => a.member(action,who.token,{...body,deviceId:who.deviceId}) as Promise<TeamCard>
const cardOf = async (id:string) => (await a.state()).cards.find(c=>c.id===id)!
const commentKey=(key:string)=>'agent-'+createHash('sha256').update(key).digest('hex')
const live = (c:TeamCard, extra:Record<string,unknown>={})=>({id:c.id,attempt:c.attempt,localVersion:1,blocked:false,waitingForHuman:true,waitingReason:'Synthetic wait',checklist:[{checked:true,note:'verified'},{checked:false}],comments:[{requestId:commentKey('first'),text:'Agent test progress'}],...extra})
beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'team-live-'));a=new TeamAuthority(join(dir,'server.json'));await a.initialize()
 alice=await invite('A');bob=await invite('B')
})
afterEach(async()=>{
 vi.restoreAllMocks()
 while(stops.length) stops.pop()!()
 await rm(dir,{recursive:true,force:true})
})

describe('live team authority',()=>{
 it('fences live updates, prevents stale overwrite, validates comments and canonical DoD, final report supersedes progress',async()=>{
   const c=await create()
   const g=await ask(alice,'claim',{id:c.id,ifVersion:c.version})
   await expect(ask(alice,'live',live(g))).rejects.toMatchObject({status:409})
   await expect(ask(bob,'live',live(g))).rejects.toMatchObject({status:404})
   await ask(alice,'begin',{id:c.id,attempt:g.attempt})
   const first=await ask(alice,'live',live(g))
   expect(first).toMatchObject({status:'in_progress',dispatch:'running',progress:{waitingForHuman:true,waitingReason:'Synthetic wait',localVersion:1,checklist:[{text:'one',checked:true,note:'verified'},{text:'two',checked:false}]}})
   expect(first.comments).toMatchObject([{id:commentKey('first'),author:alice.id,text:'Agent test progress',source:'agent',attempt:g.attempt}])
   expect((await ask(alice,'live',live(g))).version).toBe(first.version)
   const restarted = new TeamAuthority(join(dir,'server.json'))
   expect((await restarted.member('live',alice.token,{...live(g),deviceId:alice.deviceId}) as TeamCard).version).toBe(first.version)
   await expect(ask(alice,'live',live(g,{comments:[{requestId:commentKey('first'),text:'changed'}]}))).rejects.toMatchObject({status:409})
   await expect(ask(alice,'live',live(g,{checklist:[{checked:false,note:'stale evidence'},{checked:false}]}))).rejects.toMatchObject({status:400})
   await expect(ask(alice,'live',live(g,{checklist:[{checked:true,text:'wrong'},{checked:false}]}))).rejects.toMatchObject({status:400})
   await expect(ask(alice,'live',live(g,{waitingReason:'x'.repeat(501)}))).rejects.toMatchObject({status:400})
   const second=await ask(alice,'live',live(g,{localVersion:2,waitingForHuman:false,waitingReason:undefined,checklist:[{checked:false},{checked:true,note:'second'}],comments:[]}))
   expect(second.progress).toEqual({blocked:false,waitingForHuman:false,checklist:[{text:'one',checked:false},{text:'two',checked:true,note:'second'}],localVersion:2})
   await expect(ask(alice,'live',live(g))).rejects.toMatchObject({status:409})
   await expect(ask(alice,'live',live(g,{localVersion:2}))).rejects.toMatchObject({status:409})
   // A delayed legacy update is no longer able to overwrite live state.
   expect((await ask(alice,'progress',{id:c.id,attempt:g.attempt,blocked:true,waitingForHuman:true})).progress).toEqual(second.progress)
   const reportBody={id:c.id,attempt:g.attempt,executionId:'final',outcome:'succeeded',checklist:[true,false],checklistNotes:['final proof',null]}
   const state=await a.member('state',alice.token,{deviceId:alice.deviceId})
   expect(()=>applyTeamSync(state)).not.toThrow()
   for(const progress of [
     {...second.progress,localVersion:NaN},
     {...second.progress,checklist:[{text:'wrong',checked:true},{text:'two',checked:false}]},
     {...second.progress,checklist:[{text:'one',checked:false,note:'invalid'},{text:'two',checked:true}]},
     {...second.progress,waitingReason:'contradiction'},
   ]) expect(()=>applyTeamSync({...(state as object),cards:[{...second,progress}]})).toThrow('Invalid team synchronization response')
   const final=await ask(alice,'report',reportBody)
   expect(final.status).toBe('in_review');expect(final.progress).toBeUndefined()
   expect(final.result?.checklist).toEqual([{text:'one',checked:true,note:'final proof'},{text:'two',checked:false}])
   expect((await ask(alice,'report',reportBody)).version).toBe(final.version)
   await expect(ask(alice,'live',live(g,{localVersion:3}))).rejects.toMatchObject({status:409})
   await expect(ask(alice,'report',{...reportBody,checklistNotes:['changed',null]})).rejects.toMatchObject({status:409})
   const done=await a.admin('accept',{id:c.id,ifVersion:final.version}) as TeamCard
   expect(done.status).toBe('done')
 })
 it('public visibility does not grant live write permissions; cancel/retry reject old attempts and reset live flags',async()=>{
   const c=await create('public')
   const g=await ask(alice,'claim',{id:c.id,ifVersion:c.version})
   await ask(alice,'begin',{id:c.id,attempt:g.attempt})
   await expect(ask(bob,'live',live(g))).rejects.toMatchObject({status:409})
   const running=await ask(alice,'live',live(g))
   const failed=await ask(alice,'report',{id:c.id,attempt:g.attempt,executionId:'first',outcome:'failed',checklist:[false,false]})
   const fresh=await ask(alice,'claim',{id:c.id,ifVersion:failed.version})
   expect(fresh.attempt).not.toBe(g.attempt);expect(fresh.progress).toBeUndefined()
   await ask(alice,'begin',{id:c.id,attempt:fresh.attempt})
   await expect(ask(alice,'live',live(g))).rejects.toMatchObject({status:409})
   const newProgress=await ask(alice,'live',live(fresh,{comments:[{requestId:commentKey('next'),text:'second try'}]}))
   expect(newProgress.comments).toHaveLength(2)
   expect(newProgress.comments[0]?.attempt).toBe(g.attempt)
   await a.admin('cancel',{id:c.id,ifVersion:newProgress.version})
   await expect(ask(alice,'live',live(fresh,{localVersion:2}))).rejects.toMatchObject({status:409})
   expect(running.comments).toHaveLength(1)
 })
})

const ws:WorkspaceFace={get:id=>id==='workspace'?{id,path:'/synthetic',title:'Synthetic'}:undefined,list:()=>[{id:'workspace',path:'/synthetic',title:'Synthetic'}],resolveByPath:async()=>({id:'workspace'})}
const sessionId='local-only-session-id', execId='synthetic-execution'
const agent={agent:{id:sessionId,session:{header:{cwd:'/synthetic'}}}}
function tools(store:TaskStore) {
 const map=new Map<string,any>()
 const dispose=registerTaskboardTools({tools:{register(t){map.set(t.name,t);return()=>map.delete(t.name)}}},{store,workspaces:ws,now:Date.now})
 stops.push(()=>dispose.forEach(d=>d()))
 return (name:string,args:Record<string,unknown>,caller=agent)=>map.get('taskboard_'+name).execute(args,caller)
}
async function connect() {
 const listener=await startTeamServer(a,0)
 stops.push(()=>{listener.close();listener.closeAllConnections()})
 const port=(listener.address() as {port:number}).port
 const c=await create()
 const file=join(dir,'local.json'), runtimeDir=join(dir,'runtime')
 const store=new TaskStore({file});await store.load()
 const execution={async run(id:string,_trigger:string,options:{teamAttempt:string}){
   await store.mutate('execution-recorded',l=>{
    const t=l.tasks.find(t=>t.id===id)!
    expect(t.teamLink?.attempt).toBe(options.teamAttempt)
    t.teamLink!.executionId=execId;t.executions.push({id:execId,sessionId,trigger:'manual',outcome:'running',startedAt:Date.now()})
    t.status='in_progress';t.claimedBy=sessionId;t.version++;return [t]
   })
   return {ok:true,executionId:execId,sessionId}
 }} as unknown as ExecutionService
 const runtime=new TeamRuntime(runtimeDir,store,execution,ws,Promise.resolve())
 stops.push(()=>runtime.dispose())
 await runtime.request('config',{mode:'client',url:'http://127.0.0.1:'+port,token:alice.token})
 const job=await runtime.request('run',{id:c.id,ifVersion:c.version,workspaceId:'workspace'}) as {localId:string;attempt:string}
 const call=tools(store)
 const sync=()=>runtime.request('sync') as Promise<TeamLocalState>
 const check=async(ind:number,checked:boolean,note?:string)=>call('checklist',{id:job.localId,action:checked?'check':'uncheck',itemId:store.get(job.localId)!.checklist![ind]!.id,ifVersion:store.get(job.localId)!.version,note})
 const settle=()=>store.mutate('execution-recorded',l=>{
   const t=l.tasks.find(t=>t.id===job.localId)!;t.executions[0]!.outcome='succeeded';t.status='in_review';delete t.claimedBy;t.version++;return [t]
 })
 return {c,job,store,call,check,sync,settle,runtime,runtimeDir,file}
}
describe('live runtime + Agent tools through actual HTTP authority',()=>{
 it('shares only explicit current-grant Agent comments, DoD/check evidence and explicit wait; lost ACK + restart is idempotent',async()=>{
   const f=await connect()
   const ordinary=await f.call('create',{title:'Personal',workspaceId:'workspace',urgency:'normal'})
   await f.call('comment_add',{id:ordinary.task.id,body:'PERSONAL_COMMENT_LOCAL_ONLY'})
   await f.call('comment_add',{id:f.job.localId,body:'OTHER_AGENT_LOCAL_ONLY'},{agent:{id:'other-session',session:{header:{cwd:'/synthetic'}}}})
   await f.store.mutate('comment-added',l=>{
     const t=l.tasks.find(t=>t.id===f.job.localId)!
     t.comments.push(
       {id:'user',body:'REVIEWER_COPY_LOCAL_ONLY',version:1,createdAt:Date.now()},
       {id:'host',body:'HOST_GENERATED_LOCAL_ONLY',version:1,createdAt:Date.now(),threadId:sessionId},
       {id:'old',body:'OLD_GRANT_LOCAL_ONLY',version:1,createdAt:Date.now(),threadId:sessionId,teamShareAttempt:'old-attempt'},
     );t.version++;return [t]
   })
   await f.call('comment_add',{id:f.job.localId,body:'Verified synthetic task'})
   await f.check(0,true,'unit test pass')
   await expect(f.call('checklist',{id:f.job.localId,action:'add',items:['extra'],ifVersion:f.store.get(f.job.localId)!.version})).rejects.toThrow('Leader owns')
   await f.call('update',{id:f.job.localId,ifVersion:f.store.get(f.job.localId)!.version,blocked:true,waitingForHuman:true,waitingReason:'Synthetic approval needed'})
   const wire:unknown[]=[], real=fetch
   let lose=true
   vi.spyOn(globalThis,'fetch').mockImplementation(async(url,opts)=>{
     if(String(url).endsWith('/live')){
       wire.push(JSON.parse(String(opts?.body)))
       const res=await real(url,opts)
       if(lose){lose=false;throw Error('lost ACK')}
       return res
     }
     return real(url,opts)
   })
   expect((await f.sync()).connected).toBe(false)
   let remote=await cardOf(f.c.id)
   expect(remote.comments.map(c=>c.text)).toEqual(['Verified synthetic task'])
   expect(remote.progress).toMatchObject({blocked:true,waitingForHuman:true,waitingReason:'Synthetic approval needed',checklist:[{text:'one',checked:true,note:'unit test pass'},{text:'two',checked:false}]})
   const raw=JSON.stringify(wire)
   for(const secret of ['PERSONAL_COMMENT_LOCAL_ONLY','OTHER_AGENT_LOCAL_ONLY','REVIEWER_COPY_LOCAL_ONLY','HOST_GENERATED_LOCAL_ONLY','OLD_GRANT_LOCAL_ONLY',sessionId,'/synthetic',f.job.localId]) expect(raw).not.toContain(secret)
   expect(f.store.get(f.job.localId)?.comments.find(c=>c.body==='Verified synthetic task')?.teamShareAttempt).toBe(f.job.attempt)
   // New runtime and TaskStore load the durable source, not in-memory ACK state.
   f.runtime.dispose()
   const store=new TaskStore({file:f.file});await store.load()
   const restarted=new TeamRuntime(f.runtimeDir,store,{} as ExecutionService,ws,Promise.resolve())
   stops.push(()=>restarted.dispose())
   const view=await restarted.request('sync') as TeamLocalState
   expect(view.connected).toBe(true);expect((await cardOf(f.c.id)).comments).toHaveLength(1)
   const call=tools(store)
   await call('checklist',{id:f.job.localId,action:'uncheck',itemId:store.get(f.job.localId)!.checklist![0]!.id,ifVersion:store.get(f.job.localId)!.version})
   await call('checklist',{id:f.job.localId,action:'check',itemId:store.get(f.job.localId)!.checklist![1]!.id,ifVersion:store.get(f.job.localId)!.version,note:'new proof'})
   await call('update',{id:f.job.localId,ifVersion:store.get(f.job.localId)!.version,blocked:false,waitingForHuman:false})
   await restarted.request('sync')
   remote=await cardOf(f.c.id)
   expect(remote.progress).toMatchObject({blocked:false,waitingForHuman:false,checklist:[{text:'one',checked:false},{text:'two',checked:true,note:'new proof'}]})
   expect(remote.progress).not.toHaveProperty('waitingReason')
   expect(remote.progress?.checklist?.[0]).not.toHaveProperty('note')
 })
 it('flushes bounded batches from offline storage before report, then final evidence is authoritative',async()=>{
   const f=await connect()
   const real=fetch
   let offline=true
   vi.spyOn(globalThis,'fetch').mockImplementation(async(url,opts)=>{if(offline)throw Error('offline');return real(url,opts)})
   for(let i=0;i<19;i++) await f.call('comment_add',{id:f.job.localId,body:'Synthetic '+i})
   await f.check(0,true,'final note')
   expect((await f.sync()).connected).toBe(false)
   expect((await cardOf(f.c.id)).comments).toHaveLength(0)
   await f.settle();offline=false
   await f.sync()
   let remote=await cardOf(f.c.id)
   expect(remote.comments).toHaveLength(16);expect(remote.status).toBe('in_progress')
   await f.sync()
   remote=await cardOf(f.c.id)
   expect(remote.comments.map(c=>c.text)).toEqual(Array.from({length:19},(_,i)=>'Synthetic '+i))
   expect(remote.status).toBe('in_review')
   expect(remote.result?.checklist).toEqual([{text:'one',checked:true,note:'final note'},{text:'two',checked:false}])
   expect(remote.progress).toBeUndefined()
   const state=await f.sync();expect(state.jobs[0]?.phase).toBe('synced')
   expect((await cardOf(f.c.id)).comments).toHaveLength(19)
 })
 it('missing live API preserves old progress/report and reports retained local comments',async()=>{
   const f=await connect()
   const real=fetch
   vi.spyOn(globalThis,'fetch').mockImplementation(async(url,opts)=>String(url).endsWith('/live')?Response.json({ok:false,error:{message:'unknown'}},{status:404}):real(url,opts))
   await f.call('comment_add',{id:f.job.localId,body:'Retained pending comment'})
   await f.call('update',{id:f.job.localId,ifVersion:f.store.get(f.job.localId)!.version,blocked:true})
   expect((await f.sync()).jobs[0]?.liveError).toContain('local comments retained')
   expect((await cardOf(f.c.id)).progress?.blocked).toBe(true)
   await f.settle()
   const result=await f.sync()
   expect(result.jobs[0]?.phase).toBe('synced');expect(result.jobs[0]?.liveError).toBeDefined()
   expect((await cardOf(f.c.id)).status).toBe('in_review');expect((await cardOf(f.c.id)).comments).toHaveLength(0)
   expect(f.store.get(f.job.localId)?.comments.map(c=>c.body)).toContain('Retained pending comment')
 })
})
