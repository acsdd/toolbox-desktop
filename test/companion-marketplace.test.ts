import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { CompanionInfo } from '../src/shared/companions.ts'
import { createDesktopCompanionMarketplace } from '../src/main/services/companion-marketplace.ts'

const sha256 = 'a'.repeat(64)
const host = { application: 'toolbox-desktop' as const, version: '0.10.0', capabilities: ['toolbox-control'] }
const artifact = {
  format: 'toolbox-widget', version: 1, sha256, compressedBytes: 123, uncompressedBytes: 456,
  signature: { algorithm: 'ed25519', keyId: 'release-key', value: 'signature' }
}
const registryModule = {
  id: 'modelfarm', type: 'widget', name: 'Model Farm', version: '0.2.0',
  requirements: { application: 'toolbox-desktop', minVersion: '0.10.0', capabilities: ['toolbox-control'] },
  source: { kind: 'bundled-companion', reference: 'toolbox-mcp:modelfarm.twidget' },
  activationPolicy: 'explicit', aliases: ['llamafarm'], artifact
}
const companion: CompanionInfo = {
  id: 'modelfarm', name: 'Model Farm', version: '0.2.0', sha256,
  compressedBytes: 123, uncompressedBytes: 456, installedAt: '2026-11-29T00:00:00.000Z',
  signature: { algorithm: 'ed25519', keyId: 'release-key' }, requirements: registryModule.requirements,
  active: false
}
const fileName = `0.2.0-${sha256}.twidget`
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' }
})
const roots: string[] = []
let sequence = 0

before(async () => { roots.push(await mkdtemp(join(tmpdir(), 'desktop-marketplace-'))) })
after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))) })

async function fixture(overrides: {
  result?: Record<string, unknown> | ((stagedPath: string) => Record<string, unknown>)
  list?: Record<string, unknown>
  fetch?: typeof fetch
  size?: number
} = {}) {
  const root = join(roots[0]!, `fixture-${++sequence}`)
  const stagingRoot = join(root, 'staging')
  const stagedPath = join(stagingRoot, 'modelfarm', fileName)
  await mkdir(join(stagingRoot, 'modelfarm'), { recursive: true })
  await writeFile(stagedPath, Buffer.alloc(overrides.size ?? 123))
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const installs: Array<{ bytes: Uint8Array; expected: unknown }> = []
  const fetchImpl = overrides.fetch ?? (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.endsWith('/api/marketplace/list')) return json(overrides.list ?? { modules: [registryModule] })
    const result = typeof overrides.result === 'function' ? overrides.result(stagedPath) : overrides.result
    return json(result ?? {
      moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true,
      companion: { id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456, path: stagedPath }
    })
  })
  const marketplace = createDesktopCompanionMarketplace({
    host,
    stagingRoot,
    fetch: fetchImpl as typeof fetch,
    service: {
      installBytes: async (bytes: Uint8Array, expected: unknown) => {
        installs.push({ bytes, expected })
        return companion
      }
    }
  })
  return { marketplace, calls, installs, root, stagingRoot, stagedPath }
}

test('stages the canonical Model Farm companion and installs its bounded bytes without activation', async () => {
  const { marketplace, calls, installs, stagedPath } = await fixture()
  const installed = await marketplace.installModelFarm('llamafarm')
  assert.deepEqual(installed, companion)
  assert.equal(installs.length, 1)
  assert.equal(installs[0]?.bytes.byteLength, 123)
  assert.deepEqual(installs[0]?.expected, {
    id: 'modelfarm', version: '0.2.0', sha256,
    compressedBytes: 123, uncompressedBytes: 456
  })
  assert.deepEqual(calls.map(call => call.url), [
    'http://127.0.0.1:3851/api/marketplace/list',
    'http://127.0.0.1:3851/api/marketplace/install-desktop'
  ])
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), { id: 'modelfarm', host })
  assert.equal(calls.every(call => call.init?.redirect === 'error'), true)
  assert.equal(stagedPath.includes(fileName), true)
})

