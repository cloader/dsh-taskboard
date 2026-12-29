import type { TaskStore } from './store.ts'
import { registerJiraTools, type JiraToolDeps } from './jira-tools.ts'
import { JIRA_PROTOCOL, JIRA_PROTOCOL_SECTION_NAME, JIRA_PROTOCOL_SECTION_ORDER } from './jira-protocol-text.ts'

type JiraToolContext = Parameters<typeof registerJiraTools>[0] & {
  systemPrompt: { section(spec: { name: string; order: number; text: string }): () => void }
}

/** Keep Jira tools and their guidance in step with the persisted board setting. */
export function watchJiraTools(
  ctx: JiraToolContext,
  store: Pick<TaskStore, 'settingsSnapshot' | 'subscribe'>,
  ready: Promise<unknown>,
  deps: JiraToolDeps,
): () => void {
  let disposed = false
  let active: { tools: Array<() => void>; section: () => void } | undefined
  const remove = () => {
    const current = active
    active = undefined
    if (!current) return
    for (const dispose of [current.section, ...current.tools.splice(0).reverse()]) {
      try { dispose() } catch (error) { console.error('[dsh-taskboard] Jira tool cleanup failed:', error) }
    }
  }
  const update = () => {
    if (disposed) return
    let enabled = false
    try { enabled = store.settingsSnapshot()?.jiraToolsEnabled === true } catch { /* A damaged ledger fails closed. */ }
    if (!enabled) { remove(); return }
    if (active) return
    const tools = registerJiraTools(ctx, deps)
    try {
      const section = ctx.systemPrompt.section({ name: JIRA_PROTOCOL_SECTION_NAME, order: JIRA_PROTOCOL_SECTION_ORDER, text: JIRA_PROTOCOL })
      active = { tools, section }
    } catch (error) {
      for (const dispose of tools.reverse()) { try { dispose() } catch { /* Continue cleaning up. */ } }
      throw error
    }
  }
  const reconcile = () => {
    try { update() } catch (error) { console.error('[dsh-taskboard] Jira tool registration failed:', error) }
  }
  const unsubscribe = store.subscribe(change => {
    if (change.kind === 'settings-updated' || change.kind === 'ledger-replaced') reconcile()
  })
  void ready.then(reconcile).catch(error => {
    if (!disposed) console.warn('[dsh-taskboard] Jira tools unavailable because the ledger could not be loaded:', error)
  })
  return () => {
    disposed = true
    unsubscribe()
    remove()
  }
}
