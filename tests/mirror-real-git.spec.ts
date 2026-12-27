/**
 * 0.6.3 multi-repo mirror: REAL-git integration (skipped when no git binary
 * answers). Every other spec scripts the git face, so the behavior this whole
 * feature hinges on — a root worktree's status lists its nested child
 * worktrees as untracked noise (`?? sub/`) — is invisible to them. This spec
 * builds an actual root+parallel-repo workspace in the OS temp dir and runs
 * the orchestration end to end: prepare → commit in the mirror → collect
 * evidence → whole-mirror removal.
 *
 * @module dsh-taskboard/host/mirror-real-git.spec
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createGitFace } from '../src/host/git.ts'
import { prepareMirror, removeMirror } from '../src/host/isolation.ts'
import { createRepoScanner } from '../src/host/repos.ts'

/** Run git in `cwd`; identity flags keep commits reproducible everywhere. */
function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=agent@dsh.test', '-c', 'user.name=agent', ...args], { cwd, stdio: 'ignore' })
}

/** Persist identity in the repo's local config so bare-git calls made by the
 * git face (e.g. merge creating a merge commit) also have a committer on CI,
 * where no global user.name/user.email exists. */
function withIdentity(cwd: string): void {
  git(cwd, 'config', 'user.email', 'agent@dsh.test')
  git(cwd, 'config', 'user.name', 'agent')
}

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const d = gitAvailable ? describe : describe.skip

