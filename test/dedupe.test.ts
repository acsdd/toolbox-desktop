import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { executeDedupePlan, planDedupe } from '../src/main/services/dedupe.ts'

const execFileAsync = promisify(execFile)

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'toolbox-dedupe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function sameFile(first: string, second: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(first), lstat(second)])
  return a.dev === b.dev && a.ino === b.ino
}

test('plans only exact non-secret duplicates and preserves every path', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'nested-c.bin'), 'same')
  await writeFile(join(root, 'different.bin'), 'diff')
  await writeFile(join(root, 'unique.bin'), 'unique-size')
  await writeFile(join(root, '.env'), 'secret')
  await writeFile(join(root, '.env.local'), 'secret')
  await writeFile(join(root, 'credentials.json'), 'secret')

  const plan = await planDedupe(root, { stableSeconds: 0 })

  assert.equal(plan.groups.length, 1)
  assert.equal(plan.groups[0].canonical, 'a.bin')
  assert.deepEqual(plan.groups[0].aliases, ['nested-c.bin'])
  assert.equal(plan.groups[0].duplicateBytes, 4)
  assert.equal(plan.summary.excludedFiles, 3)
  assert.equal(await readFile(join(root, 'nested-c.bin'), 'utf8'), 'same')
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'nested-c.bin')), false)
})

test('omits paths that already share the canonical inode', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await link(join(root, 'a.bin'), join(root, 'b.bin'))
  await writeFile(join(root, 'c.bin'), 'same')

  const plan = await planDedupe(root, { stableSeconds: 0 })

  assert.equal(plan.groups.length, 1)
  assert.deepEqual(plan.groups[0].aliases, ['c.bin'])
  assert.equal(plan.groups[0].duplicateBytes, 4)
})

test('skips a file that changes while its hash is being calculated', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')

  const plan = await planDedupe(root, {
    stableSeconds: 0,
    onProgress: async progress => {
      if (progress.phase === 'hashing' && progress.current === 'b.bin') {
        await writeFile(join(root, 'b.bin'), 'changed-size')
      }
    }
  })

  assert.equal(plan.groups.length, 0)
  assert.equal(plan.summary.skippedFiles, 1)
  assert.ok(plan.warnings.some(warning => /changed/i.test(warning)))
})

test('executes verified hardlinks in place and is idempotent', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })

  const first = await executeDedupePlan(plan, plan.groups.map(group => group.id), { stableSeconds: 0 })
  const second = await executeDedupePlan(plan, plan.groups.map(group => group.id), { stableSeconds: 0 })

  assert.equal(first.status, 'completed')
  assert.equal(first.linkedAliases, 1)
  assert.equal(first.logicalBytesConsolidated, 4)
  assert.equal(second.status, 'completed')
  assert.equal(second.linkedAliases, 0)
  assert.equal(second.logicalBytesConsolidated, 0)
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'b.bin')), true)
  assert.equal(await readFile(join(root, 'b.bin'), 'utf8'), 'same')
})

test('counts one allocation when multiple alias paths already share an inode', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  await link(join(root, 'b.bin'), join(root, 'c.bin'))
  const plan = await planDedupe(root, { stableSeconds: 0 })

  assert.deepEqual(plan.groups[0].aliases, ['b.bin', 'c.bin'])
  assert.equal(plan.groups[0].duplicateBytes, 4)

  const result = await executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: 0 })

  assert.equal(result.status, 'completed')
  assert.equal(result.linkedAliases, 2)
  assert.equal(result.logicalBytesConsolidated, 4)
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'c.bin')), true)
})

test('leaves a changed alias untouched and reports a failed execution', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  await writeFile(join(root, 'b.bin'), 'diff')

  const result = await executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: 0 })

  assert.equal(result.status, 'failed')
  assert.match(result.error ?? '', /hash mismatch/i)
  assert.equal(await readFile(join(root, 'b.bin'), 'utf8'), 'diff')
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'b.bin')), false)
})

test('revalidates the canonical source after hashing aliases', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })

  const result = await executeDedupePlan(plan, [plan.groups[0].id], {
    stableSeconds: 0,
    onProgress: async progress => {
      if (progress.current === 'b.bin') await writeFile(join(root, 'a.bin'), 'diff')
    }
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.linkedAliases, 0)
  assert.equal(await readFile(join(root, 'a.bin'), 'utf8'), 'diff')
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'b.bin')), false)
})

