import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { errorMessage } from '../shared/errors.ts'
import { IPC_INPUTS, type Channel, type IpcOutputs, type IpcResult } from '../shared/ipc.ts'

type Handlers = {
  [C in Channel]: (input: z.output<(typeof IPC_INPUTS)[C]>) => IpcOutputs[C] | Promise<IpcOutputs[C]>
}

export function registerIpc(handlers: Handlers, isTrusted: (event: IpcMainInvokeEvent) => boolean): void {
  const register = <C extends Channel>(channel: C) => {
    ipcMain.handle(channel, async (event, raw: unknown): Promise<IpcResult<IpcOutputs[C]>> => {
      if (!isTrusted(event)) return { ok: false, error: 'Untrusted sender' }
      const parsed = IPC_INPUTS[channel].safeParse(raw)
      if (!parsed.success) return { ok: false, error: parsed.error.issues.map((issue) => issue.message).join('. ') }
      try {
        const input = parsed.data as z.output<(typeof IPC_INPUTS)[C]>
        return { ok: true, value: await handlers[channel](input) }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    })
  }
  for (const channel of Object.keys(IPC_INPUTS) as Channel[]) register(channel)
}
