export type DedupePhase = 'scanning' | 'hashing' | 'linking' | 'complete' | 'cancelled' | 'failed'

export interface DedupeProgress {
  phase: DedupePhase
  completed: number
  total: number
  bytes: number
  totalBytes: number
  current: string | null
  groupsCompleted: number
  groupsTotal: number
}

export interface DedupeGroup {
  id: string
  canonical: string
  aliases: string[]
  size: number
  sha256: string
  duplicateBytes: number
}

export interface DedupePlanSummary {
  scannedFiles: number
  excludedFiles: number
  skippedEntries: number
  skippedFiles: number
  candidateFiles: number
  hashedFiles: number
  groups: number
  aliases: number
  duplicateBytes: number
  truncated: boolean
}

export interface DedupePlan {
  id: string
  root: string
  stableSeconds: number
  createdAt: number
  summary: DedupePlanSummary
  groups: DedupeGroup[]
  warnings: string[]
}

export interface DedupeExecutionResult {
  planId: string
  status: 'completed' | 'partial' | 'cancelled' | 'failed'
  groupsProcessed: number
  linkedAliases: number
  skippedAliases: number
  logicalBytesConsolidated: number
  warnings: string[]
  error: string | null
}

export interface DedupePlanInput {
  path: string
  stableSeconds: number
}

export interface DedupeExecuteInput {
  id: string
  groupIds: string[]
}
