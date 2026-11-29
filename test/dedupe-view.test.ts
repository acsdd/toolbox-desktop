import assert from 'node:assert/strict'
import test from 'node:test'
import type { DedupeGroup, DedupeProgress } from '../src/shared/dedupe.ts'
import { progressPercentage, summarizeSelection } from '../src/renderer/src/tools/dedupe/dedupe-view.ts'

function group(id: string, duplicateBytes: number, aliases = 2): DedupeGroup {
  return {
    id,
    canonical: `${id}/source.bin`,
    aliases: Array.from({ length: aliases }, (_, index) => `${id}/alias-${index}.bin`),
    size: 10,
    sha256: 'a'.repeat(64),
    duplicateBytes
  }
}

test('summarizes selected groups without inventing savings from alias path counts', () => {
  const groups = [group('one', 10, 3), group('two', 20, 1), group('three', 30)]
  assert.deepEqual(summarizeSelection(groups, ['one', 'two', 'one', 'unknown']), {
    groups: 2,
    aliases: 4,
    duplicateBytes: 30
  })
  assert.deepEqual(summarizeSelection(groups, []), { groups: 0, aliases: 0, duplicateBytes: 0 })
})

test('reports byte progress while hashing and group progress while linking', () => {
  const base: DedupeProgress = {
    phase: 'hashing',
    completed: 1,
    total: 4,
    bytes: 25,
    totalBytes: 100,
    current: 'source.bin',
    groupsCompleted: 0,
    groupsTotal: 0
  }
  assert.equal(progressPercentage(base), 25)
  assert.equal(progressPercentage({
    ...base,
    phase: 'linking',
    bytes: 0,
    totalBytes: 0,
    completed: 6,
    total: 4,
    groupsCompleted: 1,
    groupsTotal: 4
  }), 25)
  assert.equal(progressPercentage({ ...base, phase: 'scanning', total: 50_000, completed: 10 }), 0)
  assert.equal(progressPercentage({ ...base, totalBytes: 0 }), 0)
})
