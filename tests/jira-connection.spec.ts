import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JiraConnectionService } from '../src/host/jira-connection.ts'
import { JIRA_RECORD_KEY, writeConnection, type CredentialRecord, type JiraCredentialStore } from '../src/host/jira-credentials.ts'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })

function credentialStore(initial: Record<string, CredentialRecord> = {}) {
  const records = new Map(Object.entries(initial))
  const store: JiraCredentialStore = {
    resolve: async () => undefined,
    readRecord: async key => records.get(key),
    modifyRecord: async (key, mutate) => {
      const value = await mutate(records.get(key))
      if (value !== undefined) records.set(key, value)
      return value
    },
    deleteRecord: async key => { records.delete(key) }
  }
  return { store, records }
}

describe('Jira credential ownership', () => {
  it('reads a legacy record and leaves the fork-owned record intact on reconnect and disconnect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jira-credential-')); directories.push(dir)
    const file = join(dir, 'connection.json')
    const siteUrl = 'https://team.atlassian.net'
    await writeConnection(file, { siteUrl, email: 'alice@example.com', authType: 'cloud', authMode: 'token' })
    const { store, records } = credentialStore({ 'xmsme-taskboard/jira': { kind: 'grant', payload: { siteUrl, email: 'alice@example.com', token: 'old', authMode: 'token' } } })
    const request = (async () => new Response(JSON.stringify({ accountId: 'acc-1', displayName: 'Alice' }))) as typeof fetch
    const service = new JiraConnectionService({ file, credentials: store, request })
    expect((await service.status()).connected).toBe(true)
    await service.connect({ siteUrl, email: 'alice@example.com', token: 'new' })
    expect(records.has(JIRA_RECORD_KEY)).toBe(true)
    expect(records.has('xmsme-taskboard/jira')).toBe(true)
    await service.disconnect()
    expect(records.has(JIRA_RECORD_KEY)).toBe(false)
    expect(records.has('xmsme-taskboard/jira')).toBe(true)
  })

  it('never uses a stored credential from a different Jira site', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jira-credential-site-')); directories.push(dir)
    const file = join(dir, 'connection.json')
    await writeConnection(file, { siteUrl: 'https://other.atlassian.net', email: 'alice@example.com', authType: 'cloud', authMode: 'token' })
    const { store } = credentialStore({ [JIRA_RECORD_KEY]: { kind: 'grant', payload: { siteUrl: 'https://team.atlassian.net', email: 'alice@example.com', token: 'old' } } })
    const service = new JiraConnectionService({ file, credentials: store })
    expect(await service.client()).toBeUndefined()
    expect(await service.status()).toMatchObject({ connected: false, tokenPresent: false, tokenSource: 'none' })
  })
})
