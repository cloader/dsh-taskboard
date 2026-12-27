import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { TaskStore } from '../src/host/store.ts'
import { archiveTasksForArchivedSession } from '../src/host/session-archive.ts'
import { isArchivedAccepted, type TaskRecord } from '../src/shared/protocol.ts'

function task(extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 't-base', title: 'T', description: '', prompt: '', workspaceId: 'ws', urgency: 'normal',
    status: 'in_review', blocked: false, execution: { mode: 'claim' }, version: 1,
    createdAt: 1, updatedAt: 1, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' },
    comments: [], executions: [], ...extra,
  } as TaskRecord
}

describe('session archive → task archive', () => {
  let dir: string
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'tb-session-archive-')) })
  afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

  async function setup(tasks: TaskRecord[]) {
    const store = new TaskStore({ file: join(dir, `ledger-${Math.random().toString(36).slice(2)}.json`) })
    await store.mutate('task-created', ledger => {
      ledger.tasks.push(...tasks.map(t => structuredClone(t)))
      return ledger.tasks
    })
    return store
  }

  it('archives only matching current-session tasks in eligible statuses and is idempotent', async () => {
    const session = { kind: 'agent' as const, sessionId: 'sess-1' }
    const store = await setup([
      task({ id: 't-review', createdBy: session }),
      task({ id: 't-team-review', createdBy: session, teamLink: { serverId: 'server', cardId: 'remote-card', attempt: 'attempt-1' } }),
      task({ id: 't-done', status: 'done', createdBy: session }),
      task({ id: 't-canceled', status: 'canceled', createdBy: session }),
      task({ id: 't-todo', status: 'todo', createdBy: session }),
      task({ id: 't-progress', status: 'in_progress', claimedBy: 'sess-1', createdBy: session }),
      task({ id: 't-other', createdBy: { kind: 'agent', sessionId: 'sess-2' } }),
      task({ id: 't-history', createdBy: { kind: 'agent', sessionId: 'sess-2' }, executions: [
        { id: 'e-1', trigger: 'manual', startedAt: 1, outcome: 'succeeded', sessionId: 'sess-1' },
        { id: 'e-2', trigger: 'manual', startedAt: 2, outcome: 'succeeded', sessionId: 'sess-2' },
      ] }),
      task({ id: 't-archived', status: 'archived', createdBy: session }),
      task({ id: 't-trashed', trashedAt: 1, createdBy: session }),
    ])
    await archiveTasksForArchivedSession('sess-1', { store, now: () => 5000 })
    const byId = (id: string) => store.get(id)!
    expect(byId('t-review').status).toBe('archived')
    expect(isArchivedAccepted(byId('t-review'))).toBe(true)
    expect(byId('t-review').updatedAt).toBe(5000)
    expect(byId('t-done').status).toBe('archived')
    expect(isArchivedAccepted(byId('t-done'))).toBe(true)
    expect(byId('t-canceled').status).toBe('archived')
    expect(isArchivedAccepted(byId('t-canceled'))).toBe(false)
    const untouched: Record<string, string> = {
      't-team-review': 'in_review', 't-todo': 'todo', 't-progress': 'in_progress', 't-other': 'in_review',
      't-history': 'in_review', 't-trashed': 'in_review',
    }
    for (const [id, status] of Object.entries(untouched)) expect(byId(id).status).toBe(status)
    expect(byId('t-archived').status).toBe('archived')
    expect(isArchivedAccepted(byId('t-archived'))).toBe(false)
    expect(byId('t-review').comments.filter(c => c.systemKey === 'sys.acceptedArchive')).toHaveLength(1)
    await archiveTasksForArchivedSession('sess-1', { store, now: () => 6000 })
    expect(byId('t-review').comments.filter(c => c.systemKey === 'sys.acceptedArchive')).toHaveLength(1)
    expect(byId('t-review').version).toBe(2)
  })

  it('writes back Jira for in_review tasks before archiving them as accepted', async () => {
    const accepted = vi.fn(async () => undefined)
    const store = await setup([
      task({ id: 't-jira', createdBy: { kind: 'agent', sessionId: 'sess-j' },
        jira: { key: 'ENG-1', url: 'https://team.atlassian.net/browse/ENG-1', createdAt: 1 } }),
    ])
    await archiveTasksForArchivedSession('sess-j', { store, now: () => 7000, onTaskAccepted: accepted })
    const saved = store.get('t-jira')!
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(saved.status).toBe('archived')
    expect(isArchivedAccepted(saved)).toBe(true)
    expect(saved.jiraAcceptance).toBeUndefined()
  })

  it('leaves an in_review task in place with a Jira warning when write-back fails', async () => {
    const errors: unknown[] = []
    const store = await setup([
      task({ id: 't-jira-fail', createdBy: { kind: 'agent', sessionId: 'sess-j' },
        jira: { key: 'ENG-2', url: 'https://team.atlassian.net/browse/ENG-2', createdAt: 1 } }),
    ])
    await archiveTasksForArchivedSession('sess-j', {
      store, now: () => 8000,
      onTaskAccepted: async () => 'transition failed after comment',
      onError: error => { errors.push(error) },
    })
    const saved = store.get('t-jira-fail')!
    expect(saved.status).toBe('in_review')
    expect(isArchivedAccepted(saved)).toBe(false)
    expect(saved.jiraAcceptance).toMatchObject({ error: 'transition failed after comment', target: 'archived' })
    expect(errors).toHaveLength(1)
  })
})
