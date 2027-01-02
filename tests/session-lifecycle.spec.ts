import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OwnedSessionHandles, deletionSessionIds, detachDeletedSessions } from '../src/host/session-lifecycle.ts'
import { TaskStore } from '../src/host/store.ts'
import { taskAssociatedSessionIds, taskSessionId, validateImportedTask, type TaskRecord } from '../src/shared/protocol.ts'
import type { AgentsFace } from '../src/host/execution.ts'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
function handle(id: string, borrowed = false) {
  return { agent: { id, inject() {}, followup() {}, async whenIdle() {} }, dispose: vi.fn(async () => {}), borrowed }
}
function task(extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 't-base', title: 'T', description: '', prompt: '', workspaceId: 'ws', urgency: 'normal',
    status: 'in_review', blocked: false, execution: { mode: 'claim' }, version: 1,
    createdAt: 1, updatedAt: 1, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' },
    comments: [], executions: [], ...extra,
  }
}
async function setup(...tasks: TaskRecord[]) {
  const dir = await mkdtemp(join(tmpdir(), 'tb-delete-')); dirs.push(dir)
  const file = join(dir, 'ledger.json')
  const store = new TaskStore({ file })
  await store.mutate('task-created', ledger => { ledger.tasks.push(...tasks); return tasks })
  return { store, file }
}

describe('DSH deletion ownership', () => {
  it('releases only owned handles, including previously settled sessions, idempotently', async () => {
    const owners = new OwnedSessionHandles()
    const a = handle('a'), b = handle('b', true), c = handle('c')
    const ah = await owners.start('a', async () => a)
    await owners.start('b', async () => b); await owners.start('c', async () => c)
    await Promise.all([owners.release(['a', 'a', 'b', 'missing']), ah.dispose()])
    expect(a.dispose).toHaveBeenCalledTimes(1)
    expect(b.dispose).not.toHaveBeenCalled()
    expect(c.dispose).not.toHaveBeenCalled()
    await owners.release(['a', 'c'])
    expect(a.dispose).toHaveBeenCalledTimes(1)
    expect(c.dispose).toHaveBeenCalledTimes(1)
  })

  it('waits for in-flight acquisition before release and refuses another acquisition while stopping', async () => {
    const owners = new OwnedSessionHandles()
    const a = handle('a')
    let resolve!: (h: Awaited<ReturnType<AgentsFace['create']>>) => void
    const gate = new Promise<Awaited<ReturnType<AgentsFace['create']>>>(done => { resolve = done })
    const pending = owners.start('a', () => gate)
    const stopping = owners.release(['a'])
    expect(owners.isStopping('a')).toBe(true)
    await expect(owners.start('a', async () => a)).rejects.toThrow('stopping')
    resolve(a); await pending; await stopping
    expect(a.dispose).toHaveBeenCalledOnce()
    expect(owners.isStopping('a')).toBe(false)
  })

  it('does not prevent releases of other sessions if one disposal fails', async () => {
    const owners = new OwnedSessionHandles()
    const a = handle('a'), b = handle('b')
    a.dispose.mockRejectedValueOnce(new Error('busy'))
    await owners.start('a', async () => a); await owners.start('b', async () => b)
    await expect(owners.release(['a', 'b'])).rejects.toThrow('release failed')
    expect(b.dispose).toHaveBeenCalledOnce()
    await owners.release(['a'])
    expect(a.dispose).toHaveBeenCalledTimes(2)
  })

  it('recognizes alpha.2 arrays and leaves legacy archive-only events unchanged', () => {
    expect(deletionSessionIds({ sessionId: 'old' })).toEqual([])
    expect(deletionSessionIds({ sessionIds: ['a', '', 'a', 'b', 12] })).toEqual(['a', 'b'])
    expect(deletionSessionIds(undefined)).toEqual([])
  })
})

