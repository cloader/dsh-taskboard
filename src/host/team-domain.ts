import type { TeamCommand, TeamTask } from '../shared/team.ts'

function requireThat(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code)
}

function text(value: unknown, limit: number, required = false): string {
  if (value === undefined && !required) return ''
  requireThat(typeof value === 'string' && value.length <= limit && (!required || value.trim()), 'invalid_text')
  return value.trim()
}

function accessible(task: TeamTask, actor: string): boolean {
  if (task.deleted || !actor) return false
  return actor === 'leader' || (task.status !== 'backlog' && (task.space === 'shared' || task.space === actor))
}

export function visibleTasks(tasks: TeamTask[], actor: string): TeamTask[] {
  return tasks.filter(task => accessible(task, actor))
}

export function freezeMember(tasks: TeamTask[], member: string): void {
  for (const task of tasks) {
    if (task.deleted || task.frozen || ['archived', 'done', 'canceled'].includes(task.status)) continue
    if (task.space === member || task.holder === member || task.assignee === member) {
      task.frozen = 'revoked'
      task.version++
    }
  }
}

function assign(space: string, member: string | undefined, active: string[]): string | undefined {
  const assignee = member || (space === 'shared' ? undefined : space)
  requireThat(space === 'shared' || space === assignee, 'invalid_space')
  requireThat(assignee === undefined || (typeof assignee === 'string' && active.includes(assignee)), 'invalid_member')
  return assignee
}

function create(tasks: TeamTask[], cmd: TeamCommand, active: string[], now: number): TeamTask {
  const space = text(cmd.space, 128, true)
  const projectKey = text(cmd.projectKey, 128, true)
  requireThat(!/[\\/:]/.test(projectKey) && !['.', '..'].includes(projectKey), 'invalid_project')
  requireThat(!cmd.urgency || ['urgent', 'normal', 'relaxed'].includes(cmd.urgency), 'invalid_urgency')
  const items = cmd.checklist ?? []
  requireThat(Array.isArray(items) && items.length <= 30, 'invalid_checklist')
  const task: TeamTask = {
    id: `team-${now}-${tasks.length + 1}`, version: 1, status: cmd.op === 'draft' ? 'backlog' : 'todo',
    title: text(cmd.title, 200, true), description: text(cmd.description, 16000),
    prompt: text(cmd.prompt, 32000), urgency: cmd.urgency ?? 'normal',
    projectKey, space, assignee: assign(space, cmd.member, active),
    blocked: false, waiting: false, reason: '', comments: [], runs: [],
    checklist: items.map(item => ({ text: text(item, 200, true), checked: false })),
  }
  tasks.push(task)
  return task
}

function release(task: TeamTask): void {
  delete task.holder
  delete task.claimId
  task.blocked = false
  task.waiting = false
  task.reason = ''
}

function claim(task: TeamTask, actor: string): void {
  task.holder = actor
  task.claimId = `${task.id}-${task.version + 1}`
  task.status = 'in_progress'
}

