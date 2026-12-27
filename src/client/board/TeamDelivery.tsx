import { useState } from 'react'
import type { TeamCard, TeamDeliveryPreview, TeamDeliveryShare, TeamGitEvidence } from '../../shared/team.ts'
import { useT } from '../i18n/runtime.ts'

async function deliveryRequest<T>(action: string, body: unknown): Promise<T> {
  const res = await fetch('/dsh-taskboard/team/' + action, { method: 'POST',
    headers: { 'content-type': 'application/json','x-dsh-team':'1' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) })
  const json = await res.json()
  if (!res.ok || !json.ok) throw new Error(json.error?.message ?? 'Delivery request failed')
  return json.value as T
}
const button = 'dsh-atb-btn'
export function TeamGitFacts({ evidence }: { evidence: TeamGitEvidence }) {
  const t = useT()
  return <details><summary>{t('team.delivery.facts')} ({evidence.repositories.length})</summary>
    {evidence.repositories.map(r => <div key={r.repo} className="dsh-atb-team-text">
      <b>{r.repo || t('team.delivery.root')} · {r.branch}</b>
      <div style={{overflowWrap:'anywhere'}}>{r.baseCommit} → {r.headCommit}</div>
      <details><summary>{t('team.delivery.commits')} ({r.commits.length})</summary><ul>{r.commits.map(hash => <li key={hash} style={{overflowWrap:'anywhere'}}>{hash}</li>)}</ul></details>
      <details><summary>{t('team.delivery.files')} ({r.changedPaths.length})</summary><ul>{r.changedPaths.map(p => <li key={p}>{p}</li>)}</ul></details>
      <details><summary>{t('team.delivery.dirty')} ({r.dirtyPaths.length})</summary><ul>{r.dirtyPaths.map(p => <li key={p}>{p}</li>)}</ul></details>
      {r.truncated && <small>{t('team.delivery.truncated')}</small>}
    </div>)}
  </details>
}
export function TeamDelivery({ card, leader, own, connected }: { card: TeamCard; leader: boolean; own: boolean; connected: boolean }) {
  const t = useT()
  const [busy,setBusy] = useState(false), [error,setError] = useState('')
  const [preview,setPreview] = useState<TeamDeliveryPreview>()
  const [share,setShare] = useState<TeamDeliveryShare | null>()
  const [links,setLinks] = useState('')
  const [includePatch,setIncludePatch] = useState(false)
  const [sent,setSent] = useState(false)
  const result = card.result
  if (!result || (!leader && !own)) return null
  const target = {id: card.id, attempt: card.attempt, executionId: result.executionId, ifVersion: card.version}
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try {await fn()} catch(e) {setError(e instanceof Error ? e.message : String(e))} finally {setBusy(false)} }
  const pre = (patch: string) => <pre style={{maxHeight:320,overflow:'auto',whiteSpace:'pre',fontSize:12}}>{patch}</pre>
  const current = !!card.attempt && ['in_review','done'].includes(card.status)
  return <section className="dsh-atb-team-config">
    {result.gitEvidence ? <TeamGitFacts evidence={result.gitEvidence}/> : <small>{t('team.delivery.noFacts')}</small>}
    {leader && current && <>
      <button className={button} disabled={!connected || busy} onClick={() => void run(async () => setShare(await deliveryRequest<TeamDeliveryShare | null>('delivery-review',target)))}>{t('team.delivery.review')}</button>
      {share === null && <small>{t('team.delivery.notShared')}</small>}
      {share && <><ul>{share.links.map(l => <li key={l} style={{overflowWrap:'anywhere'}}>{l}</li>)}</ul>{share.patch && pre(share.patch)}</>}
    </>}
    {own && card.status === 'in_review' && card.attempt && <>
      <small>{t('team.delivery.privacy')}</small>
      {result.gitEvidence && <button className={button} disabled={!connected || busy} onClick={() => void run(async () => {
        setIncludePatch(false); setPreview(await deliveryRequest<TeamDeliveryPreview>('delivery-preview',target))
      })}>{t('team.delivery.preview')}</button>}
      {preview && (preview.patch ? <>{pre(preview.patch)}<label><input type="checkbox" checked={includePatch} onChange={e=>setIncludePatch(e.target.checked)}/>{t('team.delivery.include')}</label></> : <small>{t(preview.omitted?'team.delivery.omitted':'team.delivery.empty')}</small>)}
      <label className="dsh-atb-field"><span>{t('team.delivery.links')}</span><textarea value={links} onChange={e=>setLinks(e.target.value)} placeholder={'https://github.com/org/repo/pull/123'} /></label>
      <button className={button} disabled={!connected || busy || (!links.trim() && !includePatch)} onClick={() => {
        if (!window.confirm(t('team.delivery.confirm'))) return
        void run(async()=>{await deliveryRequest('delivery-share',{...target,confirm:true,includePatch,digest:preview?.digest,links:links.split('\n').map(x=>x.trim()).filter(Boolean)});setSent(true);setIncludePatch(false)})
      }}>{t('team.delivery.send')}</button>
      {sent && <small>{t('team.delivery.shared')}</small>}
    </>}
    {error && <p className="dsh-atb-error">{error}</p>}
  </section>
}
