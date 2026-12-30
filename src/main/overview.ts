import { nameOfCopy, type Bot } from '../shared/bot.ts'
import type { Overview, Upcoming } from '../shared/overview.ts'
import type { RunManager } from './runs.ts'
import type { Scheduler } from './scheduler.ts'
import { upkeepOf } from './spending.ts'
import type { Store } from './store.ts'
import type { Triggers } from './triggers.ts'

const WEEK = 7 * 24 * 3_600_000
const MAX_PROBLEMS = 20

type Deps = { store: Store; runs: Pick<RunManager, 'running'>; scheduler: Pick<Scheduler, 'upcoming'>; triggers: Pick<Triggers, 'waitingFor'> }

const timeOf = ({ next }: Upcoming) => (next === null ? Number.MAX_VALUE : Date.parse(next))

/** What all bots are doing, so that the user need not go through them one by one. */
export function overviewOf({ store, runs, scheduler, triggers }: Deps, now = new Date()): Overview {
  const plans = new Map(scheduler.upcoming().map((plan) => [plan.botId, plan]))
  const resting = new Set(store.listWorkspaces().filter(({ schedulesPaused }) => schedulesPaused).map(({ id }) => id))
  const upcoming = store.listBots().flatMap((bot): Upcoming[] => {
    const { schedule, trigger } = bot.config
    if (!schedule && !trigger) return []
    const paused = bot.paused ? 'bot' : resting.has(bot.workspaceId) ? 'workspace' : null
    const plan = paused === null && schedule ? plans.get(bot.id) : undefined
    return [{ botId: bot.id, next: plan ? new Date(plan.at).toISOString() : null, queued: plan?.queued ?? false, news: paused === null ? triggers.waitingFor(bot.id) : 0, paused }]
  })
  return {
    needs: store.pendingApprovals().flatMap((approval) => {
      const run = store.getRun(approval.runId)
      return run ? [{ approval, run }] : []
    }),
    ideas: store.listBots().flatMap((bot) => store.listIdeas(bot.id)).filter(({ status }) => status === 'proposed').map(({ id, botId, title, votes }) => ({ id, botId, title, votes })),
    active: store.listRuns({ open: true }),
    // Bots without a time come last, in the order of the sidebar.
    upcoming: upcoming.toSorted((a, b) => timeOf(a) - timeOf(b)),
    problems: store.problemRuns(new Date(now.getTime() - WEEK), MAX_PROBLEMS),
    running: runs.running,
    maxRunning: upkeepOf(store).maxRunning,
  }
}

/** Makes another bot with the same settings. Its computer, memory and history are its own. */
export function duplicateBot(store: Store, bot: Bot): Bot {
  const name = nameOfCopy(bot.config.name, store.botsIn(bot.workspaceId).map(({ config }) => config.name))
  // Two bots doing the same job at the same time is rarely what the user wants, at least until one of them is changed.
  return store.saveBot(undefined, { ...bot.config, name }, { workspaceId: bot.workspaceId, paused: bot.config.schedule !== null || bot.config.trigger !== null })
}