function progress(task: TeamTask, cmd: TeamCommand, actor: string): boolean {
  const run = task.runs.at(-1)
  requireThat(run && run.id === cmd.runId && run.claimId === cmd.claimId && run.member === actor, 'invalid_run')
  const { sequence, outcome } = cmd
  requireThat(sequence !== undefined && Number.isSafeInteger(sequence) && sequence > 0, 'invalid_sequence')
  if (sequence <= run.sequence) {
    requireThat(sequence === run.sequence && outcome === run.outcome &&
      (cmd.report === undefined || cmd.report.trim() === run.report) &&
      (cmd.blocked === undefined || cmd.blocked === task.blocked) &&
      (cmd.waiting === undefined || cmd.waiting === task.waiting) &&
      (cmd.reason === undefined || cmd.reason.trim() === task.reason), 'receipt_conflict')
    return false
  }
  requireThat(sequence === run.sequence + 1, 'invalid_sequence')
  requireThat(run.outcome === 'running', 'run_ended')
  requireThat(outcome && ['running', 'succeeded', 'failed', 'cancelled'].includes(outcome), 'invalid_outcome')
  requireThat(cmd.blocked === undefined || typeof cmd.blocked === 'boolean', 'invalid_flags')
  requireThat(cmd.waiting === undefined || typeof cmd.waiting === 'boolean', 'invalid_flags')
  requireThat(task.version === cmd.version, 'conflict')
  const report = text(cmd.report, 32000)
  const reason = text(cmd.reason, 2000)
  if (cmd.details) {
    const { comments, checklist } = cmd.details
    requireThat(Array.isArray(comments) && comments.length <= 100 && Array.isArray(checklist) && checklist.length <= 30, 'invalid_details')
    const delivered = new Set(task.deliveredComments ?? [])
    const messages: string[] = []
    for (const item of comments) {
      const key = run.id + ':' + text(item.id, 128, true)
      if (delivered.has(key)) continue
      delivered.add(key)
      messages.push(actor + ': ' + text(item.text, 4000, true))
    }
    const changes = checklist.map(item => {
      const entry = task.checklist[item.index]
      requireThat(Number.isInteger(item.index) && entry && item.text === entry.text && typeof item.checked === 'boolean', 'invalid_check')
      const note = text(item.note, 400)
      if (note) messages.push(actor + ': ' + entry.text + ' — ' + note)
      return { entry, checked: item.checked }
    })
    for (const { entry, checked } of changes) entry.checked = checked
    task.comments.push(...messages)
    task.deliveredComments = [...delivered]
  }
  Object.assign(run, { sequence, outcome, report: report || run.report })
  task.blocked = cmd.blocked ?? task.blocked
  task.waiting = cmd.waiting ?? task.waiting
  task.reason = reason
  return true
}

