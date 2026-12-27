import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer as netServer } from 'node:net'
import { createServer as httpsServer } from 'node:https'
import { afterEach, expect, it } from 'vitest'
import { startTeamServer, closeTeamServer, TeamAuthority } from '../src/host/team/server.ts'
import { teamFetch, probeTeamPin } from '../src/host/team/pin.ts'
import { TeamRuntime } from '../src/host/team/runtime.ts'
import { TaskStore } from '../src/host/store.ts'
import type { TeamAdmission, TeamCard, TeamLocalState } from '../src/shared/team.ts'
import type { ExecutionService } from '../src/host/execution.ts'
import type { WorkspaceFace } from '../src/host/tools.ts'

const dirs:string[]=[]
afterEach(async()=>{for(const d of dirs.splice(0))await rm(d,{recursive:true,force:true})})
async function fixture() {
  const dir=await mkdtemp(join(tmpdir(),'team-pair-'));dirs.push(dir)
  const certPath=join(dir,'cert.pem'),keyPath=join(dir,'key.pem')
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=pair-fixture','-keyout',keyPath,'-out',certPath],{stdio:'ignore'})
  const a=new TeamAuthority(join(dir,'authority.json'));await a.initialize()
  return {dir,certPath,keyPath,a}
}
const credential=()=>({token:randomBytes(32).toString('base64url'),deviceId:randomUUID()})
const post=async(url:string,pin:string,action:string,identity:ReturnType<typeof credential>,body:Record<string,unknown>={})=>{
  const r=await teamFetch(url+'/v1/'+action,{method:'POST',headers:{authorization:'Bearer '+identity.token,'content-type':'application/json'},body:JSON.stringify({deviceId:identity.deviceId,...body}),signal:AbortSignal.timeout(5000)},pin)
  return {status:r.status,...await r.json()}
}
const port=async()=>{const s=netServer();await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));const p=(s.address() as {port:number}).port;await new Promise<void>(r=>s.close(()=>r()));return p}
it('pins before writing bearer headers, pairs without CA and keeps pending requests outside all card APIs',async()=>{
  const f=await fixture(),p=await port(),s=await startTeamServer(f.a,p,'127.0.0.1',f)
  const url='https://127.0.0.1:'+p
  try {
    const pin=await probeTeamPin(url),identity=credential()
    expect(pin).toMatch(/^[A-F0-9]{64}$/)
    await expect(post(url,'0'.repeat(64),'pair-apply',identity,{name:'Alice',device:'Laptop'})).rejects.toThrow(/fingerprint/i)
    expect(await f.a.admissions()).toEqual([])
    const apply=await post(url,pin,'pair-apply',identity,{name:'Alice',device:'Laptop'})
    expect(apply.status).toBe(200);const pair:TeamAdmission=apply.value
    expect(pair.status).toBe('pending')
    expect((await post(url,pin,'pair-apply',identity,{name:'Alice',device:'Laptop'})).value).toEqual(pair)
    expect((await post(url,pin,'state',identity)).status).toBe(401)
    expect((await post(url,pin,'pair-status',{...identity,deviceId:randomUUID()})).status).toBe(404)
    expect(JSON.stringify(await f.a.admissions())).not.toContain(identity.token)
    await expect(f.a.admin('pair-approve',{id:pair.id,confirm:true,pairingCode:'WRONG'})).rejects.toMatchObject({status:400})
    const approved=await f.a.admin('pair-approve',{id:pair.id,confirm:true,pairingCode:pair.pairingCode}) as TeamAdmission
    expect(approved.status).toBe('approved')
    expect((await post(url,pin,'state',identity)).value.memberId).toBe(approved.memberId)
    expect((await post(url,pin,'state',{...identity,deviceId:randomUUID()})).status).toBe(403)
    expect((await post(url,pin,'pair-status',identity)).value.status).toBe('approved')
    const stream=await teamFetch(url+'/v1/events',{headers:{authorization:'Bearer '+identity.token,'x-team-device-id':identity.deviceId},signal:AbortSignal.timeout(5000)},pin)
    expect(stream.status).toBe(200); const reader=stream.body!.getReader();expect(Buffer.from((await reader.read()).value!).toString()).toContain('ready');await reader.cancel()
  }finally{await closeTeamServer(s)}
},20000)
it('wrong pin sends no HTTP request or Authorization bytes to the impersonating server',async()=>{
  const f=await fixture();let hits=0
  const s=httpsServer({cert:await readFile(f.certPath),key:await readFile(f.keyPath)},(req,res)=>{hits++;res.end('unexpected')})
  await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));const url='https://127.0.0.1:'+(s.address() as {port:number}).port
  try {await expect(post(url,'A'.repeat(64),'pair-apply',credential(),{name:'a',device:'a'})).rejects.toThrow(/fingerprint/i);expect(hits).toBe(0)}
  finally{await new Promise<void>(r=>s.close(()=>r()))}
})
it('persists pending admission through client restart; approval binds and connects without pasting token',async()=>{
  const f=await fixture(),p=await port(),s=await startTeamServer(f.a,p,'127.0.0.1',f)
  const url='https://127.0.0.1:'+p
  const dir=await mkdtemp(join(tmpdir(),'team-client-pair-'));dirs.push(dir)
  const create=()=>{const store=new TaskStore({file:join(dir,'tasks.json')});return new TeamRuntime(dir,store,{} as ExecutionService,{list:()=>[],get:()=>undefined} as unknown as WorkspaceFace,store.load())}
  let rt=create()
  try {
    const proof=await rt.request('pair-probe',{url}) as string
    await expect(rt.request('pair-apply',{url,pin:proof,name:'Alice',device:'Laptop'})).rejects.toMatchObject({status:400})
    await expect(rt.request('pair-apply',{url,pin:'0'.repeat(64),name:'Alice',device:'Laptop',confirm:true})).rejects.toMatchObject({status:400})
    expect((await rt.request('state') as TeamLocalState).mode).toBe('local')
    const pending=await rt.request('pair-apply',{url,pin:proof,name:'Alice',device:'Laptop',confirm:true}) as TeamLocalState
    expect(pending.pairing?.status).toBe('pending');expect(pending.state).toBeUndefined()
    rt.dispose();rt=create()
    const restored=await rt.request('state') as TeamLocalState
    expect(restored.pairing?.id).toBe(pending.pairing?.id)
    const application=(await f.a.admissions())[0]!
    await f.a.admin('pair-approve',{id:application.id,confirm:true,pairingCode:application.pairingCode})
    const approved=await rt.request('state') as TeamLocalState
    expect(approved.connected).toBe(true);expect(approved.state?.memberId).toBeTruthy();expect(approved.pairing).toBeUndefined()
    expect((await f.a.admissions()).length).toBe(1)
  }finally{rt.dispose();await closeTeamServer(s)}
},20000)
it('revocation freezes active public/private grants and only verified human stop can cancel or release',async()=>{
  const f=await fixture(),a=f.a
  const member=await a.admin('invite',{name:'A'}) as {id:string,token:string}
  const deviceId=randomUUID()
  const card=await a.admin('create',{requestId:randomUUID(),title:'Task',project:'sample',checklist:[],lane:'public',assignee:member.id}) as TeamCard
  const grant=await a.member('claim',member.token,{id:card.id,ifVersion:card.version,deviceId}) as TeamCard
  const begun=await a.member('begin',member.token,{id:grant.id,attempt:grant.attempt,deviceId}) as TeamCard
  await a.admin('revoke',{memberId:member.id})
  const frozen=(await a.state()).cards.find(c=>c.id===card.id)!
  expect(frozen.frozen).toBe('revoked');expect(frozen.attempt).toBe(begun.attempt)
  await expect(a.admin('cancel',{id:card.id,ifVersion:frozen.version})).rejects.toMatchObject({status:409})
  await expect(a.admin('verify-stop',{id:card.id,ifVersion:frozen.version,target:'pool',text:'verified stopped',requestId:randomUUID()})).rejects.toMatchObject({status:409})
  const resumed=await a.admin('verify-stop',{id:card.id,ifVersion:frozen.version,target:'pool',text:'verified stopped',requestId:randomUUID(),confirm:true}) as TeamCard
  expect(resumed).toMatchObject({status:'todo'});expect(resumed.attempt).toBeUndefined();expect(resumed.assignee).toBeUndefined();expect(resumed.frozen).toBeUndefined()
  expect(resumed.comments[0]?.text).toBe('verified stopped')
  await expect(a.member('state',member.token,{deviceId})).rejects.toMatchObject({status:401})
})
