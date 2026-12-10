/**
 * The Jira project mapping panel in the board settings.
 *
 * Each board workspace may have one Jira project behind it: new cards get
 * an issue there, and the board columns map onto the workflow transitions
 * of that project. The transition names are what a person recognizes in
 * the Jira workflow screen, so they are stored as names and resolved
 * against the issue's own transition list when the time comes.
 *
 * @module dsh-taskboard/client/board/JiraMappingPanel
 */
import { useState } from 'react'
import { useT } from '../i18n/runtime.ts'

/** The Jira project one workspace creates issues in. */
export type JiraTargetDraft = {
  projectId: string
  issueTypeId: string
  priorityName?: string
}

/** The board column → Jira transition names of one workspace. */
export type JiraTransitionDraft = {
  inReview?: string
  done?: string
}

/** A workspace the mapping may point at. */
export type JiraMappingWorkspace = {
  id: string
  title?: string
  path?: string
}

/** The mapping the panel edits. */
export type JiraMappingDraft = {
  targets: Record<string, JiraTargetDraft>
  transitions: Record<string, JiraTransitionDraft>
}

/** The panel's props. */
export type JiraMappingPanelProps = {
  workspaces: JiraMappingWorkspace[]
  initial: JiraMappingDraft
  disabled?: boolean
}

/**
 * The Jira mapping panel.
 *
 * It saves itself through its own route: the mapping is a piece of the
 * board settings, and the settings write replaces the whole object, so it
 * merges into the live settings rather than replacing them.
 */
