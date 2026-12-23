import type { Channel, IpcInput, IpcOutputs, MithrilApi } from '../shared/ipc.ts'

declare global {
  interface Window {
    mithril: MithrilApi
  }
}

export async function call<C extends Channel>(
  channel: C,
  ...args: undefined extends IpcInput<C> ? [] : [IpcInput<C>]
): Promise<IpcOutputs[C]> {
  const result = await window.mithril.invoke(channel, args[0] as IpcInput<C>)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

export const onDataChanged: MithrilApi['onDataChanged'] = (listener) => window.mithril.onDataChanged(listener)
export const onRunUpdate: MithrilApi['onRunUpdate'] = (listener) => window.mithril.onRunUpdate(listener)
