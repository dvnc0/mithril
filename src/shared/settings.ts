import { z } from 'zod'

const Days = z.number().int().min(1).max(3650).nullable().default(null)

/** What Mithril may spend, use and keep. Null means no limit. */
export const Upkeep = z.strictObject({
  /** Dollars per calendar month, for all bots together. */
  monthlyCapUsd: z.number().positive().max(1_000_000).nullable().default(null),
  /** Runs at the same time. Bots that start by themselves wait for room, and others start anyway. */
  maxRunning: z.number().int().min(1).max(100).nullable().default(4),
  /** Screenshots in the log. */
  keepPicturesDays: Days,
  /** Files that bots saved or were given. */
  keepFilesDays: Days,
})
export type Upkeep = z.infer<typeof Upkeep>

export const AppSettings = z.strictObject({
  /** Closing the window leaves Mithril running, so schedules keep working. */
  background: z.boolean(),
  /** Only together with `background`, since it starts without a window. */
  startAtLogin: z.boolean(),
  ...Upkeep.shape,
})
export type AppSettings = z.infer<typeof AppSettings>
