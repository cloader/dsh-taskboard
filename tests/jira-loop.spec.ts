/**
 * The Jira closed loop: a board card gets an issue behind it, and a human
 * acceptance ends the issue the same way the card ends.
 *
 * These are the contracts a silent regression would hurt: the issue key
 * must land on the card, a failed write must surface instead of being
 * swallowed, and an acceptance must not be recorded while Jira still has
 * the issue open.
 */
import { describe, expect, it } from 'vitest'
import { onCardAccepted, onCardCreated, type JiraOrchestrationDeps } from '../src/host/jira-orchestration.ts'
import { boardStatusFor, jiraColumnFor } from '../src/host/jira-reverse.ts'
import { syncJiraStatuses } from '../src/host/jira-reverse-sync.ts'
import { JiraClient } from '../src/host/jira-client.ts'
import type { TaskRecord } from '../src/shared/protocol.ts'

/** A minimal card, with the fields the mapping reads. */
function card(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1',
    title: 'Fix the login redirect',
    description: 'The redirect drops the query string.',
    prompt: 'Fix the redirect and add a test.',
    urgency: 'normal',
    status: 'todo',
    checklist: [{ text: 'redirect keeps the query', checked: false }],
    comments: [],
    executions: [],
    images: [],
    workspaceId: 'ws-1',
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  } as TaskRecord
}

/** A Jira issue record as the REST API returns it. */
function issueRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '10001',
    key: 'ENG-1',
    fields: {
      summary: 'Fix the login redirect',
      project: { id: '10', key: 'ENG', name: 'Engineering' },
      issuetype: { id: '1', name: 'Task' },
      status: { id: '3', name: 'Open', statusCategory: { key: 'new' } },
      priority: { id: '2', name: 'High' },
      created: '2024-01-01T00:00:00.000Z',
      updated: '2024-01-02T00:00:00.000Z'
    },
    ...overrides
  }
}

/** A transport that records every request and answers from a table. */
function transport(table: (path: string, method: string, body: string) => unknown): {
  fetch: typeof fetch
  calls: Array<{ path: string; method: string; body: string }>
} {
  const calls: Array<{ path: string; method: string; body: string }> = []
  const mock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ path: url.pathname, method, body })
    const answer = table(url.pathname, method, body)
    return {
      ok: true,
      status: 200,
      json: async () => answer,
      text: async () => JSON.stringify(answer),
      body: { cancel: async () => {} }
    } as unknown as Response
  }
  return { fetch: mock as unknown as typeof fetch, calls }
}

/** The dependencies the orchestration needs, with recording stubs. */
function deps(overrides: Partial<JiraOrchestrationDeps> = {}): {
  deps: JiraOrchestrationDeps
  attached: Array<{ taskId: string; key: string; url: string }>
  failures: Array<{ taskId: string; error: string }>
} {
  const attached: Array<{ taskId: string; key: string; url: string }> = []
  const failures: Array<{ taskId: string; error: string }> = []
  const base: JiraOrchestrationDeps = {
    client: async () => undefined,
    targets: () => ({ 'ws-1': { projectId: '10000', issueTypeId: '1' } }),
    transitions: () => ({ 'ws-1': { done: 'Done' } }),
    image: async () => undefined,
    read: () => card(),
    attach: async (taskId, key, url) => { attached.push({ taskId, key, url }) },
    fail: async (taskId, error) => { failures.push({ taskId, error }) },
    now: () => 1000,
    ...overrides
  }
  return { deps: base, attached, failures }
}

