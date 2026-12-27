import { teamFetch } from './pin.ts'
import { setTimeout as delay } from 'node:timers/promises'

export type TeamEventTarget = { url: string; token: string; deviceId: string; pin?: string }
export type TeamEventNotice = 'wake' | 'revoked'
export const sameEventTarget = (a: TeamEventTarget | undefined, b: TeamEventTarget | undefined): boolean =>
  !!a && !!b && a.url === b.url && a.token === b.token && a.deviceId === b.deviceId && a.pin === b.pin

/** Streaming fetch is deliberately outside TeamRuntime's serial lane. It
 * provides only a coalescible wake; all execution decisions remain in /state.
 * Ordinary polling continues through old peers, buffering proxies and EOF. */
export class TeamEventClient {
  private target?: TeamEventTarget
  private controller?: AbortController
  private streaming = false
  get connected(): boolean { return this.streaming }
  constructor(private notify: (notice: TeamEventNotice, target: TeamEventTarget) => void,
    private idleMs = 30_000, private reconnectMs = 1000) {}

  start(target: TeamEventTarget): void {
    if (sameEventTarget(this.target, target) && this.controller && !this.controller.signal.aborted) return
    this.stop()
    this.target = target
    const controller = new AbortController()
    this.controller = controller
    void this.loop(target, controller).catch(() => {}).finally(() => {
      if (this.controller === controller) { this.controller = undefined; this.streaming = false }
    })
  }
  stop(): void {
    this.controller?.abort()
    this.controller = undefined; this.target = undefined; this.streaming = false
  }
  private active(controller: AbortController): boolean {
    return this.controller === controller && !controller.signal.aborted
  }
  private async loop(target: TeamEventTarget, controller: AbortController): Promise<void> {
    let backoff = this.reconnectMs
    while (this.active(controller)) {
      let ready = false
      try { await this.connect(target, controller, () => { ready = true }) }
      catch { /* legacy 404, buffering proxy, loss, malformed stream: poll fallback */ }
      finally { if (this.active(controller)) this.streaming = false }
      if (!this.active(controller)) return
      // Bound retry frequency even if an old server or proxy closes instantly.
      if (ready) backoff = this.reconnectMs
      await delay(backoff, undefined, { signal: controller.signal, ref: false }).catch(() => {})
      backoff = Math.min(30_000, backoff * 2)
    }
  }
  private async connect(target: TeamEventTarget, controller: AbortController, markReady: () => void): Promise<void> {
    const stream = new AbortController()
    const signal = AbortSignal.any([controller.signal, stream.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    const watchdog = (ms = this.idleMs) => { if (timer) clearTimeout(timer); timer = setTimeout(() => stream.abort(), ms); timer.unref?.() }
    watchdog(5000)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const response = await teamFetch(target.url + '/v1/events', {
        method: 'GET', redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + target.token, 'x-team-device-id': target.deviceId, accept: 'text/event-stream' },
      }, target.pin)
      if (!this.active(controller)) { await response.body?.cancel().catch(() => {}); return }
      if (!response.ok || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
        // A proxy can reject SSE specifically: verify authorization via
        // authoritative state, not a lone HTTP response from the events route.
        if (response.status === 401 || response.status === 403) this.notify('wake', target)
        await response.body?.cancel().catch(() => {})
        return
      }
      reader = response.body.getReader()
      watchdog()
      const decoder = new TextDecoder()
      let buffer = '', event = '', data = ''
      while (this.active(controller) && !signal.aborted) {
        const { value, done } = await reader.read()
        if (done) return
        if (!value) continue
        watchdog()
        // This protocol uses tiny fixed events. A broken/malicious proxy
        // must not accumulate arbitrarily long lines or event bodies.
        if (value.byteLength > 64 * 1024) return
        buffer += decoder.decode(value, { stream: true })
        if (buffer.length > 64 * 1024) return
        let newline: number
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          if (line.length > 4096) return
          if (!line) {
            if (data === '{}' && this.active(controller)) {
              if (event === 'ready') {
                markReady(); this.streaming = true; this.notify('wake', target)
              } else if (event === 'change') this.notify('wake', target)
              else if (event === 'revoked') {
                this.notify('revoked', target)
                // No reconnect on this credential until a fresh state succeeds.
                controller.abort(); return
              }
            }
            event = ''; data = ''
          } else if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:')) {
            data += line.slice(5).trim()
            if (data.length > 4096) return
          }
        }
      }
    } finally {
      if (timer) clearTimeout(timer)
      stream.abort()
      // Aborting first prevents reader.cancel from hanging on a stalled peer.
      await reader?.cancel().catch(() => {})
    }
  }
}
