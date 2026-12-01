import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createTwidgetManifest,
  createTwidgetSignatureDocument,
  packTwidget,
  twidgetSigningPayload,
  type TrustedKey
} from '@toolbox/widgets'
import {
  createCompanionService,
  resolveCompanionAsset,
  type CompanionServiceOptions
} from '../src/main/services/companions.ts'

const CREATED_AT = '2026-11-29T00:00:00.000Z'
const encoder = new TextEncoder()

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const keyId = 'desktop-companion-test'
  const trustedKey: TrustedKey = { keyId, publicKeyPem }
  const artifact = (version = '0.1.0', marker = 'first', id = 'modelfarm') => {
    const files = [
      { path: 'index.html', data: encoder.encode(`<!doctype html><title>${marker}</title><link rel="stylesheet" href="styles.css"><script type="module" src="index.js"></script>`) },
      { path: 'index.js', data: encoder.encode(`export const marker = ${JSON.stringify(marker)}\ndocument.body.dataset.marker = marker\n`) },
      { path: 'styles.css', data: encoder.encode('body { color: #111; }\n') }
    ]
    const manifest = createTwidgetManifest({
      id,
      name: id === 'modelfarm' ? 'Model Farm' : `Companion ${id}`,
      version,
      entry: { html: 'index.html', js: 'index.js', css: 'styles.css' },
      requirements: { application: 'toolbox-desktop', minVersion: '0.10.0', capabilities: ['toolbox-control'] },
      files,
      createdAt: CREATED_AT,
      keyId
    })
    const signature = createTwidgetSignatureDocument(
      manifest,
      new Uint8Array(sign(null, twidgetSigningPayload(manifest), privateKey))
    )
    return packTwidget(manifest, signature, files)
  }
  return { artifact, trustedKey }
}

async function setup(t: test.TestContext, overrides: Partial<CompanionServiceOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-companions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { artifact, trustedKey } = fixture()
  const options: CompanionServiceOptions = {
    statePath: join(root, 'state.json'),
    installRoot: join(root, 'installed'),
    stagingRoot: join(root, 'staging'),
    quarantineRoot: join(root, 'quarantine'),
    artifactRoot: join(root, 'artifacts'),
    host: { version: '0.10.0', capabilities: ['toolbox-control'] },
    verifierOptions: { trustedKeys: [trustedKey], clock: () => new Date(CREATED_AT) },
    ...overrides
  }
  return { root, artifact, options, service: createCompanionService(options) }
}

test('installs a signed companion, retains its archive, and leaves it inactive', async (t) => {
  const { root, artifact, service } = await setup(t)
  const source = join(root, 'modelfarm.twidget')
  const bytes = artifact()
  await writeFile(source, bytes)

  const installed = await service.install(source)
  assert.equal(installed.id, 'modelfarm')
  assert.equal(installed.version, '0.1.0')
  assert.equal(installed.active, false)
  assert.equal((await service.list())[0]?.active, false)
  assert.deepEqual(new Uint8Array(await readFile(installed.artifactPath)), bytes)
  assert.match(await readFile(join(root, 'installed', 'modelfarm', 'index.html'), 'utf8'), /first/)
  await assert.rejects(service.hosted('modelfarm'), /not active/i)
})

test('accepts dotted signed companion ids and keeps them readable after restart', async (t) => {
  const { root, artifact, options } = await setup(t)
  const source = join(root, 'vendor.companion.twidget')
  await writeFile(source, artifact('0.1.0', 'dotted', 'vendor.companion'))

  const installed = await createCompanionService(options).install(source)
  assert.equal(installed.id, 'vendor.companion')
  assert.deepEqual((await createCompanionService(options).list()).map((item) => item.id), ['vendor.companion'])
})

test('rejects a new install at capacity before writing and still permits replacement', async (t) => {
  const { root, artifact, options } = await setup(t)
  const stored = Array.from({ length: 64 }, (_, index) => ({
    id: `companion-${index}`,
    name: `Companion ${index}`,
    version: '0.1.0',
    sha256: index.toString(16).padStart(64, '0'),
    compressedBytes: 100,
    uncompressedBytes: 200,
    installedAt: CREATED_AT,
    signature: { algorithm: 'ed25519', keyId: 'desktop-companion-test' },
    requirements: { application: 'toolbox-desktop', minVersion: '0.10.0', capabilities: ['toolbox-control'] }
  }))
  await writeFile(options.statePath, JSON.stringify({
    format: 'toolbox-desktop-companions', formatVersion: 1, installed: stored, active: []
  }))
  const service = createCompanionService(options)
  const extra = join(root, 'extra.twidget')
  await writeFile(extra, artifact())

  await assert.rejects(service.install(extra), /64|capacity|limit/i)
  assert.equal((await service.list()).length, 64)
  await assert.rejects(readFile(join(root, 'artifacts', 'modelfarm')), { code: 'ENOENT' })

  const replacement = join(root, 'replacement.twidget')
  await writeFile(replacement, artifact('0.2.0', 'replacement', 'companion-0'))
  assert.equal((await service.install(replacement)).version, '0.2.0')
  assert.equal((await service.list()).length, 64)
})

test('checks archive size through an opened handle before reading its bytes', async () => {
  const module = await import('../src/main/services/companions.ts')
  assert.equal(typeof module.readCompanionArtifact, 'function')
  let reads = 0
  let closed = false
  const handle = {
    stat: async () => ({ isFile: () => true, size: 129 }),
    readFile: async () => { reads += 1; return Buffer.alloc(129) },
    close: async () => { closed = true }
  }

  await assert.rejects(
    module.readCompanionArtifact('C:/signed.twidget', 128, (async () => handle) as any),
    /too large|compressed limit/i
  )
  assert.equal(reads, 0)
  assert.equal(closed, true)
})

