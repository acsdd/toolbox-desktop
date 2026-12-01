import { contextBridge, ipcRenderer } from 'electron'
import { createCompanionControlBridge } from './companion-control.ts'

contextBridge.exposeInMainWorld('toolboxControl', createCompanionControlBridge(
  (channel, method, input) => ipcRenderer.invoke(channel, method, input)
))
