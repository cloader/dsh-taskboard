/**
 * The Jira REST client: one authenticated transport for reads and writes.
 *
 * Both the external-sync provider and the agent tools talk to Jira through
 * this module, so the auth header, the version prefix, the error shape and
 * the pagination rules live in exactly one place.
 *
 * @module xmsme-taskboard/host/jira-client
 */
import { adfToMarkdown } from './jira-adf.ts'
import {
  jiraApiBasePath,
  jiraAuthorization,
  jiraIssueUrl,
  jiraRecord,
  jiraString,
  type JiraComment,
  type JiraIssue,
  type JiraIssueType,
  type JiraProject,
  type JiraSite,
  type JiraStatus,
  type JiraTransition,
  type JiraUser
} from '../shared/jira.ts'

/** The fields required for both search imports and detail reads. */
const LIST_FIELDS = [
  'summary',
  'description',
  'project',
  'issuetype',
  'status',
  'assignee',
  'reporter',
  'priority',
  'labels',
  'created',
  'updated'
]

/** A Jira failure, with the HTTP status the deployment answered. */
export class JiraApiError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message)
    this.name = 'JiraApiError'
  }
}

/** How many issues one list read may return. */
const PAGE_SIZE = 100

/** How many pages one list read may walk before it gives up. */
const MAX_PAGES = 100

/**
 * Atlassian rejects writes from a browser-shaped User-Agent (XSRF), so the
 * client identifies itself plainly.
 */
const JIRA_USER_AGENT = 'dsh-taskboard'

/** The Jira REST client for one site. */
export class JiraClient {
  constructor(
    private readonly site: JiraSite,
    private readonly transport: typeof fetch = fetch
  ) {}

  /** The site this client speaks for. */
  get siteUrl(): string {
    return this.site.siteUrl
  }

  /** The REST version prefix for this deployment. */
  private apiPath(path: string): string {
    return `${jiraApiBasePath(this.site.authType)}${path}`
  }

