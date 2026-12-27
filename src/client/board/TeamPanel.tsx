import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TeamCommand, TeamTask, TeamView } from '../../shared/team.ts'
import { formatTeamInvite, parseTeamInvite, type TeamInvite } from '../../shared/team-invite.ts'
import { authorized, inDates, initialFilters, query, reviewRun, statuses, summarize, visibleTasks, type TaskPage } from '../team-query.ts'
import { localeStore, translate, useT } from '../i18n/runtime.ts'

type Props = { workspaces: { id: string; name: string }[]; onClose: () => void }
type Send = (command: TeamCommand) => Promise<TeamView | undefined>
type Context = { view: TeamView; send: Send }
type Page = TaskPage | 'service' | 'join' | 'requests' | 'members' | 'bindings'
const row = 'dsh-atb-toolbar'
const stack = 'dsh-atb-section'
const button = 'dsh-atb-btn'
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))', gap: 12 }
const labels: Record<string, string> = { service: '服务与连接', join: '搜索及申请加入', requests: '加入确认记录', members: '成员管理', bindings: '本地项目绑定', board: '团队任务', review: '待验收', follow: '需跟进', summary: '状态汇总', pending: '待确认', approved: '已批准', rejected: '已拒绝', withdrawn: '已撤回', invite: '邀请', address: '手填地址', discovery: '局域网发现', running: '执行中', succeeded: '成功', failed: '失败', cancelled: '已取消', urgent: '紧急', normal: '普通', relaxed: '宽松' }
const label = (value: string) => Object.hasOwn(labels, value) ? labels[value] : value
const statusKeys: Record<string, string> = {
  in_progress: 'status.column.in_progress', in_review: 'status.column.in_review', done: 'status.column.done',
  canceled: 'status.column.canceled', archived: 'status.column.archived',
}
const statusName = (value: string) => value === 'backlog' ? '草稿' : value === 'todo' ? '待认领' : statusKeys[value] ? translate(statusKeys[value]) : value
const date = (value: number) => new Date(value).toLocaleString(localeStore.getSnapshot().active)
const reviewAge = (time: number) => {
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000))
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
}
const taskSpaces = (v: TeamView) => v.mode === 'server' ? ['shared', ...v.members.map(m => m.id)] : spaces(v)
const memberName = (v: TeamView, id?: string) => v.members.find(m => m.id === id)?.name ?? id ?? '未指派'
const zone = (v: TeamView, id: string) => id === 'shared' ? '全局共享区' : memberName(v, id) + ' · 专属区'
const spaces = (v: TeamView) => ['shared', ...v.members.filter(m => m.active && (v.mode === 'server' || m.id === v.identity)).map(m => m.id)]
const validProjectKey = (key: string) => !!key && !/[\\/:\x00-\x1f\x7f]/.test(key) && key !== '.' && key !== '..'
const lines = (text: string) => text.split('\n').map(s => s.trim()).filter(Boolean)

function Field({ title, children }: { title: string; children: ReactNode }) {
  return <label className="dsh-atb-field"><span className="dsh-atb-field-label">{title}</span>{children}</label>
}

function Pages<T>({ rows, render }: { rows: T[]; render: (items: T[]) => ReactNode }) {
  const [page, setPage] = useState(0)
  const last = Math.max(0, Math.ceil(rows.length / 30) - 1)
  const index = Math.min(last, page)
  if (!rows.length) return <div className="dsh-atb-empty">暂无记录</div>
  return <>{render(rows.slice(index * 30, index * 30 + 30))}
    {last > 0 && <div className={row}>
      <button className={button} disabled={!index} onClick={() => setPage(index - 1)}>上一页</button>
      {index + 1} / {last + 1} · {rows.length} 条
      <button className={button} disabled={index === last} onClick={() => setPage(index + 1)}>下一页</button>
    </div>}
  </>
}

const setupErrors: Record<string, string> = {
  team_port_in_use: '端口已被占用，请在高级设置中指定其他端口。',
  team_address_unavailable: '当前网卡地址不可用，请刷新并重新选择。',
  invalid_team_address: '请使用本机 IPv4 地址，端口范围为 1024 至 65535。',
  certificate_and_key_required: '请同时填写证书和私钥的文件路径，或同时留空。',
  certificate_expired: '证书已过期或尚未生效，请检查系统时间或更换证书。',
  discovery_failed: '局域网发现不可用，成员仍可使用邀请中的地址连接。',
  team_start_failed: '上次启动失败，请检查网卡、端口和证书后重新保存。',
  server_identity_changed: '服务身份或证书指纹不匹配，已停止连接。请向负责人核实最新邀请。',
  own_team_invite: '这是本机提供的团队服务，请在成员设备上使用邀请。',
  team_offline: '无法连接团队服务，请确认负责人已上线，并检查网络和端口。',
  team_timeout: '连接团队服务超时，请检查网络后重试。',
  invalid_name: '请填写有效的名称，最多 64 个字符。',
  requests_full: '待审批的申请已满，请联系负责人处理。',
  team_execution_pending: '还有团队执行记录待同步，请同步完成后再切换。',
}

async function request(command: TeamCommand) {
  const response = await fetch('/dsh-taskboard/team', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-dsh-team': '1' },
    body: JSON.stringify(command), signal: AbortSignal.timeout(30_000),
  })
  const result = await response.json() as { ok: true; value: TeamView } | { ok: false; error: { code: string; message: string } }
  if (!result.ok) throw new Error(setupErrors[result.error?.message] || [result.error?.code, result.error?.message].filter(Boolean).join(' · ') || '请求失败')
  if (!response.ok || !result.value) throw new Error('团队服务响应异常')
  return result.value
}

