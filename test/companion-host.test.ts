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
  twidgetSigningPayload
} from '@toolbox/widgets'
import { createCompanionService } from '../src/main/services/companions.ts'
import { createCompanionHost, type CompanionBounds, type CompanionSession, type CompanionView } from '../src/main/services/companion-host.ts'

const encoder = new TextEncoder()

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fakeSession(): CompanionSession & { handler?: (request: { url: string }) => Promise<Response>; blocked: string[]; registrations: number } {
  const session: CompanionSession & { handler?: (request: { url: string }) => Promise<Response>; blocked: string[]; registrations: number } = {
    blocked: [],
    registrations: 0,
    protocol: {
      handle: (_scheme, handler) => { session.handler = handler }
    },
    webRequest: {
      onBeforeRequest: (_filter, listener) => {
        session.registrations += 1
        for (const url of ['https://example.com/script.js', 'toolbox-companion://modelfarm/index.js']) {
          if (listener({ url }).cancel) session.blocked.push(url)
        }
      }
    },
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {}
  }
  return session
}

function fakeView(session: CompanionSession, id = 1, loadURL?: (url: string) => Promise<void>) {
  const listeners = new Map<string, Array<(...args: any[]) => void>>()
  const mainFrame = { url: '' }
  const view: CompanionView & {
    loaded: string[]; destroyed: boolean; popupDenied: boolean; bounds?: CompanionBounds
    listeners: Map<string, Array<(...args: any[]) => void>>
  } = {
    loaded: [],
    destroyed: false,
    popupDenied: false,
    listeners,
    setBounds: bounds => { view.bounds = bounds },
    webContents: {
      id,
      session,
      mainFrame,
      destroyed: false,
      close: () => {
        if (view.destroyed) return
        view.destroyed = true
        view.webContents.destroyed = true
        for (const listener of listeners.get('destroyed') ?? []) listener()
      },
      loadURL: async (url) => {
        if (loadURL) await loadURL(url)
        else { view.loaded.push(url); mainFrame.url = url }
      },
      setWindowOpenHandler: (handler) => { view.webContents.openHandler = handler },
      on: (event, listener) => {
        const entries = listeners.get(event) ?? []
        entries.push(listener)
        listeners.set(event, entries)
      },
      openHandler: undefined
    }
  }
  return view
}

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'desktop-companion-host-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const files = [
    { path: 'index.html', data: encoder.encode('<!doctype html><script type="module" src="index.js"></script>') },
    { path: 'index.js', data: encoder.encode('document.body.dataset.ready = "yes"\n') }
  ]
  const manifest = createTwidgetManifest({
    id: 'modelfarm', name: 'Model Farm', version: '0.1.0',
    entry: { html: 'index.html', js: 'index.js' },
    requirements: { application: 'toolbox-desktop', minVersion: '0.10.0', capabilities: ['toolbox-control'] },
    files, createdAt: '2026-11-29T00:00:00.000Z', keyId: 'host-test'
  })
  const signature = createTwidgetSignatureDocument(manifest, new Uint8Array(sign(null, twidgetSigningPayload(manifest), privateKey)))
  const source = join(root, 'modelfarm.twidget')
  await writeFile(source, packTwidget(manifest, signature, files))
  const service = createCompanionService({
    statePath: join(root, 'state.json'), installRoot: join(root, 'installed'), stagingRoot: join(root, 'staging'),
    quarantineRoot: join(root, 'quarantine'), artifactRoot: join(root, 'artifacts'),
    host: { version: '0.10.0', capabilities: ['toolbox-control'] },
    verifierOptions: { trustedKeys: [{ keyId: 'host-test', publicKeyPem }], clock: () => new Date('2026-11-29T00:00:00.000Z') }
  })
  await service.install(source)
  await service.activate('modelfarm')
  const sessions: Array<ReturnType<typeof fakeSession>> = []
  const views: Array<ReturnType<typeof fakeView>> = []
  const calls: unknown[][] = []
  const host = createCompanionHost({
    service,
    preloadPath: join(root, 'companion-preload.js'),
    control: { call: async (...args) => { calls.push(args); return { ok: true } } },
    createSession: () => {
      const session = fakeSession()
      sessions.push(session)
      return session
    },
    createView: (options) => {
      const session = sessions.at(-1)!
      const view = fakeView(session, views.length + 1)
      view.webContents.options = options
      views.push(view)
      return view
    }
  })
  const parent = { destroyed: false, contentView: { addChildView: () => {}, removeChildView: () => {} } }
  return { root, service, host, sessions, views, calls, parent }
}

