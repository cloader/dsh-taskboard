import { useRef, useState } from 'react'
import type { TeamCard } from '../../shared/team.ts'
import { TEAM_ATTACHMENT_MAX_BYTES, TEAM_ATTACHMENT_MAX_COUNT, type TeamAttachmentDownload } from '../../shared/team-assets.ts'
import { useT } from '../i18n/runtime.ts'

type Request = <T>(action: string, body: unknown) => Promise<T>
const button = 'dsh-atb-btn'
const requestId = () => globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
function downloadFile(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href; a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}
function encode(bytes: Uint8Array): string {
  let raw = ''
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(raw)
}

export function TeamExportButtons({ ids, connected, request, busy }: { ids: string[]; connected: boolean; request: Request; busy: boolean }) {
  const t = useT()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const run = async (format: 'json' | 'csv') => {
    if (working || !connected || !ids.length || !window.confirm(t('team.exportConfirm'))) return
    setError(''); setWorking(true)
    try {
      // Selection comes from the currently filtered, authorized view; server
      // rechecks fresh authorization and intersects these IDs on every export.
      const r = await request<{ content: string; count: number; format: string }>('export', { ids, format })
      if (!r.count) throw new Error(t('team.exportEmpty'))
      if (typeof r.content !== 'string' || r.format !== format) throw new Error(t('team.exportError'))
      downloadFile(new Blob([r.content], { type: 'application/octet-stream' }), 'team-cards.' + format)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setWorking(false) }
  }
  return <><div className="dsh-atb-team-row">
    <button type="button" className={button} disabled={working || busy || !connected || !ids.length} onClick={() => void run('json')}>{t('team.exportJson')}</button>
    <button type="button" className={button} disabled={working || busy || !connected || !ids.length} onClick={() => void run('csv')}>{t('team.exportCsv')}</button>
  </div>{error && <p className="dsh-atb-error">{error}</p>}</>
}

export function TeamAttachments({ card, connected, canUpload, request, memberName, refresh }: { card: TeamCard; connected: boolean; canUpload: boolean; request: Request; memberName: (id?: string) => string; refresh: () => Promise<void> }) {
  const t = useT()
  const [file, setFile] = useState<File>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const nonce = useRef(requestId())
  const attachments = card.attachments ?? []
  const uploadEnabled = canUpload && connected && !working && !['done','canceled'].includes(card.status) && attachments.length < TEAM_ATTACHMENT_MAX_COUNT
  const upload = async () => {
    if (!file || !uploadEnabled) return
    if (!file.size || file.size > TEAM_ATTACHMENT_MAX_BYTES) { setError(t('team.attachmentSize')); return }
    if (!window.confirm(t('team.attachmentConfirm'))) return
    setWorking(true); setError(''); setNote('')
    try {
      const content = new Uint8Array(await file.arrayBuffer())
      await request('attachment-upload', { id: card.id, name: file.name, requestId: nonce.current, base64: encode(content) })
      // A failed request keeps the original file + idempotent ID for retry.
      setFile(undefined); nonce.current = requestId()
      if (input.current) input.current.value = ''
      setNote(t('team.attachmentUploaded'))
      await refresh()
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setWorking(false) }
  }
  const download = async (attachmentId: string) => {
    if (!connected || working) return
    setWorking(true); setError(''); setNote('')
    try {
      const r = await request<TeamAttachmentDownload>('attachment-download', { id: card.id, attachmentId })
      if (!r.attachment || r.attachment.id !== attachmentId || typeof r.base64 !== 'string' || r.base64.length > Math.ceil(TEAM_ATTACHMENT_MAX_BYTES / 3) * 4) throw new Error(t('team.attachmentError'))
      const bytes = Uint8Array.from(atob(r.base64), c => c.charCodeAt(0))
      if (bytes.length !== r.attachment.size || !bytes.length || bytes.length > TEAM_ATTACHMENT_MAX_BYTES) throw new Error(t('team.attachmentError'))
      // Force download, not iframe/window or MIME-controlled inline preview.
      downloadFile(new Blob([bytes], { type: 'application/octet-stream' }), r.attachment.name)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setWorking(false) }
  }
  return <div className="dsh-atb-team-config">
    <h4>{t('team.attachments')} ({attachments.length}/{TEAM_ATTACHMENT_MAX_COUNT})</h4>
    <small>{t('team.attachmentHint')}</small>
    {attachments.map(a => <div key={a.id} className="dsh-atb-team-row">
      <span>{a.name} · {Math.ceil(a.size / 1024)} KiB · {a.author === 'Leader' ? 'Leader' : memberName(a.author)}</span>
      <button type="button" className={button} disabled={!connected || working} onClick={() => void download(a.id)}>{t('team.attachmentDownload')}</button>
    </div>)}
    {uploadEnabled || file ? <div className="dsh-atb-team-row">
      <input ref={input} type="file" aria-label={t('team.attachmentChoose')} disabled={!uploadEnabled} onChange={e => {
        setError(''); setNote(''); setFile(e.currentTarget.files?.[0]); nonce.current = requestId()
      }}/>
      <button type="button" className={button} disabled={!uploadEnabled || !file} onClick={() => void upload()}>{t('team.attachmentUpload')}</button>
    </div> : null}
    {note && <small>{note}</small>}{error && <p className="dsh-atb-error">{error}</p>}
  </div>
}
