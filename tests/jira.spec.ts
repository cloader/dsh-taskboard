/**
 * Jira tests: the ADF converter, the REST client against both deployments,
 * the external-sync provider, and the agent tools' contract.
 *
 * The transport is always a mock — a test that reached Atlassian would be a
 * test that needs credentials and a network.
 */
import { describe, expect, it, vi } from 'vitest'
import { adfToMarkdown } from '../src/host/jira-adf.ts'
import { JiraApiError, JiraClient } from '../src/host/jira-client.ts'
import { JiraProvider, jiraIssueToItem, jiraUrgency } from '../src/host/jira-provider.ts'
import { registerJiraTools } from '../src/host/jira-tools.ts'
import {
  jiraAuthorization,
  jiraOpenIssuesJql,
  normalizeJiraSiteUrl,
  resolveJiraAuthType,
  type JiraIssue,
  type JiraSite
} from '../src/shared/jira.ts'

const cloudSite: JiraSite = {
  siteUrl: 'https://team.atlassian.net',
  email: 'alice@example.com',
  apiToken: 'cloud-token',
  authType: 'cloud',
  authMode: 'token'
}

const serverSite: JiraSite = {
  siteUrl: 'https://jira.internal.example',
  // A self-hosted PAT is username-free; the empty account means Bearer.
  email: '',
  apiToken: 'pat-token',
  authType: 'server',
  authMode: 'token'
}

/** A Server/DC site that signs in with a plain user name and password. */
const passwordSite: JiraSite = {
  siteUrl: 'https://jira.internal.example',
  email: 'alice',
  apiToken: 'secret-password',
  authType: 'server',
  authMode: 'password'
}

/** A Jira issue record as the REST API returns it. */
function issueRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '10001',
    key: 'ENG-1',
    fields: {
      summary: 'Fix the login redirect',
      project: { id: '10', key: 'ENG', name: 'Engineering' },
      issuetype: { id: '10001', name: 'Bug' },
      status: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
      assignee: { accountId: 'acc-1', displayName: 'Alice', emailAddress: 'alice@example.com' },
      reporter: { accountId: 'acc-2', displayName: 'Bob' },
      priority: { id: '2', name: 'High' },
      labels: ['backend'],
      created: '2026-01-01T00:00:00.000Z',
      updated: '2026-02-01T00:00:00.000Z',
      ...overrides
    }
  }
}

