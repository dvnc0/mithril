import { randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { EgressProxy, type EgressPolicy } from '../egress/proxy.ts'
import { withPlaceholders, type GrantedSecret } from '../egress/secrets.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { NO_ALWAYS, standingFor, withStanding } from '../shared/always.ts'
import { computerCommand, type ComputerUse } from '../shared/computer.ts'
import { BotConfig, modelsOf, type Bot } from '../shared/bot.ts'
import { describeIssues } from '../shared/document.ts'
import { errorMessage } from '../shared/errors.ts'
import { type AuditEvent, type Trial, type Run, type RunStatus, type RunUpdate, type Source, type WorkerEvent } from '../shared/events.ts'
import { normalizeHost } from '../shared/hosts.ts'
import { applyChange, ImproveInput } from '../shared/ideas.ts'
import { buildInput, toolsOf, type McpServer } from '../shared/mcp.ts'
import { visibleIn } from '../shared/workspace.ts'
import { answerLimit, condenseLimit, costOf, type ModelRef } from '../shared/model.ts'
import { answerOf, endedOnPurpose, messagesRead, withFiles } from '../shared/report.ts'
import { JUDGE_INSTRUCTIONS, judgeTask, problemsWith, readJudge } from '../shared/test.ts'
import { acceptedAnswer, TOOL_NAMES } from '../shared/policy.ts'
import { hasSoftware } from '../shared/software.ts'
import { type Port, type ResultField, type Step, type Workflow } from '../shared/workflow.ts'
import { Conversation, FromWorker, PausedState, type GateVerdict, type HostRequest, type ToWorker, type WorkerModel, type WorkerStart } from '../shared/worker.ts'
import type { BlobStore } from './blobs.ts'
import { referenceTokens, withReference, type ReferenceFile } from '../shared/reference.ts'
import { writeBriefing } from './briefing.ts'
import { deliver } from './deliver.ts'
import { Gatekeeper } from './gatekeeper.ts'
import { redactDeep, redactText } from './redact.ts'
import { BROWSER_COMMAND, readBrowserReply, SCREENSHOT_COMMAND } from '../shared/browser.ts'
import { codeCommand, decide, endedAt, failed, httpCommand, locate, pick, quote, readCodeOutput, readHttpOutput, refused, render, shellCommand, succeeded, tidy, type ContainerCommand, type Position, type StepResult } from './steps.ts'
import type { McpHub, McpSession } from './mcp.ts'
import type { Store } from './store.ts'

export interface WorkerHandle {
  send(message: ToWorker): void
  kill(): void
}

export type SpawnWorker = (handlers: { onMessage: (message: unknown) => void; onExit: (code: number) => void }) => WorkerHandle

type Deps = {
  store: Store
  blobs: BlobStore
  sandbox: SandboxRuntime
  spawnWorker: SpawnWorker
  apiKeyFor: (providerId: string) => Promise<string | null>
  secretsFor: (names: string[], workspaceId: string) => Promise<GrantedSecret[]>
  startEgress?: typeof EgressProxy.start
  /** Private directory for proxy sockets. */
  egressRoot: string
  publish: (update: RunUpdate) => void
  mcp?: Pick<McpHub, 'connect' | 'secretsOf'>
  /** Null while the user has set up no search service. */
  search?: ((query: string) => Promise<string>) | null
  notify?: (title: string, body: string, runId: string) => void
  /** Why no bot may start, or null. */
  blocked?: () => string | null
  /** Why no model may be called, or null. */
  overspent?: () => string | null
}

type StartOptions = { parentRunId?: string | null; trigger?: Source; /** The name of one of the bot's tests, whose task this is. */ test?: string | null; /** A finished run to go on with. */ continues?: string | null; trial?: Trial | null }

type StopReason = Extract<AuditEvent, { type: 'run.stop_requested' }>['by']

type ActiveRun = {
  run: Run
  config: BotConfig
  phase: 'starting' | 'running' | 'waiting'
  /** Values that must never reach the log, the UI, or the model. */
  hidden: string[]
  /** By provider. */
  apiKeys: Map<string, string | null>
  secrets: GrantedSecret[]
  /** Stand-ins for the secrets, by name. */
  placeholders: Map<string, string>
  gatekeeper: Gatekeeper
  egress: Pick<EgressProxy, 'close'> | null
  container: string | null
  worker: WorkerHandle | null
  timer: NodeJS.Timeout | null
  runningSince: number | null
  activeMs: number
  /** Things the model should hear about with its next tool result, such as blocked requests. */
  notes: Set<string>
  /** Sites refused since the last tool result, with the reason. */
  blocked: Map<string, string>
  /** While the user is using the bot's computer, the bot's next step waits here. */
  userControl: boolean
  heldSteps: (() => void)[]
  /** Ids of the agent's tool calls that were refused and are not logged yet. */
  refusals: Set<string>
  /** Ends a wait step early. */
  wake: (() => void) | null
  /** The user opened the computer for themselves, so there is no agent or workflow. */
  isVisit: boolean
  /** Open sessions with MCP servers, by id. */
  sessions: Map<string, Promise<McpSession>>
  /** The bot is done, and a model checks its answer. */
  judging: boolean
  /** True when an earlier part of this run used a different container. */
  newComputer: boolean
  stopping: StopReason | null
  /** Stops what the computer needs before it can start. */
  preparing: AbortController
  /** The agent has read everything and is about to end. */
  ending: boolean
  /** Called when the worker has sent what was said in the run. */
  onConversation: (() => void) | null
  /** Set when the run only tries one step. */
  trial: Trial | null
  /** While the computer shuts down. */
  closing: Promise<void> | null
  finished: Promise<void> | null
}

const MAX_BLOCKED = 20
/** How long a stopped agent gets to hand over its conversation. */
const LAST_WORDS_MS = 500
const STEP_TIMEOUT_SEC = 600
const ALREADY_VOTED = 'You already voted for this idea in this run, which counts once.'
const MAX_STEP_FILE_BYTES = 100_000
const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024

export class RunManager {
  private readonly active = new Map<string, ActiveRun>()
  private readonly launches = new Set<Promise<void>>()
  private readonly busyBots = new Set<string>()
  private closing = false
  /** Computers of tests that are over. They can be deleted once no container uses them. */
  private readonly leftovers = new Set<string>()
  /** Computers of tests that are being deleted. */
  private readonly clearing = new Map<string, Promise<void>>()
  private containersGone = true

  constructor(private readonly deps: Deps) {}

  /** Closes out runs that were in progress when the app last exited. Runs that wait keep waiting, and none goes on before `resumeWaiting`. */
  recover(): void {
    const reason = 'Mithril closed while this run was in progress'
    this.containersGone = false
    for (const run of this.deps.store.unfinishedRuns()) this.finishRecord(run.id, 'interrupted', reason, true)
  }

  /** Carries on runs that have nothing left to wait for. Needs leftover containers to be gone. */
  resumeWaiting(): void {
    this.containersGone = true
    this.clearLeftovers()
    for (const run of this.deps.store.waitingRuns()) this.resumeIfDecided(run.id)
  }

  /** How many runs are using the computer. Those that wait for the user do not count, or unanswered questions would hold up every other bot. */
  get running(): number {
    return [...this.active.values()].filter(({ phase, isVisit }) => phase !== 'waiting' && !isVisit).length
  }

  /** Says no to what has waited longer than the bot's settings allow, and gives the runs that go on without an answer. Call now and then. */
  expire(now = Date.now()): Run[] {
    const { store } = this.deps
    const expired = new Map<string, Run>()
    for (const { id, runId, createdAt } of store.pendingApprovals()) {
      const run = store.getRun(runId)
      const hours = run && this.patienceOf(run)
      // An answer before this one may have ended the run.
      if (!run || hours === null || now - Date.parse(createdAt) < hours * 3_600_000 || store.getApproval(id)?.status !== 'pending') continue
      this.decide(id, false, null, 'timeout')
      expired.set(runId, run)
    }
    return [...expired.values()]
  }

  /** A bot that waits for another is held up by its questions too, so the shortest limit counts. What the settings say now counts, not when the run began. */
  private patienceOf(run: Run): number | null {
    const own = this.deps.store.getBot(run.botId)?.config.limits.maxWaitHours ?? null
    const parent = run.parentRunId === null ? null : this.deps.store.getRun(run.parentRunId)
    const above = parent && this.patienceOf(parent)
    return own === null || above === null ? (own ?? above) : Math.min(own, above)
  }

  isActive(botId: string): boolean {
    return (
      this.busyBots.has(botId) ||
      this.deps.store.isWaiting(botId) ||
      [...this.active.values()].some(({ run }) => run.botId === botId)
    )
  }

  /** Runs `work` while preventing the bot from starting. */
  async whileIdle<T>(botId: string, work: () => Promise<T>): Promise<T> {
    if (this.isActive(botId)) throw new Error('This bot is busy. Stop its run first.')
    this.busyBots.add(botId)
    try {
      return await work()
    } finally {
      this.busyBots.delete(botId)
    }
  }

  start(bot: Bot, task: string, { parentRunId = null, trigger = 'user', test = null, continues = null, trial = null }: StartOptions = {}): Run {
    if (this.isActive(bot.id)) throw new Error('This bot is already running or waiting for you')
    if (trigger !== 'computer' && modelsUsed(bot.config, trial).some(({ providerId }) => !this.deps.store.getProvider(providerId))) {
      throw new Error('A provider this bot uses no longer exists. Choose another in Settings.')
    }
    const usesModel = trigger !== 'computer' && (trial ? trial.step.type === 'agent' : bot.config.kind === 'agent')
    const refusal = this.deps.blocked?.() ?? (usesModel ? this.deps.overspent?.() : null)
    if (refusal) throw new Error(refusal)
    const run = this.deps.store.createRun(bot, task, parentRunId, test, continues)
    this.deps.publish({ type: 'run', run })
    const active = this.activate(run, bot.config, 0, false, trial)
    active.isVisit = trigger === 'computer'
    this.track(active, async () => {
      this.record(active, { type: 'run.started', botId: bot.id, config: bot.config, task, parentRunId, trigger, test, continues, trial })
      if (active.isVisit) return this.visit(active)
      await this.launch(active, null)
    })
    return run
  }

  /** Tells a bot something: at once if its run is going, or else in a new run that goes on with the conversation. */
  say(runId: string, text: string, by: Source = 'user'): Run {
    const { store } = this.deps
    const run = store.getRun(runId)
    if (!run) throw new Error('That run no longer exists')
    if (run.status === 'running' || run.status === 'waiting') return this.tellRunning(run, text, by)
    const bot = store.getBot(run.botId)
    if (!bot) throw new Error('That bot no longer exists')
    if (bot.config.kind !== 'agent') throw new Error('Only agents can go on with a conversation. Start the workflow again instead')
    if (!run.hasConversation) throw new Error('What was said in that run is not kept, so the bot cannot go on with it. Start a new run instead')
    return this.start(bot, text, { trigger: by, continues: runId })
  }

  private tellRunning(run: Run, text: string, by: Source): Run {
    const active = this.active.get(run.id)
    if (active?.ending || active?.judging || active?.finished || active?.stopping) throw new Error('This run is just ending. Wait a moment, then send it again')
    const position = this.positionOf(run)
    if (active?.isVisit || (position && !(position.started && position.step.type === 'agent'))) throw new Error('No agent is working in this run right now, so nobody would read it')
    const { store, publish } = this.deps
    publish({ type: 'record', record: store.append(run.id, { type: 'user.message', text: redactText(text, active?.hidden ?? []), by }) })
    return run
  }

  /** Where a workflow is. Null for agents. */
  private positionOf(run: Run): Position | null {
    const events = this.deps.store.runEvents(run.id).map(({ event }) => event)
    const { config, trial } = settingsIn(events)
    const workflow = workflowFor(config, trial)
    return workflow && locate(workflow, run.task, events, trial?.values)
  }

  /** What the user said that the agent has not read yet. Counts as read from here on. */
  private newMessages(active: ActiveRun): string[] {
    const events = this.deps.store.runEvents(active.run.id).map(({ event }) => event)
    const unread = events.flatMap((event) => (event.type === 'user.message' ? [event.text] : [])).slice(messagesRead(events))
    if (unread.length > 0) this.record(active, { type: 'messages.read', count: unread.length })
    return unread
  }

  /** Lets a workflow run that did not complete go on where it ended, with the settings the bot has now. */
  continueRun(runId: string, by: Source = 'user'): Run {
    const { store } = this.deps
    const run = store.getRun(runId)
    const bot = run && store.getBot(run.botId)
    if (!run || !bot) throw new Error('That run or its bot no longer exists')
    const events = store.runEvents(runId).map(({ event }) => event)
    const { config, trial } = settingsIn(events)
    if (config.kind !== 'workflow' || !config.workflow || trial) throw new Error('Only workflow runs can go on from a step')
    if (['running', 'waiting', 'completed'].includes(run.status)) throw new Error('Only a run that ended without completing can go on')
    if (run.test !== null) throw new Error('Run the test again instead')
    if (run.parentRunId !== null) throw new Error('Another bot started this run and has its result already. Continue the run of that bot instead')
    if (this.isActive(bot.id)) throw new Error('This bot is already running or waiting for you')
    const refusal = this.deps.blocked?.()
    if (refusal) throw new Error(refusal)
    if (endedOnPurpose(events)) throw new Error('A Stop step ended this run on purpose. Start a new run instead')
    const stepId = endedAt(config.workflow, run.task, events)
    if (stepId === null) throw new Error('Every step of this run is done')
    if (bot.config.kind !== 'workflow' || !bot.config.workflow?.steps.some(({ id }) => id === stepId)) throw new Error(`The bot no longer has the step ${stepId}. Start a new run instead`)
    if (modelsOf(bot.config).some(({ providerId }) => !store.getProvider(providerId))) throw new Error('A provider this bot uses no longer exists. Choose another in Settings.')
    const record = store.transaction(() => {
      store.reopenRun(runId)
      return store.append(runId, { type: 'run.reopened', config: bot.config, stepId, by })
    })
    const reopened = store.getRun(runId) ?? run
    this.deps.publish({ type: 'run', run: reopened })
    this.deps.publish({ type: 'record', record })
    const active = this.activate(reopened, bot.config, 0, true)
    this.track(active, () => this.launch(active, null))
    return reopened
  }

  /** Stops asking for something like this from now on. Decide the approval itself separately. */
  allowAlways(approvalId: string): void {
    const { store } = this.deps
    const approval = store.getApproval(approvalId)
    const run = approval && store.getRun(approval.runId)
    const bot = run && store.getBot(run.botId)
    if (approval?.status !== 'pending' || !run) throw new Error('This was already decided')
    if (!bot) throw new Error('That bot no longer exists')
    const standing = standingFor(approval.subject, this.configOf(run.id))
    if (!standing) throw new Error('This can only be allowed once')
    store.saveBot(bot.id, BotConfig.parse(withStanding(bot.config, standing)))
  }

  /** Starts a bot's computer for the user. The bot's rules about sites still apply. */
  openComputer(bot: Bot): Run {
    return this.start(bot, 'You opened the computer', { trigger: 'computer' })
  }

  private async visit(active: ActiveRun): Promise<void> {
    if (!(await this.ensureComputer(active))) return
    this.stopClock(active)
    active.userControl = true
    this.record(active, { type: 'user.control', taken: true })
  }

  /** Opens a program on a computer the user controls. */
  async launchApp(runId: string, app: 'browser' | 'terminal' | 'files'): Promise<void> {
    const { container } = this.controlled(runId)
    const work = {
      browser: { command: BROWSER_COMMAND, stdin: JSON.stringify({ action: 'look' }) },
      terminal: { command: 'setsid xterm -fa Monospace -fs 12 -bg "#12171a" -fg "#e4eaec" >/dev/null 2>&1 &', stdin: '' },
      files: { command: 'setsid pcmanfm --no-desktop /workspace >/dev/null 2>&1 &', stdin: '' },
    }[app]
    const { exitCode, output } = await this.deps.sandbox.exec(container, work.command, { timeoutSec: 60, stdin: work.stdin })
    if (exitCode !== 0) throw new Error(`Could not open it: ${output.slice(0, 300)}`)
  }

  /** Uses a computer the user controls on their behalf. Logged like a bot's own actions. */
  async useComputer(runId: string, use: ComputerUse): Promise<{ ok: boolean; text: string; image: Uint8Array | null }> {
    const { active, container } = this.controlled(runId)
    const command = { shell: () => (use.tool === 'shell' ? use.input.command : ''), browser: () => BROWSER_COMMAND, computer: () => (use.tool === 'computer' ? computerCommand(use.input) : '') }[use.tool]()
    const started = Date.now()
    const toolUseId = `control-${randomUUID()}`
    this.record(active, { type: 'tool.call', toolUseId, name: use.tool, input: use.input })
    const done = await this.deps.sandbox.exec(container, command, {
      timeoutSec: use.tool === 'shell' ? use.timeoutSec : 110,
      ...(use.tool === 'browser' && { stdin: JSON.stringify(use.input) }),
      ...(use.tool !== 'shell' && { maxOutput: 8_000_000 }),
    })
    if (active.finished) throw new Error('The computer was closed')
    const picture = use.tool === 'computer' && done.exitCode === 0 ? Buffer.from(done.output, 'base64') : null
    const reply = use.tool === 'browser' && done.exitCode === 0 ? readBrowserReply(done.output) : { ok: done.exitCode === 0, text: done.output }
    const status = use.tool === 'shell' ? `\n[${done.timedOut ? 'timed out' : `exit code ${done.exitCode}`}]` : ''
    const text = redactText(picture ? 'Done. The picture shows the screen now.' : `${reply.text}${status}`.trimStart(), active.hidden)
    this.record(active, {
      type: 'tool.result', toolUseId, name: use.tool, status: reply.ok ? 'success' : 'error', output: text,
      image: picture && this.deps.blobs.save(picture), durationMs: Date.now() - started,
    })
    return { ok: reply.ok, text, image: picture }
  }

  private controlled(runId: string): { active: ActiveRun; container: string } {
    const active = this.active.get(runId)
    if (!active?.container || active.finished || !active.userControl) throw new Error('Take control of the computer first')
    return { active, container: active.container }
  }

  decide(approvalId: string, approved: boolean, answer: string | null = null, by: Source = 'user'): void {
    const { store } = this.deps
    const approval = store.getApproval(approvalId)
    if (approval?.status !== 'pending') throw new Error('This was already decided')
    const { runId, subject } = approval
    const accepted = approved && answer !== null ? acceptedAnswer(subject, answer) : answer
    if (approved && subject.kind === 'question' && accepted === null && subject.choices.length > 0) throw new Error(`Answer with one of these: ${subject.choices.join(', ')}`)
    const status = approved ? 'approved' : 'denied'
    const record = store.transaction(() => {
      store.setApprovalStatus(approvalId, status)
      if (accepted !== null) store.setApprovalAnswer(approvalId, accepted)
      return store.append(runId, { type: 'approval.decided', approvalId, subject, approved, answer: accepted, by })
    })
    this.deps.publish({ type: 'record', record })
    this.deps.publish({ type: 'approval', approval: { ...approval, status } })
    this.resumeIfDecided(runId)
  }

  /** Stops a run and any run it is waiting on. */
  async stop(runId: string, by: StopReason = 'user'): Promise<void> {
    const children = this.deps.store.openChildren(runId)
    // This run first, or it would carry on when its handoff ends.
    await this.stopOne(runId, by)
    await Promise.all(children.map(({ id }) => this.stop(id, by)))
  }

  private async stopOne(runId: string, by: StopReason): Promise<void> {
    const active = this.active.get(runId)
    if (!active) {
      // Waiting since before the app restarted, so there is nothing to shut down.
      if (this.deps.store.getRun(runId)?.status === 'waiting') this.finishRecord(runId, 'stopped', stopText(by), true)
      return
    }
    const isNew = !active.stopping && !active.finished
    if (isNew) {
      active.stopping = by
      active.preparing.abort()
      try {
        this.record(active, { type: 'run.stop_requested', by })
      } catch {
        // Stopping must work even when the audit log cannot be written.
      }
    }
    // So that the user can go on with the conversation, which only the worker knows.
    const hasMore = isNew && by === 'user' && active.phase === 'running' && active.worker !== null && this.keepsConversation(active)
    const lastWords = hasMore && new Promise<void>((resolve) => {
      active.onConversation = resolve
      setTimeout(resolve, LAST_WORDS_MS)
    })
    active.worker?.send({ type: 'stop' })
    await lastWords
    // While starting, launch() sees `stopping` and finishes the run itself. A wait step has nothing to start.
    if (active.phase !== 'starting' || active.wake) {
      if (active.isVisit && by === 'user') await this.finish(active, 'completed', 'You closed the computer')
      else await this.finish(active, by === 'time limit' ? 'limit' : 'stopped', stopText(by))
    }
  }

  /** The computer a run is using right now, if it has one. */
  containerOf(runId: string): string | null {
    return this.active.get(runId)?.container ?? null
  }

  /** Hands the bot's computer to the user, or back. The bot finishes its current step, then waits. */
  setControl(runId: string, taken: boolean): void {
    const active = this.active.get(runId)
    if (!active?.container || active.finished) throw new Error('This bot’s computer is not running')
    if (active.userControl === taken) return
    if (active.isVisit) throw new Error('No bot is using this computer. Close it when you are done.')
    this.record(active, { type: 'user.control', taken })
    active.userControl = taken
    if (taken) return this.stopClock(active)
    active.notes.add('The user took control of the computer and has handed it back, so check its current state')
    this.startClock(active)
    for (const step of active.heldSteps.splice(0)) step()
  }

  /** Lets a run reach a site it was refused, without waiting for the bot to ask. */
  allowSite(runId: string, name: string, by: Source = 'user'): void {
    const { store, publish } = this.deps
    const host = normalizeHost(name)
    const status = store.getRun(runId)?.status
    if (!host || (status !== 'running' && status !== 'waiting')) throw new Error('That site cannot be allowed for this run')
    const pending = store.runApprovals(runId).find(({ status, subject }) => status === 'pending' && subject.kind === 'network' && subject.host === host)
    if (pending) return this.decide(pending.id, true, null, by)
    const subject = { kind: 'network', host } as const
    const record = store.transaction(() => {
      const approval = store.createApproval(runId, subject)
      store.setApprovalStatus(approval.id, 'approved')
      return store.append(runId, { type: 'approval.decided', approvalId: approval.id, subject, approved: true, answer: null, by })
    })
    publish({ type: 'record', record })
    this.active.get(runId)?.notes.add(`The user allowed access to ${host}`)
  }

  /** For quitting: running bots stop, and bots awaiting approval stay resumable. */
  async stopAll(): Promise<void> {
    this.closing = true
    await Promise.all(
      [...this.active.values()].map((active) =>
        active.phase === 'waiting' && !active.finished ? this.suspend(active) : this.stop(active.run.id, 'app exit'),
      ),
    )
    await Promise.all(this.launches)
  }

  private activate(run: Run, config: BotConfig, activeMs: number, newComputer: boolean, trial: Trial | null = null): ActiveRun {
    const active: ActiveRun = {
      run, config, phase: 'starting', hidden: [], apiKeys: new Map(), secrets: [], placeholders: new Map(), egress: null, container: null, worker: null,
      timer: null, runningSince: null, activeMs, notes: new Set(), blocked: new Map(), userControl: false, heldSteps: [], refusals: new Set(), wake: null, isVisit: false, sessions: new Map(), judging: false, newComputer, stopping: null, closing: null, finished: null, preparing: new AbortController(), ending: false, onConversation: null, trial,
      gatekeeper: this.gatekeeperFor(run, config, []),
    }
    this.active.set(run.id, active)
    return active
  }

  private gatekeeperFor(run: Run, config: BotConfig, secretHosts: string[]): Gatekeeper {
    return new Gatekeeper(this.deps.store, run.id, config, secretHosts, (approval, record) => {
      this.deps.publish({ type: 'record', record })
      this.deps.publish({ type: 'approval', approval })
    }, () => this.deps.store.getBot(run.botId)?.config.always ?? NO_ALWAYS)
  }

  private track(active: ActiveRun, work: () => Promise<void>): void {
    const launch = work()
      .catch((error: unknown) => this.finish(active, 'failed', errorMessage(error)))
      .finally(() => this.launches.delete(launch))
    this.launches.add(launch)
  }

  /** Starts or continues a run. */
  private launch(active: ActiveRun, resume: PausedState | null): Promise<void> {
    if (workflowFor(active.config, active.trial)) return this.advance(active, resume)
    const { continues } = active.run
    const earlier = continues === null || resume ? null : Conversation.nullable().parse(this.deps.store.conversationOf(continues))
    return this.startAgent(active, active.run.task, resume, { earlier })
  }

  /** Starts the computer unless it is running. False means the run was stopped meanwhile. */
  private async ensureComputer(active: ActiveRun): Promise<boolean> {
    if (!active.container) {
      // It still runs when an earlier computer was shut down during the run.
      this.stopClock(active)
      active.phase = 'starting'
      await this.startComputer(active)
    }
    if (active.stopping && !active.finished) await this.finish(active, 'stopped', stopText(active.stopping))
    if (active.finished) return false
    active.phase = 'running'
    this.startClock(active)
    return true
  }

  /** Takes a workflow's next steps until one has to wait for an agent, the user, or another bot. */
  private async advance(active: ActiveRun, resume: PausedState | null): Promise<void> {
    const { store } = this.deps
    const workflow = workflowFor(active.config, active.trial)
    if (!workflow) throw new Error('This workflow has no steps')
    let saved = resume
    while (!active.finished) {
      if (active.stopping) return this.finish(active, 'stopped', stopText(active.stopping))
      if (active.userControl) {
        const held = saved
        return void active.heldSteps.push(() => this.track(active, () => this.advance(active, held)))
      }
      if (this.remainingLimits(active).ms <= 0) return this.finish(active, 'limit', 'Reached the time limit')
      const position = locate(workflow, active.run.task, store.runEvents(active.run.id).map(({ event }) => event), active.trial?.values)
      if (!position) return this.conclude(active)
      const { step } = position
      if (!position.started) this.record(active, { type: 'step.started', stepId: step.id, kind: step.type })
      if (step.type === 'stop') {
        const message = render(step.message, position.scope, active.placeholders)
        const isFailure = step.outcome === 'failed'
        // Without a message, the answer stays what the steps before gave.
        this.record(active, { type: 'step.finished', stepId: step.id, status: isFailure ? 'error' : 'success', port: 'next', values: message.trim() ? { output: message } : {} })
        if (isFailure) return this.finish(active, 'failed', message.trim() || `Stopped at ${step.id}`)
        continue
      }
      const result = await this.perform(active, { ...position, step }, saved)
      saved = null
      if (result === 'later' || active.finished) return
      // A step that worked is logged first, so that continuing the run does not repeat it.
      if (active.stopping && result.status === 'error') return this.finish(active, 'stopped', stopText(active.stopping))
      if (this.startsOver(active, position, result)) await this.rest(active, retryDelayMs(step))
      else if (!this.finishStep(active, step.id, result)) return
    }
  }

  /** Logs that a try failed if the step has tries left. False means the step is over. */
  private startsOver(active: ActiveRun, { step, tries }: Position, { status, reason, final }: StepResult): boolean {
    if (status !== 'error' || final || !hasTriesLeft({ step, tries })) return false
    this.record(active, { type: 'step.retrying', stepId: step.id, tries: tries + 1, reason: reason ?? 'It failed' })
    return true
  }

  /** Logs how a step ended. False means that ended the run too. */
  private finishStep(active: ActiveRun, stepId: string, { status, port, values, reason: problem, tolerated, final }: StepResult): boolean {
    const reason = tolerated ? undefined : problem
    if (reason !== undefined && this.hasPath(active, stepId, 'error')) {
      this.record(active, { type: 'step.finished', stepId, status: 'error', port: 'error', values: { ...values, error: redactText(reason, active.hidden) } })
      return true
    }
    this.record(active, { type: 'step.finished', stepId, status, port, values, ...(reason !== undefined && final && { final }) })
    if (reason === undefined) return true
    void this.finish(active, 'failed', `${stepId}: ${reason}`)
    return false
  }

  private hasPath({ config, trial }: ActiveRun, stepId: string, port: Port): boolean {
    return workflowFor(config, trial)?.edges.some(({ from, when }) => from === stepId && when === port) ?? false
  }

  /** Does one step. 'later' means something else will continue the workflow. */
  private async perform(active: ActiveRun, position: Position & { step: Exclude<Step, { type: 'stop' }> }, resume: PausedState | null): Promise<StepResult | 'later'> {
    const { step, scope } = position
    const text = (template: string) => render(template, scope, active.placeholders)
    if (step.type === 'condition' || step.type === 'switch' || step.type === 'loop' || step.type === 'each') return decide(step, position, this.hasPath(active, step.id, 'limit'))
    if (step.type === 'approval') {
      const { status } = active.gatekeeper.step('step', step.id, text(step.message))
      if (status === 'approved') return succeeded('approved')
      if (status === 'denied' && this.hasPath(active, step.id, 'denied')) return succeeded(this.ranOut(active, step.id) ? 'nobody answered' : 'denied', 'denied')
      if (status === 'denied') await this.finish(active, 'stopped', this.ranOut(active, step.id) ? `Nobody answered at ${step.id} in time` : `You said no at ${step.id}`)
      else this.pause(active, null)
      return 'later'
    }
    if (step.type === 'question') {
      const choices = [...new Set(step.choices.map((choice) => text(choice).trim()).filter(Boolean))]
      if (step.choices.length > 0 && choices.length === 0) return failed('every choice of the question is empty')
      const { status, answer } = active.gatekeeper.step('question', step.id, text(step.question), choices)
      if (status === 'approved') return succeeded(answer)
      if (status === 'denied') await this.finish(active, 'stopped', this.ranOut(active, step.id) ? `Nobody answered ${step.id} in time` : `You did not answer ${step.id}`)
      else this.pause(active, null)
      return 'later'
    }
    if (step.type === 'message') {
      const message = text(step.text)
      if (step.notify && !this.isTest(active.run)) this.deps.notify?.(active.config.name, redactText(message, active.hidden), active.run.id)
      return succeeded(message)
    }
    if (step.type === 'pick') return pick(text(step.source), step.path)
    if (step.type === 'wait') return this.wait(active, step.minutes)
    if (step.type === 'memory') {
      try {
        return succeeded(this.memory(active, step.action, text(step.key), text(step.value)) ?? '')
      } catch (error) {
        return failed(errorMessage(error))
      }
    }
    if (step.type === 'mcp') {
      const chosen = this.connectedTools(active).find(({ server, tool }) => server === step.server && tool.name === step.tool)
      if (!chosen) return refused(`${step.server} has no tool called ${step.tool} that this bot may use`)
      try {
        const input = buildInput(chosen.tool, Object.fromEntries(Object.entries(step.input).map(([name, value]) => [name, text(value)])))
        const verdict = active.gatekeeper.gate({ kind: 'tool', toolUseId: `step:${step.id}`, name: chosen.id, input })
        if (verdict.verdict === 'deny') return refused(verdict.reason)
        if (verdict.verdict === 'pause') return this.pauseStep(active)
        const started = Date.now()
        const toolUseId = `step-${randomUUID()}`
        this.record(active, { type: 'tool.call', toolUseId, name: chosen.id, input })
        const done = await this.callConnected(active, chosen.id, input).then(succeeded, (error: unknown) => failed(errorMessage(error)))
        if (active.finished) return 'later'
        const output = redactText(done.values['output'] ?? '', active.hidden)
        this.record(active, { type: 'tool.result', toolUseId, name: chosen.id, status: done.status, output, image: null, durationMs: Date.now() - started })
        return { ...done, values: { output }, tolerated: step.allowFailure }
      } catch (error) {
        return refused(errorMessage(error))
      }
    }
    if (step.type === 'handoff' && position.childRunId) return this.handoffResult(position.childRunId)

    if (!(await this.ensureComputer(active))) return 'later'
    const container = active.container ?? ''
    switch (step.type) {
      case 'agent':
        await this.startAgent(active, text(step.prompt), resume, { only: step.model, fields: step.fields })
        return 'later'
      case 'handoff':
        return this.handOff(active, container, step.id, step.bot, text(step.task), step.files.map(text))
      case 'shell': {
        const work = shellCommand(step.command, scope, active.placeholders)
        // What the user approves shows the values that will be used.
        const shown = text(step.command)
        // Values cannot run as code, so the rules look at the command as the user wrote it.
        const verdict = active.gatekeeper.command(step.command) ?? active.gatekeeper.gate({ kind: 'tool', toolUseId: `step:${step.id}`, name: 'shell', input: { command: shown } }, step.command)
        if (verdict.verdict === 'deny') return refused(verdict.reason)
        if (verdict.verdict === 'pause') return this.pauseStep(active)
        const done = await this.execStep(active, container, 'shell', { command: shown }, work)
        if (done === 'later') return done
        const values = { output: done.output, exitCode: String(done.exitCode) }
        if (done.exitCode === 0) return { status: 'success', port: 'next', values }
        return { ...failed(`the command failed with exit code ${done.exitCode}`), values, tolerated: step.allowFailure, final: done.wasRefused }
      }
      case 'http': {
        const { url, ...work } = httpCommand(step, text)
        const host = normalizeHost(URL.parse(url)?.hostname ?? '')
        if (!host) return refused(`${url} is not the address of a public site`)
        const verdict = active.gatekeeper.network(host)
        if (!verdict.allow) return active.gatekeeper.isPending(host) ? this.pauseStep(active) : refused(verdict.reason)
        const done = await this.execStep(active, container, 'http', { method: step.method, url }, work)
        if (done === 'later') return done
        const values = readHttpOutput(done.output)
        const answer = values.output
        const good = done.exitCode === 0 && /^[23]/.test(values.status)
        const reason = done.exitCode === 0 ? `the site answered with status ${values.status}` : `the request failed: ${answer.trim()}`
        if (good && step.pick) {
          const picked = pick(answer, step.pick)
          if (picked.status === 'success') return { ...picked, values: { ...picked.values, status: values.status } }
          // The request itself worked, so sending it again could repeat what it did.
          return { ...picked, final: true, ...(step.allowFailure && { tolerated: true, values: { ...picked.values, status: values.status } }) }
        }
        if (good) return { status: 'success', port: 'next', values }
        return { ...failed(reason), values, tolerated: step.allowFailure, final: done.wasRefused }
      }
      case 'code': {
        // Code can do whatever a command can, so the same permission covers both.
        const verdict = active.gatekeeper.gate({ kind: 'tool', toolUseId: `step:${step.id}`, name: 'shell', input: { command: step.code } }, null)
        if (verdict.verdict === 'deny') return refused(verdict.reason)
        if (verdict.verdict === 'pause') return this.pauseStep(active)
        const done = await this.execStep(active, container, 'code', { code: step.code }, codeCommand(step.code, scope))
        if (done === 'later') return done
        if (done.exitCode === 0) return succeeded(readCodeOutput(done.output))
        return { ...failed(`the code failed: ${done.output.trim().slice(0, 500)}`), tolerated: step.allowFailure, final: done.wasRefused }
      }
      case 'browser': {
        const { action } = step
        const input = {
          action: action === 'read' ? 'look' : action,
          ...(action === 'open' && { url: text(step.url) }),
          ...((action === 'click' || action === 'type') && { name: text(step.target) }),
          ...((action === 'type' || action === 'press') && { text: text(step.text) }),
        }
        const verdict = active.gatekeeper.gate({ kind: 'tool', toolUseId: `step:${step.id}`, name: 'browser', input })
        if (verdict.verdict === 'deny') return refused(verdict.reason)
        if (verdict.verdict === 'pause') return this.pauseStep(active)
        const isPicture = action === 'screenshot'
        const work = isPicture ? { command: SCREENSHOT_COMMAND, stdin: '' } : { command: BROWSER_COMMAND, stdin: JSON.stringify(input) }
        const done = await this.execStep(active, container, 'browser', input, work)
        if (done === 'later') return done
        if (done.exitCode === 0) return succeeded(done.output)
        // Not final after a refused site: pages are often refused their ads, which says nothing about why this failed.
        return { ...failed(done.output.trim().slice(0, 500)), tolerated: step.allowFailure }
      }
      case 'file': {
        const path = text(step.path)
        if (step.action === 'write') {
          const command = 'mkdir -p -- "$(dirname -- "$FILE")" && cat > "$FILE"'
          const work = { command: `FILE=${shellPath(path)}; ${command}`, stdin: text(step.content) }
          const done = await this.execStep(active, container, 'file', { action: 'write', path }, work)
          if (done === 'later') return done
          return done.exitCode === 0 ? succeeded(path) : failed(done.output.trim())
        }
        const refusal = active.gatekeeper.reading(path)
        if (refusal) return refused(refusal.reason)
        try {
          if (step.action === 'save') return succeeded(await this.saveArtifact(active, path))
          return succeeded((await this.deps.sandbox.readFile(container, path, MAX_STEP_FILE_BYTES)).toString())
        } catch (error) {
          return failed(errorMessage(error))
        }
      }
    }
  }

  /** Whether the last answer at a step was no because there was none. */
  private ranOut({ run }: ActiveRun, stepId: string): boolean {
    const last = this.deps.store.runEvents(run.id).findLast(({ event }) => event.type === 'approval.decided' && 'stepId' in event.subject && event.subject.stepId === stepId)?.event
    return last?.type === 'approval.decided' && last.by === 'timeout'
  }

  private async wait(active: ActiveRun, minutes: number): Promise<StepResult | 'later'> {
    await this.rest(active, minutes * 60_000)
    return active.finished ? 'later' : succeeded(`Waited ${minutes} minutes`)
  }

  /** Does nothing for a while, which does not count towards the time limit. Ends early when the run does. */
  private async rest(active: ActiveRun, ms: number): Promise<void> {
    if (ms <= 0) return
    this.stopClock(active)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      active.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
    active.wake = null
    if (!active.finished) this.startClock(active)
  }

  /** Null means there is no such memory. Values are redacted, so a secret cannot be kept this way. */
  private memory({ run, hidden }: ActiveRun, action: 'remember' | 'recall' | 'forget', key: string, value: string): string | null {
    const { store } = this.deps
    const home = this.homeOf(run)
    const name = redactText(key, hidden)
    if (!name.trim() || name.length > 200) throw new Error('The name of a memory must have 1 to 200 characters')
    if (value.length > 50_000) throw new Error('A memory can hold at most 50,000 characters')
    if (action === 'recall') return store.recall(home, name)
    if (action === 'forget') store.forget(home, name)
    else store.remember(home, name, redactText(value, hidden))
    return action === 'forget' ? `Forgot ${name}` : value
  }

  /** Runs a step's command in the container, logged like an agent's tool call. */
  private async execStep(
    active: ActiveRun, container: string, name: string, input: object, { command, stdin }: ContainerCommand,
  ): Promise<{ output: string; exitCode: number; /** Whether something it tried to reach was refused, apart from what an open page wanted. */ wasRefused: boolean } | 'later'> {
    const started = Date.now()
    const toolUseId = `step-${randomUUID()}`
    this.record(active, redactDeep({ type: 'tool.call', toolUseId, name, input } as const, active.hidden))
    const done = await this.deps.sandbox.exec(container, command, { timeoutSec: STEP_TIMEOUT_SEC, stdin, ...(name === 'browser' && { maxOutput: 8_000_000 }) })
    if (active.finished) return 'later'
    let { output, exitCode: code } = { output: done.output, exitCode: done.exitCode ?? 1 }
    const image = command === SCREENSHOT_COMMAND && code === 0 ? output : undefined
    if (image) output = 'Took a picture of the screen'
    else if (name === 'browser' && code === 0) {
      const reply = readBrowserReply(output)
      output = reply.text
      if (!reply.ok) code = 1
    }
    const clean = redactText(done.timedOut ? `${output}\n[timed out]` : output, active.hidden)
    const result = { type: 'tool.result', toolUseId, name, status: code === 0 ? 'success' : 'error', output: tidy(clean), image: null, durationMs: Date.now() - started } as const
    this.record(active, this.complete(active, result, image))
    // Something it needed is waiting for the user, so the step runs again after the decision.
    if (active.gatekeeper.hasPending()) return this.pauseStep(active)
    const events = this.deps.store.runEvents(active.run.id).map(({ event }) => event)
    const during = events.slice(events.findLastIndex((event) => event.type === 'tool.call' && event.toolUseId === toolUseId))
    // What only waited for an answer counts if that answer was no.
    const wasBlocked = during.some((event) => event.type === 'network.request' && !event.allowed && !event.fromBrowser && !event.undecided)
    return { output: clean, exitCode: code, wasRefused: wasBlocked || wasRefusedIn(during) }
  }

  private pauseStep(active: ActiveRun): 'later' {
    this.pause(active, null)
    return 'later'
  }

  /** Starts another bot's run and waits for it. Only the task text and the listed files cross over. */
  private async handOff(active: ActiveRun, container: string, stepId: string, name: string, task: string, files: string[]): Promise<StepResult | 'later'> {
    const { store, sandbox, blobs } = this.deps
    const bot = store.botsIn(this.workspaceOf(active)).find(({ config }) => config.name === name)
    if (!bot) return refused(`there is no bot called ${name}`)
    if (this.isActive(bot.id)) return failed(`${name} is busy with another run`)
    const copied: string[] = []
    const home = this.homeOf(active.run, bot.id)
    try {
      // An earlier try in a test had the same computer.
      await this.clearing.get(home)
      await this.whileIdle(bot.id, async () => {
        for (const path of files) {
          const data = await sandbox.readFile(container, path, MAX_ARTIFACT_BYTES)
          const fileName = basename(path)
          this.record(active, { type: 'file.uploaded', botId: bot.id, name: fileName, size: data.length, hash: blobs.save(data) })
          await sandbox.upload(home, fileName, data)
          copied.push(`/workspace/uploads/${fileName}`)
        }
      })
      if (active.finished) return 'later'
      const child = this.start(bot, withFiles(task, copied), { parentRunId: active.run.id, trigger: 'handoff' })
      this.record(active, { type: 'handoff.started', stepId, botId: bot.id, botName: name, childRunId: child.id, files: copied })
    } catch (error) {
      if (home !== bot.id) this.clearHome(home)
      return failed(errorMessage(error))
    }
    return this.pauseStep(active)
  }

  private handoffResult(childRunId: string): StepResult {
    const child = this.deps.store.getRun(childRunId)
    const events = this.deps.store.runEvents(childRunId).map(({ event }) => event)
    if (child?.status === 'completed') return succeeded(answerOf(events))
    const reason = `${child?.botName ?? 'The other bot'} did not finish (${[child?.status, child?.reason].filter(Boolean).join(': ')})`
    // Stopped means that the user stopped it or said no at an approval or question, unless Mithril was closed.
    const stop = events.findLast((event) => event.type === 'run.stop_requested')
    const wasStopped = child?.status === 'stopped' && stop?.by !== 'app exit'
    // A step that a refusal ended says so. An agent without steps, or a step that was cut off, does not.
    const wasRefused = wasStopped || wasRefusedIn(latestTry(events)) || events.some((event) => event.type === 'step.finished' && event.final)
    return wasRefused ? refused(reason) : failed(reason)
  }

  /** Starts an agent worker on a task, optionally continuing from a pause. */
  private async startAgent(active: ActiveRun, task: string, resume: PausedState | null, { only, fields = [], earlier = null }: { only?: ModelRef | undefined; fields?: ResultField[]; earlier?: Conversation | null } = {}): Promise<void> {
    const { store } = this.deps
    const { config, run } = active
    if (!(await this.ensureComputer(active))) return

    const remaining = this.remainingLimits(active)
    if (remaining.ms <= 0 || remaining.turns <= 0 || remaining.tokens <= 0) {
      return this.finish(active, 'limit', 'Reached a limit for this run')
    }
    const container = active.container ?? ''
    const improving = this.improving(active)
    this.launchWorker(active, {
      type: 'start',
      container,
      task,
      instructions: withReference(config.instructions, config.files),
      briefing: writeBriefing(config, active.secrets, store.runApprovals(run.id), active.newComputer, store.listMemories(this.homeOf(run)).map(({ key }) => key), improving),
      models: this.workerModels(active, only),
      limits: { maxTurns: remaining.turns, maxTokens: remaining.tokens },
      resume,
      earlier,
      fields,
      canSearch: Boolean(this.deps.search) && config.policy['web.search'] !== 'deny',
      canImprove: improving !== null,
      tools: TOOL_NAMES.filter((name) => config.policy[name] !== 'deny'),
      connected: this.connectedTools(active).map(({ id, server, tool }) => ({ id, description: `[${server}] ${tool.description}`, inputSchema: tool.inputSchema })),
    })
  }

  private launchWorker(active: ActiveRun, start: WorkerStart): void {
    const worker: WorkerHandle = this.deps.spawnWorker({
      onMessage: (raw) => {
        if (active.worker === worker) this.onMessage(active, worker, raw)
      },
      onExit: (code) => {
        if (active.worker !== worker || active.finished) return
        try {
          this.agentCrashed(active, worker, `The agent process exited unexpectedly (code ${code})`)
        } catch (error) {
          void this.finish(active, 'failed', `Could not record what the bot was doing: ${errorMessage(error)}`)
        }
      },
    })
    active.worker = worker
    worker.send(start)
  }

  private workerModels({ config, apiKeys }: ActiveRun, only?: ModelRef): WorkerStart['models'] {
    const connect = ({ providerId, modelId }: ModelRef, use = ''): WorkerModel => {
      const provider = this.deps.store.getProvider(providerId)
      if (!provider) throw new Error('A provider this bot uses no longer exists')
      const info = this.deps.store.modelInfo({ providerId, modelId })
      return {
        baseUrl: provider.baseUrl, api: provider.api, apiKey: apiKeys.get(providerId) ?? null, modelId, use,
        maxAnswer: answerLimit(config.limits.maxAnswerTokens, provider.baseUrl, info), condenseAt: condenseLimit(info, referenceTokens(config.files)),
      }
    }
    if (only) return { strategy: 'single', candidates: [connect(only)], classifier: null }
    const { strategy, others, use, classifier } = config.routing
    return {
      strategy,
      candidates: [connect(config.model, use), ...(strategy === 'single' ? [] : others.map((other) => connect(other, other.use)))],
      classifier: strategy === 'classifier' && classifier ? connect(classifier) : null,
    }
  }

  /** The bot did all it had to. A test still has to be checked. */
  private async conclude(active: ActiveRun): Promise<void> {
    const test = active.config.tests.find(({ name }) => name === active.run.test)
    if (!test) return this.finish(active, 'completed', null)
    active.worker?.kill()
    active.worker = null
    const events = this.deps.store.runEvents(active.run.id).map(({ event }) => event)
    const outcome = { answer: answerOf(events), files: events.flatMap((event) => (event.type === 'artifact.saved' ? [event.name] : [])) }
    const problems = problemsWith(test, outcome)
    // An answer that already failed is not worth another call.
    if (problems.length > 0 || !test.judge.trim()) return this.settleTest(active, problems)
    const { tokens } = this.remainingLimits(active)
    if (tokens <= 0) return this.finish(active, 'limit', 'Reached the token limit before the answer could be checked')
    active.judging = true
    this.record(active, { type: 'test.judging' })
    if (active.apiKeys.size === 0) await this.loadKeys(active)
    if (active.finished) return
    active.phase = 'running'
    this.startClock(active)
    this.launchWorker(active, {
      type: 'start', plain: true, container: '', task: judgeTask(test, outcome), instructions: JUDGE_INSTRUCTIONS, briefing: '',
      models: this.workerModels(active, active.config.model), limits: { maxTurns: 1, maxTokens: tokens }, resume: null, tools: [], connected: [],
    })
  }

  private lastReply(active: ActiveRun): string {
    const last = this.deps.store.runEvents(active.run.id).findLast(({ event }) => event.type === 'model.result' && event.purpose === 'work')?.event
    return last?.type === 'model.result' ? last.text : ''
  }

  private settleTest(active: ActiveRun, problems: string[]): void {
    this.recordVerdict(active.run, problems)
    void this.finish(active, 'completed', null)
  }

  private recordVerdict(run: Run, problems: string[]): void {
    const { store, publish } = this.deps
    const verdict = { passed: problems.length === 0, problems }
    const record = store.transaction(() => {
      store.setVerdict(run.id, verdict)
      return store.append(run.id, { type: 'test.finished', test: run.test ?? '', ...verdict })
    })
    publish({ type: 'record', record })
  }

  /** The run that began the handoffs which led to this one, or the run itself. */
  private rootOf(run: Run): Run {
    let root = run
    while (root.parentRunId !== null) {
      const parent = this.deps.store.getRun(root.parentRunId)
      if (!parent) break
      root = parent
    }
    return root
  }

  /** Bots that a test hands work to are part of the test. */
  private testOf(run: Run): string | null {
    const root = this.rootOf(run)
    return root.test === null ? null : root.id
  }

  private isTest(run: Run): boolean {
    return this.testOf(run) !== null
  }

  /** Whose computer and memories a run uses. Tests start with new ones, so that they are repeatable and leave the bot's alone. */
  private homeOf(run: Run, botId = run.botId): string {
    const test = this.testOf(run)
    return test === null ? botId : `test-${test}-${botId}`
  }

  private clearHome(home: string): void {
    for (const { key } of this.deps.store.listMemories(home)) this.deps.store.forget(home, key)
    this.leftovers.add(home)
    if (this.containersGone) this.clearLeftovers()
  }

  private clearLeftovers(): void {
    for (const home of this.leftovers) {
      this.leftovers.delete(home)
      const work = this.deps.sandbox
        .resetWorkspace(home)
        .catch((error: unknown) => console.error('Could not delete the computer of a test:', errorMessage(error)))
        .finally(() => {
          this.launches.delete(work)
          if (this.clearing.get(home) === work) this.clearing.delete(home)
        })
      this.launches.add(work)
      this.clearing.set(home, work)
    }
  }

  private async loadKeys(active: ActiveRun): Promise<void> {
    for (const { providerId } of modelsUsed(active.config, active.trial)) active.apiKeys.set(providerId, await this.deps.apiKeyFor(providerId))
    active.hidden = [...new Set([...active.hidden, ...[...active.apiKeys.values()].filter((key) => key !== null)])]
  }

  private async startComputer(active: ActiveRun): Promise<void> {
    const { sandbox, startEgress = EgressProxy.start } = this.deps
    const { config, run } = active
    await this.loadKeys(active)
    active.secrets = await this.deps.secretsFor(config.secrets, this.workspaceOf(active))
    // Kept from an earlier computer of the run too, such as the tokens of connections.
    active.hidden = [...new Set([...active.hidden, ...active.secrets.map(({ value }) => value)])]
    active.gatekeeper = this.gatekeeperFor(run, config, active.secrets.flatMap(({ hosts }) => hosts))

    const placed = withPlaceholders(active.secrets)
    const dir = join(this.deps.egressRoot, run.id)
    active.placeholders = new Map(placed.map(({ name, placeholder }) => [name, placeholder]))
    active.egress = await startEgress({ dir, secrets: placed, policy: this.egressPolicy(active) })
    const { software } = config.sandbox
    if (hasSoftware(software) && !(await sandbox.hasSoftware(software))) {
      this.record(active, { type: 'software.installing', software })
      await sandbox.install(software, active.preparing.signal).catch((error: unknown) => {
        if (!active.stopping) throw error
      })
    }
    if (active.stopping) return
    const referenceDir = await placeFiles(join(dir, 'reference'), config.files)
    active.container = await sandbox.start({
      botId: this.homeOf(run),
      runId: run.id,
      ...config.sandbox,
      egressDir: dir,
      referenceDir,
      env: Object.fromEntries(placed.map(({ name, placeholder }) => [name, placeholder])),
    })
    this.record(active, { type: 'sandbox.started', container: active.container, image: sandbox.image })
  }

  private egressPolicy(active: ActiveRun): EgressPolicy {
    const guarded = (write: () => void) => {
      try {
        write()
      } catch (error) {
        void this.finish(active, 'failed', `Could not record network activity: ${errorMessage(error)}`)
        throw error
      }
    }
    return {
      network: (host, quiet) => active.gatekeeper.network(host, quiet),
      secret: (name, host) => active.gatekeeper.secret(name, host),
      logRequest: ({ host, method, path }, verdict, quiet) =>
        guarded(() => {
          if (!verdict.allow && active.blocked.size < MAX_BLOCKED) active.blocked.set(host, verdict.reason)
          const reason = verdict.allow ? null : verdict.reason
          this.record(active, { type: 'network.request', host, method, path, allowed: verdict.allow, reason, ...(quiet && { fromBrowser: true }), ...(!verdict.allow && verdict.undecided && { undecided: true }) })
        }),
      logSecret: (name, host) => guarded(() => this.record(active, { type: 'secret.used', name, host })),
    }
  }

  private onMessage(active: ActiveRun, worker: WorkerHandle, raw: unknown): void {
    if (active.finished) return
    try {
      const message = FromWorker.parse(raw)
      switch (message.type) {
        case 'delta': {
          const delta = { ...message.delta, text: redactText(message.delta.text, active.hidden) }
          return this.deps.publish({ type: 'delta', runId: active.run.id, delta })
        }
        case 'audit': {
          const event = this.complete(active, redactDeep(message.event, active.hidden), message.image)
          this.record(active, event)
          // The worker waits for this before acting, so nothing happens that was not logged first.
          return worker.send({ type: 'logged', id: message.id, event })
        }
        case 'gate': {
          // Nothing new begins once the user has stopped the run.
          if (active.onConversation) return
          const step = () => {
            // It may have been held while its process ended and the step started over.
            if (active.worker !== worker) return
            if (message.request.kind === 'model' && this.overBudget(active)) return void this.finish(active, 'limit', 'Reached the cost limit')
            const overspent = message.request.kind === 'model' ? this.deps.overspent?.() : null
            if (overspent) return void this.finish(active, 'limit', overspent)
            worker.send({ type: 'verdict', id: message.id, verdict: this.answerGate(active, message.request) })
          }
          if (active.userControl) active.heldSteps.push(step)
          else step()
          return
        }
        case 'host':
          if (active.onConversation) return
          return void this.answerHost(active, message.request).catch((error: unknown) => `That did not work. ${errorMessage(error)}`).then((text) => {
            if (active.worker === worker) worker.send({ type: 'host', id: message.id, message: text })
          })
        case 'conversation':
          if (this.keepsConversation(active)) this.deps.store.saveConversation(active.run, redactDeep(message.conversation, active.hidden))
          return active.onConversation?.()
        case 'paused':
          return this.pause(active, message.state)
        case 'done': {
          // Whoever stopped it is about to say why.
          if (active.onConversation) return
          const inWorkflow = workflowFor(active.config, active.trial) !== null
          if (active.judging && message.status === 'completed') return this.settleTest(active, readJudge(this.lastReply(active)))
          if (inWorkflow && message.status === 'completed') return this.finishAgentStep(active, worker)
          if (message.status === 'failed') return this.agentFailed(active, worker, message.reason)
          if (message.status === 'completed') return this.track(active, () => this.conclude(active))
          return void this.finish(active, message.status, message.reason)
        }
      }
    } catch (error) {
      void this.finish(active, 'failed', `Could not record what the bot was doing: ${errorMessage(error)}`)
    }
  }

  private answerGate(active: ActiveRun, request: Extract<FromWorker, { type: 'gate' }>['request']): GateVerdict {
    const verdict = active.gatekeeper.gate(redactDeep(request, active.hidden))
    if (request.kind === 'tool' && verdict.verdict === 'deny' && !verdict.isMinor) active.refusals.add(request.toolUseId)
    if (request.kind === 'tool' || verdict.verdict !== 'proceed' || active.judging) return verdict
    const messages = this.newMessages(active)
    active.ending = request.kind === 'end' && messages.length === 0
    return { ...verdict, ...(messages.length > 0 && { messages }) }
  }

  /** Workflows have no one conversation, and a test starts from nothing each time. */
  private keepsConversation({ run, config, trial, judging }: ActiveRun): boolean {
    return config.kind === 'agent' && !trial && !judging && !this.isTest(run)
  }

  private async answerHost(active: ActiveRun, request: HostRequest): Promise<string> {
    if (request.kind === 'build') throw new Error('Bots cannot build bots')
    if (request.kind === 'artifact') return this.saveArtifact(active, request.path)
    if (request.kind === 'mcp') return this.callConnected(active, request.id, request.input)
    if (request.kind === 'search') {
      if (!this.deps.search || active.config.policy['web.search'] === 'deny') throw new Error('This bot may not search the web')
      return this.deps.search(redactText(request.query, active.hidden))
    }
    if (request.kind === 'improve') return this.improve(active, request.input)
    const value = this.memory(active, request.action, request.key, request.value)
    if (request.action === 'remember') return `Remembered ${request.key}`
    return value ?? `There is no memory called ${request.key}`
  }

  /** What the briefing says about ideas, or null if the bot may not have any. What the settings say now counts, not when the run began. */
  private improving(active: ActiveRun): Parameters<typeof writeBriefing>[5] {
    const { store } = this.deps
    const { run, config, trial } = active
    const bot = store.getBot(run.botId)
    if (!bot || bot.config.ideaVotes === null) return null
    // Tests see none, so that they stay repeatable.
    return { ideas: this.keepsIdeas(active) ? store.listIdeas(bot.id) : [], stepId: workflowFor(config, trial) && this.stepInProgress(active) }
  }

  /** What happens in a test or a tried step says nothing about real work, also for bots they hand work to. */
  private keepsIdeas({ run }: ActiveRun): boolean {
    const root = this.rootOf(run)
    return root.test === null && settingsIn(this.deps.store.runEvents(root.id).map(({ event }) => event)).trial === null
  }

  /** Keeps an idea of the bot for its own setup, or a vote for one. Like the briefing, the answer does not say how many votes there are or are needed. */
  private improve(active: ActiveRun, given: Record<string, unknown>): string {
    const { store, publish } = this.deps
    const { run, hidden } = active
    const bot = store.getBot(run.botId)
    if (!bot || bot.config.ideaVotes === null) throw new Error('This bot may not suggest improvements')
    if (!this.keepsIdeas(active)) return 'This run is only a test, so ideas and votes are not kept. Go on with your task.'
    const checked = ImproveInput.safeParse(redactDeep(given, hidden))
    if (!checked.success) throw new Error(describeIssues(checked.error))
    const input = checked.data
    // Checking also rewrites, such as hosts in small letters, which can bring a secret back.
    if (JSON.stringify(redactDeep(input, hidden)) !== JSON.stringify(input)) throw new Error('This holds a secret value. Leave it out')
    if (input.action === 'vote') {
      const records = store.voteForIdea(run, input.id, input.how)
      for (const record of records) publish({ type: 'record', record })
      return records.length > 0 ? 'Your vote is noted.' : ALREADY_VOTED
    }
    // A run can use older settings, but the user would change the current ones.
    const { problem } = applyChange(bot.config, input.change)
    if (problem !== null && input.change.kind !== 'note') throw new Error(problem)
    const { ideaId, isNew, records } = store.suggestIdea(run, input)
    for (const record of records) publish({ type: 'record', record })
    if (records.length === 0) return ALREADY_VOTED
    return isNew ? `Your idea is noted as ${ideaId}.` : `Idea ${ideaId} already asks for this change, so this counts as your vote for it.`
  }

  /** Names of bots, secrets and connections mean what they mean in the bot's workspace. */
  private workspaceOf({ run }: ActiveRun): string {
    const bot = this.deps.store.getBot(run.botId)
    if (!bot) throw new Error('That bot no longer exists')
    return bot.workspaceId
  }

  private serversOf(active: ActiveRun): McpServer[] {
    return visibleIn(this.deps.store.listMcpServers(), this.workspaceOf(active))
  }

  private connectedTools(active: ActiveRun) {
    const { policy, connections } = active.config
    return policy['mcp.use'] === 'deny' ? [] : toolsOf(connections, this.serversOf(active))
  }

  private async callConnected(active: ActiveRun, id: string, input: Record<string, unknown>): Promise<string> {
    const { mcp } = this.deps
    const chosen = this.connectedTools(active).find((item) => item.id === id)
    if (!chosen || !mcp) throw new Error('This bot may not use that tool')
    const { tool } = chosen
    const server = this.serversOf(active).find(({ name }) => name === chosen.server)?.id ?? ''
    const session = active.sessions.get(server) ?? mcp.connect(server)
    active.sessions.set(server, session)
    try {
      return await (await session).call(tool.name, input)
    } catch (error) {
      // The next call starts over, in case the session is what broke.
      active.sessions.delete(server)
      void session.then((open) => open.close()).catch(() => {})
      throw error
    } finally {
      // Tokens can be renewed during a call, so what has to stay hidden is looked up again each time.
      active.hidden = [...new Set([...active.hidden, ...(await mcp.secretsOf(server))])]
    }
  }

  /** Stops runs whose computer holds more than it may. Call now and then. */
  async checkDisks(): Promise<void> {
    const running = [...this.active.values()].filter(({ phase, isVisit, finished, container }) => container && phase === 'running' && !isVisit && !finished)
    const sizes = await this.deps.sandbox.diskUse(running.map(({ run }) => this.homeOf(run)))
    for (const active of running) {
      const gigabytes = (sizes.get(this.homeOf(active.run)) ?? 0) / 1e9
      const { diskGb } = active.config.sandbox
      if (gigabytes > diskGb) void this.finish(active, 'limit', `Its computer holds ${gigabytes.toFixed(1)} GB of files, and the limit is ${diskGb} GB. Delete some with Open computer, or raise the limit in Settings`)
    }
  }

  /** What happened since the run began or was last continued, which is what its limits are about. */
  private recentEvents(run: Run): AuditEvent[] {
    const events = this.deps.store.runEvents(run.id).map(({ event }) => event)
    return events.slice(events.findLastIndex(({ type }) => type === 'run.reopened') + 1)
  }

  private overBudget({ run, config }: ActiveRun): boolean {
    const { maxCostUsd } = config.limits
    if (maxCostUsd === null) return false
    const spent = this.recentEvents(run).reduce((sum, event) => sum + (event.type === 'model.result' ? (event.costUsd ?? 0) : 0), 0)
    return spent >= maxCostUsd
  }

  /** The same model name can come from two providers, so the higher price counts. */
  private priceOf({ config, trial }: ActiveRun, modelId: string, usage: { inputTokens: number; outputTokens: number }): number | null {
    const costs = modelsUsed(config, trial)
      .filter((model) => model.modelId === modelId)
      .flatMap((model) => costOf(usage, this.deps.store.modelInfo(model)) ?? [])
    return costs.length > 0 ? Math.max(...costs) : null
  }

  /** Fills in what only the main process knows: the cost, whether a call was refused, the stored screenshot, and notes for the model. */
  private complete(active: ActiveRun, event: WorkerEvent, image: string | undefined): WorkerEvent {
    if (event.type === 'model.result') return { ...event, costUsd: event.usage && this.priceOf(active, event.modelId, event.usage) }
    if (event.type === 'tool.call') return active.refusals.delete(event.toolUseId) ? { ...event, refused: true } : event
    if (event.type !== 'tool.result') return event
    const reasons = Map.groupBy(active.blocked, ([, reason]) => reason)
    const blocked = [...reasons].map(([reason, sites]) => `Blocked ${sites.map(([host]) => host).join(', ')}: ${reason}`)
    const notes = [...blocked, ...active.notes].map((note) => `[Mithril: ${note}.]`)
    active.notes.clear()
    active.blocked.clear()
    return {
      ...event,
      image: image === undefined ? null : this.deps.blobs.save(Buffer.from(image, 'base64')),
      output: [event.output, ...notes].join('\n'),
    }
  }

  private async saveArtifact(active: ActiveRun, path: string): Promise<string> {
    if (!active.container) throw new Error('The computer is not running')
    const data = await this.deps.sandbox.readFile(active.container, path, MAX_ARTIFACT_BYTES)
    if (active.finished) throw new Error('The run ended')
    const name = basename(path)
    const hash = this.deps.blobs.save(data)
    this.record(active, { type: 'artifact.saved', name, path, hash, size: data.length })
    await this.deliver(active, name, hash, data)
    return `Saved ${name} (${data.length} bytes). The user can now download it.`
  }

  /** Copies a saved file to the folder the user chose. The bot is done either way, so a problem is for the user only. */
  private async deliver(active: ActiveRun, name: string, hash: string, data: Uint8Array): Promise<void> {
    const { saveTo } = active.config
    if (saveTo === null || this.isTest(active.run)) return
    const { to, problem } = await deliver(saveTo, name, data).then((path) => ({ to: path, problem: null }), (error: unknown) => ({ to: saveTo, problem: errorMessage(error) }))
    this.record(active, { type: 'artifact.delivered', name, hash, to, problem })
    if (problem !== null) this.deps.notify?.(`A file of ${active.config.name} did not reach its folder`, `${problem}. You can still download it in Mithril`, active.run.id)
  }

  private stepInProgress({ run }: ActiveRun): string {
    const started = this.deps.store.runEvents(run.id).findLast(({ event }) => event.type === 'step.started')?.event
    if (started?.type !== 'step.started') throw new Error('No step was in progress')
    return started.stepId
  }

  /** In a workflow, the step can have tries left or a way out, or a refusal to log. Otherwise the run ends. */
  private agentFailed(active: ActiveRun, worker: WorkerHandle, reason: string | null): void {
    if (this.outlivesAgent(active)) return this.finishAgentStep(active, worker, reason ?? 'the agent failed')
    void this.finish(active, 'failed', reason)
  }

  private outlivesAgent(active: ActiveRun): boolean {
    if (!workflowFor(active.config, active.trial) || active.judging) return false
    const position = this.positionOf(active.run)
    const wasRefused = wasRefusedIn(latestTry(this.deps.store.runEvents(active.run.id).map(({ event }) => event)))
    return position !== null && (wasRefused || hasTriesLeft(position) || this.hasPath(active, position.step.id, 'error'))
  }

  /**
   * What a crashed agent was doing goes on in its computer, so that has to be gone before the workflow goes on.
   * Until then its step is not over, so late requests are logged under it.
   */
  private agentCrashed(active: ActiveRun, worker: WorkerHandle, reason: string): void {
    if (!this.outlivesAgent(active)) return this.agentFailed(active, worker, reason)
    active.worker = null
    active.ending = false
    const goOn = () =>
      this.track(active, async () => {
        const { container } = active
        try {
          await this.shutDownComputer(active)
        } catch {
          // Ending the run tries once more, and says so if that fails too.
          active.container = container
          return this.finish(active, 'failed', `${reason}. The workflow could not go on, because the computer did not shut down`)
        }
        if (active.finished) return
        active.newComputer = true
        this.agentFailed(active, worker, reason)
      })
    // The user may be in the middle of something on it.
    if (active.userControl) active.heldSteps.push(goOn)
    else goOn()
  }

  private finishAgentStep(active: ActiveRun, worker: WorkerHandle, failure?: string): void {
    active.worker = null
    active.ending = false
    worker.kill()
    const position = this.positionOf(active.run)
    if (!position) throw new Error('No step was in progress')
    const during = latestTry(this.deps.store.runEvents(active.run.id).map(({ event }) => event))
    const answer = during.findLast((event) => event.type === 'model.result' && event.purpose === 'work' && event.text !== '')
    const given = resultsIn(during)
    const output = answer?.type === 'model.result' ? answer.text : given ? JSON.stringify(given) : ''
    const result = failure === undefined ? succeeded(output) : wasRefusedIn(during) ? refused(failure) : failed(failure)
    if (this.startsOver(active, position, result)) {
      return this.track(active, async () => {
        await this.rest(active, retryDelayMs(position.step))
        await this.advance(active, null)
      })
    }
    if (this.finishStep(active, position.step.id, { ...result, values: { ...given, ...result.values } })) this.track(active, () => this.advance(active, null))
  }

  /**
   * An agent is saved and its worker ends, but its computer keeps running while the app is open. Other
   * steps have nothing to save, because the log says where the workflow is.
   */
  private pause(active: ActiveRun, state: PausedState | null): void {
    const { store } = this.deps
    this.stopClock(active)
    const worker = active.worker
    active.worker = null
    worker?.kill()
    store.transaction(() => {
      store.savePausedRun(active.run.id, redactDeep(state, active.hidden), active.activeMs)
      this.record(active, { type: 'run.paused' })
      active.run = store.setRunStatus(active.run.id, 'waiting')
    })
    active.phase = 'waiting'
    this.deps.publish({ type: 'run', run: active.run })
    this.resumeIfDecided(active.run.id)
  }

  private resumeIfDecided(runId: string): void {
    const { store } = this.deps
    const run = store.getRun(runId)
    // Containers from before a crash may still use the same files. resumeWaiting() comes back to this run.
    if (!this.containersGone) return
    if (this.closing || run?.status !== 'waiting' || store.openChildren(runId).length > 0) return
    if (store.runApprovals(runId).some(({ status }) => status === 'pending')) return
    const paused = store.getPausedRun(runId)
    const existing = this.active.get(runId)
    if (existing?.finished || existing?.stopping) return
    const { config, trial } = settingsIn(store.runEvents(runId).map(({ event }) => event))
    const active = existing ?? this.activate(run, config, paused?.activeMs ?? 0, true, trial)
    active.phase = 'starting'
    active.run = store.setRunStatus(runId, 'running')
    this.deps.publish({ type: 'run', run: active.run })
    this.track(active, async () => {
      this.record(active, { type: 'run.resumed', newComputer: !existing })
      await this.launch(active, PausedState.nullable().parse(paused?.state))
    })
  }

  /** A run keeps the settings it started or was last continued with, even if the bot has been edited since. */
  private configOf(runId: string): BotConfig {
    return settingsIn(this.deps.store.runEvents(runId).map(({ event }) => event)).config
  }

  private remainingLimits(active: ActiveRun): { ms: number; turns: number; tokens: number } {
    const { limits } = active.config
    let turns = limits.maxTurns
    let tokens = limits.maxTokens
    for (const event of this.recentEvents(active.run)) {
      if (event.type !== 'model.result' || event.error) continue
      if (event.purpose === 'work') turns -= 1
      tokens -= event.usage?.totalTokens ?? 0
    }
    return { ms: limits.maxMinutes * 60_000 - active.activeMs, turns, tokens }
  }

  private startClock(active: ActiveRun): void {
    // Handing the computer back during a rest must not count what is left of it.
    if (active.phase !== 'running' || active.userControl || active.wake || active.runningSince !== null) return
    active.runningSince = Date.now()
    const left = active.config.limits.maxMinutes * 60_000 - active.activeMs
    active.timer = setTimeout(() => void this.stop(active.run.id, 'time limit'), Math.max(left, 0))
  }

  private stopClock(active: ActiveRun): void {
    if (active.timer) clearTimeout(active.timer)
    active.timer = null
    if (active.runningSince !== null) active.activeMs += Date.now() - active.runningSince
    active.runningSince = null
  }

  private async suspend(active: ActiveRun): Promise<void> {
    await this.shutDownComputer(active)
    this.active.delete(active.run.id)
  }

  /** Whoever asks while it shuts down waits for the same, so a run never ends before its computer is gone. */
  private shutDownComputer(active: ActiveRun): Promise<void> {
    active.closing ??= this.closeComputer(active).finally(() => (active.closing = null))
    return active.closing
  }

  private async closeComputer(active: ActiveRun): Promise<void> {
    const { egress, container, sessions } = active
    for (const session of sessions.values()) void session.then((open) => open.close()).catch(() => {})
    sessions.clear()
    active.egress = null
    active.container = null
    await Promise.all([egress?.close(), container && this.deps.sandbox.stop(container)])
  }

  private finish(active: ActiveRun, status: RunStatus, reason: string | null): Promise<void> {
    active.finished ??= this.tearDown(active, status, reason)
    return active.finished
  }

  private async tearDown(active: ActiveRun, status: RunStatus, reason: string | null): Promise<void> {
    this.stopClock(active)
    active.wake?.()
    active.worker?.kill()
    let finalReason = reason === null ? null : redactText(reason, active.hidden)
    try {
      await this.shutDownComputer(active)
    } catch (error) {
      finalReason = [finalReason, `The bot's computer could not be shut down: ${errorMessage(error)}`].filter(Boolean).join('. ')
    }
    try {
      this.finishRecord(active.run.id, status, finalReason, active.stopping !== null && active.stopping !== 'time limit')
    } finally {
      this.active.delete(active.run.id)
    }
  }

  /** `cutOff` means that how the run ended says nothing about the bot. */
  private finishRecord(runId: string, status: RunStatus, reason: string | null, cutOff = false): void {
    const { store, publish } = this.deps
    const ended = store.getRun(runId)
    const cancelled = store.runApprovals(runId).filter((approval) => approval.status === 'pending')
    try {
      if (ended?.test && !ended.verdict && !cutOff) this.recordVerdict(ended, [`The run did not finish: ${reason ?? status}`])
      publish({ type: 'record', record: store.append(runId, { type: 'run.finished', status, reason }) })
    } catch (error) {
      console.error('Could not write the final audit entry:', errorMessage(error))
    }
    publish({ type: 'run', run: store.finishRun(runId, status, reason) })
    for (const approval of cancelled) publish({ type: 'approval', approval: { ...approval, status: 'cancelled' } })
    if (ended && this.isTest(ended)) this.clearHome(this.homeOf(ended))
    const parent = ended?.parentRunId
    if (parent) this.resumeIfDecided(parent)
  }

  private record(active: ActiveRun, event: AuditEvent): void {
    const record = this.deps.store.append(active.run.id, redactDeep(event, active.hidden))
    this.deps.publish({ type: 'record', record })
  }
}

/** What a run works with. */
/** Writes the files that a bot looks things up in. They go away with the folder of the run. */
async function placeFiles(dir: string, files: ReferenceFile[]): Promise<string | undefined> {
  const wanted = files.filter(({ use }) => use === 'lookup')
  if (wanted.length === 0) return undefined
  await mkdir(dir, { recursive: true })
  for (const { name, text } of wanted) {
    await writeFile(join(dir, name), text)
    // The bot is another user in its container.
    await chmod(join(dir, name), 0o644)
  }
  await chmod(dir, 0o755)
  return dir
}

function settingsIn(events: AuditEvent[]): { config: BotConfig; trial: Trial | null } {
  const started = events.find((event) => event.type === 'run.started')
  if (started?.type !== 'run.started') throw new Error('This run has no saved settings')
  const reopened = events.findLast((event) => event.type === 'run.reopened')
  return { config: reopened?.type === 'run.reopened' ? reopened.config : started.config, trial: started.trial }
}

/** The steps a run follows, or null for an agent. */
function workflowFor(config: BotConfig, trial: Trial | null): Workflow | null {
  if (trial) return { steps: [trial.step], edges: [] }
  return config.kind === 'workflow' ? (config.workflow ?? { steps: [], edges: [] }) : null
}

const hasTriesLeft = ({ step, tries }: Pick<Position, 'step' | 'tries'>): boolean => 'retries' in step && tries < step.retries

const retryDelayMs = (step: Step): number => ('retryDelaySec' in step ? step.retryDelaySec * 1000 : 0)

const modelsUsed = (config: BotConfig, trial: Trial | null): ModelRef[] => [...modelsOf(config), ...(trial?.step.type === 'agent' && trial.step.model ? [trial.step.model] : [])]

/** What happened since the last step or try began. Everything, for an agent without steps. */
const latestTry = (events: AuditEvent[]): AuditEvent[] => events.slice(Math.max(0, events.findLastIndex(({ type }) => type === 'step.started' || type === 'step.retrying')))

/**
 * Whether the user said no, or a rule kept an agent from using a tool. Sites that a rule blocks do not count here,
 * since an agent can go on without them.
 */
const wasRefusedIn = (events: AuditEvent[]): boolean => events.some((event) => (event.type === 'approval.decided' && !event.approved) || (event.type === 'tool.call' && event.refused))

/** The results an agent gave last, as text for later steps. Null if it gave none. */
function resultsIn(events: AuditEvent[]): Record<string, string> | null {
  const done = new Set(events.flatMap((event) => (event.type === 'tool.result' && event.status === 'success' ? [event.toolUseId] : [])))
  const call = events.findLast((event) => event.type === 'tool.call' && event.name === 'give_result' && done.has(event.toolUseId))
  if (call?.type !== 'tool.call' || typeof call.input !== 'object' || call.input === null) return null
  return Object.fromEntries(Object.entries(call.input).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]))
}

function stopText(by: StopReason): string {
  return { user: 'Stopped by you', 'time limit': 'Reached the time limit', 'app exit': 'Mithril was closed' }[by]
}

/** Paths are relative to the bot's workspace, the folder commands start in. */
const shellPath = (path: string) => quote(path.startsWith('-') ? `./${path}` : path)
