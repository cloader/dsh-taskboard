/** Explicit team wire DTOs. Local DSH tasks, sessions and filesystem paths stay on their host. */
export const TEAM_REQUEST_MAX_BYTES = 256 * 1024

export type TeamTask = {
  id: string
  title: string
  description: string
  prompt?: string
  urgency?: 'urgent' | 'normal' | 'relaxed'
  projectKey: string
  space: string
  assignee?: string
  holder?: string
  claimId?: string
  version: number
  status: string
  blocked: boolean
  waiting: boolean
  reason: string
  comments: string[]
  deliveredComments?: string[]
  checklist: { text: string; checked: boolean }[]
  runs: { id: string; member: string; outcome: string; report: string; sequence: number; claimId: string }[]
  reviewId?: string
  submittedAt?: number
  frozen?: string
  deleted?: boolean
}

export type TeamRequest = {
  id: string
  name: string
  device: string
  status: string
  source: string
  submittedAt: number
  decidedAt?: number
  member?: string
  pairingCode?: string
}

export type TeamBinding = { space: string; projectKey: string; workspaceId: string; automatic: boolean }
export type TeamEndpoint = { name: string; endpoint: string; proof: string; serverId: string }
export type TeamInterface = { name: string; address: string; private: boolean }

export type TeamView = {
  mode: 'local' | 'server' | 'client'
  serverId: string
  name: string
  endpoint: string
  discoverable: boolean
  identity: string
  requests: TeamRequest[]
  members: { id: string; name: string; active: boolean }[]
  tasks: TeamTask[]
  bindings: TeamBinding[]
  online: boolean
  error?: string
  pending: number
  servers?: { name: string; endpoint: string; proof: string }[]
  interfaces?: TeamInterface[]
  managedCertificate?: boolean
  certificateExpiresAt?: number
  proof?: string
  host?: string
  port?: number
}

export type TeamCommand = {
  op: string
  id?: string
  version?: number
  space?: string
  projectKey?: string
  member?: string
  title?: string
  description?: string
  prompt?: string
  urgency?: 'urgent' | 'normal' | 'relaxed'
  text?: string
  checklist?: string[]
  details?: {
    comments: { id: string; text: string }[]
    checklist: { id: string; index: number; checked: boolean; text: string; note?: string }[]
  }
  index?: number
  checked?: boolean
  claimId?: string
  runId?: string
  sequence?: number
  report?: string
  outcome?: string
  blocked?: boolean
  waiting?: boolean
  reason?: string
  target?: string
  device?: string
  name?: string
  source?: string
  endpoint?: string
  port?: number
  host?: string
  discoverable?: boolean
  workspaceId?: string
  automatic?: boolean
  mode?: string
  certificate?: string
  key?: string
  proof?: string
}
