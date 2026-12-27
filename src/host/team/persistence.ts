import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { withLedgerWriteLock } from '../ledger-lock.ts'

/** Separate versioned files; never interpret read/corruption errors as empty state. */
export async function readJson<T>(file: string, initial: () => T): Promise<T> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return initial()
    throw error
  }
}
export async function atomicJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true })
    await rename(temp, file)
  } finally { await unlink(temp).catch(() => {}) }
}
export async function editJson<T, R>(file: string, initial: () => T, edit: (data: T) => R | Promise<R>): Promise<R> {
  return withLedgerWriteLock(file, async () => {
    const data = await readJson(file, initial)
    const result = await edit(data)
    await atomicJson(file, data)
    return result
  }, { timeoutMs: 3000 })
}
