/**
 * Opt-in real DSH exercise. Uses only disposable workspaces and a local,
 * deterministic Messages mock. No external model/account or production files.
 * Usage: node scripts/team-pairing-host-smoke.mjs <dsh bin.js> <installed web profile dir> <output dir>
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

try {
  const [L,A,B]=await Promise.all(['Leader','A','B'].map(setup))
  await Promise.all([L,A,B].map(boot))
  const portProbe=createServer(),port=await listen(portProbe);await new Promise(r=>portProbe.close(r))
  const cfg=await L.team('config',{mode:'server',port,bindHost:'127.0.0.1',tlsEnabled:true,tlsCertPath,tlsKeyPath})
  const base='https://127.0.0.1:'+port,pin=cfg.value.fingerprint
  assert.match(pin,/^[A-F0-9]{64}$/)
  const noHeader=await fetch(L.origin+'/dsh-taskboard/team',{headers:{Cookie:L.cookie}})
  assert.equal(noHeader.status,403)
  const wrongOrigin=await fetch(L.origin+'/dsh-taskboard/team',{headers:{Cookie:L.cookie,'x-dsh-team':'1',origin:'https://unrelated.invalid'}})
  assert.equal(wrongOrigin.status,403)
  assert.equal((await A.team('pair-probe',{url:base})).value,pin)
  // Wrong pin is tested by TLS unit tests; actual hosts use explicit checked pin.
  assert.equal((await A.team('pair-apply',{url:base,pin:'0'.repeat(64),name:'Alice',device:'A fixture',confirm:true},true)).ok,false)
  assert.equal((await A.get('/team')).mode,'local')
  const pairA=(await A.team('pair-apply',{url:base,pin,name:'Alice',device:'A fixture',confirm:true})).value
  const pairB=(await B.team('pair-apply',{url:base,pin,name:'Bob',device:'B fixture',confirm:true})).value
  assert.equal(pairA.pairing.status,'pending');assert.equal(pairB.pairing.status,'pending')
  assert.equal(pairA.state,undefined);assert.equal(pairB.state,undefined)
  await stop(A);await boot(A)
  assert.equal((await A.get('/team')).pairing.id,pairA.pairing.id)
  assert.equal((await L.team('pair-approve',{id:pairA.pairing.id,pairingCode:'WRONG',confirm:true},true)).ok,false)
  let approveA
  if(process.env.TEAM_GUI_CHROMIUM){
    const {default:puppeteer}=await import('puppeteer-core')
    const browser=await puppeteer.launch({executablePath:process.env.TEAM_GUI_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
    try{
      const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(String(e)));page.on('dialog',d=>void d.accept())
      await page.setViewport({width:1440,height:900})
      for(const cookie of L.cookie.split('; ')){const eq=cookie.indexOf('=');await browser.setCookie({name:cookie.slice(0,eq),value:cookie.slice(eq+1),domain:'127.0.0.1',path:'/'})}
      await page.goto(L.origin,{waitUntil:'domcontentloaded'})
      // Wait for the preview notice countdown, then click the real visible
      // button instead of dispatching a DOM event behind a blocking modal.
      try{
        await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>/^Continue$|^继续$/.test(b.textContent?.trim()||'')&&!b.disabled),{timeout:20000})
        const handle=await page.evaluateHandle(()=>Array.from(document.querySelectorAll('button')).find(b=>/^Continue$|^继续$/.test(b.textContent?.trim()||'')&&!b.disabled))
        await handle.asElement()?.click()
        await page.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).some(b=>/^Continue$|^继续$/.test(b.textContent?.trim()||'')),{timeout:10000})
      }catch{assert.equal(await page.evaluate(()=>document.body.innerText.includes('Preview Notice')),false,'Preview notice still blocking GUI')}
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(b=>/Task board|任务看板/.test(b.textContent||'')||/Task board|任务看板/.test(b.getAttribute('title')||'')),{timeout:30000})
      await page.evaluate(()=>Array.from(document.querySelectorAll('button')).find(b=>/Task board|任务看板/.test(b.textContent||'')||/Task board|任务看板/.test(b.getAttribute('title')||''))?.click())
      await page.waitForSelector('.dsh-atb-board',{timeout:30000})
      await page.evaluate(()=>Array.from(document.querySelectorAll('.dsh-atb-toolbar button')).find(b=>/Team collaboration|团队协作/.test(b.textContent||''))?.click())
      await page.waitForFunction(()=>Array.from(document.querySelectorAll('.dsh-atb-team-row')).some(r=>r.textContent?.includes('Alice')&&r.textContent?.includes('A fixture')&&/Approve join|批准加入/.test(r.textContent)),{timeout:30000})
      await page.screenshot({path:join(root,'pairing-pending-gui.png')})
      const approveButton=await page.evaluateHandle(()=>Array.from(document.querySelectorAll('.dsh-atb-team-row')).find(r=>r.textContent?.includes('Alice')&&r.textContent?.includes('A fixture'))?.querySelector('button'))
      assert.ok(approveButton.asElement());await approveButton.asElement().click()
      approveA=await waitFor(async()=> (await L.get('/team')).admissions.find(a=>a.id===pairA.pairing.id&&a.status==='approved'),'GUI approval saved')
      assert.deepEqual(errors,[])
      pass('real DSH Chromium: Leader renders pending pairing and approves via actual button')
    }finally{await browser.close()}
  }else approveA=(await L.team('pair-approve',{id:pairA.pairing.id,pairingCode:pairA.pairing.pairingCode,confirm:true})).value
  await waitFor(async()=> (await A.get('/team')).connected,'approved A connects using pin without CA')
  const privateCard=await create(L,'TEAM_PRIVATE_PAIR',approveA.memberId)
  await waitFor(async()=> (await snapshot(A)).cards.some(c=>c.id===privateCard.id),'A receives private card')
  assert.equal((await B.get('/team')).state,undefined)
  const approveB=(await L.team('pair-approve',{id:pairB.pairing.id,pairingCode:pairB.pairing.pairingCode,confirm:true})).value
  await waitFor(async()=> (await B.get('/team')).connected,'approved B connects')
  assert.ok(!(await snapshot(B)).cards.some(c=>c.id===privateCard.id))
  await waitFor(async()=> (await A.get('/team')).eventsConnected,'pinned SSE connected')
  pass('local-only management guard; real self-signed TLS probe, pending identity restart, human code approval, pinned SSE and two-member private isolation')
  const card=await create(L,'TEAM_FREEZE_REVOKE','public',{assignee:approveA.memberId})
  heldTitle=card.title;holdEntered=false
  await run(A,card)
  await waitFor(()=>holdEntered,'real Agent entered held model request')
  await L.team('revoke',{memberId:approveA.memberId})
  await waitFor(async()=>!(await A.get('/team')).connected,'revocation clears client authorization')
  const frozen=await getCard(L,card.id)
  assert.equal(frozen.frozen,'revoked');assert.ok(frozen.attempt)
  assert.equal((await L.team('cancel',{id:card.id,ifVersion:frozen.version},true)).ok,false)
  assert.equal((await L.team('verify-stop',{id:card.id,ifVersion:frozen.version,target:'pool',requestId:randomUUID(),text:'fixture verification'},true)).ok,false)
  heldTitle=''
  await waitFor(async()=>{const local=await mirror(A,card.id);return local.executions.some(e=>e.outcome!=='running')},'actual original Agent stops')
  const stopped=(await L.team('verify-stop',{id:card.id,ifVersion:frozen.version,confirm:true,target:'pool',requestId:randomUUID(),text:'Fixture verified original local Agent stopped'})).value
  assert.equal(stopped.status,'todo');assert.equal(stopped.assignee,undefined);assert.equal(stopped.frozen,undefined)
  await waitFor(async()=> (await snapshot(B)).cards.some(c=>c.id===card.id&&c.status==='todo'),'B sees verified public pool')
  await run(B,stopped)
  const completed=await review(L,card.id);reportCheck(completed,'B')
  await L.team('accept',{id:card.id,ifVersion:completed.version})
  pass('real running Agent revoked and frozen; unauthorized cancel denied; verified stop returns public work, B runs actual Bash/report, human accepts')
  result.model=Object.fromEntries(Object.entries(states).map(([name,h])=>[name,h.model.stats()]))
  await writeFile(join(root,'results.json'),JSON.stringify(result,null,2))
  console.log('TEAM_PAIRING_REAL_DSH_PASS',result.steps.length)
}finally{
  releaseLive=true;heldTitle=''
  for(const host of Object.values(states))await stop(host).catch(console.error)
  for(const s of [...providers,...proxies]){s.closeAllConnections();await new Promise(r=>s.close(r))}
}
