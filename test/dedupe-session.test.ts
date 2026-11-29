import assert from 'node:assert/strict'
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DedupeSession } from '../src/main/services/dedupe-session.ts'

test('owns plans server-side and reports progress while rejecting concurrent scans', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dedupe-session-plan-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  await writeFile(join(folder, 'a.bin'), 'duplicate')
  await writeFile(join(folder, 'b.bin'), 'duplicate')
  const session = new DedupeSession()

  const pending = session.createPlan('plan-job', { path: folder, stableSeconds: 0 })
  assert.equal(session.busy, true)
  assert.equal(session.progress('plan-job')?.phase, 'scanning')
  await assert.rejects(
    session.createPlan('another-job', { path: folder, stableSeconds: 0 }),
    /already running/i
  )
  const plan = await pending
  assert.ok(plan)
  assert.equal(plan.root, folder)
  assert.equal(plan.summary.groups, 1)
  assert.equal(session.progress('plan-job'), null)
  assert.equal(session.busy, false)
  await assert.rejects(
    session.execute({ id: 'renderer-forged-plan', groupIds: [plan.groups[0].id] }),
    /scan the folder again/i
  )
})

test('cancels execution without linking and then executes the retained plan', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dedupe-session-run-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const canonical = join(folder, 'a.bin')
  const alias = join(folder, 'b.bin')
  await writeFile(canonical, 'duplicate')
  await writeFile(alias, 'duplicate')
  const session = new DedupeSession()
  const plan = await session.createPlan('plan-job', { path: folder, stableSeconds: 0 })
  assert.ok(plan)

  const before = await Promise.all([lstat(canonical), lstat(alias)])
  const pending = session.execute({ id: plan.id, groupIds: [plan.groups[0].id] })
  assert.equal(session.cancel(plan.id), true)
  const cancelled = await pending
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.linkedAliases, 0)
  assert.notEqual((await lstat(canonical)).ino, (await lstat(alias)).ino)
  assert.equal(before[0].ino === before[1].ino, false)

  const completed = await session.execute({ id: plan.id, groupIds: [plan.groups[0].id] })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.linkedAliases, 1)
  assert.equal(completed.logicalBytesConsolidated, 9)
  assert.equal((await lstat(canonical)).ino, (await lstat(alias)).ino)
})

test('rejects invalid jobs and unknown cancellation without disturbing a retained plan', async () => {
  const session = new DedupeSession()
  await assert.rejects(session.createPlan('', { path: '', stableSeconds: 0 }), /job/i)
  assert.equal(session.cancel('unknown'), false)
  assert.equal(session.progress('unknown'), null)
  await assert.rejects(session.execute({ id: 'unknown', groupIds: [] }), /scan the folder again/i)
})
