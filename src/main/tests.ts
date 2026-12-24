import type { Bot, BotConfig } from '../shared/bot.ts'
import { errorMessage } from '../shared/errors.ts'
import type { Run, Source } from '../shared/events.ts'
import { isOver } from '../shared/report.ts'
import { canonical } from '../shared/review.ts'
import type { TestResults } from '../shared/test.ts'
import type { BotVersion } from '../shared/workspace.ts'
import type { Store } from './store.ts'

type Deps = {
  store: Store
  isBusy: (botId: string) => boolean
  /** Throws if the bot cannot start now. */
  start: (bot: Bot, test: string, by: Source) => void
  problem: (bot: Bot, reason: string) => void
}

/** Runs the tests of a bot one after another, since a bot does one thing at a time. Not kept when the app closes. */
export class TestQueue {
  private readonly queues = new Map<string, { names: string[]; by: Source }>()
  private closed = false

  constructor(private readonly deps: Deps) {}

  /** Null means all of them. */
  add(botId: string, names: string[] | null, by: Source): void {
    const bot = this.deps.store.getBot(botId)
    if (!bot) throw new Error('That bot no longer exists')
    const known = bot.config.tests.map(({ name }) => name)
    const missing = names?.find((name) => !known.includes(name))
    if (missing !== undefined) throw new Error(`${bot.config.name} has no test called ${missing}`)
    if (known.length === 0) throw new Error(`${bot.config.name} has no tests yet`)
    const queue = this.queues.get(botId)
    if (!queue && this.deps.isBusy(botId) && !this.isTesting(botId)) throw new Error('This bot is busy. Test it once its run is over.')
    this.queues.set(botId, { names: [...new Set([...(queue?.names ?? []), ...(names ?? known)])], by })
    try {
      this.next(botId)
    } catch (error) {
      this.queues.delete(botId)
      throw error
    }
  }

  cancel(botId: string): void {
    this.queues.delete(botId)
  }

  close(): void {
    this.closed = true
    this.queues.clear()
  }

  /** Call when a run has ended. */
  ended({ botId }: Run): void {
    // The bot counts as busy until whoever reports this is done.
    setImmediate(() => {
      try {
        this.next(botId)
      } catch (error) {
        this.queues.delete(botId)
        const bot = this.deps.store.getBot(botId)
        if (bot) this.deps.problem(bot, errorMessage(error))
      }
    })
  }

  results(botId: string): TestResults {
    const { store } = this.deps
    const bot = store.getBot(botId)
    if (!bot) throw new Error('That bot no longer exists')
    const { tests } = bot.config
    const mine = fingerprint(bot.config)
    const runs = store.testRuns(botId)
    const results = tests.flatMap((test) => {
      const last = runs.find(({ run }) => run.test === test.name)
      if (!last) return []
      const asTested = last.config.tests.find(({ name }) => name === test.name)
      return [{ run: last.run, current: canonical(asTested) === canonical(test) && fingerprint(last.config) === mine }]
    })
    return { results, queued: this.queues.get(botId)?.names ?? [] }
  }

  private isTesting(botId: string): boolean {
    return this.deps.store.testRuns(botId).some(({ run }) => !isOver(run))
  }

  private next(botId: string): void {
    const queue = this.queues.get(botId)
    // Something else may have started first. The tests go on when it ends.
    if (!queue || this.closed || this.deps.isBusy(botId)) return
    const bot = this.deps.store.getBot(botId)
    const names = queue.names.filter((name) => bot?.config.tests.some((test) => test.name === name))
    const [name, ...rest] = names
    if (rest.length > 0) this.queues.set(botId, { ...queue, names: rest })
    else this.queues.delete(botId)
    if (bot && name !== undefined) this.deps.start(bot, name, queue.by)
  }
}

/** How the tests went for each version of a bot. Versions that differ only in their tests share results. */
export function withTests(store: Store, botId: string, versions: BotVersion[]): BotVersion[] {
  const byVersion = Map.groupBy(store.testRuns(botId).filter(({ run }) => run.verdict), ({ config }) => fingerprint(config))
  return versions.map((version) => {
    const latest = new Map(byVersion.get(fingerprint(version.config))?.toReversed().map(({ run }) => [run.test, run.verdict?.passed]))
    return latest.size === 0 ? version : { ...version, tests: { passed: [...latest.values()].filter(Boolean).length, total: latest.size } }
  })
}

const fingerprint = (config: BotConfig) => canonical({ ...config, tests: [] })