test('rejects an archive that disagrees with trusted marketplace metadata before writing', async (t) => {
  const { root, artifact, service } = await setup(t)
  const source = join(root, 'modelfarm.twidget')
  await writeFile(source, artifact())

  await assert.rejects(() => service.install(source, {
    id: 'modelfarm', version: '0.1.0', sha256: '0'.repeat(64),
    compressedBytes: 100, uncompressedBytes: 200
  }), /SHA-256|metadata|mismatch/i)

  assert.deepEqual(await service.list(), [])
  await assert.rejects(readFile(join(root, 'artifacts', 'modelfarm')), { code: 'ENOENT' })
})

test('normalizes the migration alias, activates explicitly, and serves only signed files', async (t) => {
  const { root, artifact, service } = await setup(t)
  const source = join(root, 'modelfarm.twidget')
  await writeFile(source, artifact())

  await service.install(source)
  const activated = await service.activate(' LLAMAFARM ')
  assert.equal(activated.active, true)
  const hosted = await service.hosted('modelfarm')
  assert.equal(hosted.manifest.id, 'modelfarm')
  assert.equal(hosted.entryUrl, 'toolbox-companion://modelfarm/index.html')

  const html = resolveCompanionAsset(hosted, 'toolbox-companion://modelfarm/index.html')
  assert.equal(new TextDecoder().decode(html?.data), await readFile(join(root, 'installed', 'modelfarm', 'index.html'), 'utf8'))
  assert.equal(html?.contentType, 'text/html; charset=utf-8')
  assert.equal(resolveCompanionAsset(hosted, 'toolbox-companion://modelfarm/missing.js'), null)
  assert.equal(resolveCompanionAsset(hosted, 'toolbox-companion://other/index.html'), null)
  assert.equal(resolveCompanionAsset(hosted, 'https://example.com/index.html'), null)
  assert.equal(resolveCompanionAsset(hosted, 'toolbox-companion://modelfarm/../signature.json'), null)

  await service.deactivate('llamafarm')
  assert.equal((await service.list())[0]?.active, false)
  await assert.rejects(service.hosted('modelfarm'), /not active/i)
})

test('checks host version and capabilities before writing an artifact', async (t) => {
  const { root, artifact, options } = await setup(t)
  const source = join(root, 'modelfarm.twidget')
  await writeFile(source, artifact())
  const oldHost = createCompanionService({ ...options, host: { version: '0.9.3', capabilities: ['toolbox-control'] } })
  await assert.rejects(oldHost.install(source), /requires version 0\.10\.0/i)
  const missingCapability = createCompanionService({ ...options, host: { version: '0.10.0', capabilities: [] } })
  await assert.rejects(missingCapability.install(source), /requires capabilities: toolbox-control/i)
  await assert.rejects(readFile(join(root, 'artifacts', 'modelfarm', '0.1.0', 'artifact.twidget')), { code: 'ENOENT' })
})

test('rejects a tampered retained archive before reactivation', async (t) => {
  const { root, artifact, service } = await setup(t)
  const source = join(root, 'modelfarm.twidget')
  await writeFile(source, artifact())
  const installed = await service.install(source)
  await service.activate('modelfarm')
  await writeFile(installed.artifactPath, encoder.encode('tampered'))

  await assert.rejects(service.activate('modelfarm'), /SHA-256|signature|archive/i)
  await assert.rejects(service.hosted('modelfarm'), /SHA-256|signature|archive/i)
})

test('refuses malformed state without overwriting it', async (t) => {
  const { root, options } = await setup(t)
  await writeFile(options.statePath, '{"format":"unknown"}')
  const service = createCompanionService(options)
  await assert.rejects(service.list(), /unsupported format/i)
  await assert.rejects(service.deactivate('modelfarm'), /unsupported format/i)
  assert.equal(await readFile(options.statePath, 'utf8'), '{"format":"unknown"}')
})

test('serializes concurrent installs and preserves active state across restart', async (t) => {
  const { root, artifact, options } = await setup(t)
  const first = join(root, 'first.twidget')
  const second = join(root, 'second.twidget')
  await writeFile(first, artifact('0.1.0', 'first'))
  await writeFile(second, artifact('0.2.0', 'second'))
  const service = createCompanionService(options)

  await Promise.all([service.install(first), service.install(second)])
  assert.equal((await service.list())[0]?.version, '0.2.0')
  await service.activate('modelfarm')
  const restarted = createCompanionService(options)
  assert.equal((await restarted.list())[0]?.active, true)
  assert.match(new TextDecoder().decode((await restarted.hosted('modelfarm')).files.find(file => file.path === 'index.js')?.data), /second/)
})

test('uninstalls only the selected companion and clears active state', async (t) => {
  const { root, artifact, service } = await setup(t)
  const source = join(root, 'modelfarm.twidget')
  await writeFile(source, artifact())
  const installed = await service.install(source)
  await service.activate('modelfarm')
  await service.uninstall('llamafarm')
  assert.deepEqual(await service.list(), [])
  await assert.rejects(readFile(installed.artifactPath), { code: 'ENOENT' })
  await assert.rejects(readFile(join(root, 'installed', 'modelfarm', 'index.html')), { code: 'ENOENT' })
})
