import { randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { readFile } from 'node:fs/promises'
import type { Server } from 'node:https'
import type { TeamBinding, TeamCommand, TeamView } from '../shared/team.ts'
import type { JiraCredentialStore } from './jira-credentials.ts'
import { TeamLedger, display, readState, saveState } from './team-ledger.ts'
import { TeamRunner } from './team-runner.ts'
import { advertise, discover } from './team-discovery.ts'
import { managedCertificate, teamInterfaces } from './team-setup.ts'
import { contact, fingerprint, parseEndpoint, serveTeam } from './team-wire.ts'

type Options = {
  file: string
  credentials: () => Pick<JiraCredentialStore, 'modifyRecord'> | undefined
} & Omit<ConstructorParameters<typeof TeamRunner>[0], 'file' | 'send'>

type Settings = Pick<TeamView, 'mode' | 'name' | 'endpoint' | 'discoverable' | 'bindings' | 'serverId' | 'host' | 'port' | 'proof'> & {
  certificate?: string
  key?: string
  grant?: string
}
const defaults = (): Settings => ({ mode: 'local', name: '', endpoint: '', discoverable: false, bindings: [], serverId: '' })
const peerOps = new Set(['snapshot', 'apply', 'withdraw', 'claim', 'comment', 'check', 'submit', 'start', 'progress', 'freeze', 'release'])

/** The host owns all local grants. An incoming team request can only reach TeamLedger. */
export class TeamService {
  private config = defaults()
  private listener?: Server
  private stopPublishing?: () => void
  private ledger?: TeamLedger
  private runner: TeamRunner
  private timer?: ReturnType<typeof setInterval>
  private busy = false
  private closed = false
  private lane = Promise.resolve()
  private warning?: string
  private certificateExpiresAt?: number
  private secret?: string
  private cache?: TeamView

  constructor(private readonly options: Options) {
    this.runner = new TeamRunner({ ...options, file: options.file + '.runs', send: cmd => this.remote(cmd), refresh: () => this.remote({ op: 'snapshot' }) })
  }

  async start(): Promise<void> {
    const settings = await readState(this.options.file, defaults)
    if (this.closed) return
    this.config = settings
    try { await this.activate(settings) } catch { this.warning = 'team_start_failed' }
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.stopPublishing?.()
    this.stopPublishing = undefined
    this.listener?.close()
    this.listener?.closeAllConnections()
    this.listener = undefined
    this.ledger = undefined
    this.certificateExpiresAt = undefined
    this.secret = undefined
    this.cache = undefined
  }

  dispose(): void {
    this.closed = true
    this.stop()
    this.runner.dispose()
  }

  private async clientSecret(proof: string): Promise<string> {
    const store = this.options.credentials()
    if (!store) throw new Error('credentials_unavailable')
    const record = await store.modifyRecord('dsh-taskboard/team-' + proof.toLowerCase(), current => Promise.resolve(current ?? {
      kind: 'grant', payload: { secret: randomBytes(32).toString('hex') },
    }))
    const secret = (record?.payload as { secret?: string } | undefined)?.secret
    if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw new Error('credentials_unavailable')
    return secret
  }

  private async activate(c: Settings, automaticPort = false, clientSecret?: string): Promise<void> {
    this.warning = undefined
    if (c.mode === 'local') return
    if (c.mode === 'server') {
      const [cert, key] = c.certificate && c.key
        ? await Promise.all([readFile(c.certificate), readFile(c.key)])
        : await managedCertificate(this.options.file + '.tls', c.host!)
      const leaf = new X509Certificate(cert)
      if (Date.parse(leaf.validTo) <= Date.now() || Date.parse(leaf.validFrom) > Date.now()) throw new Error('certificate_expired')
      c.proof = fingerprint(leaf.fingerprint256)
      const ledger = new TeamLedger(this.options.file + '.board', c.serverId)
      await ledger.perform({ op: 'snapshot' })
      if (this.closed) throw new Error('disposed')
      const handle: Parameters<typeof serveTeam>[4] = async (secret, cmd) => {
        if (this.ledger !== ledger || !peerOps.has(cmd.op)) throw new Error('unauthorized')
        const result = await ledger.perform(cmd, secret)
        return { ...result, name: c.name, endpoint: c.endpoint }
      }
      for (;;) {
        try {
          this.listener = await serveTeam(c.host!, c.port!, cert, key, handle)
          break
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'EADDRNOTAVAIL') throw new Error('team_address_unavailable')
          if (code !== 'EADDRINUSE') throw error
          if (!automaticPort || c.port! >= 8453) throw new Error('team_port_in_use')
          c.port = c.port! + 1
        }
      }
      c.endpoint = 'https://' + c.host + ':' + c.port
      this.certificateExpiresAt = Date.parse(leaf.validTo)
      this.ledger = ledger
      if (c.discoverable) {
        try { this.stopPublishing = await advertise({ serverId: c.serverId, name: c.name, endpoint: c.endpoint, proof: c.proof }) }
        catch { this.warning = 'discovery_failed' }
      }
    } else if (c.mode === 'client') {
      this.secret = clientSecret ?? await this.clientSecret(c.proof!)
      this.timer = setInterval(() => { void this.poll() }, 5000)
      this.timer.unref()
    } else throw new Error('invalid_mode')
    if (this.closed) this.stop()
  }

  private async poll(): Promise<void> {
    if (this.busy || this.closed) return
    this.busy = true
    try {
      const tick = this.lane.then(async () => {
        if (this.closed || this.config.mode !== 'client') return
        const view = await this.snapshot()
        if (view.mode === 'client' && !this.closed) await this.runner.tick(view)
      })
      this.lane = tick.catch(() => {})
      await tick
    } catch { this.warning = 'team_sync_failed' } finally { this.busy = false }
  }

  private async configure(cmd: TeamCommand): Promise<TeamView> {
    if (this.runner.pending() && this.config.grant) throw new Error('team_execution_pending')
    const c = defaults()
    const old = this.config
    let joined: TeamView | undefined
    let secret: string | undefined
    if (old.mode === 'client') {
      await this.runner.refreshJournal()
      if (this.runner.pending()) throw new Error('team_execution_pending')
    }
    if (cmd.mode === 'server') {
      const port = cmd.port ?? 8443
      if (!isIPv4(cmd.host ?? '') || cmd.host === '0.0.0.0' || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid_team_address')
      if (!!cmd.certificate !== !!cmd.key) throw new Error('certificate_and_key_required')
      const certificate = cmd.certificate || old.certificate
      const key = cmd.key || old.key
      if (certificate && certificate === key) throw new Error('certificate_and_key_required')
      Object.assign(c, { mode: 'server', serverId: old.mode === 'server' ? old.serverId : await this.serverIdentity(),
        host: cmd.host, port, name: display(cmd.name), certificate, key, discoverable: cmd.discoverable === true })
    } else if (cmd.mode === 'client') {
      c.mode = 'client'
      c.endpoint = parseEndpoint(cmd.endpoint ?? '').origin
      c.proof = fingerprint(cmd.proof ?? '')
      if (old.mode === 'client' && c.proof === old.proof && c.endpoint === old.endpoint) {
        c.bindings = old.bindings
        c.grant = old.grant
        c.serverId = old.serverId
      }
      if (cmd.op === 'joinInvite') {
        const name = display(cmd.name), device = display(cmd.device)
        if (old.mode === 'server' && old.proof === c.proof) throw new Error('own_team_invite')
        // Keep the current session intact until the invited server accepts the request.
        // Probe before allocating a credential. The actual RPC checks the pin again.
        if (await contact(c.endpoint) !== c.proof) throw new Error('server_identity_changed')
        if (this.closed) throw new Error('disposed')
        secret = await this.clientSecret(c.proof)
        const out = await contact(c.endpoint, c.proof, secret, { op: 'apply', name, device, source: 'invite' })
        if (this.closed) throw new Error('disposed')
        if (typeof out === 'string' || !out.serverId || (c.serverId && c.serverId !== out.serverId)) throw new Error('server_identity_changed')
        if (!out.identity && !out.requests?.some(r => r.status === 'pending')) throw new Error('invalid_team_response')
        if (old.mode === 'client' && old.proof === c.proof && old.serverId === out.serverId && old.grant === out.identity) {
          c.bindings = old.bindings
        } else c.bindings = []
        c.serverId = out.serverId
        c.grant = out.identity
        joined = { ...out, endpoint: c.endpoint, proof: c.proof, bindings: c.bindings, pending: this.runner.pending() }
      }
    } else if (cmd.mode !== 'local') throw new Error('invalid_mode')
    this.stop()
    try {
      await this.activate(c, cmd.port === undefined, secret)
      await saveState(this.options.file, c)
      this.config = c
      if (joined) this.cache = joined
    } catch (error) {
      this.stop()
      await this.activate(old).catch(() => { this.warning = 'team_start_failed' })
      throw error
    }
    return joined ?? this.snapshot()
  }

  private async serverIdentity(): Promise<string> {
    const path = this.options.file + '.instance'
    const result = await readState(path, () => ({ id: randomUUID() }))
    await saveState(path, result)
    return result.id
  }

  private async remote(cmd: TeamCommand): Promise<TeamView> {
    const c = this.config
    if (c.mode !== 'client' || !this.secret || this.closed || !peerOps.has(cmd.op)) throw new Error('unauthorized')
    const out = await contact(c.endpoint, c.proof, this.secret, cmd)
    if (typeof out === 'string' || this.closed || c !== this.config || !out.serverId || (c.serverId && c.serverId !== out.serverId)) throw new Error('server_identity_changed')
    if (c.grant !== out.identity || c.serverId !== out.serverId) {
      this.cache = undefined
      c.bindings = []
      c.serverId = out.serverId
      c.grant = out.identity
      await saveState(this.options.file, c)
    }
    const view = { ...out, endpoint: c.endpoint, proof: c.proof, bindings: c.bindings, pending: this.runner.pending() }
    this.cache = view
    return view
  }

  private async snapshot(): Promise<TeamView> {
    const c = this.config
    if (c.mode === 'server') {
      const view = this.ledger ? await this.ledger.perform({ op: 'snapshot' }) : {
        mode: c.mode, serverId: c.serverId, online: false, identity: '', members: [], requests: [], tasks: [], bindings: [], pending: 0,
      }
      return { ...view, name: c.name, endpoint: c.endpoint, host: c.host, port: c.port, proof: c.proof, discoverable: !!this.stopPublishing,
        managedCertificate: !c.certificate, certificateExpiresAt: this.certificateExpiresAt, error: this.warning }
    }
    let error = this.warning
    if (c.mode === 'client') {
      try { return await this.remote({ op: 'snapshot' }) }
      catch (e) {
        error = e instanceof Error ? e.message : 'team_offline'
        if (this.cache && (error === 'team_offline' || error === 'team_timeout')) {
          return { ...this.cache, online: false, error, pending: this.runner.pending() }
        }
        this.cache = undefined
      }
    }
    return { mode: c.mode, online: c.mode === 'local', name: c.name, serverId: c.serverId, identity: '', endpoint: c.endpoint,
      proof: c.proof, error, members: [], tasks: [], requests: [], bindings: [], discoverable: false, pending: this.runner.pending() }
  }

  command(cmd: TeamCommand): Promise<TeamView> {
    const result = this.lane.then(() => this.dispatch(cmd))
    this.lane = result.then(() => {}, () => {})
    // Only the loopback DSH panel receives local network information, never team peers.
    return result.then(view => ({ ...view, interfaces: teamInterfaces() }))
  }

  private async dispatch(cmd: TeamCommand): Promise<TeamView> {
    if (this.closed || !cmd || typeof cmd.op !== 'string') throw new Error('invalid_team_request')
    if (cmd.op === 'joinInvite') return this.configure({ ...cmd, mode: 'client' })
    if (cmd.op === 'configure') return this.configure(cmd)
    if (cmd.op === 'snapshot') return this.snapshot()
    if (cmd.op === 'discover') return { ...await this.snapshot(), servers: await discover() }
    if (cmd.op === 'probe') return { ...await this.snapshot(), proof: await contact(cmd.endpoint ?? '') as string }
    if (this.ledger) {
      await this.ledger.perform(cmd)
      return this.snapshot()
    }
    if (this.config.mode !== 'client') throw new Error('team_disabled')
    if (cmd.op === 'bind' || cmd.op === 'unbind' || cmd.op === 'run') {
      const view = await this.remote({ op: 'snapshot' })
      if (!view.identity) throw new Error('unauthorized')
      if (cmd.op === 'run') {
        if (!view.tasks.some(t => t.id === cmd.id && t.version === cmd.version)) throw new Error('conflict')
        await this.runner.start(view, cmd.id!)
        return this.snapshot()
      }
      const space = cmd.space
      if (space !== 'shared' && space !== view.identity) throw new Error('unauthorized')
      const projectKey = cmd.projectKey?.trim()
      if (!projectKey || projectKey.length > 128 || /[\\/:\x00-\x1f]/.test(projectKey) || ['.', '..'].includes(projectKey)) throw new Error('invalid_project')
      const bindings = this.config.bindings.filter(b => b.space !== space || b.projectKey !== projectKey)
      if (cmd.op === 'bind') {
        if (!cmd.workspaceId || !this.options.exists(cmd.workspaceId)) throw new Error('unknown_workspace')
        const binding: TeamBinding = { space, projectKey, workspaceId: cmd.workspaceId, automatic: cmd.automatic === true }
        bindings.push(binding)
      }
      const updated = { ...this.config, bindings }
      await saveState(this.options.file, updated)
      this.config = updated
      return { ...view, bindings }
    }
    if (cmd.op === 'claim') {
      const v = await this.remote({ op: 'snapshot' })
      const task = v.tasks.find(t => t.id === cmd.id)
      if (!task || !v.bindings.some(b => b.space === task.space && b.projectKey === task.projectKey && this.options.exists(b.workspaceId))) throw new Error('binding_required')
    }
    if (['start','progress','freeze'].includes(cmd.op)) throw new Error('runner_only')
    return this.remote(cmd)
  }
}
