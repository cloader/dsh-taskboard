import { X509Certificate } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { TeamInterface } from '../shared/team.ts'
import { withLedgerWriteLock } from './ledger-lock.ts'
import { readState, saveState } from './team-ledger.ts'

export function teamInterfaces(list = networkInterfaces): TeamInterface[] {
  const found = new Map<string, TeamInterface>()
  try {
    for (const [name, entries] of Object.entries(list())) {
      for (const { address, internal, family } of entries ?? []) {
        if (internal || family !== 'IPv4' || !isIPv4(address) || /^(0\.|127\.|169\.254\.)/.test(address) || found.has(address)) continue
        const lan = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)
        found.set(address, { name, address, private: lan })
      }
    }
  } catch { /* Manual entry remains available if the OS cannot enumerate adapters. */ }
  const rank = (item: TeamInterface) => (item.private ? 0 : 2) + Number(/virtual|vethernet|vmware|docker|wsl|vpn|tun|tailscale|虚拟/i.test(item.name))
  return [...found.values()].sort((a, b) => rank(a) - rank(b))
}

// A single atomic, owner-only file keeps the key with its certificate. Team clients
// pin the leaf fingerprint, so changing a name, interface or port must not reissue it.
export async function managedCertificate(file: string, host: string) {
  return withLedgerWriteLock(file, async () => {
    const saved = await readState<{ cert: string; key: string } | undefined>(file, () => undefined)
    if (saved && Date.parse(new X509Certificate(saved.cert).validTo) > Date.now()) {
      return [Buffer.from(saved.cert), Buffer.from(saved.key)] as const
    }
    const { generate } = await import('selfsigned')
    const pair = await generate([{ name: 'commonName', value: 'DSH Taskboard' }], {
      keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
      notBeforeDate: new Date(Date.now() - 300_000),
      notAfterDate: new Date(Date.now() + 365 * 86_400_000),
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 7, ip: host }] },
      ],
    })
    await saveState(file, { cert: pair.cert, key: pair.private })
    return [Buffer.from(pair.cert), Buffer.from(pair.private)] as const
  }, { timeoutMs: 10_000 })
}
