import assert from 'node:assert/strict'
import test from 'node:test'
import { acquirePrimaryInstance, focusExistingWindow } from '../src/main/services/single-instance.ts'

test('a secondary Desktop process quits before startup services are registered', () => {
  let quit = 0
  const acquired = acquirePrimaryInstance({
    requestSingleInstanceLock: () => false,
    quit: () => { quit += 1 }
  })
  assert.equal(acquired, false)
  assert.equal(quit, 1)
})

test('the primary process keeps running and second-instance events focus its window', () => {
  let quit = 0
  assert.equal(acquirePrimaryInstance({
    requestSingleInstanceLock: () => true,
    quit: () => { quit += 1 }
  }), true)
  assert.equal(quit, 0)

  const calls: string[] = []
  focusExistingWindow({
    isMinimized: () => true,
    restore: () => { calls.push('restore') },
    show: () => { calls.push('show') },
    focus: () => { calls.push('focus') }
  })
  assert.deepEqual(calls, ['restore', 'show', 'focus'])
  focusExistingWindow(undefined)
})
