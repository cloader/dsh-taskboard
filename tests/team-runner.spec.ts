import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskStore } from '../src/host/store.ts'
import { changeTask } from '../src/host/team-domain.ts'
import { TeamRunner } from '../src/host/team-runner.ts'
import { TEAM_REQUEST_MAX_BYTES, type TeamCommand, type TeamView } from '../src/shared/team.ts'

const directories: string[] = []
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'team-runner-'))
  directories.push(dir)
  const store = new TaskStore({ file: join(dir, 'ledger.json') })
  const view: TeamView = {
    mode: 'client', serverId: 'server', name: '', endpoint: '', discoverable: false, identity: 'm', requests: [],
    members: [{ id: 'm', name: '', active: true }], online: true, pending: 0,
    bindings: [{ space: 'm', projectKey: 'p', workspaceId: 'local', automatic: false }],
    tasks: [{
      id: 't', title: 'Task', description: '', projectKey: 'p', space: 'm', holder: 'm', claimId: 'c',
      version: 1, status: 'in_progress', blocked: false, waiting: false, reason: '', comments: [], checklist: [], runs: [],
    }],
  }
  const task = view.tasks[0]!
  const snapshot = () => structuredClone(view)
  const sent: TeamCommand[] = []
  const send = async (cmd: TeamCommand): Promise<TeamView> => {
    sent.push(cmd)
    changeTask(view.tasks, cmd, 'm', ['m'], Date.now())
    return snapshot()
  }
  const run = vi.fn(async (id: string) => {
    await store.mutate('execution-recorded', ledger => {
      const local = ledger.tasks.find(t => t.id === id)!
      local.executions.push({ id: 'execution', trigger: 'manual', outcome: 'running',
        sessionId: 'session-m',
        report: { summary: 'done', changedFiles: [], checks: [], artifacts: [], risk: '' } })
      return [local]
    })
    return { ok: true, executionId: 'execution' }
  })
  const settle = () => store.mutate('execution-recorded', ledger => {
    const local = ledger.tasks[0]!
    local.executions[0]!.outcome = 'succeeded'
    return [local]
  })
  const options = { file: join(dir, 'runner.json'), store, exists: (id: string) => id === 'local', send, run }
  return { options, task, view, snapshot, sent, settle, run, send, store }
}

