/**
 * The task form modal — create and edit in one polished dialog: header with
 * icon / subtitle / close, a sectioned field grid (title, project, model,
 * urgency and permission selects, description, prompt, execution-mode
 * segmented picker, cron with presets and a live next-run preview), and a
 * footer bar carrying the validation hint and the actions. The title input
 * is focused on open; Escape, close and cancel dismiss the dialog.
 *
 * @module dsh-taskboard/client/board/TaskFormModal
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { BoardController } from '../controller.ts'
import type { TaskTemplateSpec } from '../../shared/api.ts'
import type { ChecklistItem, IsolationMode, PermissionMode, PeriodicCompletion, TaskRecord, Urgency } from '../../shared/protocol.ts'
import { MAX_CHECKLIST_ITEMS, asPermission, branchNameModeOf, branchNamePrefixOf, buildBranchName, defaultIsolationOf, defaultPermissionOf, nextCronTime, parseCron } from '../../shared/protocol.ts'
import { fmtTime, initialWorkspaceId } from './format.ts'
import { useT, type Translate } from '../i18n/runtime.ts'
import { SlashPromptInput } from './SlashPromptInput.tsx'
import { useAlert } from './AlertModal.tsx'
import { dependenciesEnabled } from '../../shared/dependencies.ts'

/** One row of the configured model catalog (from llm.models). */
export interface CatalogModel {
  provider: string
  model: string
  name?: string
  reasoning?: {
    efforts: Array<{ id: string; name: string; description?: string }>
    defaultEffort?: string
  }
}

/** Local storage key for remembering the last selected model in create mode. */
export const LAST_MODEL_KEY = 'dsh-taskboard-last-model-v1'

