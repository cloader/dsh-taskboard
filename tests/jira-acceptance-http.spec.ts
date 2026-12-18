import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerTaskboardRoutes } from '../src/host/routes.ts'
import { TaskStore } from '../src/host/store.ts'
import type { TaskRecord } from '../src/shared/protocol.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

async function setup(callback: (task: TaskRecord, signal: AbortSignal) => Promise<string | undefined>) {
  const dir = await mkdtemp(join(tmpdir(), 'jira-acceptance-'))
  const file = join(dir, 'tasks.json')
  const store = new TaskStore({ file })
  await store.mutate('task-created', ledger => {
    const task = {
      id: 'task-1', title: 'Review work', description: '', prompt: '', workspaceId: 'ws',
      urgency: 'normal', status: 'in_review', blocked: false, execution: { mode: 'claim' },
      version: 1, createdAt: 1, updatedAt: 1, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' },
      comments: [], executions: [], jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 }
    } as TaskRecord
    const other = { ...structuredClone(task), id: 'other', jira: undefined }
    ledger.tasks.push(task, other)
    return [task, other]
  })
  let now = 1_000
  const routes: Array<{ kind: string; path: string; handler: (req: never, res: never) => void }> = []
  const ctx = { webServer: { register: (route: typeof routes[number]) => { routes.push(route); return () => {} } } }
  const dispose = registerTaskboardRoutes(ctx as never, {
    store, now: () => now, onTaskAccepted: callback,
    workspaces: { resolveByPath: async () => undefined, get: id => id === 'ws' ? { id: 'ws', path: '/ws', title: 'Workspace' } : undefined, list: () => [] }
  })
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const hit = routes.find(route => route.kind === 'exact' && route.path === pathname)
      ?? routes.find(route => route.kind === 'prefix' && pathname.startsWith(route.path))
    if (hit) hit.handler(req as never, res as never)
    else { res.statusCode = 404; res.end() }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  cleanups.push(async () => {
    dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${base}/dsh-taskboard/tasks/task-1/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    })
    return { status: res.status, body: await res.json() as { ok: boolean; error?: { message: string } } }
  }
  return { store, file, post, setTime: (value: number) => { now = value } }
}

describe('Jira acceptance transaction', () => {
  it('validates before writing and reserves the task across independent stores', async () => {
    let unblock!: () => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const wait = new Promise<void>(resolve => { unblock = resolve })
    const write = vi.fn(async () => { started(); await wait; return undefined })
    const { store, file, post } = await setup(write)
    expect((await post('move', { ifVersion: 0, status: 'done' })).status).toBe(409)
    expect(write).not.toHaveBeenCalled()
    const acceptance = post('move', { ifVersion: 1, status: 'done' })
    await entered
    expect(store.get('task-1')?.jiraAcceptance).toBeDefined()
    const otherStore = new TaskStore({ file })
    await expect(otherStore.mutate('task-updated', ledger => {
      ledger.tasks.find(task => task.id === 'task-1')!.title = 'Concurrent edit'
      return [ledger.tasks.find(task => task.id === 'task-1')!]
    })).rejects.toThrow('Jira acceptance is pending')
    await otherStore.mutate('task-updated', ledger => {
      ledger.tasks.find(task => task.id === 'other')!.title = 'Independent edit'
      return [ledger.tasks.find(task => task.id === 'other')!]
    })
    expect((await post('move', { ifVersion: 2, status: 'done' })).status).toBe(400)
    expect(write).toHaveBeenCalledTimes(1)
    unblock()
    expect((await acceptance).status).toBe(200)
    expect(store.get('task-1')).toMatchObject({ status: 'done', version: 3 })
    expect(store.get('task-1')?.jiraAcceptance).toBeUndefined()
    expect(store.get('other')?.title).toBe('Independent edit')
  })

  it('keeps an uncertain failure across restart until a person checks Jira', async () => {
    const { store, file, post } = await setup(async () => 'transition failed after comment')
    const result = await post('move', { ifVersion: 1, status: 'done' })
    expect(result.body.error?.message).toContain('Check Jira')
    const restored = new TaskStore({ file })
    await restored.load()
    expect(restored.get('task-1')).toMatchObject({ status: 'in_review', jiraAcceptance: { error: 'transition failed after comment' } })
    const version = store.get('task-1')!.version
    expect((await post('jira-acceptance-reset', { ifVersion: version })).status).toBe(400)
    expect((await post('jira-acceptance-reset', { ifVersion: version, confirmCheckedJira: true })).status).toBe(200)
    expect(store.get('task-1')?.jiraAcceptance).toBeUndefined()
  })

  it('prevents early recovery while a write may still be running', async () => {
    const { store, post, setTime } = await setup(async () => undefined)
    await store.mutate('task-updated', ledger => {
      const task = ledger.tasks[0]!
      task.jiraAcceptance = { id: 'orphan', startedAt: 1_000 }
      task.version++
      return [task]
    })
    expect((await post('jira-acceptance-reset', { ifVersion: 2, confirmCheckedJira: true })).status).toBe(400)
    setTime(62_000)
    expect((await post('jira-acceptance-reset', { ifVersion: 2, confirmCheckedJira: true })).status).toBe(200)
  })

  it('lets a person confirm that Jira already handled an uncertain write without sending it again', async () => {
    const write = vi.fn(async () => 'Jira response was lost')
    const { store, post } = await setup(write)
    await post('move', { ifVersion: 1, status: 'done' })
    const version = store.get('task-1')!.version
    expect((await post('jira-acceptance-confirm', { ifVersion: version, confirmCheckedJira: true })).status).toBe(200)
    expect(store.get('task-1')).toMatchObject({ status: 'done' })
    expect(store.get('task-1')?.jiraAcceptance).toBeUndefined()
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('rejects a direct HTTP move from in_review to archived', async () => {
    const write = vi.fn(async () => undefined)
    const { store, post } = await setup(write)
    const res = await post('move', { ifVersion: 1, status: 'archived' })
    expect(res.status).toBe(400)
    expect(res.body.error?.message).toContain('session archive flow')
    expect(store.get('task-1')?.status).toBe('in_review')
    expect(write).not.toHaveBeenCalled()
  })

  it('lets a person confirm an uncertain archive write to archived', async () => {
    const { store, post } = await setup(async () => undefined)
    await store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === 'task-1')!
      task.jiraAcceptance = { id: 'res-archive', startedAt: 1, error: 'response lost', target: 'archived' }
      task.version += 1
      return [task]
    })
    const version = store.get('task-1')!.version
    const confirm = await post('jira-acceptance-confirm', { ifVersion: version, confirmCheckedJira: true })
    expect(confirm.status).toBe(200)
    expect(store.get('task-1')).toMatchObject({ status: 'archived' })
    expect(store.get('task-1')?.comments.some(c => c.systemKey === 'sys.acceptedArchive')).toBe(true)
  })

  it('retains an issue-creation error without a key after the ledger reloads', async () => {
    const { store, file } = await setup(async () => undefined)
    await store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(item => item.id === 'other')!
      task.jira = { key: '', url: '', createdAt: 1, error: 'Creation not confirmed', errorAt: 2 }
      task.version++
      return [task]
    })
    const restored = new TaskStore({ file })
    await restored.load()
    expect(restored.get('other')?.jira?.error).toBe('Creation not confirmed')
  })
})
