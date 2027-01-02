/**
 * P3 tests: the execution service (fresh in-project session with the pinned
 * model, prompt submission, settlement incl. turn errors) and the cron
 * scheduler (due → advance → run; missed windows skip).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ExecutionService, type AgentsFace, type EventsFace } from '../src/host/execution.ts'
import { workspaceFace } from '../src/host/tools.ts'
import { waitFor } from './wait-for.ts'
import { SchedulerService } from '../src/host/scheduler.ts'
import { ExternalSyncService } from '../src/host/external-sync.ts'
import { TaskStore } from '../src/host/store.ts'
import { normalizeExecution, type TaskRecord } from '../src/shared/protocol.ts'

let dir: string
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'tb-exec-')) })
afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

/** A task fixture. */
function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 't-run',
    title: 'Run me',
    description: '',
    prompt: 'DO THE THING',
    workspaceId: 'ws-a',
    urgency: 'normal',
    status: 'todo',
    blocked: false,
    execution: { mode: 'claim' },
    version: 1,
    createdAt: 0,
    updatedAt: 0,
    createdBy: { kind: 'user' },
    updatedBy: { kind: 'user' },
    comments: [],
    executions: [],
    ...overrides,
  }
}

/** Build a store holding the given tasks. */
async function storeWith(...tasks: TaskRecord[]): Promise<TaskStore> {
  const store = new TaskStore({ file: join(dir, `led-${Math.random().toString(36).slice(2)}.json`) })
  await store.mutate('task-created', ledger => {
    ledger.tasks.push(...tasks)
    return [...tasks]
  })
  return store
}

// Shared mutable flag for the fail-path test.
const fakeAgentsState = { failNext: false }

/** Capturing agents fake: records create options, injected + followup messages, disposals. */
function fakeAgents(): AgentsFace & {
  created: Array<{ sessionId: string; cwd?: string; agentPreset?: string; setup?: unknown; agentOptions?: { provider?: string; model?: string; reasoningEffort?: string } }>
  followups: unknown[]
  injects: unknown[]
  idle: (sessionId?: string) => void
  disposedSessions: string[]
} {
  const created: Array<{ sessionId: string; cwd?: string; agentPreset?: string; setup?: unknown; agentOptions?: { provider?: string; model?: string; reasoningEffort?: string } }> = []
  const followups: unknown[] = []
  const injects: unknown[] = []
  const disposedSessions: string[] = []
  const idles = new Map<string, () => void>()
  const svc = {
    created,
    followups,
    injects,
    disposedSessions,
    idle: (sessionId?: string) => {
      if (sessionId !== undefined) idles.get(sessionId)?.()
      else for (const resolve of idles.values()) resolve()
    },
    async create(options: { sessionId: string; meta?: { cwd?: string; agentPreset?: string }; setup?: (agentCtx: unknown) => Promise<void> | void; agentOptions?: { provider?: string; model?: string; reasoningEffort?: string } }) {
      if (fakeAgentsState.failNext) {
        fakeAgentsState.failNext = false
        throw new Error('provider has no adapter')
      }
      created.push({ sessionId: options.sessionId, cwd: options.meta?.cwd, agentPreset: options.meta?.agentPreset, setup: options.setup, agentOptions: options.agentOptions })
      return {
        agent: {
          id: options.sessionId,
          followup: (message: unknown) => { followups.push(message) },
          inject: (message: unknown) => { injects.push(message) },
          whenIdle: () => new Promise<void>(resolve => { idles.set(options.sessionId, resolve) }),
        },
        dispose: async () => { disposedSessions.push(options.sessionId) },
      }
    },
  } as never
  return svc as AgentsFace & { created: typeof created; followups: typeof followups; injects: typeof injects; idle: (sessionId?: string) => void; disposedSessions: string[] }
}

/** Event-bus fake with manual dispatch. */
function fakeEvents(): EventsFace & { dispatch(sessionId: string, event: { type: string; data?: unknown }): void } {
  const listeners: Array<(sessionId: string, event: { type: string; data?: unknown }) => void> = []
  return {
    onSessionEvent: (listener) => {
      listeners.push(listener)
      return () => { const i = listeners.indexOf(listener); if (i >= 0) listeners.splice(i, 1) }
    },
    dispatch: (sessionId, event) => { for (const l of [...listeners]) l(sessionId, event) },
  }
}

const workspaces = {
  get: (id: string) => (id === 'ws-a' ? { id: 'ws-a', path: '/proj/a' } : undefined),
  attach: async () => {},
}