/** Read the remembered model from localStorage. */
export function loadLastModel(): { provider: string; model: string; reasoningEffort?: string } | undefined {
  try {
    const raw = localStorage.getItem(LAST_MODEL_KEY)
    if (raw === null) return undefined
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null) {
      const { provider, model, reasoningEffort } = parsed as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      if (typeof provider === 'string' && typeof model === 'string' && provider.trim().length > 0 && model.trim().length > 0) {
        return {
          provider: provider.trim(),
          model: model.trim(),
          ...(typeof reasoningEffort === 'string' && reasoningEffort.trim().length > 0 ? { reasoningEffort: reasoningEffort.trim() } : {}),
        }
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Save the remembered model to localStorage. */
export function saveLastModel(model?: { provider: string; model: string; reasoningEffort?: string }): void {
  try {
    if (model === undefined) {
      localStorage.removeItem(LAST_MODEL_KEY)
    } else {
      localStorage.setItem(LAST_MODEL_KEY, JSON.stringify(model))
    }
  } catch { /* storage unavailable */ }
}

/** Urgency options (translated per render). */
const urgencyOptions = (t: Translate): ReadonlyArray<{ value: Urgency; label: string }> => [
  { value: 'urgent', label: t('form.urgency.urgent') },
  { value: 'normal', label: t('form.urgency.normal') },
  { value: 'relaxed', label: t('form.urgency.relaxed') },
]

/** Cron presets offered in the scheduled mode (translated per render). */
const cronPresets = (t: Translate): ReadonlyArray<{ label: string; cron: string }> => [
  { label: t('form.cron.daily'), cron: '0 9 * * *' },
  { label: t('form.cron.hourly'), cron: '0 * * * *' },
  { label: t('form.cron.every10min'), cron: '*/10 * * * *' },
  { label: t('form.cron.weekly'), cron: '0 9 * * 1' },
]

/** Permission presets aligned with DSH (translated per render). */
const permissionOptions = (t: Translate): ReadonlyArray<{ value: PermissionMode; label: string; icon: string }> => [
  { value: 'workspace-write', label: t('form.perm.write'), icon: '📁' },
  { value: 'read-only', label: t('form.perm.readOnly'), icon: '🔒' },
  { value: 'danger-full-access', label: t('form.perm.fullAccess'), icon: '⚡' },
]

/** Field shell: label + control, optionally spanning the full grid row. */
function Field({ label, required = false, full = false, children }: {
  label: string
  required?: boolean
  full?: boolean
  children: ReactNode
}) {
  return (
    <label className="dsh-atb-field" data-span={full ? 'full' : undefined}>
      <span className="dsh-atb-field-label">
        {label}
        {required && <em className="dsh-atb-req">*</em>}
      </span>
      {children}
    </label>
  )
}

/** One editable checklist row (create: fresh unchecked; edit: preserved ids/flags). */
interface CheckRow {
  id?: string
  text: string
  checked: boolean
  checkedBy?: string
  checkedAt?: number
  note?: string
}

/**
 * The checklist (DoD) editor: toggle + text + remove per row, add button,
 * cap-enforced. Edit mode preserves checked state and notes (the GUI
 * replaces the whole list on save).
 */
function ChecklistEditor({ rows, onChange, editing }: { rows: CheckRow[]; onChange: (rows: CheckRow[]) => void; editing: boolean }) {
  const t = useT()
  const setRow = (index: number, patch: Partial<CheckRow>): void => {
    const next = rows.map((row, i) => i === index ? { ...row, ...patch } : row)
    onChange(next)
  }
  const checked = rows.filter(r => r.checked).length
  return (
    <div className="dsh-atb-cke">
      {rows.map((row, index) => (
        <div key={row.id ?? `new-${index}`} className="dsh-atb-cke-row">
          {editing && (
            <input
              type="checkbox"
              className="dsh-atb-cke-box"
              checked={row.checked}
              title={t('form.check.checkedTitle', { who: row.checkedBy ?? t('form.check.notCheckedYet') })}
              onChange={e => setRow(index, { checked: e.target.checked })}
            />
          )}
          <input
            className="dsh-atb-cke-text"
            value={row.text}
            maxLength={200}
            placeholder={t('form.check.itemPlaceholder', { n: index + 1 })}
            spellCheck={false}
            onChange={e => setRow(index, { text: e.target.value })}
          />
          <button type="button" className="dsh-atb-cke-del" title={t('form.check.removeTitle')} onClick={() => onChange(rows.filter((_, i) => i !== index))}>✕</button>
        </div>
      ))}
      {rows.length < MAX_CHECKLIST_ITEMS && (
        <button type="button" className="dsh-atb-cke-add" onClick={() => onChange([...rows, { text: '', checked: false }])}>{t('form.check.add')}</button>
      )}
      {rows.length > 0 && (
        <span className="dsh-atb-cke-hint">{editing ? t('form.check.hintEdit', { checked, total: rows.length }) : t('form.check.hintCreate', { n: rows.length })}</span>
      )}
    </div>
  )
}

/**
 * The form modal. Without `task` it composes a new task (optionally
 * prefilled from a chosen template); with `task` it edits that record
 * (project, urgency, execution, model included — the GUI is the owner
 * surface).
 * @param controller - the controller.
 * @param task - the task being edited (create mode when absent).
 */
export function TaskFormModal({ controller, task }: { controller: BoardController; task?: TaskRecord }) {
  const t = useT()
  const state = controller.getSnapshot()
  const showDependencies = dependenciesEnabled(state.ledger.settings)
  const { alert: showAlert, el: alertEl } = useAlert()
  const prefill: TaskTemplateSpec | undefined = state.templatePrefill
  const editing = task !== undefined
  const [title, setTitle] = useState(task?.title ?? prefill?.title ?? '')
  const [blockedBy, setBlockedBy] = useState<string[]>(task?.blockedBy ?? [])
  const [description, setDescription] = useState(task?.description ?? prefill?.description ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? prefill?.prompt ?? '')
  // Project default (#56): board filter → configured default project → first registered.
  const defaultProject = initialWorkspaceId({
    editing: task?.workspaceId, filter: state.workspaces.length ? state.filters.workspaceId : undefined,
    settings: state.ledger.settings, workspaces: state.workspaces,
  })
  const [workspaceId, setWorkspaceId] = useState(defaultProject)
  // A create form can open before its first project arrives. Keep the
  // controlled value in sync with the option the browser displays.
  useEffect(() => {
    if (!editing && workspaceId === '' && defaultProject !== '') setWorkspaceId(defaultProject)
  }, [editing, workspaceId, defaultProject])
  const [urgency, setUrgency] = useState<Urgency>(task?.urgency ?? (prefill?.urgency === 'urgent' || prefill?.urgency === 'relaxed' ? prefill.urgency : 'normal'))
  const initExec = task?.execution ?? prefill?.execution
  // A scheduled one-shot whose trigger is fully consumed (runAt/queuedRunAt/
  // dispatchingRunAt all cleared — it already fired, #95) edits as a plain
  // claim task: rendering it as 'once' would demand a new future time and
  // permanently disable Save. The host normalizes new data; this also heals
  // legacy ledgers already carrying the spent state.
  const liveOneShotAt = initExec?.mode === 'scheduled' && initExec.cron === undefined
    ? initExec.runAt ?? task?.execution.queuedRunAt ?? task?.execution.dispatchingRunAt
    : undefined
  const [mode, setMode] = useState<'claim' | 'once' | 'periodic'>(
    initExec?.mode === 'scheduled'
      ? (initExec.cron !== undefined ? 'periodic' : liveOneShotAt !== undefined ? 'once' : 'claim')
      : 'claim',
  )
  const [cron, setCron] = useState(task?.execution.cron ?? prefill?.execution?.cron ?? '0 9 * * *')
  const [periodicCompletion, setPeriodicCompletion] = useState<PeriodicCompletion>(
    task?.execution.periodicCompletion ?? prefill?.execution?.periodicCompletion ?? 'spawn',
  )
  type SessionChoice = 'fresh' | 'reuse' | `selected:${string}`
  const initialSessionChoice: SessionChoice = task?.execution.reuseSessionId !== undefined
    ? `selected:${task.execution.reuseSessionId}`
    // Existing tasks without a policy kept #26's auto-reuse behavior.
    : task !== undefined ? (task.execution.sessionReuseMode ?? 'reuse')
      : prefill?.execution?.reuseSessionId !== undefined ? `selected:${prefill.execution.reuseSessionId}`
        : prefill?.execution?.sessionReuseMode ?? 'fresh'
  const [sessionChoice, setSessionChoice] = useState<SessionChoice>(initialSessionChoice)
  const [projectSessions, setProjectSessions] = useState<Array<{ id: string; title?: string }>>([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState(false)
  // One-shot trigger (定时执行): datetime-local string; '' = unset. A card
  // sitting in the dispatch queue seeds its reserved window (#95).
  const initRunAt = liveOneShotAt
  const initialRunAt = (() => {
    if (initRunAt === undefined) return ''
    const d = new Date(initRunAt)
    if (Number.isNaN(d.getTime())) return ''
    const pad = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  })()
  const [runAt, setRunAt] = useState(initialRunAt)
  const [catalog, setCatalog] = useState<CatalogModel[]>([])

  // Model & reasoning effort selection:
  // Explicit templates override board defaults, which override the remembered last choice.
  // Editing never inherits new-task defaults.
  const initialModel = editing ? task.model : prefill?.model ?? state.ledger.settings?.defaultModel ?? loadLastModel()
  const [model, setModel] = useState(initialModel !== undefined ? JSON.stringify({ provider: initialModel.provider, model: initialModel.model }) : '')
  const [reasoningEffort, setReasoningEffort] = useState(initialModel?.reasoningEffort ?? '')
  // Create mode starts from the template/board preset, then the deployment default.
  // '' explicitly follows deployment defaults (submit null to bypass board defaults).
  const initialPreset = editing ? task.presetId ?? '' : prefill?.presetId ?? state.ledger.settings?.defaultPresetId ?? ''
  const [presetId, setPresetId] = useState(initialPreset)
  const [presets, setPresets] = useState<Array<{ id: string; name?: string }>>([])
  const [presetDefault, setPresetDefault] = useState<string | undefined>(undefined)
  // Permission preset (0.5.5): 'workspace-write' (default) | 'read-only' | 'danger-full-access'
  const [permission, setPermission] = useState<PermissionMode>(
    task?.permission ?? (prefill?.permission ? asPermission(prefill.permission) : defaultPermissionOf(state.ledger.settings)),
  )
  // Isolation toggle: create mode starts from the board setting (0.5.0
  // 看板设置 → 默认执行隔离) or the template's choice; edit mode starts from
  // the task and locks once execution began.
  const [isolation, setIsolation] = useState<IsolationMode>(task?.isolation ?? (prefill?.isolation === 'none' ? 'none' : prefill?.isolation === 'worktree' ? 'worktree' : defaultIsolationOf(state.ledger.settings)))
  // Explicit task branch (issue #98): the field DEFAULTS to what the board
  // naming preset generates for this task (edit mode has the task id, so the
  // concrete name is computable; create mode stays blank — the host mints
  // the id). It keeps following the preset (recomputed on title edits) until
  // the user types into it or an explicit override already exists; blank
  // submits as null = follow the board preset again.
  const branchNameMode = branchNameModeOf(state.ledger.settings)
  const branchNamePrefix = branchNamePrefixOf(state.ledger.settings)
  const [branch, setBranch] = useState(
    task?.branch ?? prefill?.branch ?? (editing && task !== undefined ? buildBranchName(task.title, task.id, branchNameMode, branchNamePrefix) : ''),
  )
  const [branchFollows, setBranchFollows] = useState(task?.branch === undefined && prefill?.branch === undefined)
  // Placeholder = the board rule applied to the CURRENT title. Edit mode has
  // the pinned id; create mode has none yet, so the id renders as the
  // literal `ID` placeholder (an empty title as 标题) — buildBranchName's own
  // fallback covers the rest.
  const branchPlaceholder = editing && task !== undefined
    ? buildBranchName(title, task.id, branchNameMode, branchNamePrefix)
    : buildBranchName(title.trim().length > 0 ? title : '标题', 'ID', branchNameMode, branchNamePrefix)
  // Checklist (0.4.0): create = template texts / blank rows; edit = live items.
  const [checkRows, setCheckRows] = useState<CheckRow[]>(
    task?.checklist !== undefined && task.checklist.length > 0
      ? task.checklist.map(i => ({ ...i }))
      : (prefill?.checklist ?? []).map(text => ({ text, checked: false })),
  )
  const titleRef = useRef<HTMLInputElement>(null)
  // One in-flight write at a time: the foot buttons disable while a
  // create/update/run round-trip is pending — a double click used to fire
  // duplicate creates (and runs) before the first one returned (review P0).
  const [busy, setBusy] = useState(false)
  const [imageUploading, setImageUploading] = useState(false)

  // Focus the title on open; Escape closes the form, while backdrop clicks do not.
  useEffect(() => {
    titleRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') controller.closeForm()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [controller])

  // Model catalog: query runtime or fallback to host API
  useEffect(() => {
    void controller.fetchModelCatalog().then(setCatalog).catch(() => setCatalog([]))
  }, [controller])

  useEffect(() => {
    if (workspaceId === '') return
    let active = true
    setSessionsLoading(true)
    setSessionsError(false)
    void controller.fetchProjectSessions(workspaceId).then(sessions => {
      if (active) setProjectSessions(sessions)
    }).catch(() => {
      if (active) { setProjectSessions([]); setSessionsError(true) }
    }).finally(() => { if (active) setSessionsLoading(false) })
    return () => { active = false }
  }, [controller, workspaceId])

  // Preset roster: query runtime or fallback to host API; pre-select the deployment default in
  // create mode (unless a template pinned one) so executions run with a
  // real tool set out of the box.
  useEffect(() => {
    void controller.fetchPresetCatalog().then(roster => {
      setPresets(roster.presets)
      setPresetDefault(roster.defaultId)
      // CREATE mode only (review P1): pre-selecting in edit mode would
      // silently pin the deployment default onto tasks that deliberately
      // follow it. In create mode `task` is undefined, so checking
      // `initialPreset` (template pin) alone is sufficient.
      if (!editing && initialPreset === '' && roster.defaultId !== undefined) setPresetId(roster.defaultId)
    }).catch(() => setPresets([]))
  }, [controller, editing, task?.presetId, initialPreset])

  // Live cron validation + next-run preview (same math as the host).
  const cronMatch = mode === 'periodic' ? parseCron(cron.trim()) : null
  const nextRun = cronMatch !== null ? nextCronTime(cronMatch, Date.now()) : null
  const cronBad = mode === 'periodic' && (cronMatch === null || nextRun === null)
  const runAtMs = mode === 'once' && runAt !== '' ? new Date(runAt).getTime() : NaN
  // Ordinary edits must leave the host-owned trigger/queue untouched. A due
  // runAt can still be waiting for the next scheduler tick; queued windows
  // are already in the past. Only a changed schedule needs a future time.
  const preserveOneShot = editing && mode === 'once' && liveOneShotAt !== undefined
    && runAt === initialRunAt && sessionChoice === initialSessionChoice && workspaceId === task.workspaceId
  const runAtBad = mode === 'once' && !preserveOneShot && (runAt === '' || Number.isNaN(runAtMs) || runAtMs <= Date.now())
  const workspace = state.workspaces.find(ws => ws.id === workspaceId)
  const valid = title.trim().length > 0 && workspace !== undefined && !cronBad && !runAtBad
    && (mode === 'claim' || !sessionChoice.startsWith('selected:') || (!sessionsLoading && projectSessions.some(s => s.id === sessionChoice.slice('selected:'.length))))

  /** Execution payload for submit: claim | periodic (cron) | one-shot (runAt ISO). */
  const executionPayload = (): { mode: 'claim' | 'scheduled'; cron?: string; runAt?: string; periodicCompletion?: PeriodicCompletion; reuseSessionId?: string; sessionReuseMode?: 'fresh' | 'reuse' } | undefined => {
    if (preserveOneShot) return undefined
    const reuse = sessionChoice.startsWith('selected:')
      ? { reuseSessionId: sessionChoice.slice('selected:'.length) }
      : { sessionReuseMode: sessionChoice === 'reuse' ? 'reuse' as const : 'fresh' as const }
    if (mode === 'periodic') return { mode: 'scheduled', cron: cron.trim(), periodicCompletion, ...reuse }
    // A one-shot task has no later trigger to reuse. Preserve its original
    // contract: new conversation by default, or one explicit project session.
    if (mode === 'once') return { mode: 'scheduled', runAt: new Date(runAt).toISOString(),
      ...(sessionChoice.startsWith('selected:') ? { reuseSessionId: sessionChoice.slice('selected:'.length) } : {}) }
    return { mode: 'claim' }
  }

  // A task already in progress cannot be run again (host rejects it).
  const runBlocked = editing && task.status === 'in_progress'

  // Isolation editability: locked once the task has execution history (the
  // branch and its baseline depend on the choice — plan §3.1).
  const isolationLocked = editing && ((task.executions?.length ?? 0) > 0 || task.status === 'in_progress')
  const gitOk = controller.gitAvailable(workspaceId)
  const probeWarning = workspace?.degraded
    ? t(workspace.degradedReason === 'timeout' ? 'form.iso.probeTimeout' : 'form.iso.probeError')
    : undefined
  const unavailableHint = probeWarning ? t('form.iso.unknown') : t('form.iso.nonGit')
  // 0.6.3: how many repos a task mirror of this workspace would cover — >1
  // shows the auto-mirror note under the picker (multi-repo is automatic,
  // there is deliberately no per-task repo selection this release).
  const repoCount = controller.repoCount(workspaceId)
  // Non-git project: the worktree option is disabled; submitting keeps the
  // default (runtime auto-degrades with a note) instead of persisting 'none'.
  const isolationDisabled = isolationLocked || !gitOk

  /**
   * Isolation payload for submit: undefined lets the HOST materialize the
   * current board default at creation (non-git projects degrade naturally).
   */
  const isolationPayload = (): string | undefined => {
    if (!gitOk) return undefined
    return isolation
  }

  /**
   * Branch payload for submit (issue #98): trimmed input; undefined (blank)
   * follows the board naming preset. Host-side sanitize is fail-soft.
   */
  const branchPayload = (): string | undefined => {
    const b = branch.trim()
    return b.length > 0 ? b : undefined
  }

  /** Preset payload: '' explicitly follows the deployment default (submit null). */
  const presetPayload = (): string | undefined => (presetId.trim().length > 0 ? presetId.trim() : undefined)

  /** Checklist rows with non-empty text (blank rows are dropped on submit). */
  const filledRows = (): CheckRow[] => checkRows.map(r => ({ ...r, text: r.text.trim() })).filter(r => r.text.length > 0)

  const parsedModel = model !== '' ? (JSON.parse(model) as { provider: string; model: string }) : undefined
  const currentCatalogModel = parsedModel !== undefined ? catalog.find(m => m.provider === parsedModel.provider && m.model === parsedModel.model) : undefined
  const modelReasoning = currentCatalogModel?.reasoning

  const buildPickedModel = (): { provider: string; model: string; reasoningEffort?: string } | undefined => {
    if (parsedModel === undefined) return undefined
    const eff = reasoningEffort.trim()
    return {
      provider: parsedModel.provider,
      model: parsedModel.model,
      ...(eff.length > 0 ? { reasoningEffort: eff } : {}),
    }
  }

  const submit = (): void => {
    if (!valid || busy || imageUploading) return
    const picked = buildPickedModel()
    if (!editing) saveLastModel(picked)
    const isolationOut = isolationPayload()
    const branchOut = branchPayload()
    const presetOut = presetPayload()
    const rows = filledRows()
    setBusy(true)
    const action = editing
      ? controller.update(task.id, task.version, {
        title,
        description,
        prompt,
        urgency,
        ...(showDependencies ? { blockedBy } : {}),
        workspaceId,
        execution: executionPayload(),
        // '' in edit mode clears the pinned model back to the default.
        model: picked ?? null,
        ...(isolationOut !== undefined && !isolationLocked ? { isolation: isolationOut } : {}),
        // Issue #98: editable only before the first execution; null clears
        // the override (back to the board naming preset).
        ...(isolationLocked ? {} : { branch: branchOut ?? null }),
        presetId: presetOut ?? null,
        permission,
        // [] clears the checklist (host deletes the field on empty).
        checklist: rows.length > 0 ? rows : null,
      })
      : controller.create({
        title,
        workspaceId,
        urgency,
        ...(showDependencies ? { blockedBy } : {}),
        description: description.length > 0 ? description : undefined,
        prompt: prompt.length > 0 ? prompt : undefined,
        execution: executionPayload(),
        model: picked ?? null,
        ...(isolationOut !== undefined ? { isolation: isolationOut } : {}),
        ...(branchOut !== undefined ? { branch: branchOut } : {}),
        presetId: presetOut ?? null,
        permission,
        ...(rows.length > 0 ? { checklist: rows.map(r => r.text) } : {}),
      })
    void action.catch(() => undefined).finally(() => setBusy(false))
  }

  /** Save the form, then immediately trigger a manual run of the task. */
  const submitAndRun = (): void => {
    if (!valid || runBlocked || busy || imageUploading) return
    const picked = buildPickedModel()
    if (!editing) saveLastModel(picked)
    const isolationOut = isolationPayload()
    const branchOut = branchPayload()
    const presetOut = presetPayload()
    const rows = filledRows()
    setBusy(true)
    void (async () => {
      if (editing) {
        const saved = await controller.update(task.id, task.version, {
          title,
          description,
          prompt,
          urgency,
          ...(showDependencies ? { blockedBy } : {}),
          workspaceId,
          execution: executionPayload(),
          model: picked ?? null,
          ...(isolationOut !== undefined && !isolationLocked ? { isolation: isolationOut } : {}),
          ...(isolationLocked ? {} : { branch: branchOut ?? null }),
          presetId: presetOut ?? null,
          permission,
          checklist: rows.length > 0 ? rows : null,
        })
        if (saved) await controller.run(task.id)
      } else {
        const id = await controller.create({
          title,
          workspaceId,
          urgency,
          ...(showDependencies ? { blockedBy } : {}),
          description: description.length > 0 ? description : undefined,
          prompt: prompt.length > 0 ? prompt : undefined,
          execution: executionPayload(),
          model: picked ?? null,
          ...(isolationOut !== undefined ? { isolation: isolationOut } : {}),
          ...(branchOut !== undefined ? { branch: branchOut } : {}),
          presetId: presetOut ?? null,
          permission,
          ...(rows.length > 0 ? { checklist: rows.map(r => r.text) } : {}),
        })
        if (id !== undefined) await controller.run(id)
      }
    })().catch(() => undefined).finally(() => setBusy(false))
  }

  /** Save the current form contents as a reusable task template (0.8.8). */
  const saveAsTemplate = (): void => {
    if (busy || imageUploading) return
    const name = title.trim()
    if (name.length === 0) return
    const rows = filledRows()
    const templateBranch = branchPayload()
    void controller.upsertTemplate({
      name: name.slice(0, 60),
      task: {
        title: name,
        description: description.length > 0 ? description : undefined,
        prompt: prompt.length > 0 ? prompt : undefined,
        urgency,
        execution: executionPayload(),
        model: buildPickedModel(),
        isolation: isolationPayload(),
        ...(templateBranch !== undefined ? { branch: templateBranch } : {}),
        presetId: presetPayload(),
        permission,
        checklist: rows.length > 0 ? rows.map(r => r.text) : undefined,
      },
    }).then(ok => { if (ok) showAlert(t('detail.action.saveTplDone')) })
  }

  const hint = !valid
    ? (title.trim().length === 0
        ? t('form.hint.needTitle')
        : workspace === undefined
          ? t('form.hint.needProject')
          : runAtBad ? t('form.hint.runAtBad') : t('form.hint.cronBad'))
    : mode === 'periodic' && nextRun !== null
      ? t('form.hint.nextRun', { time: fmtTime(nextRun) })
      : mode === 'once' && !Number.isNaN(runAtMs)
        ? t('form.hint.onceAt', { time: fmtTime(runAtMs) })
      : editing
        ? t('form.hint.saveVersion', { v: task.version, next: task.version + 1 })
        : t('form.hint.createClaim')

  return (
    <div className="dsh-atb-modal-backdrop">
      <div className="dsh-atb-modal dsh-atb-taskform-modal" data-mode={editing ? 'edit' : 'create'} role="dialog" aria-modal="true" aria-label={editing ? t('form.title.edit') : t('form.title.create')}>
        <div className="dsh-atb-modal-head">
          <span className="dsh-atb-modal-headicon">{editing ? '✎' : '✚'}</span>
          <div className="dsh-atb-modal-headtext">
            <h3>{editing ? t('form.title.edit') : t('form.title.create')}</h3>
            <p>{editing ? t('form.subtitle.edit') : t('form.subtitle.create')}</p>
          </div>
          <button type="button" className="dsh-atb-modal-close" aria-label={t('shared.close')} onClick={() => controller.closeForm()}>✕</button>
        </div>

        <div className="dsh-atb-modal-body dsh-atb-taskform-body">
          {/* Left Column: Core Fields & Execution Configurations */}
          <div className="dsh-atb-form-col dsh-atb-form-left">
            <Field label={t('form.field.title')} required full>
              <input ref={titleRef} value={title} maxLength={200} placeholder={t('form.field.titlePlaceholder')}
                onChange={e => {
                  const next = e.target.value
                  setTitle(next)
                  // While the branch field still follows the board preset,
                  // keep its derived value in step with the title.
                  if (branchFollows && editing && task !== undefined) {
                    setBranch(buildBranchName(next, task.id, branchNameMode, branchNamePrefix))
                  }
                }} />
            </Field>
            {showDependencies && <Field label={t('dependency.prerequisites')} full>
              <div>{state.ledger.tasks.filter(candidate => candidate.workspaceId === workspaceId && candidate.id !== task?.id && candidate.trashedAt === undefined
                && (candidate.status === 'todo' || task?.blockedBy?.includes(candidate.id))).map(candidate => (
                <label key={candidate.id} style={{ display: 'block' }}>
                  <input type="checkbox" checked={blockedBy.includes(candidate.id)} onChange={e => setBlockedBy(e.target.checked ? [...blockedBy, candidate.id] : blockedBy.filter(id => id !== candidate.id))} /> {candidate.title} ({candidate.id}, {candidate.status})
                </label>
              ))}{blockedBy.filter(id => !state.ledger.tasks.some(candidate => candidate.id === id && candidate.workspaceId === workspaceId && candidate.trashedAt === undefined)).map(id => (
                <label key={id} style={{ display: 'block' }}>
                  <input type="checkbox" checked onChange={() => setBlockedBy(blockedBy.filter(value => value !== id))} /> {id} ({t('dependency.unavailable')})
                </label>
              ))}</div>
            </Field>}

            <div className="dsh-atb-form-subgrid">
              <Field label={t('form.field.project')} required>
                <select value={workspaceId} onChange={e => { setWorkspaceId(e.target.value); setBlockedBy([]); setSessionChoice('fresh'); setProjectSessions([]) }}>
                  {workspaceId !== '' && !workspace && <option value={workspaceId} disabled>{t('form.hint.needProject')}</option>}
                  {state.workspaces.map(ws => <option key={ws.id} value={ws.id}>{ws.title || ws.path}</option>)}
                </select>
              </Field>

              <Field label={t('form.field.model')}>
                <select
                  value={model}
                  onChange={e => {
                    const val = e.target.value
                    setModel(val)
                    if (val === '') {
                      setReasoningEffort('')
                    } else {
                      const pm = JSON.parse(val) as { provider: string; model: string }
                      const cm = catalog.find(m => m.provider === pm.provider && m.model === pm.model)
                      if (cm?.reasoning?.defaultEffort !== undefined) {
                        setReasoningEffort(cm.reasoning.defaultEffort)
                      } else {
                        setReasoningEffort('')
                      }
                    }
                  }}
                >
                  <option value="">{t('form.field.modelDefault')}</option>
                  {parsedModel !== undefined && currentCatalogModel === undefined && <option value={model}>{parsedModel.model} ({parsedModel.provider})</option>}
                  {catalog.map(m => (
                    <option key={`${m.provider}/${m.model}`} value={JSON.stringify({ provider: m.provider, model: m.model })}>
                      {t('form.model.option', { name: m.name ?? m.model, provider: m.provider })}
                    </option>
                  ))}
                </select>
              </Field>

              {parsedModel !== undefined && (
                <Field label={t('form.field.effort')}>
                  <select
                    value={reasoningEffort}
                    onChange={e => setReasoningEffort(e.target.value)}
                    title={t('form.field.effortTitle')}
                  >
                    <option value="">{t('form.effort.follow')}{modelReasoning?.defaultEffort !== undefined ? t('shared.current', { name: modelReasoning.efforts.find(ef => ef.id === modelReasoning.defaultEffort)?.name ?? modelReasoning.defaultEffort }) : ''}</option>
                    {reasoningEffort !== '' && !(modelReasoning !== undefined && modelReasoning.efforts.length > 0
                      ? modelReasoning.efforts.some(eff => eff.id === reasoningEffort)
                      : ['low', 'medium', 'high', 'none'].includes(reasoningEffort)) && (
                      <option value={reasoningEffort}>{reasoningEffort}</option>
                    )}
                    {modelReasoning !== undefined && modelReasoning.efforts.length > 0 ? (
                      modelReasoning.efforts.map(eff => (
                        <option key={eff.id} value={eff.id}>
                          {eff.name}{eff.description ? ` (${eff.description})` : ''}
                        </option>
                      ))
                    ) : (
                      <>
                        <option value="low">{t('form.effort.low')}</option>
                        <option value="medium">{t('form.effort.medium')}</option>
                        <option value="high">{t('form.effort.high')}</option>
                        <option value="none">{t('form.effort.none')}</option>
                      </>
                    )}
                  </select>
                </Field>
              )}

              {(presets.length > 0 || presetId !== '') && (
                <Field label={t('form.field.preset')}>
                  <select value={presetId} onChange={e => setPresetId(e.target.value)} title={t('form.field.presetTitle')}>
                    <option value="">{t('form.preset.follow')}{presetDefault !== undefined ? t('shared.current', { name: presets.find(p => p.id === presetDefault)?.name ?? presetDefault }) : ''}</option>
                    {presetId !== '' && !presets.some(p => p.id === presetId) && <option value={presetId}>{presetId}</option>}
                    {presets.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name ?? p.id}{p.id === presetDefault ? t('form.preset.defaultTag') : ''}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
            </div>

            <div className="dsh-atb-form-subgrid">
              <Field label={t('form.field.permission')}>
                <select className="dsh-atb-permission-select" value={permission} onChange={e => setPermission(asPermission(e.target.value))}>
                  {permissionOptions(t).map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.icon} {opt.label}{opt.value === 'workspace-write' ? t('form.perm.defaultTag') : ''}</option>
                  ))}
                </select>
              </Field>
              <Field label={t('form.field.urgency')}>
                <select className="dsh-atb-urgency-select" value={urgency} onChange={e => setUrgency(e.target.value as Urgency)}>
                  {urgencyOptions(t).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </Field>
            </div>

            <Field label={t('form.field.mode')} full>
              <div className="dsh-atb-mode-picker" data-exec="true">
                <button type="button" className="dsh-atb-mode-opt" data-on={mode === 'claim'} onClick={() => setMode('claim')}>
                  <span className="dsh-atb-mode-name">{t('form.mode.claim')}</span>
                  <span className="dsh-atb-mode-hint">{t('form.mode.claimHint')}</span>
                </button>
                <button type="button" className="dsh-atb-mode-opt" data-on={mode === 'once'} onClick={() => setMode('once')}>
                  <span className="dsh-atb-mode-name">{t('form.mode.once')}</span>
                  <span className="dsh-atb-mode-hint">{t('form.mode.onceHint')}</span>
                </button>
                <button type="button" className="dsh-atb-mode-opt" data-on={mode === 'periodic'} onClick={() => setMode('periodic')}>
                  <span className="dsh-atb-mode-name">{t('form.mode.periodic')}</span>
                  <span className="dsh-atb-mode-hint">{t('form.mode.periodicHint')}</span>
                </button>
              </div>
            </Field>

            {mode === 'once' && (
              <Field label={t('form.field.runAt')} required full>
                <input
                  type="datetime-local"
                  className={runAtBad ? 'dsh-atb-input-bad' : undefined}
                  value={runAt}
                  onChange={e => setRunAt(e.target.value)}
                  spellCheck={false}
                />
              </Field>
            )}

            {mode === 'periodic' && (
              <>
                <Field label={t('form.field.cron')} required full>
                  <input
                    className={cronBad ? 'dsh-atb-input-bad' : undefined}
                    value={cron}
                    onChange={e => setCron(e.target.value)}
                    placeholder={t('form.cron.placeholder')}
                    spellCheck={false}
                  />
                  <span className="dsh-atb-cron-presets">
                    {cronPresets(t).map(p => (
                      <button
                        key={p.cron}
                        type="button"
                        className="dsh-atb-cron-preset"
                        data-on={cron.trim() === p.cron}
                        onClick={() => setCron(p.cron)}
                      >
                        {p.label}
                      </button>
                    ))}
                    {!cronBad && nextRun !== null && <span className="dsh-atb-cron-next">{t('form.cron.next', { time: fmtTime(nextRun) })}</span>}
                  </span>
                </Field>
                <Field label={t('form.field.periodicCompletion')} full>
                  <div className="dsh-atb-mode-picker">
                    <button type="button" className="dsh-atb-mode-opt" data-on={periodicCompletion === 'rearm'} onClick={() => setPeriodicCompletion('rearm')}>
                      <span className="dsh-atb-mode-name">{t('form.periodicCompletion.rearm')}</span>
                      <span className="dsh-atb-mode-hint">{t('form.periodicCompletion.rearmHint')}</span>
                    </button>
                    <button type="button" className="dsh-atb-mode-opt" data-on={periodicCompletion === 'spawn'} onClick={() => setPeriodicCompletion('spawn')}>
                      <span className="dsh-atb-mode-name">{t('form.periodicCompletion.spawn')}</span>
                      <span className="dsh-atb-mode-hint">{t('form.periodicCompletion.spawnHint')}</span>
                    </button>
                  </div>
                </Field>
              </>
            )}

            {mode === 'periodic' && (
              <Field label={t('form.field.reuseSession')} full>
                <select value={sessionChoice} onChange={e => setSessionChoice(e.target.value as SessionChoice)}>
                  <option value="fresh">{t('form.session.fresh')}</option>
                  <option value="reuse">{t('form.session.reuse')}</option>
                  {projectSessions.map(session => <option key={session.id} value={`selected:${session.id}`}>{session.title ?? session.id}</option>)}
                </select>
                {sessionsLoading && <span className="dsh-atb-isolation-note">{t('shared.loading')}</span>}
                {sessionsError && <span className="dsh-atb-isolation-note">{t('form.session.unavailable')}</span>}
                {!sessionsLoading && !sessionsError && sessionChoice.startsWith('selected:') && !projectSessions.some(session => session.id === sessionChoice.slice('selected:'.length)) && (
                  <span className="dsh-atb-isolation-note">{t('form.session.missing')}</span>
                )}
              </Field>
            )}

            {mode === 'once' && (
              <Field label={t('form.field.reuseSession')} full>
                <select value={sessionChoice.startsWith('selected:') ? sessionChoice : 'fresh'} onChange={e => setSessionChoice(e.target.value === 'fresh' ? 'fresh' : `selected:${e.target.value}`)}>
                  <option value="fresh">{t('form.session.new')}</option>
                  {projectSessions.map(session => <option key={session.id} value={session.id}>{session.title ?? session.id}</option>)}
                </select>
                {sessionsLoading && <span className="dsh-atb-isolation-note">{t('shared.loading')}</span>}
                {sessionsError && <span className="dsh-atb-isolation-note">{t('form.session.unavailable')}</span>}
                {!sessionsLoading && !sessionsError && sessionChoice.startsWith('selected:') && !projectSessions.some(session => session.id === sessionChoice.slice('selected:'.length)) && (
                  <span className="dsh-atb-isolation-note">{t('form.session.missing')}</span>
                )}
              </Field>
            )}

            <Field label={t('form.field.isolation')} full>
              <div className="dsh-atb-mode-picker" data-disabled={isolationDisabled ? 'true' : undefined}>
                <button
                  type="button"
                  className="dsh-atb-mode-opt"
                  data-on={isolation === 'worktree'}
                  disabled={isolationDisabled}
                  title={isolationLocked ? t('form.iso.locked') : !gitOk ? unavailableHint : t('form.iso.worktreeTitle')}
                  onClick={() => setIsolation('worktree')}
                >
                  <span className="dsh-atb-mode-name">{t('form.iso.worktree')}</span>
                  <span className="dsh-atb-mode-hint">
                    {isolationLocked ? t('form.iso.lockedShort') : !gitOk ? unavailableHint : t('form.iso.worktreeHint')}
                  </span>
                </button>
                <button
                  type="button"
                  className="dsh-atb-mode-opt"
                  data-on={isolation === 'none'}
                  disabled={isolationDisabled}
                  title={isolationLocked ? t('form.iso.locked') : t('form.iso.noneTitle')}
                  onClick={() => setIsolation('none')}
                >
                  <span className="dsh-atb-mode-name">{t('form.iso.none')}</span>
                  <span className="dsh-atb-mode-hint">{isolationLocked ? t('form.iso.lockedShort') : !gitOk && !probeWarning ? t('form.iso.noneHintNonGit') : t('form.iso.noneHint')}</span>
                </button>
              </div>
              {probeWarning && <span className="dsh-atb-isolation-note" role="status">{probeWarning}</span>}
              {!gitOk && !isolationLocked && !probeWarning && (
                <span className="dsh-atb-isolation-note">{t('form.iso.nonGitNote')}</span>
              )}
              {gitOk && !isolationLocked && !probeWarning && repoCount > 1 && (
                <span className="dsh-atb-isolation-note" data-mirror="true">{t('form.iso.mirrorNote', { n: repoCount })}</span>
              )}
              {isolation === 'worktree' && (
                <>
                  <input
                    value={branch}
                    disabled={isolationLocked || !gitOk}
                    maxLength={60}
                    spellCheck={false}
                    placeholder={branchPlaceholder}
                    onChange={e => { setBranchFollows(false); setBranch(e.target.value) }}
                  />
                  <span className="dsh-atb-isolation-note">
                    {isolationLocked ? t('form.iso.branchLocked') : t('form.iso.branchNote')}
                  </span>
                </>
              )}
            </Field>

            <Field label={editing ? t('form.field.checklist') : t('form.field.checklistOptional')} full>
              <ChecklistEditor rows={checkRows} onChange={setCheckRows} editing={editing} />
            </Field>
          </div>

          {/* Right Column: Description & Execution Prompt */}
          <div className="dsh-atb-form-col dsh-atb-form-right">
            <Field label={editing ? t('form.field.description') : t('form.field.descriptionOptional')} full>
              <SlashPromptInput
                value={description}
                onChange={setDescription}
                controller={controller}
                rows={7}
                placeholder={t('form.desc.placeholder')}
                allowImages
                onUploadingChange={setImageUploading}
              />
            </Field>

            <Field label={editing ? t('form.field.prompt') : t('form.field.promptOptional')} full>
              <SlashPromptInput
                value={prompt}
                onChange={setPrompt}
                controller={controller}
                rows={7}
                placeholder={t('form.prompt.placeholder')}
              />
            </Field>
          </div>
        </div>

        <div className="dsh-atb-modal-foot">
          <span className="dsh-atb-modal-hint" data-tone={valid ? undefined : 'bad'}>{hint}</span>
          <span className="dsh-atb-modal-footbtns">
            <button type="button" className="dsh-atb-btn" onClick={() => controller.closeForm()}>{t('shared.cancel')}</button>
            <button
              type="button"
              className="dsh-atb-btn"
              disabled={title.trim().length === 0 || busy || imageUploading}
              title={t('detail.action.saveTplTitle')}
              onClick={saveAsTemplate}
            >
              {t('detail.action.saveTpl')}
            </button>
            <button
              type="button"
              className="dsh-atb-btn"
              disabled={!valid || runBlocked || busy || imageUploading}
              title={runBlocked ? t('form.action.runBlockedTitle') : busy || imageUploading ? t('form.action.runBusyTitle') : t('form.action.runTitle')}
              onClick={submitAndRun}
            >
              {t('form.action.run')}
            </button>
            <button type="button" className="dsh-atb-btn" data-primary="true" disabled={!valid || busy || imageUploading} onClick={submit}>
              {editing ? t('form.action.save') : t('form.action.create')}
            </button>
          </span>
        </div>
      </div>
      {alertEl}
    </div>
  )
}

/** The record shape this form edits (narrow structural type to avoid a value import). */
interface TaskRecordLike {
  id: string
  version: number
  status?: string
  title: string
  description: string
  prompt: string
  workspaceId: string
  urgency: Urgency
  execution: { mode: 'claim' | 'scheduled'; cron?: string; runAt?: number }
  model?: { provider: string; model: string; reasoningEffort?: string }
  isolation?: IsolationMode
  presetId?: string
  checklist?: ChecklistItem[]
  executions?: unknown[]
}
