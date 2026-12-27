import { mkdtemp, readFile, readdir, rm, writeFile, unlink, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TeamAuthority, startTeamServer } from '../src/host/team/server.ts'
import type { TeamCard, TeamState } from '../src/shared/team.ts'
import { TEAM_ATTACHMENT_MAX_BYTES, teamCardMatches, type TeamAttachment, type TeamAttachmentDownload } from '../src/shared/team-assets.ts'
import { TEAM_SYNC_VERSION, applyTeamSync } from '../src/host/team/sync.ts'

type Member = { id: string; token: string; deviceId: string }
let dir: string, file: string, authority: TeamAuthority, a: Member, b: Member
const ask = <T>(actor: Member, action: string, body: Record<string, unknown> = {}) =>
  authority.member(action, actor.token, { ...body, deviceId: actor.deviceId }) as Promise<T>
const create = (extra: Record<string, unknown> = {}) => authority.admin('create', {
  title:'Fixture', project:'demo', lane:'public', checklist:[], requestId:randomUUID(), ...extra,
}) as Promise<TeamCard>
const upload = (card: TeamCard, extra: Record<string, unknown> = {}) => ({
  id:card.id, name:'示例.txt', base64:Buffer.from('unique synthetic attachment').toString('base64'), requestId:'fixed', ...extra,
})
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'team-assets-')); file = join(dir,'ledger.json')
  authority = new TeamAuthority(file); await authority.initialize()
  a = { ...await authority.admin('invite',{name:'A'}) as Omit<Member,'deviceId'>, deviceId:randomUUID() }
  b = { ...await authority.admin('invite',{name:'B'}) as Omit<Member,'deviceId'>, deviceId:randomUUID() }
  await ask(a,'state'); await ask(b,'state')
})
afterEach(async () => rm(dir,{recursive:true,force:true}))