test('mounts active signed bytes without intercepting custom-protocol requests', async (t) => {
  const { root, host, sessions, views, parent } = await setup(t)
  await host.mount(parent, 'modelfarm', { x: 0, y: 0, width: 640, height: 480 })
  assert.equal(views.length, 1)
  assert.deepEqual(views[0]?.loaded, ['toolbox-companion://modelfarm/index.html'])
  const preferences = (views[0]?.webContents as any).options?.webPreferences
  assert.equal(preferences?.sandbox, true)
  assert.equal(preferences?.nodeIntegration, false)
  assert.equal(preferences?.contextIsolation, true)
  assert.equal(sessions[0]?.registrations, 0, 'webRequest interception bypasses protocol.handle in Electron 45')
  assert.deepEqual(sessions[0]?.blocked, [])

  await rm(join(root, 'installed', 'modelfarm'), { recursive: true, force: true })
  const response = await sessions[0]?.handler?.({ url: 'toolbox-companion://modelfarm/index.js' })
  assert.equal(response?.status, 200)
  assert.match(response?.headers.get('content-security-policy') ?? '', /connect-src 'none'/)
  assert.equal(response?.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await response?.text(), 'document.body.dataset.ready = "yes"\n')
  assert.equal((await sessions[0]?.handler?.({ url: 'toolbox-companion://modelfarm/missing.js' }))?.status, 404)
  host.closeAll()
})

test('coalesces concurrent mount requests for the same companion', async (t) => {
  const { host, sessions, views, parent } = await setup(t)
  const bounds = { x: 0, y: 0, width: 640, height: 480 }
  await Promise.all([
    host.mount(parent, 'modelfarm', bounds),
    host.mount(parent, 'modelfarm', { ...bounds, width: 700 })
  ])
  assert.equal(sessions.length, 1)
  assert.equal(views.length, 1)
  host.closeAll()
})

test('does not publish a canceled protocol registration over a same-id remount', async (t) => {
  const { service, parent } = await setup(t)
  const hosted = await service.hosted('modelfarm')
  const registration = deferred<void>()
  const registrationStarted = deferred<void>()
  const views: Array<ReturnType<typeof fakeView>> = []
  const sessions: Array<ReturnType<typeof fakeSession>> = []
  let sessionCount = 0
  const host = createCompanionHost({
    service: { hosted: async () => hosted },
    preloadPath: 'preload.js',
    control: { call: async () => ({ ok: true }) },
    createSession: () => {
      const session = fakeSession()
      sessions.push(session)
      sessionCount += 1
      if (sessionCount === 1) session.protocol.handle = () => {
        registrationStarted.resolve()
        return registration.promise
      }
      return session
    },
    createView: () => {
      const view = fakeView(sessions.at(-1)!, views.length + 1)
      views.push(view)
      return view
    }
  })
  const bounds = { x: 0, y: 0, width: 640, height: 480 }
  const firstMount = host.mount(parent, 'modelfarm', bounds)
  await registrationStarted.promise
  host.unmount('modelfarm')
  await host.mount(parent, 'modelfarm', bounds)
  registration.resolve()
  await firstMount

  assert.equal(views.length, 1, 'the canceled first mount must not create a late view')
  assert.equal(views[0]?.destroyed, false, 'the replacement mount must remain live')
  host.resize('modelfarm', { ...bounds, width: 720 })
  assert.equal(views[0]?.bounds?.width, 720)
  assert.deepEqual(views[0]?.loaded, [hosted.entryUrl])
  assert.equal(views[0]?.webContents.mainFrame.url, hosted.entryUrl)
  assert.equal(views[0]?.webContents.session, sessions[1])
  assert.deepEqual(await host.control(views[0]!.webContents, views[0]!.webContents.mainFrame, 'status', {}), { ok: true })
  host.closeAll()
})

