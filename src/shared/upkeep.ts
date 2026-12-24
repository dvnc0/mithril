export type Spent = { name: string; costUsd: number; tokens: number; calls: number; /** Calls that cost something unknown. */ unpriced: number }

export type SpendingReport = {
  /** Like 2026-12, in local time. */
  month: string
  total: Omit<Spent, 'name'>
  bots: Spent[]
  models: Spent[]
  /** The last year, newest first. Months without calls are left out, except the current one. */
  months: { month: string; costUsd: number }[]
  /** For the current month, whatever month was asked for. */
  now: { costUsd: number; capUsd: number | null }
}

type Pile = { count: number; bytes: number }

export type StorageReport = {
  pictures: Pile
  files: Pile
  databaseBytes: number
  /** `name` is null if no bot uses the computer any more. */
  computers: { id: string; name: string | null; bytes: number }[]
  /** Why the computers could not be measured. */
  problem: string | null
}

export type BackupResult = { path: string; /** Bots whose files may be incomplete in it, because they were in use or could not be read. */ incomplete: string[] }

export const monthOf = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`

/** When a month starts and ends, in local time. */
export function monthBounds(month: string): { from: Date; to: Date } {
  const [year = 0, number = 1] = month.split('-').map(Number)
  return { from: new Date(year, number - 1, 1), to: new Date(year, number, 1) }
}