describe('team attachments', () => {
  it('stores bytes separately, scope checks fresh auth, idempotent exact retry across restart', async () => {
    const card = await create({lane:a.id}); const other = await create()
    const payload = upload(card)
    const meta = await ask<TeamAttachment>(a,'attachment-upload',payload)
    expect(meta).toMatchObject({name:'示例.txt',size:Buffer.from(payload.base64,'base64').length,author:a.id})
    expect(await readdir(file+'.attachments')).toEqual([meta.id])
    expect(await readFile(file,'utf8')).not.toContain(payload.base64)
    authority = new TeamAuthority(file)
    const retried = await ask<TeamAttachment>(a,'attachment-upload',payload)
    expect(retried).toEqual(meta)
    await expect(ask(a,'attachment-upload',{...payload,base64:'YQ=='})).rejects.toMatchObject({status:409})
    const s = await ask<TeamState>(a,'state')
    expect(s.cards[0]?.attachments).toEqual([meta])
    expect(s.cards[0]?.version).toBe(card.version+1)
    expect(JSON.stringify(s)).not.toContain(payload.base64)
    expect(JSON.stringify(await ask<TeamState>(b,'state'))).not.toContain(meta.id)
    await expect(ask(b,'attachment-download',{id:card.id,attachmentId:meta.id})).rejects.toMatchObject({status:404})
    await expect(ask(a,'attachment-download',{id:other.id,attachmentId:meta.id})).rejects.toMatchObject({status:404})
    expect(await ask<TeamAttachmentDownload>(a,'attachment-download',{id:card.id,attachmentId:meta.id})).toEqual({attachment:meta,base64:payload.base64})
    expect(await authority.admin('attachment-download',{id:card.id,attachmentId:meta.id})).toEqual({attachment:meta,base64:payload.base64})
    // A locally tampered symlink must not read another path as content.
    if (process.platform !== 'win32') {
      const path = join(file+'.attachments',meta.id)
      await unlink(path); await symlink(file,path)
      await expect(ask(a,'attachment-download',{id:card.id,attachmentId:meta.id})).rejects.toMatchObject({status:500})
    }
    await authority.admin('revoke',{memberId:a.id})
    await expect(ask(a,'attachment-download',{id:card.id,attachmentId:meta.id})).rejects.toMatchObject({status:401})
    await expect(ask(a,'attachment-upload',payload)).rejects.toMatchObject({status:401})
  })
  it('hides canceled unpublished drafts and rejects unsafe names, bad payloads and oversized/card-limit', async () => {
    const hidden = await create({backlog:true})
    const meta = await authority.admin('attachment-upload',upload(hidden)) as TeamAttachment
    await expect(ask(a,'attachment-upload',upload(hidden))).rejects.toMatchObject({status:404})
    const latest = (await authority.state()).cards.find(c => c.id===hidden.id)!
    await authority.admin('cancel',{id:hidden.id,ifVersion:latest.version})
    await expect(ask(a,'attachment-download',{id:hidden.id,attachmentId:meta.id})).rejects.toMatchObject({status:404})
    const unassigned=await create()
    await expect(ask(a,'attachment-upload',upload(unassigned))).rejects.toMatchObject({status:403})
    const card=await create({assignee:a.id})
    await expect(ask(b,'attachment-upload',upload(card))).rejects.toMatchObject({status:403})
    for (const name of ['../bad','foo/bar','foo\\bar','C:drive','a\n.txt','CON.txt','NUL','bad.','bidi\u202Etxt'])
      await expect(ask(a,'attachment-upload',upload(card,{name}))).rejects.toMatchObject({status:400})
    await expect(ask(a,'attachment-upload',upload(card,{base64:'not!base64'}))).rejects.toMatchObject({status:400})
    await expect(ask(a,'attachment-upload',upload(card,{base64:Buffer.alloc(TEAM_ATTACHMENT_MAX_BYTES+4).toString('base64')}))).rejects.toMatchObject({status:413})
    // Recovery of an orphan produced before ledger commit.
    const orphan='attachment-'+'e'.repeat(32)
    await writeFile(join(file+'.attachments',orphan),'unused')
    for (let i=0;i<5;i++) await ask(a,'attachment-upload',upload(card,{requestId:'file-'+i}))
    expect(await readdir(file+'.attachments')).not.toContain(orphan)
    await expect(ask(a,'attachment-upload',upload(card,{requestId:'6'}))).rejects.toMatchObject({status:413})
  })
  it('enforces team byte quota atomically and does not create rejected blobs', async () => {
    const card = await create({assignee:a.id})
    const ledger = JSON.parse(await readFile(file,'utf8'))
    // Simulate already committed metadata at the cap. No upload occurs.
    for (let i=0;i<32;i++) ledger.cards.push({ ...card, id:'seed-'+i,
      attachments:[{id:'attachment-'+i.toString(16).padStart(32,'0'),name:'full.bin',size:TEAM_ATTACHMENT_MAX_BYTES,author:'Leader',at:1}] })
    await writeFile(file,JSON.stringify(ledger))
    await expect(ask(a,'attachment-upload',upload(card))).rejects.toMatchObject({status:413})
    await expect(readdir(file+'.attachments')).rejects.toMatchObject({code:'ENOENT'})
  })
  it('keeps 496-card full and delta views under network cap despite six 1MiB attachments; route limit is narrow', async () => {
    // Seed synthetic large cards directly in the fixture ledger, not via 496
    // redundant create rewrites. All six files use real member HTTP requests.
    const ledger = JSON.parse(await readFile(file,'utf8'))
    ledger.cards = Array.from({length:496},(_,i)=>({
      id:'team-fixture-'+i,title:'Fixture '+i,description:'D'.repeat(3000),prompt:'P'.repeat(2200),project:'demo',
      lane:'public',assignee:a.id,status:'todo',version:1,previousResults:[],checklist:[],comments:[],createdAt:1,updatedAt:1,
    }))
    await writeFile(file,JSON.stringify(ledger))
    const server=await startTeamServer(authority,0)
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/'
    const post=async (action:string,body:Record<string,unknown>): Promise<{status:number;value?:unknown}>=>{
      const response=await fetch(url+action,{method:'POST',headers:{authorization:'Bearer '+a.token,'content-type':'application/json'},body:JSON.stringify({...body,deviceId:a.deviceId})})
      return {status:response.status,...await response.json() as Record<string,unknown>}
    }
    try {
      const first=applyTeamSync((await post('state',{sync:TEAM_SYNC_VERSION})).value)
      const bytes=Buffer.alloc(TEAM_ATTACHMENT_MAX_BYTES,0x7a).toString('base64')
      for(let i=0;i<6;i++) expect((await post('attachment-upload',{id:'team-fixture-'+i,name:'test.bin',requestId:'bulk-'+i,base64:bytes})).status).toBe(200)
      const raw=await post('state',{sync:TEAM_SYNC_VERSION,cursor:first.cursor})
      const delta=applyTeamSync(raw.value,first)
      expect(delta.state.cards.filter(c=>c.attachments?.length)).toHaveLength(6)
      const full=await post('state',{})
      const serialized=JSON.stringify(full)
      expect(Buffer.byteLength(serialized)).toBeLessThan(8*1024*1024)
      expect(serialized).not.toContain(bytes.slice(0,100))
      expect(serialized).not.toContain(a.token)
      const corrupt=structuredClone(full.value) as TeamState
      ;(corrupt.cards[0]!.attachments![0] as any).base64=bytes.slice(0,100)
      expect(()=>applyTeamSync(corrupt)).toThrow('Invalid team synchronization response')
      expect(JSON.stringify(raw)).not.toContain(bytes.slice(0,100))
      expect((await post('comment',{id:'team-fixture-0',requestId:'large',text:'x'.repeat(300*1024)})).status).toBe(413)
      const meta=delta.state.cards[0]!.attachments![0]!
      expect((await post('attachment-download',{id:'team-fixture-0',attachmentId:meta.id})).value).toEqual({attachment:meta,base64:bytes})
      const exportReply=await post('export',{format:'json',ids:ledger.cards.map((c:TeamCard)=>c.id)})
      expect(exportReply.status).toBe(200)
      expect((exportReply.value as {count:number}).count).toBe(496)
      expect(JSON.stringify(exportReply)).not.toContain(bytes.slice(0,100))
      expect((await fetch(url+'attachment-download')).status).toBe(401)
      expect((await fetch(url+'attachment-download',{headers:{authorization:'Bearer '+a.token}})).status).toBe(415)
      expect((await readdir(file+'.attachments')).length).toBe(6)
      expect(Buffer.byteLength(await readFile(file))).toBeLessThan(8*1024*1024)
      console.log('496-card with 6MiB attachments wire bytes:', {full:Buffer.byteLength(serialized), delta:Buffer.byteLength(JSON.stringify(raw)), export:Buffer.byteLength(JSON.stringify(exportReply)), ledger:(await readFile(file)).length})
    } finally { server.closeAllConnections(); await new Promise<void>(r=>server.close(()=>r())) }
  }, 30_000)
})

