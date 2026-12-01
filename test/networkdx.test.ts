import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createNetworkDxLauncher } from '../src/main/services/networkdx.ts'

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-networkdx-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const localAppData = join(root, 'Local')
  const installed = join(localAppData, 'Programs', 'Toolbox-NetDx', 'Toolbox-NetDx.Workbench.exe')
  await mkdir(dirname(installed), { recursive: true })
  await writeFile(installed, 'installed')
  const portable = join(root, 'Portable Folder', 'Toolbox-NetDx.Workbench.exe')
  await mkdir(dirname(portable), { recursive: true })
  await writeFile(portable, 'portable')
  const calls: string[][] = []
  const launcher = createNetworkDxLauncher({
    localAppData,
    statePath: join(root, 'networkdx.json'),
    launch: async (...args) => { calls.push(args) }
  })
  return { root, localAppData, installed, portable, calls, launcher }
}

test('launches the per-user NetworkDX workbench with no diagnostic arguments', async (t) => {
  const { launcher, installed, calls } = await fixture(t)
  assert.deepEqual(await launcher.status(), { source: 'installed', path: installed, available: true })
  assert.deepEqual(await launcher.launch(), { source: 'installed', path: installed })
  assert.deepEqual(calls, [[installed]])
})

test('locates and persists a portable workbench including paths with spaces', async (t) => {
  const { launcher, portable, calls } = await fixture(t)
  await launcher.locate(portable)
  const reloaded = createNetworkDxLauncher({
    localAppData: join(portable, 'unused'),
    statePath: join(dirname(dirname(portable)), 'networkdx.json'),
    launch: async (...args) => { calls.push(args) }
  })
  assert.deepEqual(await reloaded.status(), { source: 'portable', path: portable, available: true })
  await reloaded.launch()
  assert.deepEqual(calls, [[portable]])
})

test('rejects a moved portable executable and unrelated files', async (t) => {
  const { root, launcher, portable } = await fixture(t)
  await assert.rejects(launcher.locate(join(root, 'other.exe')), /Workbench\.exe/i)
  await launcher.locate(portable)
  await rm(portable)
  assert.deepEqual(await launcher.status(), { source: 'portable', path: portable, available: false })
  await assert.rejects(launcher.launch(), /Locate NetworkDX/i)
})

test('reports missing installation without launching and ignores malformed saved state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-networkdx-missing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const statePath = join(root, 'networkdx.json')
  await writeFile(statePath, '{not json')
  let launches = 0
  const launcher = createNetworkDxLauncher({
    localAppData: join(root, 'Local'),
    statePath,
    launch: async () => { launches += 1 }
  })
  assert.deepEqual(await launcher.status(), { source: null, path: null, available: false })
  await assert.rejects(launcher.launch(), /Locate NetworkDX/i)
  assert.equal(launches, 0)
})
