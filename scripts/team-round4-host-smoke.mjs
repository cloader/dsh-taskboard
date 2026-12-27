/**
 * Opt-in real DSH exercise. Uses only disposable workspaces and a local,
 * deterministic Messages mock. No external model/account or production files.
 * Usage: node scripts/team-host-smoke.mjs <dsh bin.js> <installed web profile dir> <output dir>
 */
import assert from 'node:assert/strict'
import {spawn, execFileSync} from 'node:child_process'
import {createServer, request as httpRequest} from 'node:http'
import {createServer as createHttpsServer} from 'node:https'
import {once} from 'node:events'
import {mkdir,writeFile,readFile,cp,readdir,stat,rename} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {randomUUID} from 'node:crypto'
const [binArg, profileArg, outArg] = process.argv.slice(2)
if (!binArg || !profileArg || !outArg) throw Error('DSH bin, installed web profile and disposable output dir required')
const bin=resolve(binArg), profile=resolve(profileArg), root=resolve(outArg), source=process.cwd()
await mkdir(root,{recursive:true})
const tlsCertPath=join(root,'fixture-ca.pem'),tlsKeyPath=join(root,'fixture-key.pem')
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',tlsKeyPath,'-out',tlsCertPath],{stdio:'ignore'})
let releaseLive=false
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
const exists=async p=>!!await stat(p).catch(()=>null)
const hostVersion=JSON.parse(await readFile(resolve(bin,'../../package.json'),'utf8')).version
const result={host:'DSH '+hostVersion+' real web composition',node:process.version,commit:git(source,'rev-parse','HEAD'),provider:'local deterministic text and tool-use fixture, no external model',steps:[]}
function pass(name,details={}){result.steps.push({name,...details});console.log('PASS',name,JSON.stringify(details))}
const running=[], providers=[], proxies=[]
const states={}
const listen=async server=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));return server.address().port}
const read=async req=>{const chunks=[];for await(const b of req)chunks.push(b);return Buffer.concat(chunks)}
const endpoint=server=> 'http://127.0.0.1:'+server.address().port
let sequence=0, heldTitle='', holdEntered=false
let leaderTargetId='', expectedAgentPrivate='', leaderToolCalls=0
const leaderToolNames=['taskboard_team_members','taskboard_team_list','taskboard_team_get','taskboard_team_dispatch']
const observedTools={Leader:new Set(),A:new Set(),B:new Set()}
const leaderResultErrors=[]
function mock(name,ws){
  let requests=0, bashCalls=0, reportCalls=0
  const server=createServer(async(req,res)=>{
    try{
      const body=JSON.parse((await read(req)).toString()||'{}')
      if(req.method!=='POST'||!req.url.includes('/messages')){res.writeHead(404);res.end('{}');return}
      requests++
      const tools=body.tools??[], messages=body.messages??[], json=JSON.stringify(messages)
      for(const t of tools)observedTools[name].add(t.name)
      const title=json.match(/TEAM_[A-Z0-9_]+/)?.[0]
      if (name==='A' && title && heldTitle===title) {
        holdEntered=true; const until=Date.now()+30000
        while(heldTitle===title && Date.now()<until) await sleep(100)
      }
      const tId=json.match(/t-team-[a-f0-9]{32}/)?.[0]
      const toolUses=messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(c=>c.type==='tool_use'):[])
      const bash=tools.find(t=>t.name==='bash'), report=tools.find(t=>t.name==='taskboard_execution_report')
      const priorBash=toolUses.some(t=>t.name==='bash'), priorReport=toolUses.some(t=>t.name==='taskboard_execution_report')
      let block={type:'text',text:'Deterministic team fixture done.'}, stop='end_turn'
      if(name==='Leader'&&title==='TEAM_LEADER_AGENT'){
        const plan=[
          ['taskboard_team_members',{}],
          ['taskboard_team_list',{limit:20}],
          ['taskboard_team_dispatch',{action:'create',target:'member',memberId:leaderTargetId,requestId:'fixture-agent-private',title:'TEAM_AGENT_PRIVATE',project:'agent-sample',description:'Synthetic real Leader tool dispatch',prompt:'Write a marker and use the execution report tool',checklist:[]}],
          ['taskboard_team_dispatch',{action:'create',target:'member',memberId:leaderTargetId,requestId:'fixture-agent-private',title:'TEAM_AGENT_PRIVATE',project:'agent-sample',description:'Synthetic real Leader tool dispatch',prompt:'Write a marker and use the execution report tool',checklist:[]}],
          ['taskboard_team_dispatch',{action:'create',target:'public',requestId:'fixture-agent-public',title:'TEAM_AGENT_PUBLIC',project:'agent-sample',prompt:'Synthetic public task',checklist:[]}],
          ['taskboard_team_get',{id:expectedAgentPrivate}],
        ]
        const completed=toolUses.filter(t=>leaderToolNames.includes(t.name)).length
        const ids=new Set(toolUses.filter(t=>leaderToolNames.includes(t.name)).map(t=>t.id))
        for(const m of messages)if(Array.isArray(m.content))for(const c of m.content)if(c.type==='tool_result'&&ids.has(c.tool_use_id)&&c.is_error===true)leaderResultErrors.push(c.tool_use_id)
        if(completed<plan.length){
          const [tool,input]=plan[completed]
          if(!tools.some(t=>t.name===tool))throw Error('Missing Leader tool '+tool)
          leaderToolCalls++;stop='tool_use'
          block={type:'tool_use',id:'toolu_team_'+(++sequence),name:tool,input}
        }else if(report&&!priorReport){
          reportCalls++;stop='tool_use';block={type:'tool_use',id:'toolu_team_'+(++sequence),name:'taskboard_execution_report',input:{summary:'Leader dispatched member and public cards using team tools',changedFiles:[],checks:['synthetic real host'],artifacts:[]}}
        }
      }else if(title&&tId&&bash&&!priorBash){
        bashCalls++;stop='tool_use'
        const dir=join(ws,'.dsh-worktrees',tId)
        const marker='sentinel-'+title+'.txt'
        const cmd="set -eu; printf '%s\\n' '"+name+"' >> '"+marker+"'; git add '"+marker+"'; git commit -m 'team fixture "+title+"' ; printf 'TEAM_BASH_OK\\n'"
        block={type:'tool_use',id:'toolu_team_'+(++sequence),name:'bash',input:{command:cmd,description:'Write synthetic team test marker and commit',workdir:dir}}
      }else if(title==='TEAM_R4_LIVE'&&name==='A'&&tId&&report&&!priorReport){
        const steps=toolUses.filter(x=>['taskboard_comment_add','taskboard_checklist'].includes(x.name)).length
        const local=await states[name].get('/tasks/'+tId)
        const itemId=local.checklist[0].id
        let tool,input
        if(steps===0){tool='taskboard_comment_add';input={id:tId,body:'R4_LIVE_FIRST synthetic progress comment'}}
        else if(steps===1){tool='taskboard_checklist';input={id:tId,action:'check',itemId,ifVersion:local.version,note:'R4 live check evidence'}}
        else if(steps===2){const until=Date.now()+60000;while(!releaseLive&&Date.now()<until)await sleep(100);if(!releaseLive)throw Error('live test gate timed out');tool='taskboard_checklist';input={id:tId,action:'uncheck',itemId,ifVersion:local.version}}
        else if(steps===3){tool='taskboard_comment_add';input={id:tId,body:'R4_LIVE_SECOND offline progress comment'}}
        else {tool='taskboard_execution_report';input={summary:'Deterministic fixture for '+title+' on A',changedFiles:['sentinel-'+title+'.txt'],checks:['Synthetic host tool fixture'],artifacts:[],risk:'No external model used'};reportCalls++}
        stop='tool_use';block={type:'tool_use',id:'toolu_team_'+(++sequence),name:tool,input}
      }else if(title&&report&&!priorReport){
        reportCalls++;stop='tool_use'
        block={type:'tool_use',id:'toolu_team_'+(++sequence),name:'taskboard_execution_report',input:{summary:'Deterministic fixture for '+title+' on '+name,changedFiles:['sentinel-'+title+'.txt'],checks:['Synthetic host tool fixture'],artifacts:[],risk:'No external model used'}}
      }
      console.log('MODEL',name,JSON.stringify({title,hasBash:!!bash,hasReport:!!report,priorBash,priorReport,block:block.type,tool:block.name}))
      const send=(type,body)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n')
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'})
      send('message_start',{message:{id:'msg_'+(++sequence),type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:100,output_tokens:0}}})
      if(block.type==='tool_use'){
        send('content_block_start',{index:0,content_block:{...block,input:{}}})
        send('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}})
      } else send('content_block_start',{index:0,content_block:block})
      send('content_block_stop',{index:0});send('message_delta',{delta:{stop_reason:stop,stop_sequence:null},usage:{output_tokens:20}});send('message_stop',{});res.end()
    }catch(e){console.error('MODEL_ERROR',name,String(e));if(!res.headersSent)res.writeHead(500);res.end('{}')}
  })
  providers.push(server)
  return {server, stats:()=>({requests,bashCalls,reportCalls})}
}
async function setup(name){
  const home=join(root,name,'dsh'),ws=join(root,name,'repo'),xdg=join(root,name,'home')
  assert.equal(await exists(home),false,'Use a fresh output directory')
  await mkdir(ws,{recursive:true});await mkdir(join(home,'storages'),{recursive:true})
  git(ws,'init','-b','main');git(ws,'config','user.name','Team Test');git(ws,'config','user.email','test@example.invalid')
  await writeFile(join(ws,'.gitignore'),'.dsh-worktrees/\n');await writeFile(join(ws,'base.txt'),'BASE '+name+'\n')
  git(ws,'add','.');git(ws,'commit','-m','fixture baseline')
  await cp(profile,join(home,'profiles','web'),{recursive:true,dereference:false})
  const installed=join(home,'profiles','web','node_modules','dsh-taskboard')
  await cp(join(source,'lib'),join(installed,'lib'),{recursive:true,force:true})
  // A real installed plugin composition with the just-built branch artifacts.
  const time=new Date().toISOString(), workspaceId='ws-'+name
  await writeFile(join(home,'storages/workspace.json'),JSON.stringify({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[workspaceId],archivedSessionIds:[],pinnedSessionIds:[]},tables:{workspaces:{[workspaceId]:{path:ws,title:'Team fixture '+name,sessionIds:[],createdAt:time,updatedAt:time}}}}))
  await writeFile(join(home,'dsh-taskboard.json'),JSON.stringify({schemaVersion:1,revision:0,settings:{defaultIsolation:'worktree'},tasks:[]}))
  const model=mock(name,ws);await listen(model.server)
  const host={name,home,ws,workspaceId,xdg,model}
  states[name]=host;return host
}
async function boot(host){
  const {name,home,ws,xdg,model}=host
  const child=spawn(process.execPath,[bin,'web','--host','127.0.0.1','--port','0','--no-open'],{cwd:ws,env:{PATH:process.env.PATH,HOME:xdg,XDG_DATA_HOME:join(xdg,'data'),XDG_CONFIG_HOME:join(xdg,'config'),XDG_CACHE_HOME:join(xdg,'cache'),DSH_HOME:home,LANG:'C.UTF-8',DEEPSEEK_BASE_URL:endpoint(model.server),DEEPSEEK_API_KEY:'synthetic-test-only-not-an-api-key',NODE_EXTRA_CA_CERTS:tlsCertPath,NO_PROXY:'127.0.0.1,localhost'},stdio:['ignore','pipe','pipe']})
  host.child=child;running.push(child);let log='',err=''
  child.stdout.on('data',c=>log+=c);child.stderr.on('data',c=>err+=c)
  host.logs=()=>log+'\n'+err
  let match
  for(let i=0;i<300;i++){match=log.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/);if(match)break;if(child.exitCode!==null)throw Error(name+' host exited '+child.exitCode+' '+err);await sleep(100)}
  assert.ok(match,name+' startup: '+err)
  const url=new URL(match[1]), landing=await fetch(url,{redirect:'manual'});assert.equal(landing.status,303)
  const Cookie=landing.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');assert.ok(Cookie);await landing.arrayBuffer()
  host.origin=url.origin;host.cookie=Cookie
  host.req=async(path,body,allowError=false)=>{
    const r=await fetch(host.origin+'/dsh-taskboard'+path,{signal:AbortSignal.timeout(25000),headers:{Cookie,'x-dsh-team':'1',...body!==undefined?{'content-type':'application/json'}:{}},...body!==undefined?{method:'POST',body:JSON.stringify(body)}:{}})
    const data=await r.json()
    if(!allowError&&!data.ok)throw Error(name+' '+path+' '+r.status+' '+JSON.stringify(data))
    return {status:r.status,ok:data.ok,value:data.value,error:data.error}
  }
  host.get=async path=>(await host.req(path)).value
  host.post=async(path,body)=>(await host.req(path,body)).value
  host.team=async(action,body,allowError=false)=>action?host.req('/team/'+action,body,allowError):host.req('/team')
  assert.ok((await host.get('/workspaces')).some(w=>w.id===host.workspaceId))
}
async function stop(host){
  if(host.child&&host.child.exitCode===null&&host.child.signalCode===null){host.child.kill('SIGTERM');await Promise.race([once(host.child,'exit'),sleep(3000)]);if(host.child.exitCode===null&&host.child.signalCode===null){host.child.kill('SIGKILL');await once(host.child,'exit')}}
  await writeFile(join(root,host.name+'-host.log'),(host.logs?.()??'').replace(/token=[^\s]+/g,'token=[REDACTED]'))
}
const snapshot=async host=>(await host.get('/team')).state
const getCard=async(leader,id)=>(await snapshot(leader)).cards.find(c=>c.id===id)
async function waitFor(fn,description,ms=60000){
  const end=Date.now()+ms;let value
  while(Date.now()<end){value=await fn();if(value)return value;await sleep(400)}
  throw Error('Timed out '+description+'; last '+JSON.stringify(value))
}
const create=async(leader,title,lane,opts={})=>(await leader.team('create',{requestId:randomUUID(),title,project:'sample',description:'Synthetic host validation',prompt:'Write a marker and use the execution report tool',checklist:[],lane,...opts})).value
const run=async(host,c,allowError=false,workspaceId=host.workspaceId)=>host.team('run',{id:c.id,ifVersion:c.version,workspaceId},allowError)
const mirror=async(host,id)=>{
  const team=await host.get('/team');const job=team.jobs.find(j=>j.cardId===id)
  assert.ok(job,'local job link')
  return host.get('/tasks/'+job.localId)
}
const review=async(leader,id)=>waitFor(async()=>{const c=await getCard(leader,id);return c.status==='in_review'?c:null},'review '+id)
const reportCheck=(c,name)=>{assert.equal(c.result.outcome,'succeeded');assert.ok(c.result.report?.summary?.includes('on '+name),JSON.stringify(c.result))}
/** Fourth-round combined feature regression, real installed DSH hosts.
 * The TLS reverse proxy, fixtures, files, and model are isolated and synthetic.
 * No production repository actions or external model invocation. */
