import { join } from 'node:path'
import { EgressProxy, type EgressPolicy } from '../egress/proxy.ts'
import { withPlaceholders, type GrantedSecret } from '../egress/secrets.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import type { Bot, BotConfig } from '../shared/bot.ts'
import { errorMessage } from '../shared/errors.ts'
import { AuditEvent, type Run, type RunStatus, type RunUpdate, type WorkerEvent } from '../shared/events.ts'
import { FromWorker, PausedState, type ToWorker } from '../shared/worker.ts'
import { writeBriefing } from './briefing.ts'
import { Gatekeeper } from './gatekeeper.ts'
import { redactDeep, redactText } from './redact.ts'
import type { Store } from './store.ts'

export interface WorkerHandle {
  send(message: ToWorker): void
  kill(): void
}

export type SpawnWorker = (handlers: { onMessage: (message: unknown) => void; onExit: (code: number) => void }) => WorkerHandle

type Deps = {
  store: Store
  sandbox: SandboxRuntime
  spawnWorker: SpawnWorker
  apiKeyFor: (providerId: string) => Promise<string | null>
  secretsFor: (names: string[]) => Promise<GrantedSecret[]>
  startEgress?: typeof EgressProxy.start
  /** Private directory for proxy sockets. */
  egressRoot: string
  publish: (update: RunUpdate) => void
}

type StopReason = Extract<AuditEvent, { type: 'run.stop_requested' }>['by']

type ActiveRun = {
  run: Run
  config: BotConfig
  phase: 'starting' | 'running' | 'waiting'
  /** Values that must never reach the log, the UI, or the model. */
  hidden: string[]
  apiKey: string | null
  secrets: GrantedSecret[]
  gatekeeper: Gatekeeper
  egress: Pick<EgressProxy, 'close'> | null
  container: string | null
  worker: WorkerHandle | null
  timer: NodeJS.Timeout | null
  runningSince: number | null
  activeMs: number
  /** Why requests were blocked since the last tool result, to explain failures to the model. */
  blocked: Set<string>
  /** True when an earlier part of this run used a different container. */
  newComputer: boolean
  stopping: StopReason | null
  finished: Promise<void> | null
}

const MAX_BLOCK_NOTES = 10

export class RunManager {
  private readonly active = new Map<string, ActiveRun>()
  private readonly launches = new Set<Promise<void>>()
  private readonly busyBots = new Set<string>()

  constructor(private readonly deps: Deps) {}

