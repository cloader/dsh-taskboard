// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JiraMappingPanel } from '../src/client/board/JiraMappingPanel.tsx'
import { waitFor } from './wait-for.ts'

let root: Root | undefined
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true) })
afterEach(async () => {
  await act(async () => { root?.unmount() })
  root = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const host = (): HTMLElement => {
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  return container
}

describe('the Jira mapping panel', () => {
  it('saves the mapping and reports how many cards the reverse sync moved', async () => {
    const calls: string[] = []
    let request: RequestInit | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`)
      if (String(input).endsWith('/jira/reverse-sync')) {
        request = init
        return new Response(JSON.stringify({ ok: true, value: { moved: [{ taskId: 'a' }] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: {} }), { status: 200 })
    }))

    const container = host()
    await act(async () => {
      root!.render(
        <JiraMappingPanel
          workspaces={[{ id: 'ws-1', title: 'Workspace one' }]}
          initial={{
            targets: { 'ws-1': { projectId: '10', issueTypeId: '1', priorityName: 'High' } },
            transitions: { 'ws-1': { inReview: 'Ready for review', done: 'Done' } }
          }}
          disabled={false}
        />
      )
    })

    const reverse = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => /status/i.test(button.textContent ?? ''))!
    expect(reverse).toBeDefined()
    await act(async () => { reverse.click() })

    await waitFor(() => expect(calls.some(call => call === 'POST /dsh-taskboard/jira/reverse-sync')).toBe(true))
    expect(request?.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(request?.body).toBe('{}')
    await waitFor(() => expect(container.textContent).toContain('1'))
  })
})
