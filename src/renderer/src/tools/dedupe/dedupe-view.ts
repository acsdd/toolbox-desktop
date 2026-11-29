import type { DedupeGroup, DedupeProgress } from '@shared/dedupe'

export interface DedupeSelectionSummary {
  groups: number
  aliases: number
  duplicateBytes: number
}

export function summarizeSelection(
  groups: DedupeGroup[],
  selectedIds: Iterable<string>
): DedupeSelectionSummary {
  const selected = new Set(selectedIds)
  const summary: DedupeSelectionSummary = { groups: 0, aliases: 0, duplicateBytes: 0 }
  for (const group of groups) {
    if (!selected.has(group.id)) continue
    summary.groups++
    summary.aliases += group.aliases.length
    summary.duplicateBytes += group.duplicateBytes
  }
  return summary
}

export function progressPercentage(progress: DedupeProgress): number {
  if (progress.phase === 'hashing' && progress.totalBytes > 0) {
    return Math.min(100, Math.max(0, (progress.bytes / progress.totalBytes) * 100))
  }
  if (progress.phase === 'linking' && progress.groupsTotal > 0) {
    return Math.min(100, Math.max(0, (progress.groupsCompleted / progress.groupsTotal) * 100))
  }
  return 0
}
