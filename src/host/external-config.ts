import type { ExternalConfig } from '../shared/external.ts'
import { newTaskId } from '../shared/protocol.ts'
import type { ExternalProviderRegistry } from './external-provider.ts'

/** Platform-neutral validation; each registered provider validates its own scope/options. */
export function normalizeConnection(raw: unknown, registry: ExternalProviderRegistry, previous?: ExternalConfig, allowEmptyMappings = false, allowLegacyMappings = false, storedJiraSecret?: 'load' | 'reuse'): ExternalConfig {
  if (!raw || typeof raw !== 'object') throw new Error('invalid external connection')
  const e = raw as Record<string, unknown>
  const provider = typeof e.provider === 'string' ? e.provider : previous?.provider ?? 'zentao'
  const definition = registry.get(provider)
  const descriptor = definition.descriptor
  const mappingMode = provider === 'zentao' ? e.mappingMode : undefined
  if (provider === 'zentao' && e.includeUnmapped !== undefined && typeof e.includeUnmapped !== 'boolean') throw new Error('invalid unmapped sync setting')
  const includeUnmapped = provider === 'zentao' && e.includeUnmapped === true
  const authMode = typeof e.authMode === 'string' ? e.authMode : descriptor.authModes[0]!.id
  const mode = descriptor.authModes.find(m => m.id === authMode)
  if (!mode) throw new Error('unsupported authentication mode')
  const baseUrlText = String(e.baseUrl ?? descriptor.defaultBaseUrl ?? '').trim()
  if (!baseUrlText) throw new Error('server URL is required')
  const baseUrl = new URL(baseUrlText)
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) throw new Error('invalid server URL')
  const url = baseUrl.href.replace(/\/$/, '')
  const account = typeof e.account === 'string' ? e.account.trim() : ''
  // A provider that can discover its own account (Jira) may leave it blank:
  // the sync service fills the identity from the credential before saving.
  if (!account && !descriptor.capabilities.accountDiscovery) throw new Error('sync account is required')
  const incoming = e.credentials && typeof e.credentials === 'object' && !Array.isArray(e.credentials) ? e.credentials as Record<string, unknown> : {}
  const sameServer = previous?.provider === provider && previous.baseUrl === url
  const sameSource = sameServer && previous.account === account
  // Jira resolves the assignee after connecting; the optional assignee text
  // is not the identity of the saved login credential.
  const sameLogin = provider !== 'jira' || mode.fields.filter(field => field.secret === false).every(field => {
    const value = incoming[field.key]
    return value === undefined || value === previous?.credentials[field.key]
  })
  const sameIdentity = sameServer && previous.authMode === authMode && sameLogin
    && (provider === 'jira' || sameSource)
  const credentials: Record<string, string> = {}
  for (const field of mode.fields) {
    const value = incoming[field.key]
    if (value !== undefined && typeof value !== 'string') throw new Error('invalid credential value')
    // An optional field may be cleared explicitly; only an absent value keeps
    // the previous credential of the same identity.
    const provided = typeof value === 'string' && (value.length > 0 || field.optional === true)
    const credential = provided ? value as string : sameIdentity ? previous!.credentials[field.key] ?? '' : ''
    const storedSecret = provider === 'jira' && field.secret !== false
      && (storedJiraSecret === 'load' || (storedJiraSecret === 'reuse' && sameIdentity))
    if (!credential && field.optional !== true && !storedSecret) throw new Error('enter credentials for this server/account/authentication mode')
    credentials[field.key] = credential
  }
  if (provider === 'zentao' && mappingMode !== 'project' && mappingMode !== 'execution'
    && !(allowLegacyMappings && mappingMode === undefined)) throw new Error('select a project or execution mapping mode')
  if (!Array.isArray(e.mappings)) throw new Error('at least one project mapping is required')
  const mappings = e.mappings.filter((r: unknown) => provider !== 'zentao' || includeUnmapped || !r || typeof r !== 'object' || (r as Record<string, unknown>).workspaceId !== '').map((r: unknown) => {
    if (!r || typeof r !== 'object') throw new Error('invalid mapping')
    const m = r as Record<string, unknown>
    if (typeof m.projectId !== 'string' || !m.projectId.trim() || typeof m.workspaceId !== 'string' || (!m.workspaceId && !includeUnmapped)) throw new Error('invalid mapping')
    return { projectId: m.projectId.trim(), workspaceId: m.workspaceId }
  })
  if (!allowEmptyMappings && provider !== 'zentao' && !mappings.length) throw new Error('at least one project mapping is required')
  if (new Set(mappings.map(m => m.projectId)).size !== mappings.length) throw new Error('duplicate project mapping')
  const intervalMinutes = Number(e.intervalMinutes ?? 0)
  const importStatus = e.importStatus ?? 'backlog'
  if (importStatus !== 'backlog' && importStatus !== 'todo') throw new Error('import status must be backlog or todo')
  if (!Number.isInteger(intervalMinutes) || (intervalMinutes !== 0 && (intervalMinutes < 5 || intervalMinutes > 1440))) throw new Error('sync interval must be 0 or 5–1440 minutes')
  const since = String(e.since ?? '')
  if (since && (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !Number.isFinite(Date.parse(since)) || new Date(since).toISOString().slice(0, 10) !== since)) throw new Error('invalid start date')
  const itemTypes: string[] = e.itemTypes === undefined ? [descriptor.capabilities.itemTypes[0]!] : Array.isArray(e.itemTypes) ? e.itemTypes : []
  if (!itemTypes.length || itemTypes.some(type => !descriptor.capabilities.itemTypes.includes(type))) throw new Error('unsupported or empty work item types')
  const rawSettings = e.settings && typeof e.settings === 'object' ? e.settings as Record<string, unknown> : {}
  const settings: Record<string, string> = {}
  for (const field of descriptor.settingsFields ?? []) {
    const value = rawSettings[field.key] ?? field.defaultValue
    if (typeof value !== 'string') throw new Error('invalid provider setting')
    settings[field.key] = value.trim()
  }
  const config: ExternalConfig = { id: sameSource ? previous!.id : newTaskId(), provider, baseUrl: url, account, authMode,
    credentials, itemTypes: [...new Set(itemTypes)], settings, mappings, intervalMinutes, since, importStatus,
    ...(mappingMode === 'project' || mappingMode === 'execution' ? { mappingMode, includeUnmapped } : {}) }
  definition.validate?.(config)
  return config
}
