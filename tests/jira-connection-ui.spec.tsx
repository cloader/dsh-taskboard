// @vitest-environment jsdom
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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

it('lets a user enter Jira credentials directly in external sync before discovering projects', async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input)
    if (init?.method === 'POST') calls.push({ path, body: JSON.parse(String(init.body)) })
    const value = path.endsWith('/workspaces') ? [{ id: 'ws', title: 'Workspace' }]
      : path.endsWith('/projects') ? []
      : path.endsWith('/external') ? { providers: createBuiltinProviders().list(), credentialPresent: {}, running: false } : {}
    return new Response(JSON.stringify({ ok: true, value }))
  }))
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => { root!.render(createElement(ExternalSyncPanel)) })
  await waitFor(() => host.querySelector<HTMLSelectElement>('select')?.value === 'zentao')
  const provider = host.querySelector<HTMLSelectElement>('select')!
  await act(async () => { provider.value = 'jira'; provider.dispatchEvent(new Event('change', { bubbles: true })) })
  const fields = [...host.querySelectorAll<HTMLInputElement>('input')]
  expect(fields[0]!.readOnly).toBe(false)
  await inputValue(fields[0]!, 'https://team.atlassian.net')
  await inputValue(fields[2]!, 'alice@example.com')
  await inputValue(host.querySelector<HTMLInputElement>('input[type=password]')!, 'test-token')
  const discover = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => /同步项目|Sync project|Discover projects/i.test(button.textContent ?? ''))!
  await act(async () => { discover.click() })
  const sent = calls.find(call => call.path.endsWith('/projects'))?.body
  expect(sent).toMatchObject({ provider: 'jira', baseUrl: 'https://team.atlassian.net', account: '', credentials: { email: 'alice@example.com', token: 'test-token' } })
})

it('uses the common external sync form for Jira Server username and password', async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input)
    if (init?.method === 'POST') calls.push({ path, body: JSON.parse(String(init.body)) })
    const value = path.endsWith('/workspaces') ? [{ id: 'ws', title: 'Workspace' }]
      : path.endsWith('/projects') ? []
      : path.endsWith('/external') ? { providers: createBuiltinProviders().list(), credentialPresent: {}, running: false } : {}
    return new Response(JSON.stringify({ ok: true, value }))
  }))
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => { root!.render(createElement(ExternalSyncPanel)) })
  await waitFor(() => host.querySelector<HTMLSelectElement>('select')?.value === 'zentao')
  const provider = host.querySelector<HTMLSelectElement>('select')!
  await act(async () => { provider.value = 'jira'; provider.dispatchEvent(new Event('change', { bubbles: true })) })
  const auth = host.querySelectorAll<HTMLSelectElement>('select')[1]!
  await act(async () => { auth.value = 'password'; auth.dispatchEvent(new Event('change', { bubbles: true })) })
  const fields = [...host.querySelectorAll<HTMLInputElement>('input')]
  await inputValue(fields[0]!, 'https://jira.internal.example')
  await inputValue(fields[2]!, 'alice')
  await inputValue(host.querySelector<HTMLInputElement>('input[type=password]')!, 'password-for-test')
  const discover = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => /同步项目|Sync project|Discover projects/i.test(button.textContent ?? ''))!
  await act(async () => { discover.click() })
  expect(calls.find(call => call.path.endsWith('/projects'))?.body).toMatchObject({
    provider: 'jira', baseUrl: 'https://jira.internal.example', authMode: 'password',
    credentials: { username: 'alice', password: 'password-for-test' }
  })
})
