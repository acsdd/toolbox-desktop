import assert from 'node:assert/strict'
import test from 'node:test'
import { createCompanionMountLeases } from '../src/renderer/src/companion-mount-leases.ts'

test('only the current companion mount lease may release or complete', () => {
  const leases = createCompanionMountLeases()
  const first = leases.acquire('modelfarm')
  const replacement = leases.acquire('modelfarm')
  const other = leases.acquire('other')

  assert.equal(leases.isCurrent('modelfarm', first), false)
  assert.equal(leases.isCurrent('modelfarm', replacement), true)
  assert.equal(leases.release('modelfarm', first), false)
  assert.equal(leases.isCurrent('modelfarm', replacement), true)
  assert.equal(leases.release('modelfarm', replacement), true)
  assert.equal(leases.release('modelfarm', replacement), false)
  assert.equal(leases.isCurrent('other', other), true)
})
