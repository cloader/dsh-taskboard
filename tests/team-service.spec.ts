import { X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { generate } from 'selfsigned'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { serveTeam, contact } from '../src/host/team-wire.ts'
import { TeamLedger } from '../src/host/team-ledger.ts'
import { TeamService } from '../src/host/team-service.ts'
import { managedCertificate, teamInterfaces } from '../src/host/team-setup.ts'
import { TaskStore } from '../src/host/store.ts'
import type { CredentialRecord } from '../src/host/jira-credentials.ts'
import type { TeamCommand, TeamView } from '../src/shared/team.ts'
import { formatTeamInvite, parseTeamInvite } from '../src/shared/team-invite.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

it('prefers physical LAN adapters and excludes loopback, IPv6, duplicate and link-local addresses', () => {
  const link = (address: string, internal = false) => ({
    address, family: 'IPv4' as const, internal, netmask: '', mac: '', cidr: null,
  })
  expect(teamInterfaces(() => ({
    VirtualBox: [link('172.16.1.1')], WAN: [link('203.0.113.1')],
    skipped: [link('10.0.0.1', true), link('127.0.0.1'), link('169.254.1.2'), { ...link('::1'), family: 'IPv6', scopeid: 0 }],
    WiFi: [link('192.168.1.3'), link('192.168.1.3')],
  }))).toEqual([
    { name: 'WiFi', address: '192.168.1.3', private: true },
    { name: 'VirtualBox', address: '172.16.1.1', private: true },
    { name: 'WAN', address: '203.0.113.1', private: false },
  ])
  expect(teamInterfaces(() => { throw new Error('unavailable') })).toEqual([])
})

it('creates a pinned HTTPS team without paths or port, reuses its identity and keeps private material local', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-auto-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'team.json')
  const build = (path = file) => {
    const service = new TeamService({ file: path, store: new TaskStore({ file: join(dir, 'local.json') }),
      credentials: () => undefined, exists: () => false, run: async () => { throw new Error('unused') } })
    cleanup.push(async () => service.dispose())
    return service
  }
  const leader = build()
  await leader.start()
  const setup = { op: 'configure', mode: 'server', host: '127.0.0.1', name: 'LAN' }
  await expect(leader.command({ ...setup, key: 'only-key' })).rejects.toThrow('certificate_and_key_required')
  const first = await leader.command(setup)
  expect(first).toMatchObject({ online: true, managedCertificate: true, identity: 'leader' })
  expect(first.port).toBeGreaterThanOrEqual(8443)
  expect(first.port).toBeLessThanOrEqual(8453)
  expect(first.certificateExpiresAt).toBeGreaterThan(Date.now())
  expect(await contact(first.endpoint)).toBe(first.proof)
  const neighbor = build(join(dir, 'other.json'))
  await neighbor.start()
  await expect(neighbor.command({ ...setup, port: first.port })).rejects.toThrow('team_port_in_use')
  const other = await neighbor.command(setup)
  expect(other.port).toBeGreaterThan(first.port!)
  expect(other.proof).not.toBe(first.proof)
  expect(await contact(other.endpoint)).toBe(other.proof)
  expect(JSON.stringify(first)).not.toContain('PRIVATE KEY')
  expect(await readFile(file, 'utf8')).not.toContain('PRIVATE KEY')
  const [cert] = await managedCertificate(file + '.tls', '192.168.1.2')
  const leaf = new X509Certificate(cert)
  expect(leaf.checkIP('127.0.0.1')).toBe('127.0.0.1')
  expect(leaf.verify(leaf.publicKey)).toBe(true)
  if (process.platform !== 'win32') expect((await stat(file + '.tls')).mode & 0o777).toBe(0o600)
  const peer = await contact(first.endpoint, first.proof, 'a'.repeat(64), { op: 'snapshot' })
  expect(peer).not.toHaveProperty('interfaces')
  expect(peer).not.toHaveProperty('key')
  const renamed = await leader.command({ ...setup, port: first.port, name: 'Renamed' })
  expect(renamed.proof).toBe(first.proof)
  leader.dispose()
  const restarted = build()
  await restarted.start()
  expect(await restarted.command({ op: 'snapshot' })).toMatchObject({
    online: true, proof: first.proof, serverId: first.serverId, endpoint: first.endpoint,
  })
  expect(await contact(first.endpoint)).toBe(first.proof)
})

