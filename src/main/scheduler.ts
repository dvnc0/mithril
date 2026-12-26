import { z } from 'zod'
import type { Bot } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import { isOver } from '../shared/report.ts'
import { nextTime } from '../shared/schedule.ts'

const MINUTE = 60_000
/** A run this late still counts as on time, for example after the computer woke up. */
const GRACE_MS = 5 * MINUTE
/** How long to wait before each new attempt. */
const RETRY_MS = [1 * MINUTE, 5 * MINUTE, 15 * MINUTE]

/** Times are milliseconds. Kept between starts of the app, so that a missed run is noticed. */
export const Planned = z.object({
  botId: z.string(),
  /** The schedule this was made for. A changed schedule starts afresh. */
  key: z.string(),
  due: z.number(),
  /** The run whose outcome is still open. */
  runId: z.string().nullable(),
  /** How often the last run was tried again. */
  retries: z.number(),
  retryAt: z.number().nullable(),
  /** The run that `retryAt` is for. */
  failedRunId: z.string().nullable().default(null),
})
export type Planned = z.infer<typeof Planned>

type Deps = {
  bots: () => Bot[]
  /** Returns the id of the run. Throws if the bot cannot start now. */
  start: (bot: Bot, task: string) => string
  runOf: (runId: string) => Run | null
  /** Called once per streak of missed runs, so that a busy bot does not flood the log. */
  skipped: (bot: Bot, reason: string) => void
  /** A scheduled run failed and will not be tried again. */
  failed: (bot: Bot, run: Run) => void
  load: () => Planned[]
  save: (plans: Planned[]) => void
}

/** Starts bots on their schedules while the app is open, in the background or not. */
export class Scheduler {
  private plans: Map<string, Planned>
  private saved: string
  /** Bots whose due time comes from before the app was closed. */
  private restored: Set<string>
  private readonly skipping = new Set<string>()
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly deps: Deps) {
    const plans = deps.load()
    this.plans = new Map(plans.map((plan) => [plan.botId, plan]))
    this.saved = JSON.stringify(plans)
    this.restored = new Set(this.plans.keys())
  }

  run(): void {
    this.tick()
    this.timer = setInterval(() => this.tick(), 10_000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Whether a run that failed is about to be tried again. */
  willRetry(runId: string): boolean {
    const plan = [...this.plans.values()].find((other) => other.runId === runId)
    const status = this.deps.runOf(runId)?.status
    const bot = plan && this.deps.bots().find(({ id }) => id === plan.botId)
    return (status === 'failed' || status === 'interrupted') && plan !== undefined && plan.retries < (bot?.config.schedule?.retries ?? 0)
  }

  /** Call when the user continues a run by hand, so that it is not tried again as well. */
  continued(runId: string): void {
    for (const plan of this.plans.values()) if (plan.retryAt !== null && plan.failedRunId === runId) Object.assign(plan, { runId, retryAt: null, failedRunId: null })
  }

  tick(now = new Date()): void {
    const plans = new Map<string, Planned>()
    for (const bot of this.deps.bots()) {
      const { schedule } = bot.config
      if (!schedule) continue
      const key = JSON.stringify(schedule)
      const before = this.plans.get(bot.id)
      const next = () => nextTime(schedule, now).getTime()
      const plan: Planned = before?.key === key ? { ...before } : { botId: bot.id, key, due: next(), runId: before?.runId ?? null, retries: before?.retries ?? 0, retryAt: null, failedRunId: null }
      plans.set(bot.id, plan)
      this.settle(bot, plan, schedule.retries, now)
      if (plan.due <= now.getTime()) {
        const late = now.getTime() - plan.due > GRACE_MS
        if (late && !schedule.catchUp && (schedule.type === 'times' || this.restored.has(bot.id))) {
          this.skip(bot, 'Mithril was closed or the computer was asleep at that time')
          plan.due = next()
        } else if (this.start(bot, plan, schedule.task)) {
          plan.due = next()
          plan.retries = 0
        } else if (!schedule.catchUp) plan.due = next()
      } else if (plan.retryAt !== null && plan.retryAt <= now.getTime()) this.start(bot, plan, schedule.task)
    }
    this.plans = plans
    this.restored = new Set()
    const text = JSON.stringify([...plans.values()])
    if (text !== this.saved) this.deps.save([...plans.values()])
    this.saved = text
  }

  /** Looks at how the last run went, and plans another try if it failed. */
  private settle(bot: Bot, plan: Planned, maxRetries: number, now: Date): void {
    if (plan.runId === null) return
    const run = this.deps.runOf(plan.runId)
    if (run && !isOver(run)) return
    plan.runId = null
    if (!run || (run.status !== 'failed' && run.status !== 'interrupted')) return
    if (plan.retries < maxRetries) {
      plan.retryAt = now.getTime() + (RETRY_MS[plan.retries] ?? RETRY_MS[RETRY_MS.length - 1] ?? 0)
      plan.retries += 1
      plan.failedRunId = run.id
    } else this.deps.failed(bot, run)
  }

  private start(bot: Bot, plan: Planned, task: string): boolean {
    try {
      plan.runId = this.deps.start(bot, task)
      plan.retryAt = null
      this.skipping.delete(bot.id)
      return true
    } catch (error) {
      this.skip(bot, error instanceof Error ? error.message : String(error))
      return false
    }
  }

  private skip(bot: Bot, reason: string): void {
    if (!this.skipping.has(bot.id)) this.deps.skipped(bot, reason)
    this.skipping.add(bot.id)
  }
}