describe('ExecutionService', () => {
  it.each(['manual', 'scheduled', 'comment'] as const)('uses the DSH 0.4 main directory for %s session history (#140)', async trigger => {
    const project = { id: 'ws-a', title: 'A', defaultEnvironmentId: 'env-a' }
    const face = workspaceFace({
      get: () => project,
      list: () => [project],
      environments: { mainDirectory: (id: string) => id === 'env-a' ? dir : undefined },
    } as never)
    expect(face.list()).toEqual([{ id: project.id, title: project.title, path: dir }])
    const store = await storeWith(task({ status: trigger === 'comment' ? 'in_review' : 'todo', isolation: 'none' }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces: { ...workspaces, get: face.get }, events: fakeEvents(), now: Date.now })
    try {
      expect(await svc.run('t-run', trigger)).toMatchObject({ ok: true })
      expect(agents.created[0]?.cwd).toBe(dir)
      agents.idle()
      await waitFor(() => store.get('t-run')?.executions[0]?.outcome === 'succeeded')
    } finally { svc.dispose() }
  })

  it.each([undefined, '', '   ', 'relative'])('rejects workspace path %j before claiming or starting a session (#140)', async path => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const before = store.get('t-run')
    const agents = fakeAgents()
    const git = fakeGit({})
    const svc = new ExecutionService({
      store, agents, git, events: fakeEvents(), now: Date.now,
      workspaces: { ...workspaces, get: id => ({ id, path: path as string }) },
    })
    try {
      expect(await svc.run('t-run', 'manual')).toMatchObject({ ok: false, error: expect.stringContaining('workspace path') })
      expect(store.get('t-run')).toEqual(before)
      expect(git.detectCalls).toEqual([])
      expect(agents.created).toEqual([])
    } finally { svc.dispose() }
  })

  it('admits a team projection once through the runner-only entry', async () => {
    const store = await storeWith(task({ teamProjection: true }), task({ id: 'ordinary' }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, setPermission: () => {} })
    try {
      for (const trigger of ['manual', 'scheduled', 'comment'] as const) {
        expect(await svc.run('t-run', trigger)).toEqual({ ok: false, error: 'team_projection_restricted' })
      }
      expect(await svc.runTeamProjection('ordinary')).toMatchObject({ ok: false })
      expect(await svc.runTeamProjection('t-run')).toMatchObject({ ok: true })
      agents.idle()
      await waitFor(() => store.get('t-run')?.executions[0]?.outcome === 'succeeded')
      expect(await svc.runTeamProjection('t-run')).toMatchObject({ ok: false })
      expect(agents.created).toHaveLength(1)
    } finally { svc.dispose() }
  })

  it('keeps another host team execution uncertain during reconciliation', async () => {
    const store = await storeWith(task({ teamProjection: true, status: 'in_progress',
      executions: [{ id: 'other-host', sessionId: 'other-session', trigger: 'manual', outcome: 'running' }] }))
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000 })
    try {
      await svc.reconcile()
      expect(store.get('t-run')).toMatchObject({ status: 'in_progress', executions: [{ outcome: 'running' }] })
    } finally { svc.dispose() }
  })

  it('stops a team projection when the local session permission cannot be applied', async () => {
    const store = await storeWith(task({ teamProjection: true }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000,
      setPermission: () => { throw new Error('permission unavailable') } })
    try {
      expect(await svc.runTeamProjection('t-run')).toEqual({ ok: false, error: 'Could not apply local team execution permission' })
      expect(agents.followups).toHaveLength(0)
      expect(store.get('t-run')?.executions[0]?.outcome).toBe('failed')
    } finally { svc.dispose() }
  })

  it.each(['manual', 'scheduled', 'comment'] as const)('skips the %s dependency gate when dependencies are disabled', async trigger => {
    const store = await storeWith(task({ id: 't-prior' }), task({ blockedBy: ['t-prior'], ...(trigger === 'comment' ? { status: 'in_review' as const } : {}) }))
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: false }; return [] })
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    expect((await svc.run('t-run', trigger)).ok).toBe(true)
    expect(agents.created).toHaveLength(1)
    svc.dispose()
  })
  it('checks the corresponding gate before opening manual, scheduled, and review executions', async () => {
    const store = await storeWith(task({ id: 't-prior', title: 'Prior' }), task({ blockedBy: ['t-prior'] }))
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: true }; return [] })
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    for (const trigger of ['manual', 'scheduled', 'comment'] as const) {
      const result = await svc.run('t-run', trigger)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).toContain('dependency_blocked')
    }
    expect(agents.created).toHaveLength(0)
    expect(store.get('t-run')!.executions).toHaveLength(0)
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: true, dependencyGates: { manual: false } }; return [] })
    expect((await svc.run('t-run', 'manual')).ok).toBe(true)
    svc.dispose()
  })
  it.each([
    { provider: 'zentao', isolation: 'none' }, { provider: 'zentao', isolation: 'worktree' },
    { provider: 'tapd', isolation: 'none' }, { provider: 'tapd', isolation: 'worktree' },
  ] as const)('executes an imported $provider card with $isolation isolation', async ({ provider, isolation }) => {
    const store = await storeWith()
    await store.mutate('settings-updated', ledger => { ledger.settings = { defaultIsolation: isolation }; return [] })
    const sync = new ExternalSyncService({ file: join(dir, `external-execution-${provider}-${isolation}.json`), store,
      workspaceExists: id => id === 'ws-a', provider: () => ({ test: async () => {}, getItems: async () => [{
        projectId: provider === 'zentao' ? 'project:1' : '1', type: 'bug', id: '100', title: 'Imported bug', description: 'Reproduce and fix', urgency: 'urgent',
        priority: '1', url: 'https://zentao.test/bug/100', status: 'active', assignedTo: 'alice', closed: false,
      }] }) })
    await sync.configure({ provider, mappingMode: provider === 'zentao' ? 'project' : undefined, baseUrl: `https://${provider}.test`, account: 'alice', authMode: provider === 'tapd' ? 'bearer' : 'password',
      credentials: provider === 'tapd' ? { accessToken: 'private-token' } : { username: 'alice', password: 'private-token' }, mappings: [{ projectId: provider === 'zentao' ? 'project:1' : '1', workspaceId: 'ws-a' }] })
    await sync.sync()
    const id = store.snapshot().tasks[0]!.id
    await store.mutate('task-moved', ledger => { ledger.tasks[0]!.status = 'todo'; return [ledger.tasks[0]!] })
    const agents = fakeAgents()
    const isolatedPath = '/proj/a/.dsh-worktrees/imported'
    const git = fakeGit({ detect: true, prepare: { path: isolatedPath, branch: 'task/imported', baseCommit: 'base' } })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: Date.now, git })
    try {
      const result = await svc.run(id, 'manual')
      expect(result.ok).toBe(true)
      expect(agents.created[0]!.cwd).toBe('/proj/a')
      if (isolation === 'worktree') {
        expect(git.prepareCalls).toHaveLength(1)
        expect(JSON.stringify(agents.injects)).toContain(isolatedPath)
      } else expect(git.prepareCalls).toHaveLength(0)
      expect(JSON.stringify(agents.followups)).toContain('Reproduce and fix')
      expect(JSON.stringify(agents.followups)).not.toContain('private-token')
      agents.idle()
      await waitFor(() => store.get(id)!.executions[0]!.outcome === 'succeeded')
      expect(store.get(id)!.external!.item.id).toBe('100')
      expect(store.get(id)!.external!.provider).toBe(provider)
      expect(store.get(id)!.status).toBe('in_review')
      expect(store.get(id)!.executions[0]!.isolation).toBe(isolation)
    } finally { svc.dispose(); sync.dispose() }
  })
  it('refuses a scheduled start after the task entered a non-actionable state', async () => {
    const stopped = task({ status: 'done', execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: 999 } })
    const store = await storeWith(stopped)
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000 })

    const result = await svc.run(stopped.id, 'scheduled')
    expect(result).toEqual({ ok: false, error: 'scheduled task is not actionable (done)' })
    expect(store.get(stopped.id)!.status).toBe('done')
    expect(store.get(stopped.id)!.executions).toHaveLength(0)
  })

  // Issue #50: moving a card back from review used to leave it in progress
  // with nothing holding it, and the run gate refused on STATUS alone — so the
  // only way forward was pushing it back through todo.
  it('runs an unheld in-progress card again (the card repairs itself)', async () => {
    const orphan = task({ status: 'in_progress', claimedBy: undefined, claimedAt: undefined })
    const store = await storeWith(orphan)
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })

    const result = await svc.run(orphan.id, 'manual')
    expect(result.ok).toBe(true)
    // The run re-claims the card, so the orphan state does not survive it.
    const after = store.get(orphan.id)!
    expect(after.status).toBe('in_progress')
    expect(after.claimedBy).toBeDefined()
    expect(after.claimedBy!.startsWith('session-')).toBe(true)
    expect(after.executions).toHaveLength(1)
    expect(after.executions[0]!.outcome).toBe('running')
    svc.dispose()
  })

  it('still refuses a second runner: a held claim and a live execution each block', async () => {
    const held = task({ id: 't-held', status: 'in_progress', claimedBy: 'session-holder-1', claimedAt: 1 })
    const heldStore = await storeWith(held)
    const heldSvc = new ExecutionService({ store: heldStore, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000 })
    expect(await heldSvc.run(held.id, 'manual')).toEqual({ ok: false, error: 'task is already in progress' })
    expect(heldStore.get(held.id)!.executions).toHaveLength(0)
    heldSvc.dispose()

    const live = task({
      id: 't-live',
      status: 'in_progress',
      executions: [{ id: 'e-live', trigger: 'manual', startedAt: 0, outcome: 'running', sessionId: 'session-live-1' }],
    })
    const liveStore = await storeWith(live)
    const liveSvc = new ExecutionService({ store: liveStore, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000 })
    expect(await liveSvc.run(live.id, 'manual')).toEqual({ ok: false, error: 'task is already in progress' })
    expect(liveStore.get(live.id)!.executions).toHaveLength(1)
    liveSvc.dispose()
  })

  it('runs a task in a fresh in-project session with the pinned model', async () => {
    const store = await storeWith(task({ model: { provider: 'deepseek', model: 'reasoner' } }))
    const agents = fakeAgents()
    const events = fakeEvents()
    const svc = new ExecutionService({ store, agents, workspaces, events, now: () => 1_000 })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)
    if (!result.ok) return

    // Session created inside the project, carrying the pinned model.
    expect(agents.created).toHaveLength(1)
    expect(agents.created[0]!.cwd).toBe('/proj/a')
    expect(agents.created[0]!.agentOptions).toEqual({ provider: 'deepseek', model: 'reasoner' })

    // The ledger shows in_progress + a running execution with the session id.
    let t = store.get('t-run')!
    expect(t.status).toBe('in_progress')
    expect(t.executions[0]!.outcome).toBe('running')
    expect(t.executions[0]!.sessionId).toBe(result.sessionId)
    expect(t.executions[0]!.trigger).toBe('manual')

    // The opening pair went in as ONE turn: a plugin context line (inject,
    // next-step) carrying the task framing + handoff protocol, then the card
    // body as a normal user message (followup, next-turn).
    expect(agents.injects).toHaveLength(1)
    expect(agents.followups).toHaveLength(1)
    const inject = agents.injects[0] as { content: Array<{ type: string; text: string }>; source: { kind: string } }
    const user = agents.followups[0] as { content: Array<{ type: string; text: string }>; source: { kind: string } }
    expect(inject.content[0]!.type).toBe('text')
    // dsh 0.1.7-rc.2 retired the generic `kind: 'plugin'` source; the taskboard
    // now injects its framing line under its own producer-owned source kind.
    expect(inject.source.kind).toBe('dsh-taskboard')
    expect(inject.content[0]!.text).toContain('【任务看板】Run me')
    expect(inject.content[0]!.text).toContain('ID: t-run')
    expect(inject.content[0]!.text).toContain('taskboard_get')
    expect(inject.content[0]!.text).toContain('taskboard_comment_add')
    expect(inject.content[0]!.text).toContain('taskboard_move')
    expect(inject.content[0]!.text).toContain('in_review')
    expect(inject.content[0]!.text).toContain('移回待办 todo')
    // The framing line carries NO card content; the user bubble carries NO protocol.
    expect(inject.content[0]!.text).not.toContain('DO THE THING')
    expect(user.content[0]!.type).toBe('text')
    expect(user.source.kind).toBe('user')
    expect(user.content[0]!.text).toContain('DO THE THING')
    expect(user.content[0]!.text).not.toContain('taskboard_move')

    // Quiescence settles the execution as succeeded.
    agents.idle()
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    t = store.get('t-run')!
    expect(t.executions[0]!.outcome).toBe('succeeded')
    expect(t.executions[0]!.endedAt).toBe(1_000)
  })

  it('framing carries the report handoff step and injects the DoD checklist (0.4.0)', async () => {
    const store = await storeWith(task({
      checklist: [
        { id: 'k1', text: '已复现并定位根因', checked: true, checkedBy: 'user', checkedAt: 1 },
        { id: 'k2', text: '回归测试通过', checked: false },
      ],
    }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')

    const inject = agents.injects[0] as { content: Array<{ type: string; text: string }> }
    const text = inject.content[0]!.text
    // The handoff protocol now leads with the structured report step.
    expect(text).toContain('taskboard_execution_report')
    expect(text.indexOf('taskboard_execution_report')).toBeLessThan(text.indexOf('taskboard_comment_add'))
    // The DoD checklist rides along with per-item state and the discipline.
    expect(text).toContain('验收清单（DoD，1/2 已完成）')
    expect(text).toContain('☑ 1. 已复现并定位根因')
    expect(text).toContain('☐ 2. 回归测试通过')
    expect(text).toContain('taskboard_checklist')

    // Without a checklist the section is absent entirely.
    const plain = await storeWith(task())
    const plainAgents = fakeAgents()
    await new ExecutionService({ store: plain, agents: plainAgents, workspaces, events: fakeEvents(), now: () => 1_000 }).run('t-run', 'manual')
    const plainText = (plainAgents.injects[0] as { content: Array<{ type: string; text: string }> }).content[0]!.text
    expect(plainText).not.toContain('验收清单')
    expect(plainText).toContain('taskboard_execution_report')
  })

  it('fails the execution and reverts progress when creation fails', async () => {
    fakeAgentsState.failNext = true
    const store = await storeWith(task())
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('adapter')
    const t = store.get('t-run')!
    expect(t.status).toBe('todo')
    expect(t.executions[0]!.outcome).toBe('failed')
  })

  it('folds turn/end errors into a failed execution', async () => {
    const store = await storeWith(task())
    const agents = fakeAgents()
    const events = fakeEvents()
    const svc = new ExecutionService({ store, agents, workspaces, events, now: () => 1_000 })
    const result = await svc.run('t-run', 'scheduled')
    if (!result.ok) throw new Error('run failed')

    events.dispatch(result.sessionId, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'error', error: { message: 'boom: quota exceeded' } } },
    })
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'failed')
    const t = store.get('t-run')!
    expect(t.executions[0]!.outcome).toBe('failed')
    expect(t.executions[0]!.error).toContain('quota exceeded')
  })

  it('holds the task for the executing session and hands it back on turn failure', async () => {
    const store = await storeWith(task())
    const agents = fakeAgents()
    const events = fakeEvents()
    const svc = new ExecutionService({ store, agents, workspaces, events, now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')

    // The executing session is the recorded holder for the whole run.
    let t = store.get('t-run')!
    expect(t.claimedBy).toBe(result.sessionId)
    expect(t.claimedAt).toBe(1_000)

    events.dispatch(result.sessionId, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { message: 'quota exceeded' } } },
    })
    await waitFor(() => {
      const cur = store.get('t-run')!
      return cur.status === 'todo' && cur.executions[0]!.outcome === 'failed'
    })
    // Failure no longer strands the card in in_progress.
    t = store.get('t-run')!
    expect(t.status).toBe('todo')
    expect(t.claimedBy).toBeUndefined()
    expect(t.executions[0]!.outcome).toBe('failed')
  })

  it('settles and auto-hands-off to in_review with a system comment when the session did not', async () => {
    const store = await storeWith(task())
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    agents.idle()
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const t = store.get('t-run')!
    expect(t.executions[0]!.outcome).toBe('succeeded')
    expect(t.claimedBy).toBeUndefined()
    // The session neither commented nor moved → system comment + auto in_review.
    expect(t.status).toBe('in_review')
    expect(t.comments).toHaveLength(1)
    expect(t.comments[0]!.body).toContain('[系统]')
    expect(t.comments[0]!.body).toContain('未按协议交接')
    expect(t.comments[0]!.threadId).toBe(result.sessionId)
  })

  // Issue #95: a fired one-shot used to keep mode 'scheduled' with no
  // runAt/cron, rendering the edit form permanently unsaveable.
  it('normalizes a fired one-shot to claim at settlement', async () => {
    const store = await storeWith(task({ execution: { mode: 'scheduled', runAt: 500, nextRunAt: 500 } }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const scheduler = new SchedulerService({ store, execution: svc, now: () => 1_000 })
    await scheduler.tick()
    expect(store.get('t-run')!.execution.runAt).toBeUndefined()
    expect(store.get('t-run')!.executions[0]!.outcome).toBe('running')
    agents.idle()
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const t = store.get('t-run')!
    expect(t.status).toBe('in_review')
    // Spent one-shot ⇒ plain claim card: manually runnable and editable.
    expect(t.execution.mode).toBe('claim')
    expect(t.execution.runAt).toBeUndefined()
    expect(t.execution.cron).toBeUndefined()
    scheduler.dispose()
    svc.dispose()
  })

  it.each([1_000, 10_000])('keeps an unconsumed mid-run re-arm scheduled (settles at %s)', async settlesAt => {
    const store = await storeWith(task({ execution: { mode: 'scheduled', runAt: 500 } }))
    const agents = fakeAgents()
    let now = 1_000
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => now })
    const result = await svc.run('t-run', 'scheduled')
    if (!result.ok) throw new Error('run failed')
    // The user re-arms the schedule from the edit form while the run is live.
    await store.mutate('task-updated', ledger => {
      const t = ledger.tasks[0]!
      t.execution = { mode: 'scheduled', runAt: 9_000, nextRunAt: 9_000 }
      return [t]
    })
    now = settlesAt
    agents.idle()
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    expect(store.get('t-run')!.execution).toMatchObject({ mode: 'scheduled', runAt: 9_000 })
    svc.dispose()
  })

  it('re-arms a periodic task even when its agent already moved it to in_review', async () => {
    const store = await storeWith(task({ execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000, periodicCompletion: 'rearm' } }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'scheduled')
    if (!result.ok) throw new Error('run failed')
    await store.mutate('task-moved', ledger => {
      const t = ledger.tasks[0]!
      t.status = 'in_review'
      delete t.claimedBy
      return [t]
    })
    agents.idle(result.sessionId)
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const t = store.get('t-run')!
    expect(t.status).toBe('todo')
    expect(t.execution).toMatchObject({ mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000, periodicCompletion: 'rearm' })
    expect(t.comments.some(c => c.systemKey === 'sys.periodicRearmed')).toBe(true)
  })

  it('defaults an unconfigured periodic task to a todo successor even when its agent already moved it to in_review', async () => {
    const store = await storeWith(task({ execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000 } }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'scheduled')
    if (!result.ok) throw new Error('run failed')
    await store.mutate('task-moved', ledger => {
      const t = ledger.tasks[0]!
      t.status = 'in_review'
      delete t.claimedBy
      return [t]
    })
    agents.idle(result.sessionId)
    await waitFor(() => store.snapshot().tasks.length === 2)
    const [finished, successor] = store.snapshot().tasks
    expect(finished!.status).toBe('in_review')
    expect(finished!.execution).toEqual({ mode: 'claim' })
    expect(successor).toMatchObject({ status: 'todo', spawnedFrom: 't-run' })
    expect(successor!.execution).toMatchObject({ mode: 'scheduled', cron: '* * * * *', periodicCompletion: 'spawn' })
  })

  it('keeps a manual periodic rerun on the ordinary review path by default', async () => {
    const store = await storeWith(task({ execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000, periodicCompletion: 'rearm' } }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    agents.idle(result.sessionId)
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const t = store.get('t-run')!
    expect(t.status).toBe('in_review')
    expect(t.execution).toMatchObject({ mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000, periodicCompletion: 'rearm' })
    expect(t.comments.some(c => c.systemKey === 'sys.periodicRearmed')).toBe(false)
    expect(JSON.stringify(agents.injects)).toContain('taskboard_move')
    svc.dispose()
  })

  it('re-arms a periodic task after a manual run when the board opt-in is enabled', async () => {
    const store = await storeWith(task({ execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000, periodicCompletion: 'rearm' } }))
    await store.mutate('settings-updated', ledger => { ledger.settings = { manualRunsFollowPeriodicCompletion: true }; return [] })
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    await store.mutate('task-moved', ledger => {
      const t = ledger.tasks[0]!
      t.status = 'in_review'
      delete t.claimedBy
      return [t]
    })
    agents.idle(result.sessionId)
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const t = store.get('t-run')!
    expect(t.status).toBe('todo')
    expect(t.execution).toMatchObject({ mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000, periodicCompletion: 'rearm' })
    expect(t.comments.some(c => c.systemKey === 'sys.periodicRearmed')).toBe(true)
    svc.dispose()
  })

  it('keeps the default successor-card policy for a manual periodic run when the board opt-in is enabled', async () => {
    const store = await storeWith(task({ execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: 2_000 } }))
    await store.mutate('settings-updated', ledger => { ledger.settings = { manualRunsFollowPeriodicCompletion: true }; return [] })
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    await store.mutate('task-moved', ledger => {
      const t = ledger.tasks[0]!
      t.status = 'in_review'
      delete t.claimedBy
      return [t]
    })
    agents.idle(result.sessionId)
    await waitFor(() => store.snapshot().tasks.length === 2)
    const [finished, successor] = store.snapshot().tasks
    expect(finished!.status).toBe('in_review')
    expect(finished!.execution).toEqual({ mode: 'claim' })
    expect(successor).toMatchObject({ status: 'todo', spawnedFrom: 't-run' })
    expect(successor!.execution).toMatchObject({ mode: 'scheduled', cron: '* * * * *', periodicCompletion: 'spawn' })
    svc.dispose()
  })

  describe('periodic settlement', () => {
    async function setup(policy: 'rearm' | 'spawn') {
      const store = await storeWith(task({
        isolation: 'none',
        execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: 60_000, periodicCompletion: policy },
      }))
      await store.mutate('settings-updated', ledger => {
        ledger.settings = { manualRunsFollowPeriodicCompletion: true }
        return []
      })
      const agents = fakeAgents()
      const events = fakeEvents()
      const clock = { now: 59_000 }
      const now = () => clock.now
      const svc = new ExecutionService({ store, agents, workspaces, events, now })
      const scheduler = new SchedulerService({ store, execution: svc, now })
      async function settle() {
        agents.idle()
        await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
      }
      return { store, agents, events, clock, svc, scheduler, settle }
    }

    for (const policy of ['rearm', 'spawn'] as const) {
      it.each(['canceled', 'done', 'todo', 'archived', 'in_progress'] as const)(
        policy + ' respects a move or reassignment to %s before manual settlement', async status => {
          const { store, svc, scheduler, settle } = await setup(policy)
          expect((await svc.run('t-run', 'manual')).ok).toBe(true)
          await store.mutate('task-moved', ledger => {
            const t = ledger.tasks[0]!
            t.status = status
            t.updatedBy = { kind: 'user' }
            delete t.claimedBy
            delete t.claimedAt
            if (status === 'in_progress') t.claimedBy = 'other-session'
            return [t]
          })
          await settle()
          expect(store.snapshot().tasks).toHaveLength(1)
          const t = store.get('t-run')!
          expect(t.status).toBe(status)
          expect(t.claimedBy).toBe(status === 'in_progress' ? 'other-session' : undefined)
          expect(t.execution.nextRunAt).toBe(60_000)
          expect(t.comments).toEqual([])
          scheduler.dispose()
          svc.dispose()
        },
      )

      it.each(['crossed', 'queued', 'reserved'] as const)(
        policy + ' covers a %s window once and still dispatches the next window', async window => {
          const { store, agents, clock, svc, scheduler, settle } = await setup(policy)
          if (window !== 'crossed') {
            clock.now = 60_000
            await store.mutate('task-updated', ledger => {
              const t = ledger.tasks[0]!
              t.execution.nextRunAt = 120_000
              t.execution.queuedAt = clock.now
              if (window === 'queued') t.execution.queuedRunAt = clock.now
              else t.execution.dispatchingRunAt = clock.now
              return [t]
            })
          }
          expect((await svc.run('t-run', 'manual')).ok).toBe(true)
          expect(JSON.stringify(agents.injects)).toContain('无需改变状态')
          clock.now = 61_000
          await scheduler.tick()
          await settle()
          const next = store.snapshot().tasks.find(t => t.status === 'todo')!
          expect(next.execution.nextRunAt).toBe(120_000)
          expect(next.execution.queuedRunAt).toBeUndefined()
          expect(next.execution.queuedAt).toBeUndefined()
          expect(next.execution.dispatchingRunAt).toBeUndefined()
          await scheduler.tick()
          expect(agents.created).toHaveLength(1)
          clock.now = 120_000
          await scheduler.tick()
          expect(agents.created).toHaveLength(2)
          expect(store.get(next.id)!.execution.lastTriggeredAt).toBe(120_000)
          scheduler.dispose()
          svc.dispose()
        },
      )
    }

    it.each(['failed', 'cancelled'] as const)('keeps pending work when manual execution is %s', async outcome => {
      const { store, events, svc, scheduler, clock } = await setup('rearm')
      clock.now = 61_000
      const queue = { queuedRunAt: 60_000, queuedAt: 60_000, nextRunAt: 120_000 }
      await store.mutate('task-updated', ledger => {
        Object.assign(ledger.tasks[0]!.execution, queue)
        return [ledger.tasks[0]!]
      })
      const result = await svc.run('t-run', 'manual')
      if (!result.ok) throw new Error(result.error)
      if (outcome === 'cancelled') await svc.cancel('t-run')
      else events.dispatch(result.sessionId, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'failed' } } } })
      await waitFor(() => store.get('t-run')!.executions[0]!.outcome === outcome)
      const t = store.get('t-run')!
      expect(t.status).toBe('todo')
      expect(t.execution).toMatchObject(queue)
      expect(t.comments.some(c => c.systemKey === 'sys.periodicRearmed')).toBe(false)
      scheduler.dispose()
      svc.dispose()
    })

    it('respects a cancellation during scheduled execution', async () => {
      const { store, svc, scheduler, clock, settle } = await setup('spawn')
      clock.now = 60_000
      await scheduler.tick()
      await store.mutate('task-moved', ledger => {
        const t = ledger.tasks[0]!
        t.status = 'canceled'
        delete t.claimedBy
        delete t.claimedAt
        return [t]
      })
      await settle()
      expect(store.snapshot().tasks).toHaveLength(1)
      expect(store.get('t-run')!.status).toBe('canceled')
      scheduler.dispose()
      svc.dispose()
    })

    it('leaves a comment wake in review even when manual runs follow the policy', async () => {
      const { store, svc, scheduler, settle } = await setup('spawn')
      await store.mutate('task-moved', ledger => {
        ledger.tasks[0]!.status = 'in_review'
        return [ledger.tasks[0]!]
      })
      expect((await svc.run('t-run', 'comment')).ok).toBe(true)
      await settle()
      expect(store.snapshot().tasks).toHaveLength(1)
      expect(store.get('t-run')!).toMatchObject({ status: 'in_review', execution: { nextRunAt: 60_000 } })
      scheduler.dispose()
      svc.dispose()
    })
  })

  it('passes pinned model and reasoningEffort to agents.create', async () => {
    const store = await storeWith(task({
      model: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    expect(agents.created).toHaveLength(1)
    expect(agents.created[0]!.agentOptions).toEqual({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    })
    agents.idle()
  })

  it('calls setPermission with the configured task permission preset (0.5.5)', async () => {
    const store = await storeWith(task({
      permission: 'read-only',
    }))
    const agents = fakeAgents()
    const permsSet: Array<{ sessionId: string; permission: string }> = []
    const svc = new ExecutionService({
      store,
      agents,
      workspaces,
      events: fakeEvents(),
      setPermission: (sessionId, permission) => {
        permsSet.push({ sessionId, permission })
      },
      now: () => 1_000,
    })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    expect(permsSet).toEqual([{ sessionId: result.sessionId, permission: 'read-only' }])
    agents.idle()
  })

  it('notes a lighter system comment when the session commented but did not move', async () => {
    const commented = task({
      comments: [{ id: 'c-1', body: 'done, tests pass', version: 1, createdAt: 1_000, threadId: 'session-worker' }],
    })
    const store = await storeWith(commented)
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, mintSessionId: () => 'session-worker' })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    agents.idle('session-worker')
    await waitFor(() => store.get('t-run')!.status === 'in_review')
    const t = store.get('t-run')!
    expect(t.status).toBe('in_review')
    const sysComment = t.comments.find(c => c.body.includes('[系统]'))
    expect(sysComment?.body).toContain('留有评论')
  })

  it('notes failures with a system comment when handing the task back', async () => {
    const store = await storeWith(task())
    const agents = fakeAgents()
    const events = fakeEvents()
    const svc = new ExecutionService({ store, agents, workspaces, events, now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    events.dispatch(result.sessionId, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { message: 'quota exceeded' } } },
    })
    await waitFor(() => store.get('t-run')!.status === 'todo')
    const t = store.get('t-run')!
    expect(t.status).toBe('todo')
    const sysComment = t.comments.find(c => c.body.includes('[系统]'))
    expect(sysComment?.body).toContain('执行失败')
    expect(sysComment?.body).toContain('quota exceeded')
  })

  it('enforces the global concurrency cap across tasks', async () => {
    const store = await storeWith(task({ id: 't-1' }), task({ id: 't-2' }), task({ id: 't-3' }), task({ id: 't-4' }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    expect((await svc.run('t-1', 'manual')).ok).toBe(true)
    expect((await svc.run('t-2', 'manual')).ok).toBe(true)
    expect((await svc.run('t-3', 'manual')).ok).toBe(true)
    // Cap (default 3) reached: the fourth task is rejected.
    const fourth = await svc.run('t-4', 'manual')
    expect(fourth.ok).toBe(false)
    if (!fourth.ok) expect(fourth.error).toContain('concurrency')
    expect(svc.inFlight()).toBe(3)
    // Settling one execution frees a slot.
    agents.idle(agents.created[0]!.sessionId)
    await waitFor(() => svc.inFlight() === 2)
    expect(svc.inFlight()).toBe(2)
    expect((await svc.run('t-4', 'manual')).ok).toBe(true)
  })

  it('reads a changed concurrency setting for each new execution gate', async () => {
    const store = await storeWith(task({ id: 't-1' }), task({ id: 't-2' }))
    const agents = fakeAgents()
    let cap = 1
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, maxConcurrent: () => cap })
    expect((await svc.run('t-1', 'manual')).ok).toBe(true)
    expect((await svc.run('t-2', 'manual')).ok).toBe(false)
    cap = 2
    expect((await svc.run('t-2', 'manual')).ok).toBe(true)
  })

  it('renders {{lastExecution}} and {{lastComments}} template variables', async () => {
    const templated = task({
      prompt: '上次结果：{{lastExecution}}\n最近评论：{{lastComments}}',
      executions: [{ id: 'e-0', trigger: 'scheduled', startedAt: 5_000, endedAt: 6_000, outcome: 'failed', error: 'disk full' }],
      comments: [{ id: 'c-1', body: '巡检正常', version: 1, createdAt: 4_000 }],
    })
    const store = await storeWith(templated)
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 10_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')
    const message = agents.followups[0] as { content: Array<{ type: string; text: string }> }
    const text = message.content[0]!.text
    expect(text).not.toContain('{{lastExecution}}')
    expect(text).not.toContain('{{lastComments}}')
    expect(text).toContain('上次结果：scheduled · failed · disk full')
    expect(text).toContain('最近评论：[user] 巡检正常')
  })

  it('opens at most one execution for overlapping runs (atomic in-progress gate)', async () => {
    const store = await storeWith(task())
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const [a, b] = await Promise.all([svc.run('t-run', 'manual'), svc.run('t-run', 'manual')])
    expect([a, b].filter(r => r.ok)).toHaveLength(1)
    expect(agents.created).toHaveLength(1)
    const t = store.get('t-run')!
    expect(t.status).toBe('in_progress')
    expect(t.executions).toHaveLength(1)
    expect(t.claimedBy).toBe(agents.created[0]!.sessionId)
  })

  it('cancels the running execution: stops the session, marks cancelled, hands the task back', async () => {
    const store = await storeWith(task())
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')

    const cancelled = await svc.cancel('t-run')
    expect(cancelled.ok).toBe(true)
    expect(agents.disposedSessions).toEqual([result.sessionId])
    const t = store.get('t-run')!
    expect(t.status).toBe('todo')
    expect(t.claimedBy).toBeUndefined()
    expect(t.executions[0]!.outcome).toBe('cancelled')
    expect(t.executions[0]!.endedAt).toBe(1_000)
    // Nothing left to cancel.
    expect((await svc.cancel('t-run')).ok).toBe(false)
    // A late settlement after cancel no-ops (the record is no longer running).
    // Deterministic drain: give the whenIdle microtask chain room to enqueue
    // the late settle mutation, then wait behind it on the store's serial
    // queue before asserting the outcome survived.
    agents.idle()
    await waitFor(async () => {
      await new Promise(r => setTimeout(r, 0))
      await store.read(() => undefined)
      return true
    })
    expect(store.get('t-run')!.executions[0]!.outcome).toBe('cancelled')
  })

  it('cancel wins when requested before the queued idle watcher starts settlement', async () => {
    const store = await storeWith(task())
    const disposed: string[] = []
    // Disposing a reused agent can itself resolve whenIdle. A pending idle
    // callback must not turn a requested cancellation into success.
    let releaseDispose: (() => void) | undefined
    const disposeGate = new Promise<void>(resolve => { releaseDispose = resolve })
    let idle: (() => void) | undefined
    const agents: AgentsFace = {
      async create(options: { sessionId: string }) {
        return {
          agent: {
            id: options.sessionId,
            followup: () => {},
            inject: () => {},
            whenIdle: () => new Promise<void>(resolve => { idle = resolve }),
          },
          dispose: async () => { disposed.push(options.sessionId); await disposeGate },
        }
      },
    } as never
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const result = await svc.run('t-run', 'manual')
    if (!result.ok) throw new Error('run failed')

    // Resolve idle, then cancel synchronously before its microtask runs.
    idle!()
    const cancelling = svc.cancel('t-run')
    releaseDispose!()
    const cancelled = await cancelling
    expect(cancelled.ok).toBe(true)
    const t = store.get('t-run')!
    expect(t.executions[0]!.outcome).toBe('cancelled')
    expect(t.status).toBe('todo')
    expect(disposed).toEqual([result.sessionId])
  })

  it('DSH stop sets cancellation before quiescence; unrelated runs keep working', async () => {
    const store = await storeWith(task(), task({ id: 't-other' }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    const first = await svc.run('t-run', 'manual'), second = await svc.run('t-other', 'manual')
    if (!first.ok || !second.ok) throw new Error('run failed')
    agents.idle(first.sessionId)
    await svc.stopSessions([first.sessionId])
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'cancelled')
    expect(agents.disposedSessions).toEqual([first.sessionId])
    expect(store.get('t-run')!.status).toBe('todo')
    expect(store.get('t-other')!.executions[0]!.outcome).toBe('running')
    agents.idle(second.sessionId)
    await waitFor(() => store.get('t-other')!.executions[0]!.outcome === 'succeeded')
    svc.dispose()
  })

  it('never submits work to a session stopped while startup is awaiting attach', async () => {
    const store = await storeWith(task())
    const agents = fakeAgents()
    let available = true
    const svc = new ExecutionService({ store, agents, workspaces: {
      ...workspaces, attach: async () => { available = false },
    }, events: fakeEvents(), now: () => 1_000, sessionAvailable: () => available })
    const result = await svc.run('t-run', 'manual')
    expect(result).toMatchObject({ ok: false, error: 'session stopped during startup' })
    expect(agents.followups).toHaveLength(0)
    expect(agents.injects).toHaveLength(0)
    expect(store.get('t-run')!.status).toBe('todo')
    svc.dispose()
  })

  it('dispose() detaches the turn/end listener: late failures write nothing', async () => {
    // A live-looking execution gives an attached listener something to write.
    const store = await storeWith(task({
      status: 'in_progress',
      claimedBy: 'session-live',
      claimedAt: 1,
      executions: [{ id: 'e-live', sessionId: 'session-live', trigger: 'manual', startedAt: 1, outcome: 'running' }],
    }))
    const events = fakeEvents()
    const unsubCalls: string[] = []
    const innerOn = events.onSessionEvent
    // Recording events face: the unsubscribe spy ALSO removes the listener
    // (real bus semantics), so a post-dispose dispatch reaches nobody.
    const recording: EventsFace = {
      onSessionEvent: listener => {
        const off = innerOn(listener)
        return () => { unsubCalls.push('unsubscribe'); off() }
      },
    }
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: recording, now: () => 1_000 })

    svc.dispose()
    expect(unsubCalls).toEqual(['unsubscribe'])

    // A late turn/end error for the live session: no listener is attached,
    // so noteFailure never runs and the ledger is untouched.
    const revisionBefore = store.snapshot().revision
    events.dispatch('session-live', { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'late failure' } } } })
    // Deterministic drain: let any would-be settlement enqueue, then wait
    // behind the store's serial queue before asserting nothing happened.
    await new Promise(r => setTimeout(r, 0))
    await store.read(() => undefined)
    const t = store.get('t-run')!
    expect(t.executions[0]!.outcome).toBe('running')
    expect(t.status).toBe('in_progress')
    expect(t.comments).toHaveLength(0)
    expect(store.snapshot().revision).toBe(revisionBefore)
  })

  it('does not request a write lock on a clean startup', async () => {
    const store = await storeWith(task())
    await writeFile(`${store.location()}.lock`, `${process.pid}:1:live`)
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 9_000 })
    const revision = store.snapshot().revision
    await svc.reconcile()
    expect(store.snapshot().revision).toBe(revision)
  })

  it('reconciles stale running executions after a host restart', async () => {
    const interrupted = task({
      id: 't-restart',
      status: 'in_progress',
      claimedBy: 'session-dead',
      claimedAt: 1,
      executions: [{ id: 'e-1', sessionId: 'session-dead', trigger: 'manual', startedAt: 1, outcome: 'running' }],
    })
    const settled = task({
      id: 't-review',
      status: 'in_review',
      executions: [{ id: 'e-2', sessionId: 'session-ok', trigger: 'manual', startedAt: 1, endedAt: 2, outcome: 'succeeded' }],
    })
    const store = await storeWith(interrupted, settled)
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 9_000 })
    await svc.reconcile()

    const a = store.get('t-restart')!
    expect(a.executions[0]!.outcome).toBe('failed')
    expect(a.executions[0]!.error).toContain('restart')
    expect(a.executions[0]!.endedAt).toBe(9_000)
    expect(a.status).toBe('todo')
    expect(a.claimedBy).toBeUndefined()
    // Healthy records untouched.
    const b = store.get('t-review')!
    expect(b.status).toBe('in_review')
    expect(b.executions[0]!.outcome).toBe('succeeded')
  })

  it('adopts a live execution during plugin reload instead of failing it as a restart', async () => {
    const running = task({
      id: 't-reload',
      status: 'in_progress',
      claimedBy: 'session-still-live',
      claimedAt: 1,
      executions: [{ id: 'e-reload', sessionId: 'session-still-live', trigger: 'manual', startedAt: 1, outcome: 'running' }],
    })
    const store = await storeWith(running)
    let finish!: () => void
    const idle = new Promise<void>(resolve => { finish = resolve })
    const live = {
      id: 'session-still-live',
      followup: () => {},
      inject: () => {},
      whenIdle: () => idle,
      cancel: () => {},
    }
    const svc = new ExecutionService({
      store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 9_000,
      liveAgent: id => id === 'session-still-live' ? live : undefined,
    })

    await svc.reconcile()
    expect(store.get('t-reload')!.executions[0]!.outcome).toBe('running')
    expect(store.get('t-reload')!.status).toBe('in_progress')
    expect(svc.inFlight()).toBe(1)

    finish()
    await new Promise(resolve => setTimeout(resolve, 0))
    await store.read(() => undefined)
    expect(store.get('t-reload')!.executions[0]!.outcome).toBe('succeeded')
    expect(store.get('t-reload')!.status).toBe('in_review')
  })

  it('rejects a run on a running or unknown task', async () => {
    // The fixture has to be genuinely RUNNING. It used to be a bare
    // in_progress card, which conflated "labelled in progress" with "a runner
    // exists" — the very conflation behind issue #50.
    const store = await storeWith(task({
      status: 'in_progress',
      executions: [{ id: 'e-live', trigger: 'manual', startedAt: 0, outcome: 'running', sessionId: 'session-live-1' }],
    }))
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000 })
    expect((await svc.run('t-run', 'manual')).ok).toBe(false)
    expect((await svc.run('nope', 'manual')).ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 0.3.0 worktree isolation
// ---------------------------------------------------------------------------

/** Capturing git fake: every method records calls; behavior per-test. */
function fakeGit(behavior: {
  detect?: boolean
  binary?: boolean
  prepare?: { path: string; branch: string; baseCommit: string; reused?: boolean }
  collect?: import('../src/host/git.ts').SettlementFacts
}): import('../src/host/git.ts').GitFace & {
  detectCalls: string[]
  prepareCalls: Array<{ root: string; path: string; branch: string; mode?: string }>
  collectCalls: Array<{ path: string; base: string }>
} {
  const detectCalls: string[] = []
  const prepareCalls: Array<{ root: string; path: string; branch: string; mode?: string }> = []
  const collectCalls: Array<{ path: string; base: string }> = []
  return {
    detectCalls,
    prepareCalls,
    collectCalls,
    detect: async (root) => { detectCalls.push(root); return behavior.detect ?? false },
    binaryAvailable: async () => behavior.binary ?? true,
    prepareWorktree: async (root, path, branch, mode) => {
      prepareCalls.push({ root, path, branch, mode })
      return behavior.prepare
    },
    collect: async (path, base) => {
      collectCalls.push({ path, base })
      return behavior.collect ?? { commits: [], commitsTotal: 0, dirtyFiles: [], dirtyFilesTotal: 0, changedFiles: 0 }
    },
    dirtyLines: async () => [],
    isAncestor: async () => false,
    merge: async () => {},
    removeWorktree: async (_root: string, _path: string) => 'removed' as const,
    deleteBranch: async () => {},
    showCommit: async () => undefined,
    showPathDiff: async () => undefined,
  }
}

describe('ExecutionService worktree isolation', () => {
  it("explicit 'none': zero git calls, runs in the workspace directory", async () => {
    const store = await storeWith(task({ isolation: 'none' }))
    const agents = fakeAgents()
    const git = fakeGit({})
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)

    expect(git.detectCalls).toEqual([])
    expect(git.prepareCalls).toEqual([])
    expect(agents.created[0]!.cwd).toBe('/proj/a')

    const t = store.get('t-run')!
    expect(t.executions[0]!.isolation).toBe('none')
    expect(t.executions[0]!.isolationNote).toBeUndefined()
    expect(t.executions[0]!.branch).toBeUndefined()
  })

  it("bare legacy record (no isolation) follows the 0.5.0 factory default: 原目录执行", async () => {
    const store = await storeWith(task({}))
    const agents = fakeAgents()
    const git = fakeGit({ detect: true })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)

    // Zero git interaction even though git is available.
    expect(git.detectCalls).toEqual([])
    expect(git.prepareCalls).toEqual([])
    expect(agents.created[0]!.cwd).toBe('/proj/a')
    const t = store.get('t-run')!
    expect(t.executions[0]!.isolation).toBe('none')
    expect(t.executions[0]!.isolationNote).toBeUndefined()
  })

  it("worktree success: session cwd is the worktree, facts recorded, branch pinned once", async () => {
    const store = await storeWith(task({ title: 'Fix the login page', isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeGit({
      detect: true,
      prepare: { path: '/proj/a/.dsh-worktrees/t-run', branch: 'task/Fix-the-login-page+t-run', baseCommit: 'abc000' },
      collect: {
        headCommit: 'fff111',
        commits: [{ hash: 'abc1234', subject: 'feat: done' }],
        commitsTotal: 1,
        dirtyFiles: [' M src/a.ts'],
        dirtyFilesTotal: 1,
        diffStat: '1 file changed',
        changedFiles: 1,
      },
    })
    const events = fakeEvents()
    const svc = new ExecutionService({ store, agents, workspaces, events, now: () => 1_000, git })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)
    if (!result.ok) return

    // Session is created at the PROJECT ROOT (DSH: cwd === workspace path
    // exactly — grouping, attach, and the file sandbox all depend on it);
    // the worktree is delivered via the framing line instead.
    expect(git.prepareCalls).toEqual([{ root: '/proj/a', path: '/proj/a/.dsh-worktrees/t-run', branch: 'task/Fix-the-login-page+t-run', mode: 'fresh' }])
    expect(agents.created[0]!.cwd).toBe('/proj/a')

    // The branch name is pinned onto the task (renames never change it).
    expect(store.get('t-run')!.branch).toBe('task/Fix-the-login-page+t-run')

    // The framing line steers the session into its worktree + branch.
    const inject = agents.injects[0] as { content: Array<{ text: string }> }
    expect(inject.content[0]!.text).toContain('Git Worktree 隔离')
    expect(inject.content[0]!.text).toContain('task/Fix-the-login-page+t-run')
    expect(inject.content[0]!.text).toContain('/proj/a/.dsh-worktrees/t-run')
    expect(inject.content[0]!.text).toContain('workdir')

    // Settlement collects the worktree evidence into the ledger.
    agents.idle(result.sessionId)
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const settled = store.get('t-run')!
    const execution = settled.executions[0]!
    expect(execution.outcome).toBe('succeeded')
    expect(execution.isolation).toBe('worktree')
    expect(execution.branch).toBe('task/Fix-the-login-page+t-run')
    expect(execution.worktreePath).toBe('/proj/a/.dsh-worktrees/t-run')
    expect(execution.baseCommit).toBe('abc000')
    expect(execution.headCommit).toBe('fff111')
    expect(execution.commits).toEqual([{ hash: 'abc1234', subject: 'feat: done' }])
    expect(execution.dirtyFiles).toEqual([' M src/a.ts'])
    expect(execution.changedFiles).toBe(1)
    expect(settled.status).toBe('in_review')

    // A SECOND run (task renamed in between) reuses the pinned branch name.
    await store.mutate('task-updated', ledger => {
      const t = ledger.tasks.find(x => x.id === 't-run')!
      t.status = 'todo'
      t.title = 'Totally different title now'
      t.version += 1
      return [t]
    })
    const result2 = await svc.run('t-run', 'manual')
    expect(result2.ok).toBe(true)
    expect(git.prepareCalls[1]!.branch).toBe('task/Fix-the-login-page+t-run')
  })

  it('non-git workspace degrades to the original directory with a note', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeGit({ detect: false })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git })

    expect((await svc.run('t-run', 'manual')).ok).toBe(true)
    expect(git.prepareCalls).toEqual([])
    expect(agents.created[0]!.cwd).toBe('/proj/a')

    const execution = store.get('t-run')!.executions[0]!
    expect(execution.isolation).toBe('none')
    expect(execution.isolationNote).toContain('不是 git 仓库')
    expect(execution.branch).toBeUndefined()
    // No branch pinned onto the task (nothing was created).
    expect(store.get('t-run')!.branch).toBeUndefined()
  })

  it('prepare failure degrades with a note; absent git face degrades too', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const git = fakeGit({ detect: true, prepare: undefined })
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000, git })
    expect((await svc.run('t-run', 'manual')).ok).toBe(true)
    const execution = store.get('t-run')!.executions[0]!
    expect(execution.isolation).toBe('none')
    expect(execution.isolationNote).toContain('worktree 准备失败')

    const store2 = await storeWith(task({ isolation: 'worktree' }))
    const svc2 = new ExecutionService({ store: store2, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000 })
    expect((await svc2.run('t-run', 'manual')).ok).toBe(true)
    expect(store2.get('t-run')!.executions[0]!.isolationNote).toContain('git 集成不可用')
  })

  it('collect failure never blocks settlement (fail-soft evidence)', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const events = fakeEvents()
    const agents = fakeAgents()
    const git = fakeGit({ detect: true, prepare: { path: '/proj/a/.dsh-worktrees/t-run', branch: 'task/t-run', baseCommit: 'abc' } })
    git.collect = async () => { throw new Error('worktree vanished') }
    const svc = new ExecutionService({ store, agents, workspaces, events, now: () => 1_000, git })

    const result = await svc.run('t-run', 'manual')
    agents.idle(result.ok ? result.sessionId : '')
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const execution = store.get('t-run')!.executions[0]!
    expect(execution.outcome).toBe('succeeded')
    expect(execution.commits).toBeUndefined()
    expect(store.get('t-run')!.status).toBe('in_review')
  })

  it('续跑 (reuseWorktree): prepare receives reuse mode; framing says 续跑 and warns about existing work', async () => {
    const store = await storeWith(task({ branch: 'task/Fix+t-run', isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeGit({
      detect: true,
      prepare: { path: '/proj/a/.dsh-worktrees/t-run', branch: 'task/Fix+t-run', baseCommit: 'old555', reused: true },
    })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner([]) })

    const result = await svc.run('t-run', 'manual', { reuseWorktree: true })
    expect(result.ok).toBe(true)

    expect(git.prepareCalls[0]!.mode).toBe('reuse')
    // The pinned branch was reused, not re-derived from the title.
    expect(git.prepareCalls[0]!.branch).toBe('task/Fix+t-run')
    // The session still roots at the project; the worktree path is explicit.
    expect(agents.created[0]!.cwd).toBe('/proj/a')
    const inject = agents.injects[0] as { content: Array<{ text: string }> }
    expect(inject.content[0]!.text).toContain('续跑')
    expect(inject.content[0]!.text).toContain('上一次执行的改动与提交都保留在原处')
    expect(inject.content[0]!.text).toContain('/proj/a/.dsh-worktrees/t-run')

    // Baseline is the worktree's own HEAD (evidence = this run's new commits).
    const execution = store.get('t-run')!.executions[0]!
    expect(execution.baseCommit).toBe('old555')
  })

  it.each(['preset', 'agent'])('reuse startup %s failure preserves the existing worktree and review status', async failure => {
    const store = await storeWith(task({ isolation: 'worktree', branch: 'task/x', status: 'in_review' }))
    const git = fakeGit({ detect: true, prepare: { path: MIRROR, branch: 'task/x', baseCommit: 'kept', reused: true } })
    const removed: string[] = []
    git.removeWorktree = async (_root, path) => { removed.push(path); return 'removed' }
    const agents = fakeAgents()
    if (failure === 'agent') agents.create = async () => { throw new Error('agent startup failed') }
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git,
      scanner: fakeScanner([]),
      ...(failure === 'preset' ? { composeAgent: async () => { throw new Error('missing preset') } } : {}),
    })
    try {
      expect((await svc.run('t-run', 'manual', { reuseWorktree: true })).ok).toBe(false)
      expect(removed).toEqual([])
      expect(agents.followups).toEqual([])
      const t = store.get('t-run')!
      expect(t.status).toBe('in_review')
      expect(t.claimedBy).toBeUndefined()
      expect(t.executions[0]!.outcome).toBe('failed')
    } finally { svc.dispose() }
  })

  it('cancelled reuse startup preserves the prior review card and worktree, blocks racing retry', async () => {
    const store = await storeWith(task({ isolation: 'worktree', branch: 'task/x', status: 'in_review' }))
    const git = fakeGit({ detect: true, prepare: { path: MIRROR, branch: 'task/x', baseCommit: 'kept', reused: true } })
    const removed: string[] = []
    git.removeWorktree = async (_root, path) => { removed.push(path); return 'removed' }
    const agents = fakeAgents()
    const originalCreate = agents.create
    let release!: () => void
    let entered = false
    const gate = new Promise<void>(resolve => { release = resolve })
    agents.create = async options => { entered = true; await gate; return originalCreate(options) }
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner([]) })
    const pending = svc.run('t-run', 'manual', { reuseWorktree: true })
    try {
      await waitFor(() => entered)
      expect((await svc.cancel('t-run')).ok).toBe(true)
      expect((await svc.run('t-run', 'manual', { reuseWorktree: true })).ok).toBe(false)
      release()
      expect((await pending).ok).toBe(false)
      expect(removed).toEqual([])
      expect(agents.followups).toEqual([])
      expect(store.get('t-run')).toMatchObject({ status: 'in_review', executions: [{ outcome: 'cancelled' }] })
      expect(store.get('t-run')!.claimedBy).toBeUndefined()
    } finally { release(); svc.dispose() }
  })

  it('fresh startup failure still removes this run’s newly created worktree', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const git = fakeGit({ detect: true, prepare: { path: MIRROR, branch: 'task/x', baseCommit: 'new' } })
    const removed: string[] = []
    git.removeWorktree = async (_root, path) => { removed.push(path); return 'removed' }
    const svc = new ExecutionService({ store, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000, git,
      scanner: fakeScanner([]), composeAgent: async () => { throw new Error('missing preset') },
    })
    try {
      expect((await svc.run('t-run', 'manual')).ok).toBe(false)
      expect(removed).toEqual([MIRROR])
      expect(store.get('t-run')!.status).toBe('todo')
    } finally { svc.dispose() }
  })

  it('reuse refusal cannot retry fresh, run in main, or leave the card claimed', async () => {
    const store = await storeWith(task({ isolation: 'worktree', status: 'in_review', branch: 'task/x' }))
    const agents = fakeAgents()
    const git = fakeGit({ detect: true })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner([]) })
    try {
      const result = await svc.run('t-run', 'manual', { reuseWorktree: true })
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('无法安全续跑') })
      expect(git.prepareCalls.map(c => c.mode)).toEqual(['reuse'])
      expect(agents.created).toEqual([])
      expect(store.get('t-run')).toMatchObject({ status: 'in_review', executions: [{ outcome: 'failed', isolation: 'worktree' }] })
      expect(store.get('t-run')!.claimedBy).toBeUndefined()
    } finally { svc.dispose() }
  })

  it('turn failure on an isolated run still records the worktree evidence', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const events = fakeEvents()
    const agents = fakeAgents()
    const git = fakeGit({
      detect: true,
      prepare: { path: '/proj/a/.dsh-worktrees/t-run', branch: 'task/t-run', baseCommit: 'abc' },
      collect: { headCommit: 'fff', commits: [{ hash: 'fff', subject: 'wip: half done' }], commitsTotal: 1, dirtyFiles: [' M x'], dirtyFilesTotal: 1, changedFiles: 1 },
    })
    const svc = new ExecutionService({ store, agents, workspaces, events, now: () => 1_000, git })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)
    // The turn errors out mid-flight.
    events.dispatch(result.ok ? result.sessionId : '', { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'quota exceeded' } } } })
    await waitFor(() => {
      const cur = store.get('t-run')!
      return cur.status === 'todo' && cur.executions[0]!.outcome === 'failed'
    })

    const t = store.get('t-run')!
    const execution = t.executions[0]!
    expect(execution.outcome).toBe('failed')
    expect(t.status).toBe('todo')
    // Evidence from the failed session survived (0.3.1).
    expect(execution.commits).toEqual([{ hash: 'fff', subject: 'wip: half done' }])
    expect(execution.dirtyFiles).toEqual([' M x'])
    expect(execution.headCommit).toBe('fff')
  })

  it('cancel on an isolated run still records the worktree evidence', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeGit({
      detect: true,
      prepare: { path: '/proj/a/.dsh-worktrees/t-run', branch: 'task/t-run', baseCommit: 'abc' },
      collect: { headCommit: 'ggg', commits: [{ hash: 'ggg', subject: 'wip' }], commitsTotal: 1, dirtyFiles: [], dirtyFilesTotal: 0, changedFiles: 1 },
    })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git })

    expect((await svc.run('t-run', 'manual')).ok).toBe(true)
    expect((await svc.cancel('t-run')).ok).toBe(true)
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'cancelled')

    const execution = store.get('t-run')!.executions[0]!
    expect(execution.outcome).toBe('cancelled')
    expect(execution.commits).toEqual([{ hash: 'ggg', subject: 'wip' }])
  })

  it('degrade note distinguishes missing git binary from non-git directory; degraded framing warns', async () => {
    // git binary missing → the note names git, not the repo.
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeGit({ detect: false, binary: false })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git })
    expect((await svc.run('t-run', 'manual')).ok).toBe(true)
    let execution = store.get('t-run')!.executions[0]!
    expect(execution.isolationNote).toContain('git 不可用')
    const inject = agents.injects[0] as { content: Array<{ text: string }> }
    expect(inject.content[0]!.text).toContain('未能建立隔离')
    expect(inject.content[0]!.text).toContain('git status')

    // git present but the directory is not a repo → the note names the repo.
    const store2 = await storeWith(task({ isolation: 'worktree' }))
    const git2 = fakeGit({ detect: false, binary: true })
    const svc2 = new ExecutionService({ store: store2, agents: fakeAgents(), workspaces, events: fakeEvents(), now: () => 1_000, git: git2 })
    expect((await svc2.run('t-run', 'manual')).ok).toBe(true)
    execution = store2.get('t-run')!.executions[0]!
    expect(execution.isolationNote).toContain('不是 git 仓库')
  })
})

