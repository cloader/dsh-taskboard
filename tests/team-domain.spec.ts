import { describe, expect, it } from 'vitest'
import { changeTask, freezeMember, visibleTasks } from '../src/host/team-domain.ts'
import type { TeamCommand, TeamTask } from '../src/shared/team.ts'

const members = ['alice', 'bob']
const create: TeamCommand = { op: 'publish', title: 'A', projectKey: 'test', space: 'shared', checklist: ['evidence'] }

function board(options: Partial<TeamCommand> = {}) {
  const tasks: TeamTask[] = []
  const task = changeTask(tasks, { ...create, ...options }, 'leader', members, 100)
  function act(actor: string, op: string, fields: Partial<TeamCommand> = {}) {
    const command = { id: task.id, version: task.version, claimId: task.claimId, op, ...fields }
    return changeTask(tasks, command, actor, members, 200)
  }
  const lead = (op: string, fields?: Partial<TeamCommand>) => act('leader', op, fields)
  const owner = (op: string, fields?: Partial<TeamCommand>) => act('alice', op, fields)
  function start() {
    owner('claim')
    owner('start', { runId: 'r' })
  }
  function finish(outcome = 'succeeded', report = 'tested') {
    start()
    owner('progress', { runId: 'r', sequence: 1, outcome, report })
  }
  return { tasks, task, act, lead, owner, start, finish }
}

describe('team spaces and claims', () => {
  it('only lets leaders create and publish, and scopes lookup before checking version', () => {
    const tasks: TeamTask[] = []
    expect(() => changeTask(tasks, create, 'alice', members, 100)).toThrow('forbidden')
    const draft = changeTask(tasks, { ...create, op: 'draft', space: 'alice' }, 'leader', members, 100)
    expect(visibleTasks(tasks, 'alice')).toEqual([])
    expect(visibleTasks(tasks, 'leader')).toEqual([draft])
    changeTask(tasks, { op: 'publish', id: draft.id, version: draft.version }, 'leader', members, 101)
    expect(draft.assignee).toBe('alice')
    expect(visibleTasks(tasks, 'alice')).toEqual([draft])
    expect(visibleTasks(tasks, 'bob')).toEqual([])
    expect(() => changeTask(tasks, { op: 'claim', id: draft.id, version: 0 }, 'bob', members, 102)).toThrow('not_found')
    expect(visibleTasks(tasks, '')).toEqual([])
  })

  it('keeps private tasks assigned to their owner and validates membership and project keys', () => {
    expect(() => board({ space: 'alice', member: 'bob' })).toThrow('invalid_space')
    expect(() => board({ space: 'former' })).toThrow('invalid_member')
    expect(() => board({ projectKey: '../private' })).toThrow('invalid_project')
    expect(() => board({ title: '  ' })).toThrow('invalid_text')
    const { task, lead, owner, act } = board({ member: 'bob', urgency: 'urgent', prompt: 'run' })
    expect(task).toMatchObject({ urgency: 'urgent', prompt: 'run' })
    expect(() => owner('claim', { member: 'bob' })).toThrow('forbidden')
    expect(() => act('former', 'claim')).toThrow('forbidden')
    lead('assign')
    owner('claim')
    expect(task.holder).toBe('alice')
  })

  it('allows one winner per version and rejects stale and missing versions without changing state', () => {
    const { task, act, owner, lead } = board()
    const version = task.version
    owner('claim')
    const snapshot = structuredClone(task)
    expect(() => act('bob', 'claim', { version })).toThrow('conflict')
    expect(() => act('bob', 'claim')).toThrow('invalid_status')
    expect(() => lead('assign', { member: 'bob' })).toThrow('invalid_status')
    expect(() => owner('comment', { text: 'no', version: undefined })).toThrow('conflict')
    expect(task).toEqual(snapshot)
  })

  it('limits detail writes to the holder and leader, and validates the complete request', () => {
    const { task, owner, lead, act } = board()
    owner('claim')
    expect(() => act('bob', 'comment', { text: 'bad' })).toThrow('forbidden')
    expect(() => owner('check', { index: -1, checked: true })).toThrow('invalid_check')
    expect(() => owner('check', { index: 0, checked: true, text: 'x'.repeat(4001) })).toThrow('invalid_text')
    expect(task.checklist[0]?.checked).toBe(false)
    owner('check', { index: 0, checked: true, text: 'verified' })
    lead('comment', { text: 'thanks' })
    expect(task.checklist[0]?.checked).toBe(true)
    expect(task.comments).toEqual(['alice: verified', 'leader: thanks'])
  })
})

