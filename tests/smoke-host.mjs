// Smoke the built host wiring in an isolated DSH_HOME, including opt-in Jira tools.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'

const smokeDir = mkdtempSync(join(tmpdir(), 'taskboard-smoke-'))
process.env.DSH_HOME = smokeDir
const plugin = await import('../lib/index.js')
console.log('plugin name:', plugin.name)
console.log('plugin inject:', plugin.inject)

const sectionCalls = []
const registeredTools = []
const registeredRoutes = []
const eventSubscriptions = []
const disposers = []
const pendingInjects = []
const registerTool = tool => {
  registeredTools.push(tool.name)
  return () => {
    const index = registeredTools.indexOf(tool.name)
    if (index >= 0) registeredTools.splice(index, 1)
  }
}
const registerSection = spec => {
  sectionCalls.push(spec)
  return () => {
    const index = sectionCalls.indexOf(spec)
    if (index >= 0) sectionCalls.splice(index, 1)
  }
}

function servicesFor(names) {
  if (names.includes('workspaceRegistry')) return {
    workspaceRegistry: { resolveByPath: async () => undefined, get: () => undefined, list: () => [] },
    tools: { register: registerTool },
  }
  if (names.includes('agents')) return { agents: { create: async () => { throw new Error('smoke never executes tasks') } } }
  if (names.includes('webServer')) return { webServer: { register: route => { registeredRoutes.push(route); return () => {} } } }
  return {}
}

function makeCtx(services) {
  return {
    ...services,
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    get: () => undefined,
    on: name => { eventSubscriptions.push(name); return () => {} },
    inject: (names, cb) => {
      pendingInjects.push(() => {
        const dispose = cb(makeCtx(servicesFor(names)))
        disposers.push(() => dispose?.())
      })
    },
  }
}

plugin.apply(makeCtx({
  tools: { register: registerTool },
  systemPrompt: { section: registerSection },
}))
if (registeredTools.length !== 10) throw new Error(`expected 10 taskboard tools by default, got ${registeredTools.length}`)
while (pendingInjects.length > 0) pendingInjects.shift()()

async function request(url, method = 'GET', body) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url, headers: { 'content-type': 'application/json' },
  })
  const route = registeredRoutes.find(item => item.kind === 'exact' && item.path === url)
    ?? registeredRoutes.find(item => item.kind === 'prefix' && url.startsWith(item.path))
  if (!route) throw new Error(`missing route: ${url}`)
  let status, response
  await route.handler(req, { writeHead(code) { status = code }, end(value) { response = JSON.parse(value) } })
  if (status !== 200 || !response?.ok) throw new Error(`request failed: ${url}`)
  return response.value
}

const initial = await request('/dsh-taskboard/external')
if (initial.jiraToolsEnabled !== false) throw new Error('Jira tools must default to disabled')
if (registeredTools.some(name => name.startsWith('jira_'))) throw new Error('Jira tools were registered while disabled')
if (sectionCalls.length !== 1) throw new Error(`expected only the taskboard prompt, got ${sectionCalls.length}`)
await request('/dsh-taskboard/external/jira-tools', 'POST', { enabled: true })
if (registeredTools.filter(name => name.startsWith('jira_')).length !== 5) throw new Error('Jira tools did not register')
if (!sectionCalls.some(section => section.name === 'plugin:dsh-taskboard:jira')) throw new Error('Jira prompt was not registered')
await request('/dsh-taskboard/external/jira-tools', 'POST', { enabled: false })
if (registeredTools.some(name => name.startsWith('jira_'))) throw new Error('Jira tools did not unregister')
if (sectionCalls.some(section => section.name === 'plugin:dsh-taskboard:jira')) throw new Error('Jira prompt did not unregister')
for (const expected of ['taskboard_checklist', 'taskboard_execution_report']) {
  if (!registeredTools.includes(expected)) throw new Error(`expected tool ${expected}`)
}
if (!registeredRoutes.some(route => route.path.includes('/dsh-taskboard'))) throw new Error('expected taskboard routes')
if (!eventSubscriptions.includes('session/event')) throw new Error('expected session/event subscription')
console.log('default tools:', registeredTools.join(', '))
console.log('Jira tool toggle: enabled and disabled successfully')

for (const dispose of disposers.reverse()) dispose()
const tempRoot = resolve(tmpdir()) + sep
if (!resolve(smokeDir).startsWith(tempRoot)) throw new Error('smoke directory escaped the temporary root')
try { rmSync(smokeDir, { recursive: true, force: true }) } catch { }
console.log('SMOKE OK')
process.exit(0)
