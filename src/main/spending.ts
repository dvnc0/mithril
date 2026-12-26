import { z } from 'zod'
import { formatCost } from '../shared/model.ts'
import { Upkeep } from '../shared/settings.ts'
import { monthBounds, monthOf, type Spent, type SpendingReport } from '../shared/upkeep.ts'
import type { Store } from './store.ts'

const Told = z.object({ month: z.string(), capUsd: z.number(), percent: z.number() })
const EARLY_PERCENT = 80

export const upkeepOf = (store: Store): Upkeep => Upkeep.catch(Upkeep.parse({})).parse(store.getSetting('upkeep') ?? {})

/** What all bots cost together, and the limit on it. Everything comes from the log. */
export class Spending {
  constructor(private readonly store: Store, private readonly notify: (title: string, body: string) => void) {}

  /** Why no model may be called now, or null. */
  reached(now = new Date()): string | null {
    const { monthlyCapUsd } = upkeepOf(this.store)
    if (monthlyCapUsd === null || this.spent(now) < monthlyCapUsd) return null
    return `Your bots reached the limit of ${formatCost(monthlyCapUsd)} for this month. You can raise it on the Spending page`
  }

  /** Tells the user once when the limit is near and once when it is reached. Call after each model call. */
  check(now = new Date()): void {
    const { monthlyCapUsd: capUsd } = upkeepOf(this.store)
    if (capUsd === null) return
    const spent = this.spent(now)
    const percent = spent >= capUsd ? 100 : spent >= (capUsd * EARLY_PERCENT) / 100 ? EARLY_PERCENT : 0
    const month = monthOf(now)
    const told = Told.nullable().catch(null).parse(this.store.getSetting('spendingTold'))
    if (percent === 0 || (told?.month === month && told.capUsd === capUsd && told.percent >= percent)) return
    this.store.setSetting('spendingTold', { month, capUsd, percent })
    if (percent === 100) this.notify('Your bots reached the limit for this month', `They spent ${formatCost(spent)} and will not call models until you raise it.`)
    else this.notify('Your bots are close to the limit for this month', `They spent ${formatCost(spent)} of ${formatCost(capUsd)}.`)
  }

  report(month = monthOf(new Date()), now = new Date()): SpendingReport {
    const { from, to } = monthBounds(month)
    const rows = this.store.spending(from, to)
    const names = new Map(this.store.listBots().map(({ id, config }) => [id, config.name]))
    const current = monthOf(now)
    const months = this.store.spendingByMonth(new Date(now.getFullYear() - 1, now.getMonth(), 1))
    return {
      month,
      total: add(rows),
      bots: grouped(rows, ({ botId }) => botId, (row) => (row.botId === '' ? 'Build chats' : (names.get(row.botId) ?? `${row.botName} (deleted)`))),
      models: grouped(rows, ({ modelId }) => modelId, ({ modelId }) => modelId || 'Unknown model'),
      months: months.some((other) => other.month === current) ? months : [{ month: current, costUsd: 0 }, ...months],
      now: { costUsd: this.spent(now), capUsd: upkeepOf(this.store).monthlyCapUsd },
    }
  }

  private spent(now: Date): number {
    const { from, to } = monthBounds(monthOf(now))
    return this.store.spent(from, to)
  }
}

type Row = Omit<Spent, 'name'>

function add(rows: Row[]): Row {
  const sum = (key: keyof Row) => rows.reduce((total, row) => total + row[key], 0)
  return { costUsd: sum('costUsd'), tokens: sum('tokens'), calls: sum('calls'), unpriced: sum('unpriced') }
}

const grouped = <T extends Row>(rows: T[], keyOf: (row: T) => string, nameOf: (row: T) => string): Spent[] =>
  [...Map.groupBy(rows, keyOf).values()].flatMap((group) => (group[0] ? [{ name: nameOf(group[0]), ...add(group) }] : [])).toSorted((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens)
