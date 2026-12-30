import { errorMessage } from '../shared/errors.ts'
import type { AuditRecord, RunUpdate } from '../shared/events.ts'
import { endOf, ideaNotice, makeNotice, NoticeSettings, type Notice, type NoticeKind, type NoticeVia } from '../shared/notice.ts'
import { answerOf, isOver } from '../shared/report.ts'
import type { Approval } from '../shared/policy.ts'
import { targetOf, type Reach } from './reach.ts'
import type { Store } from './store.ts'

type Deps = {
  store: Store
  reach: Reach
  /** Words a request for the user, with codes if they can answer from elsewhere. */
  ask: (workspaceId: string, settings: NoticeSettings, approvals: Approval[]) => { text: string; logged: string }
  /** A scheduled run that failed but will be tried again is not worth a message yet. */
  willRetry: (runId: string) => boolean
  onRecord: (record: AuditRecord) => void
  /** Tells the user on this computer that a message could not be sent. */
  onProblem: (title: string, body: string) => void
  /** A bot often asks for several things at once, so requests are gathered for this long. */
  gatherMs?: number
  /** How long to wait before the second and last attempt. */
  retryMs?: number
}

/** Tells the user what bots are up to when they are away from this computer. */
export class Notices {
  private readonly gathering = new Map<string, NodeJS.Timeout>()
  /** One at a time in each workspace, so that messages arrive in order. */
  private readonly queues = new Map<string, Promise<void>>()
  private readonly failing = new Set<string>()
  private closed = false

  constructor(private readonly deps: Deps) {}

  get(workspaceId: string): NoticeSettings | null {
    return noticesOf(this.deps.store, workspaceId)
  }

  save(workspaceId: string, settings: NoticeSettings | null): NoticeSettings | null {
    const { store } = this.deps
    if (!store.getWorkspace(workspaceId)) throw new Error('That workspace no longer exists')
    if (settings) this.deps.reach.check(workspaceId, settings.via)
    if (settings?.answers) this.deps.reach.check(workspaceId, settings.answers)
    store.transaction(() => {
      store.setSetting(noticeKey(workspaceId), settings)
      // Not the templates, since someone may have typed a password into one.
      const detail = settings && { on: settings.on, to: targetOf(settings.via), answers: settings.answers && targetOf(settings.answers) }
      store.append(null, { type: 'config.changed', entity: 'notifications', entityId: workspaceId, action: settings ? 'updated' : 'deleted', detail })
    })
    this.failing.delete(workspaceId)
    return settings
  }

  async test(workspaceId: string): Promise<void> {
    const settings = this.get(workspaceId)
    if (!settings) throw new Error('Notifications are off for this workspace')
    await this.send(workspaceId, null, settings.via, this.notice(workspaceId, 'Mithril', 'Test from Mithril', 'Your bots can reach you here.'))
  }

  /** Call with every change to a run or approval. */
  update(update: RunUpdate): void {
    if (update.type === 'approval' && update.approval.status === 'pending') return this.gather(update.approval.runId)
    if (update.type === 'record' && update.record.event.type === 'idea.proposed') return this.proposed(update.record.runId, update.record.event)
    if (update.type !== 'run' || !isOver(update.run)) return
    const { run } = update
    const end = endOf(run)
    // A bot that was handed work reports to the bot that asked.
    if (!end || run.parentRunId || run.test !== null || this.deps.willRetry(run.id)) return
    const events = this.deps.store.runEvents(run.id).map(({ event }) => event)
    if (events.some((event) => event.type === 'run.started' && (event.trigger === 'computer' || event.trial !== null))) return
    this.tell(run.botId, run.id, end.kind, end.title, end.kind === 'finished' ? answerOf(events) : (run.reason ?? ''))
  }

  /** Once for each time an idea becomes proposed, which only the vote that reaches the number does. */
  private proposed(runId: string | null, { ideaId, botId, title, votes }: { ideaId: string; botId: string; title: string; votes: number }): void {
    try {
      const bot = this.deps.store.getBot(botId)
      if (!bot) return
      const { why } = this.deps.store.getIdea(ideaId) ?? { why: '' }
      const notice = ideaNotice(bot.config.name, title, why, votes)
      this.tell(botId, runId, 'idea', notice.title, notice.details)
    } catch (error) {
      // The vote is saved already, so a message that cannot be written must not fail the run's tool call.
      this.deps.onProblem('Could not send you a message about an idea', errorMessage(error))
    }
  }