test('keeps a replacement mount live when the canceled view finishes loading late', async (t) => {
  const { service, parent } = await setup(t)
  const hosted = await service.hosted('modelfarm')
  const loadStarted = deferred<void>()
  const releaseLoad = deferred<void>()
  const views: Array<ReturnType<typeof fakeView>> = []
  const sessions: Array<ReturnType<typeof fakeSession>> = []
  const host = createCompanionHost({
    service: { hosted: async () => hosted },
    preloadPath: 'preload.js',
    control: { call: async () => ({ ok: true }) },
    createSession: () => {
      const session = fakeSession()
      sessions.push(session)
      return session
    },
    createView: () => {
      const first = views.length === 0
      const view = fakeView(sessions.at(-1)!, views.length + 1, first ? async url => {
        loadStarted.resolve()
        await releaseLoad.promise
        view.loaded.push(url)
        view.webContents.mainFrame.url = url
      } : undefined)
      views.push(view)
      return view
    }
  })
  const bounds = { x: 0, y: 0, width: 640, height: 480 }
  const firstMount = host.mount(parent, 'modelfarm', bounds)
  await loadStarted.promise
  host.unmount('modelfarm')
  await host.mount(parent, 'modelfarm', bounds)
  releaseLoad.resolve()
  await firstMount

  assert.equal(views.length, 2)
  assert.equal(views[0]?.destroyed, true)
  assert.equal(views[1]?.destroyed, false)
  host.resize('modelfarm', { ...bounds, width: 760 })
  assert.equal(views[1]?.bounds?.width, 760)
  assert.deepEqual(views[1]?.loaded, [hosted.entryUrl])
  assert.equal(views[1]?.webContents.mainFrame.url, hosted.entryUrl)
  assert.deepEqual(await host.control(views[1]!.webContents, views[1]!.webContents.mainFrame, 'status', {}), { ok: true })
  host.closeAll()
})

test('cancels an in-flight mount when all companion views close', async (t) => {
  const { service, parent } = await setup(t)
  const hosted = await service.hosted('modelfarm')
  let release!: (value: typeof hosted) => void
  const views: Array<ReturnType<typeof fakeView>> = []
  const host = createCompanionHost({
    service: { hosted: () => new Promise<typeof hosted>(resolve => { release = resolve }) },
    preloadPath: 'preload.js',
    createSession: fakeSession,
    createView: session => {
      const view = fakeView(session)
      views.push(view)
      return view
    }
  })
  const mounting = host.mount(parent, 'modelfarm', { x: 0, y: 0, width: 640, height: 480 })
  host.closeAll()
  release(hosted)
  await mounting
  assert.equal(views.length, 0)
})

test('denies popups and off-origin navigation, then cleans up on unmount', async (t) => {
  const { host, views, parent } = await setup(t)
  await host.mount(parent, 'modelfarm', { x: 0, y: 0, width: 640, height: 480 })
  const view = views[0]!
  const popup = view.webContents.openHandler?.({ url: 'https://example.com' } as any)
  assert.deepEqual(popup, { action: 'deny' })
  const navigation = { url: 'https://example.com', prevented: false, preventDefault: () => { navigation.prevented = true } }
  const listener = view.listeners.get('will-navigate')?.[0]
  listener?.(navigation, navigation.url)
  assert.equal(navigation.prevented, true)
  host.unmount('modelfarm')
  assert.equal(view.destroyed, true)
})

test('allows control calls only from the mounted main frame in the matching session', async (t) => {
  const { host, views, calls, parent } = await setup(t)
  await host.mount(parent, 'modelfarm', { x: 0, y: 0, width: 640, height: 480 })
  const view = views[0]!
  assert.deepEqual(await host.control(view.webContents, view.webContents.mainFrame, 'status', {}), { ok: true })
  assert.deepEqual(calls[0], ['modelfarm', 'status', {}])
  await assert.rejects(host.control(view.webContents, {} as any, 'status', {}), /main frame/i)
  const otherHost = createCompanionHost({
    service: { hosted: async () => { throw new Error('not used') } },
    preloadPath: 'preload.js',
    createSession: fakeSession,
    createView: () => { throw new Error('not used') },
    control: { call: async () => ({ ok: true }) }
  })
  await assert.rejects(otherHost.control(view.webContents, view.webContents.mainFrame, 'status', {}), /not mounted/i)
  host.closeAll()
})