export function TeamPanel({ workspaces, onClose }: Props) {
  const t = useT()
  const [view, setView] = useState<TeamView>()
  const [page, setPage] = useState<Page>()
  const [joinSource, setJoinSource] = useState('address')
  const [error, setError] = useState('')
  const lastSnapshotError = useRef('')
  const [busy, setBusy] = useState('')
  const lock = useRef(false)
  const alive = useRef(true)
  const revision = useRef(0)
  const close = useRef<HTMLButtonElement>(null)
  async function send(command: TeamCommand, background = false) {
    if (lock.current) return undefined
    const generation = ++revision.current
    if (!background) { lock.current = true; setBusy(command.op); setError('') }
    try {
      const next = await request(command)
      if (!alive.current || generation !== revision.current) return undefined
      if (command.op !== 'probe' && command.op !== 'discover') setView(next)
      if (command.op === 'snapshot' && next.online) setError(current => current === lastSnapshotError.current ? '' : current)
      if (command.op === 'configure' || command.op === 'joinInvite') {
        setJoinSource(command.op === 'joinInvite' ? 'invite' : command.source ?? 'address')
        setPage(command.mode === 'server' ? 'service' : undefined)
      }
      return next
    } catch (e) {
      if (!alive.current || generation !== revision.current) return undefined
      const message = e instanceof Error ? e.message : String(e)
      if (command.op === 'snapshot') {
        setView(v => v && ({ ...v, online: false }))
        lastSnapshotError.current = message
      }
      setError(message)
      return undefined
    } finally {
      if (!background) { lock.current = false; if (alive.current) setBusy('') }
    }
  }
  useEffect(() => {
    alive.current = true
    close.current?.focus()
    void send({ op: 'snapshot' }, true)
    let polling = false
    const timer = setInterval(async () => {
      if (polling || document.hidden || lock.current) return
      polling = true
      try { await send({ op: 'snapshot' }, true) } finally { polling = false }
    }, 8000)
    return () => { clearInterval(timer); alive.current = false; revision.current++ }
  }, [])

  const leader = view?.mode === 'server'
  const allowed = view && authorized(view)
  const pages: Page[] = ['service']
  if (leader) pages.push('requests', 'members')
  else if (allowed) pages.push('bindings')
  else pages.push('join')
  if (allowed) {
    pages.push('board')
    if (leader) pages.push('review')
    pages.push('follow', 'summary')
  }
  const current = page && pages.includes(page) ? page : allowed ? 'board' : view?.mode === 'client' ? 'join' : 'service'
  const connected = view && (view.online || view.mode === 'local')
  return <div className="dsh-atb-modal-backdrop" onKeyDown={e => {
    e.stopPropagation()
    if (e.key === 'Escape') onClose()
    if (e.key === 'Tab') {
      const focusable = e.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, textarea:enabled, select:enabled, summary')
      const first = focusable[0], last = focusable[focusable.length - 1]
      if (e.shiftKey && e.target === first) { e.preventDefault(); last?.focus() }
      if (!e.shiftKey && e.target === last) { e.preventDefault(); first?.focus() }
    }
  }}>
    <div role="dialog" aria-modal="true" aria-label="团队协作" className="dsh-atb-modal" style={{ width: 'min(1024px, 96vw)', maxHeight: '94vh', overflowWrap: 'anywhere' }}>
      <div className="dsh-atb-modal-head">
        <div className="dsh-atb-modal-headtext"><h3>团队协作 · {view?.name || '本地'}</h3>
          <p role="status">{view ? [view.mode, view.mode === 'local' ? '本地模式' : view.online ? '在线' : '离线', view.identity, '待同步 ' + view.pending].filter(Boolean).join(' · ') : error ? '加载失败' : '加载中…'}</p>
        </div>
        <button className={button} disabled={!!busy} onClick={() => void send({ op: 'snapshot' })}>刷新</button>
        <button ref={close} className="dsh-atb-modal-close" aria-label={t('shared.close')} onClick={onClose}>×</button>
      </div>
      <div className="dsh-atb-modal-body" style={{ display: 'flex', flexDirection: 'column', fontSize: 13 }}>
        {view && <nav className={row}>{pages.map(p => <button key={p} className={button} aria-pressed={current === p} data-primary={current === p} onClick={() => { setPage(p); setError('') }}>{p === 'board' && !leader ? '我的专属区与共享区' : label(p)}</button>)}</nav>}
        {(error || view?.error) && <div className="dsh-atb-error" role="alert">{error || setupErrors[view?.error ?? ''] || view?.error}</div>}
        {busy && <span role="status">{busy === 'discover' ? '搜索中…' : busy === 'joinInvite' ? '正在核对指纹并提交申请…' : '处理中…'}</span>}
        {view && <fieldset key={[view.mode, view.serverId, view.identity, current].join(':')} disabled={!!busy} className={stack} style={{ margin: 0, padding: 0, border: 0, minWidth: 0, flexShrink: 0 }}>
          {current === 'service' ? <Service view={view} send={send}/> : current === 'join' ? <Join view={view} send={send} source={joinSource}/> :
            <fieldset className={stack} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }} disabled={!connected && !['board', 'review', 'follow', 'summary'].includes(current)}>
              {!connected && <strong>离线 · 当前仅供查看，恢复连接后再操作</strong>}
              {current === 'requests' ? <Requests view={view} send={send}/> : current === 'members' ? <Members view={view} send={send}/> :
                current === 'bindings' ? <Bindings view={view} send={send} workspaces={workspaces}/> :
                  <Board view={view} send={send} page={current} workspaces={workspaces} bind={() => setPage('bindings')}/>}
            </fieldset>}
        </fieldset>}
      </div>
    </div>
  </div>
}

