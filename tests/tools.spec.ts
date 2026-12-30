/**
 * Tool-layer tests: outputs must be lossless JSON (no undefined-valued own
 * properties) — the agent loop's output validation rejects undefined values
 * even though JSON.stringify would silently drop them (a real E2E bug:
 * `value is not lossless JSON` on taskboard_move/list).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerTaskboardTools, workspaceFace, type WorkspaceFace } from '../src/host/tools.ts'
import { TaskStore } from '../src/host/store.ts'

let dir: string
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'tb-tools-')) })
afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

const workspaces: WorkspaceFace = {
  resolveByPath: async path => (path === '/proj/a' ? { id: 'ws-a' } : undefined),
  get: id => (id === 'ws-a' ? { id: 'ws-a', path: '/proj/a', title: 'A' } : undefined),
  list: () => [{ id: 'ws-a', path: '/proj/a', title: 'A' }],
}

describe('workspaceFace (#140)', () => {
  it('reads legacy path and title getters without an environment store', () => {
    class Project {
      id = 'ws-a'
      get path() { return dir }
      get title() { return 'A' }
    }
    const project = new Project()
    const face = workspaceFace({ get: () => project, list: () => [project] } as never)
    const expected = { id: 'ws-a', title: 'A', path: dir }
    expect(face.get('ws-a')).toEqual(expected)
    expect(face.list()).toEqual([expected])
  })

  it('isolates unavailable environments without falling back to a stale path', () => {
    const projects = ['missing', 'empty', 'valid'].map(id => ({
      id, title: id, defaultEnvironmentId: 'env-' + id, path: join(dir, 'stale'),
    }))
    const face = workspaceFace({
      get: (id: string) => projects.find(p => p.id === id),
      list: () => projects,
      environments: {
        mainDirectory(id: string) {
          if (id === 'env-missing') throw new Error('unknown environment')
          return id === 'env-valid' ? dir : ''
        },
      },
    } as never)
    expect(face.get('missing')).toBeUndefined()
    expect(face.get('empty')).toBeUndefined()
    expect(face.list()).toEqual([{ id: 'valid', title: 'valid', path: dir }])
  })
})

/** Reject undefined-valued own properties anywhere in a tool output. */
function assertLossless(value: unknown, path = '$'): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertLossless(item, `${path}[${i}]`))
    return
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child === undefined) throw new Error(`undefined value at ${path}.${key}`)
    assertLossless(child, `${path}.${key}`)
  }
}

/** Build the tool set and a fake agent exec context. */
async function setup(deps: { modelProviders?: () => string[] | undefined; ready?: () => Promise<void> } = {}) {
  const store = new TaskStore({ file: join(dir, `led-${Math.random().toString(36).slice(2)}.json`) })
  const registered: Array<Record<string, unknown>> = []
  const disposers = registerTaskboardTools(
    { tools: { register: tool => { registered.push(tool); return () => {} } } },
    { store, workspaces, now: () => 7_000, ...deps },
  )
  const tool = (name: string): {
    execute(args: unknown, exec: unknown): Promise<unknown>
    output: { render(args: unknown, value: unknown): Array<{ type: string; text: string }> }
  } =>
    registered.find(t => t.name === name) as never
  const exec = { agent: { id: 'session-1', session: { header: { cwd: '/proj/a' } } } }
  return { store, disposers, tool, exec }
}

