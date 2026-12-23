import type { Run } from '../shared/events.ts'
import type { Approval } from '../shared/policy.ts'
import { isOver, reportOn, type RunReport } from '../shared/report.ts'
import type { Store } from './store.ts'

/** Tells other programs how runs are going, and lets them wait for news. */
export class RunReports {
  private readonly waiting = new Set<() => void>()

  constructor(private readonly store: Store) {}

  /** Call when a run or an approval has changed. */
  changed(): void {
    for (const wake of [...this.waiting]) wake()
  }

  /** Waits up to `waitSec` for the run to end or to need a decision. */
  async report(runId: string, waitSec: number): Promise<RunReport> {
    const until = Date.now() + waitSec * 1000
    for (;;) {
      const run = this.store.getRun(runId)
      if (!run) throw new Error('There is no such run')
      const approvals = this.needed(run)
      const left = until - Date.now()
      if (isOver(run) || approvals.length > 0 || left <= 0) return reportOn(run, this.store.runEvents(runId).map(({ event }) => event), approvals)
      await this.next(left)
    }
  }

  private needed(run: Run): Approval[] {
    const own = this.store.runApprovals(run.id).filter(({ status }) => status === 'pending')
    return [...own, ...this.store.openChildren(run.id).flatMap((child) => this.needed(child))]
  }

  private next(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        this.waiting.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.waiting.add(wake)
    })
  }
}