function Service({ view, send }: Context) {
  const [server, setServer] = useState(view.mode !== 'client')
  return <>
    <div className={row}>
      <button className={button} data-primary={server} onClick={() => setServer(true)}>Server · 提供服务</button>
      <button className={button} data-primary={!server} onClick={() => setServer(false)}>Client · 连接团队</button>
      {view.mode !== 'local' && <button className={button} data-danger onClick={() => {
        if (confirm('切换到本地模式并断开当前团队连接？')) void send({ op: 'configure', mode: 'local' })
      }}>切回本地模式</button>}
    </div>
    {view.mode === 'client' && view.endpoint && <div>{view.endpoint} · {view.serverId}<br/>SHA-256 · {view.proof}</div>}
    {server ? <ServerSetup key={view.endpoint + view.proof} view={view} send={send}/> : <Connect view={view} send={send}/>}
  </>
}

function ServerSetup({ view, send }: Context) {
  const editing = view.mode === 'server'
  const adapters = view.interfaces ?? []
  const [selected, setSelected] = useState(() => view.host ?? adapters.find(a => a.private)?.address ?? '')
  const known = adapters.some(a => a.address === selected)
  const [manual, setManual] = useState(() => !adapters.length || (!!selected && !known))
  const [custom, setCustom] = useState(false)
  return <>
    {editing && <Invitation view={view}/>}
    <form className={stack} onSubmit={async event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      const value = (key: string) => String(data.get(key) ?? '').trim()
      if (view.mode === 'client' && !confirm('断开当前团队并启用本机服务？')) return
      if (editing && custom && !confirm('更换证书后指纹可能改变，成员需要重新核对并连接。确认继续？')) return
      const result = await send({ op: 'configure', mode: 'server', name: value('name'), host: value('host'),
        port: value('port') ? Number(value('port')) : undefined, discoverable: data.has('discoverable'),
        ...(custom ? { certificate: value('certificate'), key: value('key') } : {}) })
      if (result) setCustom(false)
    }}>
      <div style={grid}>
        <Field title="团队名称"><input required maxLength={64} name="name" defaultValue={editing ? view.name : '我的团队'}/></Field>
        {adapters.length > 0 && <Field title="本机网卡 · IPv4">
          <select required={!manual} name={manual ? undefined : 'host'} value={manual ? 'manual' : known ? selected : ''}
            onChange={e => {
              setManual(e.target.value === 'manual')
              if (e.target.value !== 'manual') setSelected(e.target.value)
            }}>
            <option disabled value="">请选择成员可访问的网卡</option>
            {adapters.map(a => <option key={a.address} value={a.address}>{a.name} · {a.address}</option>)}
            <option value="manual">手动输入地址</option>
          </select>
        </Field>}
        {(manual || !adapters.length) && <Field title="监听地址 · 本机 IPv4"><input required name="host" defaultValue={selected} placeholder="192.168.1.10"/></Field>}
      </div>
      {!adapters.length && <span>未检测到可用网卡，请检查网络后刷新，或手动填写本机地址。</span>}
      <span>{custom ? '请提供本机的 PEM 证书与配套私钥。' : editing ? (view.managedCertificate ? '自动管理的证书' : '自定义证书') : '自动生成并保管自签名证书，默认从 8443 开始选择可用端口。'}
        {!custom && view.certificateExpiresAt && ' · 有效期至 ' + date(view.certificateExpiresAt)}</span>
      <details>
        <summary style={{ cursor: 'pointer' }}>高级设置 · 端口和证书</summary>
        <div className={stack}>
          <Field title="端口"><input type="number" min={1024} max={65535} name="port" defaultValue={view.port} placeholder="自动选择（8443–8453）"/></Field>
          <label><input type="checkbox" checked={custom} onChange={e => setCustom(e.target.checked)}/> {editing ? '更换为自定义证书' : '使用自定义证书'}</label>
          {custom && <>
            <Field title="证书文件路径（PEM）"><input name="certificate" required/></Field>
            <Field title="私钥文件路径（PEM）"><input name="key" required/></Field>
          </>}
        </div>
      </details>
      <div className={row}>
        <label><input type="checkbox" name="discoverable" defaultChecked={view.discoverable}/> 允许局域网发现</label>
        <button className={button} data-primary>{editing ? '保存服务设置' : '一键创建团队'}</button>
      </div>
    </form>
  </>
}

function Connect({ view, send }: Context) {
  const [text, setText] = useState('')
  const parsed = text.trim() ? parseTeamInvite(text) : undefined
  return <>
    <Field title="团队邀请">
      <textarea rows={3} placeholder="在此粘贴负责人复制的完整邀请信息" value={text} onChange={e => setText(e.target.value)}/>
    </Field>
    {parsed ? <>
      {'error' in parsed ? <div role="alert" className="dsh-atb-error">{parsed.error}</div>
        : <ApplyInvite view={view} send={send} invite={parsed}/>}
      <div><button className={button} onClick={() => setText('')}>清空邀请</button></div>
    </> : <ManualConnect view={view} send={send} paste={setText}/>}
  </>
}

