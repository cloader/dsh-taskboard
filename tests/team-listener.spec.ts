import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { request } from 'node:https'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { closeTeamListener, parseTeamListener, validateTeamListener } from '../src/host/team/listener.ts'
import { startTeamServer, TeamAuthority } from '../src/host/team/server.ts'
import { TeamRuntime } from '../src/host/team/runtime.ts'
import { TaskStore } from '../src/host/store.ts'
import type { ExecutionService } from '../src/host/execution.ts'
import type { WorkspaceFace } from '../src/host/tools.ts'
import type { TeamLocalState } from '../src/shared/team.ts'

const dirs: string[] = []
let hasOpenSSL = false
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); hasOpenSSL = true } catch { /* optional CLI for ephemeral TLS test only */ }
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, {recursive:true,force:true}) })
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(),'dsh-team-tls-')); dirs.push(dir)
  const authority = new TeamAuthority(join(dir,'dsh-taskboard-team-server.json')); await authority.initialize()
  return {dir,authority}
}
function certificate(dir: string) {
  const certPath = join(dir,'fixture-cert.pem'), keyPath = join(dir,'fixture-key.pem')
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',keyPath,'-out',certPath],{stdio:'ignore'})
  return {certPath,keyPath}
}
async function freePort(): Promise<number> {
  const s = createServer()
  await new Promise<void>((resolve,reject)=> {s.once('error',reject);s.listen(0,'127.0.0.1',resolve)})
  const port=(s.address() as {port:number}).port
  await new Promise<void>((resolve,reject)=>s.close(err=>err?reject(err):resolve()))
  return port
}
const httpsCall=async (port:number,ca:Buffer|undefined,action:string,deviceId:string,token?:string):Promise<{status:number;body:any}>=>new Promise((resolve,reject)=>{
  const req=request({hostname:'127.0.0.1',port,path:'/v1/'+action,method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},ca,rejectUnauthorized:true},res=>{
    const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(Buffer.from(chunk)));res.on('end',()=>resolve({status:res.statusCode!,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))}));res.on('error',reject)
  })
  req.on('error',reject);req.setTimeout(4000,()=>req.destroy(Error('timeout')));req.end(JSON.stringify({deviceId}))
})
const httpCall=async (port:number,deviceId:string,token?:string)=>fetch('http://127.0.0.1:'+port+'/v1/state',{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify({deviceId})})

describe('team safe bind and direct TLS',()=>{
  it('does not broaden plain loopback and rejects DNS, malformed host and relative TLS paths',()=>{
    expect(validateTeamListener('127.0.0.1')).toEqual({host:'127.0.0.1'})
    expect(validateTeamListener('::1')).toEqual({host:'::1'})
    for(const host of ['0.0.0.0','::','192.168.1.50','localhost','https://example.com','192.168.1.1:1234','127.0.0.2','']) expect(()=>validateTeamListener(host)).toThrow()
    expect(()=>validateTeamListener('0.0.0.0',{certPath:'some-cert.pem',keyPath:'some-key.pem'})).toThrow('absolute local file paths')
    expect(()=>parseTeamListener({tlsEnabled:'false'})).toThrow('Invalid TLS setting')
    expect(parseTeamListener({})).toEqual({host:'127.0.0.1'})
  })
  it('rejects non-loopback plaintext network listener before listen',async()=>{
    const {authority}=await fixture()
    await expect(startTeamServer(authority,0,'0.0.0.0')).rejects.toMatchObject({status:400})
  })
  it.skipIf(!hasOpenSSL)('serves actual member HTTPS over wildcard TCP bind, validates trust and never exposes admin/key paths',async()=>{
    const {authority,dir}=await fixture(),files=certificate(dir),ca=await readFile(files.certPath)
    const m=await authority.admin('invite',{name:'Member'}) as {id:string;token:string},device=randomUUID()
    const server=await startTeamServer(authority,0,'0.0.0.0',files)
    try {
      const port=(server.address() as {port:number}).port
      expect((server.address() as {address:string}).address).toBe('0.0.0.0')
      await expect(httpsCall(port,undefined,'state',device,m.token)).rejects.toThrow()
      expect((await httpsCall(port,ca,'state',device)).status).toBe(401)
      const response=await httpsCall(port,ca,'state',device,m.token)
      expect(response.status).toBe(200)
      expect(response.body.value.memberId).toBe(m.id)
      expect(JSON.stringify(response.body)).not.toContain(m.token)
      expect(JSON.stringify(response.body)).not.toContain(files.keyPath)
      expect((await httpsCall(port,ca,'invite',device,m.token)).status).toBe(404)
    }finally{await closeTeamListener(server)}
  })
  it.skipIf(!hasOpenSSL)('same-port upgrade and downgrade is recoverable; malformed TLS files fail before disrupting the old listener',async()=>{
    const {dir}=await fixture(),files=certificate(dir),ca=await readFile(files.certPath)
    const store=new TaskStore({file:join(dir,'tasks.json')})
    const workspaces: WorkspaceFace={get:()=>undefined,resolveByPath:async()=>undefined,list:()=>[]}
    const runtime=new TeamRuntime(dir,store,{} as ExecutionService,workspaces,store.load())
    const port=await freePort()
    try {
      await runtime.request('config',{mode:'server',port})
      const m=await runtime.request('invite',{name:'A'}) as {id:string;token:string},device=randomUUID()
      expect((await httpCall(port,device,m.token)).status).toBe(200)
      const malformed=join(dir,'other.pem');await writeFile(malformed,'not TLS')
      await expect(runtime.request('config',{mode:'server',port,bindHost:'0.0.0.0',tlsEnabled:true,tlsCertPath:malformed,tlsKeyPath:files.keyPath})).rejects.toMatchObject({status:400})
      expect((await httpCall(port,device,m.token)).status).toBe(200)
      await expect(runtime.request('config',{mode:'server',port,bindHost:'0.0.0.0',tlsEnabled:false})).rejects.toMatchObject({status:400})
      expect((await httpCall(port,device,m.token)).status).toBe(200)
      const secure=await runtime.request('config',{mode:'server',port,bindHost:'0.0.0.0',tlsEnabled:true,tlsCertPath:files.certPath,tlsKeyPath:files.keyPath}) as TeamLocalState
      expect(secure).toMatchObject({connected:true,listener:{host:'0.0.0.0',tls:files}})
      expect((await httpsCall(port,ca,'state',device,m.token)).body.value.memberId).toBe(m.id)
      await runtime.request('config',{mode:'server',port,bindHost:'127.0.0.1',tlsEnabled:false})
      expect((await httpCall(port,device,m.token)).status).toBe(200)
      expect((await runtime.request('state') as TeamLocalState).listener).toEqual({host:'127.0.0.1'})
    }finally{runtime.dispose()}
  },15000)
})
