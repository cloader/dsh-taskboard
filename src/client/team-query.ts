import type { TeamTask, TeamView } from '../shared/team.ts'

export const statuses = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled', 'archived'] as const
export type Status = typeof statuses[number]
export type TaskPage = 'board' | 'review' | 'follow' | 'summary'
export type Filters = {
  space: string; project: string; member: string; status: string; urgency: string
  start: string; end: string; result: string; unchecked: boolean; blocked: string; waiting: string
}
export const initialFilters: Filters = {
  space: '', project: '', member: '', status: '', urgency: '', start: '', end: '', result: '',
  unchecked: false, blocked: '', waiting: '',
}

export function inDates(time: number | undefined, start: string, end: string) {
  if (!start && !end) return true
  if (!time) return false
  const date = new Date(time)
  const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
  return (!start || day >= start) && (!end || day <= end)
}

export function authorized(view: TeamView) {
  return view.mode === 'server' || (view.mode === 'client' && !!view.identity &&
    view.members.some(member => member.id === view.identity && member.active))
}

export function visibleTasks(view: TeamView) {
  if (!authorized(view)) return []
  return view.tasks.filter(task => !task.deleted && (view.mode === 'server' ||
    (task.status !== 'backlog' && (task.space === 'shared' || task.space === view.identity))))
}

export function reviewRun(task: TeamTask) {
  return task.runs.find(run => run.id === task.reviewId)
}

export function query(tasks: TeamTask[], page: TaskPage, f: Filters) {
  return tasks.filter(task => {
    if (f.space && task.space !== f.space) return false
    if (!task.projectKey.toLowerCase().includes(f.project.trim().toLowerCase())) return false
    if (page === 'summary') return task.status !== 'archived'
    if (page === 'review') {
      const run = reviewRun(task)
      return task.status === 'in_review' && (!f.member || run?.member === f.member) &&
        (!f.result || run?.outcome === f.result) && inDates(task.submittedAt, f.start, f.end) &&
        (!f.unchecked || task.checklist.some(item => !item.checked))
    }
    if (f.member && (task.holder ?? task.assignee) !== f.member) return false
    if (page === 'follow') return !!(task.blocked || task.waiting || task.frozen) &&
      (!f.blocked || String(task.blocked) === f.blocked) && (!f.waiting || String(task.waiting) === f.waiting)
    return (f.status ? task.status === f.status : task.status !== 'archived') &&
      (!f.urgency || (task.urgency ?? 'normal') === f.urgency)
  })
}

export function summarize(tasks: TeamTask[]) {
  const groups = new Map<string, { space: string; projectKey: string; counts: Record<string, number>; open: number }>()
  for (const { space, projectKey, status } of tasks) {
    const key = JSON.stringify([space, projectKey])
    const row = groups.get(key) ?? { space, projectKey, counts: {}, open: 0 }
    row.counts[status] = (row.counts[status] ?? 0) + 1
    if (status !== 'done' && status !== 'canceled') row.open++
    groups.set(key, row)
  }
  return [...groups.values()]
}
