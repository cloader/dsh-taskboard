import type { IncomingMessage, ServerResponse } from 'node:http'

/** Internal credentials are only retained as a digest, never streamed. */
export interface TeamEventBinding { serverId: string; memberId: string; deviceId: string; tokenHash: string }
export interface TeamEventSource {
  authorizeEvent(token: string, deviceId: unknown): Promise<{ binding: TeamEventBinding; stamp: string }>
  eventStamps(bindings: TeamEventBinding[]): Promise<Array<string | undefined>>
  watchEventChanges(wake: () => void): () => void
}
type Subscriber = { binding: TeamEventBinding; stamp: string; response: ServerResponse }
const packet = (event: 'ready' | 'change' | 'revoked') => 'event: ' + event + '\ndata: {}\n\n'

/** Authenticated, scoped invalidation only. Never broadcasts card IDs,
 * versions, cursor values, global revisions, or mutations invisible to the
 * member. A shared scan checks durable authority state after writes, with a
 * fixed interval for cross-instance changes and expired authorization. */
export class TeamEventHub {
  private subscribers = new Map<string, Subscriber>()
  private stopped = false
  private checking = false
  private queued = false
  private pending = 0
  private scan?: ReturnType<typeof setInterval>
  private heartbeat?: ReturnType<typeof setInterval>
  private unsubscribe: () => void
  constructor(private source: TeamEventSource, private reject: (status: number, message: string) => never,
    private maxSubscribers = 48, private scanMs = 1000, private heartbeatMs = 10_000) {
    this.unsubscribe = source.watchEventChanges(() => this.wake())
  }
  async open(req: IncomingMessage, response: ServerResponse, token: string): Promise<void> {
    if (req.method !== 'GET') return this.reject(405, 'GET required for team events')
    if (this.stopped || this.subscribers.size + this.pending >= this.maxSubscribers) return this.reject(503, 'Team event stream capacity reached; poll state')
    this.pending++
    let authorized: Awaited<ReturnType<TeamEventSource['authorizeEvent']>>
    try { authorized = await this.source.authorizeEvent(token, req.headers['x-team-device-id']) }
    finally { this.pending-- }
    const { binding, stamp } = authorized
    if (this.stopped || this.subscribers.size >= this.maxSubscribers) return this.reject(503, 'Team event stream capacity reached; poll state')
    if (this.subscribers.has(binding.memberId)) return this.reject(409, 'Team event stream already open; poll state')
    if (response.destroyed) return
    const subscriber: Subscriber = { binding, stamp, response }
    response.on('close', () => this.remove(subscriber))
    response.on('error', () => this.remove(subscriber))
    this.subscribers.set(binding.memberId, subscriber)
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store, no-transform',
      'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' })
    response.flushHeaders()
    this.send(subscriber, packet('ready'))
    if (this.subscribers.size && !this.scan) {
      this.scan = setInterval(() => this.wake(), this.scanMs); this.scan.unref?.()
      this.heartbeat = setInterval(() => {
        for (const sub of this.subscribers.values()) this.send(sub, ': heartbeat\n\n')
      }, this.heartbeatMs); this.heartbeat.unref?.()
    }
    // A mutation can complete between the initial read and registration.
    this.wake()
  }
  private send(subscriber: Subscriber, data: string): void {
    try {
      // Never let a slow/abandoned peer accumulate a notification queue.
      if (!subscriber.response.writable || !subscriber.response.write(data)) {
        this.remove(subscriber); subscriber.response.destroy()
      }
    } catch { this.remove(subscriber); subscriber.response.destroy() }
  }
  private remove(subscriber: Subscriber, end = false): void {
    if (this.subscribers.get(subscriber.binding.memberId) === subscriber)
      this.subscribers.delete(subscriber.binding.memberId)
    if (end && !subscriber.response.destroyed) subscriber.response.end()
    if (!this.subscribers.size) {
      if (this.scan) clearInterval(this.scan)
      if (this.heartbeat) clearInterval(this.heartbeat)
      this.scan = undefined; this.heartbeat = undefined
    }
  }
  private wake(): void {
    if (this.stopped || !this.subscribers.size) return
    if (this.checking) { this.queued = true; return }
    this.checking = true
    void this.check().finally(() => {
      this.checking = false
      if (this.queued) { this.queued = false; this.wake() }
    })
  }
  private async check(): Promise<void> {
    const current = [...this.subscribers.values()]
    try {
      const stamps = await this.source.eventStamps(current.map(sub => sub.binding))
      for (let i = 0; i < current.length; i++) {
        const sub = current[i]!
        if (this.subscribers.get(sub.binding.memberId) !== sub) continue
        const stamp = stamps[i]
        if (stamp === undefined) {
          this.send(sub, packet('revoked')); this.remove(sub, true)
        } else if (stamp !== sub.stamp) {
          sub.stamp = stamp
          this.send(sub, packet('change'))
        }
      }
    } catch {
      // Storage unavailable: don't assert revocation from a failed read.
      // End streams and let clients retry the authoritative poll.
      for (const sub of current) this.remove(sub, true)
    }
  }
  close(): void {
    this.stopped = true
    this.unsubscribe()
    for (const sub of this.subscribers.values()) this.remove(sub, true)
  }
}