test('rejects excluded and escaping paths even in a forged plan', async t => {
  const root = await fixture(t)
  await writeFile(join(root, '.env'), 'same')
  await writeFile(join(root, 'a.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  const forged = {
    ...plan,
    groups: [{
      id: 'forged',
      canonical: '.env',
      aliases: ['a.bin'],
      size: 4,
      sha256: '0'.repeat(64),
      duplicateBytes: 4
    }]
  }

  const excluded = await executeDedupePlan(forged, ['forged'], { stableSeconds: 0 })
  const escaping = await executeDedupePlan({
    ...forged,
    groups: [{ ...forged.groups[0], canonical: '../outside.bin' }]
  }, ['forged'], { stableSeconds: 0 })

  assert.equal(excluded.status, 'failed')
  assert.match(excluded.error ?? '', /excluded/i)
  assert.equal(escaping.status, 'failed')
  assert.match(escaping.error ?? '', /outside|path/i)
  assert.equal(await sameFile(join(root, '.env'), join(root, 'a.bin')), false)
})

test('rejects unstable future-dated files and invalid stability values', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  const future = new Date(Date.now() + 60_000)
  await utimes(join(root, 'b.bin'), future, future)

  const result = await executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: 300 })
  await assert.rejects(
    executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: Number.NaN }),
    /finite/i
  )

  assert.equal(result.status, 'failed')
  assert.match(result.error ?? '', /stable|future/i)
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'b.bin')), false)
})

test('cancels before replacing any aliases', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  const controller = new AbortController()

  const result = await executeDedupePlan(plan, [plan.groups[0].id], {
    stableSeconds: 0,
    signal: controller.signal,
    onProgress: async progress => {
      if (progress.current === 'b.bin') controller.abort()
    }
  })

  assert.equal(result.status, 'cancelled')
  assert.equal(result.linkedAliases, 0)
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'b.bin')), false)
})

test('skips symbolic links rather than following them outside the folder', async t => {
  const root = await fixture(t)
  const outside = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(outside, 'outside.bin'), 'same')
  await symlink(join(outside, 'outside.bin'), join(root, 'linked.bin'), 'file').catch(() => {})

  const plan = await planDedupe(root, { stableSeconds: 0 })

  assert.equal(plan.groups.length, 0)
  assert.ok(plan.summary.skippedEntries >= 1 || plan.summary.scannedFiles === 1)
})

test('refuses candidate files with NTFS alternate data streams', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t)
  const alias = join(root, 'b.bin')
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(alias, 'same')
  await writeFile(`${alias}:review-stream`, 'unique stream data')

  const plan = await planDedupe(root, { stableSeconds: 0 })

  assert.equal(plan.groups.length, 0)
  assert.equal(plan.summary.skippedFiles, 1)
  assert.ok(plan.warnings.some(warning => /alternate data stream/i.test(warning)))
  assert.equal(await readFile(`${alias}:review-stream`, 'utf8'), 'unique stream data')
  assert.equal(await sameFile(join(root, 'a.bin'), alias), false)
})

test('rejects an alternate data stream added after planning', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t)
  const alias = join(root, 'b.bin')
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(alias, 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  await writeFile(`${alias}:review-stream`, 'late stream data')

  const result = await executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: 0 })

  assert.equal(result.status, 'failed')
  assert.match(result.error ?? '', /alternate data stream/i)
  assert.equal(result.linkedAliases, 0)
  assert.equal(await readFile(`${alias}:review-stream`, 'utf8'), 'late stream data')
  assert.equal(await sameFile(join(root, 'a.bin'), alias), false)
})

test('rejects a parent directory replaced by a junction after planning', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t)
  const outside = await fixture(t)
  const nested = join(root, 'nested')
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(outside, 'b.bin'), 'same')
  await mkdir(nested)
  await writeFile(join(nested, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  await rm(nested, { recursive: true, force: true })
  await symlink(outside, nested, 'junction')

  const result = await executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: 0 })

  assert.equal(result.status, 'failed')
  assert.match(result.error ?? '', /shortcut|junction|reparse|direct/i)
  assert.equal(result.linkedAliases, 0)
  assert.equal(await sameFile(join(root, 'a.bin'), join(outside, 'b.bin')), false)
  assert.equal(await readFile(join(outside, 'b.bin'), 'utf8'), 'same')
})

