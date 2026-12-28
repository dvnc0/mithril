import { randomInt } from 'node:crypto'
import { z } from 'zod'
import { askWithCodes, CODE_LENGTH, CODE_LETTERS, findAnswers, fitting } from '../shared/answers.ts'
import type { BotConfig } from '../shared/bot.ts'
import { errorMessage } from '../shared/errors.ts'
import { fill } from '../shared/expression.ts'
import { matchesHost } from '../shared/hosts.ts'
import { describeAsks, makeNotice, type NoticeSettings, type NoticeVia } from '../shared/notice.ts'
import { acceptedAnswer, type Approval } from '../shared/policy.ts'
import { visibleIn } from '../shared/workspace.ts'
import { noticesOf } from './notices.ts'
import { targetOf, type Reach } from './reach.ts'
import type { Store } from './store.ts'

const Offer = z.object({ code: z.string(), approvalId: z.string(), workspaceId: z.string(), sentAt: z.number() })
type Offer = z.infer<typeof Offer>

const OFFERS = 'answers'
const HOUR = 3_600_000
const LIFETIME_MS = 24 * HOUR

type Deps = {
  store: Store
  reach: Pick<Reach, 'use'>
  decide: (approvalId: string, approved: boolean, answer: string | null) => Promise<void> | void
  onProblem: (title: string, body: string) => void
  /** How often to look for answers in the first hour after asking. Later it is less often. */
  everyMs?: number
}

/**
 * Lets the user answer bots from elsewhere. Nothing can call Mithril, so it looks for answers itself while
 * a bot is waiting. Each request has a code of its own that works once, for a day.
 */
export class RemoteAnswers {
  private timer: NodeJS.Timeout | null = null
  private looking: Promise<void> | null = null
  private readonly failing = new Set<string>()
  private started = false
  private closed = false

  constructor(private readonly deps: Deps) {}

  /** Codes from before a restart still work. */
  run(): void {
    this.started = true
    this.schedule()
  }

  async stop(): Promise<void> {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    await Promise.race([this.looking, new Promise((resolve) => setTimeout(resolve, 3000))])
  }

  /** The text that asks for these decisions, and the same without codes for the log. */
  ask(workspaceId: string, settings: NoticeSettings, approvals: Approval[]): { text: string; logged: string } {
    const logged = describeAsks(approvals.map(({ subject }) => subject))
    if (!settings.answers) return { text: logged, logged }
    const rival = rivalOf(this.deps.store, workspaceId, settings)
    if (rival) return { text: `Open Mithril to answer. ${rival} can also write here, so answers from here are off.\n${logged}`, logged }
    const shown = fitting(approvals)
    if (shown.length === 0) return { text: `Open Mithril to answer. This is too long to approve from here.\n${logged}`, logged }
    const offers = this.offers()
    const asks = shown.map(({ id, subject }) => {
      const code = offers.find(({ approvalId }) => approvalId === id)?.code ?? newCode()
      return { id, subject, code }
    })
    const text = askWithCodes(asks, approvals.length - shown.length)
    // Mithril will read this message back. If it could pass for an answer, no code may leave.
    const codes = asks.map(({ code }) => code)
    if (findAnswers(text, codes).size > 0 || findAnswers(text.replace(/\s+/g, ' '), codes).size > 0) return { text: `Open Mithril to answer.\n${logged}`, logged }
    const sentAt = Date.now()
    this.save([...offers.filter(({ code }) => !codes.includes(code)), ...asks.map(({ id, code }) => ({ code, approvalId: id, workspaceId, sentAt }))])
    this.schedule()
    return { text, logged }
  }

  /** Codes were sent to a place the user no longer uses. */
  forget(workspaceId: string): void {
    this.failing.delete(workspaceId)
    this.save(this.offers().filter((offer) => offer.workspaceId !== workspaceId))
  }

  /** Reads what is there now, so that the user can see whether it works. */
  async read(workspaceId: string): Promise<string> {
    const answers = noticesOf(this.deps.store, workspaceId)?.answers
    if (!answers) throw new Error('Answering from elsewhere is off for this workspace')
    return this.deps.reach.use(workspaceId, answers, NOTHING)
  }

  async look(): Promise<void> {
    const workspaces = new Set(this.offers().map(({ workspaceId }) => workspaceId))
    await Promise.all([...workspaces].map((id) => this.lookIn(id)))
  }