test('installs from the MCP authoritative staging root instead of the Desktop extraction root', async () => {
  const root = join(roots[0]!, `mcp-staging-${++sequence}`)
  const mcpStagingRoot = join(root, 'mcp', 'companions')
  const desktopStagingRoot = join(root, 'desktop', 'companions', 'staging')
  const stagedPath = join(mcpStagingRoot, 'modelfarm', fileName)
  await mkdir(join(mcpStagingRoot, 'modelfarm'), { recursive: true })
  await writeFile(stagedPath, Buffer.alloc(123))
  const installs: Uint8Array[] = []
  const marketplace = createDesktopCompanionMarketplace({
    host,
    stagingRoot: desktopStagingRoot,
    fetch: async input => String(input).endsWith('/api/marketplace/list')
      ? json({ modules: [registryModule] })
      : json({
          moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true,
          companion: {
            id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456,
            path: stagedPath, stagingRoot: mcpStagingRoot
          }
        }),
    service: {
      installBytes: async bytes => {
        installs.push(bytes)
        return companion
      }
    }
  })

  await marketplace.installModelFarm()
  assert.equal(installs.length, 1)
  assert.equal(installs[0]?.byteLength, 123)
})

test('rejects incomplete staging responses before invoking signed installation', async () => {
  for (const result of [
    { moduleId: 'modelfarm', status: 'installed', desktopActionRequired: false, companion: null },
    { moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true, companion: null },
    { moduleId: 'other', status: 'ready-for-desktop', desktopActionRequired: true,
      companion: { id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456, path: 'unused' } }
  ]) {
    const { marketplace, installs } = await fixture({ result })
    await assert.rejects(() => marketplace.installModelFarm(), /ready-for-desktop|companion|module/i)
    assert.deepEqual(installs, [])
  }
})

test('rejects staged metadata that disagrees with the discovered registry artifact', async () => {
  for (const mutate of [
    (value: Record<string, unknown>) => ({ ...value, id: 'other' }),
    (value: Record<string, unknown>) => ({ ...value, version: '9.9.9' }),
    (value: Record<string, unknown>) => ({ ...value, sha256: 'b'.repeat(64) }),
    (value: Record<string, unknown>) => ({ ...value, compressedBytes: 124 }),
    (value: Record<string, unknown>) => ({ ...value, uncompressedBytes: 457 }),
    (value: Record<string, unknown>) => ({ ...value, path: 'relative.twidget' }),
    (value: Record<string, unknown>) => ({ ...value, stagingRoot: 'relative-staging' })
  ]) {
    const { marketplace, installs, stagedPath } = await fixture()
    const staged = { id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456, path: stagedPath }
    const result = { moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true, companion: mutate(staged) }
    const rejected = await fixture({ result })
    await assert.rejects(() => rejected.marketplace.installModelFarm(), /metadata|path|mismatch|absolute/i)
    assert.deepEqual(rejected.installs, [])
    assert.deepEqual(installs, [])
  }
})

test('confines staged artifacts to the authoritative regular-file staging location', async () => {
  const outside = await fixture()
  const outsidePath = join(outside.root, fileName)
  await writeFile(outsidePath, Buffer.alloc(123))
  const escaped = await fixture({ result: path => ({
    moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true,
    companion: { id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456, path: outsidePath }
  }) })
  await assert.rejects(() => escaped.marketplace.installModelFarm(), /staging|outside|confined/i)
  assert.deepEqual(escaped.installs, [])

  const unc = await fixture({ result: () => ({
    moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true,
    companion: { id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456,
      path: `\\\\server\\share\\modelfarm\\${fileName}` }
  }) })
  await assert.rejects(() => unc.marketplace.installModelFarm(), /UNC|staging|absolute|path/i)
  assert.deepEqual(unc.installs, [])

  const wrongRoot = await fixture({ result: path => ({
    moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true,
    companion: {
      id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456,
      path, stagingRoot: join(outside.root, 'different-staging-root')
    }
  }) })
  await assert.rejects(() => wrongRoot.marketplace.installModelFarm(), /staging|outside|confined/i)
  assert.deepEqual(wrongRoot.installs, [])

  const uncRoot = await fixture({ result: path => ({
    moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true,
    companion: {
      id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456,
      path, stagingRoot: `\\\\server\\share\\companions`
    }
  }) })
  await assert.rejects(() => uncRoot.marketplace.installModelFarm(), /UNC|staging|absolute|path/i)
  assert.deepEqual(uncRoot.installs, [])
})