  tell(botId: string, runId: string | null, kind: NoticeKind, title: string, details: string): void {
    this.queue(botId, runId, kind, title, () => ({ text: details, logged: details }))
  }

  private queue(botId: string, runId: string | null, kind: NoticeKind, title: string, write: (workspaceId: string, settings: NoticeSettings) => { text: string; logged: string }): void {
    const bot = this.deps.store.getBot(botId)
    if (this.closed || !bot) return
    const settings = this.get(bot.workspaceId)
    if (!settings?.on.includes(kind)) return
    const { workspaceId } = bot
    const { text, logged } = write(workspaceId, settings)
    const [notice, record] = [text, logged].map((details) => this.notice(workspaceId, bot.config.name, title, details)) as [Notice, Notice]
    const next = (this.queues.get(workspaceId) ?? Promise.resolve()).then(() => this.deliver(workspaceId, runId, settings.via, notice, record.message))
    this.queues.set(workspaceId, next)
  }

  /** Waits a moment for messages that are being sent. */
  async stop(): Promise<void> {
    this.closed = true
    for (const timer of this.gathering.values()) clearTimeout(timer)
    this.gathering.clear()
    await Promise.race([this.settled(), new Promise((resolve) => setTimeout(resolve, 3000))])
  }

  async settled(): Promise<void> {
    await Promise.all(this.queues.values())
  }

  private gather(runId: string): void {
    if (this.closed || this.gathering.has(runId)) return
    const timer = setTimeout(() => {
      this.gathering.delete(runId)
      const run = this.deps.store.getRun(runId)
      // The user may have answered by now.
      const waiting = this.deps.store.runApprovals(runId).filter(({ status }) => status === 'pending').reverse()
      if (run && waiting.length > 0) this.queue(run.botId, runId, 'needs', `${run.botName} needs you`, (workspaceId, settings) => this.deps.ask(workspaceId, settings, waiting))
    }, this.deps.gatherMs ?? 3000)
    this.gathering.set(runId, timer)
  }

  private notice(workspaceId: string, bot: string, title: string, details: string): Notice {
    return makeNotice(bot, this.deps.store.getWorkspace(workspaceId)?.name ?? '', title, details)
  }

  private async deliver(workspaceId: string, runId: string | null, via: NoticeVia, notice: Notice, logged = notice.message): Promise<void> {
    try {
      try {
        await this.send(workspaceId, runId, via, notice, logged)
      } catch (error) {
        if (this.closed) throw error
        await new Promise((resolve) => setTimeout(resolve, this.deps.retryMs ?? 15_000).unref())
        await this.send(workspaceId, runId, via, notice, logged)
      }
      this.failing.delete(workspaceId)
    } catch (error) {
      if (this.closed || this.failing.has(workspaceId)) return
      // Once, until a message gets through again.
      this.failing.add(workspaceId)
      this.deps.onProblem(`Could not send you a message through ${targetOf(via)}`, errorMessage(error))
    }
  }

  private async send(workspaceId: string, runId: string | null, via: NoticeVia, notice: Notice, logged = notice.message): Promise<void> {
    const { store, onRecord } = this.deps
    const to = targetOf(via)
    onRecord(store.append(runId, { type: 'notice.sent', workspaceId, to, text: logged }))
    try {
      await this.deps.reach.use(workspaceId, via, notice)
    } catch (error) {
      if (!this.closed) onRecord(store.append(runId, { type: 'notice.failed', workspaceId, to, reason: errorMessage(error) }))
      throw error
    }
  }
}

const noticeKey = (workspaceId: string) => `notices:${workspaceId}`
export function noticesOf(store: Store, workspaceId: string): NoticeSettings | null {
  return NoticeSettings.nullable().catch(null).parse(store.getSetting(noticeKey(workspaceId)))
}
