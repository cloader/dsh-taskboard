/**
 * The Jira connection panel in the board settings.
 *
 * The credential is entered here and stored in the harness credential seam;
 * only the site and the account name are kept in the plugin's own file, and
 * the token never comes back to the browser.
 *
 * @module dsh-taskboard/client/board/JiraConnectionPanel
 */
import { useEffect, useState } from 'react'
import { useT } from '../i18n/runtime.ts'

/** The connection state the host reports; never carries the token. */
export type JiraConnectionStatus = {
  connected: boolean
  siteUrl?: string
  email?: string
  authType?: 'cloud' | 'server'
  tokenPresent: boolean
  tokenSource?: 'record' | 'environment' | 'none'
  error?: string
}

/** The panel's route calls. */
async function jiraRequest<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/dsh-taskboard/jira${path}`, body === undefined
    ? { signal: AbortSignal.timeout(15_000) }
    : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000)
      })
  const result = await response.json() as { ok: boolean; value: T; error?: { message: string } }
  if (!response.ok || !result.ok) throw new Error(result.error?.message ?? 'Jira request failed')
  return result.value
}

/** The Jira connection panel. */
export function JiraConnectionPanel() {
  const t = useT()
  const [status, setStatus] = useState<JiraConnectionStatus>()
  const [siteUrl, setSiteUrl] = useState('')
  const [email, setEmail] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    void jiraRequest<JiraConnectionStatus>('/status')
      .then(next => {
        setStatus(next)
        setSiteUrl(next.siteUrl ?? '')
        setEmail(next.email ?? '')
      })
      .catch(error => setMessage(error instanceof Error ? error.message : String(error)))
  }, [])

  const run = async (action: () => Promise<JiraConnectionStatus>) => {
    setBusy(true)
    setMessage('')
    try {
      const next = await action()
      setStatus(next)
      setSiteUrl(next.siteUrl ?? '')
      setEmail(next.email ?? '')
      setToken('')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return <section className="dsh-atb-diag-sec dsh-atb-jira">
    <h4>{t('jira.heading')}</h4>
    <p>{t('jira.hint')}</p>
    <label>{t('jira.siteUrl')}<input value={siteUrl} placeholder="https://team.atlassian.net" onChange={e => setSiteUrl(e.target.value)} /></label>
    <label>{t('jira.email')}<input value={email} onChange={e => setEmail(e.target.value)} /></label>
    <label>{t('jira.token')}<input type="password" autoComplete="new-password" value={token}
      placeholder={status?.tokenPresent ? t('jira.tokenSaved') : ''} onChange={e => setToken(e.target.value)} /></label>
    {status?.authType !== undefined && <p>{t('jira.authType', { type: status.authType })}</p>}
    {status?.tokenSource !== undefined && status.tokenSource !== 'none' && <p>{t('jira.tokenSource', { source: status.tokenSource })}</p>}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" className="dsh-atb-btn" disabled={busy || !siteUrl || !email || !token}
        onClick={() => void run(() => jiraRequest<JiraConnectionStatus>('/connect', { siteUrl, email, token }))}>{t('jira.connect')}</button>
      <button type="button" className="dsh-atb-btn" disabled={busy || !status?.connected}
        onClick={() => void run(() => jiraRequest<JiraConnectionStatus>('/disconnect'))}>{t('jira.disconnect')}</button>
    </div>
    {busy && <p role="status">{t('jira.busy')}</p>}
    {message && <p role="alert">{message}</p>}
  </section>
}
