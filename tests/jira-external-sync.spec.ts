import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExternalSyncService } from '../src/host/external-sync.ts'
import { createBuiltinProviders, jiraClientForExternal } from '../src/host/external-providers.ts'
import { JiraConnectionService } from '../src/host/jira-connection.ts'
import type { CredentialRecord, JiraCredentialStore } from '../src/host/jira-credentials.ts'
import { TaskStore } from '../src/host/store.ts'
import type { TaskRecord } from '../src/shared/protocol.ts'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })

function connection(dir: string, request: typeof fetch): JiraConnectionService {
  const records = new Map<string, CredentialRecord>()
  const credentials: JiraCredentialStore = {
    resolve: async () => undefined,
    readRecord: async key => records.get(key),
    modifyRecord: async (key, mutate) => {
      const record = await mutate(records.get(key))
      if (record) records.set(key, record)
      return record
    },
    deleteRecord: async key => { records.delete(key) }
  }
  return new JiraConnectionService({ file: join(dir, 'jira.json'), credentials, request })
}

describe('Jira external sync integration', () => {
  it('imports and updates the issue body using the connected account without persisting a second token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jira-external-')); directories.push(dir)
    let description = 'Original requirement'
    const siteUrl = 'https://team.atlassian.net'
    let closed = false
    const transport = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      let value: unknown
      if (url.pathname.endsWith('/myself')) value = { accountId: 'acc-1', displayName: 'Alice' }
      else if (url.pathname.endsWith('/project/search')) value = { values: [{ id: '10', key: 'ENG', name: 'Engineering' }], isLast: true }
      else {
        const issue = { id: '1', key: 'ENG-1', fields: {
        summary: 'Fix login', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: description }] }] },
        project: { id: '10', key: 'ENG', name: 'Engineering' }, issuetype: { id: '1', name: 'Task' },
        status: closed ? { id: '2', name: 'Done', statusCategory: { key: 'done' } } : { id: '1', name: 'Open', statusCategory: { key: 'new' } },
        assignee: closed ? { accountId: 'acc-2', displayName: 'Bob' } : { accountId: 'acc-1', displayName: 'Alice' },
        created: '2026-01-01', updated: '2026-01-02'
        } }
        value = url.pathname.endsWith('/issue/ENG-1') ? issue : { issues: closed ? [] : [issue], isLast: true }
      }
      return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
    const jira = connection(dir, transport)
    const registry = createBuiltinProviders(config => jiraClientForExternal(config, jira, transport))
    const store = new TaskStore({ file: join(dir, 'tasks.json') })
    const configFile = join(dir, 'config.json')
    const service = new ExternalSyncService({ file: configFile, store, workspaceExists: id => id === 'ws', registry, jira })
    const fakeCredential = ['test', 'only', 'jira', 'value'].join('-')
    const config = { provider: 'jira', baseUrl: siteUrl, account: 'acc-1', authMode: 'token',
      credentials: { token: fakeCredential, email: 'alice@example.com' },
      mappings: [{ projectId: 'ENG', workspaceId: 'ws' }], itemTypes: ['issue'] }
    expect(await service.discoverProjects({ ...config, mappings: [] })).toEqual([{ id: 'ENG', name: 'Engineering' }])
    await service.configure(config)
    expect(await service.discoverAccount()).toEqual({ account: 'acc-1', name: 'Alice' })
    expect(await readFile(configFile, 'utf8')).not.toContain(fakeCredential)
    expect((await service.sync()).created).toBe(1)
    expect(store.snapshot().tasks[0]).toMatchObject({ description: 'Original requirement', external: { item: { id: 'ENG-1' } } })
    description = 'Updated requirement'
    expect((await service.sync()).updated).toBe(1)
    expect(store.snapshot().tasks[0]?.description).toBe('Updated requirement')
    closed = true
    expect((await service.sync()).updated).toBe(1)
    expect(store.snapshot().tasks[0]).toMatchObject({ status: 'backlog', external: { item: { status: 'Done', assignedTo: 'Bob', closed: true } } })
    await jira.connect({ siteUrl: 'https://other.atlassian.net', email: 'alice@example.com', token: 'test-token' })
    await expect(service.sync()).rejects.toThrow('External sync failed')
    expect(store.snapshot().tasks).toHaveLength(1)
    service.dispose()
  })

  it('removes credentials duplicated by early Jira builds when loading their config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jira-migrate-')); directories.push(dir)
    const file = join(dir, 'config.json')
    const oldCredential = ['legacy', 'value', '123'].join('-')
    await writeFile(file, JSON.stringify({ config: { id: 'old', provider: 'jira', baseUrl: 'https://team.atlassian.net', account: 'Alice', authMode: 'token',
      credentials: { token: oldCredential, email: 'alice@example.com' }, mappings: [{ projectId: 'ENG', workspaceId: 'ws' }], itemTypes: ['issue'] },
      links: { previous: 'task-1' }, ignored: ['ignored-key'] }))
    const store = new TaskStore({ file: join(dir, 'tasks.json') })
    const service = new ExternalSyncService({ file, store, workspaceExists: () => true, registry: createBuiltinProviders() })
    expect((await service.status()).config?.id).toBe('old')
    expect(await readFile(file, 'utf8')).not.toContain(oldCredential)
    expect(store.snapshot().externalSync?.old).toMatchObject({ links: { previous: 'task-1' }, ignored: ['ignored-key'] })
    service.dispose()
  })

  it('attaches a later import to the card that created the issue instead of making a duplicate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jira-linked-')); directories.push(dir)
    const store = new TaskStore({ file: join(dir, 'tasks.json') })
    await store.mutate('task-created', ledger => {
      const task = { id: 'local', title: 'Local title', description: 'Local body', prompt: '', workspaceId: 'ws',
        urgency: 'normal', status: 'todo', blocked: false, execution: { mode: 'claim' }, version: 1,
        createdAt: 1, updatedAt: 1, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' }, comments: [], executions: [],
        jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } } as TaskRecord
      ledger.tasks.push(task); return [task]
    })
    const item = { projectId: 'ENG', type: 'issue', id: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1',
      title: 'Remote title', description: 'Remote body', urgency: 'normal' as const, status: 'Open', priority: '', assignedTo: 'Alice', assignees: ['acc-1'], closed: false }
    const request = (async () => new Response(JSON.stringify({ accountId: 'acc-1', displayName: 'Alice' }))) as typeof fetch
    const service = new ExternalSyncService({ file: join(dir, 'config.json'), store, workspaceExists: () => true, registry: createBuiltinProviders(), jira: connection(dir, request),
      provider: () => ({ test: async () => {}, getAccount: async () => ({ account: 'acc-1' }), getItems: async () => [item] }) })
    await service.configure({ provider: 'jira', baseUrl: 'https://team.atlassian.net', account: 'acc-1', authMode: 'token',
      credentials: { email: 'alice@example.com', token: 'test-token' },
      mappings: [{ projectId: 'ENG', workspaceId: 'ws' }], itemTypes: ['issue'] })
    expect((await service.sync()).created).toBe(0)
    expect(store.snapshot().tasks).toHaveLength(1)
    expect(store.get('local')).toMatchObject({ title: 'Local title', description: 'Local body',
      external: { item: { id: 'ENG-1' }, conflicts: ['title', 'description'] } })
    service.dispose()
  })
})
