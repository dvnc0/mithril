import type { Run } from './events.ts'
import type { Idea } from './ideas.ts'
import type { Approval } from './policy.ts'

/** A bot that starts by itself, and what it is up to. */
export type Upcoming = {
  botId: string
  /** When its schedule is due next. Null without a schedule, and while it is paused. */
  next: string | null
  /** It is due, but as many bots are running as may at once. */
  queued: boolean
  /** New things its trigger found that wait for a run. */
  news: number
  paused: 'bot' | 'workspace' | null
}

/** What all bots are doing, in every workspace. */
export type Overview = {
  /** What waits for the user, oldest first. */
  needs: { approval: Approval; run: Run }[]
  /** Improvements that bots suggested and that have enough votes, for the user to decide. */
  ideas: Pick<Idea, 'id' | 'botId' | 'title' | 'votes'>[]
  active: Run[]
  upcoming: Upcoming[]
  /** Runs of the last week that went wrong, newest first. */
  problems: Run[]
  /** How many runs count towards `maxRunning` now. */
  running: number
  maxRunning: number | null
}
