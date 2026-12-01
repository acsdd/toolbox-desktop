import type { CompanionInfo } from '../../shared/companions.ts'
import { canonicalCompanionId, type CompanionService, type InstalledCompanion } from './companions.ts'
import type { DesktopCompanionMarketplace } from './companion-marketplace.ts'
import type {
  CompanionBounds,
  CompanionHost,
  CompanionParentWindow,
  CompanionWebContents
} from './companion-host.ts'

export interface CompanionIpcSender {
  destroyed: boolean
  mainFrame: { url: string } | null
}

export interface CompanionIpcEvent {
  sender: CompanionIpcSender
  senderFrame: { url: string } | null
}

export interface CompanionIpcOptions {
  rendererUrl: string
  service: Pick<CompanionService, 'list' | 'install' | 'activate' | 'deactivate' | 'uninstall'>
  marketplace: Pick<DesktopCompanionMarketplace, 'installModelFarm'>
  host: Pick<CompanionHost, 'mount' | 'resize' | 'unmount' | 'control'>
  resolveWindow(sender: unknown): CompanionParentWindow | null
  pickArtifact(window: CompanionParentWindow): Promise<string | null>
}

function publicInfo(companion: InstalledCompanion): CompanionInfo {
  const { artifactPath: _artifactPath, ...info } = companion
  return info
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256) {
    throw new Error(`Enter a valid companion ${label}.`)
  }
  return value.trim()
}

export function createCompanionIpcHandlers(options: CompanionIpcOptions) {
  const trustedUrl = new URL(options.rendererUrl).href.split('#', 1)[0]

  function owner(event: CompanionIpcEvent): CompanionParentWindow {
    if (
      !event.sender || event.sender.destroyed ||
      !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url.split('#', 1)[0] !== trustedUrl
    ) {
      throw new Error('Open companion settings from Toolbox Desktop.')
    }
    const window = options.resolveWindow(event.sender)
    if (!window || window.destroyed) throw new Error('The Toolbox Desktop window is no longer available.')
    return window
  }

  return {
    'companions:list': async (event: CompanionIpcEvent) => {
      owner(event)
      return options.service.list()
    },
    'companions:pick': async (event: CompanionIpcEvent) => options.pickArtifact(owner(event)),
    'companions:install': async (event: CompanionIpcEvent, sourcePath: unknown) => {
      owner(event)
      return publicInfo(await options.service.install(requiredString(sourcePath, 'artifact path')))
    },
    'companions:install-bundled': async (event: CompanionIpcEvent, id: unknown) => {
      owner(event)
      return options.marketplace.installModelFarm(requiredString(id, 'id'))
    },
    'companions:activate': async (event: CompanionIpcEvent, id: unknown) => {
      owner(event)
      return publicInfo(await options.service.activate(canonicalCompanionId(requiredString(id, 'id'))))
    },
    'companions:deactivate': async (event: CompanionIpcEvent, id: unknown) => {
      owner(event)
      const companionId = canonicalCompanionId(requiredString(id, 'id'))
      options.host.unmount(companionId)
      await options.service.deactivate(companionId)
    },
    'companions:uninstall': async (event: CompanionIpcEvent, id: unknown) => {
      owner(event)
      const companionId = canonicalCompanionId(requiredString(id, 'id'))
      options.host.unmount(companionId)
      await options.service.uninstall(companionId)
    },
    'companions:mount': async (event: CompanionIpcEvent, id: unknown, bounds: unknown) => {
      const window = owner(event)
      await options.host.mount(window, canonicalCompanionId(requiredString(id, 'id')), bounds as CompanionBounds)
    },
    'companions:resize': (event: CompanionIpcEvent, id: unknown, bounds: unknown) => {
      owner(event)
      options.host.resize(canonicalCompanionId(requiredString(id, 'id')), bounds as CompanionBounds)
    },
    'companions:unmount': (event: CompanionIpcEvent, id: unknown) => {
      owner(event)
      options.host.unmount(canonicalCompanionId(requiredString(id, 'id')))
    },
    'companion:control': async (event: CompanionIpcEvent, method: unknown, input: unknown) => {
      const controlMethod = requiredString(method, 'control method')
      return options.host.control(
        event.sender as unknown as CompanionWebContents,
        event.senderFrame,
        controlMethod,
        input
      )
    }
  }
}
