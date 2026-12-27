import type { ExecutionReport } from './protocol.ts'
import type { TeamAttachment } from './team-assets.ts'

export interface TeamEndpoint { serverId: string; name: string; proof: string; endpoint: string }
export interface TeamAdmission { id: string; name: string; device: string; pairingCode: string; status: 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'revoked'; submittedAt: number; memberId?: string }
export type TeamMode = 'local' | 'server' | 'client'
export type TeamStatus = 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled'
export interface TeamMember { id: string; name: string; revoked: boolean; lastSeenAt?: number }
export interface TeamComment { id: string; author: string; text: string; at: number; source?: 'agent'; attempt?: string }
export interface TeamChecklistItem { text: string; checked: boolean; note?: string }
export interface TeamProgress {
  blocked: boolean
  waitingForHuman: boolean
  waitingReason?: string
  /** Latest explicit DoD snapshot from this grant; final result supersedes it. */
  checklist?: TeamChecklistItem[]
  /** Monotonic local task revision, reset with the grant. */
  localVersion?: number
}
/** Host-observed commit metadata, never worktree paths or commit subjects. */
export interface TeamGitRepository {
  repo: string
  branch: string
  baseCommit: string
  headCommit: string
  commits: string[]
  changedPaths: string[]
  dirtyPaths: string[]
  truncated: boolean
}
export interface TeamGitEvidence { repositories: TeamGitRepository[] }
export interface TeamDeliveryShare {
  executionId: string
  links: string[]
  patch?: string
  sharedAt: number
}
export interface TeamDeliveryPreview {
  patch?: string
  digest: string
  omitted: boolean
}
export interface TeamResult {
  executionId: string
  outcome: 'succeeded' | 'failed' | 'cancelled'
  report?: ExecutionReport
  gitEvidence?: TeamGitEvidence
  checklist: TeamChecklistItem[]
}
export interface TeamCard {
  id: string
  title: string
  description: string
  prompt: string
  project: string
  /** A private lane is visible only to its member and Leader. */
  lane: 'public' | string
  assignee?: string
  status: TeamStatus
  /** A canceled unpublished draft remains Leader-only. */
  unpublishedCanceled?: true
  version: number
  frozen?: 'revoked'
  attempt?: string
  dispatch?: 'claimed' | 'starting' | 'running' | 'settled'
  result?: TeamResult
  previousResults: TeamResult[]
  reviewFeedback?: TeamComment
  checklist: string[]
  comments: TeamComment[]
  /** Attachment metadata only; content is fetched through an authorized explicit action. */
  attachments?: TeamAttachment[]
  progress?: TeamProgress
  createdAt: number
  updatedAt: number
}
export interface TeamState {
  serverId: string
  memberId?: string
  members: TeamMember[]
  cards: TeamCard[]
}
export interface TeamMapping { workspaceId: string; auto: boolean }
export interface TeamTlsFiles { certPath: string; keyPath: string }
export interface TeamListenerConfig { host: string; tls?: TeamTlsFiles }
export interface TeamLocalState {
  /** Local management view only; never sent to members by the network authority. */
  listener?: TeamListenerConfig
  fingerprint?: string
  discoverable?: boolean
  admissions?: TeamAdmission[]
  pairing?: TeamAdmission
  pinned?: string
  mode: TeamMode
  serverUrl?: string
  port?: number
  connected: boolean
  error?: string
  /** Timestamp of the last durably cached authoritative view (display only). */
  cachedAt?: number
  /** Member wake stream availability; polling still works when false. */
  eventsConnected?: boolean
  state?: TeamState
  mappings: Record<string, TeamMapping>
  workspaces: Array<{ id: string; title: string }>
  jobs: Array<{ cardId: string; attempt: string; localId: string; phase: 'prepared' | 'dispatched' | 'synced' | 'stale'; error?: string; liveError?: string }>
}
