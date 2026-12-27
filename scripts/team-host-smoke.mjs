/**
 * Opt-in real DSH exercise. Uses only disposable workspaces and a local,
 * deterministic Messages mock. No external model/account or production files.
 * Usage: node scripts/team-host-smoke.mjs <dsh bin.js> <installed web profile dir> <output dir>
 */
import assert from 'node:assert/strict'
import {spawn, execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdir,writeFile,readFile,cp,readdir,stat} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {randomUUID} from 'node:crypto'
const [binArg, profileArg, outArg] = process.argv.slice(2)
if (!binArg || !profileArg || !outArg) throw Error('DSH bin, installed web profile and disposable output dir required')
const bin=resolve(binArg), profile=resolve(profileArg), root=resolve(outArg), source=process.cwd()
await mkdir(root,{recursive:true})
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
  const child=spawn(process.execPath,[bin,'web','--host','127.0.0.1','--port','0','--no-open'],{cwd:ws,env:{PATH:process.env.PATH,HOME:xdg,XDG_DATA_HOME:join(xdg,'data'),XDG_CONFIG_HOME:join(xdg,'config'),XDG_CACHE_HOME:join(xdg,'cache'),DSH_HOME:home,LANG:'C.UTF-8',DEEPSEEK_BASE_URL:endpoint(model.server),DEEPSEEK_API_KEY:'synthetic-test-only-not-an-api-key',NO_PROXY:'127.0.0.1,localhost'},stdio:['ignore','pipe','pipe']})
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
try{
  const [L,A,B]=await Promise.all(['Leader','A','B'].map(setup))
  await Promise.all([L,A,B].map(boot))
  const local=await L.get('/team');assert.equal(local.mode,'local');assert.equal(local.connected,false)
  const portProbe=createServer();const port=await listen(portProbe);await new Promise(r=>portProbe.close(r))
  await L.team('config',{mode:'server',port})
  const base='http://127.0.0.1:'+port
  let ia=(await L.team('invite',{name:'A'})).value;const ib=(await L.team('invite',{name:'B'})).value
  let drop=false, dropped=0, blockBegin=false, loseBeginAck=false, rejectReportId=''
  let invalidateCursor=false
  const wire=[]
  const proxy=createServer(async(req,res)=>{
    try{
      let body=await read(req)
      const stateRequest=req.url==='/v1/state'?JSON.parse(body):undefined
      if(invalidateCursor&&stateRequest?.cursor){stateRequest.cursor='invalid-cursor-fixture';body=Buffer.from(JSON.stringify(stateRequest));invalidateCursor=false}
      if(blockBegin && req.url==='/v1/begin'){res.destroy();return}
      if(rejectReportId && req.url==='/v1/report' && JSON.parse(body).id===rejectReportId){
        res.writeHead(409,{'content-type':'application/json'});res.end(JSON.stringify({ok:false,error:{message:'synthetic per-card conflict'}}));return
      }
      const upstream=await fetch(base+req.url,{method:req.method,headers:{authorization:req.headers.authorization??'','content-type':'application/json'},body})
      const data=await upstream.text()
      if(stateRequest&&upstream.ok){const value=JSON.parse(data).value;wire.push({kind:value.kind??'legacy',size:Buffer.byteLength(data),cursor:!!stateRequest.cursor,cardIds:(value.cards??[]).map(c=>c.id),removed:value.removed??[]})}
      if(loseBeginAck&&req.url==='/v1/begin'&&upstream.ok){res.destroy();return}
      if(drop&&req.url==='/v1/report'&&upstream.ok){dropped++;res.destroy();return}
      res.writeHead(upstream.status,{'content-type':'application/json'});res.end(data)
    }catch{res.destroy()}
  })
  proxies.push(proxy);await listen(proxy)
  await A.team('config',{mode:'client',url:endpoint(proxy),token:ia.token})
  await B.team('config',{mode:'client',url:base,token:ib.token})
  const draft=await create(L,'TEAM_DRAFT','public',{backlog:true})
  assert.equal((await snapshot(A)).cards.some(c=>c.id===draft.id),false)
  assert.equal((await snapshot(B)).cards.some(c=>c.id===draft.id),false)
  const edited=(await L.team('edit',{id:draft.id,ifVersion:draft.version,title:'TEAM_DRAFT_EDITED',project:'sample',description:'edited draft',checklist:[]})).value
  assert.equal(edited.title,'TEAM_DRAFT_EDITED')
  assert.equal((await L.team('edit',{id:draft.id,ifVersion:draft.version,title:'stale',project:'sample',checklist:[]},true)).status,409)
  await L.team('publish',{id:draft.id,ifVersion:edited.version})
  assert.equal((await snapshot(A)).cards.find(c=>c.id===draft.id)?.title,'TEAM_DRAFT_EDITED')
  await L.team('cancel',{id:draft.id,ifVersion:(await getCard(L,draft.id)).version})
  assert.ok((await snapshot(L)).members.find(m=>m.id===ia.id).lastSeenAt>0)
  pass('unpublished draft hidden on real member host; versioned edit, publish and member presence')
  const hiddenCanceled=await create(L,'TEAM_CANCELED_UNPUBLISHED','public',{backlog:true})
  await L.team('cancel',{id:hiddenCanceled.id,ifVersion:hiddenCanceled.version})
  assert.ok(!(await snapshot(A)).cards.some(c=>c.id===hiddenCanceled.id))
  assert.ok(!(await snapshot(B)).cards.some(c=>c.id===hiddenCanceled.id))
  assert.equal((await A.team('comment',{id:hiddenCanceled.id,requestId:randomUUID(),text:'should not be visible'},true)).status,404)
  const privateA=await create(L,'TEAM_PRIVATE_A',ia.id), privateB=await create(L,'TEAM_PRIVATE_B',ib.id)
  assert.deepEqual((await snapshot(A)).cards.filter(c=>c.lane!=='public').map(c=>c.id),[privateA.id])
  assert.deepEqual((await snapshot(B)).cards.filter(c=>c.lane!=='public').map(c=>c.id),[privateB.id])
  assert.equal((await run(B,privateA,true)).status,404)
  assert.ok(!JSON.stringify(await A.get('/team')).includes(ia.token))
  pass('real Leader/A/B DSH hosts, isolated private lanes and known-ID rejection')
  await A.team('sync',{})
  await waitFor(()=>wire.some(w=>w.kind==='delta'&&w.cardIds.length===0),'no-op increment response on actual member host')
  const emptyDelta=wire.find(w=>w.kind==='delta'&&w.cardIds.length===0)
  const beforeDelta=wire.length
  const deltaCard=await create(L,'TEAM_DELTA_VISIBLE','public')
  await waitFor(async()=> (await snapshot(A)).cards.some(c=>c.id===deltaCard.id),'new card via actual incremental sync')
  assert.ok(wire.slice(beforeDelta).some(w=>w.kind==='delta'&&w.cardIds.includes(deltaCard.id)))
  assert.ok(wire.every(w=>!w.cardIds.includes(privateB.id)&&!w.cardIds.includes(hiddenCanceled.id)),'private B and unpublished canceled draft never appear in member A wire replies')
  invalidateCursor=true
  const beforeFull=wire.length
  await A.team('sync',{})
  await waitFor(()=>wire.slice(beforeFull).some(w=>w.kind==='full'),'invalid cursor falls back to full')
  assert.ok((await snapshot(A)).cards.some(c=>c.id===privateA.id))
  const full=wire.slice(beforeFull).find(w=>w.kind==='full')
  assert.ok(emptyDelta.size<full.size)
  // An old client sends only deviceId and must continue to receive full TeamState.
  const deviceId=JSON.parse(await readFile(join(A.home,'dsh-taskboard-team-client.json'),'utf8')).deviceId
  const old=await fetch(base+'/v1/state',{method:'POST',headers:{authorization:'Bearer '+ia.token,'content-type':'application/json'},body:JSON.stringify({deviceId})})
  assert.equal(old.status,200)
  const oldView=(await old.json()).value
  assert.ok(!oldView.sync&&oldView.cards.some(c=>c.id===deltaCard.id)&&!oldView.cards.some(c=>c.id===privateB.id))
  await L.team('cancel',{id:deltaCard.id,ifVersion:deltaCard.version})
  pass('real incremental no-op, visible change, private isolation, invalid cursor full recovery, legacy fallback',{noOpBytes:emptyDelta.size,fullBytes:full.size})

  // First private delivery automatically shares its report; lose server ack.
  drop=true
  const first=await run(A,privateA)
  assert.ok(first.ok)
  const aReview=await review(L,privateA.id);reportCheck(aReview,'A')
  await waitFor(()=>dropped>0,'first report acknowledgment dropped')
  const am=await mirror(A,privateA.id), apath=am.executions.at(-1).worktreePath
  assert.equal((await A.req('/tasks/'+am.id+'/move',{status:'done',ifVersion:am.version},true)).status,403)
  assert.equal((await A.req('/tasks/'+am.id+'/run',{},true)).ok,false)
  assert.equal((await getCard(L,privateA.id)).status,'in_review')
  assert.equal((await readFile(join(apath,'sentinel-TEAM_PRIVATE_A.txt'),'utf8')).trim(),'A')
  assert.equal(await exists(join(B.ws,'.dsh-worktrees',am.id,'sentinel-TEAM_PRIVATE_A.txt')),false)
  // Rotate while an ACK was lost and the local durable outbox is still pending.
  const oldToken=ia.token
  ia=(await L.team('rotate',{memberId:ia.id})).value
  assert.equal((await fetch(base+'/v1/state',{method:'POST',headers:{authorization:'Bearer '+oldToken,'content-type':'application/json'},body:JSON.stringify({deviceId:randomUUID()})})).status,401)
  const beforeRestart=A.model.stats();const firstExecution=am.executions.at(-1).id
  await stop(A);drop=false;await boot(A)
  assert.equal((await A.team('config',{mode:'client',token:ib.token},true)).ok,false)
  assert.equal((await A.team('config',{mode:'client',token:ia.token})).ok,true)
  await waitFor(async()=>{const j=(await A.get('/team')).jobs.find(j=>j.cardId===privateA.id);return j?.phase==='synced'?j:null},'durable report replay')
  const replay=await getCard(L,privateA.id)
  assert.equal(replay.version,aReview.version);assert.equal(replay.result.executionId,firstExecution);assert.deepEqual(A.model.stats(),beforeRestart)
  pass('private A actual DSH Bash + structured report; lost ACK, credential rotation and member restart resend once, no duplicate run',{dropped,beforeRestart})
  await run(B,privateB);const bReview=await review(L,privateB.id);reportCheck(bReview,'B')
  const bm=await mirror(B,privateB.id);assert.equal((await readFile(join(bm.executions.at(-1).worktreePath,'sentinel-TEAM_PRIVATE_B.txt'),'utf8')).trim(),'B')
  assert.equal((await L.team('accept',{id:privateB.id,ifVersion:bReview.version})).value.status,'done')
  await waitFor(async()=> (await mirror(B,privateB.id)).status==='done','B acceptance sync')
  pass('Leader directs B; B local Agent executes and Leader acceptance syncs')
  // Leader rejects A; retry must preserve the original worktree on startup failure.
  await writeFile(join(apath,'extra.txt'),'one\n');git(apath,'add','extra.txt');git(apath,'commit','-m','second retained commit')
  await writeFile(join(apath,'extra.txt'),'one\ndirty\n');await writeFile(join(apath,'untracked.txt'),'untracked\n')
  const head=git(apath,'rev-parse','HEAD'), dirty=git(apath,'status','--porcelain'), beforeFail=A.model.stats()
  const returned=(await L.team('reject',{id:privateA.id,ifVersion:replay.version,requestId:randomUUID(),text:'Please continue safely'})).value
  const badMapping=await run(A,returned,true,'missing-workspace')
  assert.equal(badMapping.status,400);assert.equal((await getCard(L,privateA.id)).status,'todo')
  await A.post('/tasks/'+am.id+'/update',{ifVersion:(await A.get('/tasks/'+am.id)).version,presetId:'fixture-missing-preset'})
  await run(A,returned,true)
  const failed=await waitFor(async()=>{const c=await getCard(L,privateA.id);return c.status==='todo'&&c.result?.outcome==='failed'?c:null},'startup failure report')
  assert.equal(failed.assignee,ia.id);assert.equal(failed.dispatch,'settled');assert.deepEqual(A.model.stats(),beforeFail)
  assert.equal(git(apath,'rev-parse','HEAD'),head);assert.equal(git(apath,'status','--porcelain'),dirty)
  assert.equal(await readFile(join(apath,'untracked.txt'),'utf8'),'untracked\n')
  pass('unmapped workspace fails before claim; invalid local preset fails before model, preserves dirty retained worktree and original member')
  await A.post('/tasks/'+am.id+'/update',{ifVersion:(await A.get('/tasks/'+am.id)).version,presetId:null})
  await run(A,failed)
  const aAgain=await review(L,privateA.id);reportCheck(aAgain,'A')
  assert.ok(git(apath,'merge-base','--is-ancestor',head,'HEAD')==='');assert.equal(await readFile(join(apath,'untracked.txt'),'utf8'),'untracked\n')
  assert.equal((await L.team('accept',{id:privateA.id,ifVersion:aAgain.version})).value.status,'done')
  await waitFor(async()=> (await mirror(A,privateA.id)).status==='done','A revised acceptance')
  pass('Leader sends back to original member; valid retry preserves commits/dirty/untracked and reaches acceptance')
  // A transient failure before the begin fence permits returning the card
  // to the public pool. A lost ACK after the fence does NOT permit release.
  const releasable=await create(L,'TEAM_RELEASE','public')
  const oldStats=A.model.stats()
  blockBegin=true
  assert.equal((await run(A,releasable,true)).ok,false)
  const claimed=await getCard(L,releasable.id);assert.equal(claimed.dispatch,'claimed')
  assert.deepEqual(A.model.stats(),oldStats)
  const released=(await A.team('release',{id:releasable.id,ifVersion:claimed.version})).value
  assert.equal(released.status,'todo');assert.equal(released.assignee,undefined)
  blockBegin=false
  await run(B,released);const releasedReview=await review(L,releasable.id);reportCheck(releasedReview,'B')
  await L.team('accept',{id:releasable.id,ifVersion:releasedReview.version})
  const beginAck=await create(L,'TEAM_BEGIN_ACK','public')
  loseBeginAck=true
  assert.equal((await run(A,beginAck,true)).ok,false)
  const starting=await getCard(L,beginAck.id);assert.equal(starting.dispatch,'starting')
  assert.equal((await A.team('release',{id:starting.id,ifVersion:starting.version},true)).status,409)
  assert.equal((await run(B,starting,true)).ok,false)
  assert.deepEqual(A.model.stats(),oldStats)
  loseBeginAck=false
  await run(A,starting);const beginReview=await review(L,beginAck.id);reportCheck(beginReview,'A')
  await L.team('accept',{id:beginAck.id,ifVersion:beginReview.version})
  pass('real host begin fence: failed pre-start releases safely; lost begin ACK forbids release and resumes exactly once')
  const badReport=await create(L,'TEAM_PER_CARD_FAILURE',ia.id)
  rejectReportId=badReport.id
  await run(A,badReport)
  await waitFor(async()=> (await A.get('/team')).jobs.find(j=>j.cardId===badReport.id && j.error?.includes('synthetic per-card conflict')),'per-card conflict shown')
  const independent=await create(L,'TEAM_OUTBOX_SECOND',ia.id)
  await run(A,independent)
  const independentReview=await review(L,independent.id)
  reportCheck(independentReview,'A')
  assert.equal((await getCard(L,badReport.id)).status,'in_progress')
  rejectReportId=''
  const recovered=await review(L,badReport.id);reportCheck(recovered,'A')
  await L.team('accept',{id:independent.id,ifVersion:independentReview.version})
  await L.team('accept',{id:badReport.id,ifVersion:recovered.version})
  pass('per-card report conflict does not starve independent outbox; reconnect recovers original report')
  // Public claim race. Only the winning client will dispatch a model.
  const pub=await create(L,'TEAM_PUBLIC','public')
  const beforeA=A.model.stats(),beforeB=B.model.stats()
  const sa=(await snapshot(A)).cards.find(c=>c.id===pub.id),sb=(await snapshot(B)).cards.find(c=>c.id===pub.id)
  assert.ok(sa&&sb)
  const race=await Promise.all([run(A,sa,true),run(B,sb,true)])
  assert.equal(race.filter(r=>r.ok).length,1,JSON.stringify(race))
  const final=await review(L,pub.id)
  const winner=final.assignee===ia.id?A:B,loser=winner===A?B:A
  reportCheck(final,winner.name)
  assert.deepEqual(loser.model.stats(),loser===A?beforeA:beforeB)
  const pm=await mirror(winner,pub.id);assert.equal((await readFile(join(pm.executions.at(-1).worktreePath,'sentinel-TEAM_PUBLIC.txt'),'utf8')).trim(),winner.name)
  assert.equal((await loser.get('/team')).jobs.some(j=>j.cardId===pub.id),false)
  pass('public job visible to both; concurrent claim starts only winner and report is shared',{winner:winner.name})
  await L.team('accept',{id:pub.id,ifVersion:final.version})
  // Opt-in automatic execution for a named local project, with public
  // Leader assignment, not auto-claiming unassigned public tasks.
  await A.team('mapping',{project:'sample',workspaceId:A.workspaceId,auto:true})
  const unassigned=await create(L,'TEAM_UNASSIGNED','public')
  const assigned=await create(L,'TEAM_AUTO_ASSIGNED','public',{assignee:ia.id,backlog:true})
  const bBeforeAuto=B.model.stats()
  await L.team('publish',{id:assigned.id,ifVersion:assigned.version})
  const automatic=await review(L,assigned.id);reportCheck(automatic,'A')
  assert.equal((await getCard(L,unassigned.id)).status,'todo')
  assert.deepEqual(B.model.stats(),bBeforeAuto)
  await L.team('accept',{id:assigned.id,ifVersion:automatic.version})
  const autoHeld=await create(L,'TEAM_AUTO_HELD','public',{assignee:ia.id,backlog:true})
  const autoSecond=await create(L,'TEAM_AUTO_SECOND','public',{assignee:ia.id,backlog:true})
  heldTitle='TEAM_AUTO_HELD';holdEntered=false
  await L.team('publish',{id:autoHeld.id,ifVersion:autoHeld.version})
  await waitFor(()=>holdEntered,'first automatically assigned model is held')
  await L.team('publish',{id:autoSecond.id,ifVersion:autoSecond.version})
  await sleep(3500)
  assert.equal((await getCard(L,autoSecond.id)).status,'todo')
  const activeHeld=await getCard(L,autoHeld.id)
  await L.team('cancel',{id:activeHeld.id,ifVersion:activeHeld.version})
  await waitFor(async()=> (await A.get('/team')).jobs.find(j=>j.cardId===autoHeld.id && j.phase==='stale'),'canceled grant stale while local model runs')
  assert.equal((await A.team('detach',{confirm:true},true)).status,409)
  assert.equal((await A.team('config',{mode:'local'},true)).status,409)
  assert.equal((await getCard(L,autoSecond.id)).status,'todo')
  heldTitle=''
  const settledSecond=await review(L,autoSecond.id);reportCheck(settledSecond,'A')
  assert.equal((await getCard(L,autoHeld.id)).status,'canceled')
  assert.equal((await getCard(L,autoHeld.id)).result,undefined)
  await L.team('accept',{id:autoSecond.id,ifVersion:settledSecond.version})
  pass('single-slot auto dispatch queues second task; canceled grant cannot detach while its local Agent still runs')
  await A.team('unmap',{project:'sample'})
  assert.equal((await A.get('/team')).mappings.sample,undefined)
  pass('authorized auto mapping executes public Leader assignment, never unassigned public cards')
  // Real Leader local task runs with normal DSH Agent registration, sends
  // team tools to the deterministic model fixture, then a different host
  // auto-executes the resulting private card with its explicitly mapped project.
  leaderTargetId=ia.id
  const {createHash}=await import('node:crypto')
  expectedAgentPrivate='team-agent-'+createHash('sha256').update((await snapshot(L)).serverId+':fixture-agent-private').digest('hex').slice(0,32)
  await A.team('mapping',{project:'agent-sample',workspaceId:A.workspaceId,auto:true})
  const leaderCard=await L.post('/tasks',{title:'TEAM_LEADER_AGENT',workspaceId:L.workspaceId,description:'Synthetic Leader Agent team dispatch invocation',urgency:'normal',isolation:'none'})
  await L.post('/tasks/'+leaderCard.id+'/run',{})
  const agentPrivate=await waitFor(async()=>{const c=(await snapshot(L)).cards.find(c=>c.title==='TEAM_AGENT_PRIVATE');return c?.status==='in_review'?c:null},'Leader tool private task automatically executed on member A')
  reportCheck(agentPrivate,'A')
  const agentPublic=await waitFor(async()=> (await snapshot(L)).cards.find(c=>c.title==='TEAM_AGENT_PUBLIC'),'Leader tool public task created')
  assert.equal(agentPublic.lane,'public');assert.equal(agentPublic.assignee,undefined);assert.equal(agentPublic.status,'todo')
  await waitFor(async()=>{const local=await L.get('/tasks/'+leaderCard.id);return leaderToolCalls>=6&&local.executions.some(e=>e.outcome==='succeeded')},'Leader list/get, duplicate dispatch and local task settled')
  assert.deepEqual(leaderResultErrors,[])
  assert.equal((await snapshot(L)).cards.filter(c=>c.title==='TEAM_AGENT_PRIVATE').length,1)
  assert.ok(leaderToolNames.every(n=>observedTools.Leader.has(n)))
  assert.ok(leaderToolNames.every(n=>!observedTools.A.has(n)&&!observedTools.B.has(n)))
  assert.equal(agentPrivate.status,'in_review','Agent reports are never acceptance')
  await L.team('accept',{id:agentPrivate.id,ifVersion:agentPrivate.version})
  await A.team('unmap',{project:'agent-sample'})
  pass('real Leader Agent members/list/get/dispatch, stable retry dedup, public pool and private auto-run by A; human-only acceptance remains enforced',{leaderToolCalls})
  // Restart Leader while a client still holds a cursor. The instance-local
  // history must miss safely and refresh full without creating duplicates.
  const beforeLeaderRestart=wire.length
  await stop(L);await boot(L)
  await waitFor(async()=>{await snapshot(A);return wire.slice(beforeLeaderRestart).some(w=>w.kind==='full')},'full snapshot following Leader restart')
  assert.equal((await snapshot(A)).cards.find(c=>c.id===agentPrivate.id)?.status,'done')
  pass('Leader restart while member retains an old delta cursor safely restores full member view')

  if (process.env.TEAM_GUI_CHROMIUM) {
    const {default: puppeteer}=await import('puppeteer-core')
    const browser=await puppeteer.launch({executablePath:process.env.TEAM_GUI_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
    let page
    try {
      page=await browser.newPage()
      await page.setViewport({width:1440,height:900})
      const errors=[]; page.on('pageerror',err=>errors.push(String(err)))
      for(const cookie of L.cookie.split('; ')){const eq=cookie.indexOf('=');await browser.setCookie({name:cookie.slice(0,eq),value:cookie.slice(eq+1),domain:'127.0.0.1',path:'/'})}
      await page.goto(L.origin,{waitUntil:'domcontentloaded'})
      // Dismiss the stock first-run Preview Notice in our disposable profile.
      try {
        await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>/^Continue$|^继续$/.test(b.textContent?.trim()||'')),{timeout:5000})
        await page.evaluate(()=>Array.from(document.querySelectorAll('button')).find(b=>/^Continue$|^继续$/.test(b.textContent?.trim()||''))?.click())
      } catch { /* notice was already acknowledged */ }
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>/Task board|任务看板/.test(b.textContent||'')||/Task board|任务看板/.test(b.getAttribute('title')||'')),{timeout:30000})
      await page.evaluate(()=>Array.from(document.querySelectorAll('button')).find(b=>/Task board|任务看板/.test(b.textContent||'')||/Task board|任务看板/.test(b.getAttribute('title')||''))?.click())
      await page.waitForSelector('.dsh-atb-board',{timeout:30000})
      await page.evaluate(()=>Array.from(document.querySelectorAll('.dsh-atb-toolbar button')).find(b=>/Team collaboration|团队协作/.test(b.textContent||''))?.click())
      await page.waitForSelector('.dsh-atb-team-card',{timeout:30000})
      const names=await page.$$eval('.dsh-atb-team-card strong',els=>els.map(e=>e.textContent))
      assert.ok(names.includes('TEAM_PRIVATE_A')&&names.includes('TEAM_PRIVATE_B')&&names.includes('TEAM_PUBLIC'))
      await page.evaluate(()=>Array.from(document.querySelectorAll('.dsh-atb-team-card')).find(b=>b.textContent?.includes('TEAM_PRIVATE_A'))?.click())
      await page.waitForSelector('.dsh-atb-team-report',{timeout:10000})
      assert.match(await page.$eval('.dsh-atb-team-report',e=>e.textContent),/Deterministic fixture for TEAM_PRIVATE_A/)
      await page.screenshot({path:join(root,'team-gui.png')})
      const titleInput=await page.$('input[placeholder="Task title"], input[placeholder="任务标题"]')
      const projectInput=await page.$('input[placeholder^="Project key"], input[placeholder^="项目标识"]')
      assert.ok(titleInput&&projectInput)
      // Native input setter + bubbling input event exercises React state
      // without depending on the stock DSH first-run overlay intercepting focus.
      const fill=async(handle,value)=>handle.evaluate((e,v)=>{
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,v)
        e.dispatchEvent(new Event('input',{bubbles:true}))
      },value)
      await fill(titleInput,'TEAM_GUI_TASK')
      await fill(projectInput,'sample')
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('.dsh-atb-team button')).some(b=>/^Create team task$|^创建团队任务$/.test(b.textContent?.trim()||'')&&!b.disabled))
      await page.evaluate(()=>Array.from(document.querySelectorAll('.dsh-atb-team button')).find(b=>/^Create team task$|^创建团队任务$/.test(b.textContent?.trim()||''))?.click())
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('.dsh-atb-team-card strong')).some(e=>e.textContent==='TEAM_GUI_TASK'),{timeout:15000})
      assert.ok((await snapshot(L)).cards.some(c=>c.title==='TEAM_GUI_TASK'))
      // Search and edit through the actual rendered plugin, not a mocked UI.
      const searchInput=await page.$('input[placeholder="Search title, description, prompt, comments, reports…"], input[placeholder="搜索标题、描述、提示词、评论、报告等"]')
      assert.ok(searchInput);await fill(searchInput,'TEAM_GUI_TASK')
      await page.waitForFunction(()=>document.querySelectorAll('.dsh-atb-team-card').length===1)
      await page.evaluate(()=>document.querySelector('.dsh-atb-team-card')?.click())
      await page.evaluate(()=>Array.from(document.querySelectorAll('.dsh-atb-team button')).find(b=>/^Edit task$|^编辑任务$/.test(b.textContent?.trim()||''))?.click())
      const editTitle=await page.waitForSelector('.dsh-atb-team-config .dsh-atb-team-config input[placeholder="Task title"], .dsh-atb-team-config .dsh-atb-team-config input[placeholder="任务标题"]')
      await fill(editTitle,'TEAM_GUI_TASK_EDITED')
      await page.evaluate(()=>Array.from(document.querySelectorAll('.dsh-atb-team button')).find(b=>/^Save changes$|^保存修改$/.test(b.textContent?.trim()||''))?.click())
      await waitFor(async()=> (await snapshot(L)).cards.some(c=>c.title==='TEAM_GUI_TASK_EDITED'),'GUI edit saved on real leader')
      assert.deepEqual(errors,[])
      pass('real DSH browser sidebar, team panel, report detail, search, GUI create and versioned edit with no page errors')
    } catch(e) {
      console.error('GUI_TEST_FAILURE',String(e))
      if(page) await page.screenshot({path:join(root,'team-gui-failure.png')}).catch(()=>{})
      throw e
    } finally { await browser.close() }
  }
  const normal=await L.post('/tasks',{title:'Local ordinary card',workspaceId:L.workspaceId,urgency:'normal',isolation:'none'})
  assert.ok(normal.id);assert.equal((await snapshot(L)).cards.some(c=>c.title==='Local ordinary card'),false)
  await L.team('revoke',{memberId:ib.id})
  await waitFor(async()=> (await B.get('/team')).connected===false,'revocation reflected')
  const bRead=await fetch(base+'/v1/state',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+ib.token},body:JSON.stringify({deviceId:randomUUID()})})
  assert.equal(bRead.status,401)
  pass('local-only task remains local; member credential revocation fail-closed')
  result.model=Object.fromEntries(Object.entries(states).map(([name,h])=>[name,h.model.stats()]))
  await writeFile(join(root,'results.json'),JSON.stringify(result,null,2))
  console.log('TEAM_REAL_DSH_PASS',result.steps.length)
}finally{
  heldTitle=''
  for(const host of Object.values(states))await stop(host).catch(console.error)
  for(const s of [...providers,...proxies]){s.closeAllConnections();await new Promise(r=>s.close(r))}
}
