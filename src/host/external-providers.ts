import type { ExternalConfig } from '../shared/external.ts'
import { normalizeJiraSiteUrl, resolveJiraAuthType, type JiraAuthMode } from '../shared/jira.ts'
import { ExternalProviderRegistry } from './external-provider.ts'
import { ZentaoProvider } from './zentao.ts'
import { TapdProvider } from './tapd.ts'
import { JiraProvider } from './jira-provider.ts'
import { JiraClient } from './jira-client.ts'
import type { JiraConnectionService, JiraConnectionStatus } from './jira-connection.ts'

const validateNumericProjects = (config: ExternalConfig) => {
  if (config.mappings.some(m => !/^\d+$/.test(m.projectId))) throw new Error('provider requires numeric project IDs')
}

/** A draft client or the saved Jira connection, depending on the form. */
export type JiraClientFactory = (config: ExternalConfig) => Promise<JiraClient | undefined>

/** Build a client for testing a draft before it is saved. */
export function jiraClientFromConfig(config: ExternalConfig, request?: typeof fetch): JiraClient {
  const siteUrl = normalizeJiraSiteUrl(config.baseUrl)
  const authType = resolveJiraAuthType(siteUrl)
  const authMode: JiraAuthMode = config.authMode === 'password' ? 'password' : 'token'
  const account = authMode === 'password' ? config.credentials.username ?? '' : config.credentials.email ?? ''
  const secret = authMode === 'password' ? config.credentials.password ?? '' : config.credentials.token ?? ''
  if (!secret) throw new Error(authMode === 'password' ? 'enter the Jira password' : 'enter the Jira API token')
  if (authType === 'cloud' && authMode === 'password') throw new Error('a Jira Cloud site needs an API token, not a password')
  if (authType === 'cloud' && !account) throw new Error('enter the Jira account email')
  return new JiraClient({ siteUrl, email: account, apiToken: secret, authType, authMode }, request)
}

/** The stored Jira login must describe the same site and authentication identity. */
export function jiraConnectionMatches(config: ExternalConfig, status: JiraConnectionStatus): boolean {
  const account = config.authMode === 'password' ? config.credentials.username ?? '' : config.credentials.email ?? ''
  return status.connected && status.siteUrl === normalizeJiraSiteUrl(config.baseUrl)
    && status.authMode === config.authMode && (status.email ?? '') === account.trim()
}

/** A typed draft is tested directly; a saved connection uses the credential seam. */
export async function jiraClientForExternal(config: ExternalConfig, connection: JiraConnectionService, request?: typeof fetch): Promise<JiraClient> {
  const secret = config.authMode === 'password' ? config.credentials.password : config.credentials.token
  if (secret) return jiraClientFromConfig(config, request)
  const status = await connection.status()
  if (!jiraConnectionMatches(config, status)) throw new Error('Jira connection changed. Enter the credentials for this site and account.')
  return connection.requireClient()
}

/** Add new providers here; synchronization and UI consume descriptors without platform branches. */
export function createBuiltinProviders(jiraClient?: JiraClientFactory): ExternalProviderRegistry {
  return new ExternalProviderRegistry().register({
    descriptor: { id: 'zentao', name: 'ZenTao', scopeLabel: 'ext.projectId', defaultBaseUrl: '',
      settingsFields: [{ key: 'requestIntervalMs', label: 'ext.requestInterval', defaultValue: '200' }],
      authModes: [
        { id: 'password', label: 'ext.usernamePassword', fields: [{ key: 'username', label: 'ext.username', secret: false }, { key: 'password', label: 'ext.password' }] },
      ],
      capabilities: { itemTypes: ['bug', 'story', 'task'], projectDiscovery: true, accountDiscovery: false, pagination: 'page', incremental: false } },
    validate: config => {
      const pattern = config.mappingMode ? new RegExp(`^${config.mappingMode}:\\d+$`) : /^(execution:)?\d+$/
      if (config.mappings.some(m => !pattern.test(m.projectId))) throw new Error('ZenTao mapping IDs must match the selected mapping mode')
      const interval = Number(config.settings.requestIntervalMs ?? 200)
      if (!Number.isInteger(interval) || interval < 0 || interval > 10_000) throw new Error('request interval must be 0–10000 milliseconds')
    },
    create: config => new ZentaoProvider(config),
  }).register({
    descriptor: { id: 'tapd', name: 'TAPD', scopeLabel: 'ext.projectId', defaultBaseUrl: 'https://api.tapd.cn',
      authModes: [
        { id: 'basic', label: 'Basic Auth', fields: [{ key: 'apiUser', label: 'ext.apiUser' }, { key: 'apiPassword', label: 'ext.apiPassword' }] },
        { id: 'bearer', label: 'Bearer Token', fields: [{ key: 'accessToken', label: 'ext.accessToken' }] },
      ],
      settingsFields: [
        { key: 'companyId', label: 'ext.companyId', defaultValue: '' },
        { key: 'terminalStatuses', label: 'ext.terminalStatuses', defaultValue: 'closed,resolved,done,rejected' },
        { key: 'urgentPriorities', label: 'ext.urgentPriorities', defaultValue: 'urgent,high,紧急,高' },
        { key: 'relaxedPriorities', label: 'ext.relaxedPriorities', defaultValue: 'low,nice to have,低' },
      ],
      capabilities: { itemTypes: ['bug', 'story', 'task'], projectDiscovery: true, accountDiscovery: false, pagination: 'cursor', incremental: false } },
    validate: config => {
      validateNumericProjects(config)
      if (config.settings.companyId && !/^\d+$/.test(config.settings.companyId)) throw new Error('invalid company ID')
      if (config.authMode === 'basic' && config.credentials.apiUser?.includes(':')) throw new Error('API username cannot contain a colon')
    },
    create: config => new TapdProvider(config),
  }).register({
    descriptor: { id: 'jira', name: 'Jira', scopeLabel: 'ext.jiraProjectKey', defaultBaseUrl: '',
      authModes: [
        { id: 'token', label: 'ext.jiraApiToken', fields: [
          { key: 'email', label: 'ext.jiraAccountEmail', secret: false, optional: true },
          { key: 'token', label: 'ext.jiraApiToken' },
        ] },
        { id: 'password', label: 'ext.usernamePassword', fields: [
          { key: 'username', label: 'ext.jiraUsername', secret: false },
          { key: 'password', label: 'ext.jiraPassword' },
        ] },
      ],
      capabilities: { itemTypes: ['issue'], projectDiscovery: true, accountDiscovery: true, pagination: 'cursor', incremental: false } },
    validate: config => {
      if (config.mappings.some(m => !/^[A-Za-z][A-Za-z0-9_]*$/.test(m.projectId))) {
        throw new Error('Jira mapping IDs must be project keys, e.g. ENG')
      }
      const authType = resolveJiraAuthType(config.baseUrl)
      if (authType === 'cloud' && config.authMode === 'password') throw new Error('a Jira Cloud site needs an API token, not a password')
      if (authType === 'cloud' && !config.credentials.email) throw new Error('enter the Jira account email')
    },
    create: async config => {
      const client = await jiraClient?.(config) ?? jiraClientFromConfig(config)
      if (normalizeJiraSiteUrl(config.baseUrl) !== normalizeJiraSiteUrl(client.siteUrl)) {
        throw new Error('The configured Jira site differs from the connected site.')
      }
      return new JiraProvider(client)
    },
  })
}