export function JiraMappingPanel({ workspaces, initial, disabled }: JiraMappingPanelProps) {
  const t = useT()
  const [workspaceId, setWorkspaceId] = useState('')
  const [projectId, setProjectId] = useState('')
  const [issueTypeId, setIssueTypeId] = useState('')
  const [priorityName, setPriorityName] = useState('')
  const [inReview, setInReview] = useState('')
  const [done, setDone] = useState('')
  const [draft, setDraft] = useState<JiraMappingDraft>(initial)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const dirty = JSON.stringify(draft.targets) !== JSON.stringify(initial.targets)
    || JSON.stringify(draft.transitions) !== JSON.stringify(initial.transitions)

  /** Pull the Jira statuses of the linked cards and move the cards that may move. */
  const reverseSync = (): void => {
    setBusy(true)
    setMessage('')
    void fetch('/dsh-taskboard/jira/reverse-sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(async response => {
        const result = await response.json() as { ok: boolean; value?: { moved?: unknown[]; failures?: Array<{ key: string; error: string }> }; error?: { message: string } }
        if (!response.ok || !result.ok) throw new Error(result.error?.message ?? 'Jira reverse sync failed')
        const moved = result.value?.moved?.length ?? 0
        const failures = result.value?.failures ?? []
        setMessage(failures.length
          ? t('jira.mapping.reverseFailed', { count: moved, failed: failures.length, error: `${failures[0]!.key}: ${failures[0]!.error}` })
          : t('jira.mapping.reverseDone', { count: moved }))
      })
      .catch(error => setMessage(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }

  const setTarget = (id: string, value: JiraTargetDraft | undefined): void => {
    const targets = { ...draft.targets }
    if (value === undefined) delete targets[id]
    else targets[id] = value
    setDraft({ ...draft, targets })
  }

  const setTransition = (id: string, value: JiraTransitionDraft | undefined): void => {
    const transitions = { ...draft.transitions }
    if (value === undefined) delete transitions[id]
    else transitions[id] = value
    setDraft({ ...draft, transitions })
  }

  const addTarget = (): void => {
    const id = workspaceId.trim()
    if (id === '' || projectId.trim() === '' || issueTypeId.trim() === '') return
    setTarget(id, {
      projectId: projectId.trim(),
      issueTypeId: issueTypeId.trim(),
      ...(priorityName.trim() === '' ? {} : { priorityName: priorityName.trim() })
    })
    setProjectId('')
    setIssueTypeId('')
    setPriorityName('')
  }

  const addTransition = (): void => {
    const id = workspaceId.trim()
    if (id === '') return
    setTransition(id, {
      ...(inReview.trim() === '' ? {} : { inReview: inReview.trim() }),
      ...(done.trim() === '' ? {} : { done: done.trim() })
    })
    setInReview('')
    setDone('')
  }

  const save = (): void => {
    setBusy(true)
    setMessage('')
    void fetch('/dsh-taskboard/jira/mapping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jiraTargets: draft.targets, jiraTransitions: draft.transitions })
    })
      .then(async response => {
        const result = await response.json() as { ok: boolean; error?: { message: string } }
        if (!response.ok || !result.ok) throw new Error(result.error?.message ?? 'Jira mapping failed')
      })
      .catch(error => setMessage(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false))
  }

  return <section className="dsh-atb-diag-sec dsh-atb-jira-mapping">
    <h4>{t('jira.mapping.heading')}</h4>
    <p>{t('jira.mapping.hint')}</p>
    <label>{t('jira.mapping.workspace')}
      <select value={workspaceId} disabled={disabled} onChange={e => setWorkspaceId(e.target.value)}>
        <option value="">{t('jira.mapping.pickWorkspace')}</option>
        {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>
          {workspace.title || workspace.path || workspace.id}
        </option>)}
      </select>
    </label>
    <div className="dsh-atb-settings-numbers">
      <label>{t('jira.mapping.projectId')}<input value={projectId} disabled={disabled}
        placeholder="10000" onChange={e => setProjectId(e.target.value)} /></label>
      <label>{t('jira.mapping.issueTypeId')}<input value={issueTypeId} disabled={disabled}
        placeholder="10001" onChange={e => setIssueTypeId(e.target.value)} /></label>
      <label>{t('jira.mapping.priorityName')}<input value={priorityName} disabled={disabled}
        placeholder="Medium" onChange={e => setPriorityName(e.target.value)} /></label>
      <button type="button" className="dsh-atb-btn" disabled={disabled || workspaceId.trim() === '' || projectId.trim() === '' || issueTypeId.trim() === ''}
        onClick={addTarget}>{t('jira.mapping.addTarget')}</button>
    </div>
    {Object.entries(draft.targets).map(([id, target]) => <div key={id} className="dsh-atb-jira-row">
      <span>{workspaceLabel(workspaces, id)}</span>
      <span>{t('jira.mapping.projectId')}: {target.projectId}</span>
      <span>{t('jira.mapping.issueTypeId')}: {target.issueTypeId}</span>
      {target.priorityName !== undefined && <span>{t('jira.mapping.priorityName')}: {target.priorityName}</span>}
      <button type="button" className="dsh-atb-btn" disabled={disabled}
        onClick={() => setTarget(id, undefined)}>{t('shared.confirmDelete')}</button>
    </div>)}
    <div className="dsh-atb-settings-numbers">
      <label>{t('jira.mapping.inReview')}<input value={inReview} disabled={disabled}
        placeholder="Ready for review" onChange={e => setInReview(e.target.value)} /></label>
      <label>{t('jira.mapping.done')}<input value={done} disabled={disabled}
        placeholder="Done" onChange={e => setDone(e.target.value)} /></label>
      <button type="button" className="dsh-atb-btn" disabled={disabled || workspaceId.trim() === ''}
        onClick={addTransition}>{t('jira.mapping.addTransition')}</button>
    </div>
    {Object.entries(draft.transitions).map(([id, transition]) => <div key={id} className="dsh-atb-jira-row">
      <span>{workspaceLabel(workspaces, id)}</span>
      {transition.inReview !== undefined && <span>{t('jira.mapping.inReview')}: {transition.inReview}</span>}
      {transition.done !== undefined && <span>{t('jira.mapping.done')}: {transition.done}</span>}
      <button type="button" className="dsh-atb-btn" disabled={disabled}
        onClick={() => setTransition(id, undefined)}>{t('shared.confirmDelete')}</button>
    </div>)}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" className="dsh-atb-btn" data-primary="true" disabled={disabled || busy || !dirty}
        onClick={save}>{t('jira.mapping.save')}</button>
      <button type="button" className="dsh-atb-btn" disabled={disabled || busy}
        onClick={reverseSync}>{t('jira.mapping.reverseSync')}</button>
    </div>
    {busy && <p role="status">{t('jira.busy')}</p>}
    {message && <p role="alert">{message}</p>}
  </section>
}

/** A workspace's readable name, falling back to its id. */
function workspaceLabel(workspaces: JiraMappingWorkspace[], workspaceId: string): string {
  const workspace = workspaces.find(candidate => candidate.id === workspaceId)
  if (workspace === undefined) return workspaceId
  return workspace.title || workspace.path || workspaceId
}
