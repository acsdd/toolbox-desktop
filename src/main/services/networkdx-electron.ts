import { BrowserWindow, dialog, ipcMain } from 'electron'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { realpath } from 'node:fs/promises'
import { createNetworkDxIpcHandlers } from './networkdx-ipc.ts'
import type { NetworkDxLauncher } from './networkdx.ts'

export function registerElectronNetworkDxIpc(
  rendererUrl: string,
  launcher: Pick<NetworkDxLauncher, 'status' | 'locate' | 'launch'>
): void {
  const handlers = createNetworkDxIpcHandlers({
    rendererUrl,
    launcher,
    pickArtifact: async event => {
      const window = BrowserWindow.fromWebContents(event.sender as unknown as WebContents)
      if (!window || window.isDestroyed()) throw new Error('The Toolbox Desktop window is no longer available.')
      const result = await dialog.showOpenDialog(window, {
        title: 'Locate NetworkDX',
        buttonLabel: 'Use NetworkDX',
        properties: ['openFile'],
        filters: [
          { name: 'NetworkDX workbench', extensions: ['exe'] },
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
