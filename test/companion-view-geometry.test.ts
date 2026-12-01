import assert from 'node:assert/strict'
import test from 'node:test'
import { companionViewBounds } from '../src/renderer/src/companion-view-geometry.ts'

test('companion view geometry uses content-relative DIP bounds and stays positive', () => {
  assert.deepEqual(companionViewBounds({ x: 12.4, y: 80.6, width: 801.8, height: 503.2 }), {
    x: 12, y: 81, width: 801, height: 503
  })
  assert.deepEqual(companionViewBounds({ x: -0.2, y: 0, width: 0, height: 0 }), {
    x: 0, y: 0, width: 1, height: 1
  })
})
