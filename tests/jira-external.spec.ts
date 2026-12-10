import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExternalSyncService } from '../src/host/external-sync.ts'
import { createBuiltinProviders } from '../src/host/external-providers.ts'
import { TaskStore } from '../src/host/store.ts'
import { JiraConnectionService } from '../src/host/jira-connection.ts'
import { onCardAccepted, type JiraOrchestrationDeps } from '../src/host/jira-orchestration.ts'
import type { CredentialRecord, JiraCredentialStore } from '../src/host/jira-credentials.ts'
import type { JiraClient } from '../src/host/jira-client.ts'
import type { JiraIssue, JiraProject, JiraUser } from '../src/shared/jira.ts'

const project: JiraProject = { id: '1', key: 'ENG', name: 'Engineering' }
const viewer: JiraUser = { accountId: 'u1', displayName: 'Alice', email: 'alice@example.com' }
const issue: JiraIssue = {
  id: '10001', key: 'ENG-1', title: 'Fix login', description: 'Steps',
  url: 'https://jira.internal.example/browse/ENG-1', project,
  issueType: { id: '1', name: 'Task' }, status: { id: '1', name: 'To Do', categoryKey: 'new' },
  labels: [], assignee: viewer, priority: { id: '2', name: 'High' },
  createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-02T00:00:00.000Z'
}

function fakeClient(): JiraClient {
  return {
    siteUrl: 'https://jira.internal.example',
    myself: async () => viewer,
    listProjects: async () => [project],
    searchIssues: async () => [issue],
    getIssue: async () => issue
  } as unknown as JiraClient
}

const draft = {
  provider: 'jira', baseUrl: 'https://jira.internal.example', account: '',
  authMode: 'token',
  credentials: { email: 'alice@example.com', token: 'private-token' } as Record<string, string>,
  settings: {}, itemTypes: ['issue'], since: '', intervalMinutes: 0,
  importStatus: 'backlog' as const, mappings: [] as Array<{ projectId: string; workspaceId: string }>
}

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true }))) })

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'taskboard-jira-external-'))
  directories.push(dir)
  const store = new TaskStore({ file: join(dir, 'tasks.json') })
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
  const calls: string[] = []
  const request = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname
    calls.push(path)
    if (path.endsWith('/myself')) return new Response(JSON.stringify(viewer))
    if (path.endsWith('/comment')) return new Response(JSON.stringify({ id: 'comment-1' }))
    throw new Error(`unexpected Jira request: ${path}`)
  }) as typeof fetch
  const jira = new JiraConnectionService({ file: join(dir, 'jira.json'), credentials, request })
  const configFile = join(dir, 'connection.json')
  const newService = () => new ExternalSyncService({
    file: configFile,
    store,
    workspaceExists: id => id === 'ws',
    registry: createBuiltinProviders(async () => fakeClient()),
    jira
  })
  return { service: newService(), newService, store, jira, configFile, records, calls }
}

const mapped = { ...draft, mappings: [{ projectId: 'ENG', workspaceId: 'ws' }] }

describe('Jira external sync connection', () => {
  it('saves site and API token like ZenTao and fills the account on save', async () => {
    const { service } = await fixture()
    await service.configure(mapped)
    const config = (await service.status()).config!
    expect(config).toMatchObject({ provider: 'jira', baseUrl: 'https://jira.internal.example', account: 'u1', authMode: 'token' })
  })

  it('accepts a Server PAT without a username and username+password mode', async () => {
    const { service } = await fixture()
    await service.configure({ ...mapped, credentials: { email: '', token: 'pat' } })
    expect((await service.status()).config).toMatchObject({ authMode: 'token' })
    await service.configure({ ...mapped, authMode: 'password', credentials: { username: 'alice', password: 'pw' } })
    expect((await service.status()).config).toMatchObject({ authMode: 'password', account: 'u1' })
  })

  it('discovers projects from the typed form and imports assigned issues', async () => {
    const { service, store } = await fixture()
    expect(await service.discoverProjects(draft)).toEqual([{ id: 'ENG', name: 'Engineering' }])
    await service.configure(mapped)
    expect(await service.sync()).toMatchObject({ created: 1 })
    expect(store.snapshot().tasks[0]).toMatchObject({
      title: 'Fix login', workspaceId: 'ws', status: 'backlog', urgency: 'urgent',
      external: { provider: 'jira', providerName: 'Jira', item: { id: 'ENG-1', type: 'issue', assignedTo: 'Alice' } }
    })
  })

  it('replaces a hand-typed login with the stable Jira account ID', async () => {
    const { service, store } = await fixture()
    await service.configure({ ...mapped, account: 'hongjin.zhu' })
    expect((await service.status()).config).toMatchObject({ account: 'u1' })
    expect(await service.sync()).toMatchObject({ created: 1 })
    expect(store.snapshot().tasks[0]!.external!.item.assignedTo).toBe('Alice')
  })

  it('keeps one credential and reuses the connection after a blank-account save and restart', async () => {
    const { service, newService, store, configFile, records } = await fixture()
    await service.configure(mapped)
    const first = await service.status()
    const firstId = first.config!.id
    expect(first.credentialPresent.token).toBe(true)
    expect(await readFile(configFile, 'utf8')).not.toContain(draft.credentials.token)
    expect(records.size).toBe(1)
    expect((await service.sync()).created).toBe(1)
    await service.configure({ ...mapped, account: '', credentials: { email: 'alice@example.com' } })
    expect((await service.status()).config!.id).toBe(firstId)
    expect((await service.sync()).created).toBe(0)
    expect(store.snapshot().tasks).toHaveLength(1)
    service.dispose()
    const restarted = newService()
    expect((await restarted.status()).credentialPresent.token).toBe(true)
    expect((await restarted.sync()).created).toBe(0)
    expect(store.snapshot().tasks).toHaveLength(1)
    restarted.dispose()
  })

  it('reuses a matching Jira connection created in connection management', async () => {
    const { service, jira, records } = await fixture()
    await jira.connect({ siteUrl: draft.baseUrl, email: 'alice@example.com', token: 'separate-panel-token' })
    const withoutSecret = { ...mapped, credentials: { email: 'alice@example.com' } }
    expect(await service.discoverProjects(withoutSecret)).toEqual([{ id: 'ENG', name: 'Engineering' }])
    await service.configure(withoutSecret)
    expect((await service.status()).credentialPresent.token).toBe(true)
    expect(records.size).toBe(1)
  })

  it('does not reuse a saved secret when the login changes', async () => {
    const { service } = await fixture()
    await service.configure(mapped)
    await expect(service.configure({ ...mapped, credentials: { email: 'other@example.com' } })).rejects.toThrow('enter credentials')
    expect((await service.status()).config?.account).toBe('u1')
  })

  it('uses the saved import connection to report acceptance of an imported card', async () => {
    const { service, store, jira, calls } = await fixture()
    await service.configure(mapped)
    expect((await service.sync()).created).toBe(1)
    const task = store.snapshot().tasks[0]!
    const deps = { read: () => task, client: () => jira.client(), transitions: () => ({}) } as unknown as JiraOrchestrationDeps
    expect(await onCardAccepted(deps, task.id)).toBeUndefined()
    expect(calls.some(path => path.endsWith('/issue/ENG-1/comment'))).toBe(true)
  })

  it('rejects a password on Jira Cloud', async () => {
    const { service } = await fixture()
    await expect(service.configure({
      ...mapped, baseUrl: 'https://team.atlassian.net', authMode: 'password',
      credentials: { username: 'alice@example.com', password: 'pw' }
    })).rejects.toThrow('API token')
  })
})