function ApplyInvite({ invite, view, send }: Context & { invite: TeamInvite }) {
  const [suffix] = useState(() => crypto.getRandomValues(new Uint16Array(1))[0]!.toString(16).padStart(4, '0').toUpperCase())
  return <form className={stack} onSubmit={event => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    if (view.mode === 'server' && !confirm('申请成功后将停止本机团队服务并切换到新团队，继续？')) return
    if (view.mode === 'client' && view.proof !== invite.proof && !confirm('申请成功后将断开当前团队并切换到新团队，继续？')) return
    void send({ op: 'joinInvite', endpoint: invite.endpoint, proof: invite.proof,
      name: String(data.get('name')).trim(), device: String(data.get('device')).trim() })
  }}>
    <div role="status"><strong>{invite.team}</strong> · {invite.endpoint}<br/>SHA-256 · <code>{invite.proof}</code></div>
    <div style={grid}>
      <Field title="昵称"><input name="name" required maxLength={64} pattern=".*\S.*" defaultValue={'成员 ' + suffix}/></Field>
      <Field title="设备名称"><input name="device" required maxLength={64} pattern=".*\S.*" defaultValue={'设备 ' + suffix}/></Field>
    </div>
    <div>请确认邀请来自可信的负责人。证书指纹核对通过后，将发送上面的昵称和设备名称。</div>
    <div><button className={button} data-primary>一键申请加入</button></div>
  </form>
}

function ManualConnect({ view, send, paste }: Context & { paste: (text: string) => void }) {
  const [endpoint, setEndpoint] = useState(view.mode === 'client' ? view.endpoint : '')
  const [source, setSource] = useState('address')
  const [verified, setVerified] = useState(false)
  const [servers, setServers] = useState<TeamView['servers']>()
  const [candidate, setCandidate] = useState({ endpoint: '', proof: '' })
  function choose(address: string, proof = '', origin = 'address') {
    setEndpoint(address); setSource(origin); setVerified(false); setCandidate({ endpoint: address, proof })
  }
  return <>
    <div className={row}>
      <button className={button} onClick={async () => {
        const result = await send({ op: 'discover' })
        if (result) setServers(result.servers ?? [])
      }}>一键搜索</button>
      <button className={button} onClick={() => choose('')}>手填地址</button>
    </div>
    {servers?.length === 0 && <div role="status">未发现服务，请手填地址。</div>}
    {servers?.map(s => <div key={s.endpoint} className={row}>{s.name} · {s.endpoint}
      <button className={button} onClick={() => choose(s.endpoint, s.proof, 'discovery')}>选择服务</button>
    </div>)}
    <Field title="连接地址"><input type="url" placeholder="https://192.168.1.10:8443" value={endpoint} onChange={e => choose(e.target.value.trim())}
      onPaste={e => {
        const text = e.clipboardData.getData('text/plain').trim()
        if (/[\r\n]/.test(text)) { e.preventDefault(); paste(text) }
      }}/></Field>
    <div className={row}>
      <button className={button} disabled={!endpoint} onClick={async () => {
        setVerified(false)
        setCandidate({ endpoint: '', proof: '' })
        const result = await send({ op: 'probe', endpoint })
        if (result?.proof) setCandidate({ endpoint, proof: result.proof })
      }}>查看服务指纹</button>
      <label><input type="checkbox" checked={source === 'invite'} onChange={e => setSource(e.target.checked ? 'invite' : 'address')}/> 来自邀请</label>
    </div>
    {candidate.proof && <>
      <div>SHA-256 · {candidate.proof}</div>
      <label><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)}/> 已与负责人核对服务地址和证书指纹</label>
      <div><button className={button} data-primary disabled={!verified} onClick={() => {
        if (view.mode === 'server' && !confirm('停止本机团队服务并连接其他团队？')) return
        void send({ op: 'configure', mode: 'client', endpoint: candidate.endpoint, proof: candidate.proof, source })
      }}>连接团队</button></div>
    </>}
  </>
}

function Join({ view, send, source }: Context & { source: string }) {
  const pending = view.requests.some(r => r.status === 'pending')
  return <>
    {view.mode === 'local' || !pending && !view.online ? <Connect view={view} send={send}/> : null}
    {view.mode === 'client' && <>
      <div>{view.endpoint} · {view.serverId}</div>
      {!pending && <form className={stack} onSubmit={e => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        void send({ op: 'apply', name: String(data.get('name')).trim(), device: String(data.get('device')).trim(), source: String(data.get('source')) })
      }}>
        <div style={grid}>
          <Field title="昵称"><input required name="name"/></Field>
          <Field title="设备名称"><input required name="device"/></Field>
          <Field title="申请来源"><select name="source" defaultValue={source}>{['address', 'discovery', 'invite'].map(s => <option key={s} value={s}>{label(s)}</option>)}</select></Field>
        </div>
        <div><button className={button} data-primary disabled={!view.online}>提交申请</button></div>
      </form>}
      <h4>我的申请</h4>
      {view.requests.map(r => <div className={row} key={r.id}>{r.name} · {r.device} · {label(r.status)} · {date(r.submittedAt)}
        {r.status === 'pending' && <><strong>请与负责人核对配对码 {r.pairingCode}</strong>
          <button className={button} disabled={!view.online} onClick={() => void send({ op: 'withdraw', id: r.id })}>撤回申请</button></>}
      </div>)}
    </>}
  </>
}

