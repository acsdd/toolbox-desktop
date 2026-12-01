import assert from 'node:assert/strict'
import test from 'node:test'
import { createCompanionControlBridge } from '../src/preload/companion-control.ts'

test('companion preload exposes only scoped control results and wraps IPC failures', async () => {
  const calls: unknown[][] = []
  const bridge = createCompanionControlBridge(async (...args: unknown[]) => {
    calls.push(args)
    if (args[1] === 'status') return { machine: { cores: 8 } }
    throw new Error('Model Farm is unavailable')
  })
  assert.deepEqual(Object.keys(bridge), ['call'])
  assert.deepEqual(await bridge.call('status', { forceDetect: true }), {
    ok: true, value: { machine: { cores: 8 } }
  })
  assert.deepEqual(calls[0], ['companion:control', 'status', { forceDetect: true }])
  assert.deepEqual(await bridge.call('catalog', {}), {
    ok: false, error: 'Model Farm is unavailable'
  })
  assert.equal('send' in bridge, false)
  assert.equal('invoke' in bridge, false)
})
