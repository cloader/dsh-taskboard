import { useEffect, useRef, useState } from 'react'
import type { TeamCard, TeamEndpoint, TeamLocalState, TeamMode } from '../../shared/team.ts'
import { useT } from '../i18n/runtime.ts'
import { TeamDelivery, TeamGitFacts } from './TeamDelivery.tsx'
import { teamCardMatches } from '../../shared/team-assets.ts'
import { TeamAttachments, TeamExportButtons } from './TeamAssets.tsx'

async function request<T>(action?: string, body?: unknown): Promise<T> {
  const response = await fetch('/dsh-taskboard/team' + (action ? '/' + action : ''), {
    headers: { 'x-dsh-team':'1', ...(action ? {'content-type':'application/json'} : {}) },
    ...(action ? { method: 'POST', body: JSON.stringify(body ?? {}) } : {}),
    signal: AbortSignal.timeout(15000),
  })
  const data = await response.json()
  if (!response.ok || !data.ok) throw new Error(data.error?.message ?? 'Team request failed')
  return data.value as T
}
const button = 'dsh-atb-btn'
const requestId = () => globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
export function TeamPanel({ onClose }: { onClose: () => void }) {
  const t = useT()
  const [view, setView] = useState<TeamLocalState>()
  const [mode, setMode] = useState<TeamMode>('local')
  const [url, setUrl] = useState('')
  const [token, setToken] = useState('')
  const [port, setPort] = useState('18680')
  const [bindHost, setBindHost] = useState('127.0.0.1')
  const [tlsEnabled, setTlsEnabled] = useState(false)
  const [tlsCertPath, setTlsCertPath] = useState('')
  const [tlsKeyPath, setTlsKeyPath] = useState('')
  const [discoverable,setDiscoverable]=useState(false)
  const [discovered,setDiscovered]=useState<TeamEndpoint[]>([])
  const [pin,setPin]=useState('')
  const [pairName,setPairName]=useState('')
  const [pairDevice,setPairDevice]=useState('')
  const [name, setName] = useState('')
  const [invite, setInvite] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [prompt, setPrompt] = useState('')
  const [project, setProject] = useState('')
  const [checklist, setChecklist] = useState('')
  const [lane, setLane] = useState('public')
  const [assignee, setAssignee] = useState('')
  const [detailAssignee, setDetailAssignee] = useState('')
  const [backlog, setBacklog] = useState(false)
  const [filter, setFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [edit, setEdit] = useState<{ id: string; version: number; title: string; project: string; description: string; prompt: string; checklist: string }>()
  const [selected, setSelected] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [auto, setAuto] = useState(false)
  const [comment, setComment] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const loading = useRef(false)
  const initialized = useRef(false)
  const active = useRef(true)
  const nonce = useRef(requestId())
  const commentNonce = useRef(requestId())

  const refresh = async () => {
    const state = await request<TeamLocalState>()
    if (!active.current) return
    setView(state)
    if (!initialized.current) {
      initialized.current = true
      setMode(state.mode); setUrl(state.serverUrl ?? ''); setPort(String(state.port ?? 18680))
      setBindHost(state.listener?.host ?? '127.0.0.1'); setTlsEnabled(!!state.listener?.tls)
      setDiscoverable(!!state.discoverable);setPin(state.pinned??'');setTlsCertPath(state.listener?.tls?.certPath ?? ''); setTlsKeyPath(state.listener?.tls?.keyPath ?? '')
    }
  }
  useEffect(() => {
    active.current = true
    const poll = () => {
      if (loading.current) return
      loading.current = true
      void refresh().catch(e => { if (active.current) setError(String(e.message ?? e)) }).finally(() => { loading.current = false })
    }
    poll()
    const timer = setInterval(poll, 3000)
    return () => { active.current = false; clearInterval(timer) }
  }, [])
  const act = async (action: string, body: Record<string, unknown>, onSuccess?: (value: unknown) => void) => {
    if (busy) return
    setBusy(true); loading.current = true; setError('')
    try {
      const value = await request(action, body)
      onSuccess?.(value)
      await refresh()
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false); loading.current = false }
  }
  const state = view?.state
  const members = state?.members ?? []
  const memberName = (id?: string) => id ? members.find(m => m.id === id)?.name ?? id : t('team.unassigned')
  const cards = (state?.cards ?? []).filter(c => (filter === 'all' || c.lane === filter)
    && (statusFilter === 'all' || c.status === statusFilter)
    && teamCardMatches(c, search, memberName))
  const label = (c: TeamCard) => c.frozen ? t('team.frozen') : c.dispatch === 'claimed' ? t('team.claimed') : c.dispatch === 'starting' ? t('team.starting') : t(`team.status.${c.status}`)
  const editable = (c: TeamCard) => ['todo','backlog'].includes(c.status) && !c.attempt && !c.previousResults.length && !c.result && !c.reviewFeedback
  const card = state?.cards.find(c => c.id === selected)
  const choose = (c: TeamCard) => {
    setSelected(c.id); setEdit(undefined); setComment(''); commentNonce.current = requestId()
    setWorkspace(view?.mappings[c.project]?.workspaceId ?? '')
    setAuto(view?.mappings[c.project]?.auto ?? false)
    setDetailAssignee(c.assignee ?? '')
  }
  const taskAction = (action: string, extra: Record<string, unknown> = {}) => {
    if (!card) return
    void act(action, { id: card.id, ifVersion: card.version, ...extra })
  }
  const shareComment = (action: 'comment' | 'reject') => {
    if (!card || !comment.trim()) return
    void act(action, { id: card.id, ifVersion: card.version, text: comment, requestId: commentNonce.current }, () => {
      setComment(''); commentNonce.current = requestId()
    })
  }
  const job = view?.jobs.find(j => j.cardId === card?.id && j.attempt === card?.attempt)
  const displayJob = job ?? view?.jobs.filter(j => j.cardId === card?.id).at(-1)
  const leader = view?.mode === 'server'
  const member = view?.mode === 'client'
  return <div className="dsh-atb-modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="dsh-atb-modal dsh-atb-team" role="dialog" aria-modal="true" aria-label={t('team.title')}>
      <div className="dsh-atb-modal-head"><div className="dsh-atb-modal-headtext"><h3>{t('team.title')}</h3><p>{t('team.hint')}</p></div>
        <button type="button" className="dsh-atb-modal-close" onClick={onClose}>✕</button></div>
      <div className="dsh-atb-modal-body dsh-atb-team-body">
        <section className="dsh-atb-team-config">
          <label className="dsh-atb-field"><span>{t('team.mode')}</span><select value={mode} onChange={e => setMode(e.target.value as TeamMode)}>
            {(['local', 'server', 'client'] as const).map(m => <option key={m} value={m}>{t(`team.${m}`)}</option>)}</select></label>
          {mode === 'server' && <>
            <label className="dsh-atb-field"><span>{t('team.listenHost')}</span><input value={bindHost} placeholder="127.0.0.1" onChange={e => setBindHost(e.target.value)}/></label>
            <label className="dsh-atb-field"><span>{t('team.listen')}</span><input type="number" value={port} onChange={e => setPort(e.target.value)} min={1024} max={65535}/></label>
            <label><input type="checkbox" checked={tlsEnabled} onChange={e => setTlsEnabled(e.target.checked)}/> {t('team.directTls')}</label>
            {tlsEnabled && <>
              <label className="dsh-atb-field"><span>{t('team.certPath')}</span><input value={tlsCertPath} autoComplete="off" onChange={e => setTlsCertPath(e.target.value)}/></label>
              <label className="dsh-atb-field"><span>{t('team.keyPath')}</span><input value={tlsKeyPath} autoComplete="off" onChange={e => setTlsKeyPath(e.target.value)}/></label>
            </>}
            {tlsEnabled && <label><input type="checkbox" checked={discoverable} onChange={e=>setDiscoverable(e.target.checked)}/> {t('team.discoveryToggle')}</label>}
            {view?.fingerprint && <label className="dsh-atb-field"><span>{t('team.fingerprint')}</span><input readOnly value={view.fingerprint} onFocus={e=>e.target.select()}/></label>}
            <small>{t('team.tls')}</small>
          </>}
          {mode === 'client' && <><label className="dsh-atb-field"><span>{t('team.url')}</span><input value={url} placeholder="https://team.example.net" onChange={e => {setUrl(e.target.value);setPin('')}}/></label>
            <label className="dsh-atb-field"><span>{t('team.credential')}</span><input type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)}/></label>
            <button className={button} disabled={busy} onClick={()=>void act('discover',{},v=>setDiscovered(v as TeamEndpoint[]))}>{t('team.discover')}</button>
            {discovered.map(endpoint=><button key={endpoint.serverId+endpoint.endpoint} className={button} onClick={()=>{setUrl(endpoint.endpoint);setPin(endpoint.proof)}}>{endpoint.name} · {endpoint.endpoint}</button>)}
            <button className={button} disabled={busy||!url.startsWith('https:')} onClick={()=>void act('pair-probe',{url},v=>setPin(String(v)))}>{t('team.probePin')}</button>
            <label className="dsh-atb-field"><span>{t('team.fingerprint')}</span><input value={pin} onChange={e=>setPin(e.target.value)} placeholder="SHA-256"/></label>
            {!view?.connected && (!view?.pairing || ['rejected','withdrawn','revoked'].includes(view.pairing.status)) && <><input placeholder={t('team.memberName')} value={pairName} onChange={e=>setPairName(e.target.value)}/><input placeholder={t('team.pairDevice')} value={pairDevice} onChange={e=>setPairDevice(e.target.value)}/>
              <button className={button} disabled={busy||!pin||!pairName.trim()||!pairDevice.trim()} onClick={()=>{if(window.confirm(t('team.confirmFingerprint')+'\n'+pin)) void act('pair-apply',{url,pin,name:pairName,device:pairDevice,confirm:true})}}>{t('team.apply')}</button></>}
            {view?.pairing && <div><small>{t('team.pairCode')}: {view.pairing.pairingCode} · {t(`team.pair.${view.pairing.status}`)}</small></div>}
            {view?.mode==='client' && !view.state && view.pinned && (!view.pairing||view.pairing.status==='pending') && <><button className={button} disabled={busy} onClick={()=>void act('pair-withdraw',{})}>{t('team.withdraw')}</button><button className={button} disabled={busy} onClick={()=>{if(window.confirm(t('team.abandonWarning')))void act('pair-abandon',{confirm:true},()=>{setMode('local');setPin('');setUrl('')})}}>{t('team.abandon')}</button></>}
          </>}
          <button className={button} disabled={busy || !view} onClick={() => {
            if (mode==='client' && pin && pin!==view?.pinned && !window.confirm(t('team.confirmFingerprint')+'\n'+pin)) return
            if (mode === 'server' && bindHost !== '127.0.0.1' && bindHost !== '::1' && !window.confirm(t('team.exposeConfirm'))) return
            void act('config', { mode, ...(mode === 'server' ? { port: Number(port), bindHost, tlsEnabled, discoverable:tlsEnabled&&discoverable, ...(tlsEnabled ? { tlsCertPath, tlsKeyPath } : {}) } : mode === 'client' ? { ...(url !== view?.serverUrl ? { url } : {}), ...(token ? { token } : {}), ...(pin&&pin!==view?.pinned ? {pin} : {}) } : {}) }, () => { setInvite(''); setToken(''); setSelected(''); setEdit(undefined); setFilter('all') })
          }}>{t('team.save')}</button>
          {view && <small>{t(`team.${view.mode}`)} · {view.mode === 'local' ? t('team.off') : view.connected ? t('team.online') : t('team.offline')}</small>}
          {view?.mode === 'client' && view.connected && <small>{t(view.eventsConnected ? 'team.liveConnected' : 'team.pollFallback')}</small>}
          {view?.mode === 'client' && !view.connected && view.state && view.cachedAt !== undefined && <small>{t('team.staleSnapshot')}: {new Date(view.cachedAt).toLocaleString()}</small>}
          {view?.mode === 'client' && <button className={button} disabled={busy} onClick={() => { if (window.confirm(t('team.detachConfirm'))) void act('detach', { confirm: true }, () => { setMode('local'); setSelected(''); setEdit(undefined); setFilter('all') }) }}>{t('team.detach')}</button>}
        </section>
        {(error || view?.error) && <p className="dsh-atb-error">{error || view?.error}</p>}
        {leader && <>
          <section className="dsh-atb-team-config">
            <h4>{t('team.members')}</h4>
            <div className="dsh-atb-team-row"><input placeholder={t('team.memberName')} value={name} onChange={e => setName(e.target.value)}/><button className={button} disabled={busy || !name.trim()} onClick={() => void act('invite', { name }, value => { setInvite((value as {token: string}).token); setName('') })}>{t('team.invite')}</button></div>
            {invite && <label className="dsh-atb-field"><span>{t('team.inviteOnce')}</span><input readOnly value={invite} onFocus={e => e.target.select()}/><button className={button} onClick={() => setInvite('')}>{t('team.hide')}</button></label>}
            {(view?.admissions??[]).filter(a=>a.status==='pending').map(a=><div key={a.id} className="dsh-atb-team-row">
              <span>{a.name} · {a.device} · {t('team.pairCode')}: {a.pairingCode}</span>
              <button className={button} disabled={busy} onClick={()=>{if(window.confirm(t('team.comparePair')+'\n'+a.pairingCode))void act('pair-approve',{id:a.id,pairingCode:a.pairingCode,confirm:true})}}>{t('team.approveApply')}</button>
              <button className={button} disabled={busy} onClick={()=>void act('pair-reject',{id:a.id})}>{t('team.rejectApply')}</button>
            </div>)}
            {members.map(m => {
              const owned = (state?.cards ?? []).filter(c => c.assignee === m.id)
              return <div className="dsh-atb-team-row" key={m.id}>
                <span>{m.name} · {m.revoked ? t('team.revoked') : m.lastSeenAt && Date.now() - m.lastSeenAt < 20000 ? t('team.online') : t('team.offline')} · {t('team.memberLoad', { active: owned.filter(c => c.status === 'in_progress').length, review: owned.filter(c => c.status === 'in_review').length })}</span>
                {!m.revoked && <><button className={button} disabled={busy} onClick={() => { if (window.confirm(t('team.rotateConfirm'))) void act('rotate', { memberId: m.id }, value => setInvite((value as {token: string}).token)) }}>{t('team.rotate')}</button>
                <button className={button} disabled={busy} onClick={() => { if (window.confirm(t('team.revokeConfirm'))) void act('revoke', { memberId: m.id }) }}>{t('team.revoke')}</button></>}
              </div>
            })}
          </section>
          <section className="dsh-atb-team-config">
            <h4>{t('team.create')}</h4>
            <input placeholder={t('team.titleField')} value={title} onChange={e => setTitle(e.target.value)}/>
            <input placeholder={t('team.project')} value={project} onChange={e => setProject(e.target.value)}/>
            <textarea placeholder={t('team.description')} value={description} onChange={e => setDescription(e.target.value)}/>
            <textarea placeholder={t('team.prompt')} value={prompt} onChange={e => setPrompt(e.target.value)}/>
            <textarea placeholder={t('team.checklist')} value={checklist} onChange={e => setChecklist(e.target.value)}/>
            <label>{t('team.lane')} <select value={lane} onChange={e => { setLane(e.target.value); setAssignee('') }}>
              <option value="public">{t('team.public')}</option>{members.filter(m => !m.revoked).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
            {lane === 'public' && <label>{t('team.assignee')} <select value={assignee} onChange={e => setAssignee(e.target.value)}><option value="">{t('team.unassigned')}</option>{members.filter(m => !m.revoked).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>}
            <label><input type="checkbox" checked={backlog} onChange={e => setBacklog(e.target.checked)}/> {t('team.backlog')}</label>
            <button className={button} data-primary="true" disabled={busy || !title.trim() || !project.trim()} onClick={() => void act('create', { requestId: nonce.current, title, project, description, prompt, checklist: checklist.split('\n').map(s => s.trim()).filter(Boolean), lane, ...(assignee ? { assignee } : {}), backlog }, v => {
              nonce.current = requestId(); setTitle(''); setDescription(''); setPrompt(''); setChecklist(''); setSelected((v as TeamCard).id)
            })}>{t('team.create')}</button>
          </section>
        </>}
        {(leader || member) && <>
          <section className="dsh-atb-team-list">
            <div className="dsh-atb-team-row"><h4>{t('team.tasks')}</h4><select aria-label={t('team.lane')} value={filter} onChange={e => setFilter(e.target.value)}>
              <option value="all">{t('team.all')}</option><option value="public">{t('team.public')}</option>
              {(leader ? members : members.filter(m => m.id === state?.memberId)).map(m => <option value={m.id} key={m.id}>{m.name}</option>)}</select></div>
            <div className="dsh-atb-team-row">
              <input aria-label={t('team.search')} placeholder={t('team.search')} value={search} onChange={e => setSearch(e.target.value)}/>
              <select aria-label={t('team.filterStatus')} value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
                <option value="all">{t('team.all')}</option>
                {(['backlog','todo','in_progress','in_review','done','canceled'] as const).map(s => <option key={s} value={s}>{t(`team.status.${s}`)}</option>)}
              </select><small>{cards.length} / {state?.cards.length ?? 0}</small>
            </div>
            <TeamExportButtons ids={cards.map(c => c.id)} connected={!!view?.connected} request={request} busy={busy}/>
            {cards.map(c => <button key={c.id} className="dsh-atb-team-card" aria-pressed={selected === c.id} onClick={() => choose(c)}>
              <strong>{c.title}</strong><small>{label(c)} · {c.project} · {c.lane === 'public' ? t('team.public') : memberName(c.lane)} · {memberName(c.assignee)}</small></button>)}
          </section>
          {card && <section className="dsh-atb-team-config">
            <h4>{card.title} · {label(card)}</h4>
            <small>{card.project} · {memberName(card.assignee)} · v{card.version}</small>
            <div className="dsh-atb-team-text">{card.description}</div><div className="dsh-atb-team-text">{card.prompt}</div>
            <TeamAttachments key={card.id} card={card} connected={!!view?.connected} canUpload={!!leader || card.assignee === state?.memberId} request={request} memberName={memberName} refresh={refresh}/>
            {!!card.checklist.length && <div>
              {card.status === 'in_progress' && card.progress?.checklist && <small>{t('team.liveChecklist')}</small>}
              <ul>{card.checklist.map((c, i) => {
                const item = card.result?.checklist[i] ?? card.progress?.checklist?.[i]
                return <li key={i}>{item?.text === c && item.checked ? '✓ ' : '○ '}{c}
                  {item?.text === c && item.checked && item.note && <div><small>{t('team.checkEvidence')}: {item.note}</small></div>}</li>
              })}</ul>
            </div>}
            {card.progress?.blocked && <p>{t('team.blocked')}</p>}{card.progress?.waitingForHuman && <p>{t('team.waiting')}{card.progress.waitingReason && <>: {card.progress.waitingReason}</>}</p>}
            {card.result && <div className="dsh-atb-team-report">
              <strong>{t('team.report')} · {card.result.outcome}</strong>
              {card.result.report ? <><p>{card.result.report.summary}</p>{(['changedFiles','checks','artifacts'] as const).map(k => <div key={k}><b>{t(`team.${k}`)}</b><ul>{card.result!.report![k].map((v,i) => <li key={i}>{v}</li>)}</ul></div>)}<p>{card.result.report.risk}</p></> : <p>{t('team.noReport')}</p>}
            </div>}
            {card.result && <TeamDelivery key={card.id + ':' + card.attempt + ':' + card.result.executionId} card={card} leader={leader} own={member && card.assignee === state?.memberId} connected={view?.connected === true}/>}
            {!!card.previousResults.length && <details><summary>{t('team.history')} ({card.previousResults.length})</summary>{card.previousResults.map(r => <div key={r.executionId}><p>{r.outcome}: {r.report?.summary ?? t('team.noReport')}</p>{r.gitEvidence && (leader || card.assignee === state?.memberId) && <TeamGitFacts evidence={r.gitEvidence}/>}</div>)}</details>}
            {leader && card.frozen && <div className="dsh-atb-team-row"><small>{t('team.frozenWarning')}</small>
              {card.lane==='public' && <button className={button} disabled={busy||!comment.trim()} onClick={()=>{if(window.confirm(t('team.verifyStop')))taskAction('verify-stop',{confirm:true,target:'pool',text:comment,requestId:commentNonce.current})}}>{t('team.verifyPool')}</button>}
              <button className={button} disabled={busy||!comment.trim()} onClick={()=>{if(window.confirm(t('team.verifyStop')))taskAction('verify-stop',{confirm:true,target:'cancel',text:comment,requestId:commentNonce.current})}}>{t('team.verifyCancel')}</button>
            </div>}
            {leader && !card.frozen && <div className="dsh-atb-team-row">
              {editable(card) && <button className={button} disabled={busy} onClick={() => setEdit({ id: card.id, version: card.version, title: card.title, project: card.project, description: card.description, prompt: card.prompt, checklist: card.checklist.join('\n') })}>{t('team.edit')}</button>}
              {card.status === 'backlog' && <button className={button} disabled={busy} onClick={() => taskAction('publish')}>{t('team.publish')}</button>}
              {card.lane === 'public' && editable(card) && <><select value={detailAssignee} onChange={e => setDetailAssignee(e.target.value)}><option value="">{t('team.unassigned')}</option>{members.filter(m => !m.revoked).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select><button className={button} disabled={busy} onClick={() => taskAction('assign', { assignee: detailAssignee })}>{t('team.assign')}</button></>}
              {card.status === 'in_review' && <button className={button} data-primary="true" disabled={busy} onClick={() => { if (window.confirm(t('team.acceptConfirm'))) taskAction('accept') }}>{t('team.accept')}</button>}
              {!['done','canceled'].includes(card.status) && <button className={button} disabled={busy} onClick={() => { if (window.confirm(t('team.cancelConfirm'))) taskAction('cancel') }}>{t('team.cancel')}</button>}
            </div>}
            {leader && edit?.id === card.id && <div className="dsh-atb-team-config">
              {edit.version !== card.version && <p className="dsh-atb-error">{t('team.editConflict')}</p>}
              <input placeholder={t('team.titleField')} value={edit.title} onChange={e => setEdit({...edit, title:e.target.value})}/>
              <input placeholder={t('team.project')} value={edit.project} onChange={e => setEdit({...edit, project:e.target.value})}/>
              <textarea placeholder={t('team.description')} value={edit.description} onChange={e => setEdit({...edit, description:e.target.value})}/>
              <textarea placeholder={t('team.prompt')} value={edit.prompt} onChange={e => setEdit({...edit, prompt:e.target.value})}/>
              <textarea placeholder={t('team.checklist')} value={edit.checklist} onChange={e => setEdit({...edit, checklist:e.target.value})}/>
              <div className="dsh-atb-team-row">
                <button className={button} disabled={busy || edit.version !== card.version || !edit.title.trim() || !edit.project.trim()} onClick={() => void act('edit', { ...edit, ifVersion: edit.version, checklist: edit.checklist.split('\n').map(x=>x.trim()).filter(Boolean) }, () => setEdit(undefined))}>{t('team.saveEdit')}</button>
                <button className={button} disabled={busy} onClick={() => setEdit(undefined)}>{t('team.discardEdit')}</button>
              </div>
            </div>}
            {member && <><label className="dsh-atb-field"><span>{t('team.workspace')}</span><select value={workspace} onChange={e => setWorkspace(e.target.value)}><option value="">{t('team.chooseWorkspace')}</option>{view?.workspaces.map(w => <option key={w.id} value={w.id}>{w.title}</option>)}</select></label>
              <label><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)}/> {t('team.auto')}</label>
              <button className={button} disabled={busy || !!card.frozen || !workspace || !view?.connected} onClick={() => { if (!auto || window.confirm(t('team.autoConfirm'))) void act('mapping', { project: card.project, workspaceId: workspace, auto }) }}>{t('team.map')}</button>
              {view?.mappings[card.project] && <button className={button} disabled={busy} onClick={() => void act('unmap', {project:card.project}, () => setAuto(false))}>{t('team.unmap')}</button>}
              {card.lane === 'public' && card.status === 'in_progress' && card.dispatch === 'claimed' && card.assignee === state?.memberId && !card.previousResults.length && (!job || job.phase === 'prepared') && <button className={button} disabled={busy || !view?.connected} onClick={() => { if (window.confirm(t('team.releaseConfirm'))) taskAction('release') }}>{t('team.release')}</button>}
              {((card.status === 'todo' && (!card.assignee || card.assignee === state?.memberId)) || (card.status === 'in_progress' && card.assignee === state?.memberId && (!job || job.phase === 'prepared'))) && <button className={button} data-primary="true" disabled={busy || !!card.frozen || !workspace || !view?.connected} onClick={() => { if (window.confirm(t('team.runConfirm'))) taskAction('run', { workspaceId: workspace }) }}>{t('team.run')}</button>}
              {displayJob && <small>{t('team.localExecution')}: {displayJob.phase} {displayJob.error ?? ''}</small>}
              {displayJob?.liveError && <p className="dsh-atb-error">{t('team.liveSyncWarning')}: {displayJob.liveError}</p>}
            </>}
            {card.comments.map(c => <div className="dsh-atb-team-text" key={c.author + c.id}><strong>{c.author === 'Leader' ? 'Leader' : memberName(c.author)}{c.source === 'agent' ? ' · ' + t('team.agentComment') : ''}: </strong>{c.text}</div>)}
            <textarea placeholder={t('team.comment')} value={comment} onChange={e => setComment(e.target.value)}/>
            <div className="dsh-atb-team-row"><button className={button} disabled={busy || !!card.frozen || !comment.trim() || !view?.connected} onClick={() => shareComment('comment')}>{t('team.comment')}</button>
              {leader && !card.frozen && card.status === 'in_review' && <button className={button} disabled={busy || !comment.trim()} onClick={() => shareComment('reject')}>{t('team.reject')}</button>}</div>
          </section>}
        </>}
      </div>
    </div>
  </div>
}