// ---------------------------------------------------------------------------
// 0.3.3 preset composition
// ---------------------------------------------------------------------------

describe('ExecutionService preset composition', () => {
  it('composes the session from the task preset: header records it, setup mounts it', async () => {
    const store = await storeWith(task({ presetId: 'liangshen' }))
    const agents = fakeAgents()
    const mounted: Array<{ ctx: unknown; preset: string }> = []
    const composeCalls: Array<string | undefined> = []
    const svc = new ExecutionService({
      store,
      agents,
      workspaces,
      events: fakeEvents(),
      now: () => 1_000,
      composeAgent: async (presetId) => {
        composeCalls.push(presetId)
        if (presetId === undefined) return undefined
        return {
          agentPreset: presetId,
          setup: async (ctx: unknown) => { mounted.push({ ctx, preset: presetId }) },
        }
      },
    })

    expect((await svc.run('t-run', 'manual')).ok).toBe(true)
    // The task's preset reached the composer.
    expect(composeCalls).toEqual(['liangshen'])
    // agents.create received the header marker AND the setup callback.
    expect(agents.created[0]!.agentPreset).toBe('liangshen')
    expect(typeof agents.created[0]!.setup).toBe('function')
    expect(agents.created[0]!.cwd).toBe('/proj/a')
  })

  it('undefined composeAgent or an undefined composition keeps the bare session (no header marker)', async () => {
    const store = await storeWith(task({}))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    expect((await svc.run('t-run', 'manual')).ok).toBe(true)
    expect(agents.created[0]!.agentPreset).toBeUndefined()
    expect(agents.created[0]!.setup).toBeUndefined()

    // composeAgent present but returning undefined (no roster) → same shape.
    const store2 = await storeWith(task({}))
    const agents2 = fakeAgents()
    const svc2 = new ExecutionService({ store: store2, agents: agents2, workspaces, events: fakeEvents(), now: () => 1_000, composeAgent: async () => undefined })
    expect((await svc2.run('t-run', 'manual')).ok).toBe(true)
    expect(agents2.created[0]!.agentPreset).toBeUndefined()
    expect(agents2.created[0]!.setup).toBeUndefined()
  })

  it('a broken preset fails the run through the existing failure path (no half-composed session)', async () => {
    const store = await storeWith(task({ presetId: 'ghost' }))
    const agents = fakeAgents()
    const svc = new ExecutionService({
      store,
      agents,
      workspaces,
      events: fakeEvents(),
      now: () => 1_000,
      composeAgent: async (presetId) => {
        // Missing preset: the presets service throws on resolve.
        if (presetId === 'ghost') throw new Error('no preset "ghost" in the roster')
        return undefined
      },
    })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('no preset "ghost"')

    // No session was created; the execution is failed and the task back to todo.
    expect(agents.created).toEqual([])
    const t = store.get('t-run')!
    expect(t.executions[0]!.outcome).toBe('failed')
    expect(t.executions[0]!.error).toContain('preset 组合失败')
    expect(t.status).toBe('todo')
  })
})

