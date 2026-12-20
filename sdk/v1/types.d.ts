// POTaskUHA Extension API v1. IDs and digests are strings, never numbers.
export type Permission = 'task.read' | 'build.summary' | 'proposal.create' | 'task.priority'
export interface Manifest {
  api: 1
  id: string
  version: string
  mode: 'rule' | 'external'
  on: 'build.linked'
  requires: Permission[]
  when: {
    platform: string
    task_type: string
    provenance: 'confirmed'
    priority?: string
  }
  propose: { kind: 'comment.add', template: string }
}
export interface BuildLinked {
  schema_version: 1
  event_id: string
  project_id: string
  sequence: number
  kind: 'build.linked'
  task_id: string
  revision: number
  occurred_at: string
  candidate_id: string
  task_key: string
  task_type: string
  platform: string
  provenance: string
  sha256?: string | null
  attempt_id?: string | null
  priority?: string
}
export interface ExtensionPackage {
  manifest: Manifest
  template: string
  tests: { event: BuildLinked, expected: string | null }[]
}
export interface DeliveryPage {
  items: BuildLinked[]
  next_since: number
  package_sha256: string
}
export interface ProposalRequest { text: string }
export interface ProposalReceipt { id: string, status: string }
