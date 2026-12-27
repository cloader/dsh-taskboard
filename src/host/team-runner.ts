import { randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { TaskStore } from './store.ts'
import { withLedgerWriteLock } from './ledger-lock.ts'
import { defaultIsolationOf, defaultPermissionOf, type ExecutionRecord, type TaskRecord } from '../shared/protocol.ts'
import { TEAM_REQUEST_MAX_BYTES, type TeamCommand, type TeamTask, type TeamView } from '../shared/team.ts'

type Details = NonNullable<TeamCommand['details']>
type Progress = Pick<TeamCommand, 'report' | 'details'> & {
  sequence: number
  outcome: ExecutionRecord['outcome']
  blocked: boolean
  waiting: boolean
  reason: string
}

function shareable(value: string, limit: number): string {
  // Drop lines containing likely credentials or absolute filesystem paths.
  return value.split(/\r?\n/).filter(line =>
    !/(?:\b(?:api[_-]?key|token|password|secret|authorization)\s*[:=]|\bBearer\s+|-----BEGIN |\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}|\bfile:\/\/|\b[A-Za-z]:[\\/]|(?:^|[\s("'`=:])(?:\/|~[\\/]|\\\\)[^\s])/i.test(line)
  ).join('\n').trim().slice(0, limit).trim()
}

function shareReport(execution: ExecutionRecord): string {
  const report = execution.report
  if (!report) return ''
  const summary = shareable(report.summary, 2000)
  if (!summary) return ''
  const section = (label: string, items: string[]) => {
    const lines = items.map(item => shareable(item, 300)).filter(Boolean)
    return lines.length ? label + '\n' + lines.map(line => '- ' + line).join('\n') : ''
  }
  const risk = shareable(report.risk, 2000)
  return [summary, section('改动文件', report.changedFiles), section('验证', report.checks),
    section('交付物', report.artifacts), risk ? '剩余风险\n' + risk : ''].filter(Boolean).join('\n\n').slice(0, 32_000).trim()
}

type Entry = {
  server: string
  member: string
  id: string
  claim: string
  run: string
  local: string
  workspace: string
  automatic: boolean
  phase: 'starting' | 'dispatching' | 'running' | 'settled' | 'reported' | 'submitted' | 'frozen'
  executionId?: string
  ownerPid?: number
  receipt?: Progress
  progress?: Progress
  comments?: string[]
  checks?: Record<string, string>
}

type Options = {
  file: string
  store: TaskStore
  run: (id: string, authorize: () => Promise<boolean>) => Promise<unknown>
  exists: (id: string) => boolean
  send: (cmd: TeamCommand) => Promise<TeamView>
  refresh?: () => Promise<TeamView>
}

export class TeamRunner {
  private entries: Entry[] = []
  private disposed = false
  private lane: Promise<void> = Promise.resolve()

  constructor(private readonly options: Options) {}

  pending(): number {
    return this.entries.filter(e => e.phase !== 'reported' && e.phase !== 'submitted' && e.phase !== 'frozen').length
  }

  refreshJournal(): Promise<void> { return this.serial(async () => {}) }

  dispose(): void { this.disposed = true }

  // A host reload can overlap a previous instance. Always reload the journal
  // under its own lock, independent of the shorter TaskStore mutations.
  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.lane.then(() => withLedgerWriteLock(this.options.file, async () => {
      if (this.disposed) return
      try {
        const data: unknown = JSON.parse(await readFile(this.options.file, 'utf8'))
        if (!Array.isArray(data)) throw new Error('invalid team runner journal')
        this.entries = data as Entry[]
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.entries = []
      }
      await this.options.store.syncFromDisk()
      await fn()
    }))
    this.lane = next.catch(() => {})
    return next
  }

  private async save(): Promise<void> {
    const tmp = this.options.file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(tmp, JSON.stringify(this.entries), { mode: 0o600, flag: 'wx', flush: true })
      await rename(tmp, this.options.file)
    } finally { await unlink(tmp).catch(() => {}) }
  }

  private binding(view: TeamView, task: TeamTask) {
    return view.bindings.find(b => b.space === task.space && b.projectKey === task.projectKey && this.options.exists(b.workspaceId))
  }

  private eligible(view: TeamView, task: TeamTask, automatic: boolean): boolean {
    const binding = this.binding(view, task)
    return view.mode === 'client' && view.online && !!view.serverId && !!view.identity
      && view.members.some(m => m.id === view.identity && m.active)
      && !task.deleted && !task.frozen && !task.blocked && !task.waiting && !!binding
      && (task.space === 'shared' || task.space === view.identity)
      && (!task.assignee || task.assignee === view.identity)
      && (!automatic || (binding.automatic && (task.assignee === view.identity || task.space === view.identity)))
  }

  start(view: TeamView, id: string): Promise<void> {
    return this.serial(async () => {
      const task = view.tasks.find(t => t.id === id)
      if (!task) throw new Error('missing team task')
      await this.startOne(view, task, false)
    })
  }

  private async startOne(view: TeamView, task: TeamTask, automatic: boolean): Promise<void> {
    if (!this.eligible(view, task, automatic)) throw new Error('team task is not locally authorized')
    const { id } = task
    if (task.status === 'todo' && !task.holder) {
      const claimed = await this.options.send({ op: 'claim', id, version: task.version })
      const updated = claimed.tasks.find(t => t.id === id)
      if (!updated || claimed.serverId !== view.serverId || claimed.identity !== view.identity
        || !this.eligible(claimed, updated, automatic)) throw new Error('team claim changed')
      view = claimed
      task = updated
    }
    const claim = task.claimId
    if (task.status !== 'in_progress' || task.holder !== view.identity || !claim) throw new Error('team claim is not active')
    if (this.entries.some(e => e.server === view.serverId && e.id === id && e.claim === claim)) return
    if (task.runs.some(r => r.claimId === claim)) throw new Error('team run already exists')
    const entry: Entry = {
      server: view.serverId, member: view.identity, id, claim, run: randomUUID(),
      local: 'team-' + randomUUID(), workspace: this.binding(view, task)!.workspaceId, automatic, phase: 'starting',
    }
    this.entries.push(entry)
    await this.save()
    await this.advance(view, entry)
  }

  tick(view: TeamView): Promise<void> {
    return this.serial(async () => {
      for (const entry of this.entries) {
        if (entry.server !== view.serverId || entry.phase === 'reported' || entry.phase === 'submitted' || entry.phase === 'frozen') continue
        try { await this.advance(view, entry) } catch { /* retain the same run and receipt for retry */ }
      }
      for (const task of view.tasks) {
        if (!this.eligible(view, task, true) || !((task.status === 'todo' && !task.holder)
          || (task.status === 'in_progress' && task.holder === view.identity))) continue
        try { await this.startOne(view, task, true) } catch { /* another member or a newer version can win */ }
      }
    })
  }

  private async materialize(e: Entry, task: TeamTask): Promise<void> {
    await this.options.store.mutate('task-created', ledger => {
      if (ledger.tasks.some(t => t.id === e.local)) return undefined
      const now = Date.now()
      const local: TaskRecord = {
        teamProjection: true,
        id: e.local, title: task.title, description: task.description, prompt: task.prompt ?? '',
        workspaceId: e.workspace, urgency: task.urgency ?? 'normal', status: 'todo', blocked: false,
        execution: { mode: 'claim' }, version: 1, createdAt: now, updatedAt: now,
        createdBy: { kind: 'user' }, updatedBy: { kind: 'user' }, comments: [], executions: [],
        isolation: defaultIsolationOf(ledger.settings), permission: defaultPermissionOf(ledger.settings),
        model: ledger.settings?.defaultModel, presetId: ledger.settings?.defaultPresetId,
        checklist: task.checklist.map((item, index) => ({ id: e.run + '-' + index, text: item.text, checked: item.checked })),
      }
      ledger.tasks.push(local)
      return [local]
    })
  }

  private async freeze(e: Entry, task: TeamTask): Promise<void> {
    await this.options.send({ op: 'freeze', id: e.id, version: task.version, claimId: e.claim, reason: '本机执行状态不明，请核实停止后释放' })
    e.phase = 'frozen'
    await this.save()
  }

  private observe(e: Entry, local: TaskRecord, execution: ExecutionRecord): Progress | undefined {
    const session = execution.sessionId
    const delivered = new Set(e.comments)
    const candidates = session ? local.comments.flatMap(comment => {
      if (comment.threadId !== session || comment.systemKey || comment.body.startsWith('[系统]') || delivered.has(comment.id)) return []
      const text = shareable(comment.body, 4000)
      return text ? [{ id: comment.id, text }] : []
    }) : []
    const checklist: Details['checklist'] = []
    for (const [index, item] of (local.checklist ?? []).entries()) {
      if (item.id !== e.run + '-' + index || !session) continue
      const previous = e.checks?.[item.id]
      if (item.checkedBy !== session && !(previous?.startsWith('true:') && !item.checked)) continue
      const note = item.note ? shareable(item.note, 400) : ''
      if (previous === `${item.checked}:${note}`) continue
      checklist.push({ id: item.id, index, checked: item.checked, text: item.text, ...(note ? { note } : {}) })
    }
    const old = e.receipt
    const blocked = local.blocked
    const waiting = local.waitingForHuman ?? false
    const reason = waiting ? shareable(local.waitingReason ?? '', 2000) : ''
    const sequence = (old?.sequence ?? 0) + 1
    const report = execution.outcome === 'running' ? undefined : shareReport(execution)
    const comments: Details['comments'] = []
    let size = Buffer.byteLength(JSON.stringify({
      op: 'progress', id: e.id, claimId: e.claim, runId: e.run, version: Number.MAX_SAFE_INTEGER,
      sequence, outcome: execution.outcome, blocked, waiting, reason, report, details: { comments, checklist },
    }))
    for (const comment of candidates) {
      const bytes = Buffer.byteLength(JSON.stringify(comment)) + 1
      if (comments.length >= 100 || size + bytes + 16 > TEAM_REQUEST_MAX_BYTES) break
      size += bytes
      comments.push(comment)
    }
    const outcome = comments.length < candidates.length ? 'running' : execution.outcome
    if (outcome === 'running' && !comments.length && !checklist.length
      && blocked === (old?.blocked ?? false) && waiting === (old?.waiting ?? false) && reason === (old?.reason ?? '')) return undefined
    return { sequence, outcome, blocked, waiting, reason,
      ...(outcome === 'running' ? {} : { report }),
      ...(comments.length || checklist.length ? { details: { comments, checklist } } : {}),
    }
  }

  private async flush(view: TeamView, task: TeamTask, e: Entry): Promise<TeamTask | undefined> {
    const progress = e.progress
    if (!progress) return task
    const remote = task.runs.at(-1)
    if (remote?.id !== e.run) return undefined
    if (remote.sequence < progress.sequence) {
      view = await this.options.send({ op: 'progress', id: e.id, version: task.version, claimId: e.claim, runId: e.run, ...progress })
    }
    const updated = view.tasks.find(item => item.id === e.id)
    const receipt = updated?.runs.at(-1)
    if (!view.online || view.serverId !== e.server || view.identity !== e.member || updated?.claimId !== e.claim || updated?.frozen
      || receipt?.id !== e.run || receipt.sequence !== progress.sequence || receipt.outcome !== progress.outcome
      || (progress.report !== undefined && receipt.report !== progress.report)) return undefined
    if (progress.details) {
      e.comments = [...(e.comments ?? []), ...progress.details.comments.map(comment => comment.id)]
      e.checks ??= {}
      for (const item of progress.details.checklist) e.checks[item.id] = `${item.checked}:${item.note ?? ''}`
    }
    const { details: _details, ...acknowledged } = progress
    e.receipt = acknowledged
    delete e.progress
    if (progress.outcome !== 'running') e.phase = 'settled'
    await this.save()
    return updated
  }

  private async advance(view: TeamView, e: Entry): Promise<void> {
    if (this.disposed || view.mode !== 'client' || view.serverId !== e.server) return
    if (view.online && view.identity !== e.member) {
      e.phase = 'frozen'
      await this.save()
      return
    }
    let task = view.tasks.find(t => t.id === e.id)
    if (view.online && (!task || task.deleted || task.frozen || task.claimId !== e.claim || task.status !== 'in_progress' || task.holder !== e.member)) {
      if (task && task.status === 'in_review' && task.reviewId === e.run && task.runs.some(r => r.id === e.run && r.claimId === e.claim)) e.phase = 'submitted'
      else e.phase = 'frozen'
      await this.save()
      return
    }
    const remote = view.online ? task?.runs.find(r => r.claimId === e.claim) : undefined
    if (remote && (remote.id !== e.run || remote.member !== e.member)) {
      e.phase = 'frozen'
      await this.save()
      return
    }
    if (e.phase === 'starting') {
      if (!view.online || !task) return
      if (!this.eligible(view, task, e.automatic) || this.binding(view, task)?.workspaceId !== e.workspace) {
        if (remote) await this.freeze(e, task)
        return
      }
      view = await this.options.send({ op: 'start', id: e.id, version: task.version, claimId: e.claim, runId: e.run })
      task = view.tasks.find(t => t.id === e.id)
      const current = task?.runs.at(-1)
      if (this.disposed || view.serverId !== e.server || view.identity !== e.member || !task || !this.eligible(view, task, e.automatic)
        || task.status !== 'in_progress' || task.holder !== e.member || task.claimId !== e.claim || this.binding(view, task)?.workspaceId !== e.workspace
        || current?.id !== e.run || current.claimId !== e.claim || current.member !== e.member || current.outcome !== 'running') throw new Error('team start was not confirmed')
      await this.materialize(e, task)
      await this.options.store.syncFromDisk()
      const local = this.options.store.get(e.local)
      if (this.disposed) return
      if (!local?.teamProjection || local.workspaceId !== e.workspace || local.executions.length || !this.options.exists(e.workspace)) return this.freeze(e, task)
      // Persist before the irreversible host call. After a crash the ledger is
      // authoritative. An absent record cannot prove the call never happened.
      e.phase = 'dispatching'
      e.ownerPid = process.pid
      await this.save()
      if (this.options.refresh) {
        // Re-read the grant after the local journal and task commit, before dispatch.
        let latest: TeamView
        try { latest = await this.options.refresh() } catch {
          e.phase = 'starting'
          await this.save()
          return
        }
        const current = latest.tasks.find(t => t.id === e.id)
        if (this.disposed || latest.serverId !== e.server || latest.identity !== e.member || !current ||
            current.claimId !== e.claim || current.holder !== e.member || !this.eligible(latest, current, e.automatic) ||
            this.binding(latest, current)?.workspaceId !== e.workspace) {
          e.phase = 'starting'
          await this.save()
          return
        }
        view = latest
        task = current
      }
      const result = await this.options.run(e.local, async () => {
        if (this.disposed) return false
        if (!this.options.refresh) return true
        const latest = await this.options.refresh()
        const card = latest.tasks.find(t => t.id === e.id)
        return !this.disposed && latest.serverId === e.server && latest.identity === e.member && !!card &&
          card.status === 'in_progress' && card.claimId === e.claim && card.holder === e.member &&
          this.eligible(latest, card, e.automatic) && this.binding(latest, card)?.workspaceId === e.workspace
      })
      if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
        if ('error' in result && typeof result.error === 'string' && result.error.startsWith('execution concurrency limit reached (')) {
          e.phase = 'starting'
          await this.save()
          return
        }
        e.progress = { sequence: 1, outcome: 'failed', report: '', blocked: false, waiting: false, reason: '' }
      } else if (result && typeof result === 'object' && 'executionId' in result && typeof result.executionId === 'string') {
        e.executionId = result.executionId
      }
      e.phase = 'running'
      await this.save()
    }
    if ((e.phase === 'dispatching' || e.phase === 'running') && !e.progress) {
      // Force a fresh, locked read before freezing when sync's fast path
      // did not observe the record yet (e.g. another host is writing it).
      if (!this.options.store.get(e.local)?.executions.length) {
        await this.options.store.mutate('execution-recorded', () => undefined)
      }
      const local = this.options.store.get(e.local)
      const execution = e.executionId ? local?.executions.find(item => item.id === e.executionId) : local?.executions[0]
      if (!local?.teamProjection || !execution || local.workspaceId !== e.workspace || local.executions.length !== 1) {
        if (view.online && task) await this.freeze(e, task)
        return
      }
      if (execution.outcome === 'running' && e.ownerPid && e.ownerPid !== process.pid && view.online && task) {
        let ownerExited = false
        try { process.kill(e.ownerPid, 0) } catch (error) { ownerExited = (error as NodeJS.ErrnoException).code === 'ESRCH' }
        if (ownerExited) {
          await this.freeze(e, task)
          await this.options.store.mutate('execution-recorded', ledger => {
            const projection = ledger.tasks.find(item => item.id === e.local && item.teamProjection)
            const run = projection?.executions.find(item => item.id === execution.id && item.outcome === 'running')
            if (!projection || !run) return undefined
            run.outcome = 'cancelled'
            run.error = 'Team host exited; team claim frozen for manual verification'
            run.endedAt = Date.now()
            return [projection]
          })
          return
        }
      }
      const progress = this.observe(e, local, execution)
      if (progress) {
        e.progress = progress
        await this.save()
      }
    }
    if (!view.online || !task || this.disposed) return
    const updated = await this.flush(view, task, e)
    if (!updated || e.phase !== 'settled') return
    if (e.receipt?.outcome === 'succeeded' && e.receipt.report && !e.receipt.blocked && !e.receipt.waiting) {
      await this.options.send({ op: 'submit', id: e.id, version: updated.version, claimId: e.claim })
      e.phase = 'submitted'
    } else e.phase = 'reported'
    await this.save()
  }
}
