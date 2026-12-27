import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ExecutionRecord } from '../../shared/protocol.ts'
import type { TeamDeliveryPreview, TeamGitEvidence, TeamGitRepository } from '../../shared/team.ts'
import { statusLinePath } from '../git.ts'

const run = promisify(execFile)
export const MAX_PATCH_BYTES = 48 * 1024
const MAX_REPOS = 4
const MAX_PATHS = 32
const MAX_COMMITS = 50
const oid = (v: unknown): v is string => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v)
export function relativePath(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= 180 &&
    !/[\x00-\x1f\x7f\uFFFD\\:]/u.test(v) && !v.startsWith('/') &&
    v.split('/').every(p => p.length > 0 && p !== '.' && p !== '..')
}
const branchName = (v: unknown): v is string => relativePath(v) && !/[ ~^?*\[]/.test(v)
const digest = (v: string) => createHash('sha256').update(v).digest('hex')
function strings<T extends string>(raw: unknown, validator: (v: unknown) => v is T, max: number): T[] {
  if (!Array.isArray(raw) || raw.length > max || !raw.every(validator)) throw new Error('Invalid Git evidence')
  return [...new Set(raw)] as T[]
}
/** Wire input allowlist. Never forward arbitrary properties from clients. */
export function normalizeGitEvidence(raw: unknown): TeamGitEvidence {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as TeamGitEvidence).repositories)) throw new Error('Invalid Git evidence')
  const rows = (raw as TeamGitEvidence).repositories
  if (!rows.length || rows.length > MAX_REPOS) throw new Error('Invalid Git evidence')
  const seen = new Set<string>()
  return { repositories: rows.map(r => {
    if (!r || !(r.repo === '' || relativePath(r.repo)) || seen.has(r.repo) || !branchName(r.branch) ||
      !oid(r.baseCommit) || !oid(r.headCommit) || typeof r.truncated !== 'boolean') throw new Error('Invalid Git evidence')
    seen.add(r.repo)
    return { repo: r.repo, branch: r.branch, baseCommit: r.baseCommit, headCommit: r.headCommit,
      commits: strings(r.commits, oid, MAX_COMMITS),
      changedPaths: strings(r.changedPaths, relativePath, MAX_PATHS),
      dirtyPaths: strings(r.dirtyPaths, relativePath, MAX_PATHS), truncated: r.truncated }
  }) }
}
export function normalizeDeliveryLinks(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 3) throw new Error('Invalid delivery links')
  return [...new Set(raw.map(v => {
    if (typeof v !== 'string' || v.length > 500 || /[\x00-\x20\x7f\\]/.test(v)) throw new Error('Invalid delivery link')
    const u = new URL(v)
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !u.hostname ||
      !/\/(?:pull\/\d+|pull-requests\/\d+|pulls\/\d+|merge_requests\/\d+|commit\/[0-9a-f]{7,64}|commits\/[0-9a-f]{7,64})\/?$/i.test(u.pathname)) throw new Error('Invalid HTTPS Git/PR link')
    return u.href
  }))]
}
export function normalizeSharedPatch(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !raw.length || Buffer.byteLength(raw) > MAX_PATCH_BYTES ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]/u.test(raw) || !raw.startsWith('diff --git ') ||
    /(?:^|\n)(?:GIT binary patch|Binary files .* differ)(?:\n|$)/.test(raw)) throw new Error('Invalid or oversized text patch')
  return raw
}
/** Commands use a recorded worktree and fixed git arguments only. Suppress
 * external diff/textconv, inherited repo overrides and lazy object fetch. */
async function git(cwd: string, args: string[], maxBuffer = 512 * 1024): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' })
  const result = await run('git', ['-c','core.quotepath=false', '-c','color.ui=false', ...args], { cwd, env, timeout: 4000, maxBuffer, windowsHide: true, encoding: 'utf8' })
  return result.stdout
}
function repos(execution: ExecutionRecord) {
  const records = execution.repos?.length ? execution.repos : execution.worktreePath && execution.branch ?
    [{ ...execution, repo: '', worktreePath: execution.worktreePath, branch: execution.branch }] : []
  return records.filter(r => (r.repo === '' || relativePath(r.repo)) && branchName(r.branch) && oid(r.baseCommit) && oid(r.headCommit))
}
async function root(path: string): Promise<string> {
  const actual = await realpath(path)
  const gitRoot = await realpath((await git(actual, ['rev-parse','--show-toplevel'])).trim())
  if (resolve(actual) !== resolve(gitRoot)) throw new Error('Not execution worktree root')
  return actual
}
async function changed(cwd: string, base: string, head: string): Promise<string[]> {
  const raw = await git(cwd, ['diff','--name-only','-z','--no-renames','--no-ext-diff','--no-textconv',base,head,'--'])
  return raw.split('\0').filter(Boolean)
}
/** Report-time metadata uses immutable settlement commit boundaries, not
 * current checkout state, remote URLs or agent report changedFiles claims. */