d('mirror orchestration on real git (0.6.3)', () => {
  it('reuse fails closed for a detached or missing nested worktree, preserving every repo', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-reuse-safe-'))
    const sha = (cwd: string, ref = 'HEAD') => execFileSync('git', ['rev-parse', ref], { cwd, encoding: 'utf8' }).trim()
    try {
      const ws = join(base, 'ws')
      const sub = join(ws, 'nested')
      for (const repo of [ws, sub]) {
        mkdirSync(repo, { recursive: true })
        git(repo, 'init', '-q')
        withIdentity(repo)
        writeFileSync(join(repo, 'tracked.txt'), 'baseline')
        git(repo, 'add', 'tracked.txt')
        git(repo, 'commit', '-qm', 'base')
      }
      const face = createGitFace()
      const scanner = createRepoScanner()
      const args = { workspacePath: ws, taskId: 't-safe', branch: 'task/safe', reuse: false }
      const fresh = await prepareMirror({ git: face, scanner }, args)
      if (!('mirror' in fresh)) throw new Error(fresh.note)
      const [root, child] = fresh.mirror.repos
      if (!root || !child) throw new Error('expected root and child')
      for (const repo of [root, child]) {
        writeFileSync(join(repo.worktreePath, 'feature.txt'), 'committed')
        git(repo.worktreePath, 'add', 'feature.txt')
        git(repo.worktreePath, 'commit', '-qm', 'feature')
        writeFileSync(join(repo.worktreePath, 'tracked.txt'), 'dirty')
        writeFileSync(join(repo.worktreePath, 'local.txt'), 'untracked')
      }
      const rootTip = sha(ws, args.branch)
      const childTip = sha(sub, args.branch)
      const resume = { ...args, reuse: true, expectedRepos: ['', 'nested'] }
      const kept = await prepareMirror({ git: face, scanner }, resume)
      expect('mirror' in kept && kept.mirror.allReused).toBe(true)
      git(child.worktreePath, 'checkout', '--detach')
      await expect(prepareMirror({ git: face, scanner }, resume)).rejects.toMatchObject({ code: 'worktree-reuse-unavailable' })
      for (const repo of [root, child]) {
        expect(readFileSync(join(repo.worktreePath, 'tracked.txt'), 'utf8')).toBe('dirty')
        expect(readFileSync(join(repo.worktreePath, 'local.txt'), 'utf8')).toBe('untracked')
        expect(readFileSync(join(repo.worktreePath, 'feature.txt'), 'utf8')).toBe('committed')
      }
      expect(sha(ws, args.branch)).toBe(rootTip)
      expect(sha(sub, args.branch)).toBe(childTip)
      // Simulate an already missing checkout; the existing branch is not reset.
      git(child.worktreePath, 'checkout', args.branch)
      git(child.worktreePath, 'restore', 'tracked.txt')
      rmSync(join(child.worktreePath, 'local.txt'))
      git(sub, 'worktree', 'remove', child.worktreePath)
      await expect(prepareMirror({ git: face, scanner }, resume)).rejects.toMatchObject({ code: 'worktree-reuse-unavailable' })
      expect(sha(sub, args.branch)).toBe(childTip)
      expect(sha(ws, args.branch)).toBe(rootTip)
      expect(readFileSync(join(root.worktreePath, 'local.txt'), 'utf8')).toBe('untracked')
      expect(existsSync(child.worktreePath)).toBe(false)
    } finally { rmSync(base, { recursive: true, force: true, maxRetries: 3 }) }
  }, 30_000)

  it('preserves uncommitted work when a registered worktree index is corrupt', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-atb-corrupt-index-'))
    try {
      const ws = join(base, 'ws')
      mkdirSync(ws)
      git(ws, 'init', '-q')
      withIdentity(ws)
      writeFileSync(join(ws, 'tracked.txt'), 'initial\n')
      git(ws, 'add', '.')
      git(ws, 'commit', '-qm', 'init')
      const face = createGitFace()
      const scanner = createRepoScanner()
      const outcome = await prepareMirror({ git: face, scanner }, {
        workspacePath: ws, taskId: 't-corrupt', branch: 'task/corrupt+t-corrupt', reuse: false,
      })
      if (!('mirror' in outcome)) throw new Error('expected mirror')
      const mirror = outcome.mirror.root
      const keep = join(mirror, 'keep.txt')
      writeFileSync(keep, 'uncommitted agent work\n')
      await expect(removeMirror({ git: face, scanner }, { workspacePath: ws, taskId: 't-corrupt' }))
        .rejects.toMatchObject({ code: 'dirty-mirror' })

      const index = resolve(mirror, execFileSync('git', ['rev-parse', '--git-path', 'index'], { cwd: mirror, encoding: 'utf8' }).trim())
      const rel = relative(base, index)
      expect(isAbsolute(rel) || rel.startsWith('..')).toBe(false)
      writeFileSync(index, 'corrupt index fixture')
      expect(await face.dirtyLines(mirror)).toBeUndefined()
      await expect(removeMirror({ git: face, scanner }, { workspacePath: ws, taskId: 't-corrupt' }))
        .rejects.toMatchObject({ code: 'worktree-status-unavailable' })
      await expect(face.removeWorktree(ws, mirror, { force: true }))
        .rejects.toMatchObject({ code: 'worktree-status-unavailable' })
      expect(readFileSync(keep, 'utf8')).toBe('uncommitted agent work\n')
      const registered = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: ws, encoding: 'utf8' })
      expect(registered.replaceAll('\\', '/')).toContain(mirror.replaceAll('\\', '/'))
    } finally { rmSync(base, { recursive: true, force: true, maxRetries: 3 }) }
  }, 30_000)

  it('preserves stray files in a plain container and still removes verified child mirrors when clean', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-atb-plain-container-'))
    try {
      const ws = join(base, 'ws')
      const sub = join(ws, 'packages', 'sub')
      mkdirSync(sub, { recursive: true })
      git(sub, 'init', '-q')
      withIdentity(sub)
      writeFileSync(join(sub, 'tracked.txt'), 'child\n')
      git(sub, 'add', '.')
      git(sub, 'commit', '-qm', 'init')
      const face = createGitFace()
      const scanner = createRepoScanner()
      const outcome = await prepareMirror({ git: face, scanner }, {
        workspacePath: ws, taskId: 't-container', branch: 'task/container+t-container', reuse: false,
      })
      if (!('mirror' in outcome)) throw new Error('expected child mirror')
      const mirror = outcome.mirror.root
      const child = outcome.mirror.repos[0]!.worktreePath
      expect(outcome.mirror.repos[0]!.repo).toBe('packages/sub')
      expect(await face.dirtyLines(mirror)).toBeUndefined()
      const keep = join(mirror, 'keep.txt')
      writeFileSync(keep, 'outside every child repository')
      await expect(removeMirror({ git: face, scanner }, { workspacePath: ws, taskId: 't-container' }))
        .rejects.toMatchObject({ code: 'worktree-status-unavailable' })
      expect(readFileSync(join(child, 'tracked.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('child\n')
      expect(readFileSync(keep, 'utf8')).toBe('outside every child repository')
      rmSync(keep)
      await removeMirror({ git: face, scanner }, { workspacePath: ws, taskId: 't-container' })
      expect(existsSync(mirror)).toBe(false)
    } finally { rmSync(base, { recursive: true, force: true, maxRetries: 3 }) }
  }, 30_000)

  it('prepares a root+parallel mirror, keeps evidence clean, removes children-first', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-atb-mirror-'))
    try {
      // Workspace: a root repo with one commit, plus a PARALLEL nested repo
      // (own .git) the root repo does not track.
      const ws = join(base, 'ws')
      const sub = join(ws, 'sub-repo')
      mkdirSync(ws, { recursive: true })
      git(ws, 'init', '-q')
      withIdentity(ws)
      writeFileSync(join(ws, 'README.md'), 'root\n')
      git(ws, 'add', '.')
      git(ws, 'commit', '-qm', 'root init')
      mkdirSync(sub, { recursive: true })
      git(sub, 'init', '-q')
      withIdentity(sub)
      writeFileSync(join(sub, 'lib.txt'), 'sub\n')
      git(sub, 'add', '.')
      git(sub, 'commit', '-qm', 'sub init')

      const face = createGitFace()
      const scanner = createRepoScanner()
      const outcome = await prepareMirror(
        { git: face, scanner },
        { workspacePath: ws, taskId: 't-real', branch: 'task/mirror+t-real', reuse: false },
      )
      if (!('mirror' in outcome)) throw new Error('expected a mirror, got note: ' + outcome.note)
      const mirror = outcome.mirror
      expect(mirror.repos.map(r => r.repo)).toEqual(['', 'sub-repo'])
      expect(mirror.repos[0]!.branch).toBe('task/mirror+t-real')
      expect(mirror.repos[1]!.branch).toBe('task/mirror+t-real')

      const rootMirror = mirror.repos[0]!.worktreePath
      const subMirror = mirror.repos[1]!.worktreePath
      // The nested repo's worktree sits INSIDE the root's — the noise source.
      expect(subMirror.startsWith(rootMirror)).toBe(true)

      // Both mirrors get real work committed on their task branches.
      writeFileSync(join(rootMirror, 'root.txt'), 'work\n')
      git(rootMirror, 'add', '.')
      git(rootMirror, 'commit', '-qm', 'root work')
      writeFileSync(join(subMirror, 'sub.txt'), 'work\n')
      git(subMirror, 'add', '.')
      git(subMirror, 'commit', '-qm', 'sub work')

      // Root evidence must NOT report the nested child worktree as dirty —
      // and must carry the root work's commit (review-fix behavior).
      const facts = await face.collect(rootMirror, mirror.repos[0]!.baseCommit, ['sub-repo'])
      expect(facts.dirtyFiles).toEqual([])
      expect(facts.commits.map(c => c.subject)).toEqual(['root work'])
      // And for contrast: WITHOUT the exclusion the nested repo IS there
      // (untracked `?? sub-repo/` or gitlink drift `M sub-repo` — exactly what
      // the removal pre-check and the old evidence code saw).
      const raw = await face.collect(rootMirror, mirror.repos[0]!.baseCommit)
      expect(raw.dirtyFiles.some(l => l.includes('sub-repo'))).toBe(true)

      // Whole-mirror removal: the aggregated dirty pre-check must survive the
      // nested-worktree noise (a fully committed mirror is NOT dirty) and the
      // order must be children first — root last.
      await expect(removeMirror({ git: face, scanner }, { workspacePath: ws, taskId: 't-real' }))
        .resolves.toBeUndefined()
      expect(existsSync(rootMirror)).toBe(false)
      expect(existsSync(subMirror)).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 30_000)

  it('gitlink-tracked nested repo: drift M <sub> stays exempt (evidence / merge / removal)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-atb-mirror-'))
    try {
      // Workspace: root repo + parallel nested repo, where the root TRACKS
      // the nested one as a gitlink (mode 160000 — a container repo embedding
      // sub-repos, like the plugin's own development workspace).
      const ws = join(base, 'ws')
      const sub = join(ws, 'sub-repo')
      mkdirSync(ws, { recursive: true })
      git(ws, 'init', '-q')
      withIdentity(ws)
      writeFileSync(join(ws, 'README.md'), 'root\n')
      git(ws, 'add', '.')
      git(ws, 'commit', '-qm', 'root init')
      mkdirSync(sub, { recursive: true })
      git(sub, 'init', '-q')
      withIdentity(sub)
      writeFileSync(join(sub, 'lib.txt'), 'sub\n')
      git(sub, 'add', '.')
      git(sub, 'commit', '-qm', 'sub init')
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sub, encoding: 'utf8' }).trim()
      git(ws, 'update-index', '--add', '--cacheinfo', '160000', sha, 'sub-repo')
      git(ws, 'commit', '-qm', 'track sub as gitlink')

      const face = createGitFace()
      const scanner = createRepoScanner()
      const outcome = await prepareMirror(
        { git: face, scanner },
        { workspacePath: ws, taskId: 't-gitlink', branch: 'task/gitlink+t-gitlink', reuse: false },
      )
      if (!('mirror' in outcome)) throw new Error('expected a mirror, got note: ' + outcome.note)
      const root = outcome.mirror.repos[0]!
      const child = outcome.mirror.repos[1]!
      expect(child.worktreePath.startsWith(root.worktreePath)).toBe(true)

      // Agent work on the CHILD task branch first: the root mirror's gitlink
      // drifts (` M sub-repo`) BEFORE the root commits anything of its own.
      writeFileSync(join(child.worktreePath, 'work.txt'), 'w\n')
      git(child.worktreePath, 'add', '.')
      git(child.worktreePath, 'commit', '-qm', 'sub work')
      const dirty = await face.dirtyLines(root.worktreePath)
      expect(dirty?.some(l => l.includes('sub-repo'))).toBe(true) // the drift is REAL

      // Evidence with the exclusion: no phantom dirty (review-fix behavior).
      const facts = await face.collect(root.worktreePath, root.baseCommit, ['sub-repo'])
      expect(facts.dirtyFiles).toEqual([])
      expect(facts.commits.map(c => c.subject)).toEqual([]) // no root work yet

      // Root task work + merge with the exemption (was: permanently refused
      // by the gitlink noise in the main-clean check).
      writeFileSync(join(root.worktreePath, 'root.txt'), 'work\n')
      git(root.worktreePath, 'add', '.')
      git(root.worktreePath, 'commit', '-qm', 'root work')
      await expect(face.merge(ws, 'task/gitlink+t-gitlink', ['sub-repo'])).resolves.toBeUndefined()

      // Whole-mirror removal survives the drift (children first, root last).
      await expect(removeMirror({ git: face, scanner }, { workspacePath: ws, taskId: 't-gitlink' }))
        .resolves.toBeUndefined()
      expect(existsSync(root.worktreePath)).toBe(false)
      expect(existsSync(child.worktreePath)).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 30_000)
})

  // Issue #94 end to end: the predecessor cycle's in_review worktree stays
  // alive on disk holding its branch checked out. A successor preparing a
  // fresh worktree on that SAME pinned branch (legacy ledgers that inherited
  // branch names) must not silently degrade to in-place execution — it falls
  // back to a per-run branch and keeps the isolation promise.
  it('cycle 2 keeps worktree isolation even when the pinned branch is held by cycle 1 (#94)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'dsh-atb-cycle2-'))
    try {
      const ws = join(base, 'ws')
      mkdirSync(ws, { recursive: true })
      git(ws, 'init', '-q')
      withIdentity(ws)
      writeFileSync(join(ws, 'tracked.txt'), 'base\n')
      git(ws, 'add', '.')
      git(ws, 'commit', '-qm', 'init')
      const face = createGitFace()
      const scanner = createRepoScanner()

      // Cycle 1: worktree prepared, card parked in in_review — worktree alive.
      const first = await prepareMirror({ git: face, scanner }, {
        workspacePath: ws, taskId: 't-cycle1', branch: 'task/Nightly-patrol+t-cycle1', reuse: false,
      })
      if (!('mirror' in first)) throw new Error('expected cycle-1 mirror')
      expect(existsSync(first.mirror.repos[0]!.worktreePath)).toBe(true)

      // Cycle 2 with the pinned branch still checked out elsewhere: the old
      // code path returned { note: 'worktree 准备失败…' } and ran in place.
      const second = await prepareMirror({ git: face, scanner }, {
        workspacePath: ws, taskId: 't-cycle2', branch: 'task/Nightly-patrol+t-cycle1', reuse: false,
      })
      if (!('mirror' in second)) throw new Error(`cycle 2 degraded: ${'note' in second ? second.note : '?'}`)
      const repo = second.mirror.repos[0]!
      expect(repo.worktreePath.replaceAll('\\', '/')).toBe(join(ws, '.dsh-worktrees', 't-cycle2').replaceAll('\\', '/'))
      expect(repo.branch).not.toBe('task/Nightly-patrol+t-cycle1')
      expect(repo.branch.startsWith('task/Nightly-patrol+t-cycle1+r')).toBe(true)
      expect(repo.baseCommit).toBe(first.mirror.repos[0]!.baseCommit)
      // The fallback worktree is a real checkout of the current HEAD.
      expect(readFileSync(join(repo.worktreePath, 'tracked.txt'), 'utf-8').replaceAll('\r\n', '\n')).toBe('base\n')

      // Cycle 2 with its OWN derived branch (the post-#94 successor shape):
      // no collision at all, plain fresh preparation.
      const third = await prepareMirror({ git: face, scanner }, {
        workspacePath: ws, taskId: 't-cycle3', branch: 'task/Nightly-patrol+t-cycle3', reuse: false,
      })
      if (!('mirror' in third)) throw new Error('expected cycle-3 mirror')
      expect(third.mirror.repos[0]!.branch).toBe('task/Nightly-patrol+t-cycle3')
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 30_000)
