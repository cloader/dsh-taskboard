/**
 * The Jira connection service: one place that owns "which Jira site is
 * connected, with which credential" and hands out ready clients.
 *
 * The board's external sync and the agent tools both need a connected
 * client; they must agree on the site, so the choice lives here rather than
 * in each caller.
 *
 * @module dsh-taskboard/host/jira-connection
 */
import { JiraClient } from './jira-client.ts'
import {
  JIRA_EMAIL_REF,
  JIRA_TOKEN_REF,
  type JiraCredentialStore,
  readConnection,
  readStoredToken,
  resolveEmail,
  resolveToken,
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
  /** Whether a token is available, without revealing it. */
  tokenPresent: boolean
  /** Where the token comes from. */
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
    const stored = await this.storedToken()
    const token = await resolveToken(this.options.credentials)
    const source: JiraConnectionStatus['tokenSource'] = stored !== undefined
      ? 'record'
      : token !== undefined
        ? 'environment'
        : 'none'
    return {
      connected: connection !== undefined && token !== undefined,
      ...(connection === undefined
        ? {}
        : {
            siteUrl: connection.siteUrl,
            email: connection.email,
            authType: connection.authType
          }),
      tokenPresent: token !== undefined,
      tokenSource: source
    }
  }

  /**
   * Connect a site with a token.
   *
   * The token is verified before it is stored: a credential that Jira
   * rejects is not worth keeping, and the user learns immediately that the
   * account, the token or the site URL is wrong.
   */
  async connect(input: { siteUrl: string; email: string; token: string }): Promise<JiraConnectionStatus> {
    const siteUrl = normalizeJiraSiteUrl(input.siteUrl)
    const email = input.email.trim()
    if (!email) throw new Error('Enter the Jira account email.')
    if (!input.token) throw new Error('Enter the Jira API token.')
    const connection: JiraConnection = { siteUrl, email, authType: resolveJiraAuthType(siteUrl) }
    const client = new JiraClient(
      { siteUrl, email, apiToken: input.token, authType: connection.authType },
      this.options.request
    )
    // Verify first: a rejected credential must not reach the store.
    await client.myself()
    await writeStoredToken(this.options.credentials, { token: input.token, email, siteUrl })
    await writeConnection(this.options.file, connection)
    return this.status()
  }

  /** Disconnect the site and remove the stored token. */
  async disconnect(): Promise<JiraConnectionStatus> {
    await this.options.credentials.deleteRecord('dsh-taskboard/jira')
    await writeConnection(this.options.file, { siteUrl: '', email: '', authType: 'cloud' })
    return this.status()
  }

  /** The connected client, or undefined when no site is connected. */
  async client(): Promise<JiraClient | undefined> {
    const connection = await readConnection(this.options.file)
    if (connection === undefined || !connection.siteUrl) return undefined
    const token = await resolveToken(this.options.credentials)
    if (token === undefined) return undefined
    // The account may come from the environment when it was not stored.
    const email = connection.email || (await resolveEmail(this.options.credentials)) || ''
    return new JiraClient(
      { siteUrl: connection.siteUrl, email, apiToken: token, authType: connection.authType },
      this.options.request
    )
  }

  /** The connected client, or a failure the caller can report. */
  async requireClient(): Promise<JiraClient> {
    const client = await this.client()
    if (client === undefined) throw new Error('Jira is not connected. Connect a Jira site first.')
    return client
  }

  /** The stored token record, or undefined when the token came from the environment. */
  private async storedToken(): Promise<{ token: string; email: string; siteUrl: string } | undefined> {
    return readStoredToken(this.options.credentials)
  }
}

export { JIRA_EMAIL_REF, JIRA_TOKEN_REF }
