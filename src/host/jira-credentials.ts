/**
 * The Jira connection, stored in the DSH credential seam.
 *
 * Why the credential seam and not a file of the plugin's own: the harness
 * already owns secret storage (`ctx.credentials`), a plugin that keeps its
 * own copy must implement its own encryption, and a second copy of a token
 * outlives the removal of the first. The seam also gives the user one place
 * to see that a Jira credential is configured.
 *
 * Two key spaces are in play, and they are not interchangeable:
 * - a REF (`JIRA_API_TOKEN`) is an environment-variable-shaped name whose
 *   value the harness resolves, so a value can come from the launch
 *   environment without being stored at all;
 * - a RECORD (`dsh-taskboard/jira`) is this plugin's own durable slot, and
 *   only this plugin can interpret its payload.
 *
 * The connection itself (site URL, account, auth type) is not a secret, so it
 * stays in the plugin's own config file next to the credential record; only
 * the token is written to the seam.
 *
 * The seam is reached structurally (`ctx.get('credentials')`) rather than
 * through an import: this host half carries ZERO runtime @deepseek-ai
 * imports on purpose, and the seam's grammar below is part of its published
 * contract, so it is reproduced here instead of imported.
 *
 * @module xmsme-taskboard/host/jira-credentials
 */
import { readFile, rename, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

/** The credential record this plugin owns: `<scope>/<id>`. */
export const JIRA_RECORD_KEY = 'dsh-taskboard/jira'
/** Credential slot used by the initial Jira integration. */
const LEGACY_JIRA_RECORD_KEY = 'xmsme-taskboard/jira'

/** The token reference a user may set in the environment instead. */
export const JIRA_TOKEN_REF = 'JIRA_API_TOKEN'

/** The account-email reference a user may set in the environment instead. */
export const JIRA_EMAIL_REF = 'JIRA_EMAIL'

/** The username reference for a Server/DC password login. */
export const JIRA_USERNAME_REF = 'JIRA_USERNAME'

/** The password reference for a Server/DC password login. */
export const JIRA_PASSWORD_REF = 'JIRA_PASSWORD'

/** A stored credential record, as the seam returns it. */
export type CredentialRecord = { kind: string; payload?: unknown }

/**
 * The credential seam the plugin needs, narrowed to what it uses.
 *
 * The seam is a service that may not be mounted (a composition without the
 * credentials provider), so every call site degrades instead of assuming it.
 */
export interface JiraCredentialStore {
  resolve(ref: string): Promise<{ value: string } | undefined>
  readRecord(key: string): Promise<CredentialRecord | undefined>
  modifyRecord(
    key: string,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>
  ): Promise<CredentialRecord | undefined>
  deleteRecord(key: string): Promise<void>
}

/** The non-secret part of a Jira connection. */
export type JiraConnection = {
  /** The site URL without a trailing slash. */
  siteUrl: string
  /** The account email (Cloud) or login name (Server/DC). */
  email: string
  /** Cloud or Server/DC, decided by the site host. */
  authType: 'cloud' | 'server'
  /** How the secret is used; Cloud is always `token`. */
  authMode: 'token' | 'password'
}

/** The stored record payload: the site's secret and account. */
type JiraCredentialPayload = {
  /** The API token / PAT / password. */
  token: string
  /** The account email (Cloud) or login name (Server/DC). */
  email: string
  /** The site URL the credential belongs to. */
  siteUrl: string
  /** How the secret is used; absent means `token`. */
  authMode?: 'token' | 'password'
}

/** The persisted connection, without the secret. */
type StoredConnection = {
  version: 1
  siteUrl: string
  email: string
  authType: 'cloud' | 'server'
  authMode?: 'token' | 'password'
}

/** Read the stored connection, or undefined when none was saved. */
export async function readConnection(file: string): Promise<JiraConnection | undefined> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredConnection>
    if (typeof parsed.siteUrl !== 'string' || !parsed.siteUrl) return undefined
    if (typeof parsed.email !== 'string') return undefined
    return {
      siteUrl: parsed.siteUrl,
      email: parsed.email,
      authType: parsed.authType === 'server' ? 'server' : 'cloud',
      authMode: parsed.authMode === 'password' ? 'password' : 'token'
    }
  } catch {
    return undefined
  }
}