  /** Closes out runs that were in progress when the app last exited. Runs awaiting approval keep waiting. */
  recover(): void {
    const reason = 'Mithril closed while this run was in progress'
    for (const run of this.deps.store.unfinishedRuns()) this.finishRecord(run.id, 'interrupted', reason)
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

  start(bot: Bot, task: string): Run {
    if (this.isActive(bot.id)) throw new Error('This bot is already running or waiting for you')
    if (!this.deps.store.getProvider(bot.config.model.providerId)) {
      throw new Error("This bot's provider no longer exists. Choose another in Settings.")
    }
    const run = this.deps.store.createRun(bot, task)
    this.deps.publish({ type: 'run', run })
    const active = this.activate(run, bot.config, 0, false)
    this.track(active, async () => {
      this.record(active, { type: 'run.started', botId: bot.id, config: bot.config, task })
      await this.launch(active, null)
    })
    return run
  }

  decide(approvalId: string, approved: boolean): void {
    const { store } = this.deps
    const approval = store.getApproval(approvalId)
    if (approval?.status !== 'pending') throw new Error('This was already decided')
    const { runId, subject } = approval
    const status = approved ? 'approved' : 'denied'
    const record = store.transaction(() => {
      store.setApprovalStatus(approvalId, status)
      return store.append(runId, { type: 'approval.decided', approvalId, subject, approved })
    })
    this.deps.publish({ type: 'record', record })
    this.deps.publish({ type: 'approval', approval: { ...approval, status } })
    this.resumeIfDecided(runId)
  }

  async stop(runId: string, by: StopReason = 'user'): Promise<void> {
    const active = this.active.get(runId)
    if (!active) {
      // Waiting since before the app restarted, so there is nothing to shut down.
      if (this.deps.store.getRun(runId)?.status === 'waiting') this.finishRecord(runId, 'stopped', stopText(by))
      return
    }
    if (!active.stopping && !active.finished) {
      active.stopping = by
      try {
        this.record(active, { type: 'run.stop_requested', by })
      } catch {
        // Stopping must work even when the audit log cannot be written.
      }
    }
    active.worker?.send({ type: 'stop' })
    // While starting, launch() sees `stopping` and finishes the run itself.
    if (active.phase !== 'starting') await this.finish(active, by === 'time limit' ? 'limit' : 'stopped', stopText(by))
  }

  /** For quitting: running bots stop, and bots awaiting approval stay resumable. */
  async stopAll(): Promise<void> {
    await Promise.all(
      [...this.active.values()].map((active) =>
        active.phase === 'waiting' && !active.finished ? this.suspend(active) : this.stop(active.run.id, 'app exit'),
      ),
    )
    await Promise.all(this.launches)
  }

  private activate(run: Run, config: BotConfig, activeMs: number, newComputer: boolean): ActiveRun {
    const active: ActiveRun = {
      run, config, phase: 'starting', hidden: [], apiKey: null, secrets: [], egress: null, container: null, worker: null,
      timer: null, runningSince: null, activeMs, blocked: new Set(), newComputer, stopping: null, finished: null,
      gatekeeper: this.gatekeeperFor(run, config, []),
    }
    this.active.set(run.id, active)
    return active
  }

  private gatekeeperFor(run: Run, config: BotConfig, secretHosts: string[]): Gatekeeper {
    return new Gatekeeper(this.deps.store, run.id, config, secretHosts, (approval, record) => {
      this.deps.publish({ type: 'record', record })
      this.deps.publish({ type: 'approval', approval })
    })
  }

  private track(active: ActiveRun, work: () => Promise<void>): void {
    const launch = work()
      .catch((error: unknown) => this.finish(active, 'failed', errorMessage(error)))
      .finally(() => this.launches.delete(launch))
    this.launches.add(launch)
  }

  /** Starts the computer if needed, then an agent worker, optionally continuing from a pause. */
  private async launch(active: ActiveRun, resume: PausedState | null): Promise<void> {
    const { store } = this.deps
    const { config, run } = active
    const provider = store.getProvider(config.model.providerId)
    if (!provider) throw new Error("This bot's provider no longer exists")
    if (!active.container) await this.startComputer(active)
    if (active.stopping) return this.finish(active, 'stopped', stopText(active.stopping))

    const remaining = this.remainingLimits(active)
    if (remaining.ms <= 0 || remaining.turns <= 0 || remaining.tokens <= 0) {
      return this.finish(active, 'limit', 'Reached a limit for this run')
    }
    const container = active.container ?? ''
    active.timer = setTimeout(() => void this.stop(run.id, 'time limit'), remaining.ms)
    active.runningSince = Date.now()
    active.phase = 'running'
    const worker: WorkerHandle = this.deps.spawnWorker({
      onMessage: (raw) => {
        if (active.worker === worker) this.onMessage(active, worker, raw)
      },
      onExit: (code) => {
        if (active.worker === worker) void this.finish(active, 'failed', `The agent process exited unexpectedly (code ${code})`)
      },
    })
    active.worker = worker
    worker.send({
      type: 'start',
      container,
      task: run.task,
      instructions: config.instructions,
      briefing: writeBriefing(config, active.secrets, store.runApprovals(run.id), active.newComputer),
      model: { baseUrl: provider.baseUrl, api: provider.api, apiKey: active.apiKey, modelId: config.model.modelId },
      limits: { maxTurns: remaining.turns, maxTokens: remaining.tokens },
      resume,
    })
  }

  private async startComputer(active: ActiveRun): Promise<void> {
    const { sandbox, startEgress = EgressProxy.start } = this.deps
    const { config, run } = active
    active.apiKey = await this.deps.apiKeyFor(config.model.providerId)
    active.secrets = await this.deps.secretsFor(config.secrets)
    active.hidden = [...active.secrets.map(({ value }) => value), ...(active.apiKey ? [active.apiKey] : [])]
    active.gatekeeper = this.gatekeeperFor(run, config, active.secrets.flatMap(({ hosts }) => hosts))

    const placed = withPlaceholders(active.secrets)
    const dir = join(this.deps.egressRoot, run.id)
    active.egress = await startEgress({ dir, secrets: placed, policy: this.egressPolicy(active) })
    active.container = await sandbox.start({
      botId: run.botId,
      runId: run.id,
      ...config.sandbox,
      egressDir: dir,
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
      network: (host) => active.gatekeeper.network(host),
      secret: (name, host) => active.gatekeeper.secret(name, host),
      logRequest: ({ host, method, path }, verdict) =>
        guarded(() => {
          if (!verdict.allow && active.blocked.size < MAX_BLOCK_NOTES) active.blocked.add(`${host}: ${verdict.reason}`)
          const reason = verdict.allow ? null : verdict.reason
          this.record(active, { type: 'network.request', host, method, path, allowed: verdict.allow, reason })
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
          const event = this.withBlockNotes(active, redactDeep(message.event, active.hidden))
          this.record(active, event)
          // The worker waits for this before acting, so nothing happens that was not logged first.
          return worker.send({ type: 'logged', id: message.id, event })
        }
        case 'gate': {
          const verdict = active.gatekeeper.gate(redactDeep(message.request, active.hidden))
          return worker.send({ type: 'verdict', id: message.id, verdict })
        }
        case 'paused':
          return this.pause(active, message.state)
        case 'done':
          return void this.finish(active, message.status, message.reason)
      }
    } catch (error) {
      void this.finish(active, 'failed', `Could not record what the bot was doing: ${errorMessage(error)}`)
    }
  }

  private withBlockNotes(active: ActiveRun, event: WorkerEvent): WorkerEvent {
    if (event.type !== 'tool.result' || active.blocked.size === 0) return event
    const notes = [...active.blocked].map((note) => `[Mithril blocked ${note}.]`)
    active.blocked.clear()
    return { ...event, output: [event.output, ...notes].join('\n') }
  }

  /** The agent is saved and its worker ends, but its computer keeps running while the app is open. */
  private pause(active: ActiveRun, state: PausedState): void {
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
    if (run?.status !== 'waiting' || store.runApprovals(runId).some(({ status }) => status === 'pending')) return
    const paused = store.getPausedRun(runId)
    const existing = this.active.get(runId)
    if (existing?.finished) return
    const config = existing?.config ?? this.configOf(runId)
    const active = existing ?? this.activate(run, config, paused?.activeMs ?? 0, true)
    active.phase = 'starting'
    active.run = store.setRunStatus(runId, 'running')
    this.deps.publish({ type: 'run', run: active.run })
    this.track(active, async () => {
      this.record(active, { type: 'run.resumed', newComputer: !existing })
      await this.launch(active, PausedState.parse(paused?.state))
    })
  }

  /** A run keeps the settings it started with, even if the bot has been edited since. */
  private configOf(runId: string): BotConfig {
    for (const { event } of this.deps.store.runEvents(runId)) if (event.type === 'run.started') return event.config
    throw new Error('This run has no saved settings')
  }

  private remainingLimits(active: ActiveRun): { ms: number; turns: number; tokens: number } {
    const { limits } = active.config
    let turns = limits.maxTurns
    let tokens = limits.maxTokens
    for (const { event } of this.deps.store.runEvents(active.run.id)) {
      if (event.type !== 'model.result' || event.error) continue
      turns -= 1
      tokens -= event.usage?.totalTokens ?? 0
    }
    return { ms: limits.maxMinutes * 60_000 - active.activeMs, turns, tokens }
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

  private async shutDownComputer(active: ActiveRun): Promise<void> {
    const { egress, container } = active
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
    active.worker?.kill()
    let finalReason = reason === null ? null : redactText(reason, active.hidden)
    try {
      await this.shutDownComputer(active)
    } catch (error) {
      finalReason = [finalReason, `The bot's computer could not be shut down: ${errorMessage(error)}`].filter(Boolean).join('. ')
    }
    try {
      this.finishRecord(active.run.id, status, finalReason)
    } finally {
      this.active.delete(active.run.id)
    }
  }

  private finishRecord(runId: string, status: RunStatus, reason: string | null): void {
    const { store, publish } = this.deps
    const cancelled = store.runApprovals(runId).filter((approval) => approval.status === 'pending')
    try {
      publish({ type: 'record', record: store.append(runId, { type: 'run.finished', status, reason }) })
    } catch (error) {
      console.error('Could not write the final audit entry:', errorMessage(error))
    }
    publish({ type: 'run', run: store.finishRun(runId, status, reason) })
    for (const approval of cancelled) publish({ type: 'approval', approval: { ...approval, status: 'cancelled' } })
  }

  private record(active: ActiveRun, event: AuditEvent): void {
    const record = this.deps.store.append(active.run.id, redactDeep(event, active.hidden))
    this.deps.publish({ type: 'record', record })
  }
}

function stopText(by: StopReason): string {
  return { user: 'Stopped by you', 'time limit': 'Reached the time limit', 'app exit': 'Mithril was closed' }[by]
}
