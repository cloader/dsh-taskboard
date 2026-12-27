import { createSocket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { BlockList } from 'node:net'

import type { TeamEndpoint } from '../shared/team.ts'
export type { TeamEndpoint } from '../shared/team.ts'

const group = '224.0.0.251'
const port = 5353
const service = '_dsh-taskboard._tcp.local'
const PTR = 12, TXT = 16, SRV = 33, A = 1, ANY = 255

function word(n: number) {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n)
  return b
}

function strings(values: string[]) {
  return Buffer.concat(values.flatMap(value => {
    const bytes = Buffer.from(value)
    if (bytes.length > 255) throw new Error('DNS string too long')
    return [Buffer.from([bytes.length]), bytes]
  }))
}

function domain(name: string) {
  return strings([...name.split('.'), ''])
}

const query = Buffer.concat([word(0), word(0), word(1), Buffer.alloc(6), domain(service), word(PTR), word(1)])

function valid({ serverId, name, proof }: TeamEndpoint) {
  return /^[a-zA-Z0-9_-]{1,63}$/.test(serverId) && /^[A-F0-9]{64}$/.test(proof)
    && !!name.trim() && !/[\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name) <= 250
}

function response(info: TeamEndpoint, address: string, tcpPort: number, ttl: number) {
  const instance = info.serverId + '.' + service
  const host = info.serverId + '.local'
  function record(owner: string, type: number, data: Buffer) {
    return Buffer.concat([domain(owner), word(type), word(type === PTR ? 1 : 0x8001),
      word(0), word(ttl), word(data.length), data])
  }
  // Only these public TXT fields cross the network, even if the caller supplied more.
  return Buffer.concat([word(0), word(0x8400), word(0), word(1), word(0), word(3),
    record(service, PTR, domain(instance)),
    record(instance, SRV, Buffer.concat([Buffer.alloc(4), word(tcpPort), domain(host)])),
    record(instance, TXT, strings(['name=' + info.name, 'proof=' + info.proof, 'id=' + info.serverId])),
    record(host, A, Buffer.from(address.split('.').map(Number)))])
}

// Parse a complete datagram atomically. Compression may point outside RDATA,
// but the encoded name itself must fit inside the current record.
function parse(packet: Buffer, source: string) {
  let pos = 12
  function name(end = packet.length) {
    let cursor = pos, resume = 0, length = 0, hops = 0
    const labels: string[] = []
    while (cursor < end) {
      const size = packet[cursor++]!
      if (!size) {
        pos = resume || cursor
        return labels.join('.').toLowerCase()
      }
      if (size >= 192 && cursor < end) {
        const target = ((size & 63) << 8) | packet[cursor++]!
        if (target >= cursor - 2 || ++hops > 16) break
        resume ||= cursor
        end = packet.length
        cursor = target
        continue
      }
      length += size + 1
      if (size > 63 || length > 254 || cursor + size > end) break
      const label = packet.toString('utf8', cursor, cursor + size)
      if (label.includes('.')) break
      labels.push(label)
      cursor += size
    }
    throw new Error('Invalid DNS name')
  }
  try {
    if (packet.length < 12 || packet.length > 9000) return
    const flags = packet.readUInt16BE(2)
    if (flags & 0x7a0f) return
    let browse = false
    for (let i = 0; i < packet.readUInt16BE(4); i++) {
      const owner = name()
      const type = packet.readUInt16BE(pos)
      const family = packet.readUInt16BE(pos + 2) & 0x7fff
      pos += 4
      if (owner === service && [PTR, ANY].includes(type) && [1, ANY].includes(family)) browse = true
    }
    if (!(flags & 0x8000)) return browse

    const instances = new Map<string, boolean>()
    const ports = new Map<string, number>()
    const fields = new Map<string, Map<string, string>>()
    const hosts = new Set<string>()
    const count = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10)
    for (let i = 0; i < count; i++) {
      const owner = name()
      const type = packet.readUInt16BE(pos)
      const family = packet.readUInt16BE(pos + 2) & 0x7fff
      const live = packet.readUInt32BE(pos + 4) > 0
      const end = pos + 10 + packet.readUInt16BE(pos + 8)
      pos += 10
      if (end > packet.length) return
      if (family === 1 && type === PTR && owner === service) {
        const instance = name(end)
        if (pos !== end) return
        instances.set(instance, live)
      } else if (family === 1 && live && owner.endsWith('.' + service)) {
        if (type === SRV && end - pos >= 7) {
          const tcpPort = packet.readUInt16BE(pos + 4)
          pos += 6
          if (name(end) === owner.split('.')[0] + '.local' && pos === end) ports.set(owner, tcpPort)
        } else if (type === TXT) {
          const values = new Map<string, string>()
          while (pos < end) {
            const next = pos + 1 + packet[pos]!
            if (next > end) return
            const text = packet.toString('utf8', pos + 1, next)
            const separator = text.indexOf('=')
            if (separator > 0) values.set(text.slice(0, separator), text.slice(separator + 1))
            pos = next
          }
          fields.set(owner, values)
        }
      } else if (family === 1 && live && type === A && end - pos === 4
        && packet.subarray(pos, end).join('.') === source) hosts.add(owner)
      pos = end
    }
    if (pos !== packet.length) return
    const results = new Map<string, TeamEndpoint | null>()
    for (const [instance, live] of instances) {
      const id = instance.split('.')[0]!
      if (instance !== id + '.' + service) continue
      if (!live) {
        results.set(id, null)
        continue
      }
      const tcpPort = ports.get(instance)
      const values = fields.get(instance)
      if (!tcpPort || !values || !hosts.has(id + '.local')) continue
      const info = { serverId: values.get('id') ?? '', name: values.get('name') ?? '',
        proof: values.get('proof') ?? '', endpoint: 'https://' + source + ':' + tcpPort }
      if (valid(info) && info.serverId.toLowerCase() === id) results.set(id, info)
    }
    return results
  } catch {
    return // Ignore malformed, truncated or unrelated packets.
  }
}