describe('the Jira closed loop', () => {
  it('retains the issue key when attachment upload fails after creation', async () => {
    const mock = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/attachments')) return new Response('failed', { status: 400 })
      return new Response(JSON.stringify({ id: '10001', key: 'ENG-1' }), { status: 201 })
    }) as typeof fetch
    const { deps: base, attached, failures } = deps({
      client: async () => new JiraClient({ siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' }, mock),
      read: () => card({ description: '![screenshot](/assets/a.png)' }),
      image: async () => ({ name: 'a.png', mime: 'image/png', bytes: new Uint8Array([1]) })
    })
    await onCardCreated(base, 'task-1')
    expect(attached[0]?.key).toBe('ENG-1')
    expect(failures[0]?.error).toContain('400')
  })
  it('creates the issue of a new card and writes its key back', async () => {
    const { fetch, calls } = transport(path => {
      if (path === '/rest/api/3/issue') return { id: '10001', key: 'ENG-1', self: 'https://team.atlassian.net/rest/api/3/issue/10001' }
      return {}
    })
    const { deps: base, attached } = deps({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        fetch
      )
    })
    await onCardCreated(base, 'task-1')
    expect(attached).toEqual([{ taskId: 'task-1', key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1' }])
    const create = calls.find(call => call.path === '/rest/api/3/issue')
    expect(create?.method).toBe('POST')
    // The card's title is the issue summary, and the description carries
    // the description, the prompt and the acceptance checklist.
    const body = JSON.parse(create!.body) as { fields: { summary: string; description: unknown } }
    expect(body.fields.summary).toBe('Fix the login redirect')
  })

  it('does not create a second issue for a card that came from Jira', async () => {
    const { fetch, calls } = transport(() => ({}))
    const { deps: base, attached } = deps({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        fetch
      ),
      read: () => card({ jira: { key: 'ENG-7', url: 'https://team.atlassian.net/browse/ENG-7', createdAt: 1 } } as Partial<TaskRecord>)
    })
    await onCardCreated(base, 'task-1')
    expect(calls).toHaveLength(0)
    expect(attached).toHaveLength(0)
  })

  it('records the reason on the card when the issue cannot be created', async () => {
    const failing = (async () => {
      throw new Error('Jira request failed (HTTP 401)')
    }) as typeof fetch
    const { deps: base, failures } = deps({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        failing
      )
    })
    await onCardCreated(base, 'task-1')
    expect(failures[0]?.error).toContain('401')
  })

  it('skips a workspace without a Jira target without failing the card', async () => {
    const { deps: base, failures, attached } = deps({
      targets: () => ({}),
      read: () => card({ workspaceId: 'ws-2' } as Partial<TaskRecord>)
    })
    await onCardCreated(base, 'task-1')
    expect(failures).toHaveLength(0)
    expect(attached).toHaveLength(0)
  })

  it('comments and transitions the issue when a card is accepted', async () => {
    const { fetch, calls } = transport(path => {
      if (path === '/rest/api/3/issue/ENG-1/comment') return { id: '1' }
      if (path === '/rest/api/3/issue/ENG-1/transitions') {
        return { transitions: [{ id: '31', name: 'Done' }] }
      }
      return {}
    })
    const { deps: base } = deps({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        fetch
      ),
      read: () => card({ jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as Partial<TaskRecord>)
    })
    const rejection = await onCardAccepted(base, 'task-1')
    expect(rejection).toBeUndefined()
    const comment = calls.find(call => call.path.endsWith('/comment'))
    expect(comment?.method).toBe('POST')
    // The Cloud surface takes the body as ADF, so the title lives in the
    // document rather than as plain text.
    expect(comment?.body).toContain('Fix the login redirect')
    const transition = calls.find(call => call.path.endsWith('/transitions') && call.method === 'POST')
    expect(transition?.method).toBe('POST')
    expect(transition?.body).toContain('31')
  })

  it('refuses the acceptance when the issue could not be transitioned', async () => {
    const { fetch, calls } = transport(path => {
      if (path.endsWith('/comment')) return { id: '1' }
      if (path.endsWith('/transitions')) return { transitions: [{ id: '21', name: 'In Progress' }] }
      return {}
    })
    const { deps: base } = deps({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        fetch
      ),
      read: () => card({ jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as Partial<TaskRecord>)
    })
    const rejection = await onCardAccepted(base, 'task-1')
    expect(rejection).toBeTruthy()
    expect(calls.some(call => call.path.endsWith('/comment'))).toBe(false)
  })

  it('does not guess when multiple Jira transitions match the mapping', async () => {
    const { fetch, calls } = transport(path => path.endsWith('/transitions')
      ? { transitions: [{ id: '1', name: 'Close', to: { name: 'Done' } }, { id: '2', name: 'Resolve', to: { name: 'Done' } }] }
      : issueRecord())
    const { deps: base } = deps({
      client: async () => new JiraClient({ siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' }, fetch),
      read: () => card({ jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } })
    })
    expect(await onCardAccepted(base, 'task-1')).toContain('multiple transitions')
    expect(calls.some(call => call.path.endsWith('/comment'))).toBe(false)
  })

  it('records the report without attempting a second transition when Jira is already done', async () => {
    const { fetch, calls } = transport(path => {
      if (path.endsWith('/comment')) return { id: 'c1' }
      const record = issueRecord()
      return { ...record, fields: { ...(record.fields as object), status: { name: 'Done', statusCategory: { key: 'done' } } } }
    })
    const { deps: base } = deps({
      client: async () => new JiraClient({ siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' }, fetch),
      read: () => card({ jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as Partial<TaskRecord>)
    })
    expect(await onCardAccepted(base, 'task-1')).toBeUndefined()
    expect(calls.some(call => call.path.endsWith('/comment'))).toBe(true)
    expect(calls.some(call => call.path.endsWith('/transitions'))).toBe(false)
  })

  it('accepts a real Jira-style 204 transition response after posting the report', async () => {
    const paths: string[] = []
    const mock = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      paths.push(`${init?.method ?? 'GET'} ${path}`)
      if (path.endsWith('/transitions') && init?.method === 'POST') return new Response(null, { status: 204 })
      if (path.endsWith('/transitions')) return new Response(JSON.stringify({ transitions: [{ id: '31', name: 'Done', to: { name: 'Done' } }] }))
      if (path.endsWith('/comment')) return new Response(JSON.stringify({ id: 'c1' }), { status: 201 })
      return new Response(JSON.stringify(issueRecord()))
    }) as typeof fetch
    const { deps: base } = deps({
      client: async () => new JiraClient({ siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' }, mock),
      read: () => card({ jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } })
    })
    expect(await onCardAccepted(base, 'task-1')).toBeUndefined()
    expect(paths.some(path => path.startsWith('POST ') && path.endsWith('/transitions'))).toBe(true)
  })

  it('refuses the acceptance when Jira is not connected', async () => {
    const { deps: base } = deps({
      client: async () => undefined,
      read: () => card({ jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as Partial<TaskRecord>)
    })
    const rejection = await onCardAccepted(base, 'task-1')
    expect(rejection).toBe('Jira is not connected')
  })

  it('accepts a card that never had a Jira issue', async () => {
    const { deps: base, failures } = deps()
    const rejection = await onCardAccepted(base, 'task-1')
    expect(rejection).toBeUndefined()
    expect(failures).toHaveLength(0)
  })

  it('writes back an imported Jira item, and refuses a link to another site', async () => {
    const { fetch, calls } = transport(path => path.endsWith('/comment') ? { id: 'c1' } : { transitions: [{ id: '31', name: 'Done' }] })
    const imported = card({ external: { provider: 'jira', item: { id: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1' } } } as TaskRecord)
    const { deps: base } = deps({
      client: async () => new JiraClient({ siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' }, fetch),
      read: () => imported
    })
    expect(await onCardAccepted(base, imported.id)).toBeUndefined()
    expect(calls.some(call => call.path.endsWith('/comment'))).toBe(true)
    calls.length = 0
    imported.external!.item.url = 'https://other.atlassian.net/browse/ENG-1'
    expect(await onCardAccepted(base, imported.id)).toContain('different Jira site')
    expect(calls).toHaveLength(0)
  })
})

describe('the Jira reverse sync', () => {
  it('maps a transition name to the board column', () => {
    expect(jiraColumnFor({ inReview: 'Ready for review', done: 'Done' }, 'Done', 'done')).toBe('done')
    expect(jiraColumnFor({ inReview: 'Ready for review', done: 'Done' }, 'Ready for review', 'indeterminate')).toBe('inReview')
    expect(jiraColumnFor({ inReview: 'Ready for review', done: 'Done' }, 'In Progress', 'indeterminate')).toBeUndefined()
    expect(jiraColumnFor(undefined, 'Done', 'done')).toBeUndefined()
  })

  it('treats a closed issue as done even when the mapping names another status', () => {
    expect(jiraColumnFor({ done: 'Shipped' }, 'Some Other Name', 'done')).toBe('done')
  })

  it('never enters the done column without human acceptance', () => {
    expect(boardStatusFor('done', 'in_review')).toBeUndefined()
    expect(boardStatusFor('done', 'todo')).toBeUndefined()
    expect(boardStatusFor('done', 'in_progress')).toBeUndefined()
  })

  it('moves a worked-on card into the review column', () => {
    expect(boardStatusFor('inReview', 'in_progress')).toBe('in_review')
    expect(boardStatusFor('inReview', 'todo')).toBeUndefined()
    expect(boardStatusFor('inReview', 'in_review')).toBeUndefined()
  })

  it('moves the cards whose issue moved on and leaves the others alone', async () => {
    const { fetch } = transport(path => {
      const key = path.endsWith('ENG-1') ? 'ENG-1' : 'ENG-2'
      const status = key === 'ENG-1'
        ? { name: 'Ready for review', statusCategory: { key: 'indeterminate' } }
        : { name: 'In Progress', statusCategory: { key: 'indeterminate' } }
      const base = issueRecord()
      const fields = base.fields as Record<string, unknown>
      return { ...base, key, fields: { ...fields, status } }
    })
    const moved: Array<{ taskId: string; to: string }> = []
    const outcome = await syncJiraStatuses({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        fetch
      ),
      transitions: () => ({ 'ws-1': { inReview: 'Ready for review', done: 'Done' } }),
      candidates: () => [
        card({ id: 'task-1', status: 'in_progress', jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as Partial<TaskRecord>),
        card({ id: 'task-2', status: 'in_progress', jira: { key: 'ENG-2', url: 'https://team.atlassian.net/browse/ENG-2', createdAt: 1 } } as Partial<TaskRecord>)
      ],
      move: async (taskId, to) => { moved.push({ taskId, to }) },
      now: () => 1000
    })
    expect(moved).toEqual([{ taskId: 'task-1', to: 'in_review' }])
    expect(outcome.moved).toHaveLength(1)
    expect(outcome.failures).toHaveLength(0)
  })

  it('leaves a card that a person already moved alone', async () => {
    const { fetch } = transport(() => {
      const base = issueRecord()
      const fields = base.fields as Record<string, unknown>
      return { ...base, fields: { ...fields, status: { name: 'Ready for review', statusCategory: { key: 'indeterminate' } } } }
    })
    const moved: string[] = []
    await syncJiraStatuses({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        fetch
      ),
      transitions: () => ({ 'ws-1': { inReview: 'Ready for review' } }),
      candidates: () => [card({ status: 'todo', jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as Partial<TaskRecord>)],
      move: async taskId => { moved.push(taskId) },
      now: () => 1000
    })
    expect(moved).toEqual([])
  })

  it('skips a workspace without a transition mapping', async () => {
    const { fetch, calls } = transport(() => issueRecord())
    await syncJiraStatuses({
      client: async () => new JiraClient(
        { siteUrl: 'https://team.atlassian.net', email: 'a@example.com', apiToken: 't', authType: 'cloud', authMode: 'token' },
        fetch
      ),
      transitions: () => ({}),
      candidates: () => [card({ jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as Partial<TaskRecord>)],
      move: async () => {},
      now: () => 1000
    })
    expect(calls).toHaveLength(0)
  })
})
