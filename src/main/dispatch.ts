import type { z } from 'zod'
import { errorMessage } from '../shared/errors.ts'
import type { Source } from '../shared/events.ts'
import { IPC_INPUTS, type Channel, type IpcOutputs, type IpcResult } from '../shared/ipc.ts'

export type Handlers = {
  [C in Channel]: (input: z.output<(typeof IPC_INPUTS)[C]>, source: Source) => IpcOutputs[C] | Promise<IpcOutputs[C]>
}
export type Dispatch = (channel: Channel, raw: unknown, source: Source) => Promise<IpcResult<unknown>>

/** Validates a request and answers it. The window and other programs share this, so they can do the same things. */
export function createDispatch(handlers: Handlers): Dispatch {
  const dispatch = async <C extends Channel>(channel: C, raw: unknown, source: Source): Promise<IpcResult<IpcOutputs[C]>> => {
    const parsed = IPC_INPUTS[channel].safeParse(raw)
    if (!parsed.success) return { ok: false, error: parsed.error.issues.map(({ message }) => message).join('. ') }
    try {
      return { ok: true, value: await handlers[channel](parsed.data as z.output<(typeof IPC_INPUTS)[C]>, source) }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }
  return dispatch
}