function Dates({ start, end, change }: { start: string; end: string; change: (patch: { start?: string; end?: string }) => void }) {
  return <>
    <Field title="起始日期"><input type="date" value={start} max={end || undefined} onChange={e => change({ start: e.target.value })}/></Field>
    <Field title="截止日期"><input type="date" value={end} min={start || undefined} onChange={e => change({ end: e.target.value })}/></Field>
  </>
}

function Requests({ view, send }: Context) {
  const [f, set] = useState({ status: '', source: '', name: '', device: '', start: '', end: '' })
  const results = view.requests.filter(r => (!f.status || r.status === f.status) && (!f.source || f.source === r.source) &&
    r.name.includes(f.name.trim()) && r.device.includes(f.device.trim()) && inDates(r.submittedAt, f.start, f.end))
  return <>
    <div style={grid}>
      <Field title="审批状态"><select value={f.status} onChange={e => set({ ...f, status: e.target.value })}>
        <option value="">全部</option>{['pending', 'approved', 'rejected', 'withdrawn'].map(s => <option key={s} value={s}>{label(s)}</option>)}
      </select></Field>
      <Field title="申请来源"><select value={f.source} onChange={e => set({ ...f, source: e.target.value })}>
        <option value="">全部</option>{['address', 'invite', 'discovery'].map(s => <option key={s} value={s}>{label(s)}</option>)}
      </select></Field>
      <Field title="申请人"><input value={f.name} onChange={e => set({ ...f, name: e.target.value })}/></Field>
      <Field title="设备"><input value={f.device} onChange={e => set({ ...f, device: e.target.value })}/></Field>
      <Dates {...f} change={patch => set({ ...f, ...patch })}/>
    </div>
    <Pages key={JSON.stringify(f)} rows={results} render={items => items.map(r => <details key={r.id}>
      <summary style={{ cursor: 'pointer' }}>{r.name} · {r.device} · {date(r.submittedAt)} · {label(r.status)}</summary>
      <p>{r.id} · {label(r.source)} · {view.serverId} {r.decidedAt && date(r.decidedAt)}</p>
      {r.status === 'pending' && <div className={row}>
        <strong>配对码 {r.pairingCode}</strong>
        <button className={button} data-primary onClick={() => {
          if (confirm('已与申请人核对配对码 ' + r.pairingCode + '，批准 ' + r.name + ' 加入？')) void send({ op: 'approve', id: r.id })
        }}>批准加入</button>
        <button className={button} data-danger onClick={() => void send({ op: 'reject', id: r.id })}>拒绝</button>
      </div>}
    </details>)}/>
  </>
}

function Invitation({ view }: Pick<Context, 'view'>) {
  const invite = formatTeamInvite(view)
  const [copy, setCopy] = useState('')
  useEffect(() => { setCopy('') }, [invite])
  if (!view.online || !view.endpoint || !view.proof) return null
  return <>
    <Field title="邀请成员 · 连接后仍需审批"><textarea readOnly rows={5} value={invite} onFocus={e => e.target.select()}/></Field>
    <div className={row}>
      <button className={button} data-primary onClick={async () => {
        try { await navigator.clipboard.writeText(invite); setCopy('已复制邀请信息') } catch { setCopy('请手动复制上方邀请信息') }
      }}>复制邀请信息</button><span role="status">{copy}</span>
      <span>服务 ID · {view.serverId}</span>
    </div>
  </>
}

function Members({ view, send }: Context) {
  return <>
    <Invitation view={view}/>
    <Pages rows={view.members} render={items => items.map(m => <div className={row} key={m.id}>
      <strong>{m.name}</strong>{m.id} · {m.active ? '已授权' : '已撤权'} · {zone(view, m.id)}
      {m.active && <button className={button} data-danger onClick={() => {
        if (confirm('确认撤销 ' + m.name + ' 的访问权限？将封存专属区并冻结相关未结任务。')) void send({ op: 'revoke', id: m.id })
      }}>撤权</button>}
    </div>)}/>
  </>
}

function Bindings({ view, send, workspaces }: Context & Pick<Props, 'workspaces'>) {
  const [space, setSpace] = useState(view.identity)
  const [projectKey, setProject] = useState('')
  const [workspaceId, setWorkspace] = useState('')
  const [automatic, setAutomatic] = useState(false)
  const [editing, setEditing] = useState(false)
  function reset() { setSpace(view.identity); setProject(''); setWorkspace(''); setAutomatic(false); setEditing(false) }
  const key = projectKey.trim()
  const valid = workspaces.some(w => w.id === workspaceId)
  return <>
    <div style={grid}>
      <Field title="协作区"><select value={space} disabled={editing} onChange={e => setSpace(e.target.value)}>{spaces(view).map(s => <option key={s} value={s}>{zone(view, s)}</option>)}</select></Field>
      <Field title="项目代号"><input value={projectKey} maxLength={64} readOnly={editing} onChange={e => setProject(e.target.value)}/></Field>
      <Field title="本地 DSH 项目"><select value={workspaceId} onChange={e => setWorkspace(e.target.value)}>
        <option value="">选择项目</option>{workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select></Field>
    </div>
    <div className={row}>
      <label><input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)}/> 允许自动认领并在本地执行</label>
      <button className={button} data-primary disabled={!valid || !validProjectKey(key)} onClick={async () => {
        if (automatic && !confirm('授权自动在所选本地项目中执行 ' + key + ' 的团队任务？')) return
        if (await send({ op: 'bind', space, projectKey: key, workspaceId, automatic })) reset()
      }}>保存绑定</button>
      {editing && <button className={button} onClick={reset}>取消编辑</button>}
    </div>
    <Pages rows={view.bindings.filter(b => spaces(view).includes(b.space))} render={items => items.map(b => <div className={row} key={JSON.stringify([b.space, b.projectKey])}>
      <strong>{zone(view, b.space)} · {b.projectKey}</strong>
      {workspaces.find(w => w.id === b.workspaceId)?.name ?? '本地项目失效'} · {b.automatic ? '自动' : '手动'}
      <button className={button} onClick={() => { setSpace(b.space); setProject(b.projectKey); setWorkspace(b.workspaceId); setAutomatic(b.automatic); setEditing(true) }}>编辑</button>
      <button className={button} data-danger onClick={() => {
        if (confirm('确认解绑 ' + b.projectKey + '？')) void send({ op: 'unbind', space: b.space, projectKey: b.projectKey, workspaceId: b.workspaceId })
      }}>解绑</button>
    </div>)}/>
  </>
}

