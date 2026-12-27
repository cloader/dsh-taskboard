// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamPanel } from '../src/client/board/TeamPanel.tsx'
import { query, initialFilters, summarize, visibleTasks } from '../src/client/team-query.ts'
import type { TeamTask, TeamView } from '../src/shared/team.ts'
import { formatTeamInvite, parseTeamInvite } from '../src/shared/team-invite.ts'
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

const invite = { name: '开发组', endpoint: 'https://192.168.1.23:8443', proof: 'AC'.repeat(32) }

describe('team invitations', () => {
  it('round-trips both Leader formats, Windows line endings and colon-separated fingerprints', () => {
    const expected = { team: invite.name, endpoint: invite.endpoint, proof: invite.proof }
    const current = formatTeamInvite(invite)
    expect(parseTeamInvite(current.replaceAll('\n', '\r\n\r\n'))).toEqual(expected)
    expect(parseTeamInvite(current.replace(invite.proof, Array(32).fill('ac').join(':')))).toEqual(expected)
    expect(parseTeamInvite([invite.name, invite.endpoint, 'team-1', 'SHA-256 ' + invite.proof].join('\n'))).toEqual(expected)
  })
  it('rejects unsafe addresses, partial fingerprints and ambiguous invitations', () => {
    const valid = formatTeamInvite(invite)
    for (const address of ['http://10.0.0.1', 'https://0.0.0.0', 'https://10.0.0.01', 'https://test.invalid',
      'https://10.0.0.1:0', 'https://10.0.0.1:65536', 'https://1.1.1.256', 'https://10.0.0.1/path',
      'https://name@10.0.0.1', 'https://10.0.0.1?foo=bar']) {
      expect(parseTeamInvite(valid.replace(invite.endpoint, address))).toHaveProperty('error')
    }
    for (const input of [valid.replace(invite.proof, 'AC...AC'), valid + '\n' + valid, valid + '\nSHA-256 ' + invite.proof, invite.endpoint]) {
      expect(parseTeamInvite(input)).toHaveProperty('error')
    }
  })
})

describe('team panel', () => {
  it('previews the invitation locally, submits one command and lands on the pending pairing code', async () => {
    const local = view({ mode: 'local', identity: '', endpoint: '', members: [] })
    const pending = view({ ...invite, identity: '', members: [], requests: [{
      id: 'r1', name: '开发者', device: 'Laptop', source: 'invite', status: 'pending', submittedAt: 1, pairingCode: 'ABCD1234',
    }] })
    const fetcher = vi.fn(async (_: unknown, init?: RequestInit) => response(JSON.parse(String(init?.body)).op === 'joinInvite' ? pending : local))
    await mount(fetcher)
    await click('Client · 连接团队')
    await fill('团队邀请', formatTeamInvite(invite))
    expect(host.textContent).toContain(invite.proof)
    expect(host.textContent).toContain(invite.endpoint)
    expect(host.textContent).toContain(invite.name)
    expect(host.querySelector<HTMLInputElement>('input[name=name]')?.value).toMatch(/^成员 /)
    expect(host.querySelector<HTMLInputElement>('input[name=device]')?.value).toMatch(/^设备 /)
    expect(fetcher).toHaveBeenCalledTimes(1)
    await fill('昵称', '开发者')
    await fill('设备名称', 'Laptop')
    await click('一键申请加入')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({
      op: 'joinInvite', endpoint: invite.endpoint, proof: invite.proof, name: '开发者', device: 'Laptop',
    })
    expect(host.textContent).toContain('核对配对码 ABCD1234')
    expect(btn('撤回申请')).toBeDefined()
    expect(btn('提交申请')).toBeUndefined()
  })

  it('accepts a full paste in the address field, clears stale previews and blocks invalid submissions', async () => {
    const fetcher = vi.fn(async () => response(view({ mode: 'local', identity: '', endpoint: '' })))
    await mount(fetcher)
    await click('搜索及申请加入')
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => formatTeamInvite(invite) } })
    await act(async () => { host.querySelector('input[type=url]')!.dispatchEvent(paste) })
    expect(paste.defaultPrevented).toBe(true)
    expect(btn('一键申请加入')).toBeDefined()
    await fill('团队邀请', formatTeamInvite(invite).replace(invite.proof, '123'))
    expect(host.textContent).toContain('缺少完整')
    expect(btn('一键申请加入')).toBeUndefined()
    await click('清空邀请')
    expect(btn('一键搜索')).toBeDefined()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('creates a team from defaults and copies an invitation immediately without disclosing local settings', async () => {
    const interfaces = [{ name: 'Wi-Fi', address: '192.168.1.2', private: true }, { name: 'Ethernet', address: '10.0.1.3', private: true }]
    const initial = view({ mode: 'local', identity: '', endpoint: '', interfaces })
    const leader = view({ mode: 'server', identity: 'leader', interfaces, host: '10.0.1.3', port: 8444,
      name: '开发组', endpoint: 'https://10.0.1.3:8444', proof: 'B'.repeat(64), managedCertificate: true })
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const fetcher = vi.fn(async (_: unknown, init?: RequestInit) => response(JSON.parse(String(init?.body)).op === 'configure' ? leader : initial))
    await mount(fetcher)
    expect(selectByLabel('本机网卡')?.value).toBe('192.168.1.2')
    expect(host.querySelector('input[name=key]')).toBeNull()
    await choose('本机网卡', '10.0.1.3')
    await fill('团队名称', '开发组')
    await click('一键创建团队')
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toEqual({
      op: 'configure', mode: 'server', name: '开发组', host: '10.0.1.3', discoverable: false,
    })
    await click('复制邀请信息')
    const invitation = writeText.mock.calls[0]![0]
    for (const text of [leader.name, leader.endpoint, leader.proof]) expect(invitation).toContain(text)
    expect(invitation).not.toMatch(/Wi-Fi|Ethernet|PRIVATE KEY|192\.168\.1\.2/)
    expect(host.textContent).toContain('已复制邀请信息')
    await click('成员管理')
    writeText.mockRejectedValueOnce(new Error('denied'))
    await click('复制邀请信息')
    expect(host.textContent).toContain('请手动复制')
    expect(host.querySelector('textarea')?.value).toBe(invitation)
  })

  it('allows manual IPv4 and custom PEM paths when adapter discovery is unavailable', async () => {
    const initial = view({ mode: 'local', identity: '', endpoint: '', interfaces: [] })
    const fetcher = vi.fn(async (_: unknown, init?: RequestInit) => response(initial))
    await mount(fetcher)
    await fill('监听地址 · 本机 IPv4', '10.0.0.8')
    await fill('端口', '9123')
    await act(async () => host.querySelector<HTMLInputElement>('details input[type=checkbox]')!.click())
    await fill('证书文件路径（PEM）', 'cert.pem')
    await fill('私钥文件路径（PEM）', 'key.pem')
    await click('一键创建团队')
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      host: '10.0.0.8', port: 9123, certificate: 'cert.pem', key: 'key.pem',
    })
  })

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
