import { z } from 'zod'

export const AppSettings = z.strictObject({
  /** Closing the window leaves Mithril running, so schedules keep working. */
  background: z.boolean(),
  /** Only together with `background`, since it starts without a window. */
  startAtLogin: z.boolean(),
})
export type AppSettings = z.infer<typeof AppSettings>
