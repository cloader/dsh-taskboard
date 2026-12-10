import type { ExternalConfig } from '../shared/external.ts'
import { ExternalProviderRegistry } from './external-provider.ts'
import { ZentaoProvider } from './zentao.ts'
import { TapdProvider } from './tapd.ts'
import { JiraProvider } from './jira-provider.ts'
import type { JiraClient } from './jira-client.ts'

const validateNumericProjects = (config: ExternalConfig) => {
  if (config.mappings.some(m => !/^\d+$/.test(m.projectId))) throw new Error('provider requires numeric project IDs')
}

/**
 * The Jira provider factory.
 *
 * Jira is not created from an ExternalConfig the way the other providers
 * are: its credential lives in the harness credential seam and its site in
 * the plugin's own connection file, so the client comes from the connection
 * service instead. The factory is injected for that reason — the registry
 * stays platform-neutral and the sync engine learns nothing about Jira.
 */
export type JiraClientFactory = () => Promise<JiraClient | undefined>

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
        { id: 'token', label: 'ext.jiraApiToken', fields: [] },
      ],
      capabilities: { itemTypes: ['issue'], projectDiscovery: true, accountDiscovery: true, pagination: 'cursor', incremental: false } },
    validate: config => {
      if (config.mappings.some(m => !/^[A-Za-z][A-Za-z0-9_]*$/.test(m.projectId))) {
        throw new Error('Jira mapping IDs must be project keys, e.g. ENG')
      }
    },
    create: async config => {
      const client = await jiraClient?.()
      if (client === undefined) throw new Error('Jira is not connected')
      if (config.baseUrl.replace(/\/$/, '') !== client.siteUrl.replace(/\/$/, '')) {
        throw new Error('The configured Jira site differs from the connected site. Reconfigure the sync mapping.')
      }
      return new JiraProvider(client)
    },
  })
}