describe('search and export', () => {
  it('searches only already-visible card fields, including historical results and comments', async () => {
    const c=await create({description:'SpecialDescription',prompt:'SpecialPrompt'})
    c.comments=[{id:'c',author:a.id,text:'CommentNeedle',at:1}]
    c.previousResults=[{executionId:'NOT-SEARCH',outcome:'succeeded',checklist:[],report:{summary:'ReportNeedle',changedFiles:['src/file.txt'],artifacts:[],checks:['CheckNeedle'],risk:'risk'}}]
    c.attempt='NOT-SEARCH'
    const name=(id?:string)=>id==='public'?'public':'A'
    for(const q of ['specialdescription','specialprompt','commentneedle','reportneedle','src/file','checkneedle'])
      expect(teamCardMatches(c,q,name)).toBe(true)
    expect(teamCardMatches(c,'NOT-SEARCH',name)).toBe(false)
  })
  it('fresh role-scoped selected IDs; excludes attempts, path fields, credential and body; CSV neutralizes formula', async () => {
    const privateA=await create({lane:a.id,title:' +SUM(1,2)',description:'Visible'})
    const hidden=await create({lane:b.id,title:'SecretCard'})
    const draft=await create({backlog:true,title:'HiddenDraft'})
    const publicCard=await create({title:'Public',prompt:'@cmd'})
    const attachment=await ask<TeamAttachment>(a,'attachment-upload',upload(privateA))
    const latest=(await authority.state()).cards.find(c=>c.id===privateA.id)!
    const claimed=await ask<TeamCard>(a,'claim',{id:privateA.id,ifVersion:latest.version})
    await ask(a,'begin',{id:privateA.id,attempt:claimed.attempt})
    await ask(a,'report',{id:privateA.id,attempt:claimed.attempt,executionId:'LOCAL_EXECUTION_SECRET',outcome:'succeeded',checklist:[],report:{summary:'Safe exported summary',risk:'',checks:['check'],changedFiles:['/private/absolute-path'],artifacts:['/private/secret-artifact']}})
    const ids=[privateA.id,hidden.id,draft.id,publicCard.id]
    const exported=await ask<{content:string,count:number}>(a,'export',{ids,format:'json'})
    expect(exported.count).toBe(2)
    expect(exported.content).toContain('Safe exported summary')
    for(const forbidden of [claimed.attempt!,a.token,b.token,attachment.id,upload(privateA).base64,'SecretCard','HiddenDraft','LOCAL_EXECUTION_SECRET','/private/absolute-path','/private/secret-artifact'])
      expect(exported.content).not.toContain(forbidden)
    expect(JSON.parse(exported.content).map((r:TeamCard)=>r.id)).toEqual([privateA.id,publicCard.id])
    const csv=await ask<{content:string,count:number}>(a,'export',{ids,format:'csv'})
    expect(csv.content).toContain('"\'+SUM(1,2)"')
    expect(csv.content).toContain('"\'@cmd"')
    expect(csv.content).not.toContain('SecretCard')
    await authority.admin('revoke',{memberId:a.id})
    await expect(ask(a,'export',{ids,format:'json'})).rejects.toMatchObject({status:401})
  })
})
