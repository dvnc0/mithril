import { z } from 'zod'

/** Tries again this often if a run fails. */
export const Retries = z.number().int().min(0).max(3).default(0)

const common = {
  task: z.string().max(100_000).default(''),
  /** Run as soon as possible if the time passed while Mithril was closed or the bot was busy. Otherwise that run is skipped. */
  catchUp: z.boolean().default(false),
  retries: Retries,
}

export const Schedule = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('interval'), minutes: z.number().int().min(1).max(10_080), ...common }),
  z.strictObject({
    type: z.literal('times'),
    /** Local time of day. */
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 09:30'),
    /** 0 is Sunday. */
    days: z.array(z.number().int().min(0).max(6)).min(1, 'Choose at least one day').max(7),
    ...common,
  }),
])
export type Schedule = z.infer<typeof Schedule>

/** The first time after `after` that a schedule is due. */
export function nextTime(schedule: Schedule, after: Date): Date {
  if (schedule.type === 'interval') return new Date(after.getTime() + schedule.minutes * 60_000)
  const [hours = 0, minutes = 0] = schedule.at.split(':').map(Number)
  for (let ahead = 0; ahead <= 7; ahead++) {
    // Built from local parts, so the time of day stays right when the clocks change.
    const time = new Date(after.getFullYear(), after.getMonth(), after.getDate() + ahead, hours, minutes)
    if (time > after && schedule.days.includes(time.getDay())) return time
  }
  throw new Error('This schedule has no days')
}

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function describeSchedule(schedule: Schedule): string {
  if (schedule.type === 'interval') return `every ${schedule.minutes === 1 ? 'minute' : `${schedule.minutes} minutes`}`
  const days = schedule.days.length === 7 ? 'every day' : schedule.days.toSorted((a, b) => a - b).map((day) => DAY_NAMES[day]).join(', ')
  return `${days} at ${schedule.at}`
}
