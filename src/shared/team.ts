import type { ExecutionReport } from './protocol.ts'

export type TeamMode = 'local' | 'server' | 'client'
export type TeamStatus = 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled'
export interface TeamMember { id: string; name: string; revoked: boolean; lastSeenAt?: number }
export interface TeamComment { id: string; author: string; text: string; at: number }
export interface TeamResult {
  executionId: string
  outcome: 'succeeded' | 'failed' | 'cancelled'
  report?: ExecutionReport
  checklist: Array<{ text: string; checked: boolean }>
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
  attempt?: string
  dispatch?: 'claimed' | 'starting' | 'running' | 'settled'
  result?: TeamResult
  previousResults: TeamResult[]
  reviewFeedback?: TeamComment
  checklist: string[]
  comments: TeamComment[]
  progress?: { blocked: boolean; waitingForHuman: boolean }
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
  mode: TeamMode
  serverUrl?: string
  port?: number
  connected: boolean
  error?: string
  state?: TeamState
  mappings: Record<string, TeamMapping>
  workspaces: Array<{ id: string; title: string }>
  jobs: Array<{ cardId: string; attempt: string; localId: string; phase: 'prepared' | 'dispatched' | 'synced' | 'stale'; error?: string }>
}
