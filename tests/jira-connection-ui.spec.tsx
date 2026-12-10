// @vitest-environment jsdom
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { JiraConnectionPanel } from '../src/client/board/JiraConnectionPanel.tsx'
import { ExternalSyncPanel } from '../src/client/board/ExternalSyncPanel.tsx'
import { createBuiltinProviders } from '../src/host/external-providers.ts'
import { waitFor } from './wait-for.ts'

let root: Root | undefined
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.innerHTML = ''; vi.unstubAllGlobals() })

async function inputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('allows first-time Server PAT and password login and resets the mode for Cloud', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, value: { connected: false, tokenPresent: false } }))))
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => { root!.render(createElement(JiraConnectionPanel)) })
  const site = host.querySelector<HTMLInputElement>('input[placeholder="https://team.atlassian.net"]')!
  await inputValue(site, 'https://jira.internal.example')
  const select = host.querySelector<HTMLSelectElement>('select')!
  expect(select).not.toBeNull()
  await inputValue(host.querySelector<HTMLInputElement>('input[type=password]')!, 'example')
  const connect = host.querySelector<HTMLButtonElement>('button')!
  expect(connect.disabled).toBe(false) // Server PAT needs no username.
  await act(async () => { select.value = 'password'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(connect.disabled).toBe(true)
  await inputValue(host.querySelector<HTMLInputElement>('input[autocomplete=username]')!, 'alice')
  await inputValue(host.querySelector<HTMLInputElement>('input[autocomplete=current-password]')!, 'example')
  expect(connect.disabled).toBe(false)
  await inputValue(site, 'https://team.atlassian.net')
  expect(host.querySelector('select')).toBeNull()
  expect(host.querySelector('input[autocomplete=new-password]')).not.toBeNull()
})

it('uses the connected Jira identity in external sync without a second secret field', async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input)
    if (init?.method === 'POST') calls.push({ path, body: JSON.parse(String(init.body)) })
    const value = path.endsWith('/jira/identity') ? { siteUrl: 'https://team.atlassian.net', account: 'acc-1', name: 'Alice' }
      : path.endsWith('/workspaces') ? [{ id: 'ws', title: 'Workspace' }]
      : path.endsWith('/projects') ? []
      : path.endsWith('/external') ? { providers: createBuiltinProviders().list(), credentialPresent: {}, running: false } : {}
    return new Response(JSON.stringify({ ok: true, value }))
  }))
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => { root!.render(createElement(ExternalSyncPanel)) })
  await waitFor(() => host.querySelector<HTMLSelectElement>('select')?.value === 'zentao')
  const provider = host.querySelector<HTMLSelectElement>('select')!
  await act(async () => { provider.value = 'jira'; provider.dispatchEvent(new Event('change', { bubbles: true })) })
  await waitFor(() => [...host.querySelectorAll<HTMLInputElement>('input')].some(input => input.value === 'acc-1'))
  const fields = [...host.querySelectorAll<HTMLInputElement>('input')]
  expect(fields.find(input => input.value === 'https://team.atlassian.net')?.readOnly).toBe(true)
  expect(fields.find(input => input.value === 'acc-1')?.readOnly).toBe(true)
  expect(host.querySelectorAll('input[type=password]')).toHaveLength(0)
  expect(calls.some(call => call.path.endsWith('/jira/identity'))).toBe(true)
  const discover = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => /同步项目|Sync project|Discover projects/i.test(button.textContent ?? ''))!
  await act(async () => { discover.click() })
  const sent = calls.find(call => call.path.endsWith('/projects'))?.body
  expect(sent).toMatchObject({ provider: 'jira', baseUrl: 'https://team.atlassian.net', account: 'acc-1', credentials: {} })
})
