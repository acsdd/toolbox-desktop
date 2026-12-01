import type { NetworkDxLauncher } from './networkdx.ts'

export interface NetworkDxIpcSender {
  destroyed: boolean
  mainFrame: { url: string } | null
}

export interface NetworkDxIpcEvent {
  sender: NetworkDxIpcSender
  senderFrame: { url: string } | null
}

export interface NetworkDxIpcOptions {
  rendererUrl: string
  launcher: Pick<NetworkDxLauncher, 'status' | 'locate' | 'launch'>
  pickArtifact(event: NetworkDxIpcEvent): Promise<string | null>
}

export function createNetworkDxIpcHandlers(options: NetworkDxIpcOptions) {
  const trustedUrl = new URL(options.rendererUrl).href.split('#', 1)[0]

  function owner(event: NetworkDxIpcEvent): void {
    if (
      !event.sender || event.sender.destroyed ||
      !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url.split('#', 1)[0] !== trustedUrl
    ) {
      throw new Error('Open NetworkDX from Toolbox Desktop.')
    }
  }

  return {
    'networkdx:status': async (event: NetworkDxIpcEvent) => {
      owner(event)
      return options.launcher.status()
    },
    'networkdx:locate': async (event: NetworkDxIpcEvent) => {
      owner(event)
      const selected = await options.pickArtifact(event)
      return selected ? options.launcher.locate(selected) : options.launcher.status()
    },
    'networkdx:launch': async (event: NetworkDxIpcEvent) => {
      owner(event)
      return options.launcher.launch()
    }
  }
}
