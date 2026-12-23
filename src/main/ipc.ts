import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { IPC_INPUTS, type Channel } from '../shared/ipc.ts'
import type { Dispatch } from './dispatch.ts'

export function registerIpc(dispatch: Dispatch, isTrusted: (event: IpcMainInvokeEvent) => boolean): void {
  for (const channel of Object.keys(IPC_INPUTS) as Channel[]) {
    ipcMain.handle(channel, (event, raw: unknown) =>
      isTrusted(event) ? dispatch(channel, raw, 'user') : { ok: false, error: 'Untrusted sender' },
    )
  }
}
