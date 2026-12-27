/** A dedicated TLS port. Only this small RPC is reachable from a peer. */
import { createServer, type Server } from 'node:https'
import { connect } from 'node:tls'
import { isIPv4 } from 'node:net'
import type { IncomingMessage } from 'node:http'
import { TEAM_REQUEST_MAX_BYTES, type TeamCommand, type TeamView } from '../shared/team.ts'

export const MAX_WIRE = 8 * 1024 * 1024
const RPC = '/team/v1'

export function fingerprint(raw: string): string {
  const pin = raw.replaceAll(':', '').toUpperCase()
  if (!/^[A-F0-9]{64}$/.test(pin)) throw new Error('invalid_server_fingerprint')
  return pin
}

export function parseEndpoint(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.hash || url.search || !isIPv4(url.hostname) || url.hostname === '0.0.0.0') {
    throw new Error('expected_https_ipv4_endpoint')
  }
  return url
}

async function parseCommand(req: IncomingMessage): Promise<TeamCommand> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > TEAM_REQUEST_MAX_BYTES) throw new Error('request_too_large')
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.op !== 'string') throw new Error('invalid_command')
  return body
}

export async function serveTeam(
  host: string, port: number, cert: Buffer, key: Buffer,
  handle: (secret: string, command: TeamCommand) => Promise<TeamView>,
): Promise<Server> {
  // Limit unauthenticated queue pressure before reading any JSON.
  const clients = new Map<string, { since: number; count: number }>()
  const server = createServer({ cert, key, minVersion: 'TLSv1.3', requestTimeout: 10000, headersTimeout: 6000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json')
    try {
      const ip = req.socket.remoteAddress ?? ''
      const now = Date.now()
      if (clients.size > 512) for (const [addr, bucket] of clients) if (now - bucket.since > 60000) clients.delete(addr)
      if (!clients.has(ip) && clients.size > 512) throw new Error('busy')
      const bucket = clients.get(ip)
      if (!bucket || now - bucket.since > 60000) clients.set(ip, { since: now, count: 1 })
      else if (++bucket.count > 600) throw new Error('busy')
      if (req.method !== 'POST' || req.url !== RPC || req.headers.origin || req.headers['content-type'] !== 'application/json') throw new Error('invalid_request')
      const auth = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')
      if (!auth) throw new Error('unauthorized')
      const view = await handle(auth[1]!, await parseCommand(req))
      const payload = JSON.stringify({ value: view })
      if (Buffer.byteLength(payload) > MAX_WIRE) throw new Error('board_too_large')
      res.setHeader('content-length', Buffer.byteLength(payload))
      res.end(payload)
    } catch (error) {
      const message = error instanceof Error && /^[a-z_]{1,80}$/.test(error.message) ? error.message : 'invalid_team_request'
      res.statusCode = message === 'unauthorized' ? 403 : 400
      const payload = JSON.stringify({ error: message })
      res.setHeader('content-length', Buffer.byteLength(payload))
      res.end(payload)
    }
  })
  server.maxConnections = 64
  server.setTimeout(12000, socket => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.off('error', reject); resolve() })
  })
  return server
}

/** Connect first and compare the exact leaf certificate before writing a single credential byte. */
export function contact(endpoint: string, pin?: string, secret?: string, cmd?: TeamCommand): Promise<TeamView | string> {
  const url = parseEndpoint(endpoint)
  const expected = pin === undefined ? undefined : fingerprint(pin)
  if (expected !== undefined && (!secret || !/^[a-f0-9]{64}$/.test(secret) || !cmd)) return Promise.reject(new Error('unauthorized'))
  return new Promise((resolve, reject) => {
    const socket = connect({ host: url.hostname, port: Number(url.port || 443), minVersion: 'TLSv1.3', rejectUnauthorized: false })
    const timer = setTimeout(() => fail('team_timeout'), 8000)
    const chunks: Buffer[] = []
    let size = 0
    function fail(message: string): void { socket.destroy(); clearTimeout(timer); reject(new Error(message)) }
    socket.once('error', () => fail('team_offline'))
    socket.once('close', () => { clearTimeout(timer); reject(new Error('team_offline')) })
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate()
      if (!peer?.fingerprint256) return fail('server_identity_changed')
      let actual: string
      try { actual = fingerprint(peer.fingerprint256) } catch { return fail('server_identity_changed') }
      const validFrom = Date.parse(peer.valid_from), validTo = Date.parse(peer.valid_to)
      if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || validTo <= Date.now() || validFrom > Date.now()) return fail('certificate_expired')
      if (expected === undefined) { resolve(actual); socket.destroy(); return }
      if (actual !== expected || !secret || !/^[a-f0-9]{64}$/.test(secret) || !cmd) return fail('server_identity_changed')
      const json = JSON.stringify(cmd)
      const crlf = String.fromCharCode(13, 10)
      socket.write(['POST ' + RPC + ' HTTP/1.1', 'Host: ' + url.host, 'Content-Type: application/json', 'Connection: close', 'Authorization: Bearer ' + secret, 'Content-Length: ' + Buffer.byteLength(json), '', json].join(crlf))
    })
    socket.on('data', (part: Buffer) => {
      size += part.length
      if (size > MAX_WIRE + 16384) return fail('team_response_too_large')
      chunks.push(part)
    })
    socket.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const index = raw.indexOf(String.fromCharCode(13, 10, 13, 10))
        if (index < 0) throw new Error()
        const message = JSON.parse(raw.slice(index + 4))
        if (message.error) return fail(/^[a-z_]{1,80}$/.test(message.error) ? message.error : 'team_error')
        if (!raw.startsWith('HTTP/1.1 200 ') || message.value?.mode !== 'client' || !Array.isArray(message.value.tasks)) throw new Error()
        resolve(message.value)
      } catch { fail('invalid_team_response') }
    })
  })
}
