/** Explicit team-mirror progress projection. No conversation/session ids,
 * host comments, local reviewer feedback, workspace paths, or personal cards
 * enter this wire shape. The durable local ledger is the source of replay. */
import { createHash } from 'node:crypto'
import { humanWaiting } from '../../shared/human-wait.ts'
import type { ExecutionRecord, TaskRecord } from '../../shared/protocol.ts'
import type { TeamCard, TeamChecklistItem } from '../../shared/team.ts'

export const LIVE_COMMENT_BATCH = 16
const commentId = (attempt: string, localId: string) =>
  'agent-' + createHash('sha256').update(JSON.stringify([attempt, localId])).digest('hex')

export function teamChecklist(task: TaskRecord, execution: ExecutionRecord, card: TeamCard): TeamChecklistItem[] {
  return card.checklist.map((text, i) => {
    const item = task.checklist?.[i]
    const checked = item?.text === text && item.checked === true
    // Flags were already explicitly shared by the final report. Notes are
    // shared only when authored by this execution via the explicit tool.
    const note = checked && execution.sessionId && item.checkedBy === execution.sessionId
      && typeof item.note === 'string' && item.note.trim() ? item.note.trim().slice(0, 400) : undefined
    return { text, checked, ...(note ? { note } : {}) }
  })
}

export function teamLiveUpdate(task: TaskRecord, execution: ExecutionRecord, card: TeamCard, memberId: string) {
  const waiting = humanWaiting(task)
  const reason = waiting.needs && waiting.source === 'explicit' && typeof waiting.reason === 'string'
    ? waiting.reason.trim().slice(0,500) : undefined
  const checklist = teamChecklist(task, execution, card)
  const flags = { blocked: task.blocked === true, waitingForHuman: waiting.needs }
  const progress = { ...flags, ...(reason ? { waitingReason: reason } : {}), checklist }
  const old = card.progress
  const existing = new Map(card.comments.filter(c => c.author === memberId).map(c => [c.id, c]))
  // Scope exactly to the active local execution. Even a previous mirror
  // comment from the same session doesn't bounce after a new grant.
  const pending = execution.sessionId && task.teamLink?.attempt === card.attempt && card.attempt
    ? task.comments.filter(c => c.teamShareAttempt === card.attempt && c.threadId === execution.sessionId
      && !c.systemKey).map(c => ({ requestId: commentId(card.attempt!, c.id), text: c.body.trim() }))
      .filter(c => {
        const prior = existing.get(c.requestId)
        // A conflicting same ID remains pending and will be explicitly rejected
        // by the authority, never silently treated as delivered.
        return !prior || prior.source !== 'agent' || prior.attempt !== card.attempt || prior.text !== c.text
      }) : []
  // Do not turn untouched/legacy tasks into extra writes every tick. A
  // check with actor metadata (including a local user checkbox), explicit
  // reason, shared comment, or prior live snapshot opts the grant into live.
  const explicitlyChecked = checklist.some((item, i) => item.checked && !!task.checklist?.[i]?.checkedBy)
  const live = pending.length > 0 || old?.checklist !== undefined || !!reason || explicitlyChecked
  const changed = JSON.stringify(progress) !== JSON.stringify(old ? {
    blocked: old.blocked, waitingForHuman: old.waitingForHuman,
    ...(old.waitingReason ? { waitingReason: old.waitingReason } : {}), checklist: old.checklist,
  } : undefined)
  return { flags, pending: pending.length, needsLive: live && (changed || pending.length > 0 || card.dispatch !== 'running'),
    body: { id: card.id, attempt: card.attempt, localVersion: task.version, ...flags,
      ...(reason ? { waitingReason: reason } : {}),
      checklist: checklist.map(({ checked, note }) => ({ checked, ...(note ? { note } : {}) })),
      comments: pending.slice(0, LIVE_COMMENT_BATCH) } }
}
