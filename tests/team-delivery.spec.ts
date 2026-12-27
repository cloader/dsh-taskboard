import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ExecutionRecord } from '../src/shared/protocol.ts'
import type { TeamCard, TeamState } from '../src/shared/team.ts'
import { collectTeamGitEvidence, normalizeDeliveryLinks, normalizeGitEvidence, previewTeamDelivery, MAX_PATCH_BYTES } from '../src/host/team/delivery.ts'
import { TeamAuthority } from '../src/host/team/server.ts'

let dir: string, repo: string, worktree: string, execution: ExecutionRecord
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {cwd, encoding:'utf8', stdio:['ignore','pipe','pipe']}).trim()
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(),'dsh-delivery-'))
  repo = join(dir,'root'); worktree = join(dir,'isolated')
  git(dir,'init','-b','main',repo)
  git(repo,'config','user.email','test@example.invalid'); git(repo,'config','user.name','Local test')
  await writeFile(join(repo,'source.ts'),'export const number = 1\n')
  git(repo,'add','.'); git(repo,'commit','-m','initial')
  const baseCommit = git(repo,'rev-parse','HEAD')
  git(repo,'worktree','add','-b','task-delivery',worktree,'HEAD')
  await writeFile(join(worktree,'source.ts'),'export const number = 7\n')
  await writeFile(join(worktree,'with space.txt'),'actual committed addition\n')
  git(worktree,'add','.'); git(worktree,'commit','-m','do not share commit subject')
  const headCommit = git(worktree,'rev-parse','HEAD')
  await writeFile(join(worktree,'source.ts'),'CURRENT DIRTY SECRET\n')
  await writeFile(join(worktree,'private-dirty.txt'),'UNTRACKED SECRET\n')
  execution = {id:'e-1',trigger:'manual',outcome:'succeeded',isolation:'worktree',branch:'task-delivery',worktreePath:worktree,baseCommit,headCommit,dirtyFiles:[' M source.ts','?? private-dirty.txt'],dirtyFilesTotal:2}
})
afterEach(async () => { await rm(dir,{recursive:true,force:true}) })
describe('team delivery Git facts',()=>{
  it('reads recorded commit boundaries in real Git worktree without source/content or absolute paths',async()=>{
    const evidence = await collectTeamGitEvidence(execution)
    expect(evidence?.repositories[0]).toMatchObject({branch:'task-delivery',baseCommit:execution.baseCommit,headCommit:execution.headCommit,commits:[execution.headCommit],changedPaths:['source.ts','with space.txt'],dirtyPaths:['source.ts','private-dirty.txt']})
    const json=JSON.stringify(evidence)
    for (const forbidden of [dir,'actual committed addition','SECRET','do not share commit subject']) expect(json).not.toContain(forbidden)
    // Later commit and dirty changes do not alter original execution evidence.
    git(worktree,'add','.'); git(worktree,'commit','-m','later')
    expect(await collectTeamGitEvidence(execution)).toEqual(evidence)
    const preview = await previewTeamDelivery(execution,evidence)
    expect(preview.patch).toContain('+export const number = 7')
    expect(preview.patch).toContain('+actual committed addition')
    expect(preview.patch).not.toContain('SECRET')
    expect(await previewTeamDelivery(execution,evidence)).toEqual(preview)
  })
  it('refuses unknown boundary, unavailable worktree, sensitive paths, oversized and binary content',async()=>{
    const evidence = await collectTeamGitEvidence(execution)
    expect((await previewTeamDelivery({...execution,headCommit:'a'.repeat(40)},evidence)).patch).toBeUndefined()
    expect(await collectTeamGitEvidence({...execution,worktreePath:join(worktree,'absent')})).toBeUndefined()
    git(worktree,'restore','source.ts'); git(worktree,'clean','-fd')
    for (const [name,content] of [['.env','API_KEY=test'],['large.txt','x'.repeat(MAX_PATCH_BYTES+2000)],['binary.bin',Buffer.from([0,2,0,100])]] as const) {
      await writeFile(join(worktree,name),content);git(worktree,'add','.');git(worktree,'commit','-m','withhold')
      const current = {...execution,headCommit:git(worktree,'rev-parse','HEAD')}
      const facts = await collectTeamGitEvidence(current)
      expect(await previewTeamDelivery(current,facts)).toMatchObject({omitted:true})
      expect((await previewTeamDelivery(current,facts)).patch).toBeUndefined()
      git(worktree,'reset','--hard',execution.headCommit!)
    }
  })
  it('validates relative metadata and HTTPS commit/PR links without fetching',()=>{
    const base = {repo:'',branch:'task',baseCommit:'a'.repeat(40),headCommit:'b'.repeat(40),commits:[],dirtyPaths:[],changedPaths:[],truncated:false}
    for(const p of ['/tmp/private','C:\\private','../secret','nested/../secret','a\0b']) expect(()=>normalizeGitEvidence({repositories:[{...base,changedPaths:[p]}]})).toThrow()
    expect(normalizeGitEvidence({repositories:[{...base,privateKey:'no'}]})).toEqual({repositories:[base]})
    expect(normalizeDeliveryLinks(['https://git.example/org/repo/pull/12','https://gitlab.example/org/repo/-/merge_requests/4'])).toHaveLength(2)
    for(const l of ['http://example.com/repo/pull/1','https://a:token@example.com/repo/pull/1','https://example.com/repo/pull/1?token=x','javascript:alert(1)','https://example.com/path']) expect(()=>normalizeDeliveryLinks([l])).toThrow()
  })
})
describe('team delivery authority',()=>{
  it('fences current attempt/member and keeps opt-in patch and metadata out of other member snapshots',async()=>{
    const authority = new TeamAuthority(join(dir,'ledger.json')); await authority.initialize()
    const a = await authority.admin('invite',{name:'A'}) as {id:string;token:string}
    const b = await authority.admin('invite',{name:'B'}) as typeof a
    const da=randomUUID(),db=randomUUID()
    const ask=(actor:typeof a,action:string,body:Record<string,unknown>={})=>authority.member(action,actor.token,{deviceId:actor===a?da:db,...body})
    const c=await authority.admin('create',{title:'delivery',project:'app',lane:'public',assignee:a.id,checklist:[],requestId:'req'}) as TeamCard
    const grant=await ask(a,'claim',{id:c.id,ifVersion:c.version}) as TeamCard
    const target={id:c.id,attempt:grant.attempt,executionId:execution.id}
    await ask(a,'begin',target)
    const gitEvidence=await collectTeamGitEvidence(execution)
    const report=await ask(a,'report',{...target,outcome:'succeeded',checklist:[],gitEvidence}) as TeamCard
    const body={...target,ifVersion:report.version,confirm:true,links:['https://git.example/repo/pull/42'],patch:(await previewTeamDelivery(execution,gitEvidence)).patch}
    expect(await authority.admin('delivery-review',target)).toBeNull()
    expect((await authority.state()).cards[0]?.result?.gitEvidence).toEqual(gitEvidence)
    expect((await ask(b,'state') as TeamState).cards[0]?.result?.gitEvidence).toBeUndefined()
    expect((await ask(b,'comment',{id:c.id,requestId:'comment',text:'ok'}) as TeamCard).result?.gitEvidence).toBeUndefined()
    body.ifVersion=(await authority.state()).cards[0]!.version
    await expect(ask(a,'delivery-share',{...body,confirm:false})).rejects.toMatchObject({status:409})
    await expect(ask(b,'delivery-share',body)).rejects.toMatchObject({status:409})
    await expect(ask(a,'delivery-share',{...body,patch:'diff --git '+ 'X'.repeat(MAX_PATCH_BYTES)})).rejects.toMatchObject({status:400})
    await expect(ask(a,'delivery-share',{...body,executionId:'other'})).rejects.toMatchObject({status:409})
    expect(await ask(a,'delivery-share',body)).toEqual({shared:true})
    expect(await ask(a,'delivery-share',body)).toEqual({shared:true})
    expect(await authority.admin('delivery-review',target)).toMatchObject({patch:body.patch,links:body.links})
    for (const actor of [a,b]) {
      const json=JSON.stringify(await ask(actor,'state'))
      expect(json).not.toContain('actual committed addition'); expect(json).not.toContain('/pull/42')
      await expect(ask(actor,'delivery-review',target)).rejects.toMatchObject({status: actor===a?404:409})
    }
    // Simulate a populated private store without creating 84 extra cards:
    // keep existing valid records under the aggregate quota, then reject a
    // replacement that would exceed it. The failed write must not persist.
    const file=join(dir,'ledger.json')
    const ledger=JSON.parse(await readFile(file,'utf8'))
    const old=ledger.deliveries[c.id]
    const maxPatch='diff --git '+ 'x'.repeat(MAX_PATCH_BYTES-'diff --git '.length)
    for(let i=0;i<84;i++) ledger.deliveries['fixture-'+i]={...old,executionId:'fixture-'+i,patch:maxPatch}
    ledger.deliveries['padding']={...old,patch:'diff --git '}
    const padding=4*1024*1024-Buffer.byteLength(JSON.stringify(ledger.deliveries))-2048
    expect(padding).toBeGreaterThanOrEqual(0)
    ledger.deliveries.padding.patch+='x'.repeat(padding)
    expect(Buffer.byteLength(JSON.stringify(ledger.deliveries))).toBeLessThan(4*1024*1024)
    await writeFile(file,JSON.stringify(ledger))
    const v=(await authority.state()).cards[0]!.version
    await expect(ask(a,'delivery-share',{...body,ifVersion:v,patch:maxPatch})).rejects.toMatchObject({status:413})
    expect(await authority.admin('delivery-review',target)).toMatchObject({patch:body.patch})
    const rejected=await authority.admin('reject',{id:c.id,ifVersion:v,requestId:'reject',text:'rework'}) as TeamCard
    await expect(authority.admin('delivery-review',target)).rejects.toMatchObject({status:409})
    await ask(a,'claim',{id:c.id,ifVersion:rejected.version})
    await expect(ask(a,'delivery-share',body)).rejects.toMatchObject({status:409})
  })
})
