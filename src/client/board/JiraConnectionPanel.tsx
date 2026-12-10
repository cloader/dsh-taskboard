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
import { normalizeJiraSiteUrl, resolveJiraAuthType } from '../../shared/jira.ts'

function isServerSite(value: string): boolean {
  try { return resolveJiraAuthType(normalizeJiraSiteUrl(value)) === 'server' } catch { return false }
}

/** The connection state the host reports; never carries the secret. */
export type JiraConnectionStatus = {
  connected: boolean
  siteUrl?: string
  email?: string
  authType?: 'cloud' | 'server'
  authMode?: 'token' | 'password'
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
  const [password, setPassword] = useState('')
  const [authMode, setAuthMode] = useState<'token' | 'password'>('token')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    let active = true
    const refresh = () => {
      void jiraRequest<JiraConnectionStatus>('/status')
        .then(next => {
          if (!active) return
          setStatus(next)
          setSiteUrl(next.siteUrl ?? '')
          setEmail(next.email ?? '')
          if (next.authMode !== undefined) setAuthMode(next.authMode)
        })
        .catch(error => { if (active) setMessage(error instanceof Error ? error.message : String(error)) })
    }
    window.addEventListener('dsh-taskboard:jira-connection-changed', refresh)
    refresh()
    return () => {
      active = false
      window.removeEventListener('dsh-taskboard:jira-connection-changed', refresh)
    }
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
      setPassword('')
      window.dispatchEvent(new Event('dsh-taskboard:jira-connection-changed'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  // The deployment decides the available modes: Cloud has no password
  // login, and a Server/DC site may have disabled token creation.
  const server = isServerSite(siteUrl)
  const secret = authMode === 'password' ? password : token
  const canConnect = Boolean(siteUrl.trim()) && Boolean(secret) && (authMode === 'password' ? Boolean(email.trim()) : server || Boolean(email.trim()))

  return <section className="dsh-atb-diag-sec dsh-atb-jira">
    <h4>{t('jira.heading')}</h4>
    <p>{t('jira.hint')}</p>
    <label>{t('jira.siteUrl')}<input value={siteUrl} placeholder="https://team.atlassian.net" onChange={e => {
      const next = e.target.value
      setSiteUrl(next)
      setToken('')
      setPassword('')
      if (!isServerSite(next)) setAuthMode('token')
    }} /></label>
    {server && <label>{t('jira.authMode')}
      <select value={authMode} onChange={e => setAuthMode(e.target.value === 'password' ? 'password' : 'token')}>
        <option value="token">{t('jira.authModeToken')}</option>
        <option value="password">{t('jira.authModePassword')}</option>
      </select>
    </label>}
    <label>{authMode === 'password' ? t('jira.username') : t('jira.email')}<input value={email}
      autoComplete={authMode === 'password' ? 'username' : 'email'} onChange={e => setEmail(e.target.value)} /></label>
    {authMode === 'password'
      ? <label>{t('jira.password')}<input type="password" autoComplete="current-password" value={password}
          placeholder={status?.tokenPresent ? t('jira.secretSaved') : ''} onChange={e => setPassword(e.target.value)} /></label>
      : <label>{t('jira.token')}<input type="password" autoComplete="new-password" value={token}
          placeholder={status?.tokenPresent ? t('jira.tokenSaved') : ''} onChange={e => setToken(e.target.value)} /></label>}
    {status?.authType !== undefined && <p>{t('jira.authType', { type: status.authType })}</p>}
    {status?.tokenSource !== undefined && status.tokenSource !== 'none' && <p>{t('jira.tokenSource', { source: status.tokenSource })}</p>}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" className="dsh-atb-btn" disabled={busy || !canConnect}
        onClick={() => void run(() => jiraRequest<JiraConnectionStatus>('/connect', {
          siteUrl,
          email,
          authMode,
          ...(authMode === 'password' ? { password } : { token })
        }))}>{t('jira.connect')}</button>
      <button type="button" className="dsh-atb-btn" disabled={busy || !status?.connected}
        onClick={() => void run(() => jiraRequest<JiraConnectionStatus>('/disconnect'))}>{t('jira.disconnect')}</button>
    </div>
    {busy && <p role="status">{t('jira.busy')}</p>}
    {message && <p role="alert">{message}</p>}
  </section>
}
