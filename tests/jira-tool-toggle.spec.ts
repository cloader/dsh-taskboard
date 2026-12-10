import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskStore } from '../src/host/store.ts'
import { asBoardSettings } from '../src/shared/protocol.ts'
import { watchJiraTools } from '../src/host/jira-tool-toggle.ts'

const dirs: string[] = []
const stops: Array<() => void> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) stop()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function registry() {
  const tools = new Set<string>()
  const sections = new Set<string>()
  let registrations = 0
  let failAt: string | undefined
  const context = {
    tools: { register: (tool: { name: string }) => {
      if (tool.name === failAt) throw new Error('registration failed')
      if (tools.has(tool.name)) throw new Error('duplicate registration')
      registrations++
      tools.add(tool.name)
      return () => { tools.delete(tool.name) }
    } },
    systemPrompt: { section: (spec: { name: string }) => {
      sections.add(spec.name)
      return () => { sections.delete(spec.name) }
    } }
  }
  return { context, tools, sections, count: () => registrations, fail: (name?: string) => { failAt = name } }
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'taskboard-jira-tool-toggle-'))
  dirs.push(dir)
  const file = join(dir, 'tasks.json')
  const store = new TaskStore({ file })
  const reg = registry()
  const ready = store.load()
  const stop = watchJiraTools(reg.context, store, ready, { client: async () => undefined })
  stops.push(stop)
  await ready
  await Promise.resolve()
  return { store, reg, file, stop }
}

async function setEnabled(store: TaskStore, enabled: boolean) {
  await store.mutate('settings-updated', ledger => {
    ledger.settings = { ...ledger.settings, jiraToolsEnabled: enabled }
    return []
  })
}

describe('Jira tool registration', () => {
  it('validates the persisted switch as a boolean', () => {
    expect(asBoardSettings({ jiraToolsEnabled: true })).toEqual({ jiraToolsEnabled: true })
    expect(asBoardSettings({})).not.toHaveProperty('jiraToolsEnabled')
    expect(() => asBoardSettings({ jiraToolsEnabled: 'true' })).toThrow('jiraToolsEnabled must be a boolean')
  })
  it('defaults off, enables and disables the tools and prompt without duplicate registrations', async () => {
    const { store, reg } = await fixture()
    expect([...reg.tools]).toEqual([])
    expect([...reg.sections]).toEqual([])
    await setEnabled(store, true)
    expect([...reg.tools].sort()).toEqual(['jira_comment_add', 'jira_comments', 'jira_read', 'jira_search', 'jira_transitions'])
    expect([...reg.sections]).toEqual(['plugin:dsh-taskboard:jira'])
    await setEnabled(store, true)
    expect(reg.count()).toBe(5)
    await setEnabled(store, false)
    expect(reg.tools.size).toBe(0)
    expect(reg.sections.size).toBe(0)
    await setEnabled(store, true)
    expect(reg.tools.size).toBe(5)
    expect(reg.count()).toBe(10)
  })

  it('restores the saved choice after restart and disposes cleanly', async () => {
    const { store, file, stop } = await fixture()
    await setEnabled(store, true)
    stop()
    const restarted = new TaskStore({ file })
    const reg = registry()
    const ready = restarted.load()
    const dispose = watchJiraTools(reg.context, restarted, ready, { client: async () => undefined })
    stops.push(dispose)
    await ready
    await Promise.resolve()
    expect(reg.tools.size).toBe(5)
    expect(reg.sections.size).toBe(1)
    dispose()
    expect(reg.tools.size).toBe(0)
    expect(reg.sections.size).toBe(0)
    await setEnabled(restarted, false)
    await setEnabled(restarted, true)
    expect(reg.tools.size).toBe(0)
  })

  it('follows settings written by another process when the ledger reloads', async () => {
    const { store, file, reg } = await fixture()
    const other = new TaskStore({ file })
    await setEnabled(other, true)
    await store.syncFromDisk()
    expect(reg.tools.size).toBe(5)
    await setEnabled(other, false)
    await store.syncFromDisk()
    expect(reg.tools.size).toBe(0)
  })

  it('removes partially registered tools if a registration fails', async () => {
    const { store, reg } = await fixture()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    reg.fail('jira_comments')
    await setEnabled(store, true)
    expect(reg.tools.size).toBe(0)
    expect(reg.sections.size).toBe(0)
    reg.fail()
    await setEnabled(store, true)
    expect(reg.tools.size).toBe(5)
  })

  it('does not register later if disposed before the initial read finishes', async () => {
    const { store } = await fixture()
    await setEnabled(store, true)
    const reg = registry()
    let finish!: () => void
    const ready = new Promise<void>(resolve => { finish = resolve })
    const stop = watchJiraTools(reg.context, store, ready, { client: async () => undefined })
    stop()
    finish()
    await ready
    await Promise.resolve()
    expect(reg.tools.size).toBe(0)
    expect(reg.sections.size).toBe(0)
  })
})