function Board({ view, send, page, workspaces, bind }: Context & { page: TaskPage; workspaces: Props['workspaces']; bind: () => void }) {
  const leader = view.mode === 'server'
  const [selected, select] = useState('')
  const [creating, setCreating] = useState(false)
  const [f, set] = useState(initialFilters)
  const update = (patch: Partial<typeof f>) => set(v => ({ ...v, ...patch }))
  const visible = visibleTasks(view)
  const task = visible.find(t => t.id === selected)
  if (task) return <Detail view={view} send={send} task={task} back={() => select('')} workspaces={workspaces} bind={bind}/>
  if (creating && leader) return <CreateTask view={view} send={send} close={() => setCreating(false)}/>
  const results = query(visible, page, f)
  const grouped = summarize(results)
  const open = (task: TeamTask) => <button key={task.id} className="dsh-atb-card" onClick={() => select(task.id)}>
    <strong>{task.title}</strong> · {statusName(task.status)} · {zone(view, task.space)} · {task.projectKey}
    {page === 'review' && <> · {memberName(view, reviewRun(task)?.member)} · {task.submittedAt ? `${date(task.submittedAt)} · 已等待 ${reviewAge(task.submittedAt)}` : '无提交时间'} · {label(reviewRun(task)?.outcome ?? '')} · 清单 {task.checklist.filter(c => c.checked).length}/{task.checklist.length}</>}
    {page === 'follow' && <> · {memberName(view, task.holder ?? task.assignee)} · {[task.blocked && '受阻', task.waiting && '等待人工', task.frozen && '已冻结'].filter(Boolean).join(' / ')} · {task.reason || task.frozen || '暂无原因'}</>}
  </button>
  return <>
    <div className={row}><h4>{label(page)}</h4>{page === 'board' && leader && <button className={button} disabled={!view.online} data-primary onClick={() => setCreating(true)}>新建任务</button>}</div>
    <div style={grid}>
      <Field title="协作区"><select value={f.space} onChange={e => update({ space: e.target.value })}>
        <option value="">全部</option>{taskSpaces(view).map(s => <option key={s} value={s}>{zone(view, s)}</option>)}
      </select></Field>
      <Field title="项目代号"><input value={f.project} onChange={e => update({ project: e.target.value })}/></Field>
      {page !== 'summary' && <Field title={page === 'review' ? '交付人' : '责任人'}><select value={f.member} onChange={e => update({ member: e.target.value })}>
        <option value="">全部</option>{view.members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select></Field>}
      {page === 'board' && <>
        <Field title="状态"><select value={f.status} onChange={e => update({ status: e.target.value })}>
          <option value="">全部（不含归档）</option>{statuses.map(s => <option key={s} value={s}>{statusName(s)}</option>)}
        </select></Field>
        <Field title="紧急度"><select value={f.urgency} onChange={e => update({ urgency: e.target.value })}>
          <option value="">全部</option>{['urgent', 'normal', 'relaxed'].map(s => <option key={s} value={s}>{label(s)}</option>)}
        </select></Field>
      </>}
      {page === 'review' && <>
        <Dates {...f} change={update}/>
        <Field title="执行结果"><select value={f.result} onChange={e => update({ result: e.target.value })}>
          <option value="">全部</option>{['succeeded', 'failed', 'cancelled'].map(s => <option key={s} value={s}>{label(s)}</option>)}
        </select></Field>
        <label><input type="checkbox" checked={f.unchecked} onChange={e => update({ unchecked: e.target.checked })}/> 仅未完成清单</label>
      </>}
      {page === 'follow' && <>
        {(['blocked', 'waiting'] as const).map(field => <Field key={field} title={field === 'blocked' ? '受阻' : '等待人工'}>
          <select value={f[field]} onChange={e => update({ [field]: e.target.value })}>
            <option value="">全部</option><option value="true">是</option><option value="false">否</option>
          </select>
        </Field>)}
      </>}
    </div>
    {page === 'summary' ? <Pages key={JSON.stringify(f)} rows={grouped} render={items => items.map(group => <div key={JSON.stringify([group.space, group.projectKey])} className="dsh-atb-card" style={{ cursor: 'default' }}>
      <strong>{zone(view, group.space)} · {group.projectKey}</strong>
      <div>{statuses.filter(s => s !== 'archived').map(s => <span key={s}>{statusName(s)} {group.counts[s] ?? 0}　</span>)}未结 {group.open}</div>
    </div>)}/> : page === 'board' ? <Pages key={JSON.stringify(f)} rows={results} render={items => <div style={grid}>
      {statuses.filter(s => !f.status || s === f.status).filter(s => s !== 'archived' || f.status === s).map(s => (
        <section className={stack} key={s}>
          <strong>{statusName(s)} · {results.filter(task => task.status === s).length}</strong>
          {items.filter(task => task.status === s).map(open)}
        </section>
      ))}
    </div>}/> : <Pages key={JSON.stringify(f)} rows={results} render={items => items.map(open)}/>}
  </>
}

function CreateTask({ view, send, close }: Context & { close: () => void }) {
  const [space, setSpace] = useState('shared')
  const [assignee, setAssignee] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [prompt, setPrompt] = useState('')
  const [project, setProject] = useState('')
  const [urgency, setUrgency] = useState<'urgent' | 'normal' | 'relaxed'>('normal')
  const [checklist, setChecklist] = useState('')
  const items = lines(checklist)
  const validList = items.length <= 30 && items.every(item => item.length <= 200)
  const validProject = validProjectKey(project.trim())
  const canCreate = view.online && !!title.trim() && validProject && validList
  async function create(op: 'draft' | 'publish') {
    if (!canCreate) return
    if (await send({ op, space, projectKey: project.trim(), member: space === 'shared' ? assignee : space, title: title.trim(),
      description: description.trim(), prompt: prompt.trim(), urgency, checklist: items })) close()
  }
  return <>
    <div><button className={button} onClick={close}>返回任务</button></div>
    <h4>新建团队任务</h4>
    <div style={grid}>
      <Field title="协作区"><select value={space} onChange={e => { setSpace(e.target.value); setAssignee('') }}>
        {spaces(view).map(s => <option key={s} value={s}>{zone(view, s)}</option>)}
      </select></Field>
      <Field title="项目代号"><input required maxLength={64} aria-invalid={!!project && !validProject} value={project} onChange={e => setProject(e.target.value)}/></Field>
      {space === 'shared' && <Field title="指派成员"><select value={assignee} onChange={e => setAssignee(e.target.value)}>
        <option value="">待认领</option>{view.members.filter(m => m.active).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select></Field>}
      <Field title="紧急度"><select value={urgency} onChange={e => setUrgency(e.target.value as typeof urgency)}>
        {(['urgent', 'normal', 'relaxed'] as const).map(s => <option key={s} value={s}>{label(s)}</option>)}
      </select></Field>
    </div>
    <Field title="标题"><input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)}/></Field>
    <Field title="描述"><textarea maxLength={16000} value={description} onChange={e => setDescription(e.target.value)}/></Field>
    <Field title="执行指令"><textarea maxLength={32000} value={prompt} onChange={e => setPrompt(e.target.value)}/></Field>
    <Field title="验收清单 · 每行一项"><textarea aria-invalid={!validList} value={checklist} onChange={e => setChecklist(e.target.value)}/></Field>
    {project && !validProject && <span role="alert">请输入有效的项目代号。</span>}
    {!validList && <span role="alert">清单最多 30 项，每项最多 200 字符。</span>}
    <div className={row}>
      <button className={button} disabled={!canCreate} onClick={() => void create('draft')}>保存草稿</button>
      <button className={button} data-primary disabled={!canCreate} onClick={() => void create('publish')}>发布任务</button>
    </div>
  </>
}

