import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Bot } from '../shared/bot.ts'
import { errorMessage } from '../shared/errors.ts'
import { entriesOf, viaOf, type Found, type Trigger } from '../shared/trigger.ts'
import { GoneError } from './watch.ts'

const MINUTE = 60_000
const MAX_WAITING = 20
const MAX_SEEN = 5000

/** Kept between starts of the app, so that what came in the meantime is noticed and nothing is handled twice. */
export const Watched = z.object({
  botId: z.string(),
  /** The trigger this was made for. A changed one starts afresh. */
  key: z.string(),
  /** Null until the first check, which only takes note of what is already there. */
  seen: z.array(z.string()).nullable(),
  waiting: z.array(z.object({ id: z.string(), text: z.string() })),
})
export type Watched = z.infer<typeof Watched>

type Deps = {
  bots: () => Bot[]
  isBusy: (botId: string) => boolean
  /** Whether as many bots are running as may at once, together with `starting` that are about to. */
  isFull?: (starting: number) => boolean
  files: (trigger: Extract<Trigger, { type: 'folder' }>) => Promise<Found[]>
  /** Asks a connection or site, and gives its answer. */
  ask: (bot: Bot, via: ReturnType<typeof viaOf>) => Promise<string>
  /** Throws if the bot cannot start now, or a GoneError if it never can with this. */
  start: (bot: Bot, trigger: Trigger, news: Found) => Promise<void>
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

  /** How many new things wait for a run of this bot. */
  waitingFor(botId: string): number {
    return this.watched.get(botId)?.waiting.length ?? 0
  }

  tick(now = Date.now()): void {
    if (this.closed) return
    const watched = new Map<string, Watched>()
    for (const bot of this.deps.bots()) {
      const { trigger } = bot.config
      if (!trigger) continue
      const key = JSON.stringify(trigger)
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
      if ((this.nextCheck.get(bot.id) ?? 0) <= now) {
        this.nextCheck.set(bot.id, trigger.type === 'folder' ? now : now + trigger.minutes * MINUTE)
        const found = await this.find(bot, trigger)
        // The bot may have been changed or deleted meanwhile.
        if (!this.isCurrent(item)) return
        this.takeNote(bot, trigger, item, found)
      }
      const [news] = item.waiting
      if (news && !this.deps.isBusy(bot.id) && (this.nextStart.get(bot.id) ?? 0) <= now && !this.deps.isFull?.(this.starting)) await this.start(bot, trigger, item, news, now)
      else if (!news) this.troubled.delete(bot.id)
    } catch (error) {
      if (this.isCurrent(item)) this.report(bot, errorMessage(error))
    }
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
    // Only the latest state of a file that changed while it was waiting.
    if (trigger.type === 'folder') item.waiting = item.waiting.filter(({ text }) => !fresh.some((news) => news.text === text))
    const room = MAX_WAITING - item.waiting.length
    item.waiting.push(...fresh.slice(0, room))
    this.save()
    if (fresh.length > room) this.report(bot, `${fresh.length} new things came at once. At most ${MAX_WAITING} can wait, so ${fresh.length - room} were left out`)
  }

  private async start(bot: Bot, trigger: Trigger, item: Watched, news: Found, now: number): Promise<void> {
    this.starting += 1
    try {
      await this.deps.start(bot, trigger, news)
      this.troubled.delete(bot.id)
    } catch (error) {
      if (!(error instanceof GoneError)) {
        this.nextStart.set(bot.id, now + MINUTE)
        throw error
      }
      this.report(bot, error.message)
    } finally {
      this.starting -= 1
    }
    item.waiting = item.waiting.filter((other) => other !== news)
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
