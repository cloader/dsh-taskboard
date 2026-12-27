// Adapted from PR #136's exact-leaf fingerprint handshake. No credential is
// released until an explicit user-verified pin matches; normal CA mode is unchanged.
import { connect, type TLSSocket } from 'node:tls'
import { Agent, request } from 'node:https'
import { Readable } from 'node:stream'

export function normalizePin(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Invalid certificate fingerprint')
  const value = raw.replaceAll(':','').trim().toUpperCase()
  if (!/^[A-F0-9]{64}$/.test(value)) throw new Error('Invalid certificate fingerprint')
  return value
}
function certificateProof(socket: TLSSocket): string {
  const peer = socket.getPeerCertificate()
  const start = Date.parse(peer.valid_from), end = Date.parse(peer.valid_to)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > Date.now() || end <= Date.now()) throw new Error('Team certificate expired or invalid')
  return normalizePin(peer.fingerprint256)
}
function verifiedSocket(url: URL, pin: string | undefined, signal: AbortSignal, callback: (err: Error | null, socket?: TLSSocket, proof?: string) => void) {
  const host = url.hostname.replace(/^\[|\]$/g,'')
  const socket = connect({ host, port: Number(url.port || 443), ...(/^[\d.]+$|:/.test(host) ? {} : { servername: host }), minVersion: 'TLSv1.2', rejectUnauthorized: false })
  let done = false
  const complete = (err: Error | null, proof?: string) => {
    if (done) return
    done = true; clearTimeout(timer); signal.removeEventListener('abort', abort)
    socket.removeListener('error', fail)
    if (err) { socket.destroy(); callback(err) } else callback(null, socket, proof)
  }
  const fail = () => complete(new Error('Team TLS connection unavailable'))
  const abort = () => complete(new Error('Team TLS connection aborted'))
  const timer = setTimeout(fail, 5000)
  socket.once('error',fail)
  socket.once('secureConnect', () => {
    try {
      const proof = certificateProof(socket)
      if (pin !== undefined && pin !== proof) throw new Error('Team certificate fingerprint changed; verify with Leader')
      complete(null,proof)
    } catch (err) { complete(err as Error) }
  })
  if (signal.aborted) abort(); else signal.addEventListener('abort',abort,{once:true})
}
export async function probeTeamPin(raw: string): Promise<string> {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('HTTPS endpoint required for pairing')
  return new Promise((resolve,reject) => verifiedSocket(url,undefined,AbortSignal.timeout(5000),(err,socket,proof) => {
    if (err) reject(err); else { socket!.destroy(); resolve(proof!) }
  }))
}
export async function teamFetch(raw: string, init: RequestInit, fingerprint?: string): Promise<Response> {
  if (!fingerprint) return fetch(raw, init)
  const url = new URL(raw)
  if (url.protocol !== 'https:') throw new Error('Pinned connection requires HTTPS')
  const pin = normalizePin(fingerprint)
  const signal = init.signal ?? AbortSignal.timeout(5000)
  return new Promise((resolve,reject) => {
    const agent = new Agent({keepAlive:false,maxSockets:1})
    // createConnection MUST return undefined: the HTTP client cannot write
    // buffered headers until the callback supplies an authenticated socket.
    agent.createConnection = ((_opts: unknown, callback: (error: Error | null, socket?: TLSSocket) => void) => {
      verifiedSocket(url,pin,signal,callback)
      return undefined
    }) as typeof agent.createConnection
    const req = request(url,{method:init.method,headers:Object.fromEntries(new Headers(init.headers).entries()),agent,signal},res => {
      const headers = new Headers()
      for (const [k,v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k,Array.isArray(v)?v.join(', '):v)
      res.once('close',()=>agent.destroy())
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {res.destroy();reject(new Error('Team redirects forbidden'));return}
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>,{status:res.statusCode ?? 502,headers}))
    })
    req.once('error',err=>{agent.destroy();reject(err)})
    req.end(typeof init.body === 'string' ? init.body : undefined)
  })
}