function interfaces() {
  return Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
    .filter(entry => entry.family === 'IPv4' && !entry.internal)
}

async function open(links: ReturnType<typeof interfaces>, message: (packet: Buffer, source: string) => void) {
  const socket = createSocket({ type: 'udp4', reuseAddr: true })
  let closed = false
  function close() {
    if (closed) return
    closed = true
    socket.close()
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.bind(port, () => {
        socket.off('error', reject)
        resolve()
      })
    })
    socket.on('error', close)
    socket.setMulticastTTL(1)
    const local = new BlockList()
    const active = new Set<string>()
    for (const { address, cidr } of links) {
      if (!cidr) continue
      try {
        socket.addMembership(group, address)
        local.addSubnet(address, Number(cidr.split('/')[1]))
        active.add(address)
      } catch { /* Some virtual interfaces lack multicast. */ }
    }
    if (!active.size) throw new Error('No multicast interface')
    socket.on('message', (packet, peer) => {
      if (!closed && peer.port === port && local.check(peer.address)) message(packet, peer.address)
    })
    // dgram defers send through a lookup even for literals. Finish each send
    // before switching IP_MULTICAST_IF on this socket.
    async function send(packet: Buffer, address: string) {
      if (closed || !active.has(address)) return
      try {
        socket.setMulticastInterface(address)
        await new Promise<void>(resolve => socket.send(packet, port, group, () => resolve()))
      } catch { /* The interface may have gone offline. */ }
    }
    return { close, send }
  } catch (error) {
    close()
    throw error
  }
}

export async function advertise(info: TeamEndpoint): Promise<() => void> {
  const url = new URL(info.endpoint)
  const links = interfaces().filter(link => url.hostname === '0.0.0.0' || url.hostname === link.address)
  const origin = 'https://' + url.hostname + ':' + (url.port || 443)
  if (!valid(info) || !links.length || url.port === '0'
    || ![origin, origin + '/', url.origin, url.origin + '/'].includes(info.endpoint) || url.protocol !== 'https:') {
    throw new Error('Invalid local team endpoint')
  }
  const tcpPort = Number(url.port || 443)
  const replies = links.map(({ address }) => ({ address, answer: response(info, address, tcpPort, 120),
    goodbye: response(info, address, tcpPort, 0) }))
  let last = 0
  let active = true
  async function announce(goodbye = false) {
    last = Date.now()
    for (const reply of replies) {
      if (!active && !goodbye) return
      await channel.send(goodbye ? reply.goodbye : reply.answer, reply.address)
    }
  }
  const channel = await open(links, (packet, source) => {
    if (active && Date.now() - last >= 100 && parse(packet, source) === true) void announce()
  })
  await announce()
  return () => {
    if (!active) return
    active = false
    void announce(true).finally(channel.close)
  }
}

async function browse() {
  const links = interfaces()
  const found = new Map<string, TeamEndpoint>()
  if (!links.length) return []
  const channel = await open(links, (packet, source) => {
    const entries = parse(packet, source)
    if (!entries || entries === true) return
    for (const [id, candidate] of entries) {
      if (!candidate) found.delete(id)
      else if (found.size < 128) found.set(id, candidate)
    }
  })
  try {
    for (const link of links) await channel.send(query, link.address)
    await new Promise(resolve => setTimeout(resolve, 350))
    for (const link of links) await channel.send(query, link.address)
    await new Promise(resolve => setTimeout(resolve, 650))
    return [...found.values()]
  } finally {
    channel.close()
  }
}

let pending: Promise<TeamEndpoint[]> | undefined
export async function discover(): Promise<TeamEndpoint[]> {
  pending ??= browse().finally(() => { pending = undefined })
  return (await pending).map(candidate => ({ ...candidate }))
}