describe('team execution and review', () => {
  it('deduplicates retries, fences claims, rejects sequence gaps and preserves terminal reports', () => {
    const { task, owner, act, start } = board()
    start()
    const receipt = { runId: 'r', sequence: 1, outcome: 'running', blocked: true, waiting: true, reason: 'approval', version: task.version }
    owner('start', { runId: 'r', version: task.version - 1 })
    expect(() => owner('start', { runId: 'other' })).toThrow('invalid_run')
    expect(() => act('bob', 'progress', receipt)).toThrow('invalid_claim')
    expect(() => owner('progress', { ...receipt, claimId: 'old' })).toThrow('invalid_claim')
    expect(() => owner('progress', { ...receipt, runId: 'old' })).toThrow('invalid_run')
    expect(() => owner('progress', { ...receipt, sequence: 2 })).toThrow('invalid_sequence')
    expect(() => owner('progress', { ...receipt, version: 0 })).toThrow('conflict')
    owner('progress', receipt)
    expect(task).toMatchObject({ blocked: true, waiting: true, reason: 'approval' })
    owner('progress', { runId: 'r', sequence: 2, outcome: 'succeeded', report: 'done' })
    const snapshot = structuredClone(task)
    expect(() => owner('progress', receipt)).toThrow('receipt_conflict')
    owner('progress', { runId: 'r', sequence: 2, outcome: 'succeeded', report: 'done', version: receipt.version })
    expect(() => owner('progress', { runId: 'r', sequence: 3, outcome: 'running' })).toThrow('run_ended')
    expect(task).toEqual(snapshot)
    expect(task.runs).toHaveLength(1)
  })

  it('requires the current settled report and an explicit leader decision even with failed output', () => {
    const { task, owner, lead, finish } = board()
    expect(() => owner('submit')).toThrow()
    finish('failed', 'tests failed')
    expect(task.status).toBe('in_progress')
    owner('submit')
    expect(task).toMatchObject({ status: 'in_review', reviewId: 'r', submittedAt: 200 })
    expect(task.holder).toBeUndefined()
    expect(task.claimId).toBeUndefined()
    expect(() => owner('accept')).toThrow('forbidden')
    expect(() => lead('return', { target: 'original' })).toThrow('invalid_text')
    lead('return', { target: 'original', reason: 'fix tests' })
    expect(task.status).toBe('in_progress')
    expect(task.claimId).not.toBe(task.runs[0]?.claimId)
    expect(() => owner('submit')).toThrow('report_required')
    expect(() => owner('start', { runId: 'r' })).toThrow('invalid_run')
    owner('start', { runId: 'r2' })
    expect(() => owner('submit')).toThrow('report_required')
    owner('progress', { runId: 'r2', sequence: 1, outcome: 'succeeded', report: 'fixed' })
    owner('submit')
    lead('accept')
    expect(task.status).toBe('done')
    expect(task.reviewId).toBe('r2')
    expect(task.runs.map(r => r.report)).toEqual(['tests failed', 'fixed'])
    lead('reopen')
    expect(task.status).toBe('todo')
    expect(task.reviewId).toBeUndefined()
  })

  it('rejects a blank delivery and permits release only after settlement', () => {
    const { task, owner, lead, act, start } = board()
    start()
    for (const op of ['cancel', 'delete', 'release']) expect(() => lead(op)).toThrow('stop_required')
    owner('progress', { runId: 'r', sequence: 1, outcome: 'cancelled', report: '  ' })
    expect(() => owner('submit')).toThrow('report_required')
    owner('release')
    act('bob', 'claim')
    expect(task.holder).toBe('bob')
  })

  it('returns shared work to the pool and fences the previous holder', () => {
    const { task, owner, lead, act, finish } = board({ member: 'alice' })
    finish()
    const old = task.claimId
    owner('submit')
    lead('return', { target: 'pool', reason: 'redo' })
    expect(task.assignee).toBeUndefined()
    act('bob', 'claim')
    expect(() => owner('progress', { claimId: old, runId: 'r', sequence: 2 })).toThrow('invalid_claim')
  })
})

describe('stop verification and history', () => {
  it('freezes after launch uncertainty until the leader verifies stop', () => {
    const { task, owner, lead, act } = board()
    owner('claim')
    owner('freeze')
    for (const op of ['delete', 'release', 'cancel', 'claim', 'submit']) expect(() => lead(op)).toThrow('frozen')
    expect(() => owner('verifyStop')).toThrow('forbidden')
    lead('verifyStop')
    act('bob', 'claim')
    expect(task.holder).toBe('bob')
  })

  it('seals private work and frees only shared work on verified revocation', () => {
    const { tasks, task, start } = board()
    start()
    const personal = changeTask(tasks, { ...create, space: 'alice' }, 'leader', members, 100)
    const other = changeTask(tasks, { ...create, space: 'bob' }, 'leader', members, 100)
    freezeMember(tasks, 'alice')
    freezeMember(tasks, 'alice')
    expect(other.version).toBe(1)
    expect(personal.version).toBe(2)
    expect(() => changeTask(tasks, { id: task.id, op: 'progress', version: task.version }, 'alice', ['bob'], 101)).toThrow('forbidden')
    for (const item of [task, personal]) {
      changeTask(tasks, { op: 'verifyStop', id: item.id, version: item.version }, 'leader', ['bob'], 103)
    }
    expect(task.status).toBe('todo')
    expect(task.runs[0]?.outcome).toBe('running')
    expect(() => changeTask(tasks, { op: 'claim', id: personal.id, version: personal.version }, 'alice', ['bob'], 104)).toThrow('forbidden')
    expect(() => changeTask(tasks, { op: 'publish', id: personal.id, version: personal.version }, 'leader', ['bob'], 104)).toThrow('sealed')
  })

  it('preserves deleted records while hiding them and makes archives immutable', () => {
    const { tasks, task, lead } = board()
    lead('cancel')
    lead('reopen')
    lead('delete')
    expect(tasks).toHaveLength(1)
    expect(task.deleted).toBe(true)
    expect(visibleTasks(tasks, 'leader')).toEqual([])
    expect(() => lead('cancel')).toThrow('not_found')
    const archived = board()
    archived.lead('cancel')
    archived.lead('archive')
    expect(() => archived.lead('reopen')).toThrow('read_only')
    expect(() => archived.lead('delete')).toThrow('read_only')
  })
})
