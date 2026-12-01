import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { NetworkDxLaunchResult, NetworkDxStatus } from '../../shared/networkdx.ts'

const EXECUTABLE = 'Toolbox-NetDx.Workbench.exe'
const STATE_FORMAT = 'toolbox-desktop-networkdx'
const STATE_VERSION = 1

export interface NetworkDxLauncherOptions {
  localAppData: string
  statePath: string
  launch(path: string): Promise<void>
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export function createNetworkDxLauncher(options: NetworkDxLauncherOptions) {
  const installedPath = join(options.localAppData, 'Programs', 'Toolbox-NetDx', EXECUTABLE)

  async function savedPath(): Promise<string | null> {
    let value: unknown
    try {
      value = JSON.parse(await readFile(options.statePath, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null
      throw error
    }
    if (typeof value !== 'object' || value === null) return null
    const state = value as Record<string, unknown>
    if (state.format !== STATE_FORMAT || state.version !== STATE_VERSION ||
        typeof state.path !== 'string' || !isAbsolute(state.path) || basename(state.path) !== EXECUTABLE) return null
    return resolve(state.path)
  }

  async function status(): Promise<NetworkDxStatus> {
    const portable = await savedPath()
    if (portable) return { source: 'portable', path: portable, available: await isExecutable(portable) }
    if (await isExecutable(installedPath)) return { source: 'installed', path: installedPath, available: true }
    return { source: null, path: null, available: false }
  }

  async function locate(selectedPath: string): Promise<NetworkDxStatus> {
    if (typeof selectedPath !== 'string' || !isAbsolute(selectedPath) || basename(selectedPath) !== EXECUTABLE) {
      throw new Error(`Select ${EXECUTABLE}.`)
    }
    const path = resolve(selectedPath)
    if (!await isExecutable(path)) throw new Error('The selected NetworkDX workbench is not a regular executable file.')
    await mkdir(dirname(options.statePath), { recursive: true })
    const temporary = `${options.statePath}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify({ format: STATE_FORMAT, version: STATE_VERSION, path }, null, 2)}\n`, { flag: 'wx' })
      await rename(temporary, options.statePath)
    } finally {
      await unlink(temporary).catch(() => {})
    }
    return { source: 'portable', path, available: true }
  }

  async function launch(): Promise<NetworkDxLaunchResult> {
    const current = await status()
    if (!current.available || !current.path || !current.source) {
      throw new Error('Locate NetworkDX or install the Toolbox-NetDx workbench first.')
    }
    await options.launch(current.path)
    return { source: current.source, path: current.path }
  }

  return { status, locate, launch }
}

export type NetworkDxLauncher = ReturnType<typeof createNetworkDxLauncher>