describe('confirmed deleted session references', () => {
  it('preserves review, execution evidence, agent comments and worktree; hides navigation, reuse and archived-links', async () => {
    const a = task({ createdBy: { kind: 'agent', sessionId: 'session-a' },
      execution: { mode: 'scheduled', cron: '* * * * *', autoReuseSessionId: 'session-a', autoReuseSessionKey: 'key', reuseSessionId: 'session-a' },
      executions: [{ id: 'e-1', trigger: 'scheduled', outcome: 'succeeded', sessionId: 'session-a', branch: 'task/a', worktreePath: '/fixture/worktree' }],
      comments: [{ id: 'comment', body: 'Evidence', threadId: 'session-a', createdAt: 1, version: 1 }],
    })
    const { store, file } = await setup(a)
    await detachDeletedSessions(store, ['session-a'], () => 10)
    const saved = store.get(a.id)!
    expect(saved.status).toBe('in_review')
    expect(saved.executions).toEqual(a.executions)
    expect(saved.comments).toEqual(a.comments)
    expect(saved.deletedSessionIds).toEqual(['session-a'])
    expect(saved.execution).toEqual({ mode: 'scheduled', cron: '* * * * *' })
    expect(taskSessionId(saved)).toBeUndefined()
    expect(taskAssociatedSessionIds(saved)).toEqual([])
    expect(validateImportedTask(saved, 11)).toMatchObject({ ok: true, task: { deletedSessionIds: ['session-a'] } })
    const reopened = new TaskStore({ file }); await reopened.load()
    expect(taskSessionId(reopened.get(a.id)!)).toBeUndefined()
    const rev = store.snapshot().revision
    await detachDeletedSessions(store, ['session-a'], () => 20)
    expect(store.snapshot().revision).toBe(rev)
  })

  it('cancels only deleted running sessions and releases their specific claims; preserves unrelated and non-current history', async () => {
    const a = task({ status: 'in_progress', claimedBy: 'session-a', claimedAt: 2,
      executions: [{ id: 'e-1', trigger: 'manual', outcome: 'running', sessionId: 'session-a' }] })
    const b = task({ id: 't-other', status: 'in_progress', claimedBy: 'session-b',
      executions: [
        { id: 'e-2', trigger: 'manual', outcome: 'succeeded', sessionId: 'session-a' },
        { id: 'e-3', trigger: 'manual', outcome: 'running', sessionId: 'session-b' },
      ] })
    const c = task({ id: 't-unrelated', createdBy: { kind: 'agent', sessionId: 'session-c' } })
    const { store } = await setup(a,b,c)
    await detachDeletedSessions(store, ['session-a'], () => 5)
    expect(store.get(a.id)).toMatchObject({ status: 'todo', executions: [{ outcome: 'cancelled', endedAt: 5 }] })
    expect(store.get(a.id)!.claimedBy).toBeUndefined()
    expect(store.get(b.id)).toMatchObject({ status: 'in_progress', claimedBy: 'session-b', deletedSessionIds: ['session-a'] })
    expect(taskSessionId(store.get(b.id)!)).toBe('session-b')
    expect(taskAssociatedSessionIds(store.get(b.id)!)).toEqual(['session-b'])
    expect(store.get(c.id)).toEqual(c)
  })

  it('keeps an unrelated explicit Jira reservation intact and does not auto-accept when its linked session is deleted', async () => {
    const a = task({ jiraAcceptance: { id: 'reservation', startedAt: 1, target: 'done' },
      createdBy: { kind: 'agent', sessionId: 'session-a' } })
    const b = task({ id: 't-other', createdBy: { kind: 'agent', sessionId: 'session-a' } })
    const { store } = await setup(a,b)
    await detachDeletedSessions(store, ['session-a'], () => 5)
    expect(store.get(a.id)).toMatchObject({ status: 'in_review', jiraAcceptance: a.jiraAcceptance, deletedSessionIds: ['session-a'] })
    expect(taskSessionId(store.get(a.id)!)).toBeUndefined()
    expect(taskSessionId(store.get(b.id)!)).toBeUndefined()
  })
})
