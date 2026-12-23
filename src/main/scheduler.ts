import type { Bot } from '../shared/bot.ts'
import { nextTime } from '../shared/schedule.ts'

type Deps = {
  bots: () => Bot[]
  start: (bot: Bot, task: string) => void
  /** Called once per streak of missed runs, so that a busy bot does not flood the log. */
  skipped: (bot: Bot, reason: string) => void
}

/** Starts bots on their schedules while the app is open. Times that pass while it is closed are missed. */
export class Scheduler {
  private due = new Map<string, Date>()
  private readonly skipping = new Set<string>()
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly deps: Deps) {}

  run(): void {
    this.tick()
    this.timer = setInterval(() => this.tick(), 10_000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  tick(now = new Date()): void {
    const due = new Map<string, Date>()
    for (const bot of this.deps.bots()) {
      const { schedule } = bot.config
      if (!schedule) continue
      // A changed schedule starts afresh.
      const key = `${bot.id} ${JSON.stringify(schedule)}`
      const time = this.due.get(key) ?? nextTime(schedule, now)
      due.set(key, time <= now ? nextTime(schedule, now) : time)
      if (time > now) continue
      try {
        this.deps.start(bot, schedule.task)
        this.skipping.delete(bot.id)
      } catch (error) {
        if (!this.skipping.has(bot.id)) this.deps.skipped(bot, error instanceof Error ? error.message : String(error))
        this.skipping.add(bot.id)
      }
    }
    this.due = due
  }
}