describe('taskboard tool outputs', () => {
  it('omits a team projection from the claim queue but accepts its session report', async () => {
    const { tool, exec, store } = await setup()
    const result = await tool('taskboard_create').execute({ title: 'Team', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }
    const { id } = result.task
    await store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === id)!
      task.teamProjection = true
      return [task]
    })
    expect(await tool('taskboard_list').execute({ status: 'todo' }, exec)).toMatchObject({ tasks: [] })
    await expect(tool('taskboard_move').execute({ id, ifVersion: 1, status: 'in_progress' }, exec)).rejects.toThrow('team_projection_restricted')
    await store.mutate('execution-recorded', ledger => {
      const task = ledger.tasks.find(t => t.id === id)!
      task.executions.push({ id: 'execution-1', trigger: 'manual', sessionId: exec.agent.id, outcome: 'running' })
      return [task]
    })
    await tool('taskboard_execution_report').execute({ summary: 'Verified' }, exec)
    expect(store.get(id)?.executions[0]?.report?.summary).toBe('Verified')
  })

  it('skips dependency checks and hides derived status when disabled', async () => {
    const { tool, exec, store } = await setup()
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: true }; return [] })
    const a = (await tool('taskboard_create').execute({ title: 'A', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }).task.id
    const c = (await tool('taskboard_create').execute({ title: 'C', workspaceId: 'ws-a', urgency: 'normal', blockedBy: [a] }, exec) as { task: { id: string } }).task.id
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: false }; return [] })
    const listed = await tool('taskboard_list').execute({}, exec)
    expect(tool('taskboard_list').output.render({}, listed)[0]!.text).not.toContain('前置')
    await tool('taskboard_delete').execute({ id: a, ifVersion: 1 }, exec)
    await tool('taskboard_move').execute({ id: c, ifVersion: 1, status: 'in_progress' }, exec)
    expect(store.get(c)?.blockedBy).toEqual([a])
  })
  it('enforces live dependencies and protects referenced tasks without changing the downstream version', async () => {
    const { tool, exec, store } = await setup()
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: true }; return [] })
    const create = async (title: string, blockedBy?: string[]) => (await tool('taskboard_create').execute({ title, workspaceId: 'ws-a', urgency: 'normal', ...(blockedBy ? { blockedBy } : {}) }, exec) as { task: { id: string } }).task.id
    const a = await create('A')
    const b = await create('B')
    const c = await create('C', [a, b])
    await expect(tool('taskboard_delete').execute({ id: a, ifVersion: 1 }, exec)).rejects.toThrow('C')
    await expect(tool('taskboard_update').execute({ id: a, ifVersion: 1, blockedBy: [c] }, exec)).rejects.toThrow('cycle')
    await expect(tool('taskboard_move').execute({ id: c, status: 'in_progress', ifVersion: 1 }, exec)).rejects.toThrow('dependency_blocked')
    await store.mutate('task-moved', ledger => { ledger.tasks.find(t => t.id === a)!.status = 'in_review'; return [] })
    await expect(tool('taskboard_move').execute({ id: c, status: 'in_progress', ifVersion: 1 }, exec)).rejects.toThrow('B')
    await store.mutate('task-moved', ledger => { ledger.tasks.find(t => t.id === b)!.status = 'in_review'; return [] })
    await tool('taskboard_move').execute({ id: c, status: 'in_progress', ifVersion: 1 }, exec)
    expect(store.get(c)?.status).toBe('in_progress')
    await store.mutate('task-moved', ledger => { ledger.tasks.find(t => t.id === a)!.status = 'todo'; return [] })
    const got = await tool('taskboard_get').execute({ id: c }, exec)
    expect(tool('taskboard_get').output.render({}, got)[0]!.text).toContain('等待中')
    expect(store.get(c)?.status).toBe('in_progress')
  })
  it('serializes concurrent dependency edits and honors the agent gate setting', async () => {
    const { tool, exec, store } = await setup()
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: true }; return [] })
    const make = async (title: string) => (await tool('taskboard_create').execute({ title, workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }).task.id
    const a = await make('A')
    const b = await make('B')
    const results = await Promise.allSettled([
      tool('taskboard_update').execute({ id: a, ifVersion: 1, blockedBy: [b] }, exec),
      tool('taskboard_update').execute({ id: b, ifVersion: 1, blockedBy: [a] }, exec),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const dependent = store.snapshot().tasks.find(t => (t.blockedBy?.length ?? 0) > 0)!
    await expect(tool('taskboard_move').execute({ id: dependent.id, ifVersion: dependent.version, status: 'in_progress' }, exec)).rejects.toThrow('dependency_blocked')
    await store.mutate('settings-updated', ledger => { ledger.settings = { dependenciesEnabled: true, dependencyGates: { agent: false } }; return [] })
    await tool('taskboard_move').execute({ id: dependent.id, ifVersion: dependent.version, status: 'in_progress' }, exec)
  })
  it('lets agents report and clear a human wait without changing generic blocking', async () => {
    const { tool, exec, store } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Human wait', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }
    const id = created.task.id
    await tool('taskboard_update').execute({ id, ifVersion: 1, blocked: true, waitingForHuman: true, waitingReason: 'Confirm the environment' }, exec)
    const got = await tool('taskboard_get').execute({ id }, exec)
    expect(tool('taskboard_get').output.render({}, got)[0]!.text).toContain('Confirm the environment')
    const listed = await tool('taskboard_list').execute({}, exec)
    expect(tool('taskboard_list').output.render({}, listed)[0]!.text).toContain('待人工')
    await tool('taskboard_update').execute({ id, ifVersion: 2, waitingForHuman: false }, exec)
    expect(store.get(id)).toMatchObject({ blocked: true, waitingForHuman: false })
    expect(store.get(id)?.waitingReason).toBeUndefined()
  })
  it('omits archived sessions from a project session picker', () => {
    const archived = ['session-b']
    const project = { id: 'ws-a', path: '/proj/a', title: 'A', sessionIds: ['session-a', 'session-b'] }
    const registry = {
      get: (id: string) => id === project.id ? project : undefined,
      list: () => [project],
      get archivedSessionIds() { return archived },
    } as unknown as Parameters<typeof workspaceFace>[0]
    const face = workspaceFace(registry)
    expect(face.sessionIds?.('ws-a')).toEqual(['session-a'])
    expect(face.sessionIds?.('missing')).toBeUndefined()
    archived.length = 0
    expect(face.sessionIds?.('ws-a')).toEqual(['session-a', 'session-b'])
  })

  it('registers schemas before runtime dependencies are ready and gates execution', async () => {
    const readyError = new Error('taskboard_not_ready: workspace service is starting')
    const { tool, exec } = await setup({ ready: async () => { throw readyError } })
    await expect(tool('taskboard_list').execute({}, exec)).rejects.toBe(readyError)
  })

  it('renders carry the model-facing facts (id + version) — not one-line summaries', async () => {
    // Regression: the registry feeds output.render() to the MODEL (result.content);
    // a terse render starves the agent (it had to guess versions from error text).
    const { disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute(
      { title: 'Render contract', workspaceId: 'ws-a', urgency: 'urgent', description: 'd1', prompt: 'p1' }, exec,
    )
    const id = (created as { task: { id: string } }).task.id

    // get: full detail — id, version, prompt, comment stream all present.
    const got = await tool('taskboard_get').execute({ id }, exec)
    const gotText = tool('taskboard_get').output.render({ id }, got)[0]!.text
    expect(gotText).toContain(id)
    expect(gotText).toMatch(/v\d+/)
    expect(gotText).toContain('p1')
    expect(gotText).toContain('执行 Prompt')

    // list: per-task lines with id + version.
    const listed = await tool('taskboard_list').execute({}, exec)
    const listText = tool('taskboard_list').output.render({}, listed)[0]!.text
    expect(listText).toContain(id)
    expect(listText).toMatch(/v\d+/)

    // claim first (in-project session), then the real-world chain:
    // comment bumps the version AND echoes it → move chains without re-read.
    await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, exec)
    const commented = await tool('taskboard_comment_add').execute({ id, body: '交接评论' }, exec)
    const commentText = tool('taskboard_comment_add').output.render({}, commented)[0]!.text
    expect(commentText).toContain('v3') // create v1 → claim v2 → comment v3, echoed
    expect(commentText).toContain(id)

    const moved = await tool('taskboard_move').execute({ id, status: 'in_review', ifVersion: 3 }, exec)
    const movedText = tool('taskboard_move').output.render({}, moved)[0]!.text
    expect(movedText).toContain(id)
    expect(movedText).toContain('v4')
    for (const dispose of disposers) dispose()
  })

  it('get render carries each checklist (DoD) item id — so check/uncheck needs no guessing', async () => {
    // Regression: taskDetail() previously rendered only "☐ text" for DoD items,
    // so an agent reading taskboard_get could never derive the `itemId` that
    // taskboard_checklist requires — it had to guess and hit not_found.
    const { disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute(
      { title: 'DoD ids', workspaceId: 'ws-a', urgency: 'normal', checklist: ['复现', '修复'] }, exec,
    )
    const id = (created as { task: { id: string } }).task.id
    const got = await tool('taskboard_get').execute({ id }, exec) as { task: { checklist: Array<{ id: string; text: string }> } }
    const gotText = tool('taskboard_get').output.render({ id }, got)[0]!.text

    expect(got.task.checklist).toHaveLength(2)
    // Every item id the agent needs for taskboard_checklist appears verbatim.
    for (const item of got.task.checklist) expect(gotText).toContain(item.id)
    // Index position is present too, mirroring the taskboard_checklist output.
    expect(gotText).toContain('[1] 复现')
    expect(gotText).toContain('[2] 修复')
    for (const dispose of disposers) dispose()
  })

  it('every tool returns lossless JSON (no undefined-valued fields)', async () => {
    const { disposers, tool, exec } = await setup()

    const created = await tool('taskboard_create').execute(
      { title: 'Lossless', workspaceId: 'ws-a', urgency: 'normal', description: 'd' }, exec,
    )
    assertLossless(created)
    const id = (created as { task: { id: string } }).task.id

    // list over a task with NO executions/comments (summarize's sparse fields).
    assertLossless(await tool('taskboard_list').execute({}, exec))
    assertLossless(await tool('taskboard_list').execute({ status: 'todo' }, exec))
    assertLossless(await tool('taskboard_get').execute({ id }, exec))
    assertLossless(await tool('taskboard_comments').execute({ id }, exec))

    // comment + move: outputs after sparse-field mutations.
    assertLossless(await tool('taskboard_comment_add').execute({ id, body: 'b' }, exec))
    const read = await tool('taskboard_get').execute({ id }, exec)
    const version = (read as { task: { version: number } }).task.version
    assertLossless(await tool('taskboard_update').execute({ id, ifVersion: version, blocked: true }, exec))
    const reread = await tool('taskboard_get').execute({ id }, exec)
    const version2 = (reread as { task: { version: number } }).task.version
    assertLossless(await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: version2 }, exec))
    assertLossless(await tool('taskboard_delete').execute({ id, ifVersion: version2 + 1 }, exec))

    for (const dispose of disposers) dispose()
  })

  it('rejects a cross-project claim with workspace_mismatch', async () => {
    const { disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute(
      { title: 'Claim guard', workspaceId: 'ws-a', urgency: 'normal' }, exec,
    )
    const id = (created as { task: { id: string } }).task.id
    const outsider = { agent: { id: 'session-2', session: { header: { cwd: 'C:/elsewhere' } } } }
    await expect(tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, outsider))
      .rejects.toThrow(/workspace_mismatch/)
    for (const dispose of disposers) dispose()
  })

  it('rejects the done move for agents and in-project claims succeed', async () => {
    const { disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute(
      { title: 'Done gate', workspaceId: 'ws-a', urgency: 'normal' }, exec,
    )
    const id = (created as { task: { id: string } }).task.id
    await expect(tool('taskboard_move').execute({ id, status: 'done', ifVersion: 1 }, exec))
      .rejects.toThrow(/forbidden/)
    const moved = await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, exec)
    expect((moved as { task: { status: string } }).task.status).toBe('in_progress')
    for (const dispose of disposers) dispose()
  })

  it('tracks the claim explicitly: claim records the holder; handoff releases it', async () => {
    const { disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute(
      { title: 'Claim life', workspaceId: 'ws-a', urgency: 'normal' }, exec,
    )
    const id = (created as { task: { id: string } }).task.id
    await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, exec)
    let got = await tool('taskboard_get').execute({ id }, exec) as { task: { claimedBy?: string; version: number } }
    expect(got.task.claimedBy).toBe('session-1')

    // The holding session itself may hand off — and the move releases the hold.
    const moved = await tool('taskboard_move').execute({ id, status: 'in_review', ifVersion: got.task.version }, exec)
    expect((moved as { task: { status: string } }).task.status).toBe('in_review')
    got = await tool('taskboard_get').execute({ id }, exec) as { task: { claimedBy?: string; version: number } }
    expect(got.task.claimedBy).toBeUndefined()
    for (const dispose of disposers) dispose()
  })

  it('validates pinned models structurally and against registered providers', async () => {
    const { disposers, tool, exec } = await setup({ modelProviders: () => ['deepseek', 'openai'] })
    // malformed: missing model id
    await expect(tool('taskboard_create').execute(
      { title: 'M1', workspaceId: 'ws-a', urgency: 'normal', model: { provider: 'deepseek' } }, exec,
    )).rejects.toThrow('invalid_input')
    // well-formed but the provider has no registered route
    await expect(tool('taskboard_create').execute(
      { title: 'M2', workspaceId: 'ws-a', urgency: 'normal', model: { provider: 'ghost', model: 'x' } }, exec,
    )).rejects.toThrow('no registered route')
    // registered provider passes and is trimmed
    const ok = await tool('taskboard_create').execute(
      { title: 'M3', workspaceId: 'ws-a', urgency: 'normal', model: { provider: ' deepseek ', model: ' reasoner ' } }, exec,
    ) as { task: { model?: { provider: string; model: string } } }
    expect(ok.task.model).toEqual({ provider: 'deepseek', model: 'reasoner' })
    for (const dispose of disposers) dispose()
  })
})