test('honors cancellation after the final checks and before replacement', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  const controller = new AbortController()

  const result = await executeDedupePlan(plan, [plan.groups[0].id], {
    stableSeconds: 0,
    signal: controller.signal,
    onProgress: async progress => {
      if (progress.current !== 'b.bin') return
      const entries = await readdir(root)
      if (entries.some(entry => entry.startsWith('.toolbox-dedupe-link-'))) controller.abort()
    }
  })

  assert.equal(result.status, 'cancelled')
  assert.equal(result.linkedAliases, 0)
  assert.equal(await sameFile(join(root, 'a.bin'), join(root, 'b.bin')), false)
  assert.equal((await readdir(root)).some(entry => entry.startsWith('.toolbox-dedupe-link-')), false)
})

test('does not group duplicates with different NTFS permissions', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t)
  const alias = join(root, 'b.bin')
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(alias, 'same')
  await execFileAsync('icacls', [alias, '/grant', '*S-1-1-0:(R)'])

  const plan = await planDedupe(root, { stableSeconds: 0 })

  assert.equal(plan.groups.length, 0)
  assert.ok(plan.warnings.some(warning => /permissions/i.test(warning)))
  assert.equal(await sameFile(join(root, 'a.bin'), alias), false)
})

test('rejects NTFS permissions changed after planning', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t)
  const alias = join(root, 'b.bin')
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(alias, 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  await execFileAsync('icacls', [alias, '/grant', '*S-1-1-0:(R)'])

  const result = await executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: 0 })

  assert.equal(result.status, 'failed')
  assert.match(result.error ?? '', /permissions|security|acl/i)
  assert.equal(await sameFile(join(root, 'a.bin'), alias), false)
})

test('rejects an alternate data stream added after execution preflight', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t)
  const alias = join(root, 'b.bin')
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(alias, 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })
  let aliasSeen = false
  let streamAdded = false

  const result = await executeDedupePlan(plan, [plan.groups[0].id], {
    stableSeconds: 0,
    onProgress: async progress => {
      if (progress.current === 'b.bin') aliasSeen = true
      if (aliasSeen && progress.current === 'a.bin' && !streamAdded) {
        streamAdded = true
        await writeFile(`${alias}:late-stream`, 'late stream data')
      }
    }
  })

  assert.equal(streamAdded, true)
  assert.equal(result.status, 'failed')
  assert.match(result.error ?? '', /alternate data stream/i)
  assert.equal(result.linkedAliases, 0)
  assert.equal(await readFile(`${alias}:late-stream`, 'utf8'), 'late stream data')
  assert.equal(await sameFile(join(root, 'a.bin'), alias), false)
})

test('rejects an ancestor of the planned root replaced by a junction', { skip: process.platform !== 'win32' }, async t => {
  const container = await fixture(t)
  const outside = await fixture(t)
  const parent = join(container, 'parent')
  const root = join(parent, 'corpus')
  const outsideParent = join(outside, 'parent')
  const outsideRoot = join(outsideParent, 'corpus')
  await mkdir(root, { recursive: true })
  await mkdir(outsideRoot, { recursive: true })
  await writeFile(join(root, 'a.bin'), 'same')
  await writeFile(join(root, 'b.bin'), 'same')
  await writeFile(join(outsideRoot, 'a.bin'), 'same')
  await writeFile(join(outsideRoot, 'b.bin'), 'same')
  const plan = await planDedupe(root, { stableSeconds: 0 })

  await rm(parent, { recursive: true, force: true })
  await symlink(outsideParent, parent, 'junction')

  await assert.rejects(
    executeDedupePlan(plan, [plan.groups[0].id], { stableSeconds: 0 }),
    /shortcut|junction|reparse|direct/i
  )

  assert.equal(await sameFile(join(outsideRoot, 'a.bin'), join(outsideRoot, 'b.bin')), false)
  assert.equal(await readFile(join(outsideRoot, 'b.bin'), 'utf8'), 'same')
})
