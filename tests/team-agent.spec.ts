import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { TeamAuthority } from '../src/host/team/server.ts'
import { TeamRuntime } from '../src/host/team/runtime.ts'
import { LEADER_PROTOCOL_NAME, watchLeaderTools } from '../src/host/team/agent-tools.ts'
import { TaskStore } from '../src/host/store.ts'
import type { ExecutionService } from '../src/host/execution.ts'
import type { WorkspaceFace } from '../src/host/tools.ts'
import type { TeamCard, TeamState } from '../src/shared/team.ts'

const dirs: string[] = [], stops: Array<() => void> = []
const caller = { agent: { id: 'leader-session-private-id', session: { header: { cwd: '/leader' } } } }
const toolNames = ['taskboard_team_members','taskboard_team_list','taskboard_team_get','taskboard_team_dispatch']
const workspaces: WorkspaceFace = { get: () => undefined, resolveByPath: async () => undefined, list: () => [] }
const execution = {} as ExecutionService
const command = (extra: Record<string,unknown> = {}) => ({ action:'create', target:'public', title:'Agent dispatched', project:'app', checklist:['test'], requestId:randomUUID(), ...extra })
const invite = async (r: TeamRuntime | TeamAuthority, name: string) => (r instanceof TeamRuntime
  ? r.request('invite',{name}) : r.admin('invite',{name})) as Promise<{id:string;token:string}>
const authorityFixture = async () => {
  const dir = await mkdtemp(join(tmpdir(),'atb-leader-agent-'))
  dirs.push(dir)
  const a = new TeamAuthority(join(dir,'dsh-taskboard-team-server.json'))
  await a.initialize()
  return {dir,a}
}
async function freePort() {
  const s = createServer()
  await new Promise<void>((resolve,reject)=>{s.once('error',reject);s.listen(0,'127.0.0.1',resolve)})
  const port = (s.address() as {port:number}).port
  await new Promise<void>((resolve,reject)=>s.close(e=>e?reject(e):resolve()))
  return port
}
type Tool = { name:string; execute(args:unknown,exec:unknown):Promise<any>; output:{ render(args:unknown,result:unknown):Array<{text:string}> } }
function registry(failName?: string) {
  const tools = new Map<string,Tool>(), sections = new Map<string,string>()
  let registered = 0
  const ctx = {
    tools: { register(t:{name:string}) {
      if(t.name===failName) throw Error('registration injected failure')
      expect(tools.has(t.name)).toBe(false)
      tools.set(t.name,t as Tool); registered++
      return ()=>{tools.delete(t.name)}
    }},
    systemPrompt: { section(s:{name:string;text:string}) {
      sections.set(s.name,s.text)
      return ()=>{sections.delete(s.name)}
    }},
  }
  return {ctx,tools,sections,registered:()=>registered,call(name:string,args:unknown={},who:unknown=caller) { return tools.get('taskboard_team_'+name)!.execute(args,who) }}
}
async function runtimeFixture(dir?: string, failName?: string) {
  if (!dir) { dir = await mkdtemp(join(tmpdir(),'atb-leader-runtime-')); dirs.push(dir) }
  const store = new TaskStore({file:join(dir,'tasks.json')})
  const runtime = new TeamRuntime(dir,store,execution,workspaces,store.load())
  stops.push(()=>runtime.dispose())
  const reg = registry(failName)
  stops.push(watchLeaderTools(reg.ctx,runtime))
  await runtime.request('state')
  return {dir,runtime,reg,store}
}
afterEach(async()=>{
  while(stops.length) stops.pop()!()
  for(const d of dirs.splice(0)) await rm(d,{recursive:true,force:true})
})