export async function collectTeamGitEvidence(execution: ExecutionRecord): Promise<TeamGitEvidence | undefined> {
  const rows: TeamGitRepository[] = []
  for (const r of repos(execution).slice(0, MAX_REPOS)) try {
    const cwd = await root(r.worktreePath)
    const base = r.baseCommit!, head = r.headCommit!
    const paths = await changed(cwd, base, head)
    const commits = (await git(cwd, ['rev-list','--max-count='+String(MAX_COMMITS+1),base+'..'+head])).trim().split('\n').filter(oid)
    // Dirty paths are recorded at settlement. Exclude quoted/rename strings
    // rather than misrepresenting ambiguous C-escaped paths.
    const dirty = (r.dirtyFiles ?? []).map(statusLinePath).map(p => p.replace(/\/$/, '')).filter(p => !p.includes(' -> ') && !p.startsWith('"'))
    const safe = paths.filter(relativePath), safeDirty = dirty.filter(relativePath)
    rows.push({ repo: r.repo, branch: r.branch, baseCommit: base, headCommit: head,
      commits: commits.slice(0,MAX_COMMITS), changedPaths: safe.slice(0,MAX_PATHS), dirtyPaths: safeDirty.slice(0,MAX_PATHS),
      truncated: paths.length !== safe.length || safe.length > MAX_PATHS || (r.dirtyFilesTotal ?? dirty.length) > Math.min(safeDirty.length,MAX_PATHS) || commits.length > MAX_COMMITS || repos(execution).length > MAX_REPOS })
  } catch { /* missing/pruned worktree remains unavailable, never fabricate */ }
  return rows.length ? normalizeGitEvidence({repositories:rows}) : undefined
}
const sensitive = /(?:^|\/)(?:\.env(?:\.|$)|\.ssh(?:\/|$)|\.aws(?:\/|$)|\.git(?:\/|$)|\.npmrc$|\.pypirc$|id_(?:rsa|ed25519|ecdsa)(?:\.|$)|credentials?(?:\.|$)|secrets?(?:\.|$))|\.(?:pem|key|pfx|p12|jks)$/i
/** Build a local-only bounded preview for the exact reported commits.
 * No current dirty/untracked data, binary blobs, external diff, or arbitrary
 * path selector. Refuse whole preview if an unsafe path or oversized diff is
 * present. Explicit operator review is still required (content may contain secrets). */
export async function previewTeamDelivery(execution: ExecutionRecord, evidence?: TeamGitEvidence): Promise<TeamDeliveryPreview> {
  let patch = '', omitted = false
  try {
    if (!evidence?.repositories.length || evidence.repositories.length !== repos(execution).length) throw new Error('Missing evidence')
    for (const row of evidence.repositories) {
      const r = repos(execution).find(r => r.repo === row.repo && r.branch === row.branch && r.baseCommit === row.baseCommit && r.headCommit === row.headCommit)
      if (!r) throw new Error('Missing recorded worktree')
      const cwd = await root(r.worktreePath)
      const paths = await changed(cwd, row.baseCommit, row.headCommit)
      if (paths.some(p => !relativePath(p) || sensitive.test(p))) throw new Error('Sensitive or invalid path')
      const diff = await git(cwd, ['diff','--no-ext-diff','--no-textconv','--no-color','--no-renames','--src-prefix=a/','--dst-prefix=b/','--submodule=short',row.baseCommit,row.headCommit,'--'], MAX_PATCH_BYTES)
      if (diff) patch += diff
      if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) throw new Error('Patch too large')
    }
    normalizeSharedPatch(patch || undefined)
  } catch { patch = ''; omitted = true }
  return { ...(patch ? {patch} : {}), omitted, digest: digest(JSON.stringify([execution.id, evidence, patch, omitted])) }
}