describe('SchedulerService', () => {
  it('advances and runs a due scheduled task, skips missed windows', async () => {    const now = Date.parse('2026-08-14T10:30:00Z') // arbitrary
    const scheduled = task({
      id: 't-cron',
      execution: normalizeExecution({ mode: 'scheduled', cron: '*/10 * * * *' }, now - 60_000), // due a minute ago
    })
    const store = await storeWith(scheduled)
    const runs: string[] = []
    const scheduler = new SchedulerService({
      store,
      execution: { run: async id => { runs.push(id); return { ok: true, executionId: 'e', sessionId: 's' } }, inFlight: () => 0 },
      now: () => now,
    })
    await scheduler.tick()
    expect(runs).toEqual(['t-cron'])
    const t = store.get('t-cron')!
    expect(t.execution.lastTriggeredAt).toBe(scheduled.execution.nextRunAt)
    expect(t.execution.nextRunAt).toBeGreaterThan(now)

    // A window missed by > 5 minutes advances without running.
    const stale = task({
      id: 't-missed',
      execution: normalizeExecution({ mode: 'scheduled', cron: '0 3 * * *' }, now - 8 * 60_000),
    })
    stale.execution.nextRunAt = now - 8 * 60_000
    const store2 = await storeWith(stale)
    const runs2: string[] = []
    const scheduler2 = new SchedulerService({
      store: store2,
      execution: { run: async id => { runs2.push(id); return { ok: true, executionId: 'e', sessionId: 's' } }, inFlight: () => 0 },
      now: () => now,
    })
    await scheduler2.tick()
    expect(runs2).toEqual([])
    expect(store2.get('t-missed')!.execution.nextRunAt).toBeGreaterThan(now)
  })

  it('leaves non-scheduled and running tasks alone', async () => {
    const now = 1_000_000
    const claimTask = task({ id: 't-claim' })
    const running = task({
      id: 't-busy',
      status: 'in_progress',
      execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: now - 1 },
    })
    const store = await storeWith(claimTask, running)
    const runs: string[] = []
    const scheduler = new SchedulerService({
      store,
      execution: { run: async id => { runs.push(id); return { ok: true, executionId: 'e', sessionId: 's' } }, inFlight: () => 0 },
      now: () => now,
    })
    await scheduler.tick()
    expect(runs).toEqual([])
  })

  it('durably queues a due task at capacity and dispatches it after the old missed window', async () => {
    let now = 1_000_000
    const due = task({
      id: 't-due',
      execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: now - 1 },
    })
    const store = await storeWith(due)
    const runs: string[] = []
    let inflight = 3
    const scheduler = new SchedulerService({
      store,
      execution: {
        run: async id => { runs.push(id); return { ok: true, executionId: 'e', sessionId: 's' } },
        inFlight: () => inflight,
      },
      now: () => now,
    })
    // At capacity the original window is persisted as queued, rather than
    // being left to become a false offline-missed window five minutes later.
    await scheduler.tick()
    expect(runs).toEqual([])
    expect(store.get('t-due')!.execution.queuedRunAt).toBe(now - 1)
    // Capacity frees up after the old five-minute missed threshold: the same
    // queued window still fires.
    now += 6 * 60_000
    inflight = 0
    await scheduler.tick()
    expect(runs).toEqual(['t-due'])
    expect(store.get('t-due')!.execution.queuedRunAt).toBeUndefined()
  })

  it('dispatches same-window backlog in stable FIFO batches', async () => {
    const now = 1_000_000
    const due = now - 1
    const store = await storeWith(
      task({ id: 't-c', execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: due } }),
      task({ id: 't-a', execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: due } }),
      task({ id: 't-b', execution: { mode: 'scheduled', cron: '* * * * *', nextRunAt: due } }),
    )
    const runs: string[] = []
    let inflight = 2
    const scheduler = new SchedulerService({
      store,
      execution: {
        run: async id => { runs.push(id); inflight += 1; return { ok: true, executionId: id, sessionId: id } },
        inFlight: () => inflight,
      },
      now: () => now,
      maxConcurrent: 2,
    })
    await scheduler.tick()
    expect(runs).toEqual([])
    expect(store.snapshot().tasks.every(t => t.execution.queuedRunAt === due)).toBe(true)

    inflight = 0
    await scheduler.tick()
    expect(runs).toEqual(['t-a', 't-b'])
    expect(store.get('t-c')!.execution.queuedRunAt).toBe(due)

    inflight = 0
    await scheduler.tick()
    expect(runs).toEqual(['t-a', 't-b', 't-c'])
  })
})

