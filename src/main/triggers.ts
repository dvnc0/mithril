import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Bot } from '../shared/bot.ts'
import { errorMessage } from '../shared/errors.ts'
import type { Run } from '../shared/events.ts'
import { isOver } from '../shared/report.ts'
import { entriesOf, viaOf, type Found, type Trigger } from '../shared/trigger.ts'
import { isWorthRetry, retryDelay } from './scheduler.ts'
import { GoneError } from './watch.ts'

const MINUTE = 60_000
const MAX_WAITING = 20
const MAX_SEEN = 5000

/** Something new that is not done yet: it waits for its first run or for another try, or its run is going on. */
const News = z.object({
  id: z.string(),
  text: z.string(),
  /** The run whose outcome is still open. */
  runId: z.string().nullable().default(null),
  /** How often it was tried again. */
  retries: z.number().default(0),
  retryAt: z.number().nullable().default(null),
  /** The run that `retryAt` is for. */
  failedRunId: z.string().nullable().default(null),
})
type News = z.infer<typeof News>

/** Kept between starts of the app, so that what came in the meantime is noticed and nothing is handled twice. */
export const Watched = z.object({
  botId: z.string(),
  /** The trigger this was made for, see `keyOf`. A changed one starts afresh. */
  key: z.string(),
  /** Null until the first check, which only takes note of what is already there. */
  seen: z.array(z.string()).nullable(),
  waiting: z.array(News),
})
export type Watched = z.infer<typeof Watched>

/** Without the retries, which change nothing about what is new. */
const keyOf = (trigger: Trigger) => JSON.stringify({ ...trigger, retries: undefined })
const isWaiting = ({ runId }: News) => runId === null

type Deps = {
  bots: () => Bot[]
  isBusy: (botId: string) => boolean
  /** Whether as many bots are running as may at once, together with `starting` that are about to. */
  isFull?: (starting: number) => boolean
  files: (trigger: Extract<Trigger, { type: 'folder' }>) => Promise<Found[]>
  /** Asks a connection or site, and gives its answer. */
  ask: (bot: Bot, via: ReturnType<typeof viaOf>) => Promise<string>
  /** Gets what is new ready for the bot, and gives the task. Throws a GoneError if that will never work. */
  prepare: (bot: Bot, trigger: Trigger, news: Found) => Promise<string>
  /** Returns the id of the run. Throws if the bot cannot start now. */
  start: (bot: Bot, task: string) => string
  runOf: (runId: string) => Run | null
  /** Called once per streak of problems. */
  problem: (bot: Bot, reason: string) => void
  load: () => Watched[]
  save: (watched: Watched[]) => void
}

/** Starts bots when there is something new for them, one run for each new thing. */
export class Triggers {
  private watched: Map<string, Watched>
  private saved: string
  /** When to ask again. Not kept, so that everything is checked when the app starts. */
  private readonly nextCheck = new Map<string, number>()
  private readonly nextStart = new Map<string, number>()
  private readonly working = new Map<string, Promise<void>>()
  /** Files as they were at the last look. One that still changes is not ready. */
  private readonly settling = new Map<string, Set<string>>()
  private readonly troubled = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private closed = false
  private starting = 0

  constructor(private readonly deps: Deps) {
    const watched = deps.load()
    this.watched = new Map(watched.map((item) => [item.botId, item]))
    this.saved = JSON.stringify(watched)
  }

  run(): void {
    this.tick()
    this.timer = setInterval(() => this.tick(), 5000)
  }

  async stop(): Promise<void> {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    await Promise.race([this.settled(), new Promise((resolve) => setTimeout(resolve, 3000))])
  }

  async settled(): Promise<void> {
    await Promise.all(this.working.values())
  }