// ---------------------------------------------------------------- 0.5.0
describe('taskboard_create default isolation (0.5.0 board settings)', () => {
  it('inherits board model/effort/preset, explicit choices win, and reset does not rewrite old tasks', async () => {
    const { disposers, tool, exec, store } = await setup({ modelProviders: () => ['deepseek'] })
    const defaultModel = { provider: 'deepseek', model: 'reasoner', reasoningEffort: 'high' }
    await store.mutate('settings-updated', ledger => {
      ledger.settings = { defaultModel, defaultPresetId: 'standard' }
      return []
    })
    const create = async (extra: object = {}) => {
      const result = await tool('taskboard_create').execute({ title: 'Defaults', workspaceId: 'ws-a', urgency: 'normal', ...extra }, exec) as { task: { id: string } }
      assertLossless(result)
      return store.get(result.task.id)!
    }
    const inherited = await create()
    expect(inherited.model).toEqual(defaultModel)
    expect(inherited.presetId).toBe('standard')
    const explicit = await create({ model: { provider: 'deepseek', model: 'chat' }, presetId: 'custom' })
    expect(explicit.model).toEqual({ provider: 'deepseek', model: 'chat' })
    expect(explicit.presetId).toBe('custom')
    expect((await create({ presetId: '' })).presetId).toBeUndefined()
    await store.mutate('settings-updated', ledger => { ledger.settings = {}; return [] })
    expect(store.get(inherited.id)?.model).toEqual(defaultModel)
    expect(store.get(inherited.id)?.presetId).toBe('standard')
    const reset = await create()
    expect(reset.model).toBeUndefined()
    expect(reset.presetId).toBeUndefined()
    for (const dispose of disposers) dispose()
  })

  it('omitted isolation materializes the board default (factory none); explicit wins; invalid rejected', async () => {
    const { disposers, tool, exec, store } = await setup()

    // Factory default (no settings record): 原目录执行. Create responses are
    // summaries (no isolation field) — assert on the persisted record.
    const a = await tool('taskboard_create').execute(
      { title: 'Default none', workspaceId: 'ws-a', urgency: 'normal' }, exec,
    ) as { task: { id: string } }
    expect(store.get(a.task.id)!.isolation).toBe('none')

    // The board setting switches the default for NEW tasks.
    await store.mutate('settings-updated', ledger => {
      ledger.settings = { defaultIsolation: 'worktree' }
      return []
    })
    const b = await tool('taskboard_create').execute(
      { title: 'Default wt', workspaceId: 'ws-a', urgency: 'normal' }, exec,
    ) as { task: { id: string } }
    expect(store.get(b.task.id)!.isolation).toBe('worktree')

    // An explicit argument wins over the board default.
    const c = await tool('taskboard_create').execute(
      { title: 'Explicit none', workspaceId: 'ws-a', urgency: 'normal', isolation: 'none' }, exec,
    ) as { task: { id: string } }
    expect(store.get(c.task.id)!.isolation).toBe('none')

    // Invalid values still rejected.
    await expect(tool('taskboard_create').execute(
      { title: 'Bad', workspaceId: 'ws-a', urgency: 'normal', isolation: 'docker' }, exec,
    )).rejects.toThrow('isolation must be')

    for (const dispose of disposers) dispose()
  })
})

