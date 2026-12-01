import assert from 'node:assert/strict'
import test from 'node:test'
import type { ComponentType } from 'react'
import type { CompanionInfo } from '../src/shared/companions.ts'
import type { ToolDefinition } from '../src/renderer/src/tools/types.ts'
import { mergeCompanionTools } from '../src/renderer/src/companion-tools.ts'

function tool(id: string): ToolDefinition {
  return { id, name: id, description: id, icon: 'spark', accent: '#888888', order: 1, component: () => null }
}
const inactive: CompanionInfo = {
  id: 'modelfarm', name: 'Model Farm', version: '0.2.0', sha256: 'a'.repeat(64),
  compressedBytes: 10, uncompressedBytes: 20, installedAt: '2026-11-29T00:00:00.000Z',
  signature: { algorithm: 'ed25519', keyId: 'test' },
  requirements: { application: 'toolbox-desktop', minVersion: '0.10.0', capabilities: ['toolbox-control'] },
  active: false
}

test('inactive companions do not alter the built-in tool catalog', () => {
  const merged = mergeCompanionTools([tool('modelfarm'), tool('network')], [inactive], () => () => null)
  assert.deepEqual(merged.map(item => item.id), ['modelfarm', 'network'])
})

test('an active MCP companion replaces the colliding legacy tool exactly once', () => {
  let factoryCalls = 0
  const Component = () => null
  const merged = mergeCompanionTools(
    [tool('network'), tool('modelfarm'), tool('notes')],
    [{ ...inactive, active: true }, { ...inactive, id: 'other', name: 'Other', active: false }],
    (id): ComponentType => { factoryCalls += 1; assert.equal(id, 'modelfarm'); return Component }
  )
  assert.deepEqual(merged.map(item => item.id), ['network', 'notes', 'modelfarm'])
  const companion = merged.at(-1)!
  assert.equal(companion.name, 'Model Farm')
  assert.equal(companion.component, Component)
  assert.equal(companion.companion, true)
  assert.equal(factoryCalls, 1)
})