test('rejects a staging junction that resolves outside the staging root', async () => {
  const { marketplace, installs, root, stagingRoot, stagedPath } = await fixture()
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, fileName), Buffer.alloc(123))
  await rm(join(stagingRoot, 'modelfarm'), { recursive: true, force: true })
  await symlink(outside, join(stagingRoot, 'modelfarm'), 'junction')
  const escaped = createDesktopCompanionMarketplace({
    host,
    stagingRoot,
    fetch: async input => String(input).endsWith('/api/marketplace/list')
      ? json({ modules: [registryModule] })
      : json({ moduleId: 'modelfarm', status: 'ready-for-desktop', desktopActionRequired: true,
          companion: { id: 'modelfarm', version: '0.2.0', sha256, compressedBytes: 123, uncompressedBytes: 456, path: stagedPath } }),
    service: { installBytes: async () => { throw new Error('must not install') } }
  })

  await assert.rejects(() => escaped.installModelFarm(), /staging|outside|resolved|junction/i)
  assert.deepEqual(installs, [])
  assert.equal(typeof marketplace.installModelFarm, 'function')
})

test('rejects incorrectly sized or non-regular staged files before signed installation', async () => {
  const oversized = await fixture({ size: 124 })
  await assert.rejects(() => oversized.marketplace.installModelFarm(), /too large|compressed limit/i)
  assert.deepEqual(oversized.installs, [])

  const undersized = await fixture({ size: 122 })
  await assert.rejects(() => undersized.marketplace.installModelFarm(), /size|compressed|metadata/i)
  assert.deepEqual(undersized.installs, [])

  const directory = await fixture()
  await rm(directory.stagedPath)
  await mkdir(directory.stagedPath)
  await assert.rejects(() => directory.marketplace.installModelFarm(), /regular|file/i)
  assert.deepEqual(directory.installs, [])
})

test('rejects non-loopback endpoints before making a request', () => {
  let requests = 0
  assert.throws(() => createDesktopCompanionMarketplace({
    host,
    stagingRoot: join(tmpdir(), 'unused-companion-staging'),
    baseUrl: 'https://example.com',
    fetch: async () => { requests += 1; return json({}) },
    service: { installBytes: async () => companion }
  }), /loopback/i)
  assert.equal(requests, 0)
})

test('bounds stalled response bodies with the marketplace timeout', async () => {
  let requestSignal: AbortSignal | undefined
  let bodyCancelled = false
  const fetchImpl: typeof fetch = async (_input, init) => {
    requestSignal = init?.signal ?? undefined
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"modules":'))
      },
      cancel() { bodyCancelled = true }
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const marketplace = createDesktopCompanionMarketplace({
    host,
    stagingRoot: join(tmpdir(), 'unused-companion-staging'),
    timeoutMs: 25,
    fetch: fetchImpl,
    service: { installBytes: async () => companion }
  })

  await assert.rejects(() => marketplace.installModelFarm(), /timed out|timeout|abort/i)
  assert.equal(requestSignal?.aborted, true)
  assert.equal(bodyCancelled, true)
})

test('rejects redirects and oversized responses without returning partial data', async () => {
  const redirected = await fixture({ fetch: async (_input, init) => {
    assert.equal(init?.redirect, 'error')
    throw new TypeError('redirect was requested')
  } })
  await assert.rejects(() => redirected.marketplace.installModelFarm(), /unavailable|redirect/i)

  const oversized = createDesktopCompanionMarketplace({
    host,
    stagingRoot: join(tmpdir(), 'unused-companion-staging'),
    maxResponseBytes: 32,
    fetch: async () => json({ modules: [], padding: 'x'.repeat(100) }),
    service: { installBytes: async () => companion }
  })
  await assert.rejects(() => oversized.installModelFarm(), /too large/i)
})