  /** Tells the user what the bot's trigger finds right now, without starting anything. */
  async look(bot: Bot): Promise<string> {
    const { trigger } = bot.config
    if (!trigger) throw new Error('This bot has no trigger')
    const found = await this.find(bot, trigger)
    if (trigger.type !== 'folder' && !trigger.each) return `The answer is now:\n${found[0]?.text.slice(0, 1500) || '(empty)'}`
    const names = found.slice(0, 20).map(({ id, text }) => `- ${trigger.type === 'folder' ? text : id}`)
    const what = trigger.type === 'folder' ? 'matching files' : 'entries'
    return [`${found.length} ${what} there now. Only new ones start a run.`, ...names, ...(found.length > names.length ? [`…and ${found.length - names.length} more`] : [])].join('\n')
  }

  /** How many new things wait for a run of this bot, also for another try. */
  waitingFor(botId: string): number {
    return this.watched.get(botId)?.waiting.filter(isWaiting).length ?? 0
  }

  /** Whether a run that failed is about to be tried again. */
  willRetry(runId: string): boolean {
    const item = [...this.watched.values()].find(({ waiting }) => waiting.some((news) => news.runId === runId))
    const news = item?.waiting.find((other) => other.runId === runId)
    const trigger = this.deps.bots().find(({ id }) => id === item?.botId)?.config.trigger
    return isWorthRetry(this.deps.runOf(runId)) && news !== undefined && !!trigger && keyOf(trigger) === item?.key && news.retries < trigger.retries
  }

  /** Call when the user continues a run by hand, or replies to it in the new run `by`, so that it is not tried again as well. */
  continued(runId: string, by = runId): void {
    // A reply to a run that did its job says nothing about the news.
    if (by !== runId && !isWorthRetry(this.deps.runOf(runId))) return
    for (const { waiting } of this.watched.values()) {
      for (const news of waiting) if (news.runId === runId || news.failedRunId === runId) Object.assign(news, { runId: by, retryAt: null, failedRunId: null })
    }
    this.save()
  }

  tick(now = Date.now()): void {
    if (this.closed) return
    const watched = new Map<string, Watched>()
    for (const bot of this.deps.bots()) {
      const { trigger } = bot.config
      if (!trigger) continue
      const key = keyOf(trigger)
      const before = this.watched.get(bot.id)
      if (before?.key !== key) for (const map of [this.nextCheck, this.nextStart, this.settling]) map.delete(bot.id)
      const item = before?.key === key ? before : { botId: bot.id, key, seen: null, waiting: [] }
      watched.set(bot.id, item)
      if (this.working.has(bot.id)) continue
      const work = this.handle(bot, trigger, item, now).finally(() => this.working.delete(bot.id))
      this.working.set(bot.id, work)
    }
    this.watched = watched
    this.save()
  }

  private async handle(bot: Bot, trigger: Trigger, item: Watched, now: number): Promise<void> {
    try {
      this.settle(item, trigger.retries, now)
      if ((this.nextCheck.get(bot.id) ?? 0) <= now) {
        this.nextCheck.set(bot.id, trigger.type === 'folder' ? now : now + trigger.minutes * MINUTE)
        const found = await this.find(bot, trigger)
        // The bot may have been changed or deleted meanwhile.
        if (!this.isCurrent(item)) return
        this.takeNote(bot, trigger, item, found)
      }
      const news = item.waiting.find((other) => isWaiting(other) && (other.retryAt ?? 0) <= now)
      if (news && !this.deps.isBusy(bot.id) && (this.nextStart.get(bot.id) ?? 0) <= now && !this.deps.isFull?.(this.starting)) await this.start(bot, trigger, item, news, now)
      else if (!news) this.troubled.delete(bot.id)
    } catch (error) {
      if (this.isCurrent(item)) this.report(bot, errorMessage(error))
    }
  }