describe('R2/R3 settlement race regressions', () => {
  it('R2: a whenIdle rejection settles the execution as failed — never succeeded/in_review', async () => {
    const store = await storeWith(task())
    const agents: AgentsFace = {
      async create(options: { sessionId: string }) {
        return {
          agent: {
            id: options.sessionId,
            followup: () => {},
            inject: () => {},
            whenIdle: () => Promise.reject(new Error('driver died')),
          },
          dispose: async () => {},
        }
      },
    } as never
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)
    // The old code raced noteFailure against settle() and could commit the
    // SUCCESS settlement first: outcome 'succeeded' + auto-move to in_review
    // for a run that never reached quiescence. Now only the failure path
    // writes. Let its evidence+mutation chain commit.
    await waitFor(() => {
      const cur = store.get('t-run')!
      return cur.executions[0]!.outcome === 'failed' && cur.executions[0]!.error?.includes('quiescence') === true
    })

    const t = store.get('t-run')!
    expect(t.executions[0]!.outcome).toBe('failed')
    expect(t.executions[0]!.error).toContain('quiescence')
    expect(t.status).toBe('todo') // handed back, not auto-moved to in_review
    expect(t.comments.some(c => c.body.includes('执行失败'))).toBe(true)
  })

  it('R3: cancel during the startup window disposes the fresh agent and submits no work', async () => {
    const store = await storeWith(task())
    const disposed: string[] = []
    const followups: unknown[] = []
    let releaseCreate: (() => void) | undefined
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
    const agents: AgentsFace = {
      async create(options: { sessionId: string }) {
        await createGate
        return {
          agent: {
            id: options.sessionId,
            followup: (message: unknown) => { followups.push(message) },
            inject: () => {},
            whenIdle: () => new Promise<void>(() => { /* never settles */ }),
          },
          dispose: async () => { disposed.push(options.sessionId) },
        }
      },
    } as never
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })

    const running = svc.run('t-run', 'manual') // parks inside agents.create
    await waitFor(() => store.get('t-run')!.status === 'in_progress') // gate committed

    // A cancel inside the startup window: no runs entry exists yet, so the
    // old code had nothing to dispose — the soon-to-be-created agent became a
    // zombie working a cancelled card.
    const cancelResult = await svc.cancel('t-run')
    expect(cancelResult.ok).toBe(true)

    releaseCreate!()
    const result = await running
    expect(result.ok).toBe(false) // 'cancelled during startup'
    expect(disposed).toHaveLength(1) // the fresh agent WAS disposed
    expect(followups).toHaveLength(0) // no work was ever submitted
    const t = store.get('t-run')!
    expect(t.status).toBe('todo')
    expect(t.executions[0]!.outcome).toBe('cancelled')
  })
})