describe('TeamRunner', () => {
  it('serializes independent hosts sharing one journal and recovers the same execution', async () => {
    const { options, snapshot, run, sent, settle, task } = await fixture()
    const first = new TeamRunner(options)
    const second = new TeamRunner({ ...options, store: new TaskStore({ file: options.store.location() }) })
    await Promise.all([first.start(snapshot(), 't'), second.start(snapshot(), 't')])
    expect(run).toHaveBeenCalledTimes(1)
    first.dispose()
    await settle()
    await second.tick(snapshot())
    expect(sent.map(c => c.op)).toEqual(['start', 'progress', 'submit'])
    expect(sent[1]).toMatchObject({ sequence: 1, outcome: 'succeeded' })
    expect(task.status).toBe('in_review')
    expect(second.pending()).toBe(0)
  })

  it('serializes two operating-system processes against the same journal', async () => {
    const { options, snapshot } = await fixture()
    const dir = directories.at(-1)!
    const viewFile = join(dir, 'view.json')
    const callsFile = join(dir, 'calls')
    await writeFile(viewFile, JSON.stringify(snapshot()))
    // Exercise the same compiled host modules shipped by the plugin. Native
    // TypeScript transform flags vary across Node 24/26. CI builds before tests.
    const runnerModule = pathToFileURL(join(process.cwd(), 'lib/host/team-runner.js')).href
    const storeModule = pathToFileURL(join(process.cwd(), 'lib/host/store.js')).href
    const source = [
      'import { readFile, appendFile } from \'node:fs/promises\';',
      `import { TeamRunner } from ${JSON.stringify(runnerModule)};`,
      `import { TaskStore } from ${JSON.stringify(storeModule)};`,
      'const [file, ledger, viewFile, calls] = process.argv.slice(1);',
      'const view = JSON.parse(await readFile(viewFile, \'utf8\'));',
      'const runner = new TeamRunner({ file, store: new TaskStore({file: ledger}), exists: () => true,',
      '  send: async cmd => { const next = structuredClone(view); next.tasks[0].runs.push({id:cmd.runId,member:next.identity,claimId:cmd.claimId,outcome:\'running\',sequence:0,report:\'\'}); return next; },',
      '  run: async () => { await appendFile(calls, \'run\\n\'); return {ok:true}; } });',
      'await runner.start(view, \'t\');',
    ].join('\n')
    const child = () => new Promise<void>((resolve, reject) => {
      const proc = spawn(process.execPath, ['--input-type=module', '-e', source,
        options.file, options.store.location(), viewFile, callsFile], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] })
      let errors = ''
      proc.stderr.on('data', chunk => { errors += String(chunk) })
      proc.on('error', reject)
      proc.on('exit', code => code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${errors}`)))
    })
    await Promise.all([child(), child()])
    expect(await readFile(callsFile, 'utf8')).toBe('run\n')
  })

  it('freezes an ambiguous dispatch after restart instead of repeating the host call', async () => {
    const { options, snapshot, sent, task } = await fixture()
    const run = vi.fn(async () => { throw new Error('host crashed') })
    await expect(new TeamRunner({ ...options, run }).start(snapshot(), 't')).rejects.toThrow('host crashed')
    const recovered = new TeamRunner({ ...options, run })
    await recovered.tick(snapshot())
    await recovered.tick(snapshot())
    expect(task.frozen).toBeTruthy()
    expect(sent.map(c => c.op)).toEqual(['start', 'freeze'])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('adopts the ledger result when a crash follows host execution creation', async () => {
    const { options, snapshot, run, settle, task } = await fixture()
    const runner = new TeamRunner({ ...options, run: async id => { await run(id); throw new Error('crash') } })
    await expect(runner.start(snapshot(), 't')).rejects.toThrow('crash')
    await settle()
    await new TeamRunner(options).tick(snapshot())
    expect(task.status).toBe('in_review')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it.each(['start', 'progress', 'submit'])('survives losing the %s response without duplicate effects', async lost => {
    const { options, snapshot, run, send, sent, task, settle } = await fixture()
    const runner = new TeamRunner({ ...options, send: async cmd => {
      const response = await send(cmd)
      if (cmd.op === lost) throw new Error('response lost')
      return response
    } })
    if (lost === 'start') await expect(runner.start(snapshot(), 't')).rejects.toThrow('response lost')
    else {
      await runner.start(snapshot(), 't')
      await settle()
      await runner.tick(snapshot())
    }
    runner.dispose()
    const restart = new TeamRunner(options)
    await restart.tick({ ...snapshot(), online: false })
    await restart.tick(snapshot())
    if (lost === 'start') { await settle(); await restart.tick(snapshot()) }
    expect(task.status).toBe('in_review')
    expect(task.runs).toHaveLength(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(sent.filter(c => c.op === 'progress')).toHaveLength(1)
    expect(restart.pending()).toBe(0)
  })

  it('replays the persisted receipt unchanged after a disconnected terminal update', async () => {
    const { options, store, snapshot, settle, task } = await fixture()
    let lost: TeamCommand | undefined
    const runner = new TeamRunner({ ...options, send: async cmd => {
      if (cmd.op !== 'progress') return options.send(cmd)
      lost = cmd
      throw new Error('offline')
    } })
    await runner.start(snapshot(), 't')
    await settle()
    await runner.tick(snapshot())
    expect(runner.pending()).toBe(1)
    await store.mutate('execution-recorded', ledger => {
      const local = ledger.tasks[0]!
      local.executions[0]!.report!.summary = 'subsequent edit'
      return [local]
    })
    await new TeamRunner(options).tick(snapshot())
    expect(task.runs[0]?.report).toEqual(lost?.report)
    expect(task.runs[0]?.sequence).toBe(1)
    expect(task.status).toBe('in_review')
  })

  it('requires explicit local authorization, ignores injected configuration and skips the unassigned pool', async () => {
    const { options, task, view, run, store, snapshot } = await fixture()
    const runner = new TeamRunner(options)
    Object.assign(task, { workspaceId: '/remote', model: { model: 'remote' }, permission: 'danger-full-access', status: 'todo', holder: undefined, claimId: undefined })
    await runner.tick(snapshot())
    view.bindings[0]!.automatic = true
    view.bindings[0]!.space = task.space = 'shared'
    await runner.tick(snapshot())
    expect(run).not.toHaveBeenCalled()
    task.assignee = 'm'
    await runner.tick(snapshot())
    expect(run).toHaveBeenCalledTimes(1)
    const local = store.snapshot().tasks[0]!
    expect(local.workspaceId).toBe('local')
    expect(local.model).toBeUndefined()
    expect(local.permission).not.toBe('danger-full-access')
  })

  it('stages live progress offline and only forwards this session’s shareable details', async () => {
    const { options, task, store, snapshot, sent } = await fixture()
    task.checklist = [{ text: 'Verified behavior', checked: false }]
    const runner = new TeamRunner(options)
    await runner.start(snapshot(), 't')
    await store.mutate('task-updated', ledger => {
      const local = ledger.tasks[0]!
      local.blocked = true
      local.waitingForHuman = true
      local.waitingReason = '请确认配置'
      Object.assign(local.checklist![0]!, { checked: true, checkedBy: 'session-m', note: '单测通过' })
      local.comments.push(...[
        { id: 'comment1', threadId: 'session-m', body: '已完成实现' },
        { id: 'comment2', threadId: 'session-m', body: 'token=secret-value' },
        { id: 'comment3', threadId: 'session-m', body: 'log at /private/local.log' },
        { id: 'comment4', threadId: 'session-m', body: '[系统] 本机系统信息' },
        { id: 'comment5', threadId: 'another', body: '另一个会话的评论' },
      ].map(comment => ({ ...comment, createdAt: 1, version: 1 })))
      return [local]
    })
    await runner.tick({ ...snapshot(), online: false, identity: '', tasks: [] })
    expect(sent.map(c => c.op)).toEqual(['start'])
    const recovered = new TeamRunner(options)
    await recovered.tick(snapshot())
    await recovered.tick(snapshot())
    expect(sent.map(c => c.op)).toEqual(['start', 'progress'])
    expect(sent[1]).toMatchObject({ sequence: 1, outcome: 'running', blocked: true, waiting: true, reason: '请确认配置' })
    expect(task.comments).toEqual(['m: 已完成实现', 'm: Verified behavior — 单测通过'])
    expect(task.checklist[0]?.checked).toBe(true)
  })

  it('records success without a report and leaves submit to the member', async () => {
    const { options, task, store, snapshot, sent, settle } = await fixture()
    const runner = new TeamRunner(options)
    await runner.start(snapshot(), 't')
    await store.mutate('execution-recorded', ledger => {
      const local = ledger.tasks[0]!
      delete local.executions[0]!.report
      return [local]
    })
    await settle()
    await runner.tick(snapshot())
    expect(sent.map(c => c.op)).toEqual(['start', 'progress'])
    expect(task.runs[0]).toMatchObject({ outcome: 'succeeded', report: '' })
    expect(task.status).toBe('in_progress')
    expect(runner.pending()).toBe(0)
  })

  it('keeps local paths and credentials out of terminal reports', async () => {
    const { options, task, store, snapshot, sent, settle } = await fixture()
    const runner = new TeamRunner(options)
    await runner.start(snapshot(), 't')
    await store.mutate('execution-recorded', ledger => {
      const local = ledger.tasks[0]!
      const report = local.executions[0]!.report!
      report.summary = 'Implemented.\nLog lives at /Users/local/log.txt'
      report.changedFiles = ['src/report.ts', '/tmp/local-cache']
      report.artifacts = ['file:///Users/local/notes.txt', 'docs/output.md']
      report.risk = 'password=private-value'
      return [local]
    })
    await settle()
    await runner.tick(snapshot())
    expect(sent.map(c => c.op)).toEqual(['start', 'progress', 'submit'])
    expect(task.runs[0]?.report).toBe('Implemented.\n\n改动文件\n- src/report.ts\n\n交付物\n- docs/output.md')
    expect(runner.pending()).toBe(0)
  })

  it('batches multibyte comments below the wire limit and sends the final outcome last', async () => {
    const { options, task, store, snapshot, sent, settle } = await fixture()
    const runner = new TeamRunner(options)
    await runner.start(snapshot(), 't')
    await store.mutate('execution-recorded', ledger => {
      const local = ledger.tasks[0]!
      local.comments.push(...Array.from({ length: 100 }, (_, i) => ({
        id: `comment-${i}`, body: `${i}核验`.padEnd(4000, '测'), threadId: 'session-m', version: 1, createdAt: i,
      })))
      return [local]
    })
    await settle()
    for (let i = 0; i < 10 && runner.pending(); i++) await runner.tick(snapshot())
    const updates = sent.filter(cmd => cmd.op === 'progress')
    expect(updates.length).toBeGreaterThan(1)
    expect(updates.every(cmd => Buffer.byteLength(JSON.stringify(cmd)) <= TEAM_REQUEST_MAX_BYTES)).toBe(true)
    expect(updates.map(cmd => cmd.sequence)).toEqual(updates.map((_, i) => i + 1))
    expect(updates.slice(0, -1).every(cmd => cmd.outcome === 'running')).toBe(true)
    expect(updates.at(-1)?.outcome).toBe('succeeded')
    expect(task.comments).toHaveLength(100)
    expect(new Set(task.comments).size).toBe(100)
    expect(runner.pending()).toBe(0)
  })
})