it('applies by invitation only after pin verification and keeps the active team on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-invite-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const secrets = new Map<string, CredentialRecord>()
  const build = (file: string) => {
    const service = new TeamService({
      file: join(dir, file), store: new TaskStore({ file: join(dir, file + '.local') }),
      credentials: () => ({ modifyRecord: async (key, mutate) => {
        const value = await mutate(secrets.get(key))
        if (value) secrets.set(key, value)
        return value
      } }),
      exists: () => true, run: async () => { throw new Error('unused') },
    })
    cleanup.push(async () => service.dispose())
    return service
  }
  const leader = build('leader'), client = build('client')
  await leader.start()
  await client.start()
  const team = await leader.command({ op: 'configure', mode: 'server', host: '127.0.0.1', name: 'Team' })
  const parsed = parseTeamInvite(formatTeamInvite(team))
  if ('error' in parsed) throw new Error(parsed.error)
  const cmd = { op: 'joinInvite', endpoint: parsed.endpoint, proof: parsed.proof, name: 'Member', device: 'Laptop' }
  const wrong = { ...cmd, proof: '0'.repeat(64) }
  await expect(leader.command(cmd)).rejects.toThrow('own_team_invite')
  await expect(client.command(wrong)).rejects.toThrow('server_identity_changed')
  expect(secrets.size).toBe(0)
  expect((await client.command({ op: 'snapshot' })).mode).toBe('local')
  expect((await leader.command({ op: 'snapshot' })).requests).toHaveLength(0)
  const pending = await client.command(cmd)
  expect(pending.requests).toMatchObject([{ status: 'pending', source: 'invite', name: cmd.name, device: cmd.device }])
  expect(pending.requests[0]!.pairingCode).toBeTruthy()
  expect((await client.command(cmd)).requests).toEqual(pending.requests)
  const leaderView = await leader.command({ op: 'snapshot' })
  expect(leaderView.requests).toEqual(pending.requests)
  await leader.command({ op: 'approve', id: pending.requests[0]!.id })
  const approved = await client.command({ op: 'snapshot' })
  expect(approved.identity).toBeTruthy()
  await client.command({ op: 'bind', space: 'shared', projectKey: 'P', workspaceId: 'local' })
  await expect(client.command(wrong)).rejects.toThrow('server_identity_changed')
  for (const action of [{ op: 'snapshot' }, cmd]) {
    expect(await client.command(action)).toMatchObject({
      identity: approved.identity, online: true, proof: team.proof, bindings: [{ workspaceId: 'local' }],
    })
  }
  expect((await leader.command({ op: 'snapshot' })).requests).toHaveLength(1)
})

it('isolates approved peers and serializes competing claims over the TLS listener', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-tls-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const [cert, key] = await managedCertificate(join(dir, 'team.tls'), '127.0.0.1')
  const board = new TeamLedger(join(dir, 'board.json'), 'team-test')
  let requests = 0
  const server = await serveTeam('127.0.0.1', 0, cert, key, (secret, cmd) => {
    requests++
    return board.perform(cmd, secret)
  })
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test listener')
  const endpoint = 'https://127.0.0.1:' + address.port
  const pin = await contact(endpoint) as string
  const a = 'a'.repeat(64), b = 'b'.repeat(64)
  await expect(contact(endpoint, pin, 'invalid\r\nX: bad', { op: 'snapshot' })).rejects.toThrow('unauthorized')
  expect(requests).toBe(0)
  const send = (secret: string, cmd: TeamCommand) => contact(endpoint, pin, secret, cmd) as Promise<TeamView>
  await expect(contact(endpoint, '0'.repeat(64), a, { op: 'snapshot' })).rejects.toThrow('server_identity_changed')
  expect(requests).toBe(0)
  const first = await send(a, { op: 'apply', name: 'A', device: 'A' })
  const second = await send(b, { op: 'apply', name: 'B', device: 'B' })
  expect(first.identity).toBe('')
  expect(first.tasks).toEqual([])
  await expect(send(a, { op: 'approve', id: second.requests[0]!.id })).rejects.toThrow('unauthorized')
  await board.perform({ op: 'approve', id: first.requests[0]!.id })
  await board.perform({ op: 'approve', id: second.requests[0]!.id })
  const aa = await send(a, { op: 'snapshot' })
  await board.perform({ op: 'publish', space: aa.identity, projectKey: 'p', title: 'Private' })
  await board.perform({ op: 'publish', space: 'shared', projectKey: 'p', title: 'Shared' })
  const bb = await send(b, { op: 'snapshot' })
  expect(bb.tasks.map(t => t.title)).toEqual(['Shared'])
  const shared = bb.tasks[0]!
  const cmd = { op: 'claim', id: shared.id, version: shared.version }
  const claims = await Promise.allSettled([send(a, cmd), send(b, cmd)])
  expect(claims.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  await board.perform({ op: 'revoke', id: aa.identity })
  expect(await send(a, { op: 'snapshot' })).toMatchObject({ identity: '', tasks: [] })
  await expect(send(a, cmd)).rejects.toThrow('unauthorized')
}, 20_000)