// ---------------------------------------------------------------------------
// 0.6.3 multi-repo mirror
// ---------------------------------------------------------------------------

/** Scripted per-repo git fake: prepare/collect behavior keyed by arguments. */
function fakeMirrorGit(opts: {
  detect?: boolean
  prepare?: (root: string, path: string, branch: string, mode?: string) => { path: string; branch: string; baseCommit: string; reused?: boolean } | undefined
  collect?: (path: string, base: string) => import('../src/host/git.ts').SettlementFacts
}) {
  const detectCalls: string[] = []
  const prepareCalls: Array<{ root: string; path: string; branch: string; mode?: string }> = []
  const collectCalls: Array<{ path: string; base: string }> = []
  return {
    detectCalls,
    prepareCalls,
    collectCalls,
    detect: async (root: string) => { detectCalls.push(root); return opts.detect ?? true },
    binaryAvailable: async () => true,
    prepareWorktree: async (root: string, path: string, branch: string, mode?: string) => {
      prepareCalls.push({ root, path, branch, mode })
      return opts.prepare?.(root, path, branch, mode)
    },
    collect: async (path: string, base: string) => {
      collectCalls.push({ path, base })
      return opts.collect?.(path, base) ?? { commits: [], commitsTotal: 0, dirtyFiles: [], dirtyFilesTotal: 0, changedFiles: 0 }
    },
    isAncestor: async () => false,
    merge: async () => {},
    removeWorktree: async (_root: string, _path: string) => 'removed' as const,
    deleteBranch: async () => {},
    dirtyLines: async () => [],
    showCommit: async () => undefined,
    showPathDiff: async () => undefined,
  }
}