export function changeTask(tasks: TeamTask[], cmd: TeamCommand, actor: string, active: string[], now: number): TeamTask {
  const leader = actor === 'leader'
  requireThat(leader || (actor && active.includes(actor)), 'forbidden')
  if ((cmd.op === 'draft' || cmd.op === 'publish') && cmd.id === undefined) {
    requireThat(leader, 'forbidden')
    return create(tasks, cmd, active, now)
  }

  const task = tasks.find(item => item.id === cmd.id && accessible(item, actor))
  requireThat(task, 'not_found')
  const holder = task.holder === actor && task.status === 'in_progress'
  const run = task.runs.at(-1)
  const current = run && run.claimId === task.claimId ? run : undefined
  const stopped = current && current.outcome !== 'running'
  const shared = task.space === 'shared'
  requireThat(!task.frozen || cmd.op === 'verifyStop', 'frozen')
  requireThat(shared || active.includes(task.space) || cmd.op === 'verifyStop' || cmd.op === 'cancel', 'sealed')
  if (['start', 'progress', 'freeze', 'submit'].includes(cmd.op)) {
    // Receipt retries can carry the version from before the first response was lost.
    if (cmd.op === 'submit' && cmd.claimId === undefined) requireThat(holder, 'forbidden')
    else requireThat(holder && cmd.claimId && cmd.claimId === task.claimId, 'invalid_claim')
    if (cmd.op === 'progress') {
      if (progress(task, cmd, actor)) task.version++
      return task
    }
    if (cmd.op === 'start' && current && current.id === cmd.runId) return task
  }
  requireThat(task.version === cmd.version, 'conflict')
  requireThat(task.status !== 'archived', 'read_only')
  const requireStatus = (...allowed: string[]) => requireThat(allowed.includes(task.status), 'invalid_status')
  switch (cmd.op) {
    case 'publish':
    case 'assign':
      requireThat(leader, 'forbidden')
      if (cmd.op === 'publish') requireStatus('backlog')
      else requireStatus('backlog', 'todo')
      task.assignee = assign(task.space, cmd.op === 'assign' ? cmd.member : cmd.member ?? task.assignee, active)
      if (cmd.op === 'publish') task.status = 'todo'
      break
    case 'claim':
      requireStatus('todo')
      requireThat(!leader && !task.holder && (!task.assignee || task.assignee === actor), 'forbidden')
      requireThat(!task.blocked && !task.waiting, 'blocked')
      claim(task, actor)
      break
    case 'start': {
      const id = text(cmd.runId, 128, true)
      requireThat(!current && !task.runs.some(item => item.id === id), 'invalid_run')
      task.runs.push({ id, member: actor, outcome: 'running', report: '', sequence: 0, claimId: task.claimId! })
      break
    }
    case 'freeze':
      requireThat(!stopped, 'run_ended')
      task.frozen = text(cmd.reason, 2000) || 'unknown'
      break
    case 'verifyStop':
      requireThat(leader && task.frozen, 'forbidden')
      // Verification establishes that execution stopped, not its actual outcome.
      delete task.frozen
      if (shared && task.assignee && !active.includes(task.assignee)) delete task.assignee
      if (shared && (task.status === 'todo' || task.status === 'in_progress')) {
        release(task)
        delete task.assignee
        task.status = 'todo'
      } else if (task.status === 'in_progress') {
        release(task)
        task.status = active.includes(task.space) ? 'todo' : 'canceled'
      }
      break
    case 'release':
      requireStatus('in_progress')
      requireThat((leader || holder) && (!current || stopped), 'stop_required')
      release(task)
      if (shared) delete task.assignee
      task.status = 'todo'
      break
    case 'comment':
    case 'check': {
      const submittedByActor = cmd.op === 'comment' && task.status === 'in_review' &&
        task.runs.some(run => run.id === task.reviewId && run.member === actor)
      requireThat(leader || holder || submittedByActor, 'forbidden')
      requireStatus('backlog', 'todo', 'in_progress', 'in_review')
      const evidence = text(cmd.text, 4000, cmd.op === 'comment')
      if (cmd.op === 'check') {
        const { index, checked } = cmd
        requireThat(index !== undefined && Number.isInteger(index) && typeof checked === 'boolean', 'invalid_check')
        const item = task.checklist[index]
        requireThat(item, 'invalid_check')
        item.checked = checked
      }
      if (evidence) task.comments.push(`${actor}: ${evidence}`)
      break
    }
    case 'submit':
      requireThat(holder && stopped && current.report.trim(), 'report_required')
      task.reviewId = current.id
      task.submittedAt = now
      release(task)
      task.status = 'in_review'
      break
    case 'accept':
      requireThat(leader, 'forbidden')
      requireStatus('in_review')
      task.status = 'done'
      break
    case 'return': {
      requireThat(leader, 'forbidden')
      requireStatus('in_review')
      const reason = text(cmd.reason, 2000, true)
      requireThat(cmd.target === 'original' || cmd.target === 'pool', 'invalid_target')
      if (cmd.target === 'original') {
        requireThat(run && run.id === task.reviewId && active.includes(run.member), 'invalid_member')
        task.assignee = run.member
        claim(task, run.member)
      } else {
        if (shared) delete task.assignee
        task.status = 'todo'
      }
      task.comments.push(`leader: ${reason}`)
      delete task.reviewId
      delete task.submittedAt
      break
    }
    case 'cancel':
    case 'delete':
      requireThat(leader, 'forbidden')
      requireThat(!task.holder || !current || stopped, 'stop_required')
      if (cmd.op === 'delete') task.deleted = true
      else {
        requireStatus('backlog', 'todo', 'in_progress', 'in_review')
        task.status = 'canceled'
      }
      release(task)
      break
    case 'archive':
      requireThat(leader, 'forbidden')
      requireStatus('in_review', 'done', 'canceled')
      task.status = 'archived'
      break
    case 'reopen':
      requireThat(leader, 'forbidden')
      requireStatus('done', 'canceled')
      if (shared && task.assignee && !active.includes(task.assignee)) delete task.assignee
      task.status = 'todo'
      delete task.reviewId
      delete task.submittedAt
      break
    default: throw new Error('invalid_op')
  }
  task.version++
  return task
}