describe('Leader Agent dispatch authority',()=>{
  it('atomically deduplicates a stable request across authority instances and restart; changed input fails closed',async()=>{
    const {a,dir}=await authorityFixture()
    const input=command()
    const other=new TeamAuthority(join(dir,'dsh-taskboard-team-server.json'))
    const both=await Promise.all([a.agentDispatch('s1',input),other.agentDispatch('s2',input)])
    expect(both.filter(x=>x.replayed)).toHaveLength(1)
    expect(new Set(both.map(x=>x.card.id)).size).toBe(1)
    expect(both[0]!.card.id).toMatch(/^team-agent-[a-f0-9]{32}$/)
    expect((await a.state()).cards).toHaveLength(1)
    const restarted=new TeamAuthority(join(dir,'dsh-taskboard-team-server.json'))
    expect(await restarted.agentDispatch('different-session',{...input,title:' Agent dispatched ',project:' app ',description:'',prompt:'',checklist:[' test ']})).toMatchObject({card:{id:both[0]!.card.id},replayed:true})
    await expect(restarted.agentDispatch('s3',{...input,title:'changed'})).rejects.toMatchObject({status:409})
    expect((await restarted.state()).cards).toHaveLength(1)
    expect(JSON.stringify(await restarted.state())).not.toContain('agentDispatches')
    const raw=JSON.parse(await readFile(join(dir,'dsh-taskboard-team-server.json'),'utf8'))
    const receipt=Object.values(raw.agentDispatches) as any[]
    expect(receipt).toHaveLength(1);expect(receipt[0]).toMatchObject({cardId:both[0]!.card.id,actorHash:expect.stringMatching(/^[0-9a-f]{64}$/)})
    expect(JSON.stringify(receipt)).not.toContain('different-session')
  })
  it('agent assignment and a competing member claim cannot both win on the same public version',async()=>{
    const {a,dir}=await authorityFixture()
    const memberA=await invite(a,'A'),memberB=await invite(a,'B')
    const c=(await a.agentDispatch('s',command())).card
    const second=new TeamAuthority(join(dir,'dsh-taskboard-team-server.json'))
    const outcomes=await Promise.allSettled([
      a.agentDispatch('s',{action:'assign',target:'member',memberId:memberA.id,id:c.id,ifVersion:c.version,requestId:'race'}),
      second.member('claim',memberB.token,{deviceId:randomUUID(),id:c.id,ifVersion:c.version}),
    ])
    expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1)
    expect(outcomes.filter(x=>x.status==='rejected')).toHaveLength(1)
    const card=(await a.state()).cards[0]!
    expect(card.version).toBe(c.version+1)
    if(card.status==='in_progress'){expect(card.assignee).toBe(memberB.id);expect(card.attempt).toBeTruthy()}
    else {expect(card.status).toBe('todo');expect(card.assignee).toBe(memberA.id);expect(card.attempt).toBeUndefined()}
  })
  it('rejects missing or ambiguous destination, revoked members, bad inputs and privilege escalation',async()=>{
    const {a}=await authorityFixture()
    const member=await invite(a,'A')
    await a.admin('revoke',{memberId:member.id})
    const invalid=[
      [{target:'member'},400],[{target:'public',memberId:member.id},400],[{target:'member',memberId:'missing'},404],
      [{target:'member',memberId:member.id},404],[{action:'accept'},400],[{backlog:true},400],
      [{attempt:'grant'},400],[{status:'done'},400],[{assignee:member.id},400],[{permission:'full-access'},400],
      [{title:' '},400],[{project:' '},400],[{checklist:Array.from({length:31},()=> 'x')},400],
      [{checklist:undefined},400],[{requestId:' '},400],
    ] as const
    for(const [extra,status] of invalid) await expect(a.agentDispatch('s',command(extra))).rejects.toMatchObject({status})
    await expect(a.agentDispatch('',command())).rejects.toMatchObject({status:403})
    expect((await a.state()).cards).toHaveLength(0)
  })
  it('publishes only backlog with captured version, safely assigns never-started public todo, preserves private lane and review gate',async()=>{
    const {a}=await authorityFixture()
    const memberA=await invite(a,'A'), memberB=await invite(a,'B')
    const draft=await a.admin('create',{title:'draft',project:'app',lane:memberA.id,backlog:true,checklist:[],requestId:randomUUID()}) as TeamCard
    const publish={action:'publish',target:'member',memberId:memberA.id,id:draft.id,ifVersion:draft.version,requestId:'publish'}
    await expect(a.agentDispatch('s',{...publish,memberId:memberB.id})).rejects.toMatchObject({status:409})
    await expect(a.agentDispatch('s',{...publish,ifVersion:draft.version+1})).rejects.toMatchObject({status:409})
    const result=await a.agentDispatch('s',publish)
    expect(result.card).toMatchObject({id:draft.id,lane:memberA.id,assignee:memberA.id,status:'todo',version:2})
    expect(await a.agentDispatch('s',publish)).toMatchObject({replayed:true,card:{version:2}})
    const shared=(await a.agentDispatch('s',command())).card
    const assign={action:'assign',target:'member',memberId:memberB.id,id:shared.id,ifVersion:shared.version,requestId:'assign'}
    const assigned=(await a.agentDispatch('s',assign)).card
    expect(assigned).toMatchObject({lane:'public',assignee:memberB.id,status:'todo',version:2})
    const deviceId=randomUUID()
    const grant=await a.member('claim',memberB.token,{id:shared.id,ifVersion:assigned.version,deviceId}) as TeamCard
    await expect(a.agentDispatch('s',{...assign,requestId:'reassign',ifVersion:grant.version,memberId:memberA.id})).rejects.toMatchObject({status:409})
    await a.member('begin',memberB.token,{id:shared.id,attempt:grant.attempt,deviceId})
    const report=await a.member('report',memberB.token,{id:shared.id,attempt:grant.attempt,deviceId,executionId:'e',outcome:'succeeded',checklist:[true]}) as TeamCard
    expect(report.status).toBe('in_review')
    // A lost dispatch ACK after execution still returns the existing card, does not reassign.
    expect(await a.agentDispatch('s',assign)).toMatchObject({replayed:true,card:{status:'in_review',id:report.id}})
    await expect(a.agentDispatch('s',{action:'accept',id:report.id,ifVersion:report.version})).rejects.toMatchObject({status:400})
    expect((await a.admin('accept',{id:report.id,ifVersion:report.version}) as TeamCard).status).toBe('done')
  })
})

