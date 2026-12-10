/**
 * The Jira provider for the board's external sync.
 *
 * Jira issues become board work items through the platform-neutral
 * ExternalItem contract, so the sync engine, the three-way merge and the
 * conflict resolution stay untouched: a Jira card is merged exactly like a
 * ZenTao one, and the conflict UI works without knowing Jira exists.
 *
 * @module xmsme-taskboard/host/jira-provider
 */
import type { ExternalItem, ExternalProject } from '../shared/external.ts'
import type { ExternalReadContext, ExternalTaskProvider } from './external-provider.ts'
import { JiraApiError, JiraClient } from './jira-client.ts'
import { jiraOpenIssuesJql, type JiraIssue } from '../shared/jira.ts'

/** The Jira work item type the board imports. */
const ITEM_TYPE = 'issue'

/** How many issues one read returns. */
const READ_LIMIT = 10000

/**
 * Jira priority names mapped to the board's urgency classes.
 *
 * Why a name table and not the priority id: the id is opaque and
 * deployment-specific, while the name is what a person recognizes. An
 * unknown name is 'normal' — the middle class — rather than a guess at an
 * extreme.
 */
const URGENT_PRIORITIES: Record<string, true> = {
  highest: true,
  high: true,
  critical: true,
  blocker: true,
  urgent: true,
  p0: true,
  p1: true
}

const RELAXED_PRIORITIES: Record<string, true> = {
  lowest: true,
  low: true,
  minor: true,
  trivial: true,
  p3: true,
  p4: true
}

/** Map a Jira priority name to the board's urgency class. */
export function jiraUrgency(priorityName: string | undefined): 'urgent' | 'normal' | 'relaxed' {
  const name = (priorityName ?? '').trim().toLowerCase()
  if (!name) return 'normal'
  if (URGENT_PRIORITIES[name] === true) return 'urgent'
  if (RELAXED_PRIORITIES[name] === true) return 'relaxed'
  return 'normal'
}

/**
 * A Jira issue as a board work item.
 *
 * Display the assignee's name, while including its stable account ID for
 * matching. The display name also preserves compatibility with older sync
 * configurations that stored it instead of the ID.
 */
export function jiraIssueToItem(issue: JiraIssue, projectId: string): ExternalItem {
  const assignedTo = issue.assignee?.displayName ?? issue.assignee?.accountId ?? ''
  return {
    projectId,
    type: ITEM_TYPE,
    id: issue.key,
    title: issue.title,
    description: issue.description ?? '',
    urgency: jiraUrgency(issue.priority?.name),
    status: issue.status.name,
    priority: issue.priority?.name ?? '',
    assignedTo,
    ...(!issue.assignee ? {} : { assignees: [...new Set([issue.assignee.accountId, assignedTo].filter(Boolean))] }),
    closed: issue.status.categoryKey === 'done',
    url: issue.url
  }
}

/**
 * The Jira provider.
 *
 * The mapping scope is a Jira project key, so one board project can be bound
 * to one Jira project and the sync engine needs no Jira-specific branch.
 */
export class JiraProvider implements ExternalTaskProvider {
  constructor(private readonly client: JiraClient) {}

  /** Verify the connection. */
  async test(signal: AbortSignal): Promise<void> {
    await this.client.myself(signal)
  }

  /** The site's projects. */
  async listProjects(signal: AbortSignal): Promise<ExternalProject[]> {
    const projects = await this.client.listProjects(signal)
    return projects.map(project => ({ id: project.key || project.id, name: project.name }))
  }

  /** The account behind the stored credentials. */
  async getAccount(signal: AbortSignal): Promise<{ account: string; name?: string }> {
    const viewer = await this.client.myself(signal)
    return { account: viewer.accountId, name: viewer.displayName }
  }

  /** The issues of one project. */
  async getItems(projectId: string, signal: AbortSignal, context?: ExternalReadContext): Promise<ExternalItem[]> {
    const issues = await this.readIssues(projectId, signal)
    // The discovery query finds open issues assigned to the current user.
    // Refresh already-linked issues separately so closure or reassignment is
    // not hidden merely because they no longer match that query.
    const seen = new Set(issues.map(issue => issue.key))
    for (const previous of context?.existing.values() ?? []) {
      if (previous.item.type !== ITEM_TYPE || seen.has(previous.item.id)) continue
      const issue = await this.client.getIssue(previous.item.id, signal)
      if (issue && (!issue.project.key || issue.project.key === projectId)) {
        issues.push(issue)
        seen.add(issue.key)
      }
    }
    return issues.map(issue => jiraIssueToItem(issue, projectId))
  }
  /** One issue by key. */
  async getItem(projectId: string, type: string, id: string, signal: AbortSignal): Promise<ExternalItem | undefined> {
    if (type !== ITEM_TYPE) return undefined
    const issue = await this.client.getIssue(id, signal)
    if (issue === undefined) return undefined
    // A key from another project must not answer under this scope.
    if (issue.project.key && issue.project.key !== projectId) return undefined
    return jiraIssueToItem(issue, projectId)
  }

  /**
   * Read the project's issues.
   *
   * The read is scoped to the connected account (`assignee = currentUser()`),
   * because the sync engine only imports an item whose assignee matches the
   * connection's account — a wider read would fetch issues the engine then
   * discards.
   *
   * Server/DC has no `statusCategory` field; the older `resolution` field
   * carries the same meaning there, so a query Jira rejects for an unknown
   * field is retried with the legacy one.
   */
  private async readIssues(projectKey: string, signal: AbortSignal): Promise<JiraIssue[]> {
    try {
      const issues = await this.client.searchIssues(jiraOpenIssuesJql(projectKey), READ_LIMIT, signal)
      if (issues.length >= READ_LIMIT) throw new Error('Jira issue search reached the sync limit')
      return issues
    } catch (error) {
      if (!(error instanceof JiraApiError) || error.status !== 400) throw error
      const issues = await this.client.searchIssues(jiraOpenIssuesJql(projectKey, 'resolution'), READ_LIMIT, signal)
      if (issues.length >= READ_LIMIT) throw new Error('Jira issue search reached the sync limit')
      return issues
    }
  }
}