  /** One authenticated JSON request. */
  async send<T>(path: string, init?: RequestInit, signal?: AbortSignal): Promise<T> {
    const requestSignal = signal ?? AbortSignal.timeout(15_000)
    requestSignal.throwIfAborted()
    const response = await this.transport(this.site.siteUrl + path, {
      ...init,
      headers: {
        Authorization: jiraAuthorization(this.site),
        Accept: 'application/json',
        'User-Agent': JIRA_USER_AGENT,
        ...(init?.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...init?.headers
      },
      signal: requestSignal
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new JiraApiError(`Jira request failed (HTTP ${response.status})`, response.status)
    }
    if (response.status === 204 || response.status === 205) return undefined as T
    try {
      return (await response.json()) as T
    } catch {
      throw new JiraApiError('Jira returned an invalid JSON response', response.status)
    }
  }

  /** Verify the stored credentials and return the account behind them. */
  async myself(signal?: AbortSignal): Promise<JiraUser> {
    const data = jiraRecord(await this.send(this.apiPath('/myself'), undefined, signal))
    const accountId = jiraString(data.accountId) || jiraString(data.name) || jiraString(data.key)
    if (!accountId) throw new JiraApiError('Jira did not return an account identity', null)
    return {
      accountId,
      displayName: jiraString(data.displayName, accountId),
      email: jiraString(data.emailAddress) || undefined
    }
  }

  /** The site's projects. */
  async listProjects(signal?: AbortSignal): Promise<JiraProject[]> {
    if (this.site.authType === 'server') {
      const rows = await this.send<unknown[]>(this.apiPath('/project'), undefined, signal)
      if (!Array.isArray(rows)) throw new JiraApiError('Jira returned an invalid project list', null)
      return rows.map(row => mapProject(jiraRecord(row)))
    }
    // Cloud pages the project list through /project/search.
    const projects: JiraProject[] = []
    let startAt = 0
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ maxResults: '100', startAt: String(startAt) })
      const response = jiraRecord(
        await this.send(this.apiPath(`/project/search?${query.toString()}`), undefined, signal)
      )
      const values = Array.isArray(response.values) ? response.values : []
      for (const value of values) projects.push(mapProject(jiraRecord(value)))
      if (!values.length) break
      const total = typeof response.total === 'number' ? response.total : undefined
      if (total !== undefined && projects.length >= total) break
      if (response.isLast === true) break
      startAt += values.length
    }
    return projects
  }

  /**
   * Search issues with JQL.
   *
   * Cloud's /search/jql and Server's /search differ in path, method and page
   * token, so both are walked here rather than by the caller.
   */
  async searchIssues(jql: string, limit = 50, signal?: AbortSignal): Promise<JiraIssue[]> {
    const issues: JiraIssue[] = []
    if (this.site.authType === 'server') {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query = new URLSearchParams({ jql, startAt: String(issues.length), maxResults: String(Math.min(limit - issues.length, PAGE_SIZE)), fields: LIST_FIELDS.join(',') })
        const response = jiraRecord(await this.send(this.apiPath(`/search?${query.toString()}`), undefined, signal))
        const rows = Array.isArray(response.issues) ? response.issues : []
        for (const row of rows.slice(0, limit - issues.length)) issues.push(mapIssue(this.site, jiraRecord(row)))
        if (issues.length >= limit || rows.length === 0 || (typeof response.total === 'number' && issues.length >= response.total) || (typeof response.total !== 'number' && rows.length < PAGE_SIZE)) return issues
      }
      throw new JiraApiError('Jira issue search exceeded the page limit', null)
    }
    let nextPageToken: string | undefined
    const seenTokens = new Set<string>()
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = jiraRecord(
        await this.send(
          '/rest/api/3/search/jql',
          {
            method: 'POST',
            body: JSON.stringify({
              jql,
              maxResults: Math.min(PAGE_SIZE, limit - issues.length),
              fields: LIST_FIELDS,
              ...(nextPageToken === undefined ? {} : { nextPageToken })
            })
          },
          signal
        )
      )
      const rows = Array.isArray(response.issues) ? response.issues : []
      for (const row of rows) issues.push(mapIssue(this.site, jiraRecord(row)))
      if (issues.length >= limit) return issues.slice(0, limit)
      if (response.isLast === true) return issues
      const token = jiraString(response.nextPageToken)
      // A repeated or missing token would loop forever on the same page.
      if (!token || seenTokens.has(token)) {
        if (rows.length === 0) return issues
        throw new JiraApiError('Jira returned an invalid or repeated issue page token', null)
      }
      seenTokens.add(token)
      nextPageToken = token
    }
    throw new JiraApiError('Jira issue search exceeded the page limit', null)
  }

  /** Read one issue, with its description converted to Markdown. */
  async getIssue(key: string, signal?: AbortSignal): Promise<JiraIssue | undefined> {
    const query = new URLSearchParams({ fields: LIST_FIELDS.join(',') })
    const raw = await this.send<unknown>(
      this.apiPath(`/issue/${encodeURIComponent(key)}?${query.toString()}`),
      undefined,
      signal
    ).catch((error: unknown) => {
      if (error instanceof JiraApiError && error.status === 404) return undefined
      throw error
    })
    if (raw === undefined) return undefined
    const record = jiraRecord(raw)
    return mapIssue(this.site, record)
  }

  /** The comments on an issue. */
  async listComments(key: string, signal?: AbortSignal): Promise<JiraComment[]> {
    const comments: JiraComment[] = []
    const seen = new Set<string>()
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ startAt: String(comments.length), maxResults: String(PAGE_SIZE) })
      const response = jiraRecord(await this.send(this.apiPath(`/issue/${encodeURIComponent(key)}/comment?${query}`), undefined, signal))
      const rows = Array.isArray(response.comments) ? response.comments : []
      for (const row of rows) {
        const comment = mapComment(jiraRecord(row))
        if (!comment.id || seen.has(comment.id)) throw new JiraApiError('Jira returned an invalid or repeated comment page', null)
        seen.add(comment.id)
        comments.push(comment)
      }
      if (rows.length === 0 || (typeof response.total === 'number' && comments.length >= response.total)
        || (typeof response.total !== 'number' && rows.length < PAGE_SIZE)) return comments
    }
    throw new JiraApiError('Jira comment search exceeded the page limit', null)
  }

  /** The transitions available from the issue's current status. */
  async listTransitions(key: string, signal?: AbortSignal): Promise<JiraTransition[]> {
    const response = jiraRecord(
      await this.send(
        this.apiPath(`/issue/${encodeURIComponent(key)}/transitions`),
        undefined,
        signal
      )
    )
    const rows = Array.isArray(response.transitions) ? response.transitions : []
    return rows.map(row => {
      const record = jiraRecord(row)
      const to = mapStatus(jiraRecord(record.to))
      return {
        id: jiraString(record.id),
        name: jiraString(record.name, 'Transition'),
        to
      }
    })
  }

  /**
   * The site's priorities.
   *
   * Jira identifies a priority by an opaque id, so a mapping that names a
   * priority has to resolve it against the site's own list before it can
   * set it.
   */
  async listPriorities(signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
    const response = await this.send<unknown>(this.apiPath('/priority'), undefined, signal)
    const rows = Array.isArray(response) ? response : []
    return rows.map(row => {
      const record = jiraRecord(row)
      return { id: jiraString(record.id), name: jiraString(record.name, 'Priority') }
    })
  }

  /** Post a comment on an issue. */
  async addComment(key: string, body: string, signal?: AbortSignal): Promise<void> {
    await this.send(
      this.apiPath(`/issue/${encodeURIComponent(key)}/comment`),
      { method: 'POST', body: JSON.stringify({ body: this.commentBody(body) }) },
      signal
    )
  }

  /**
   * Apply a workflow transition.
   *
   * A transition carries required screen fields (a resolution, for example);
   * Jira rejects the request when one is missing, and the error text names
   * the field, so the caller can set it and retry.
   */
  async transition(key: string, transitionId: string, fields?: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    await this.send(
      this.apiPath(`/issue/${encodeURIComponent(key)}/transitions`),
      {
        method: 'POST',
        body: JSON.stringify({
          transition: { id: transitionId },
          ...(fields === undefined ? {} : { fields })
        })
      },
      signal
    )
  }

  /**
   * The comment body in the deployment's own format.
   *
   * Cloud expects an ADF document; Server/DC expects a plain string.
   */
  private commentBody(body: string): unknown {
    if (this.site.authType === 'server') return body
    return plainTextAdf(body)
  }

  /**
   * Create an issue.
   *
   * The three required fields are the project, the issue type and the
   * title; the description and the custom fields are optional. Cloud wants
   * an ADF description, Server/DC a plain string.
   */
  async createIssue(
    input: { projectId: string; issueTypeId: string; title: string; description?: string; fields?: Record<string, unknown> },
    signal?: AbortSignal
  ): Promise<{ id: string; key: string; url: string }> {
    const fields: Record<string, unknown> = {
      project: /^\d+$/.test(input.projectId) ? { id: input.projectId } : { key: input.projectId },
      issuetype: { id: input.issueTypeId },
      summary: input.title
    }
    if (input.description !== undefined && input.description.length > 0) {
      fields.description = this.descriptionBody(input.description)
    }
    for (const [key, value] of Object.entries(input.fields ?? {})) {
      if (value !== undefined && value !== null && value !== '') fields[key] = value
    }
    const created = await this.send<{ id: string; key: string }>(
      this.apiPath('/issue'),
      { method: 'POST', body: JSON.stringify({ fields }) },
      signal
    )
    const key = jiraString(created.key)
    if (!key) throw new JiraApiError('Jira created an issue but returned no key; inspect Jira before retrying', null)
    return { id: jiraString(created.id), key, url: jiraIssueUrl(this.site.siteUrl, key) }
  }

  /**
   * Upload one attachment to an issue.
   *
   * Jira answers 415 when the body is not a proper multipart form, so the
   * boundary and the part headers are built here rather than handed to a
   * platform helper whose framing differs between Node and Bun.
   */
  async uploadAttachment(
    key: string,
    file: { name: string; mime: string; bytes: Uint8Array },
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const boundary = `----xmsmeJira${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
    const head = new TextEncoder().encode(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${file.name.replace(/"/g, '')}"\r\n` +
      `Content-Type: ${file.mime}\r\n\r\n`
    )
    const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`)
    const body = new Uint8Array(head.length + file.bytes.length + tail.length)
    body.set(head, 0)
    body.set(file.bytes, head.length)
    body.set(tail, head.length + file.bytes.length)
    const response = await this.transport(this.site.siteUrl + this.apiPath(`/issue/${encodeURIComponent(key)}/attachments`), {
      method: 'POST',
      body,
      headers: {
        Authorization: jiraAuthorization(this.site),
        Accept: 'application/json',
        'User-Agent': JIRA_USER_AGENT,
        // Jira rejects a form upload without this token header.
        'X-Atlassian-Token': 'no-check',
        'Content-Type': `multipart/form-data; boundary=${boundary}`
      },
      signal: signal ?? AbortSignal.timeout(15_000)
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new JiraApiError(`Jira attachment upload failed (HTTP ${response.status})`, response.status)
    }
    const result = (await response.json()) as Array<{ content?: unknown }>
    const first = result[0]
    if (first === undefined) return undefined
    return jiraString(first.content) || undefined
  }

  /**
   * The issue description in the deployment's own format.
   *
   * Cloud expects an ADF document; Server/DC a plain string.
   */
  private descriptionBody(text: string): unknown {
    if (this.site.authType === 'server') return text
    return plainTextAdf(text)
  }
}

/** Use valid ADF paragraphs while preserving every plain-text line. */
function plainTextAdf(text: string): unknown {
  return { version: 1, type: 'doc', content: text.split(/\r?\n/).map(line => line
    ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
    : { type: 'paragraph' }) }
}

/** Map a Jira project record. */
function mapProject(record: Record<string, unknown>): JiraProject {
  const key = jiraString(record.key)
  return {
    id: jiraString(record.id, key),
    key,
    name: jiraString(record.name, key)
  }
}

/** Map a Jira issue type record. */
function mapIssueType(record: Record<string, unknown>): JiraIssueType {
  return {
    id: jiraString(record.id),
    name: jiraString(record.name, 'Issue')
  }
}

/** Map a Jira status record with its category. */
function mapStatus(record: Record<string, unknown>): JiraStatus {
  const category = jiraRecord(record.statusCategory)
  return {
    id: jiraString(record.id),
    name: jiraString(record.name, 'Unknown'),
    categoryKey: jiraString(category.key, 'undefined')
  }
}

/** Map a Jira user record; Server/DC has no accountId, its name/key is stable. */
function mapUser(value: unknown): JiraUser | undefined {
  const record = jiraRecord(value)
  const accountId = jiraString(record.accountId) || jiraString(record.name) || jiraString(record.key)
  if (!accountId) return undefined
  return {
    accountId,
    displayName: jiraString(record.displayName, accountId),
    email: jiraString(record.emailAddress) || undefined
  }
}

/** Map a Jira issue record, including its description when present. */
function mapIssue(site: JiraSite, record: Record<string, unknown>): JiraIssue {
  const fields = jiraRecord(record.fields)
  const key = jiraString(record.key)
  const project = mapProject(jiraRecord(fields.project))
  const priority = jiraRecord(fields.priority)
  const assignee = mapUser(fields.assignee)
  const reporter = mapUser(fields.reporter)
  const description = adfToMarkdown(fields.description)
  return {
    id: jiraString(record.id, key),
    key,
    title: jiraString(fields.summary, key || 'Untitled issue'),
    url: jiraIssueUrl(site.siteUrl, key),
    project,
    issueType: mapIssueType(jiraRecord(fields.issuetype)),
    status: mapStatus(jiraRecord(fields.status)),
    ...(description === undefined ? {} : { description }),
    labels: Array.isArray(fields.labels)
      ? fields.labels.filter((label): label is string => typeof label === 'string')
      : [],
    ...(assignee === undefined ? {} : { assignee }),
    ...(reporter === undefined ? {} : { reporter }),
    ...(jiraString(priority.id) === ''
      ? {}
      : { priority: { id: jiraString(priority.id), name: jiraString(priority.name, 'Priority') } }),
    createdAt: jiraString(fields.created),
    updatedAt: jiraString(fields.updated)
  }
}

/** Map a Jira comment record. */
function mapComment(record: Record<string, unknown>): JiraComment {
  const author = mapUser(record.author)
  return {
    id: jiraString(record.id),
    body: adfToMarkdown(record.body) ?? '',
    createdAt: jiraString(record.created),
    ...(author === undefined ? {} : { author })
  }
}