try {
  const [L,A,B]=await Promise.all(['Leader','A','B'].map(setup))
  await Promise.all([L,A,B].map(boot))
  const portProbe=createServer(),port=await listen(portProbe);await new Promise(r=>portProbe.close(r))
  await L.team('config',{mode:'server',port})
  const base='http://127.0.0.1:'+port
  const ia=(await L.team('invite',{name:'A'})).value, ib=(await L.team('invite',{name:'B'})).value
  let offline=false,changes=0,streams=0;const sockets=new Set(),wire=[]
  const proxy=createHttpsServer({cert:await readFile(tlsCertPath),key:await readFile(tlsKeyPath),minVersion:'TLSv1.2'},(req,res)=>{
    if(offline){req.socket.destroy();return}
    const upstream=httpRequest(base+req.url,{method:req.method,headers:{...req.headers,host:'127.0.0.1:'+port}},up=>{
      const sse=req.url==='/v1/events'&&up.statusCode===200
      if(sse)streams++
      res.writeHead(up.statusCode,up.headers)
      let tail='',size=0;const record=[]
      up.on('data',chunk=>{
        if(sse){tail+=chunk.toString();const pieces=tail.split(/\r?\n\r?\n/);tail=pieces.pop()??'';changes+=pieces.filter(p=>/(?:^|\n)event:\s*change\s*(?:\r?\n|$)/.test(p)).length}
        else if(req.url==='/v1/state'&&up.statusCode===200){size+=chunk.length;if(size<=8*1024*1024)record.push(chunk)}
      })
      up.on('end',()=>{if(record.length){try{const value=JSON.parse(Buffer.concat(record).toString()).value;wire.push({kind:value.kind??'legacy',size,cards:value.cards?.length??0})}catch{}}})
      up.pipe(res)
    })
    upstream.on('error',()=>res.destroy());res.on('close',()=>upstream.destroy());req.pipe(upstream)
  })
  proxy.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s))});proxies.push(proxy)
  const secureUrl='https://127.0.0.1:'+await listen(proxy)
  await A.team('config',{mode:'client',url:secureUrl,token:ia.token})
  await B.team('config',{mode:'client',url:base,token:ib.token})
  await waitFor(()=>streams>0,'authenticated member SSE through HTTPS proxy')
  const initialChanges=changes
  const card=await create(L,'TEAM_R4_LIVE',ia.id,{checklist:['Verify fixture']})
  await waitFor(()=>changes>initialChanges,'visible change SSE forwarded by proxy before stream closed')
  await waitFor(async()=> (await snapshot(A)).cards.some(c=>c.id===card.id),'private card appears on real A host')
  assert.ok(!(await snapshot(B)).cards.some(c=>c.id===card.id))
  await run(A,card)
  const localLink=await waitFor(async()=> (await A.get('/team')).jobs.find(j=>j.cardId===card.id),'member local job')
  await waitFor(async()=>{const c=await getCard(L,card.id);return c.progress?.checklist?.[0]?.checked===true&&c.comments.some(x=>x.text.includes('R4_LIVE_FIRST'))?c:null},'live checked DoD + comment while Agent running')
  const beforeOffline=await getCard(L,card.id)
  assert.equal(beforeOffline.status,'in_progress')
  offline=true;for(const socket of sockets)socket.destroy()
  releaseLive=true
  await waitFor(async()=>{const local=await A.get('/tasks/'+localLink.localId);return local.executions.some(e=>e.outcome==='succeeded')?local:null},'Agent finished while disconnected')
  await waitFor(async()=> (await A.get('/team')).connected===false,'disconnected state')
  await stop(A);await boot(A)
  const offlineView=await A.get('/team')
  assert.equal(offlineView.connected,false)
  assert.ok(offlineView.cachedAt,'authenticated durable snapshot timestamp')
  assert.ok(offlineView.state.cards.some(c=>c.id===card.id),'offline restart retains last authenticated visible card')
  assert.ok(!offlineView.state.cards.some(c=>c.assignee===ib.id&&c.lane!=='public'))
  offline=false
  const completed=await review(L,card.id)
  reportCheck(completed,'A')
  assert.equal(completed.result.checklist[0].checked,false)
  assert.equal(completed.comments.filter(c=>c.text.includes('R4_LIVE_FIRST')).length,1)
  assert.equal(completed.comments.filter(c=>c.text.includes('R4_LIVE_SECOND')).length,1)
  assert.ok((await snapshot(B)).cards.every(c=>c.id!==card.id))
  assert.equal((await B.team('comment',{id:card.id,text:'forbidden',requestId:randomUUID()},true)).ok,false)
  pass('TLS reverse proxy forwarded SSE wake before stream close; real Agent checked/commented, continued offline, restarted with cached snapshot, uncheck/comment/report reconciled once')
  const ev=completed.result.gitEvidence
  assert.ok(ev?.repositories?.[0]?.headCommit,'actual Git commit evidence')
  const target={id:card.id,attempt:completed.attempt,executionId:completed.result.executionId,ifVersion:completed.version}
  const preview=(await A.team('delivery-preview',target)).value
  assert.ok(preview.patch&&preview.digest)
  await A.team('delivery-share',{...target,confirm:true,includePatch:true,digest:preview.digest,links:['https://example.invalid/repo/pull/1']})
  const onLeader=(await L.team('delivery-review',target)).value
  assert.equal(onLeader.patch,preview.patch)
  assert.ok(onLeader.patch.includes('sentinel-TEAM_R4_LIVE.txt'))
  assert.equal((await B.team('delivery-review',target,true)).ok,false)
  assert.ok(!(JSON.stringify(await snapshot(A))).includes(preview.patch))
  const current=await getCard(L,card.id)
  await L.team('accept',{id:card.id,ifVersion:current.version})
  await waitFor(async()=> (await mirror(A,card.id)).status==='done','human accepted mirror')
  const deviceA=JSON.parse(await readFile(join(A.home,'dsh-taskboard-team-client.json'),'utf8')).deviceId
  const stale=await fetch(base+'/v1/live',{method:'POST',headers:{authorization:'Bearer '+ia.token,'content-type':'application/json'},body:JSON.stringify({deviceId:deviceA,id:card.id,attempt:completed.attempt,localVersion:1,blocked:false,waitingForHuman:false,checklist:[{checked:true}],comments:[]})})
  assert.equal(stale.ok,false)
  assert.equal((await getCard(L,card.id)).status,'done')
  pass('Git evidence from actual committed worktree, explicit member patch and PR-link delivery, Leader-only review, human acceptance and stale live fence')
  // Six 1MiB bodies across two scoped cards; distinct actual uploads to the
  // real service. Later fill exact visible card count in an offline test ledger.
  const attachCards=[await create(L,'TEAM_R4_ASSET_A1',ia.id),await create(L,'TEAM_R4_ASSET_A2',ia.id)]
  let firstAttachment
  for(let i=0;i<6;i++){
    const payload=Buffer.alloc(1024*1024, i+1).toString('base64'), targetCard=attachCards[Math.floor(i/3)]
    const attachment=(await A.team('attachment-upload',{id:targetCard.id,name:'synthetic-'+i+'.bin',base64:payload,requestId:'round4-fixture-'+i})).value
    if(i===0){
      firstAttachment=attachment
      const data=(await A.team('attachment-download',{id:targetCard.id,attachmentId:attachment.id})).value
      assert.equal(data.base64,payload)
      assert.equal((await B.team('attachment-download',{id:targetCard.id,attachmentId:attachment.id},true)).ok,false)
    }
  }
  const before=await snapshot(A)
  await stop(L)
  const ledgerPath=join(L.home,'dsh-taskboard-team-server.json'), ledger=JSON.parse(await readFile(ledgerPath,'utf8'))
  for(let i=0;i<496-before.cards.length;i++){
    ledger.cards.push({id:'team-r4-volume-'+i,title:'Synthetic board card '+i,project:'volume',description:'Fixture descriptive text '.repeat(180),prompt:'Fixture instructions '.repeat(45),lane:'public',status:'todo',version:1,previousResults:[],comments:[{id:'fixture-'+i,author:'Leader',text:'Synthetic comment '.repeat(13),at:Date.now()}],checklist:['Test fixture'],createdAt:Date.now(),updatedAt:Date.now()})
  }
  await writeFile(ledgerPath+'.round4-test',JSON.stringify(ledger),{mode:0o600});await rename(ledgerPath+'.round4-test',ledgerPath)
  const wireStart=wire.length
  await boot(L)
  await waitFor(async()=> (await snapshot(A)).cards.length===496,'496-card authoritative recovery',90000)
  const recovered=await snapshot(A)
  const full=wire.slice(wireStart).find(w=>w.kind==='full'&&w.cards===496)
  assert.ok(full,'full recovery observed at the actual connection');assert.ok(full.size<8*1024*1024)
  assert.equal(recovered.cards.filter(c=>attachCards.some(x=>x.id===c.id)).reduce((n,c)=>n+c.attachments.length,0),6)
  const firstDownload=(await A.team('attachment-download',{id:attachCards[0].id,attachmentId:firstAttachment.id})).value
  assert.equal(Buffer.from(firstDownload.base64,'base64').length,1024*1024)
  const exportA=(await A.team('export',{ids:[card.id,attachCards[0].id],format:'json'})).value
  assert.equal(exportA.count,2);assert.ok(!exportA.content.includes('base64'))
  const exportB=await B.team('export',{ids:[attachCards[0].id],format:'json'})
  assert.equal(exportB.value.count,0);assert.deepEqual(JSON.parse(exportB.value.content),[])
  pass('496-card real reconnect with six 1MiB attachments: metadata-only full, authorized body retrieval and scoped export',{fullBytes:full.size,attachmentBytes:6*1024*1024})
  // Switch actual Leader to direct HTTPS on the same port; member clients use
  // trusted certificate rather than any security bypass.
  const secure=await L.team('config',{mode:'server',port,bindHost:'127.0.0.1',tlsEnabled:true,tlsCertPath,tlsKeyPath})
  assert.ok(secure.value.connected)
  await A.team('config',{mode:'client',url:'https://127.0.0.1:'+port})
  await B.team('config',{mode:'client',url:'https://127.0.0.1:'+port})
  assert.equal((await A.get('/team')).connected,true);assert.equal((await B.get('/team')).connected,true)
  assert.equal((await snapshot(A)).cards.length,496)
  assert.ok(!(await snapshot(B)).cards.some(c=>c.id===card.id))
  pass('actual DSH Leader same-port direct HTTPS rebind and trusted A/B clients, no physical-device or public-network claim')
  result.model=Object.fromEntries(Object.entries(states).map(([name,h])=>[name,h.model.stats()]))
  await writeFile(join(root,'results.json'),JSON.stringify(result,null,2))
  console.log('TEAM_ROUND4_REAL_DSH_PASS',result.steps.length)
}finally{
  releaseLive=true;heldTitle='';
  for(const host of Object.values(states))await stop(host).catch(console.error)
  for(const s of [...providers,...proxies]){s.closeAllConnections();await new Promise(r=>s.close(r))}
}
