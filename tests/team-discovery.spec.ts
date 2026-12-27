import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { advertise, discover } from '../src/host/team-discovery.ts'

const address = '192.168.10.5'
const server = { name: '研发.团队', serverId: 'A-1', endpoint: 'https://' + address + ':4567', proof: 'AB'.repeat(32) }
const sockets: Socket[] = []

class Socket extends EventEmitter {
  sent: Buffer[] = []
  close = vi.fn()
  bind(port: number, ready: () => void) {
    expect(port).toBe(5353)
    ready()
  }
  addMembership() {}
  setMulticastTTL() {}
  setMulticastInterface() {}
  send(packet: Buffer, port: number, group: string, callback: () => void) {
    expect([port, group]).toEqual([5353, '224.0.0.251'])
    this.sent.push(packet)
    callback()
  }
  receive(packet: Buffer, source = address) {
    this.emit('message', packet, { address: source, port: 5353 })
  }
}

vi.mock('node:os', () => ({ networkInterfaces: () => ({ en0: [
  { family: 'IPv4', address, cidr: address + '/24', internal: false },
] }) }))
vi.mock('node:dgram', () => ({ createSocket: () => {
  const socket = new Socket()
  sockets.push(socket)
  return socket
} }))

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  sockets.length = 0
})

it('publishes only public fields, answers PTR, and releases once per instance', async () => {
  const privateState = { ...server, token: 'secret', task: 'confidential' }
  const stop = await advertise(privateState)
  const second = { ...server, serverId: 'B-2' }
  const stopSecond = await advertise(second)
  const searches = Promise.all([discover(), discover()])
  await vi.advanceTimersByTimeAsync(150)
  expect(sockets).toHaveLength(3)
  const client = sockets[2]!
  for (const socket of sockets.slice(0, 2)) {
    socket.receive(client.sent[0]!)
    expect(socket.sent).toHaveLength(2)
    const answer = socket.sent[1]!
    expect(answer.toString()).not.toMatch(/secret|confidential/)
    expect(answer.readUInt16BE(6)).toEqual(1)
    expect(answer.readUInt16BE(10)).toEqual(3)
    client.receive(answer)
    client.receive(answer)
  }
  await vi.advanceTimersByTimeAsync(850)
  const [first, concurrent] = await searches
  expect(first).toEqual([server, second])
  expect(concurrent).toEqual(first)
  expect(client.close).toHaveBeenCalledOnce()
  stop()
  stop()
  stopSecond()
  await vi.advanceTimersByTimeAsync(0)
  for (const socket of sockets.slice(0, 2)) {
    expect(socket.close).toHaveBeenCalledOnce()
    expect(socket.sent.at(-1)!.readUInt32BE(client.sent[0]!.length)).toBe(0)
  }
})

it('ignores incomplete records, pointer cycles, unrelated senders and withdrawn services', async () => {
  const stop = await advertise(server)
  const search = discover()
  await vi.advanceTimersByTimeAsync(0)
  const answer = sockets[0]!.sent[0]!
  const client = sockets[1]!
  for (let i = 0; i < answer.length; i++) client.receive(answer.subarray(0, i))
  const cycle = Buffer.from(answer)
  cycle.writeUInt16BE(0xc00c, 12)
  client.receive(cycle)
  client.receive(Buffer.concat([answer, Buffer.alloc(1)]))
  client.receive(answer, '192.168.11.7')
  await vi.advanceTimersByTimeAsync(1000)
  expect(await search).toEqual([])
  const next = discover()
  await vi.advanceTimersByTimeAsync(0)
  sockets[2]!.receive(answer)
  stop()
  sockets[2]!.receive(sockets[0]!.sent.at(-1)!)
  await vi.advanceTimersByTimeAsync(1000)
  expect(await next).toEqual([])
})

it('rejects nonlocal addresses and credentials before opening a socket', async () => {
  for (const endpoint of ['https://192.168.10.6:4567', server.endpoint + '?token=secret',
    'https://user@' + address + ':4567', 'http://' + address + ':4567']) {
    await expect(advertise({ ...server, endpoint })).rejects.toThrow()
  }
  await expect(advertise({ ...server, name: '界'.repeat(100) })).rejects.toThrow()
  expect(sockets).toEqual([])
})