it('runs the configured Server and Client through binding and delivery, preserving enrollment across restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-host-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const key = join(dir, 'key.pem'), certificate = join(dir, 'cert.pem')
  const pair = await generate([{ name: 'commonName', value: 'team-host' }], { algorithm: 'sha256' })
  await Promise.all([writeFile(certificate, pair.cert), writeFile(key, pair.private)])
  const tmp = createServer()
  await new Promise<void>(resolve => tmp.listen(0, '127.0.0.1', resolve))
  const port = (tmp.address() as { port: number }).port
  await new Promise<void>(resolve => tmp.close(() => resolve()))
  const secrets = new Map<string, CredentialRecord>()
  const credentials = () => ({
    modifyRecord: async (name: string, mutate: (value: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) => {
      const value = await mutate(secrets.get(name))
      if (value) secrets.set(name, value)
      return value
    },
  })
  const build = (name: string) => {
    const store = new TaskStore({file: join(dir, name + '-local.json')})
    const service = new TeamService({ file: join(dir, name + '.json'), store, credentials, exists: id => id === 'local-project',
      run: async id => {
        await store.mutate('execution-recorded', ledger => {
          const task = ledger.tasks.find(t => t.id === id)!
          task.executions.push({ id: 'native-run', trigger: 'manual', outcome: 'succeeded', startedAt: 1, endedAt: 2,
            report: { summary: 'Verified', changedFiles: [], checks: ['Passed'], artifacts: [], risk: '' } })
          return [task]
        })
        return { ok: true, executionId: 'native-run' }
      },
    })
    cleanup.push(async () => { service.dispose() })
    return service
  }
  const leader = build('leader'), member = build('member')
  await leader.start(); await member.start()
  const config = { op: 'configure', mode: 'server', name: 'Team', host: '127.0.0.1', port }
  const { endpoint, proof } = await leader.command({ ...config, certificate, key })
  expect(await leader.command(config)).toMatchObject({ proof, managedCertificate: false })
  await member.command({ op: 'configure', mode: 'client', endpoint, proof })
  const pending = await member.command({ op: 'apply', name: 'Member', device: 'Laptop' })
  const application = pending.requests[0]!
  await leader.command({ op: 'approve', id: application.id })
  const joined = await member.command({ op: 'snapshot' })
  expect(joined.identity).not.toBe('')
  const published = await leader.command({ op: 'publish', space: joined.identity, projectKey: 'P', title: 'Implement' })
  const task = published.tasks[0]!
  await expect(member.command({ op: 'claim', id: task.id, version: task.version })).rejects.toThrow('binding_required')
  await member.command({ op: 'bind', space: joined.identity, projectKey: 'P', workspaceId: 'local-project' })
  await member.command({ op: 'run', id: task.id, version: task.version })
  await expect.poll(async () => (await leader.command({ op: 'snapshot' })).tasks[0]?.status, { timeout: 12000 }).toBe('in_review')
  const waiting = (await leader.command({op: 'snapshot'})).tasks[0]!
  expect(waiting.runs[0]?.report).toContain('Verified')
  await member.command({op: 'comment', id: task.id, version: waiting.version, text: 'Review notes'})
  const reviewed = (await leader.command({op:'snapshot'})).tasks[0]!
  expect(reviewed.comments.join(' ')).toContain('Review notes')
  const accepted = await leader.command({op:'accept', id:task.id, version:reviewed.version})
  expect(accepted.tasks[0]?.status).toBe('done')
  member.dispose()
  const restarted = build('member')
  await restarted.start()
  expect(await restarted.command({op:'snapshot'})).toMatchObject({identity: joined.identity, bindings: [{workspaceId:'local-project'}]})
  await leader.command({op:'revoke', id:joined.identity})
  expect(await restarted.command({op:'snapshot'})).toMatchObject({identity:'', bindings:[], tasks:[]})
}, 20_000)