  /** Looks at how the runs went. Those that failed are tried again, and the others are done. */
  private settle(item: Watched, maxRetries: number, now: number): void {
    item.waiting = item.waiting.flatMap((news) => {
      // The user may have lowered the number since the run failed.
      if (news.runId === null) return news.retries <= maxRetries ? [news] : []
      const run = this.deps.runOf(news.runId)
      if (run && !isOver(run)) return [news]
      if (!isWorthRetry(run) || news.retries >= maxRetries) return []
      return [{ ...news, runId: null, retries: news.retries + 1, retryAt: now + retryDelay(news.retries), failedRunId: news.runId }]
    })
  }

  private async find(bot: Bot, trigger: Trigger): Promise<Found[]> {
    if (trigger.type === 'folder') return this.deps.files(trigger)
    const answer = await this.deps.ask(bot, viaOf(trigger))
    return trigger.each ? entriesOf(answer, trigger.each) : [{ id: createHash('sha256').update(answer).digest('hex'), text: answer }]
  }

  private takeNote(bot: Bot, trigger: Trigger, item: Watched, found: Found[]): void {
    const before = item.seen
    const known = new Set(before)
    const last = this.settling.get(bot.id)
    this.settling.set(bot.id, new Set(found.map(({ id }) => id)))
    const isReady = ({ id }: Found) => trigger.type !== 'folder' || last?.has(id) === true
    const fresh = before === null ? [] : found.filter((news) => !known.has(news.id) && isReady(news))
    const ids = before === null ? found.map(({ id }) => id) : [...found.filter((news) => known.has(news.id)), ...fresh].map(({ id }) => id)
    // An answer can change back to what it was. Files and entries are remembered after they are gone.
    item.seen = trigger.type !== 'folder' && !trigger.each ? ids : [...new Set([...ids, ...(before ?? [])])].slice(0, Math.max(MAX_SEEN, ids.length))
    // Only the latest state of a file that changed while it was waiting. One that a run works with is not tried again either.
    if (trigger.type === 'folder') item.waiting = item.waiting.filter(({ text }) => !fresh.some((news) => news.text === text))
    // Above the most that can wait, once a run that failed is back in a full queue.
    const room = Math.max(0, MAX_WAITING - item.waiting.filter(isWaiting).length)
    item.waiting.push(...fresh.slice(0, room).map((news) => News.parse(news)))
    this.save()
    if (fresh.length > room) this.report(bot, `${fresh.length} new things came at once. At most ${MAX_WAITING} can wait, so ${fresh.length - room} were left out`)
  }

  private async start(bot: Bot, trigger: Trigger, item: Watched, news: News, now: number): Promise<void> {
    this.starting += 1
    try {
      const task = await this.deps.prepare(bot, trigger, news)
      // The bot may have been changed or deleted meanwhile, or the user continued the run that failed.
      if (!this.isCurrent(item) || !isWaiting(news)) return
      // At once, since the run may fail before anything else happens here.
      Object.assign(news, { runId: this.deps.start(bot, task), retryAt: null, failedRunId: null })
      this.troubled.delete(bot.id)
    } catch (error) {
      if (!(error instanceof GoneError)) {
        this.nextStart.set(bot.id, now + MINUTE)
        throw error
      }
      // Nothing was said about the failure yet, so this is always worth a message.
      if (news.retryAt !== null) this.troubled.delete(bot.id)
      this.report(bot, news.retryAt === null ? error.message : `${error.message}, so its failed run is not tried again`)
      item.waiting = item.waiting.filter((other) => other !== news)
    } finally {
      this.starting -= 1
    }
    this.save()
  }

  private isCurrent(item: Watched): boolean {
    return !this.closed && this.watched.get(item.botId) === item
  }

  private report(bot: Bot, reason: string): void {
    if (!this.troubled.has(bot.id)) this.deps.problem(bot, reason)
    this.troubled.add(bot.id)
  }

  private save(): void {
    if (this.closed) return
    const all = [...this.watched.values()]
    const text = JSON.stringify(all)
    if (text !== this.saved) this.deps.save(all)
    this.saved = text
  }
}
