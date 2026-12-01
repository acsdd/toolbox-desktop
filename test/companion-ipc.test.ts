import assert from 'node:assert/strict'
import test from 'node:test'
import type { CompanionInfo } from '../src/shared/companions.ts'
import { createCompanionIpcHandlers } from '../src/main/services/companion-ipc.ts'

const rendererUrl = 'file:///D:/Projects/toolbox/toolbox-desktop/out/renderer/index.html'
const companion: CompanionInfo = {
  id: 'modelfarm', name: 'Model Farm', version: '0.2.0',
  sha256: 'a'.repeat(64), compressedBytes: 100, uncompressedBytes: 200,
  installedAt: '2026-11-29T00:00:00.000Z',
  signature: { algorithm: 'ed25519', keyId: 'test-key' },
  requirements: { application: 'toolbox-desktop', minVersion: '0.10.0', capabilities: ['toolbox-control'] },
  active: false
}

function fixture() {
  const mainFrame = { url: rendererUrl }
  const sender = { destroyed: false, mainFrame }
  const event = { sender, senderFrame: mainFrame }
  const parent = { destroyed: false }
  const calls: Array<{ method: string; args: unknown[] }> = []
  const handlers = createCompanionIpcHandlers({
    rendererUrl,
    resolveWindow: () => parent,
    pickArtifact: async () => {
      calls.push({ method: 'pickArtifact', args: [] })
      return 'D:/downloads/modelfarm.twidget'
    },
    service: {
      list: async () => { calls.push({ method: 'list', args: [] }); return [companion] },
      install: async (path: string) => {
        calls.push({ method: 'install', args: [path] })
        return { ...companion, artifactPath: 'D:/private/archive.twidget' }
      },
      activate: async (id: string) => {
        calls.push({ method: 'activate', args: [id] })
        return { ...companion, active: true, artifactPath: 'D:/private/archive.twidget' }
      },
      deactivate: async (id: string) => { calls.push({ method: 'deactivate', args: [id] }) },
      uninstall: async (id: string) => { calls.push({ method: 'uninstall', args: [id] }) }
    },
    marketplace: {
      installModelFarm: async (id: string) => {
        calls.push({ method: 'installModelFarm', args: [id] })
        return companion
      }
    },
    host: {
      mount: async (window, id, bounds) => { calls.push({ method: 'mount', args: [window, id, bounds] }) },
      resize: (id, bounds) => { calls.push({ method: 'resize', args: [id, bounds] }) },
      unmount: id => { calls.push({ method: 'unmount', args: [id] }) },
      control: async (owner, frame, method, input) => {
        calls.push({ method: 'control', args: [owner, frame, method, input] })
        return { machine: { totalRamBytes: 1024 } }
      }
    }
  })
  return { handlers, calls, event, parent, sender, mainFrame }
}

test('trusted companion IPC installs without activation and does not expose artifact paths', async () => {
  const { handlers, calls, event } = fixture()
  assert.deepEqual(await handlers['companions:list']?.(event), [companion])
  assert.equal(await handlers['companions:pick']?.(event), 'D:/downloads/modelfarm.twidget')
  const installed = await handlers['companions:install']?.(event, 'D:/downloads/modelfarm.twidget')
  assert.equal(installed.active, false)
  assert.equal('artifactPath' in installed, false)
  const activated = await handlers['companions:activate']?.(event, 'llamafarm')
  assert.equal(activated.active, true)
  assert.equal('artifactPath' in activated, false)
  await handlers['companions:deactivate']?.(event, 'modelfarm')
  assert.deepEqual(calls.map(call => call.method), ['list', 'pickArtifact', 'install', 'activate', 'unmount', 'deactivate'])
})

test('bundled companion IPC uses the trusted marketplace handoff and never exposes its staged path', async () => {
  const { handlers, calls, event } = fixture()
  const installed = await handlers['companions:install-bundled']?.(event, 'llamafarm')
  assert.deepEqual(installed, companion)
  assert.equal(installed.active, false)
  assert.equal('artifactPath' in installed, false)
  assert.deepEqual(calls, [{ method: 'installModelFarm', args: ['llamafarm'] }])
})

test('companion IPC rejects untrusted renderer frames before touching services', async () => {
  const { handlers, calls, event, sender, mainFrame } = fixture()
  const subframe = { url: rendererUrl }
  await assert.rejects(handlers['companions:list']?.({ ...event, senderFrame: subframe }), /Toolbox Desktop/)
  mainFrame.url = 'https://example.test/'
  await assert.rejects(handlers['companions:list']?.(event), /Toolbox Desktop/)
  sender.destroyed = true
  await assert.rejects(handlers['companions:list']?.(event), /Toolbox Desktop/)
  assert.deepEqual(calls, [])
})

test('mount and resize use the trusted owning window and control passes the exact sender frame', async () => {
  const { handlers, calls, event, parent, sender, mainFrame } = fixture()
  const bounds = { x: 20, y: 40, width: 800, height: 500 }
  await handlers['companions:mount']?.(event, 'modelfarm', bounds)
  handlers['companions:resize']?.(event, 'modelfarm', { ...bounds, width: 700 })
  handlers['companions:unmount']?.(event, 'modelfarm')
  assert.deepEqual(calls.map(call => call.method), ['mount', 'resize', 'unmount'])
  assert.deepEqual(calls[0]?.args, [parent, 'modelfarm', bounds])

  const control = { machine: { totalRamBytes: 1024 } }
  assert.deepEqual(await handlers['companion:control']?.(event, 'status', { forceDetect: true }), control)
  const dispatched = calls.at(-1)
  assert.equal(dispatched?.method, 'control')
  assert.deepEqual(dispatched?.args, [sender, mainFrame, 'status', { forceDetect: true }])
})

test('alias deactivate and uninstall tear down the canonical mounted companion', async () => {
  const { handlers, calls, event } = fixture()

  await handlers['companions:deactivate']?.(event, ' LLAMAFARM ')
  await handlers['companions:uninstall']?.(event, 'llamafarm')

  assert.deepEqual(calls, [
    { method: 'unmount', args: ['modelfarm'] },
    { method: 'deactivate', args: ['modelfarm'] },
    { method: 'unmount', args: ['modelfarm'] },
    { method: 'uninstall', args: ['modelfarm'] }
  ])
})

test('companion IPC validates ids and control methods before dispatch', async () => {
  const { handlers, calls, event } = fixture()
  await assert.rejects(handlers['companions:install']?.(event, 42), /path/i)
  await assert.rejects(handlers['companions:mount']?.(event, null, { x: 0, y: 0, width: 100, height: 100 }), /companion/i)
  await assert.rejects(handlers['companion:control']?.(event, null, {}), /control method/i)
  assert.deepEqual(calls, [])
})
