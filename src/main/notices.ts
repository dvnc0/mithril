import { errorMessage } from '../shared/errors.ts'
import type { AuditRecord, RunUpdate } from '../shared/events.ts'
import { matchesHost } from '../shared/hosts.ts'
import { buildInput, inputFields, type McpServer, type McpTool } from '../shared/mcp.ts'
import { describeAsks, endOf, fillJson, makeNotice, NoticeSettings, secretsIn, webRequest, type Notice, type NoticeKind, type NoticeVia } from '../shared/notice.ts'
import { answerOf, isOver } from '../shared/report.ts'
import { fill } from '../shared/expression.ts'
import { visibleIn } from '../shared/workspace.ts'
import type { McpHub } from './mcp.ts'
import { redactText } from './redact.ts'
import type { Store } from './store.ts'

const TIMEOUT_MS = 30_000

type Deps = {
  store: Store
  mcp: Pick<McpHub, 'connect' | 'secretsOf'>
  decrypt: (value: Uint8Array) => Promise<string>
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
    if (settings) this.check(workspaceId, settings.via)
    store.transaction(() => {
      store.setSetting(noticeKey(workspaceId), settings)
      // Not the templates, since someone may have typed a password into one.
      const detail = settings && { on: settings.on, to: targetOf(settings.via) }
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
    if (update.type !== 'run' || !isOver(update.run)) return
    const { run } = update
    const end = endOf(run)
    // A bot that was handed work reports to the bot that asked.
    if (!end || run.parentRunId || this.deps.willRetry(run.id)) return
    const events = this.deps.store.runEvents(run.id).map(({ event }) => event)
    if (events.some((event) => event.type === 'run.started' && event.trigger === 'computer')) return
    this.tell(run.botId, run.id, end.kind, end.title, end.kind === 'finished' ? answerOf(events) : (run.reason ?? ''))
  }

  tell(botId: string, runId: string | null, kind: NoticeKind, title: string, details: string): void {
    const bot = this.deps.store.getBot(botId)
    if (this.closed || !bot) return
    const settings = this.get(bot.workspaceId)
    if (!settings?.on.includes(kind)) return
    const { workspaceId } = bot
    const notice = this.notice(workspaceId, bot.config.name, title, details)
    const next = (this.queues.get(workspaceId) ?? Promise.resolve()).then(() => this.deliver(workspaceId, runId, settings.via, notice))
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
      if (run && waiting.length > 0) this.tell(run.botId, runId, 'needs', `${run.botName} needs you`, describeAsks(waiting.map(({ subject }) => subject)))
    }, this.deps.gatherMs ?? 3000)
    this.gathering.set(runId, timer)
  }

  private notice(workspaceId: string, bot: string, title: string, details: string): Notice {
    return makeNotice(bot, this.deps.store.getWorkspace(workspaceId)?.name ?? '', title, details)
  }

  private async deliver(workspaceId: string, runId: string | null, via: NoticeVia, notice: Notice): Promise<void> {
    try {
      try {
        await this.send(workspaceId, runId, via, notice)
      } catch (error) {
        if (this.closed) throw error
        await new Promise((resolve) => setTimeout(resolve, this.deps.retryMs ?? 15_000).unref())
        await this.send(workspaceId, runId, via, notice)
      }
      this.failing.delete(workspaceId)
    } catch (error) {
      if (this.closed || this.failing.has(workspaceId)) return
      // Once, until a message gets through again.
      this.failing.add(workspaceId)
      this.deps.onProblem(`Could not send you a message through ${targetOf(via)}`, errorMessage(error))
    }
  }

  private async send(workspaceId: string, runId: string | null, via: NoticeVia, notice: Notice): Promise<void> {
    const { store, onRecord } = this.deps
    const to = targetOf(via)
    onRecord(store.append(runId, { type: 'notice.sent', workspaceId, to, text: notice.message }))
    const hidden: string[] = []
    try {
      if (via.type === 'tool') await this.callTool(workspaceId, via, notice, hidden)
      else await this.request(workspaceId, via, notice, hidden)
    } catch (error) {
      const reason = redactText(errorMessage(error), hidden).slice(0, 500)
      if (!this.closed) onRecord(store.append(runId, { type: 'notice.failed', workspaceId, to, reason }))
      throw new Error(reason)
    }
  }

  private async callTool(workspaceId: string, via: Extract<NoticeVia, { type: 'tool' }>, notice: Notice, hidden: string[]): Promise<void> {
    const { server, tool } = this.toolFor(workspaceId, via)
    hidden.push(...(await this.deps.mcp.secretsOf(server.id)))
    const session = await this.deps.mcp.connect(server.id)
    try {
      await session.call(tool.name, toolInput(tool, via.input, notice))
    } finally {
      await session.close().catch(() => {})
    }
  }

  private async request(workspaceId: string, via: Extract<NoticeVia, { type: 'web' }>, notice: Notice, hidden: string[]): Promise<void> {
    this.check(workspaceId, via)
    const secrets = new Map<string, string>()
    for (const name of secretsIn(via)) {
      const secret = this.deps.store.findSecret(workspaceId, name)
      if (secret) secrets.set(name, await this.deps.decrypt(secret.valueEnc))
    }
    hidden.push(...secrets.values())
    const { url, ...request } = webRequest(via, notice, secrets)
    // Following a redirect could take a secret to another site.
    const response = await fetch(url, { ...request, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((error: unknown) => {
      const { cause } = error as { cause?: unknown }
      throw new Error(`Could not reach ${targetOf(via)}: ${errorMessage(cause ?? error)}`)
    })
    const text = await readStart(response)
    if (!response.ok) throw new Error(`${targetOf(via)} answered with status ${response.status}: ${text.slice(0, 300)}`)
    // Slack and others report a refusal in a successful answer.
    if (/^\s*\{\s*"ok"\s*:\s*false/.test(text)) throw new Error(`${targetOf(via)} refused the message: ${text.slice(0, 300)}`)
  }

  private toolFor(workspaceId: string, via: Extract<NoticeVia, { type: 'tool' }>): { server: McpServer; tool: McpTool } {
    const server = visibleIn(this.deps.store.listMcpServers(), workspaceId).find(({ name }) => name === via.connection)
    if (!server) throw new Error(`There is no connection called ${via.connection}`)
    const tool = server.tools.find(({ name }) => name === via.tool)
    if (!tool) throw new Error(`${via.connection} has no tool called ${via.tool}. Load its tools again on the Connections page`)
    return { server, tool }
  }

  /** Throws a message for the user if this could not work. */
  private check(workspaceId: string, via: NoticeVia): void {
    if (via.type === 'tool') {
      const { tool } = this.toolFor(workspaceId, via)
      const missing = inputFields(tool).find(({ name, required }) => required && !via.input[name])
      if (missing) throw new Error(`Fill in ${missing.name}`)
      toolInput(tool, via.input, makeNotice('Bot', 'Workspace', 'Title', 'Details'))
      return
    }
    const host = URL.parse(fill(via.url, () => 'x'))
    for (const name of secretsIn(via)) {
      const secret = this.deps.store.findSecret(workspaceId, name)
      if (!secret) throw new Error(`There is no secret named ${name}`)
      if (host?.protocol !== 'https:' || !secret.hosts.some((pattern) => matchesHost(pattern, host.hostname))) throw new Error(`${name} may not be sent to ${host?.host}. Add the site to the secret first`)
    }
  }
}

const noticeKey = (workspaceId: string) => `notices:${workspaceId}`
export function noticesOf(store: Store, workspaceId: string): NoticeSettings | null {
  return NoticeSettings.nullable().catch(null).parse(store.getSetting(noticeKey(workspaceId)))
}

const targetOf = (via: NoticeVia) => (via.type === 'tool' ? `${via.connection}: ${via.tool}` : (URL.parse(fill(via.url, () => 'x'))?.host ?? 'the site'))

function toolInput(tool: McpTool, input: Record<string, string>, notice: Notice): Record<string, unknown> {
  const types = new Map(inputFields(tool).map(({ name, type }) => [name, type]))
  const value = (name: string) => notice[name as keyof Notice]
  return buildInput(tool, Object.fromEntries(Object.entries(input).map(([name, template]) => [name, (types.get(name) === 'string' ? fill : fillAny)(template, value)])))
}
/** Other kinds of field are JSON, or text that happens to have no type. */
const fillAny: typeof fill = (template, valueOf) => (/^\s*(\[|\{(?!\{))/.test(template) ? fillJson : fill)(template, valueOf)

/** Only the start is needed, and the site decides how much it sends. */
async function readStart(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  while (text.length < 2000) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  await reader.cancel().catch(() => {})
  return text
}
