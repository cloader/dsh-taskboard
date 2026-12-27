import type { TeamView } from './team.ts'

const heading = 'DSH 团队邀请 · '

export function formatTeamInvite(view: Pick<TeamView, 'name' | 'endpoint' | 'proof'>): string {
  return [heading + view.name, view.endpoint, 'SHA-256 ' + view.proof,
    '在「团队协作 → Client · 连接团队」粘贴整段邀请，点击「一键申请加入」，再与负责人核对配对码。'].join('\n')
}

export type TeamInvite = { team: string; endpoint: string; proof: string }

/** Parse the public invitation locally. Never follow a URL or infer a missing pin. */
export function parseTeamInvite(text: string): TeamInvite | { error: string } {
  const lines = text.split(/\r\n?|\n/).map(s => s.trim()).filter(Boolean)
  const [title = '', address = ''] = lines
  // Older member-management invitations used a bare name and a server ID before the pin.
  const legacy = lines.length === 4 && /^[a-z0-9_-]{1,63}$/i.test(lines[2]!)
  const team = legacy ? title : title.startsWith(heading) ? title.slice(heading.length).trim() : ''
  if (!team || team.length > 64 || /[\x00-\x1f\x7f]/.test(team) ||
      lines.slice(3).some(line => /https?:\/\//i.test(line) || (!legacy && /^sha-?256/i.test(line)))) {
    return { error: '请粘贴一份完整的 DSH 团队邀请。' }
  }
  const match = /^https:\/\/((?:\d{1,3}\.){3}\d{1,3})(?::([1-9]\d{0,4}))?\/?$/i.exec(address)
  if (!match || match[1] === '0.0.0.0' || match[1]!.split('.').some(part => Number(part) > 255 || /^0\d/.test(part)) ||
      Number(match[2] ?? 443) > 65535) {
    return { error: '邀请中的地址无效，请使用 HTTPS 和 IPv4 地址。' }
  }
  const pin = /^SHA-256(?:\s*[:：]\s*|\s+)([a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.exec(lines[legacy ? 3 : 2] ?? '')
  if (!pin) return { error: '邀请缺少完整的 SHA-256 证书指纹，请让负责人重新复制。' }
  return { team, endpoint: new URL(address).origin, proof: pin[1]!.replaceAll(':', '').toUpperCase() }
}