function Detail({ view, send, task, back, workspaces, bind }: Context & { task: TeamTask; back: () => void; workspaces: Props['workspaces']; bind: () => void }) {
  const leader = view.mode === 'server'
  const holder = task.holder === view.identity && task.status === 'in_progress' && !!task.claimId
  const delivery = task.runs.find(r => r.id === task.reviewId)
  const current = [...task.runs].reverse().find(r => r.claimId === task.claimId && r.member === task.holder)
  const stopped = !!current && current.outcome !== 'running'
  const mutable = task.status !== 'archived' && !task.frozen
  const sealed = task.space !== 'shared' && leader && !view.members.some(m => m.id === task.space && m.active)
  const canReturnOriginal = !!delivery && view.members.some(m => m.id === delivery.member && m.active)
  const canEdit = mutable && !sealed && (leader || holder) && ['backlog', 'todo', 'in_progress', 'in_review'].includes(task.status)
  const binding = view.bindings.find(b => b.space === task.space && b.projectKey === task.projectKey)
  const mapped = !!binding && workspaces.some(w => w.id === binding.workspaceId)
  const [comment, setComment] = useState('')
  const [evidence, setEvidence] = useState('')
  const [reason, setReason] = useState('')
  const [target, setTarget] = useState(canReturnOriginal ? 'original' : 'pool')
  const returnTarget = canReturnOriginal ? target : 'pool'
  const [assignee, setAssignee] = useState(task.assignee ?? '')
  const [returning, setReturning] = useState(false)
  const command = (op: string, args: Partial<TeamCommand> = {}) => send({ op, id: task.id, version: task.version, ...args })
  return <>
    <div className={row}><button className={button} onClick={back}>返回列表</button><h4>{task.title}</h4></div>
    <fieldset disabled={!view.online} className={stack} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
      <div>{statusName(task.status)} · {label(task.urgency ?? 'normal')} · {zone(view, task.space)} · {task.projectKey}</div>
      <div>任务 {task.id} · 版本 {task.version} · 责任人 {memberName(view, task.holder ?? task.assignee)}</div>
      {task.reason && <div>跟进原因：{task.reason}</div>}
      {task.frozen && <div role="alert">已冻结：{task.frozen}</div>}
      <div className="dsh-atb-desc">{task.description || '暂无描述'}</div>
      {task.prompt && <details><summary>执行指令</summary><div className="dsh-atb-desc">{task.prompt}</div></details>}
      {!leader && !mapped && <div>尚未绑定有效本地项目，可继续阅读。 <button className={button} onClick={bind}>配置本地项目绑定</button></div>}
      <h4>验收清单</h4>
      {task.checklist.length ? task.checklist.map((item, index) => <label key={index}>
        <input type="checkbox" checked={item.checked} disabled={!canEdit} onChange={e => void command('check', { index, checked: e.target.checked, text: evidence })}/> {item.text}
      </label>) : <div>无清单</div>}
      {canEdit && <Field title="清单证据（可选）"><input maxLength={4000} value={evidence} onChange={e => setEvidence(e.target.value)}/></Field>}
      <h4>执行记录</h4>
      {task.runs.length ? task.runs.map(run => <details key={run.id} open={run.id === task.reviewId}>
        <summary>{memberName(view, run.member)} · {label(run.outcome)} · 序号 {run.sequence} · {run.id}</summary>
        <div className="dsh-atb-desc">{run.report || '暂无报告'}</div>
      </details>) : <div>暂无执行记录</div>}
      {task.status === 'in_review' && <div>本轮提交：{task.reviewId ?? '未知'} · {task.submittedAt ? date(task.submittedAt) : '未知时间'} · {label(delivery?.outcome ?? '未知')}</div>}
      <h4>评论</h4>
      {task.comments.map((text, index) => <div className="dsh-atb-desc" key={index}>{text}</div>)}
      {(canEdit || (mutable && task.status === 'in_review' && delivery?.member === view.identity)) && <form className={stack} onSubmit={async e => {
        e.preventDefault()
        if (comment.trim() && await command('comment', { text: comment.trim() })) setComment('')
      }}>
        <Field title="补充评论"><textarea maxLength={4000} value={comment} onChange={e => setComment(e.target.value)}/></Field>
        <div><button className={button} disabled={!comment.trim()}>发送评论</button></div>
      </form>}
      <div className={row}>
        {!leader && mutable && task.status === 'todo' && (!task.assignee || task.assignee === view.identity) && <button className={button} disabled={!mapped} onClick={() => void command('claim')}>认领</button>}
        {!leader && mutable && ((task.status === 'todo' && (!task.assignee || task.assignee === view.identity)) || (holder && !current)) && <button className={button} data-primary disabled={!mapped} onClick={() => {
          if (confirm('在绑定的本地项目中执行此任务？')) void command('run')
        }}>执行</button>}
        {holder && mutable && stopped && current.report.trim() && <button className={button} onClick={() => void command('submit', { claimId: task.claimId })}>提交验收</button>}
        {(leader || holder) && mutable && task.status === 'in_progress' && (!current || stopped) && <button className={button} onClick={() => {
          if (confirm('确认释放该认领？')) void command('release', { claimId: task.claimId })
        }}>释放认领</button>}
        {leader && task.frozen && <button className={button} data-danger onClick={() => {
          if (confirm('请先确认原成员设备不会再启动这一轮且执行已经停止。确认解除冻结？')) void command('verifyStop')
        }}>确认原执行已停止</button>}
        {leader && mutable && !sealed && task.status === 'backlog' && <button className={button} onClick={() => void command('publish')}>发布草稿</button>}
        {leader && mutable && !sealed && task.status === 'in_review' && <>
          <button className={button} data-primary onClick={() => { if (confirm('确认验收通过？')) void command('accept') }}>验收通过</button>
          <button className={button} onClick={() => setReturning(!returning)}>退回</button>
        </>}
        {leader && mutable && ['backlog', 'todo', 'in_progress', 'in_review'].includes(task.status) && (!task.holder || !current || stopped) && <button className={button} onClick={() => {
          if (confirm('确认取消该任务？')) void command('cancel')
        }}>取消任务</button>}
        {leader && mutable && !sealed && ['done', 'canceled'].includes(task.status) && <button className={button} onClick={() => void command('reopen')}>重新打开</button>}
        {leader && mutable && !sealed && ['in_review', 'done', 'canceled'].includes(task.status) && <button className={button} onClick={() => {
          if (confirm('归档后任务将只读，确认归档？')) void command('archive')
        }}>归档</button>}
        {leader && mutable && !sealed && (!task.holder || !current || stopped) && <button className={button} data-danger onClick={() => {
          if (confirm('确认软删除任务？历史记录会保留。')) void command('delete')
        }}>软删除</button>}
      </div>
      {leader && mutable && task.space === 'shared' && ['backlog', 'todo'].includes(task.status) && <div className={row}>
        <Field title="指派成员"><select value={assignee} onChange={e => setAssignee(e.target.value)}>
          <option value="">待认领</option>{view.members.filter(m => m.active).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select></Field>
        <button className={button} onClick={() => void command('assign', { member: assignee })}>保存指派</button>
      </div>}
      {returning && leader && mutable && task.status === 'in_review' && <div className={stack}>
        <Field title="退回原因"><textarea required maxLength={2000} value={reason} onChange={e => setReason(e.target.value)}/></Field>
        <Field title="退回方式"><select value={returnTarget} onChange={e => setTarget(e.target.value)}>
          <option value="original" disabled={!canReturnOriginal}>原交付人</option><option value="pool">待重新认领</option>
        </select></Field>
        <div><button className={button} disabled={!reason.trim()} onClick={async () => {
          if (await command('return', { reason: reason.trim(), target: returnTarget })) setReturning(false)
        }}>确认退回</button></div>
      </div>}
    </fieldset>
  </>
}
