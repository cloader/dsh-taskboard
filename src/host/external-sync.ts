import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ExternalItem, ExternalSource, ExternalSyncRecord } from '../shared/external.ts'
import { externalKey, mergeExternalFields, normalizeExternalSource, normalizeExternalSyncRecords } from '../shared/external.ts'
import { defaultIsolationOf, defaultPermissionOf, newTaskId, normalizeTitle, type TaskRecord, type TaskLedger } from '../shared/protocol.ts'
import type { TaskStore } from './store.ts'
import type { ExternalConfig, ExternalSyncStatus, SyncResult } from '../shared/external.ts'
import type { ExternalTaskProvider, ExternalProviderRegistry } from './external-provider.ts'
import { createBuiltinProviders, jiraConnectionMatches } from './external-providers.ts'
import type { JiraConnectionService } from './jira-connection.ts'
import { normalizeConnection } from './external-config.ts'
export type { ExternalConfig, SyncResult } from '../shared/external.ts'
export type { ExternalTaskProvider } from './external-provider.ts'

type SyncState = { config?: ExternalConfig }

export function normalizeExternalConfig(raw: unknown, previous?: ExternalConfig): ExternalConfig {
  return normalizeConnection(raw, createBuiltinProviders(), previous)
}

/** Host-only connection state. Credential files live outside task exports. */
export class ExternalSyncService {
  private state: SyncState = {}
  private volatileError?: string
  private ready: Promise<void>
  private lane: Promise<unknown> = Promise.resolve()
  private running = false
  private disposed = false
  private controller?: AbortController
  private timer?: ReturnType<typeof setInterval>
  private lastAttempt = 0
  private readonly registry: ExternalProviderRegistry
  constructor(private readonly options: {
    file: string; store: TaskStore; workspaceExists: (id: string) => boolean
    provider?: (config: ExternalConfig) => ExternalTaskProvider | Promise<ExternalTaskProvider>; now?: () => number; registry?: ExternalProviderRegistry
    jira?: JiraConnectionService
  }) {
    this.registry = options.registry ?? createBuiltinProviders()
    this.ready = this.load()
    // Construction is eager, before callers await ready. Keep the rejection
    // for request guards without letting a damaged ledger terminate the host.
    void this.ready.catch(error => {
      console.warn('[dsh-taskboard] external sync initialization failed; ledger retained:', error)
    })
  }
  private now(): number { return this.options.now?.() ?? Date.now() }
  /**
   * Fill the sync account from the provider's own identity when the form left
   * it blank (Jira knows the account behind the credential). The import filter
   * compares against this value, so guessing it from the login field would
   * import nothing.
   */
  private async resolveAccount(config: ExternalConfig, signal?: AbortSignal): Promise<ExternalConfig> {
    const provider = await this.provider(config)
    if (provider.getAccount === undefined) throw new Error('sync account is required')
    let account: { account: string }
    try {
      account = await provider.getAccount(signal ?? AbortSignal.timeout(30_000))
    } catch (error) {
      throw new Error('could not resolve the sync account from these credentials', { cause: error })
    }
    if (!account.account) throw new Error('provider did not return an account')
    const next = { ...config, account: account.account }
    this.registry.get(next.provider).validate?.(next)
    return next
  }
  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.options.file, 'utf8')) as SyncState & Partial<ExternalSyncRecord>
      let removeJiraCredentials = false
      if (raw.config) {
        if (typeof raw.config.id !== 'string' || !raw.config.id) throw new Error('invalid connection identity')
        this.state.config = { ...normalizeConnection(raw.config, this.registry, undefined, false, true, true), id: raw.config.id }
        if (this.state.config.provider === 'jira') {
          removeJiraCredentials = Boolean(this.state.config.credentials.token || this.state.config.credentials.password)
          this.state.config = this.withoutJiraSecret(this.state.config)
        }
      }
      await this.options.store.load()
      // Move existing non-secret metadata once; token-only authentication is still rejected above.
      if (this.state.config && (Object.keys(raw.links ?? {}).length || raw.ignored?.length || raw.lastResult || raw.lastError)) {
        const id = this.state.config.id
        const migrated = normalizeExternalSyncRecords({ [id]: raw })[id]!
        await this.options.store.mutate('external-sync-updated', ledger => {
          if (ledger.externalSync?.[id]) return undefined
          ledger.externalSync ??= {}; ledger.externalSync[id] = migrated
          return []
        })
      }
      // Preserve any legacy sync metadata before rewriting the config file.
      if (removeJiraCredentials) await this.persist()
      this.lastAttempt = this.state.config ? this.options.store.snapshot().externalSync?.[this.state.config.id]?.lastAttemptAt ?? 0 : 0
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.volatileError = 'External sync configuration could not be loaded; reconfigure the connection.'
    }
    await this.options.store.load()
  }
  private async normalizeDraft(raw: unknown, allowEmptyMappings = false): Promise<ExternalConfig> {
    const config = normalizeConnection(raw, this.registry, this.state.config, allowEmptyMappings, false, true)
    if (config.provider === 'jira') {
      const secret = config.authMode === 'password' ? config.credentials.password : config.credentials.token
      if (!secret && (!this.options.jira || !jiraConnectionMatches(config, await this.options.jira.status()))) {
        throw new Error('enter credentials for this server/account/authentication mode')
      }
    }
    return config
  }
  private withoutJiraSecret(config: ExternalConfig): ExternalConfig {
    const { token: _token, password: _password, ...credentials } = config.credentials
    return { ...config, credentials }
  }
  private async persist(): Promise<void> {
    await mkdir(dirname(this.options.file), { recursive: true })
    const temp = `${this.options.file}.tmp`
    await writeFile(temp, JSON.stringify(this.state), { mode: 0o600 })
    await rename(temp, this.options.file)
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.lane.then(run, run)
    this.lane = next.catch(() => {})
    return next
  }
  async status(): Promise<ExternalSyncStatus> {
    await this.ready
    const config = this.state.config ? (({ credentials: _credentials, ...rest }) => rest)(this.state.config) : undefined
    const credentialPresent = Object.fromEntries(Object.entries(this.state.config?.credentials ?? {}).map(([key, value]) => [key, Boolean(value)]))
    if (this.state.config?.provider === 'jira' && this.options.jira) {
      const status = await this.options.jira.status()
      const field = this.state.config.authMode === 'password' ? 'password' : 'token'
      credentialPresent[field] = jiraConnectionMatches(this.state.config, status)
    }
    const mode = config && this.registry.get(config.provider).descriptor.authModes.find(m => m.id === config.authMode)
    const credentialValues = Object.fromEntries((mode?.fields ?? []).filter(f => f.secret === false).map(f => [f.key, this.state.config!.credentials[f.key] ?? '']))
    const ledger = this.options.store.snapshot()
    const record = config ? ledger.externalSync?.[config.id] : undefined
    return { config, credentialPresent, credentialValues, providers: this.registry.list(), running: this.running,
      jiraToolsEnabled: ledger.settings?.jiraToolsEnabled === true,
      requiresMappingReview: config?.provider === 'zentao' && !config.mappingMode,
      lastResult: record?.lastResult, lastError: this.volatileError ?? record?.lastError, lastAttemptAt: record?.lastAttemptAt, ignoredCount: record?.ignored.length ?? 0 }
  }
  async configure(raw: unknown): Promise<void> {
    await this.ready
    if (this.running) throw new Error('sync is running')
    await this.serial(async () => {
      if (this.running) throw new Error('sync is running')
      const previous = this.state.config
      let config = await this.normalizeDraft(raw)
      if (!config.account || this.registry.get(config.provider).descriptor.capabilities.accountDiscovery) config = await this.resolveAccount(config)
      // Compare the resolved identity, not a blank or hand-typed form value.
      if (previous && previous.provider === config.provider && previous.baseUrl === config.baseUrl && previous.account === config.account) {
        config.id = previous.id
      }
      if (config.mappings.some(m => m.workspaceId ? !this.options.workspaceExists(m.workspaceId) : !config.includeUnmapped)) throw new Error('unknown workspace')
      if (config.provider === 'jira') {
        const jira = this.options.jira
        if (!jira) throw new Error('Jira credential storage is unavailable')
        const authMode = config.authMode === 'password' ? 'password' : 'token'
        const account = authMode === 'password' ? config.credentials.username ?? '' : config.credentials.email ?? ''
        const secret = authMode === 'password' ? config.credentials.password : config.credentials.token
        if (secret) {
          await jira.connect({ siteUrl: config.baseUrl, email: account, authMode,
            ...(authMode === 'password' ? { password: secret } : { token: secret }) })
        }
        if (!jiraConnectionMatches(config, await jira.status())) throw new Error('Jira connection changed. Enter the credentials for this site and account.')
        config = this.withoutJiraSecret(config)
      }
      const old = this.state
      this.state = { config }
      try { await this.persist() } catch (e) { this.state = old; throw e }
      this.volatileError = undefined
    })
  }
  async clearIgnored(): Promise<void> {
    await this.ready
    if (this.running) throw new Error('sync is running')
    await this.serial(async () => {
      if (this.running) throw new Error('sync is running')
      if (!this.state.config) throw new Error('configure a connection first')
      await this.options.store.mutate('external-sync-updated', ledger => {
        const record = this.record(ledger, this.state.config!.id)
        record.ignored = []; record.links = {}
        return []
      })
    })
  }
  async resolve(taskId: string, field: string, acceptExternal: boolean, ifVersion: number): Promise<void> {
    if (!['title', 'description', 'urgency'].includes(field)) throw new Error('invalid conflict field')
    await this.options.store.mutate('task-updated', ledger => {
      const task = ledger.tasks.find(t => t.id === taskId)
      if (!task?.external || task.version !== ifVersion) throw new Error('task changed; refresh and retry')
      if (task.status === 'in_progress' || task.executions.some(e => e.outcome === 'running')) throw new Error('wait until execution finishes')
      const key = field as 'title' | 'description' | 'urgency'
      if (!task.external.conflicts.includes(key)) throw new Error('field is not an unresolved conflict')
      if (acceptExternal) {
        if (key === 'urgency') task.urgency = task.external.item.urgency
        else task[key] = task.external.item[key]
      }
      task.external.conflicts = task.external.conflicts.filter(k => k !== key)
      task.version++; task.updatedAt = this.now(); task.updatedBy = { kind: 'user' }
      return [task]
    })
  }
  private record(ledger: TaskLedger, connectionId: string): ExternalSyncRecord {
    ledger.externalSync ??= {}
    return ledger.externalSync[connectionId] ??= { links: {}, ignored: [] }
  }
  start(): void {
    if (this.timer || this.disposed) return
    this.timer = setInterval(() => { void this.tick().catch(() => {}) }, 30_000)
    this.timer.unref?.()
  }
  private async tick(): Promise<void> {
    await this.ready
    const interval = this.state.config?.intervalMinutes ?? 0
    if (this.state.config?.provider === 'zentao' && !this.state.config.mappingMode) return
    if (interval && !this.running && this.now() - this.lastAttempt >= interval * 60_000) await this.sync()
  }
  dispose(): void { this.disposed = true; if (this.timer) clearInterval(this.timer); this.controller?.abort() }
  cancel(): void { this.controller?.abort() }
  async test(raw?: unknown): Promise<void> {
    await this.ready
    const config = raw ? await this.normalizeDraft(raw, true) : this.state.config
    if (!config) throw new Error('configure a connection first')
    await (await this.provider(config)).test(AbortSignal.timeout(30_000))
  }
  private async provider(config: ExternalConfig): Promise<ExternalTaskProvider> {
    return (await this.options.provider?.(config)) ?? this.registry.create(config)
  }
  async discoverProjects(raw?: unknown) {
    await this.ready
    const config = raw ? await this.normalizeDraft(raw, true) : this.state.config
    if (!config) throw new Error('configure a connection first')
    const descriptor = this.registry.get(config.provider).descriptor
    const provider = await this.provider(config)
    if (!descriptor.capabilities.projectDiscovery || !provider.listProjects) throw new Error('project discovery is not supported')
    return provider.listProjects(AbortSignal.timeout(30_000))
  }
  async discoverAccount() {
    await this.ready
    if (!this.state.config) throw new Error('configure a connection first')
    const definition = this.registry.get(this.state.config.provider)
    const provider = await this.provider(this.state.config)
    if (!definition.descriptor.capabilities.accountDiscovery || !provider.getAccount) throw new Error('this provider requires an explicit assignee account')
    return provider.getAccount(AbortSignal.timeout(30_000))
  }
  async sync(): Promise<SyncResult> {
    await this.ready
    if (this.disposed) throw new Error('sync service stopped')
    if (this.running) throw new Error('sync is already running')
    if (!this.state.config) throw new Error('configure a connection first')
    if (this.state.config.provider === 'zentao' && !this.state.config.mappingMode) throw new Error('reassociate projects or executions before synchronizing')
    this.running = true
    this.lastAttempt = this.now()
    const config = structuredClone(this.state.config)
    this.controller = new AbortController()
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(300_000)])
    const result: SyncResult = { created: 0, updated: 0, unchanged: 0, conflicts: 0, ignored: 0, at: this.now() }
    let committed = false
    try {
      await this.options.store.load()
      const provider = await this.provider(config)
      // The provider that can identify its own account (Jira scopes the read
      // to currentUser()) is authoritative: a hand-typed login name would not
      // match the assignee display name and would import nothing.
      let account = config.account
      if (provider.getAccount !== undefined) account = (await provider.getAccount(signal)).account || account
      else if (!account) throw new Error('sync account is required')
      let mappings = config.mappings
      if (config.provider === 'zentao' && config.includeUnmapped) {
        if (!provider.listProjects) throw new Error('scope discovery is required for unmapped synchronization')
        const scopes = await provider.listProjects(signal)
        const associated = new Map(config.mappings.filter(m => m.workspaceId).map(m => [m.projectId, m]))
        for (const scope of scopes) {
          if (!new RegExp(`^${config.mappingMode}:\\d+$`).test(scope.id)) throw new Error('provider returned an unexpected mapping scope')
          if (!associated.has(scope.id)) associated.set(scope.id, { projectId: scope.id, workspaceId: '' })
        }
        mappings = [...associated.values()]
      }
      // Finish all pages before committing: a failed scan never infers deletion or advances state.
      const items: Array<{ item: ExternalItem; workspaceId: string }> = []
      for (const mapping of mappings) {
        if (mapping.workspaceId && !this.options.workspaceExists(mapping.workspaceId)) throw new Error('mapped workspace no longer exists')
        const existing = new Map(this.options.store.snapshot().tasks.filter(t => t.external?.connectionId === config.id && t.external.item.projectId === mapping.projectId)
          .map(t => [JSON.stringify([t.external!.item.type, t.external!.item.id]), { item: t.external!.item, metadataOnly: t.trashedAt !== undefined || ['done', 'canceled', 'archived'].includes(t.status) }]))
        for (const item of await provider.getItems(mapping.projectId, signal, { existing })) {
          if (item.projectId !== mapping.projectId || !config.itemTypes.includes(item.type)) throw new Error('provider returned an unexpected scope or work item type')
          const source = normalizeExternalSource({ connectionId: config.id, provider: config.provider, item, syncedAt: result.at, conflicts: [] })
          if (!source) throw new Error('provider returned an invalid work item')
          items.push({ item: source.item, workspaceId: mapping.workspaceId })
        }
      }
      signal.throwIfAborted()
      await this.serial(async () => {
        signal.throwIfAborted()
        await this.options.store.mutate('external-sync-updated', ledger => {
          signal.throwIfAborted()
          const record = this.record(ledger, config.id)
          const ignored = new Set(record.ignored)
          const links = { ...record.links }
          const changed: TaskRecord[] = []
          const byKey = new Map(ledger.tasks.filter(t => t.external).map(t => [externalKey(t.external!.connectionId, t.external!.item), t]))
          const seen = new Set<string>()
          for (const { item: rawItem, workspaceId } of items) {
            const item = { ...rawItem, title: normalizeTitle(rawItem.title) }
            const key = externalKey(config.id, item)
            if (seen.has(key)) continue
            seen.add(key)
            const task = byKey.get(key)
            // A board-created Jira issue may later be assigned to the same
            // account and appear in imports. Reuse its card, preserving local
            // fields and surfacing differences instead of creating a duplicate.
            if (!task && !links[key] && !ignored.has(key) && config.provider === 'jira') {
              const linked = ledger.tasks.find(candidate => !candidate.external && candidate.jira?.key === item.id && candidate.jira.url === item.url)
              if (linked) {
                links[key] = linked.id
                if (linked.trashedAt !== undefined) { ignored.add(key); result.ignored++; continue }
                if (linked.status === 'archived') { result.unchanged++; continue }
                const conflicts = (['title', 'description', 'urgency'] as const).filter(field => linked[field] !== item[field])
                linked.external = { connectionId: config.id, provider: config.provider, providerName: this.registry.get(config.provider).descriptor.name,
                  item, syncedAt: result.at, conflicts: ['done', 'canceled'].includes(linked.status) ? [] : conflicts }
                linked.version++; linked.updatedAt = result.at
                changed.push(linked); byKey.set(key, linked); result.updated++
                if (linked.external.conflicts.length) result.conflicts++
                continue
              }
            }
            if (task) links[key] = task.id
            if (!task && links[key]) ignored.add(key)
            if (task?.trashedAt !== undefined) { ignored.add(key); result.ignored++; continue }
            if (ignored.has(key)) { result.ignored++; continue }
            if (task?.status === 'archived') { result.unchanged++; continue }
            const source: ExternalSource = { connectionId: config.id, provider: config.provider, providerName: this.registry.get(config.provider).descriptor.name, item, syncedAt: result.at, conflicts: [] }
            if (!task) {
              if (item.closed || !(item.assignees ?? [item.assignedTo]).includes(account)) continue
              const created: TaskRecord = { id: newTaskId(), title: item.title, description: item.description, urgency: item.urgency,
                workspaceId, prompt: '', status: config.importStatus ?? 'backlog', blocked: false, execution: { mode: 'claim' },
                isolation: defaultIsolationOf(ledger.settings), permission: defaultPermissionOf(ledger.settings),
                model: ledger.settings?.defaultModel, presetId: ledger.settings?.defaultPresetId,
                version: 1, createdAt: result.at, updatedAt: result.at, createdBy: { kind: 'user' }, updatedBy: { kind: 'user' },
                comments: [], executions: [], external: source }
              ledger.tasks.push(created); changed.push(created); byKey.set(key, created); links[key] = created.id; result.created++
            } else {
              links[key] = task.id
              const workspaceChanged = config.provider === 'zentao' && task.workspaceId === '' && workspaceId !== ''
              if (workspaceChanged) task.workspaceId = workspaceId
              if (task.status === 'done' || task.status === 'canceled') {
                const old = task.external!.item
                const statusChanged = ['status', 'assignedTo', 'assignees', 'closed'].some(key => JSON.stringify(old[key as keyof ExternalItem]) !== JSON.stringify(item[key as keyof ExternalItem]))
                if (!workspaceChanged && !statusChanged && !task.external!.conflicts.length) { result.unchanged++; continue }
                task.external = { ...task.external!, item: { ...old, status: item.status, assignedTo: item.assignedTo, closed: item.closed,
                  ...(item.assignees !== undefined ? { assignees: item.assignees } : {}) }, conflicts: [], syncedAt: result.at }
                if (item.assignees === undefined) delete task.external.item.assignees
                task.version++; task.updatedAt = result.at
                changed.push(task); result.updated++
                continue
              }
              const merged = mergeExternalFields(task, task.external!, item,
                ['in_progress', 'in_review'].includes(task.status) || task.executions.some(e => e.outcome === 'running'))
              source.conflicts = merged.conflicts
              const previous = task.external!.item
              const sameItem = ([...new Set([...Object.keys(previous), ...Object.keys(item)])] as Array<keyof ExternalItem>).every(key => JSON.stringify(previous[key]) === JSON.stringify(item[key]))
              if (!workspaceChanged && sameItem && JSON.stringify(task.external!.conflicts) === JSON.stringify(source.conflicts)) { result.unchanged++; continue }
              Object.assign(task, merged.fields)
              task.external = source; task.version++; task.updatedAt = result.at
              changed.push(task); result.updated++
              if (source.conflicts.length) result.conflicts++
            }
          }
          record.ignored = [...ignored]; record.links = links; record.lastResult = result
          record.lastAttemptAt = this.lastAttempt; delete record.lastError
          return changed
        })
        committed = true
        this.volatileError = undefined
      })
      return result
    } catch (error) {
      // Never expose server bodies or request URLs (which may contain credentials).
      const message = committed ? 'Tasks were updated, but sync completion reporting failed.' : 'External sync failed. Check connection, credentials, permissions and server availability.'
      this.volatileError = message
      try {
        await this.serial(async () => this.options.store.mutate('external-sync-updated', ledger => {
          const record = this.record(ledger, config.id)
          record.lastAttemptAt = this.lastAttempt; record.lastError = message
          return []
        }))
      } catch { this.volatileError = `${message} Sync status could not be saved.` }
      throw new Error(this.volatileError, { cause: error })
    } finally { this.running = false; this.controller = undefined }
  }
}
