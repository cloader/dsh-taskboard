import { createServer, type Server as HttpServer, type RequestListener } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { X509Certificate } from 'node:crypto'
import { createSecureContext } from 'node:tls'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { open, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import type { TeamListenerConfig, TeamTlsFiles } from '../../shared/team.ts'

export type TeamListenerServer = HttpServer | HttpsServer
const PEM_LIMIT = 1024 * 1024
export const defaultTeamListener = (): TeamListenerConfig => ({ host: '127.0.0.1' })
const validPath = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length <= 1024 && !p.includes('\0') && isAbsolute(p)
const loopback = (host: string) => host === '127.0.0.1' || host === '::1'

/** Only explicit numeric addresses, so a DNS or omitted host never silently
 * broadens the bind. Plain HTTP remains confined to the two loopback addresses. */
export function validateTeamListener(host: unknown, tls?: unknown): TeamListenerConfig {
  if (typeof host !== 'string' || host.length > 64 || isIP(host) === 0 || host.includes('%'))
    throw new Error('Team listen address must be an IPv4 or IPv6 address')
  if (tls !== undefined) {
    if (!tls || typeof tls !== 'object' || Array.isArray(tls)) throw new Error('TLS certificate and key required')
    const files = tls as Partial<TeamTlsFiles>
    if (!validPath(files.certPath) || !validPath(files.keyPath)) throw new Error('TLS certificate and private key require absolute local file paths')
    return { host, tls: { certPath: files.certPath, keyPath: files.keyPath } }
  }
  if (!loopback(host)) throw new Error('Team HTTP must listen on loopback; enable HTTPS with a certificate and private key')
  return { host }
}
export function parseTeamListener(body: Record<string, unknown>, current = defaultTeamListener()): TeamListenerConfig {
  if (body.tlsEnabled !== undefined && typeof body.tlsEnabled !== 'boolean') throw new Error('Invalid TLS setting')
  const host = body.bindHost ?? current.host
  const enabled = body.tlsEnabled ?? !!current.tls
  const tls = enabled ? { certPath: body.tlsCertPath ?? current.tls?.certPath, keyPath: body.tlsKeyPath ?? current.tls?.keyPath } : undefined
  return validateTeamListener(host, tls)
}

async function readPem(path: string): Promise<Buffer> {
  const before = await stat(path)
  if (!before.isFile() || before.size <= 0 || before.size > PEM_LIMIT) throw new Error('invalid PEM file')
  const fd = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const st = await fd.stat()
    if (!st.isFile() || st.size <= 0 || st.size > PEM_LIMIT) throw new Error('invalid PEM file')
    // Fixed limit also protects against file growth after fstat.
    const bytes = Buffer.alloc(PEM_LIMIT + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await fd.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length <= 0 || length > PEM_LIMIT) throw new Error('invalid PEM file')
    return bytes.subarray(0, length)
  } finally { await fd.close() }
}

async function tlsMaterial(files: TeamTlsFiles): Promise<{ cert: Buffer; key: Buffer; minVersion: 'TLSv1.2' }> {
  try {
    const [cert, key] = await Promise.all([readPem(files.certPath), readPem(files.keyPath)])
    const material = { cert, key, minVersion: 'TLSv1.2' as const }
    createSecureContext(material) // verify parse and corresponding key before any bind
    return material
  } catch {
    // Never serialize an actual key, PEM data, or full path in error messages.
    throw new Error('TLS certificate or private key is invalid or unreadable')
  }
}
export const preflightTeamListener = async (conf: TeamListenerConfig): Promise<void> => { if (conf.tls) await tlsMaterial(conf.tls) }

const listenerPins = new WeakMap<TeamListenerServer,string>()
export const teamListenerPin = (server?: TeamListenerServer) => server && listenerPins.get(server)
export async function makeTeamListener(conf: TeamListenerConfig, onRequest: RequestListener): Promise<TeamListenerServer> {
  const options = { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 }
  if (!conf.tls) return createServer(options,onRequest)
  const material = await tlsMaterial(conf.tls)
  const server = createHttpsServer({ ...options, ...material }, onRequest)
  listenerPins.set(server, new X509Certificate(material.cert).fingerprint256.replaceAll(':','').toUpperCase())
  return server
}
export async function closeTeamListener(server: TeamListenerServer): Promise<void> {
  // SSE/keepalive requests must not hold a mode or TLS change open.
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
}
