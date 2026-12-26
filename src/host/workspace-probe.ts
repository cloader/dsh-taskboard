import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkspaceView } from '../shared/api.ts'
import type { GitFace } from './git.ts'
import type { RepoScanner } from './repos.ts'

const CACHE_MS = 60_000
const PROBE_MS = 3_000
/** Leave time to deliver an error before the client's 10s timeout. */
const LIST_MS = 8_000

type Workspace = Pick<WorkspaceView, 'id' | 'path' | 'title'>
type Facts = Pick<WorkspaceView, 'gitAvailable' | 'repoCount' | 'degraded' | 'degradedReason'>

export class WorkspaceTimeout extends Error {}

async function bounded<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timeout = new WorkspaceTimeout(`workspace operation timed out after ${ms}ms`)
  let timer: NodeJS.Timeout
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timeout)
      controller.abort(timeout)
    }, ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([deadline, run(controller.signal)])
  } finally {
    clearTimeout(timer!)
  }
}

/** Only the bounded result owns the cache. A late filesystem call cannot write it. */
export function createWorkspaceProbe(
  git: Pick<GitFace, 'detect'> | undefined,
  scanner: RepoScanner,
  now: () => number,
  suggestIgnore: (path: string, signal: AbortSignal) => Promise<void>,
) {
  const cache = new Map<string, { at: number; facts: Facts }>()
  const pending = new Map<string, Promise<Facts>>()

  async function probe({ id, path }: Workspace): Promise<Facts> {
    const started = performance.now()
    let stage = 'svn'
    let repoCount = 0
    let degradedReason: Facts['degradedReason']
    const report = (error: unknown) => {
      const timeout = error instanceof WorkspaceTimeout
      if (degradedReason && !timeout) return
      degradedReason = timeout ? 'timeout' : 'error'
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[dsh-taskboard] workspace probe failed for ${id} (${path}) during ${stage} after ${Math.round(performance.now() - started)}ms: ${message}`)
    }
    if (git) {
      await bounded(PROBE_MS, async signal => {
        const onError = (error: unknown) => { if (!signal.aborted) report(error) }
        try {
          if ((await stat(join(path, '.svn'))).isDirectory()) return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error)
        }
        signal.throwIfAborted()
        stage = 'git'
        const root = await git.detect(path, onError).catch(onError)
        signal.throwIfAborted()
        if (root) {
          repoCount = 1
          stage = 'gitignore'
          await suggestIgnore(path, signal).catch(onError)
          signal.throwIfAborted()
        }
        stage = 'nested repositories'
        const nested = await scanner.findNestedRepos(path, { signal, onError })
        signal.throwIfAborted()
        repoCount += nested.length
      }).catch(report)
    }
    const facts: Facts = { gitAvailable: repoCount > 0, repoCount }
    if (degradedReason) {
      facts.degraded = true
      facts.degradedReason = degradedReason
    }
    cache.set(path, { at: now(), facts })
    return facts
  }

  return async (ws: Workspace): Promise<WorkspaceView> => {
    const hit = cache.get(ws.path)
    const view = { ...ws, sessionCount: 0 }
    if (hit && now() - hit.at < CACHE_MS) return { ...view, ...hit.facts }
    let task = pending.get(ws.path)
    if (!task) {
      task = probe(ws).finally(() => pending.delete(ws.path))
      pending.set(ws.path, task)
    }
    return { ...view, ...await task }
  }
}

export async function listWorkspaces(
  list: () => Workspace[] | Promise<Workspace[]>,
  probe: (ws: Workspace) => Promise<WorkspaceView>,
): Promise<WorkspaceView[]> {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  console.debug('[dsh-taskboard] /workspaces started')
  try {
    const value = await bounded(LIST_MS, async signal => {
      const entries = await list()
      signal.throwIfAborted()
      // The DSH registry is synchronous and in memory. Timers cannot interrupt
      // synchronous code, so check elapsed time again when control returns.
      if (elapsed() >= LIST_MS) throw new WorkspaceTimeout('workspace registry timed out')
      console.debug(`[dsh-taskboard] /workspaces listed ${entries.length} in ${elapsed()}ms`)
      return Promise.all(entries.map(probe))
    })
    if (elapsed() >= LIST_MS) throw new WorkspaceTimeout('workspace enumeration timed out')
    console.debug(`[dsh-taskboard] /workspaces finished in ${elapsed()}ms, degraded=${value.filter(ws => ws.degraded).length}`)
    return value
  } catch (error) {
    console.warn(`[dsh-taskboard] /workspaces failed after ${elapsed()}ms:`, error)
    throw error
  }
}
