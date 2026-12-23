import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { RunUpdate } from '../shared/events.ts'
import type { MithrilApi } from '../shared/ipc.ts'

// Main validates the channel's input and sender; unknown channels have no handler.
const api: MithrilApi = {
  invoke: (channel, input) => ipcRenderer.invoke(channel, input),
  onRunUpdate: (listener) => {
    const handler = (_event: IpcRendererEvent, update: RunUpdate) => listener(update)
    ipcRenderer.on('run:update', handler)
    return () => ipcRenderer.off('run:update', handler)
  },
}

contextBridge.exposeInMainWorld('mithril', api)
