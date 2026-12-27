// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamPanel } from '../src/client/board/TeamPanel.tsx'
import { query, initialFilters, summarize, visibleTasks } from '../src/client/team-query.ts'
import type { TeamTask, TeamView } from '../src/shared/team.ts'
import { waitFor } from './wait-for.ts'

const task = (patch: Partial<TeamTask> = {}): TeamTask => ({
  id: 't1', title: '处理问题', description: '说明', space: 'shared', projectKey: 'P1', version: 3,
  status: 'todo', blocked: false, waiting: false, reason: '', comments: [], checklist: [], runs: [], ...patch,
})
const view = (patch: Partial<TeamView> = {}): TeamView => ({
  mode: 'client', name: '团队', endpoint: 'https://team.test', serverId: 's1', discoverable: false,
  identity: 'me', online: true, pending: 0, requests: [], members: [{ id: 'me', name: '我', active: true }],
  tasks: [], bindings: [], ...patch,
})
let root: Root | undefined
let host: HTMLDivElement
const btn = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
const selectByLabel = (text: string) => [...host.querySelectorAll('label')].find(l => l.textContent?.includes(text))?.querySelector('select')
const click = async (text: string) => { const target = btn(text); expect(target, text).toBeTruthy(); await act(async () => target!.click()) }
const choose = async (text: string, value: string) => {
  const input = selectByLabel(text); expect(input, text).toBeTruthy()
  await act(async () => { input!.value = value; input!.dispatchEvent(new Event('change', { bubbles: true })) })
}
const fill = async (label: string, value: string) => {
  const input = [...host.querySelectorAll('label')].find(l => l.querySelector('span')?.textContent === label)?.querySelector('input, textarea')
  expect(input, label).toBeDefined()
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
    input!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.append(host) })
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.innerHTML = ''; vi.unstubAllGlobals() })
async function mount(fetcher: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetcher)
  root = createRoot(host)
  await act(async () => { root!.render(createElement(TeamPanel, { workspaces: [{ id: 'w1', name: '本地项目' }], onClose: vi.fn() })) })
  await waitFor(() => !!host.querySelector('nav'))
}
const response = (value: TeamView) => new Response(JSON.stringify({ ok: true, value }), { status: 200, headers: { 'Content-Type': 'application/json' } })

describe('team query', () => {
  it('isolates private spaces and hides drafts from clients', () => {
    const v = view({ tasks: [task(), task({ id: 'own', space: 'me' }), task({ id: 'other', space: 'other' }), task({ id: 'draft', status: 'backlog' })] })
    expect(visibleTasks(v).map(t => t.id)).toEqual(['t1', 'own'])
    expect(visibleTasks({ ...v, members: [{ id: 'me', name: '我', active: false }] })).toEqual([])
  })
  it('filters review delivery, follow-up and summarizes task status', () => {
    const review = task({ status: 'in_review', reviewId: 'r1', submittedAt: new Date(2026, 1, 2, 12).getTime(), checklist: [{ text: '证据', checked: false }],
      runs: [{ id: 'r1', member: 'me', outcome: 'failed', report: '失败', sequence: 1, claimId: 'c1' }] })
    const blocked = task({ id: 't2', blocked: true, reason: '等待依赖' })
    expect(query([review, blocked], 'review', { ...initialFilters, member: 'me', result: 'failed', start: '2026-02-02', end: '2026-02-02', unchecked: true })).toEqual([review])
    expect(query([review, blocked], 'follow', { ...initialFilters, blocked: 'true' })).toEqual([blocked])
    expect(summarize([review, blocked])[0]?.counts).toMatchObject({ in_review: 1, todo: 1 })
  })
})

