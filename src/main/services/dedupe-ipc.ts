import { BrowserWindow, dialog, ipcMain } from 'electron'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { realpath } from 'node:fs/promises'
import type {
  DedupeExecuteInput,
  DedupeExecutionResult,
  DedupePlanInput,
  DedupeProgress
} from '../../shared/dedupe'
import { DedupeSession } from './dedupe-session'

export function registerDedupeIpc(rendererUrl: string): void {
  const sessions = new WeakMap<WebContents, DedupeSession>()
  const trustedUrl = new URL(rendererUrl).href.split('#', 1)[0]

  function owner(event: IpcMainInvokeEvent): BrowserWindow {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (
      !win ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url.split('#', 1)[0] !== trustedUrl
    ) {
      throw new Error('Open Dedupe from Toolbox Desktop.')
    }
    return win
  }

  function sessionFor(sender: WebContents): DedupeSession {
    let session = sessions.get(sender)
    if (!session) {
      session = new DedupeSession()
      sessions.set(sender, session)
    }
    return session
  }

  ipcMain.handle('dedupe:pick-folder', async event => {
    const session = sessionFor(event.sender)
    if (session.busy) throw new Error('Cancel the current task before choosing another folder.')
    const result = await dialog.showOpenDialog(owner(event), {
      title: 'Choose a folder to deduplicate',
      properties: ['openDirectory']
    })
    return result.canceled || !result.filePaths[0] ? null : realpath(result.filePaths[0])
  })

  ipcMain.handle('dedupe:plan', async (event, jobId: unknown, input: unknown) => {
    owner(event)
    const session = sessionFor(event.sender)
    const destroy = () => session.cancel(typeof jobId === 'string' ? jobId : '')
    event.sender.once('destroyed', destroy)
    try {
      return await session.createPlan(jobId as string, input as DedupePlanInput)
    } finally {
      event.sender.removeListener('destroyed', destroy)
    }
  })

  ipcMain.handle('dedupe:progress', (event, jobId: unknown): DedupeProgress | null => {
    owner(event)
    return sessionFor(event.sender).progress(jobId as string)
  })

  ipcMain.handle('dedupe:cancel', (event, jobId: unknown) => {
    owner(event)
    sessionFor(event.sender).cancel(jobId as string)
  })

  ipcMain.handle('dedupe:execute', async (event, input: unknown): Promise<DedupeExecutionResult> => {
    owner(event)
    const session = sessionFor(event.sender)
    const executeInput = input as DedupeExecuteInput | null
    const id = typeof executeInput?.id === 'string' ? executeInput.id : ''
    const destroy = () => session.cancel(id)
    event.sender.once('destroyed', destroy)
    try {
      return await session.execute(executeInput as DedupeExecuteInput)
    } finally {
      event.sender.removeListener('destroyed', destroy)
    }
  })
}