/** Fake nested-repo scanner returning fixed relative paths. */
function fakeScanner(rels: string[]): import('../src/host/repos.ts').RepoScanner {
  return {
    findNestedRepos: async () => rels.map(rel => ({ relPath: rel, absPath: '/proj/a/' + rel })),
    clearCache: () => {},
  }
}

const MIRROR = '/proj/a/.dsh-worktrees/t-run'

describe('ExecutionService multi-repo mirror (0.6.3)', () => {
  it('mirrors root + nested repos: per-repo prepare, branches pinned, repos recorded, framing lists them', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeMirrorGit({
      prepare: (_root, path, branch) => ({ path, branch, baseCommit: path === MIRROR ? 'r0' : path.endsWith('dsh-taskboard') ? 't1' : 't2' }),
    })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner(['dsh-taskboard', 'dsh-devlaunch']) })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)

    // One worktree per repo, root first, each on the same task branch.
    expect(git.prepareCalls.map(c => c.path)).toEqual([
      MIRROR,
      MIRROR + '/dsh-taskboard',
      MIRROR + '/dsh-devlaunch',
    ])
    expect(git.prepareCalls.every(c => c.branch === 'task/Run-me+t-run')).toBe(true)

    // Branches pinned: legacy field for the root, map for the nested repos.
    const t = store.get('t-run')!
    expect(t.branch).toBe('task/Run-me+t-run')
    expect(t.branches).toEqual({ 'dsh-taskboard': 'task/Run-me+t-run', 'dsh-devlaunch': 'task/Run-me+t-run' })

    // Per-repo isolation facts recorded on the execution; flat fields carry the root.
    const execution = t.executions[0]!
    expect(execution.isolation).toBe('worktree')
    expect(execution.worktreePath).toBe(MIRROR)
    expect(execution.baseCommit).toBe('r0')
    expect(execution.repos).toHaveLength(3)
    expect(execution.repos!.map(r => r.repo)).toEqual(['', 'dsh-taskboard', 'dsh-devlaunch'])
    expect(execution.repos![0]!.baseCommit).toBe('r0')

    // Session cwd stays the project root; framing names the mirror.
    expect(agents.created[0]!.cwd).toBe('/proj/a')
    const inject = agents.injects[0] as { content: Array<{ text: string }> }
    const text = inject.content[0]!.text
    expect(text).toContain('多仓库镜像模式')
    expect(text).toContain(MIRROR + '/dsh-taskboard')
    expect(text).toContain('dsh-devlaunch')

    // Settlement: evidence collected PER REPO and dual-written.
    if (!result.ok) return
    agents.idle(result.sessionId)
    await waitFor(() => store.get('t-run')!.executions[0]!.outcome === 'succeeded')
    const settled = store.get('t-run')!.executions[0]!
    expect(settled.repos).toHaveLength(3)
    expect(settled.repos!.every(r => r.worktreePath.length > 0)).toBe(true)
  })

  it('a nested repo failing to prepare is SKIPPED (禁改), not a whole-run degrade', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeMirrorGit({
      prepare: (_root, path, branch) => {
        if (path.endsWith('dsh-devlaunch')) return undefined
        return { path, branch, baseCommit: path === MIRROR ? 'r0' : 't1' }
      },
    })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner(['dsh-taskboard', 'dsh-devlaunch']) })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)

    const execution = store.get('t-run')!.executions[0]!
    expect(execution.isolation).toBe('worktree') // NOT degraded
    expect(execution.repos).toHaveLength(2)
    expect(store.get('t-run')!.branches).toEqual({ 'dsh-taskboard': 'task/Run-me+t-run' })
    const inject = agents.injects[0] as { content: Array<{ text: string }> }
    const text = inject.content[0]!.text
    expect(text).toContain('未能建立镜像')
    expect(text).toContain('dsh-devlaunch')
    expect(text).toContain('严禁改动')
  })

  it('the FIRST (root) repo failing degrades the whole run (legacy semantics)', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeMirrorGit({
      prepare: () => undefined,
    })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner(['dsh-taskboard']) })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)

    const t = store.get('t-run')!
    const execution = t.executions[0]!
    expect(execution.isolation).toBe('none')
    expect(execution.isolationNote).toContain('worktree 准备失败')
    expect(execution.repos).toBeUndefined()
    expect(t.branch).toBeUndefined()
  })

  it('more repos than the mirror cap degrades with a readable note', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeMirrorGit({})
    const svc = new ExecutionService({
      store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git,
      scanner: fakeScanner(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']), // root + 8 > cap 8
    })

    const result = await svc.run('t-run', 'manual')
    expect(result.ok).toBe(true)
    const execution = store.get('t-run')!.executions[0]!
    expect(execution.isolation).toBe('none')
    expect(execution.isolationNote).toContain('镜像上限')
    expect(git.prepareCalls).toHaveLength(0)
  })

  it('a nested reuse refusal stops the whole run without cleaning the verified root', async () => {
    const store = await storeWith(task({ isolation: 'worktree', branch: 'task/x' }))
    const agents = fakeAgents()
    const git = fakeMirrorGit({ prepare: (_root, path, branch) => path === MIRROR ? { path, branch, baseCommit: 'kept', reused: true } : undefined })
    const removed: string[] = []
    git.removeWorktree = async (_root, path) => { removed.push(path); return 'removed' as const }
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner(['sub']) })
    try {
      expect((await svc.run('t-run', 'manual', { reuseWorktree: true })).ok).toBe(false)
      expect(git.prepareCalls.map(c => c.mode)).toEqual(['reuse', 'reuse'])
      expect(agents.created).toEqual([])
      expect(removed).toEqual([])
    } finally { svc.dispose() }
  })

  it('续跑 across the mirror: reuse mode per repo, resume wording in the framing', async () => {
    const store = await storeWith(task({ isolation: 'worktree' }))
    const agents = fakeAgents()
    const git = fakeMirrorGit({
      prepare: (_root, path, branch) => ({ path, branch, baseCommit: 'kept', reused: true }),
    })
    const svc = new ExecutionService({
      store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git,
      scanner: fakeScanner(['dsh-taskboard']),
    })

    const result = await svc.run('t-run', 'manual', { reuseWorktree: true })
    expect(result.ok).toBe(true)
    expect(git.prepareCalls[0]!.mode).toBe('reuse')
    expect(git.prepareCalls[1]!.mode).toBe('reuse')

    const execution = store.get('t-run')!.executions[0]!
    expect(execution.baseCommit).toBe('kept')
    expect(execution.repos!.every(r => r.baseCommit === 'kept')).toBe(true)
    const inject = agents.injects[0] as { content: Array<{ text: string }> }
    const text = inject.content[0]!.text
    expect(text).toContain('本次为续跑')
    expect(text).toContain('多仓库镜像模式')
  })
})