/** Write the connection atomically, so a crash cannot leave a half-written file. */
export async function writeConnection(file: string, connection: JiraConnection): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const payload: StoredConnection = {
    version: 1,
    siteUrl: connection.siteUrl,
    email: connection.email,
    authType: connection.authType,
    authMode: connection.authMode
  }
  const temp = `${file}.tmp`
  await writeFile(temp, JSON.stringify(payload, null, 2), { mode: 0o600 })
  await rename(temp, file)
}

/** The secret currently stored for this plugin's Jira credential. */
export async function readStoredToken(
  store: JiraCredentialStore
): Promise<{ token: string; email: string; siteUrl: string; authMode: 'token' | 'password' } | undefined> {
  const record = await store.readRecord(JIRA_RECORD_KEY) ?? await store.readRecord(LEGACY_JIRA_RECORD_KEY)
  if (record === undefined || record.kind !== 'grant') return undefined
  const payload = record.payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const value = payload as JiraCredentialPayload
  if (typeof value.token !== 'string' || !value.token) return undefined
  return {
    token: value.token,
    email: typeof value.email === 'string' ? value.email : '',
    siteUrl: typeof value.siteUrl === 'string' ? value.siteUrl : '',
    authMode: value.authMode === 'password' ? 'password' : 'token'
  }
}

/**
 * Store the secret for a site.
 *
 * The record carries the site URL with it: a secret belongs to the site that
 * issued it, and a record that outlived a reconnection must not silently
 * authenticate against a different site.
 */
export async function writeStoredToken(
  store: JiraCredentialStore,
  value: { token: string; email: string; siteUrl: string; authMode?: 'token' | 'password' }
): Promise<void> {
  await store.modifyRecord(JIRA_RECORD_KEY, async () => ({
    kind: 'grant',
    payload: {
      token: value.token,
      email: value.email,
      siteUrl: value.siteUrl,
      authMode: value.authMode ?? 'token'
    } satisfies JiraCredentialPayload
  }))
  // The legacy scope can also belong to an installed fork. Leave it intact.
}

/** Remove the stored token. */
export async function deleteStoredToken(store: JiraCredentialStore): Promise<void> {
  await store.deleteRecord(JIRA_RECORD_KEY)
}

/**
 * The secret to use: the stored record first, then the environment reference.
 *
 * A stored value outranks the environment (the harness's own precedence), and
 * the stored record wins over the reference here for the same reason.
 */
export async function resolveToken(store: JiraCredentialStore): Promise<string | undefined> {
  const stored = await readStoredToken(store)
  if (stored !== undefined) return stored.token
  const resolved = await store.resolve(JIRA_TOKEN_REF)
  return resolved?.value
}

/** The account email: the stored record first, then the environment reference. */
export async function resolveEmail(store: JiraCredentialStore): Promise<string | undefined> {
  const stored = await readStoredToken(store)
  if (stored !== undefined && stored.email) return stored.email
  const resolved = await store.resolve(JIRA_EMAIL_REF)
  return resolved?.value
}

/**
 * The secret of a password login: the stored record first, then the
 * environment references.
 *
 * A Server/DC deployment that disabled personal access tokens has no token
 * to offer — the password is the only secret it accepts.
 */
export async function resolvePassword(store: JiraCredentialStore): Promise<string | undefined> {
  const stored = await readStoredToken(store)
  if (stored !== undefined && stored.authMode === 'password') return stored.token
  const resolved = await store.resolve(JIRA_PASSWORD_REF)
  return resolved?.value
}

/** The login name of a password login: the stored record first, then the environment. */
export async function resolveUsername(store: JiraCredentialStore): Promise<string | undefined> {
  const stored = await readStoredToken(store)
  if (stored !== undefined && stored.authMode === 'password' && stored.email) return stored.email
  const resolved = await store.resolve(JIRA_USERNAME_REF)
  return resolved?.value
}