/** A JSON response for the mock transport. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('ADF conversion', () => {
  it('renders paragraphs, marks, lists, code and headings', () => {
    const adf = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'plain' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'strong' }] }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'code', marks: [{ type: 'code' }] }] },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }] }
          ]
        },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'const x = 1' }] }
      ]
    }
    expect(adfToMarkdown(adf)).toBe(
      'plain\n\n**bold**\n\n`code`\n\n- first\n- second\n\n## Title\n\n```ts\nconst x = 1\n```'
    )
  })

  it('escapes Markdown syntax in the text so it cannot inject structure', () => {
    const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a * b _ c [d]' }] }] }
    expect(adfToMarkdown(adf)).toBe('a \\* b \\_ c \\[d\\]')
  })

  it('passes a plain string through and reports an empty document', () => {
    expect(adfToMarkdown('Server/DC body')).toBe('Server/DC body')
    expect(adfToMarkdown({ type: 'doc', content: [] })).toBeUndefined()
    expect(adfToMarkdown(undefined)).toBeUndefined()
  })

  it('renders an unknown node as its text instead of dropping it', () => {
    const adf = { type: 'doc', content: [{ type: 'futureNode', content: [{ type: 'text', text: 'kept' }] }] }
    expect(adfToMarkdown(adf)).toBe('kept')
  })

  it('preserves table columns and identifies Jira media without a public URL', () => {
    const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
    const doc = { type: 'doc', content: [
      { type: 'table', content: [{ type: 'tableRow', content: [
        { type: 'tableHeader', content: [paragraph('a|b')] }, { type: 'tableHeader', content: [paragraph('c')] }
      ] }] },
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { type: 'file', id: 'media-id' } }] }
    ] }
    const text = adfToMarkdown(doc)!
    expect(text).toContain('| a\\|b | c |\n| --- | --- |')
    expect(text).toContain('[Jira attachment: media-id]')
  })
})

describe('Jira site identity', () => {
  it('decides the deployment from the host, not from a user choice', () => {
    expect(resolveJiraAuthType('https://team.atlassian.net')).toBe('cloud')
    expect(resolveJiraAuthType('https://team.jira.com')).toBe('cloud')
    expect(resolveJiraAuthType('https://jira.internal.example')).toBe('server')
  })

  it('normalizes the site URL and refuses embedded credentials', () => {
    expect(normalizeJiraSiteUrl('team.atlassian.net/')).toBe('https://team.atlassian.net')
    expect(normalizeJiraSiteUrl('https://jira.example.com/jira/')).toBe('https://jira.example.com/jira')
    expect(() => normalizeJiraSiteUrl('https://user:pass@jira.example.com')).toThrow('without credentials')
    expect(() => normalizeJiraSiteUrl('ftp://jira.example.com')).toThrow('HTTP or HTTPS')
  })

  it('authenticates Cloud with Basic and Server/DC with a bearer PAT', () => {
    expect(jiraAuthorization(cloudSite)).toBe(
      `Basic ${Buffer.from('alice@example.com:cloud-token').toString('base64')}`
    )
    expect(jiraAuthorization(serverSite)).toBe('Bearer pat-token')
  })

  it('authenticates a Server/DC password login with Basic', () => {
    expect(jiraAuthorization(passwordSite)).toBe(
      `Basic ${Buffer.from('alice:secret-password').toString('base64')}`
    )
  })

  it('builds a project-scoped JQL that Cloud accepts', () => {
    expect(jiraOpenIssuesJql('ENG')).toBe(
      'project = "ENG" AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'
    )
    expect(jiraOpenIssuesJql('ENG', 'resolution')).toContain('resolution = Unresolved')
  })
})

describe('Jira client', () => {
  it('accepts the empty 204 response returned by a successful transition', async () => {
    const mock = (async () => new Response(null, { status: 204 })) as typeof fetch
    await expect(new JiraClient(cloudSite, mock).transition('ENG-1', '31')).resolves.toBeUndefined()
  })

  it('sends attachment bytes in the multipart request body', async () => {
    let sent: RequestInit | undefined
    const mock = (async (_input: string | URL | Request, init?: RequestInit) => {
      sent = init
      return json([])
    }) as typeof fetch
    await new JiraClient(cloudSite, mock).uploadAttachment('ENG-1', { name: 'a.png', mime: 'image/png', bytes: new Uint8Array([1, 2, 3]) })
    expect(sent?.body).toBeInstanceOf(Uint8Array)
    expect(Array.from(sent?.body as Uint8Array)).toContain(3)
  })

  it('includes issue descriptions in search results', async () => {
    const mock = (async () => json({ issues: [issueRecord({ description: 'The requirement' })], isLast: true })) as typeof fetch
    const issues = await new JiraClient(serverSite, mock).searchIssues('project = ENG')
    expect(issues[0]?.description).toBe('The requirement')
  })
  it('reads one issue with its description converted to Markdown', async () => {
    const mock = (async () =>
      json({
        ...issueRecord(),
        fields: {
          ...(issueRecord().fields as Record<string, unknown>),
          description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'body' }] }] }
        }
      })) as typeof fetch
    const issue = await new JiraClient(cloudSite, mock).getIssue('ENG-1')
    expect(issue).toMatchObject({
      key: 'ENG-1',
      title: 'Fix the login redirect',
      description: 'body',
      status: { name: 'In Progress', categoryKey: 'indeterminate' },
      priority: { name: 'High' }
    })
    expect(issue?.url).toBe('https://team.atlassian.net/browse/ENG-1')
    expect(issue?.assignee?.displayName).toBe('Alice')
  })

  it('walks the Cloud search pages and stops on the last one', async () => {
    const bodies = [
      { issues: [issueRecord()], nextPageToken: 'p2', isLast: false },
      { issues: [issueRecord({ summary: 'Second' })], isLast: true }
    ]
    let call = 0
    const mock = (async () => json(bodies[call++])) as typeof fetch
    const issues = await new JiraClient(cloudSite, mock).searchIssues('project = ENG', 50)
    expect(issues).toHaveLength(2)
    expect(call).toBe(2)
  })

  it('refuses a repeated page token instead of looping on the same page', async () => {
    let call = 0
    const mock = (async () => {
      call += 1
      return json({ issues: [issueRecord()], nextPageToken: 'same', isLast: false })
    }) as typeof fetch
    await expect(new JiraClient(cloudSite, mock).searchIssues('project = ENG', 50)).rejects.toThrow(
      'repeated issue page token'
    )
  })

  it('reads Server/DC through the classic search resource', async () => {
    let path = ''
    const mock = (async (input: string | URL | Request) => {
      path = new URL(String(input)).pathname
      return json({ issues: [issueRecord()] })
    }) as typeof fetch
    const issues = await new JiraClient(serverSite, mock).searchIssues('project = ENG', 10)
    expect(path).toBe('/rest/api/2/search')
    expect(issues[0]?.key).toBe('ENG-1')
  })

  it('walks Server/DC pages even when the site returns fewer than requested', async () => {
    const starts: number[] = []
    const mock = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const start = Number(url.searchParams.get('startAt'))
      starts.push(start)
      const count = Math.min(20, 45 - start)
      return json({ total: 45, issues: Array.from({ length: count }, () => issueRecord()) })
    }) as typeof fetch
    const issues = await new JiraClient(serverSite, mock).searchIssues('project = ENG', 100)
    expect(issues).toHaveLength(45)
    expect(starts).toEqual([0, 20, 40])
  })

  it('sends a project key and readable Cloud ADF paragraphs when creating an issue', async () => {
    let payload: Record<string, any> = {}
    const mock = (async (_input: string | URL | Request, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body))
      return json({ id: '1', key: 'ENG-1' }, 201)
    }) as typeof fetch
    await new JiraClient(cloudSite, mock).createIssue({ projectId: 'ENG', issueTypeId: '1', title: 'Task', description: 'first\n\nsecond' })
    expect(payload.fields.project).toEqual({ key: 'ENG' })
    expect(payload.fields.description.content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'first' }] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'second' }] }
    ])
  })

  it('reads the Jira priority API array', async () => {
    const mock = (async () => json([{ id: '2', name: 'High' }])) as typeof fetch
    expect(await new JiraClient(cloudSite, mock).listPriorities()).toEqual([{ id: '2', name: 'High' }])
  })

  it('loads every Jira comment page', async () => {
    const starts: number[] = []
    const mock = (async (input: string | URL | Request) => {
      const start = Number(new URL(String(input)).searchParams.get('startAt'))
      starts.push(start)
      const ids = start === 0 ? ['1', '2'] : ['3']
      return json({ total: 3, comments: ids.map(id => ({ id, body: `comment ${id}`, created: '2026-01-01' })) })
    }) as typeof fetch
    expect((await new JiraClient(serverSite, mock).listComments('ENG-1')).map(comment => comment.id)).toEqual(['1', '2', '3'])
    expect(starts).toEqual([0, 2])
  })

  it('reports the HTTP status without the server body', async () => {
    const mock = (async () => new Response('private-token leaked', { status: 401 })) as typeof fetch
    await expect(new JiraClient(cloudSite, mock).getIssue('ENG-1')).rejects.toThrow('HTTP 401')
    await expect(new JiraClient(cloudSite, mock).getIssue('ENG-1')).rejects.not.toThrow('private-token')
  })

  it('reports a missing issue as absent rather than as a failure', async () => {
    const mock = (async () => new Response('not found', { status: 404 })) as typeof fetch
    expect(await new JiraClient(cloudSite, mock).getIssue('ENG-1')).toBeUndefined()
  })

  it('lists transitions with the destination status', async () => {
    const mock = (async () =>
      json({
        transitions: [
          { id: '31', name: 'Ready for Review', to: { id: '5', name: 'In Review', statusCategory: { key: 'indeterminate' } } }
        ]
      })) as typeof fetch
    const transitions = await new JiraClient(cloudSite, mock).listTransitions('ENG-1')
    expect(transitions).toEqual([
      { id: '31', name: 'Ready for Review', to: { id: '5', name: 'In Review', categoryKey: 'indeterminate' } }
    ])
  })

  it('posts a Cloud comment as an ADF document and a Server/DC comment as plain text', async () => {
    const bodies: string[] = []
    const mock = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return json({ id: 'c1' })
    }) as typeof fetch
    await new JiraClient(cloudSite, mock).addComment('ENG-1', 'done')
    await new JiraClient(serverSite, mock).addComment('ENG-1', 'done')
    expect(JSON.parse(bodies[0]!)).toMatchObject({ body: { type: 'doc', content: [{ type: 'paragraph' }] } })
    // Server/DC takes the plain text in the same `body` field.
    expect(JSON.parse(bodies[1]!)).toEqual({ body: 'done' })
  })
})

describe('Jira provider', () => {
  it('maps an issue to a board work item', () => {
    const issue: JiraIssue = {
      id: '1',
      key: 'ENG-1',
      title: 'Fix it',
      description: 'body',
      url: 'https://team.atlassian.net/browse/ENG-1',
      project: { id: '10', key: 'ENG', name: 'Engineering' },
      issueType: { id: '10001', name: 'Bug' },
      status: { id: '3', name: 'Done', categoryKey: 'done' },
      labels: ['backend'],
      assignee: { accountId: 'acc-1', displayName: 'Alice' },
      priority: { id: '2', name: 'High' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z'
    }
    expect(jiraIssueToItem(issue, 'ENG')).toMatchObject({
      projectId: 'ENG',
      type: 'issue',
      id: 'ENG-1',
      title: 'Fix it',
      urgency: 'urgent',
      status: 'Done',
      assignedTo: 'Alice',
      assignees: ['acc-1', 'Alice'],
      closed: true
    })
  })

  it('maps an unknown priority to the middle urgency class', () => {
    expect(jiraUrgency('Blocker')).toBe('urgent')
    expect(jiraUrgency('Low')).toBe('relaxed')
    expect(jiraUrgency('Medium')).toBe('normal')
    expect(jiraUrgency(undefined)).toBe('normal')
  })

  it('retries the query with the legacy resolution field when Jira rejects statusCategory', async () => {
    const jqls: string[] = []
    let call = 0
    const mock = (async (_input: string | URL | Request, init?: RequestInit) => {
      jqls.push(String(JSON.parse(String(init?.body)).jql))
      call += 1
      if (call === 1) return json({ errorMessages: ['Field statusCategory does not exist'] }, 400)
      return json({ issues: [issueRecord()], isLast: true })
    }) as typeof fetch
    const provider = new JiraProvider(new JiraClient(cloudSite, mock))
    const items = await provider.getItems('ENG', AbortSignal.timeout(1000))
    expect(jqls[0]).toContain('statusCategory')
    expect(jqls[1]).toContain('resolution = Unresolved')
    expect(items[0]?.id).toBe('ENG-1')
  })

  it('does not answer an issue from another project under this scope', async () => {
    const mock = (async () => json(issueRecord())) as typeof fetch
    const provider = new JiraProvider(new JiraClient(cloudSite, mock))
    expect(await provider.getItem('OTHER', 'issue', 'ENG-1', AbortSignal.timeout(1000))).toBeUndefined()
  })

  it('lists the site projects by their keys', async () => {
    const mock = (async () =>
      json({ values: [{ id: '10', key: 'ENG', name: 'Engineering' }], total: 1, isLast: true })) as typeof fetch
    const provider = new JiraProvider(new JiraClient(cloudSite, mock))
    expect(await provider.listProjects(AbortSignal.timeout(1000))).toEqual([{ id: 'ENG', name: 'Engineering' }])
  })
})

describe('Jira agent tools', () => {
  /** A tool registry stub that keeps the registered tools. */
  function registry() {
    const tools = new Map<string, { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown>; output: { render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> } }>()
    const face = {
      tools: {
        register: (tool: { name: string }) => {
          tools.set(tool.name, tool as never)
          return () => tools.delete(tool.name)
        }
      }
    }
    return { face, get: (name: string) => tools.get(name) }
  }

  it('fails with the not-connected code when no site is connected', async () => {
    const reg = registry()
    registerJiraTools(reg.face, { client: async () => undefined })
    const read = reg.get('jira_read')!
    await expect(read.execute({ key: 'ENG-1' }, {})).rejects.toThrow('jira_not_connected')
  })

  it('rejects a key that is not an issue key before it reaches the API', async () => {
    const reg = registry()
    let called = false
    registerJiraTools(reg.face, {
      client: async () => {
        called = true
        return new JiraClient(cloudSite, (async () => json(issueRecord())) as typeof fetch)
      }
    })
    const read = reg.get('jira_read')!
    await expect(read.execute({ key: 'not a key' }, {})).rejects.toThrow('jira_invalid_input')
    expect(called).toBe(false)
  })

  it('renders the issue details a model needs, not a terse summary', async () => {
    const reg = registry()
    registerJiraTools(reg.face, {
      client: async () => new JiraClient(cloudSite, (async () => json(issueRecord())) as typeof fetch)
    })
    const read = reg.get('jira_read')!
    const value = await read.execute({ key: 'ENG-1' }, {})
    const rendered = read.output.render({}, value).map(part => part.text).join('\n')
    expect(rendered).toContain('ENG-1')
    expect(rendered).toContain('Fix the login redirect')
    expect(rendered).toContain('In Progress')
    expect(rendered).toContain('https://team.atlassian.net/browse/ENG-1')
  })

  it('names the available transitions when the requested one does not exist', async () => {
    const reg = registry()
    registerJiraTools(reg.face, {
      client: async () =>
        new JiraClient(cloudSite, (async () => json({ transitions: [{ id: '31', name: 'Ready', to: { id: '5', name: 'In Review' } }] })) as typeof fetch)
    })
    const transitions = reg.get('jira_transitions')!
    await expect(transitions.execute({ key: 'ENG-1', transitionId: '99' }, {})).rejects.toThrow('does not offer transition 99')
  })

  it('applies a listed transition and reports the destination status', async () => {
    const reg = registry()
    const bodies: string[] = []
    registerJiraTools(reg.face, {
      client: async () =>
        new JiraClient(
          cloudSite,
          (async (_input: string | URL | Request, init?: RequestInit) => {
            if (init?.body !== undefined) bodies.push(String(init.body))
            return json({ transitions: [{ id: '31', name: 'Ready', to: { id: '5', name: 'In Review' } }] })
          }) as typeof fetch
        )
    })
    const transitions = reg.get('jira_transitions')!
    const value = await transitions.execute({ key: 'ENG-1', transitionId: '31' }, {})
    expect(value).toMatchObject({ applied: true, to: 'In Review' })
    expect(JSON.parse(bodies[0]!)).toMatchObject({ transition: { id: '31' } })
  })

  it('refuses an empty comment body', async () => {
    const reg = registry()
    registerJiraTools(reg.face, {
      client: async () => new JiraClient(cloudSite, (async () => json({})) as typeof fetch)
    })
    const comment = reg.get('jira_comment_add')!
    await expect(comment.execute({ key: 'ENG-1', body: '   ' }, {})).rejects.toThrow('comment body is empty')
  })

  it('searches with JQL and returns the matching issues', async () => {
    const reg = registry()
    let sentJql = ''
    registerJiraTools(reg.face, {
      client: async () =>
        new JiraClient(
          cloudSite,
          (async (_input: string | URL | Request, init?: RequestInit) => {
            sentJql = String(JSON.parse(String(init?.body)).jql)
            return json({ issues: [issueRecord()], isLast: true })
          }) as typeof fetch
        )
    })
    const search = reg.get('jira_search')!
    const value = await search.execute({ jql: 'project = ENG', limit: 5 }, {})
    expect(sentJql).toBe('project = ENG')
    expect((value as { issues: unknown[] }).issues).toHaveLength(1)
  })
})
