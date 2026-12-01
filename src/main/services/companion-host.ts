import { randomUUID } from 'node:crypto'
import type { CompanionService, HostedCompanion } from './companions.ts'
import type { McpCompanionControl } from './companion-control.ts'
import { canonicalCompanionId, resolveCompanionAsset } from './companions.ts'

export const COMPANION_PROTOCOL_SCHEME = {
  scheme: 'toolbox-companion',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
} as const

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "media-src 'self'",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'"
].join('; ')

export interface CompanionBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface CompanionSession {
  protocol: { handle(scheme: string, handler: (request: { url: string }) => Promise<Response>): Promise<void> | void }
  setPermissionRequestHandler(handler: (webContents: CompanionWebContents, permission: string, callback: (allowed: boolean) => void) => void): void
  setPermissionCheckHandler(handler: (...args: any[]) => boolean): void
}

export interface CompanionWebContents {
  id: number
  session: CompanionSession
  mainFrame: { url: string }
  destroyed: boolean
  loadURL(url: string): Promise<void>
  close(): void
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void
  on(event: string, listener: (...args: any[]) => void): void
  openDevTools?(options: { mode: 'detach' }): void
}

export interface CompanionView {
  webContents: CompanionWebContents
  setBounds(bounds: CompanionBounds): void
}

export interface CompanionParentWindow {
  id?: number
  destroyed: boolean
  contentView: {
    addChildView(view: CompanionView): void
    removeChildView(view: CompanionView): void
  }
}

interface MountedCompanion {
  id: string
  hosted: HostedCompanion
  parent: CompanionParentWindow
  session: CompanionSession
  view: CompanionView
  live: boolean
}

interface PendingCompanion {
  id: string
  parent: CompanionParentWindow
  bounds: CompanionBounds
  canceled: boolean
  promise: Promise<void>
}

export function companionResponse(hosted: HostedCompanion, requestUrl: string): Response {
  const asset = resolveCompanionAsset(hosted, requestUrl)
  const headers = {
    'cache-control': 'no-store',
    'content-security-policy': CONTENT_SECURITY_POLICY,
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff'
  }
  if (!asset) return new Response('Not found', { status: 404, headers })
  return new Response(Buffer.from(asset.data), { status: 200, headers: { ...headers, 'content-type': asset.contentType } })
}

function validBounds(value: unknown): value is CompanionBounds {
  if (typeof value !== 'object' || value === null) return false
  const bounds = value as Record<string, unknown>
  return [bounds.x, bounds.y, bounds.width, bounds.height].every((item) => Number.isSafeInteger(item)) &&
    (bounds.width as number) > 0 && (bounds.height as number) > 0 &&
    Math.abs(bounds.x as number) <= 100_000 && Math.abs(bounds.y as number) <= 100_000 &&
    (bounds.width as number) <= 16_384 && (bounds.height as number) <= 16_384
}

function isEntryUrl(hosted: HostedCompanion, value: string): boolean {
  try {
    const target = new URL(value)
    return target.protocol === 'toolbox-companion:' && target.hostname === hosted.id && !target.port &&
      !target.username && !target.password && !target.search && !target.hash &&
      target.pathname === `/${hosted.manifest.entry.html}`
  } catch {
    return false
  }
}

export interface CompanionHostOptions {
  service: Pick<CompanionService, 'hosted'>
  preloadPath: string
  createSession(partition: string): CompanionSession
  createView(options: { webPreferences: Record<string, unknown> }): CompanionView
  control?: Pick<McpCompanionControl, 'call'>
  devTools?: boolean
}