// ---------------------------------------------------------------------------
// Comment wake (issue #51 Plan A): deliver pending user comments to the
// task's conversation — run channel (cold start / resume / degrade) and live
// channel (still-settling session). Gate: in_review only.
// ---------------------------------------------------------------------------
describe('comment wake (issue #51 Plan A)', () => {
  /** An in_review card: two pending user comments, one agent comment, one already-delivered comment. */
  function reviewTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
    return task({
      id: 't-review',
      title: 'Review me',
      prompt: 'DO THE THING',
      status: 'in_review',
      comments: [
        { id: 'c1', body: '第一条留言', version: 1, createdAt: 100 },
        { id: 'c2', body: 'agent 回复', version: 1, createdAt: 110, threadId: 'session-abc' },
        { id: 'c3', body: '第二条留言', version: 1, createdAt: 120 },
        { id: 'c4', body: '已投递过的留言', version: 1, createdAt: 130, deliveredAt: 140, deliveredExecutionId: 'e-old' },
      ],
      ...overrides,
    })
  }

  /** fakeAgents plus an optional resumeScheduled stub recording its calls. */
  function fakeAgentsWithResume(opts: { degrade?: 'incompatible' | 'unresumable' } = {}): AgentsFace & {
    created: Array<{ sessionId: string }>
    followups: unknown[]
    injects: unknown[]
    idle: (sessionId?: string) => void
    disposedSessions: string[]
    resumeCalls: string[]
  } {
    const agents = fakeAgents()
    const resumeCalls: string[] = []
    // Double cast: the base fake has no resume surface; we graft one on.
    const face = agents as unknown as AgentsFace & {
      created: Array<{ sessionId: string }>
      followups: unknown[]
      injects: unknown[]
      idle: (sessionId?: string) => void
      disposedSessions: string[]
      resumeCalls: string[]
      resumeScheduled: unknown
    }
    face.resumeCalls = resumeCalls
    face.resumeScheduled = async (
      sessionId: string,
      _options: unknown,
      onDegrade?: (reason: 'incompatible' | 'unresumable') => void,
    ) => {
      if (opts.degrade !== undefined) {
        onDegrade?.(opts.degrade)
        return undefined
      }
      resumeCalls.push(sessionId)
      // A resumed conversation is NOT a fresh create — reuse the recording
      // sinks but with a never-resolving idle (settlement not under test).
      return {
        agent: {
          id: sessionId,
          followup: (message: unknown) => { agents.followups.push(message) },
          inject: (message: unknown) => { agents.injects.push(message) },
          whenIdle: () => new Promise<void>(() => { /* parked */ }),
        },
        dispose: async () => { agents.disposedSessions.push(sessionId) },
      }
    }
    return face
  }

  it('wakes a fresh run and appends every pending user comment verbatim', async () => {
    const store = await storeWith(reviewTask())
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    try {
      const result = await svc.deliverComments('t-review')
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.delivered).toBe('run')
      expect(result.count).toBe(2)
      // Fresh session (no history), review framing, and ONE merged user
      // message: N comments never become N bubbles (user decision 2026-10-23).
      expect(agents.created).toHaveLength(1)
      expect(JSON.stringify(agents.injects)).toContain('用户留言')
      expect(agents.followups).toHaveLength(1)
      const merged = JSON.stringify(agents.followups[0])
      expect(merged).toContain('用户共留言 2 条')
      expect(merged).toContain('第一条留言')
      expect(merged).toContain('----')
      expect(merged).toContain('第二条留言')
      // Agent comments and already-delivered ones never re-deliver.
      expect(merged).not.toContain('agent 回复')
      expect(merged).not.toContain('已投递过的留言')
      // Ledger: comments marked, wake trace left, card re-claimed, trigger recorded.
      const t = store.get('t-review')!
      expect(t.status).toBe('in_progress')
      expect(t.claimedBy).toBe(result.sessionId)
      expect(t.executions[0]!.trigger).toBe('comment')
      expect(t.comments.find(c => c.id === 'c1')!.deliveredExecutionId).toBe(t.executions[0]!.id)
      expect(t.comments.find(c => c.id === 'c3')!.deliveredAt).toBeDefined()
      expect(t.comments.find(c => c.id === 'c2')!.deliveredAt).toBeUndefined()
      expect(t.comments.find(c => c.id === 'c4')!.deliveredExecutionId).toBe('e-old')
      const woke = t.comments.find(c => c.systemKey === 'sys.commentWoke')
      expect(woke).toBeDefined()
      expect(woke!.threadId).toBe(result.sessionId)
    } finally { svc.dispose() }
  })

  it('continues the card conversation when the latest session can be resumed', async () => {
    const store = await storeWith(reviewTask({
      executions: [{ id: 'e1', trigger: 'manual', startedAt: 10, endedAt: 20, outcome: 'succeeded', sessionId: 'session-prev-1' }],
    }))
    const fake = fakeAgentsWithResume()
    const svc = new ExecutionService({ store, agents: fake, workspaces, events: fakeEvents(), now: () => 1_000 })
    try {
      const result = await svc.deliverComments('t-review')
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(fake.resumeCalls).toEqual(['session-prev-1'])
      expect(fake.created).toHaveLength(0)
      expect(fake.followups).toHaveLength(1)
      expect(JSON.stringify(fake.followups[0])).toContain('用户共留言 2 条')
      const t = store.get('t-review')!
      expect(t.claimedBy).toBe('session-prev-1')
      const wake = t.executions[t.executions.length - 1]!
      expect(wake.trigger).toBe('comment')
      expect(wake.sessionId).toBe('session-prev-1')
    } finally { svc.dispose() }
  })

  it('degrades to a fresh session with a note when the latest session cannot be resumed', async () => {
    const store = await storeWith(reviewTask({
      executions: [{ id: 'e1', trigger: 'manual', startedAt: 10, endedAt: 20, outcome: 'succeeded', sessionId: 'session-dead' }],
    }))
    const fake = fakeAgentsWithResume({ degrade: 'incompatible' })
    const svc = new ExecutionService({ store, agents: fake, workspaces, events: fakeEvents(), now: () => 1_000 })
    try {
      const result = await svc.deliverComments('t-review')
      expect(result.ok).toBe(true)
      expect(fake.resumeCalls).toHaveLength(0)
      expect(fake.created).toHaveLength(1)
      const t = store.get('t-review')!
      const wake = t.executions[t.executions.length - 1]!
      expect(wake.trigger).toBe('comment')
      expect(wake.reuseFallbackNote).toContain('incompatible')
      expect(fake.followups).toHaveLength(1)
    } finally { svc.dispose() }
  })

  it('refuses to wake a card that is not in review', async () => {
    for (const status of ['todo', 'in_progress', 'done', 'backlog'] as const) {
      const id = `t-${status}`
      const store = await storeWith(reviewTask({ id, status }))
      const agents = fakeAgents()
      const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
      try {
        const result = await svc.deliverComments(id)
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.error).toContain('in_review')
        expect(agents.created).toHaveLength(0)
        expect(store.get(id)!.comments.every(c => c.deliveredAt === undefined || c.id === 'c4')).toBe(true)
      } finally { svc.dispose() }
    }
  })

  it('refuses a backlog of zero pending comments', async () => {
    const store = await storeWith(reviewTask({ comments: [
      { id: 'c2', body: 'agent 回复', version: 1, createdAt: 110, threadId: 'session-abc' },
    ] }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    try {
      const result = await svc.deliverComments('t-review')
      expect(result).toEqual({ ok: false, error: '没有待投递的留言' })
      expect(agents.created).toHaveLength(0)
    } finally { svc.dispose() }
  })

  it('never delivers host system comments, even legacy ones without threadId', async () => {
    const store = await storeWith(reviewTask({ comments: [
      { id: 'c-sys', body: '[系统] 会话执行完毕，已自动进入待验收。', version: 1, createdAt: 150, systemKey: 'sys.sessionDone' },
    ] }))
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    try {
      const result = await svc.deliverComments('t-review')
      expect(result).toEqual({ ok: false, error: '没有待投递的留言' })
      expect(agents.created).toHaveLength(0)
      expect(agents.followups).toHaveLength(0)
    } finally { svc.dispose() }
  })

  it('wake trace does not count as the session handoff comment', async () => {
    const store = await storeWith(reviewTask())
    const agents = fakeAgents()
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000 })
    try {
      const result = await svc.deliverComments('t-review')
      if (!result.ok) throw new Error('wake failed')
      agents.idle(result.sessionId)
      await waitFor(() => store.get('t-review')!.executions.every(e => e.outcome !== 'running'))
      const t = store.get('t-review')!
      // The commentWoke trace carries the wake session's threadId, but the
      // handoff heuristic only counts real agent comments (no systemKey).
      expect(t.comments.find(c => c.systemKey === 'sys.endedNoHandoff')).toBeDefined()
      expect(t.comments.find(c => c.systemKey === 'sys.endedWithComment')).toBeUndefined()
      expect(t.status).toBe('in_review')
    } finally { svc.dispose() }
  })

  it('refuses live delivery when the running session is not tracked by this host', async () => {
    const store = await storeWith(reviewTask({
      executions: [{ id: 'e-run', trigger: 'manual', startedAt: 10, outcome: 'running', sessionId: 'session-orphan' }],
    }))
    const agents = fakeAgents()
    const svc = new ExecutionService({
      store, agents, workspaces, events: fakeEvents(), now: () => 1_000,
      liveAgent: () => ({ followup: () => {}, inject: () => {}, whenIdle: async () => {}, cancel: () => {} }) as never,
    })
    try {
      const result = await svc.deliverComments('t-review')
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).toContain('请先停止执行')
      expect(agents.created).toHaveLength(0)
    } finally { svc.dispose() }
  })

  it('appends comments to the still-settling conversation without a new execution', async () => {
    const live = task({ id: 't-live-review', title: 'Live review', prompt: 'WORK', status: 'todo' })
    const store = await storeWith(live)
    const agents = fakeAgents()
    const liveFollowups: unknown[] = []
    let liveSessionId: string | undefined
    const svc = new ExecutionService({
      store, agents, workspaces, events: fakeEvents(), now: () => 1_000,
      liveAgent: id => (id === liveSessionId
        ? { followup: (m: unknown) => { liveFollowups.push(m) }, inject: () => {}, whenIdle: async () => {}, cancel: () => {} } as never
        : undefined),
    })
    try {
      const run = await svc.run('t-live-review', 'manual')
      expect(run.ok).toBe(true)
      if (!run.ok) return
      liveSessionId = run.sessionId
      // The agent self-moved the card to in_review mid-run (protocol handoff).
      await store.mutate('task-moved', ledger => {
        const t = ledger.tasks[0]!
        t.status = 'in_review'
        t.comments.push(
          { id: 'c1', body: '验收意见一', version: 1, createdAt: 500 },
          { id: 'c2', body: '验收意见二', version: 1, createdAt: 510 },
        )
        return [t]
      })
      const result = await svc.deliverComments('t-live-review')
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.delivered).toBe('live')
      expect(result.count).toBe(2)
      expect(result.executionId).toBe(run.executionId)
      // Live channel follows the same ONE-message rule as the run channel.
      expect(liveFollowups).toHaveLength(1)
      const liveMerged = JSON.stringify(liveFollowups[0])
      expect(liveMerged).toContain('用户共留言 2 条')
      expect(liveMerged).toContain('验收意见一')
      expect(liveMerged).toContain('验收意见二')
      // No second execution; the card stays in review; comments are marked.
      const t = store.get('t-live-review')!
      expect(t.executions).toHaveLength(1)
      expect(t.status).toBe('in_review')
      expect(t.comments.find(c => c.id === 'c1')!.deliveredExecutionId).toBe(run.executionId)
      expect(t.comments.some(c => c.systemKey === 'sys.commentWoke')).toBe(false)
    } finally { svc.dispose() }
  })

  it('failed review wake keeps comments pending and the card in review', async () => {
    const store = await storeWith(reviewTask({ isolation: 'worktree', branch: 'task/x' }))
    const agents = fakeAgents()
    const git = fakeGit({ detect: true })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner([]) })
    try {
      expect((await svc.deliverComments('t-review')).ok).toBe(false)
      const t = store.get('t-review')!
      expect(t.status).toBe('in_review')
      expect(t.claimedBy).toBeUndefined()
      expect(t.comments.find(c => c.id === 'c1')!.deliveredAt).toBeUndefined()
      expect(t.comments.find(c => c.id === 'c3')!.deliveredAt).toBeUndefined()
      expect(agents.followups).toEqual([])
    } finally { svc.dispose() }
  })

  it('forces worktree reuse semantics on the wake run (the comments review previous work)', async () => {
    const isolated = reviewTask({
      isolation: 'worktree' as const,
      branch: 'task/review-me',
    })
    const store = await storeWith(isolated)
    const agents = fakeAgents()
    const git = fakeGit({ detect: true, prepare: { path: '/proj/a/.dsh-worktrees/review', branch: 'task/review-me', baseCommit: 'b1', reused: true } })
    const svc = new ExecutionService({ store, agents, workspaces, events: fakeEvents(), now: () => 1_000, git, scanner: fakeScanner([]) })
    try {
      const result = await svc.deliverComments('t-review')
      expect(result.ok).toBe(true)
      expect(git.prepareCalls).toHaveLength(1)
      expect(git.prepareCalls[0]!.mode).toBe('reuse')
    } finally { svc.dispose() }
  })
})