describe('taskboard permission settings (Issue #28)', () => {
  it('materializes the board default on create and allows explicit create/update overrides', async () => {
    const { disposers, tool, exec, store } = await setup()
    await store.mutate('settings-updated', ledger => {
      ledger.settings = { ...ledger.settings, defaultPermission: 'danger-full-access' }
      return []
    })

    const inherited = await tool('taskboard_create').execute(
      { title: 'Inherited permission', workspaceId: 'ws-a', urgency: 'normal' }, exec,
    ) as { task: { id: string } }
    expect(store.get(inherited.task.id)!.permission).toBe('danger-full-access')

    const explicit = await tool('taskboard_create').execute(
      { title: 'Explicit permission', workspaceId: 'ws-a', urgency: 'normal', permission: 'read-only' }, exec,
    ) as { task: { id: string } }
    expect(store.get(explicit.task.id)!.permission).toBe('read-only')

    await tool('taskboard_update').execute(
      { id: explicit.task.id, ifVersion: 1, permission: 'workspace-write' }, exec,
    )
    expect(store.get(explicit.task.id)!.permission).toBe('workspace-write')
    await expect(tool('taskboard_update').execute(
      { id: explicit.task.id, ifVersion: 2, permission: 'root' }, exec,
    )).rejects.toThrow('permission must be')

    for (const dispose of disposers) dispose()
  })
})

