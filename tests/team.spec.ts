import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TeamAuthority, startTeamServer } from '../src/host/team/server.ts'
import type { TeamCard, TeamState } from '../src/shared/team.ts'

let dir: string, authority: TeamAuthority
const deviceA = randomUUID(), deviceB = randomUUID()
let a: { id: string; token: string }, b: { id: string; token: string }
const create = (lane = 'public', extra = {}) => authority.admin('create', { title: 'Team task', project: 'app', lane, checklist: ['test'], requestId: randomUUID(), ...extra }) as Promise<TeamCard>
const ask = (actor: typeof a, action: string, body: Record<string, unknown> = {}) => authority.member(action, actor.token, { ...body, deviceId: actor === a ? deviceA : deviceB })
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-team-'))
  authority = new TeamAuthority(join(dir, 'server.json'))
  await authority.initialize()
  a = await authority.admin('invite', { name: 'A' }) as typeof a
  b = await authority.admin('invite', { name: 'B' }) as typeof b
  await ask(a,'state'); await ask(b,'state')
})
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

describe('team authority', () => {
  it('isolates private lanes, including guessed IDs, comments and reports', async () => {
    const privateA = await create(a.id), privateB = await create(b.id), publicCard = await create()
    const sa = await ask(a,'state') as TeamState, sb = await ask(b,'state') as TeamState
    expect(sa.cards.map(c=>c.id)).toEqual([privateA.id,publicCard.id])
    expect(sb.cards.map(c=>c.id)).toEqual([privateB.id,publicCard.id])
    expect(JSON.stringify(sa)).not.toContain(a.token)
    for (const action of ['claim','report','progress','comment']) await expect(ask(b, action, { id:privateA.id, ifVersion:1, requestId:'x', text:'bad' })).rejects.toMatchObject({status:404})
    await expect(ask(a, 'accept', {id:privateA.id})).rejects.toMatchObject({status:409})
  })
  it('atomic public claim across separate authority instances; identity-bound idempotent grant', async () => {
    const c = await create()
    const other = new TeamAuthority(join(dir, 'server.json'))
    const both = await Promise.allSettled([ask(a,'claim',{id:c.id,ifVersion:c.version}),other.member('claim',b.token,{deviceId:deviceB,id:c.id,ifVersion:c.version})])
    expect(both.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect(both.filter(r=>r.status==='rejected')).toHaveLength(1)
    const granted = (both.find(r=>r.status==='fulfilled') as PromiseFulfilledResult<TeamCard>).value
    expect(granted.dispatch).toBe('claimed')
    const winner = granted.assignee===a.id?a:b
    expect((await ask(winner,'claim',{id:c.id,ifVersion:1}) as TeamCard).attempt).toBe(granted.attempt)
    await expect(authority.member('state',winner.token,{deviceId:randomUUID()})).rejects.toMatchObject({status:403})
  })
  it('delivers assigned task, rejects late attempt results, retries report after restart without duplicate', async () => {
    const c=await create(a.id)
    await expect(ask(b,'claim',{id:c.id,ifVersion:c.version})).rejects.toMatchObject({status:404})
    const grant=await ask(a,'claim',{id:c.id,ifVersion:c.version}) as TeamCard
    const progress=await ask(a,'progress',{id:c.id,attempt:grant.attempt,blocked:false,waitingForHuman:true}) as TeamCard
    expect(progress.dispatch).toBe('running')
    const payload={id:c.id,attempt:grant.attempt,executionId:'e-1',outcome:'succeeded',checklist:[true],report:{summary:'worked',changedFiles:[],checks:['ok'],artifacts:[],risk:''}}
    const report=await ask(a,'report',payload) as TeamCard
    expect(report.status).toBe('in_review')
    authority=new TeamAuthority(join(dir,'server.json'))
    expect(await ask(a,'report',payload)).toEqual(report)
    await expect(ask(a,'report',{...payload,executionId:'different'})).rejects.toMatchObject({status:409})
    const returned=await authority.admin('reject',{id:c.id,ifVersion:report.version,requestId:'review',text:'fix regression'}) as TeamCard
    expect(returned.assignee).toBe(a.id)
    expect(returned.previousResults).toHaveLength(1)
    const again=await ask(a,'claim',{id:c.id,ifVersion:returned.version}) as TeamCard
    expect(again.attempt).not.toBe(grant.attempt)
    await expect(ask(a,'report',payload)).rejects.toMatchObject({status:409})
    const revised=await ask(a,'report',{...payload,attempt:again.attempt,executionId:'e-2'}) as TeamCard
    await expect(authority.admin('accept',{id:c.id,ifVersion:report.version})).rejects.toMatchObject({status:409})
    const done=await authority.admin('accept',{id:c.id,ifVersion:revised.version}) as TeamCard
    expect(done.status).toBe('done')
    expect((await ask(a,'state') as TeamState).cards[0]?.status).toBe('done')
  })
  it('failed startup can retry only as same member; revoked access and canceled grants are fenced', async () => {
    const c=await create('public',{assignee:a.id})
    const grant=await ask(a,'claim',{id:c.id,ifVersion:c.version}) as TeamCard
    expect(grant.dispatch).toBe('claimed')
    const failed=await ask(a,'report',{id:c.id,attempt:grant.attempt,executionId:'failed',outcome:'failed',checklist:[false]}) as TeamCard
    expect(failed.status).toBe('todo')
    expect(failed.assignee).toBe(a.id)
    await expect(ask(b,'claim',{id:c.id,ifVersion:failed.version})).rejects.toMatchObject({status:409})
    const again=await ask(a,'claim',{id:c.id,ifVersion:failed.version}) as TeamCard
    await authority.admin('cancel',{id:c.id,ifVersion:again.version})
    await expect(ask(a,'report',{id:c.id,attempt:again.attempt,executionId:'late',outcome:'succeeded',checklist:[true]})).rejects.toMatchObject({status:409})
    await authority.admin('revoke',{memberId:a.id})
    await expect(ask(a,'state')).rejects.toMatchObject({status:401})
  })
  it('network route never exposes admin actions, even with a valid member credential', async () => {
    const server=await startTeamServer(authority,0)
    try {
      const port=(server.address() as {port:number}).port
      const call=(action:string,token?:string)=>fetch('http://127.0.0.1:'+port+'/v1/'+action,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify({deviceId:deviceA})})
      expect((await call('state')).status).toBe(401)
      expect((await call('invite',a.token)).status).toBe(404)
      const response=await call('state',a.token)
      expect(response.status).toBe(200)
      expect(JSON.stringify(await response.json())).not.toContain(a.token)
    } finally { server.closeAllConnections(); await new Promise<void>(r=>server.close(()=>r())) }
  })
})
