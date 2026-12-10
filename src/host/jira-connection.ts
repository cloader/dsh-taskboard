/**
 * The Jira connection service: one place that owns "which Jira site is
 * connected, with which credential" and hands out ready clients.
 *
 * The board's external sync and the agent tools both need a connected
 * client; they must agree on the site, so the choice lives here rather than
 * in each caller.
 *
 * @module xmsme-taskboard/host/jira-connection
 */
import { JiraClient } from './jira-client.ts'
import {
  deleteStoredToken,
  type JiraCredentialStore,
  readConnection,
  readStoredToken,
  resolveEmail,
  resolvePassword,
  resolveToken,
  resolveUsername,
  writeConnection,
  writeStoredToken,
  type JiraConnection
} from './jira-credentials.ts'
import { normalizeJiraSiteUrl, resolveJiraAuthType } from '../shared/jira.ts'

/** The connection's public state, for the settings panel. */
export type JiraConnectionStatus = {
  /** Whether a site is connected. */
  connected: boolean
  /** The site URL, without credentials. */
  siteUrl?: string
  /** The account email (Cloud) or login name (Server/DC). */
  email?: string
  /** Cloud or Server/DC. */
  authType?: 'cloud' | 'server'
  /** How the secret is used; Cloud is always `token`. */
  authMode?: 'token' | 'password'
  /** Whether a secret is available, without revealing it. */
  tokenPresent: boolean
  /** Where the secret comes from. */
  tokenSource?: 'record' | 'environment' | 'none'
  /** The last error, if any. */
  error?: string
}

/** The service that owns the Jira connection. */
export class JiraConnectionService {
  constructor(
    private readonly options: {
      /** The connection file (site + account, no secret). */
      file: string
      /** The harness credential seam. */
      credentials: JiraCredentialStore
      /** The transport, injectable for tests. */
      request?: typeof fetch
      /** The clock, injectable for tests. */
      now?: () => number
    }
  ) {}

  /** The public connection state. */
  async status(): Promise<JiraConnectionStatus> {
    const connection = await readConnection(this.options.file)
    const secret = await this.resolveSecret(connection)
    const stored = await this.storedToken()
    const source: JiraConnectionStatus['tokenSource'] = secret.value !== undefined && stored !== undefined
      ? 'record'
      : secret.value !== undefined
        ? 'environment'
        : 'none'
    return {
      connected: connection !== undefined && secret.value !== undefined,
      ...(connection === undefined
        ? {}
        : {
            siteUrl: connection.siteUrl,
            email: connection.email,
            authType: connection.authType,
            authMode: connection.authMode
          }),
      tokenPresent: secret.value !== undefined,
      tokenSource: source
    }
  }

  /**
   * Connect a site.
   *
   * The secret is verified before it is stored: a credential that Jira
   * rejects is not worth keeping, and the user learns immediately that the
   * account, the secret or the site URL is wrong.
   *
   * Cloud always uses an account email plus an API token. A Server/DC
   * deployment picks its own: a personal access token (username optional)
   * or a username and password, for the installations that disabled token
   * creation.
   */
  async connect(input: {
    siteUrl: string
    email?: string
    token?: string
    password?: string
    authMode?: 'token' | 'password'
  }): Promise<JiraConnectionStatus> {
    const siteUrl = normalizeJiraSiteUrl(input.siteUrl)
    const authType = resolveJiraAuthType(siteUrl)
    if (authType === 'cloud' && input.authMode === 'password') {
      throw new Error('A Jira Cloud site needs an Atlassian API token, not a password.')
    }
    const authMode = authType === 'cloud' ? 'token' : (input.authMode ?? 'token')
    const account = (input.email ?? '').trim()
    const secret = authMode === 'password' ? (input.password ?? '') : (input.token ?? '')
    if (authMode === 'password') {
      if (!account) throw new Error('Enter the Jira user name.')
      if (!secret) throw new Error('Enter the Jira password.')
    } else if (authType === 'cloud') {
      if (!account) throw new Error('Enter the Jira account email.')
      if (!secret) throw new Error('Enter the Jira API token.')
    } else if (!secret) {
      throw new Error('Enter the Jira personal access token.')
    }
    const connection: JiraConnection = { siteUrl, email: account, authType, authMode }
    const client = new JiraClient(
      { siteUrl, email: account, apiToken: secret, authType, authMode },
      this.options.request
    )
    // Verify first: a rejected credential must not reach the store.
    await client.myself()
    await writeStoredToken(this.options.credentials, { token: secret, email: account, siteUrl, authMode })
    await writeConnection(this.options.file, connection)
    return this.status()
  }

  /** Disconnect the site and remove the stored secret. */
  async disconnect(): Promise<JiraConnectionStatus> {
    await deleteStoredToken(this.options.credentials)
    await writeConnection(this.options.file, { siteUrl: '', email: '', authType: 'cloud', authMode: 'token' })
    return this.status()
  }

  /** The connected client, or undefined when no site is connected. */
  async client(): Promise<JiraClient | undefined> {
    const connection = await readConnection(this.options.file)
    if (connection === undefined || !connection.siteUrl) return undefined
    const secret = await this.resolveSecret(connection)
    if (secret.value === undefined) return undefined
    return new JiraClient(
      {
        siteUrl: connection.siteUrl,
        email: secret.account,
        apiToken: secret.value,
        authType: connection.authType,
        authMode: connection.authMode
      },
      this.options.request
    )
  }

  /** The connected client, or a failure the caller can report. */
  async requireClient(): Promise<JiraClient> {
    const client = await this.client()
    if (client === undefined) throw new Error('Jira is not connected. Connect a Jira site first.')
    return client
  }

  /**
   * The secret and the account to authenticate with, for the site's mode.
   *
   * A password login has no token at all, so it resolves the password and
   * the login name separately; a token login resolves the token and the
   * optional account name.
   */
  private async resolveSecret(connection: JiraConnection | undefined): Promise<{ value?: string; account: string }> {
    if (connection === undefined) return { account: '' }
    const stored = await this.storedToken()
    if (stored && (stored.siteUrl !== connection.siteUrl || stored.authMode !== connection.authMode)) return { account: connection.email }
    if (connection.authMode === 'password') {
      const password = await resolvePassword(this.options.credentials)
      const username = connection.email || (await resolveUsername(this.options.credentials)) || ''
      return { ...(password === undefined ? {} : { value: password }), account: username }
    }
    const token = await resolveToken(this.options.credentials)
    const account = connection.email || (await resolveEmail(this.options.credentials)) || ''
    return { ...(token === undefined ? {} : { value: token }), account }
  }

  /** The stored secret record, or undefined when it came from the environment. */
  private async storedToken(): Promise<{ token: string; email: string; siteUrl: string; authMode: 'token' | 'password' } | undefined> {
    return readStoredToken(this.options.credentials)
  }
}