describe('Leader Agent tools in actual local runtime',()=>{
  it('mode-gates schemas/prompt and all calls; stale references cannot dispatch after switch',async()=>{
    const {runtime,reg}=await runtimeFixture()
    expect(reg.tools.size).toBe(0); expect(reg.sections.size).toBe(0)
    await expect(runtime.leaderAgentState('s')).rejects.toMatchObject({status:403})
    await expect(runtime.leaderAgentDispatch('s',command())).rejects.toMatchObject({status:403})
    const port=await freePort()
    await runtime.request('config',{mode:'server',port})
    expect([...reg.tools.keys()]).toEqual(toolNames)
    expect(reg.sections.get(LEADER_PROTOCOL_NAME)).toContain('保留人工操作')
    const stale=reg.tools.get('taskboard_team_dispatch')!
    await runtime.request('config',{mode:'server',port})
    expect(reg.registered()).toBe(4)
    await expect(reg.call('members',{},{})).rejects.toThrow('unauthorized_actor')
    await runtime.request('config',{mode:'local'})
    expect(reg.tools.size).toBe(0);expect(reg.sections.size).toBe(0)
    await expect(stale.execute(command(),caller)).rejects.toThrow('forbidden')
  })
  it('private/public dispatch and read tools use real authority, rendered exact IDs, no local mirror or member credentials',async()=>{
    const {runtime,reg,store}=await runtimeFixture()
    const port=await freePort()
    await runtime.request('config',{mode:'server',port})
    const a=await invite(runtime,'A'), b=await invite(runtime,'B')
    const tokenBody=(member:typeof a,action:string,body:unknown={})=>fetch('http://127.0.0.1:'+port+'/v1/'+action,{method:'POST',headers:{authorization:'Bearer '+member.token,'content-type':'application/json'},body:JSON.stringify(body)})
    const deviceA=randomUUID(),deviceB=randomUUID()
    expect((await tokenBody(a,'state',{deviceId:deviceA})).status).toBe(200)
    const initial=await reg.call('members')
    expect(initial.members).toEqual(expect.arrayContaining([expect.objectContaining({id:a.id,online:true}),expect.objectContaining({id:b.id,online:false})]))
    expect(JSON.stringify(initial)).not.toContain(a.token)
    const privateInput=command({target:'member',memberId:a.id,title:'Private target',prompt:'work on feature',description:'details'})
    const made=await reg.call('dispatch',privateInput)
    expect(made.card).toMatchObject({lane:a.id,assignee:a.id,status:'todo',version:1})
    const shared=await reg.call('dispatch',command({title:'Public pool'}))
    expect(shared.card).toMatchObject({lane:'public',status:'todo'}); expect(shared.card).not.toHaveProperty('assignee')
    const repeat=await reg.call('dispatch',privateInput)
    expect(repeat).toMatchObject({card:{id:made.card.id},replayed:true})
    const list=await reg.call('list',{memberId:a.id})
    expect(list.cards.map((c:any)=>c.id)).toEqual([made.card.id])
    expect(reg.tools.get('taskboard_team_list')!.output.render({},list)[0]!.text).toContain(made.card.id)
    expect(await reg.call('list',{lane:'public',limit:1})).toMatchObject({total:1,cards:[{id:shared.card.id}]})
    const page=await reg.call('list',{limit:1});expect(page.nextOffset).toBe(1)
    expect((await reg.call('list',{offset:page.nextOffset,limit:1})).cards[0].id).not.toBe(page.cards[0].id)
    expect(await reg.call('get',{id:made.card.id})).toMatchObject({card:{description:'details',prompt:'work on feature',id:made.card.id,checklist:['test']}})
    expect(await reg.call('members')).toMatchObject({publicUnassigned:1,members:expect.arrayContaining([expect.objectContaining({id:a.id,queued:1})])})
    const sa=(await (await tokenBody(a,'state',{deviceId:deviceA})).json()).value as TeamState
    const sb=(await (await tokenBody(b,'state',{deviceId:deviceB})).json()).value as TeamState
    expect(sa.cards.map(c=>c.id)).toEqual([made.card.id,shared.card.id])
    expect(sb.cards.map(c=>c.id)).toEqual([shared.card.id]);expect(JSON.stringify(sa)).not.toContain('agentDispatches')
    for(const action of ['agentDispatch','create','accept','assign','publish']) expect((await tokenBody(a,action,{deviceId:deviceA,id:made.card.id})).status).toBe(404)
    expect(store.snapshot().tasks).toHaveLength(0)
    // Client mode is bound to a separate Leader. It does not inherit the previous authority.
    const other=await runtimeFixture()
    const remotePort=await freePort()
    await other.runtime.request('config',{mode:'server',port:remotePort})
    const remoteInvite=await invite(other.runtime,'client')
    await runtime.request('config',{mode:'client',url:'http://127.0.0.1:'+remotePort,token:remoteInvite.token})
    expect(reg.tools.size).toBe(0)
    await expect(runtime.leaderAgentState('s')).rejects.toMatchObject({status:403})
    await expect(runtime.leaderAgentDispatch('s',command())).rejects.toMatchObject({status:403})
  })
  it('does not expose tools after registration failure and restores persisted server availability on restart',async()=>{
    const first=await runtimeFixture(undefined,'taskboard_team_get')
    const port=await freePort()
    await first.runtime.request('config',{mode:'server',port})
    expect(first.reg.tools.size).toBe(0);expect(first.reg.sections.size).toBe(0)
    first.runtime.dispose()
    // Await TCP listener closure through a fresh port check before restart.
    const restarted=await runtimeFixture(first.dir)
    expect([...restarted.reg.tools.keys()]).toEqual(toolNames)
    restarted.runtime.dispose()
    expect(restarted.reg.tools.size).toBe(0)
  })
})
