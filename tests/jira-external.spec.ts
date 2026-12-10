import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExternalSyncService } from '../src/host/external-sync.ts'
import { createBuiltinProviders } from '../src/host/external-providers.ts'
import { TaskStore } from '../src/host/store.ts'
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
  const service = new ExternalSyncService({
    file: join(dir, 'connection.json'),
    store,
    workspaceExists: id => id === 'ws',
    registry: createBuiltinProviders(async () => fakeClient())
  })
  return { service, store }
}

const mapped = { ...draft, mappings: [{ projectId: 'ENG', workspaceId: 'ws' }] }

describe('Jira external sync connection', () => {
  it('saves site and API token like ZenTao and fills the account on save', async () => {
    const { service } = await fixture()
    await service.configure(mapped)
    const config = (await service.status()).config!
    expect(config).toMatchObject({ provider: 'jira', baseUrl: 'https://jira.internal.example', account: 'Alice', authMode: 'token' })
  })

  it('accepts a Server PAT without a username and username+password mode', async () => {
    const { service } = await fixture()
    await service.configure({ ...mapped, credentials: { email: '', token: 'pat' } })
    expect((await service.status()).config).toMatchObject({ authMode: 'token' })
    await service.configure({ ...mapped, authMode: 'password', credentials: { username: 'alice', password: 'pw' } })
    expect((await service.status()).config).toMatchObject({ authMode: 'password', account: 'Alice' })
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

  it('replaces a hand-typed login with the Jira display name', async () => {
    const { service, store } = await fixture()
    await service.configure({ ...mapped, account: 'hongjin.zhu' })
    expect((await service.status()).config).toMatchObject({ account: 'Alice' })
    expect(await service.sync()).toMatchObject({ created: 1 })
    expect(store.snapshot().tasks[0]!.external!.item.assignedTo).toBe('Alice')
  })

  it('rejects a password on Jira Cloud', async () => {
    const { service } = await fixture()
    await expect(service.configure({
      ...mapped, baseUrl: 'https://team.atlassian.net', authMode: 'password',
      credentials: { username: 'alice@example.com', password: 'pw' }
    })).rejects.toThrow('API token')
  })
})