  private async lookIn(workspaceId: string): Promise<void> {
    const { store, onProblem, decide } = this.deps
    try {
      const settings = noticesOf(store, workspaceId)
      if (!settings?.answers) return this.forget(workspaceId)
      const output = await this.read(workspaceId)
      this.failing.delete(workspaceId)
      // Things may have changed while waiting for the answer.
      if (this.closed || JSON.stringify(noticesOf(store, workspaceId)) !== JSON.stringify(settings) || rivalOf(store, workspaceId, settings)) return
      const offers = this.offers().filter((offer) => offer.workspaceId === workspaceId)
      const accept = (code: string, text: string) => {
        const subject = store.getApproval(offers.find((offer) => offer.code === code)?.approvalId ?? '')?.subject
        return subject ? acceptedAnswer(subject, text) : null
      }
      for (const [code, { approved, text }] of findAnswers(output, offers.map((offer) => offer.code), accept)) {
        // Looked up again, since the timer and the user can both be looking.
        const approval = store.getApproval(this.offers().find((offer) => offer.code === code)?.approvalId ?? '')
        // A question needs words, and only a question takes them.
        if (approval?.status !== 'pending' || (approved && (approval.subject.kind === 'question') !== (text !== null))) continue
        this.save(this.offers().filter((offer) => offer.code !== code))
        await decide(approval.id, approved, text)
      }
    } catch (error) {
      if (this.closed || this.failing.has(workspaceId)) return
      this.failing.add(workspaceId)
      const answers = noticesOf(store, workspaceId)?.answers
      onProblem(`Could not look for your answers${answers ? ` in ${targetOf(answers)}` : ''}`, errorMessage(error))
    }
  }

  private schedule(): void {
    if (!this.started || this.closed || this.timer || this.looking) return
    const offers = this.offers()
    if (offers.length === 0) return
    const every = this.deps.everyMs ?? 20_000
    const isRecent = Math.max(...offers.map(({ sentAt }) => sentAt)) > Date.now() - HOUR
    this.timer = setTimeout(() => {
      this.timer = null
      this.looking = this.look().finally(() => {
        this.looking = null
        this.schedule()
      })
    }, isRecent ? every : every * 6)
  }

  /** Those that can still be answered. */
  private offers(): Offer[] {
    const { store } = this.deps
    const saved = Offer.array().catch([]).parse(store.getSetting(OFFERS) ?? [])
    return saved.filter(({ approvalId, sentAt }) => sentAt > Date.now() - LIFETIME_MS && store.getApproval(approvalId)?.status === 'pending')
  }

  private save(offers: Offer[]): void {
    this.deps.store.setSetting(OFFERS, offers)
  }
}

const NOTHING = makeNotice('', '', '', '')
const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('')

/**
 * The name of a bot that could read a code and write the answer, if there is one. That would let it, or
 * another bot, act without the user. Any bot counts, and so do runs that began with other settings.
 */
export function rivalOf(store: Store, workspaceId: string, { via, answers }: NoticeSettings): string | null {
  if (!answers) return null
  const servers = store.listMcpServers()
  const secrets = store.listSecrets()
  const originOf = (url: string) => URL.parse(url)?.origin
  const places = [via, answers]
  const origins = places.map((place) => (place.type === 'web' ? originOf(fill(place.url, () => 'x')) : originOf(visibleIn(servers, workspaceId).find(({ name }) => name === place.connection)?.url ?? '')))
  const hosts = places.flatMap((place: NoticeVia) => (place.type === 'web' ? [URL.parse(fill(place.url, () => 'x'))?.hostname ?? ''] : []))
  const canReach = (home: string, { policy, connections, secrets: names }: BotConfig) =>
    (policy['mcp.use'] !== 'deny' && visibleIn(servers, home).some(({ name, url }) => origins.includes(originOf(url)) && connections.some(({ server }) => server === name))) ||
    (policy['secrets.use'] !== 'deny' && visibleIn(secrets, home).some((secret) => names.includes(secret.name) && hosts.some((host) => secret.hosts.some((pattern) => matchesHost(pattern, host)))))
  const running = store.unfinishedRuns().flatMap((run) => {
    const started = store.runEvents(run.id).map(({ event }) => event).find((event) => event.type === 'run.started')
    return started?.type === 'run.started' ? [{ home: store.getBot(run.botId)?.workspaceId ?? workspaceId, config: started.config }] : []
  })
  return [...store.listBots().map((bot) => ({ home: bot.workspaceId, config: bot.config })), ...running].find(({ home, config }) => canReach(home, config))?.config.name ?? null
}