export function createCompanionHost(options: CompanionHostOptions) {
  const mounted = new Map<string, MountedCompanion>()
  const byContents = new Map<number, MountedCompanion>()
  const pending = new Map<string, PendingCompanion>()

  function detach(record: MountedCompanion): void {
    if (!record.live) return
    record.live = false
    if (mounted.get(record.id) === record) mounted.delete(record.id)
    if (byContents.get(record.view.webContents.id) === record) byContents.delete(record.view.webContents.id)
    try {
      record.parent.contentView.removeChildView(record.view)
    } catch {
      // The parent window may already have been destroyed.
    }
    if (!record.view.webContents.destroyed) record.view.webContents.close()
  }

  return {
    async mount(parent: CompanionParentWindow, id: string, bounds: CompanionBounds): Promise<void> {
      if (parent.destroyed) throw new Error('The Toolbox Desktop window is no longer available.')
      if (!validBounds(bounds)) throw new Error('Invalid companion view bounds.')
      id = canonicalCompanionId(id)
      const existing = mounted.get(id)
      if (existing) {
        if (existing.parent !== parent) throw new Error('This companion is already mounted in another window.')
        existing.view.setBounds(bounds)
        return
      }
      const inFlight = pending.get(id)
      if (inFlight) {
        if (inFlight.parent !== parent) throw new Error('This companion is already mounting in another window.')
        inFlight.bounds = bounds
        return inFlight.promise
      }
      const operation: PendingCompanion = { id, parent, bounds, canceled: false, promise: Promise.resolve() }
      pending.set(id, operation)
      operation.promise = (async () => {
        const isCurrent = () => !operation.canceled && !parent.destroyed && pending.get(id) === operation
        const hosted = await options.service.hosted(id)
        if (!isCurrent()) return
        const partition = `toolbox-companion-${randomUUID()}`
        const session = options.createSession(partition)
        let record: MountedCompanion | null = null
        await session.protocol.handle('toolbox-companion', async (request) =>
          companionResponse(hosted, record?.live === true ? request.url : 'toolbox-companion://missing/'))
        if (!isCurrent()) return
        session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
        session.setPermissionCheckHandler(() => false)

        const view = options.createView({
          webPreferences: {
            partition,
            preload: options.preloadPath,
            sandbox: true,
            nodeIntegration: false,
            contextIsolation: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            spellcheck: false,
            devTools: options.devTools === true
          }
        })
        if (!isCurrent() || view.webContents.destroyed) {
          if (!view.webContents.destroyed) view.webContents.close()
          return
        }
        record = { id: hosted.id, hosted, parent, session, view, live: false }
        view.setBounds(operation.bounds)
        if (!isCurrent() || view.webContents.destroyed) {
          if (!view.webContents.destroyed) view.webContents.close()
          return
        }
        record.live = true
        mounted.set(hosted.id, record)
        byContents.set(view.webContents.id, record)
        parent.contentView.addChildView(view)
        if (!isCurrent()) {
          detach(record)
          return
        }
        view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        view.webContents.on('will-navigate', (event: { preventDefault(): void }, url: string) => {
          if (!isEntryUrl(hosted, url)) event.preventDefault()
        })
        view.webContents.on('will-redirect', (event: { preventDefault(): void }, url: string) => {
          if (!isEntryUrl(hosted, url)) event.preventDefault()
        })
        view.webContents.on('destroyed', () => detach(record))
        try {
          await view.webContents.loadURL(hosted.entryUrl)
        } catch (error) {
          detach(record)
          if (!isCurrent()) return
          throw error
        }
        if (!isCurrent() || !record.live) {
          detach(record)
          return
        }
        if (options.devTools) view.webContents.openDevTools?.({ mode: 'detach' })
      })().finally(() => {
        if (pending.get(id) === operation) pending.delete(id)
      })
      return operation.promise
    },

    resize(id: string, bounds: CompanionBounds): void {
      if (!validBounds(bounds)) throw new Error('Invalid companion view bounds.')
      const record = mounted.get(canonicalCompanionId(id))
      if (!record) throw new Error('This companion is not mounted.')
      record.view.setBounds(bounds)
    },

    unmount(id: string): void {
      id = canonicalCompanionId(id)
      const inFlight = pending.get(id)
      if (inFlight) {
        inFlight.canceled = true
        pending.delete(id)
      }
      const record = mounted.get(id)
      if (record) detach(record)
    },

    closeAll(): void {
      for (const operation of pending.values()) {
        operation.canceled = true
        pending.delete(operation.id)
      }
      for (const record of [...mounted.values()]) detach(record)
    },

    async control(sender: CompanionWebContents, frame: unknown, method: string, input: unknown): Promise<unknown> {
      const record = byContents.get(sender.id)
      if (!record || !record.live || sender.destroyed) throw new Error('This companion is not mounted.')
      if (frame !== sender.mainFrame) throw new Error('Companion control is available only to the main frame.')
      if (sender.session !== record.session || !isEntryUrl(record.hosted, sender.mainFrame.url)) {
        throw new Error('Companion control origin is not trusted.')
      }
      if (!options.control) throw new Error('Companion control is not configured.')
      return options.control.call(record.id, method, input)
    }
  }
}

export type CompanionHost = ReturnType<typeof createCompanionHost>