describe('R1 regression: writes guard inside the serial queue', () => {
  it('two simultaneous comments both land (no blind overwrite of a pre-read clone)', async () => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Race', workspaceId: 'ws-a', urgency: 'normal' }, exec)
    const id = (created as { task: { id: string } }).task.id

    // Promise.all drives both executes synchronously to their first await.
    // The old code pre-read the task outside the mutation: the second writer
    // cloned it BEFORE the first mutation published (the persist window) and
    // then blind-overwrote the whole record — one comment vanished while both
    // calls reported success. The guards now run on the fresh draft inside
    // the queue, so both appends survive.
    const [a, b] = await Promise.all([
      tool('taskboard_comment_add').execute({ id, body: 'A' }, exec),
      tool('taskboard_comment_add').execute({ id, body: 'B' }, exec),
    ]) as [{ comment: { id: string } }, { comment: { id: string } }]
    expect(a.comment.id).toBeTruthy()
    expect(b.comment.id).toBeTruthy()

    const task = store.get(id)!
    expect(task.comments.map(c => c.body)).toEqual(['A', 'B'])
    expect(task.version).toBe(3) // create v1 + one bump per comment
    for (const dispose of disposers) dispose()
  })

  it('a stale ifVersion update cannot overwrite a newer write', async () => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Stale', workspaceId: 'ws-a', urgency: 'normal' }, exec)
    const id = (created as { task: { id: string } }).task.id

    // The agent holds v1; a GUI comment bumps the task to v2 before the
    // update's mutation runs — it must fail with version_conflict instead of
    // clobbering the comment from the stale clone.
    await store.mutate('comment-added', ledger => {
      const t = ledger.tasks.find(x => x.id === id)!
      t.comments.push({ id: 'c-gui', body: 'GUI comment', version: 1, createdAt: 7_000 })
      t.version += 1
      return [t]
    })
    await expect(tool('taskboard_update').execute({ id, ifVersion: 1, title: 'Clobber' }, exec))
      .rejects.toThrow('stale version 1 (current 2)')
    const after = store.get(id)!
    expect(after.title).toBe('Stale')
    expect(after.comments.map(c => c.body)).toEqual(['GUI comment'])
    for (const dispose of disposers) dispose()
  })

  it.each([
    ['taskboard_move', '/proj/a'],
    ['taskboard_move', '/proj/b'],
    ['taskboard_delete', '/proj/a'],
    ['taskboard_delete', '/proj/b'],
  ] as const)('%s refuses another session holding a task (caller cwd %s)', async (name, cwd) => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Held task', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }
    const id = created.task.id
    await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, exec)
    const before = await readFile(store.location(), 'utf8')
    const outsider = { agent: { id: 'session-2', session: { header: { cwd } } } }
    const args = { id, ifVersion: 2, ...(name === 'taskboard_move' ? { status: 'in_review' } : {}) }
    await expect(tool(name).execute(args, outsider))
      .rejects.toThrow(/forbidden: task is held by session session-1/)
    expect(await readFile(store.location(), 'utf8')).toBe(before)
    expect(store.get(id)).toMatchObject({ status: 'in_progress', claimedBy: 'session-1', version: 2, executions: [] })
    expect(store.get(id)!.trashedAt).toBeUndefined()
    for (const dispose of disposers) dispose()
  })

  it('lets the holder soft-delete an idle claimed task and keeps the version guard', async () => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Own claim', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }
    const id = created.task.id
    await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, exec)
    await expect(tool('taskboard_delete').execute({ id, ifVersion: 1 }, exec)).rejects.toThrow(/version_conflict/)
    expect(store.get(id)!.claimedBy).toBe('session-1')
    expect(store.get(id)!.trashedAt).toBeUndefined()
    expect(await tool('taskboard_delete').execute({ id, ifVersion: 2 }, exec)).toEqual({ trashed: true })
    expect(store.get(id)).toMatchObject({ trashedAt: 7_000, version: 3 })
    expect(store.get(id)!.claimedBy).toBeUndefined()
    expect(store.get(id)!.claimedAt).toBeUndefined()
    for (const dispose of disposers) dispose()
  })

  it('keeps unclaimed tasks deletable by another project session', async () => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Unclaimed task', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }
    const outsider = { agent: { id: 'session-2', session: { header: { cwd: '/proj/b' } } } }
    expect(await tool('taskboard_delete').execute({ id: created.task.id, ifVersion: 1 }, outsider)).toEqual({ trashed: true })
    expect(store.get(created.task.id)!.trashedAt).toBe(7_000)
    for (const dispose of disposers) dispose()
  })

  it('checks the latest on-disk holder when deleting through a stale store', async () => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Fresh holder check', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }
    const id = created.task.id
    await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, exec)
    const otherStore = new TaskStore({ file: store.location() })
    await otherStore.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === id)!
      task.claimedBy = 'session-2'
      task.version += 1
      return [task]
    })
    expect(store.get(id)!.claimedBy).toBe('session-1')
    const before = await readFile(store.location(), 'utf8')
    await expect(tool('taskboard_delete').execute({ id, ifVersion: 3 }, exec))
      .rejects.toThrow(/forbidden: task is held by session session-2/)
    expect(await readFile(store.location(), 'utf8')).toBe(before)
    for (const dispose of disposers) dispose()
  })

  it('refuses to delete even the holder\'s task while an execution is running', async () => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Own live run', workspaceId: 'ws-a', urgency: 'normal' }, exec) as { task: { id: string } }
    const id = created.task.id
    await tool('taskboard_move').execute({ id, status: 'in_progress', ifVersion: 1 }, exec)
    await store.mutate('execution-recorded', ledger => {
      const task = ledger.tasks.find(t => t.id === id)!
      task.executions.push({ id: 'e-held', trigger: 'manual', outcome: 'running' })
      task.version += 1
      return [task]
    })
    await expect(tool('taskboard_delete').execute({ id, ifVersion: 3 }, exec)).rejects.toThrow('正在运行')
    expect(store.get(id)!.claimedBy).toBe('session-1')
    expect(store.get(id)!.trashedAt).toBeUndefined()
    for (const dispose of disposers) dispose()
  })

  it('S5: soft-delete refuses while an execution of the task is running', async () => {
    const { store, disposers, tool, exec } = await setup()
    const created = await tool('taskboard_create').execute({ title: 'Live run', workspaceId: 'ws-a', urgency: 'normal' }, exec)
    const id = (created as { task: { id: string } }).task.id
    await store.mutate('execution-recorded', ledger => {
      const t = ledger.tasks.find(x => x.id === id)!
      t.executions.push({ id: 'e-1', trigger: 'manual', startedAt: 7_000, outcome: 'running' })
      t.version += 1
      return [t]
    })
    await expect(tool('taskboard_delete').execute({ id, ifVersion: 2 }, exec))
      .rejects.toThrow('正在运行')
    expect(store.get(id)!.trashedAt).toBeUndefined()
    for (const dispose of disposers) dispose()
  })
})
