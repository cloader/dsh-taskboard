import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { serveTeam, contact } from '../src/host/team-wire.ts'
import { TeamLedger } from '../src/host/team-ledger.ts'
import { TeamService } from '../src/host/team-service.ts'
import { TaskStore } from '../src/host/store.ts'
import type { CredentialRecord } from '../src/host/jira-credentials.ts'
import type { TeamCommand, TeamView } from '../src/shared/team.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

it('isolates approved peers and serializes competing claims over the TLS listener', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-tls-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=team-test', '-days', '1', '-out', cert, '-keyout', key], { stdio: 'ignore' })
  const board = new TeamLedger(join(dir, 'board.json'), 'team-test')
  let requests = 0
  const server = await serveTeam('127.0.0.1', 0, await readFile(cert), await readFile(key), (secret, cmd) => {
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
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=team-host', '-days', '1', '-out', certificate, '-keyout', key], { stdio: 'ignore' })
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
  const { endpoint, proof } = await leader.command({ op: 'configure', mode: 'server', name: 'Team', host: '127.0.0.1', port, certificate, key })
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
