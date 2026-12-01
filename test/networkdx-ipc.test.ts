import assert from 'node:assert/strict'
import test from 'node:test'
import type { NetworkDxStatus } from '../src/shared/networkdx.ts'
import { createNetworkDxIpcHandlers } from '../src/main/services/networkdx-ipc.ts'

const rendererUrl = 'file:///D:/Projects/toolbox/toolbox-desktop/out/renderer/index.html'
const installed: NetworkDxStatus = {
  source: 'installed',
  path: 'D:/Local/Programs/Toolbox-NetDx/Toolbox-NetDx.Workbench.exe',
  available: true
}

function fixture(selected: string | null = 'D:/Portable Folder/Toolbox-NetDx.Workbench.exe') {
  const mainFrame = { url: rendererUrl }
  const sender = { destroyed: false, mainFrame }
  const event = { sender, senderFrame: mainFrame }
  const calls: string[] = []
  const handlers = createNetworkDxIpcHandlers({
    rendererUrl,
    pickArtifact: async () => {
      calls.push('pick')
      return selected
    },
    launcher: {
      status: async () => { calls.push('status'); return installed },
      locate: async path => {
        calls.push(`locate:${path}`)
        return { source: 'portable', path, available: true }
      },
      launch: async () => {
        calls.push('launch')
        return { source: 'installed', path: installed.path! }
      }
    }
  })
  return { handlers, calls, event, sender, mainFrame }
}

test('NetworkDX IPC uses the trusted native picker and launches only the resolved workbench', async () => {
  const { handlers, calls, event } = fixture()
  assert.deepEqual(await handlers['networkdx:status'](event), installed)
  assert.deepEqual(await handlers['networkdx:locate'](event), {
    source: 'portable',
    path: 'D:/Portable Folder/Toolbox-NetDx.Workbench.exe',
    available: true
  })
  assert.deepEqual(await handlers['networkdx:launch'](event), {
    source: 'installed',
    path: installed.path
  })
  assert.deepEqual(calls, ['status', 'pick', 'locate:D:/Portable Folder/Toolbox-NetDx.Workbench.exe', 'launch'])
})

test('canceling the NetworkDX picker preserves the previous selection', async () => {
  const { handlers, calls, event } = fixture(null)
  assert.deepEqual(await handlers['networkdx:locate'](event), installed)
  assert.deepEqual(calls, ['pick', 'status'])
})

test('NetworkDX IPC rejects untrusted frames before opening a picker or launcher', async () => {
  const { handlers, calls, event, sender, mainFrame } = fixture()
  const subframe = { url: rendererUrl }
  await assert.rejects(handlers['networkdx:launch']({ ...event, senderFrame: subframe }), /Toolbox Desktop/)
  mainFrame.url = 'https://example.test/'
  await assert.rejects(handlers['networkdx:status'](event), /Toolbox Desktop/)
  sender.destroyed = true
  await assert.rejects(handlers['networkdx:locate'](event), /Toolbox Desktop/)
  assert.deepEqual(calls, [])
})
