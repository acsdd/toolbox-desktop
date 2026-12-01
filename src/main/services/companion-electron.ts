import { BrowserWindow, dialog, ipcMain } from 'electron'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { realpath } from 'node:fs/promises'
import type { CompanionService } from './companions.ts'
import type { DesktopCompanionMarketplace } from './companion-marketplace.ts'
import { createCompanionIpcHandlers } from './companion-ipc.ts'
import type { CompanionHost, CompanionParentWindow } from './companion-host.ts'

export function registerElectronCompanionIpc(
  rendererUrl: string,
  service: Pick<CompanionService, 'list' | 'install' | 'activate' | 'deactivate' | 'uninstall'>,
  marketplace: Pick<DesktopCompanionMarketplace, 'installModelFarm'>,
  host: Pick<CompanionHost, 'mount' | 'resize' | 'unmount' | 'control'>
): void {
  const handlers = createCompanionIpcHandlers({
    rendererUrl,
    service,
    marketplace,
    host,
    resolveWindow: sender => {
      const browserWindow = BrowserWindow.fromWebContents(sender as WebContents)
      if (!browserWindow) return null
      return {
        id: browserWindow.id,
        destroyed: browserWindow.isDestroyed(),
        contentView: browserWindow.contentView as unknown as CompanionParentWindow['contentView']
      }
    },
    pickArtifact: async owner => {
      if (typeof owner.id !== 'number') throw new Error('The Toolbox Desktop window is no longer available.')
      const window = BrowserWindow.fromId(owner.id)
      if (!window || window.isDestroyed()) throw new Error('The Toolbox Desktop window is no longer available.')
      const result = await dialog.showOpenDialog(window, {
        title: 'Install a signed Toolbox companion',
        buttonLabel: 'Install',
        properties: ['openFile'],
        filters: [
          { name: 'Toolbox companion', extensions: ['twidget'] },
          { name: 'All files', extensions: ['*'] }
        ]
      })
      return result.canceled || !result.filePaths[0] ? null : realpath(result.filePaths[0])
    }
  })
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, handler as unknown as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown)
  }
}