describe('team panel', () => {
  it('sends exact claim version and never exposes leader operations to a member', async () => {
    const state = view({ tasks: [task()], bindings: [{ space: 'shared', projectKey: 'P1', workspaceId: 'w1', automatic: false }] })
    const fetcher = vi.fn(async (_: unknown, init?: RequestInit) => response(state))
    await mount(fetcher)
    await click('处理问题 · 待认领 · 全局共享区 · P1')
    expect(btn('验收通过')).toBeUndefined()
    await click('认领')
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ op: 'claim', id: 't1', version: 3 })
    expect(fetcher.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ 'x-dsh-team': '1', 'Content-Type': 'application/json' })
  })
  it('shows offline data but disables mutations', async () => {
    const state = view({ online: false, tasks: [task()], bindings: [{ space: 'shared', projectKey: 'P1', workspaceId: 'w1', automatic: false }] })
    await mount(vi.fn(async () => response(state)))
    await click('处理问题 · 待认领 · 全局共享区 · P1')
    expect(host.textContent).toContain('离线')
    expect(btn('认领')?.matches(':disabled')).toBe(true)
  })
  it('asks to compare the probed fingerprint before configuring a connection', async () => {
    const initial = view({ mode: 'local', identity: '', online: true, endpoint: '', members: [] })
    const fetched = view({ ...initial, proof: 'AA:BB' })
    const fetcher = vi.fn(async (_: unknown, init?: RequestInit) => response(JSON.parse(String(init?.body)).op === 'probe' ? fetched : initial))
    await mount(fetcher)
    await click('搜索及申请加入')
    const input = host.querySelector<HTMLInputElement>('input[type=url]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'https://team.test'); input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('查看服务指纹')
    await waitFor(() => host.textContent?.includes('AA:BB') ?? false)
    expect(btn('连接团队')?.disabled).toBe(true)
    const check = [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(e => e.parentElement?.textContent?.includes('核对服务地址'))!
    await act(async () => check.click())
    await click('连接团队')
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({ op: 'configure', mode: 'client', endpoint: 'https://team.test', proof: 'AA:BB', source: 'address' })
  })
  it('publishes with a member, urgency, prompt and checklist', async () => {
    const state = view({ mode: 'server', identity: 'leader' })
    const fetcher = vi.fn(async (_: unknown, init?: RequestInit) => response(state))
    await mount(fetcher)
    await click('新建任务')
    await choose('指派成员', 'me')
    await choose('紧急度', 'urgent')
    await fill('项目代号', 'P1')
    await fill('标题', '处理问题')
    await fill('执行指令', '编写并验证')
    await fill('验收清单 · 每行一项', '测试\n提交报告')
    await click('发布任务')
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      op: 'publish', space: 'shared', member: 'me', urgency: 'urgent', projectKey: 'P1', title: '处理问题',
      prompt: '编写并验证', checklist: ['测试', '提交报告'],
    })
  })
  it('clears task details when the server revokes local access', async () => {
    let current = view({ tasks: [task()] })
    await mount(vi.fn(async () => response(current)))
    await click('处理问题 · 待认领 · 全局共享区 · P1')
    expect(host.textContent).toContain('说明')
    current = view({ identity: '', members: [], tasks: [task()] })
    await click('刷新')
    expect(host.textContent).not.toContain('处理问题')
    expect(btn('本地项目绑定')).toBeUndefined()
    expect(btn('提交申请')).toBeDefined()
  })
  it('shows confirmation and return controls only to the leader', async () => {
    const review = task({ status: 'in_review', reviewId: 'r1', runs: [{ id: 'r1', member: 'me', outcome: 'failed', report: '测试失败', sequence: 1, claimId: 'c1' }] })
    await mount(vi.fn(async () => response(view({ mode: 'server', identity: 'leader', tasks: [review] }))))
    const reviewCard = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('处理问题') && b.textContent?.includes('P1'))!
    await act(async () => reviewCard.click())
    expect(btn('验收通过')).toBeDefined()
    await click('退回')
    expect(host.textContent).toContain('退回原因')
    expect(host.textContent).toContain('测试失败')
  })
})
