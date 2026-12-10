/**
 * Jira REST contract for the host half: the site identity, the issue shape
 * the board and the tools read, and the small helpers both sides share.
 *
 * Jira Cloud and Server/Data Center differ in more than the version prefix:
 * Cloud authenticates with email + API token (Basic) and stores the issue
 * description as ADF, while Server/DC uses a username + PAT and a plain
 * string. The auth type is therefore decided by the site host, never by a
 * user-chosen flag, so a Cloud site cannot be driven against the v2 REST
 * surface (those endpoints answer 410 there).
 *
 * @module xmsme-taskboard/host/jira-types
 */

/** Cloud uses email + API token; Server/DC uses a username + PAT. */
export type JiraAuthType = 'cloud' | 'server'

/**
 * How a deployment authenticates.
 *
 * `cloud` authenticates with an account email plus an API token (Basic).
 * A Server/DC deployment may instead use a personal access token (Bearer,
 * username-free) or a plain username + password (Basic) — many private
 * installations disable personal access token creation, so the password
 * path has to exist.
 */
export type JiraAuthMode = 'token' | 'password'

/** The connected Jira site: where it lives and how to authenticate. */
export type JiraSite = {
  /** Site URL without a trailing slash, e.g. https://team.atlassian.net. */
  siteUrl: string
  /** Account email (Cloud) or login name (Server/DC). */
  email: string
  /** The API token, PAT, or password. Never leaves the host. */
  apiToken: string
  /** Cloud for *.atlassian.net and *.jira.com, Server otherwise. */
  authType: JiraAuthType
  /** How the secret above is used; Cloud is always `token`. */
  authMode: JiraAuthMode
}

/** One Jira project (the board's project-mapping scope). */
export type JiraProject = {
  id: string
  key: string
  name: string
}

/** Jira issue type, e.g. Bug / Story / Task. */
export type JiraIssueType = {
  id: string
  name: string
}

/** Jira workflow status with its category (done / indeterminate / new). */
export type JiraStatus = {
  id: string
  name: string
  /** `done`, `indeterminate`, `new`, `undefined` — Jira's own vocabulary. */
  categoryKey: string
}

/** A named workflow transition available from the issue's current status. */
export type JiraTransition = {
  id: string
  name: string
  /** The status the issue lands in when this transition is applied. */
  to: JiraStatus
}

/** A Jira user, identified by the stable id of the deployment's auth type. */
export type JiraUser = {
  accountId: string
  displayName: string
  email?: string
}

/** One Jira issue, normalized across Cloud and Server/DC. */
export type JiraIssue = {
  id: string
  key: string
  title: string
  /** Markdown (ADF is converted on read). */
  description?: string
  url: string
  project: JiraProject
  issueType: JiraIssueType
  status: JiraStatus
  labels: string[]
  assignee?: JiraUser
  reporter?: JiraUser
  priority?: { id: string; name: string }
  createdAt: string
  updatedAt: string
}

/** One comment on an issue. */
export type JiraComment = {
  id: string
  body: string
  createdAt: string
  author?: JiraUser
}

/** The authenticated view of the account behind the stored credentials. */
export type JiraViewer = {
  accountId: string
  displayName: string
  email?: string
}

/** Issue keys are uppercase letters/digits plus a dash and a number. */
export const JIRA_ISSUE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*-\d+$/

/** Atlassian-hosted sites are always Cloud; Server-only REST paths answer 410 there. */
export function isJiraCloudHostname(hostname: string): boolean {
  return /\.(atlassian\.net|jira\.com)$/i.test(hostname)
}

/**
 * Decide the auth type from the site URL.
 *
 * Why host-based and not a user choice: the two deployments have
 * incompatible REST surfaces (v3 vs v2, ADF vs plain text) and incompatible
 * credential shapes. A wrong guess fails at the first request with an opaque
 * 410 or 401, while the hostname tells the truth for every Atlassian-hosted
 * site and every self-hosted Server/DC install.
 */
export function resolveJiraAuthType(siteUrl: string): JiraAuthType {
  try {
    return isJiraCloudHostname(new URL(siteUrl).hostname) ? 'cloud' : 'server'
  } catch {
    return 'server'
  }
}

/** Normalize a user-entered site URL; rejects embedded credentials and non-HTTP schemes. */
export function normalizeJiraSiteUrl(siteUrl: string): string {
  const trimmed = siteUrl.trim()
  if (!trimmed) throw new Error('Enter a Jira site URL.')
  const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  const url = new URL(withProtocol)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Enter an HTTP or HTTPS Jira site URL without credentials.')
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

/** Cloud needs REST v3; Server/DC only has v2. */
export function jiraApiBasePath(authType: JiraAuthType): string {
  return authType === 'server' ? '/rest/api/2' : '/rest/api/3'
}

/** The browse URL of an issue key. */
export function jiraIssueUrl(siteUrl: string, key: string): string {
  return `${siteUrl}/browse/${encodeURIComponent(key)}`
}

/**
 * The Authorization header for the deployment's auth type and mode.
 *
 * Cloud always uses Basic (email + API token). A Server/DC deployment
 * uses a Bearer PAT when it has a username-free token, and Basic for a
 * username paired with a PAT or a password — a self-hosted PAT is
 * username-free, so an empty account with a token means Bearer.
 */
export function jiraAuthorization(site: JiraSite): string {
  if (site.authType === 'server' && !site.email) {
    return `Bearer ${site.apiToken}`
  }
  return `Basic ${Buffer.from(`${site.email}:${site.apiToken}`).toString('base64')}`
}

/** Read a record field as a string, with a fallback. */
export function jiraString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/** Read a record field as a record. */
export function jiraRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Escape a value for a JQL string literal.
 *
 * JQL strings are double-quoted; a backslash escapes the next character, so
 * both the backslash and the quote must be escaped — in that order, or the
 * escaping backslash itself gets escaped.
 */
export function escapeJql(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** Quote a JQL value as a string literal. */
export function jqlString(value: string): string {
  return `"${escapeJql(value)}"`
}

/**
 * The JQL for one project's open issues.
 *
 * `statusCategory` is Cloud's field; Server/DC has only the older
 * `resolution` field, which carries the same meaning. The preset is built
 * with the modern field and retried with the legacy one when Jira rejects
 * it, so one query shape serves both deployments.
 */
export function jiraOpenIssuesJql(projectKey: string, statusField: 'statusCategory' | 'resolution' = 'statusCategory'): string {
  const scope = `project = ${jqlString(projectKey)}`
  const open = statusField === 'resolution' ? 'resolution = Unresolved' : 'statusCategory != Done'
  return `${scope} AND assignee = currentUser() AND ${open} ORDER BY updated DESC`
}

