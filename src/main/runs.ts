import type { SandboxRuntime } from '../sandbox/runtime.ts'
import type { Bot } from '../shared/bot.ts'
import { errorMessage } from '../shared/errors.ts'
import { AuditEvent, type Run, type RunStatus, type RunUpdate } from '../shared/events.ts'
import { FromWorker, type ToWorker, type WorkerStart } from '../shared/worker.ts'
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
  publish: (update: RunUpdate) => void
}

type StopReason = Extract<AuditEvent, { type: 'run.stop_requested' }>['by']

type ActiveRun = {
  run: Run
  apiKey: string | null
  worker: WorkerHandle | null
  container: string | null
  timer: NodeJS.Timeout | null
  stopping: StopReason | null
  finished: Promise<void> | null
}

export class RunManager {
  private readonly active = new Map<string, ActiveRun>()
  private readonly launches = new Set<Promise<void>>()
  private readonly busyBots = new Set<string>()

  constructor(private readonly deps: Deps) {}

  /** Closes out runs that were in progress when the app last exited. */
  recover(): void {
    const reason = 'Mithril closed while this run was in progress'
    for (const run of this.deps.store.unfinishedRuns()) {
      this.deps.store.append(run.id, { type: 'run.finished', status: 'interrupted', reason })
      this.deps.store.finishRun(run.id, 'interrupted', reason)
    }
  }

  isActive(botId: string): boolean {
    return this.busyBots.has(botId) || [...this.active.values()].some(({ run }) => run.botId === botId)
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
    if (this.isActive(bot.id)) throw new Error('This bot is already running')
    const provider = this.deps.store.getProvider(bot.config.model.providerId)
    if (!provider) throw new Error("This bot's provider no longer exists. Choose another in Settings.")

    const run = this.deps.store.createRun(bot, task)
    const active: ActiveRun = {
      run, apiKey: null, worker: null, container: null, timer: null, stopping: null, finished: null,
    }
    this.active.set(run.id, active)
    this.deps.publish({ type: 'run', run })

    const { modelId } = bot.config.model
    const launch = this.launch(active, bot, {
      type: 'start',
      container: '',
      task,
      instructions: bot.config.instructions,
      model: { baseUrl: provider.baseUrl, api: provider.api, apiKey: null, modelId },
      limits: { maxTurns: bot.config.limits.maxTurns, maxTokens: bot.config.limits.maxTokens },
    })
      .catch((error: unknown) => this.finish(active, 'failed', errorMessage(error)))
      .finally(() => this.launches.delete(launch))
    this.launches.add(launch)
    return run
  }

  async stop(runId: string, by: StopReason = 'user'): Promise<void> {
    const active = this.active.get(runId)
    if (!active) return
    if (!active.stopping && !active.finished) {
      active.stopping = by
      try {
        this.record(active, { type: 'run.stop_requested', by })
      } catch {
        // Stopping must work even when the audit log cannot be written.
      }
    }
    active.worker?.send({ type: 'stop' })
    // Before the worker exists, launch() sees `stopping` and finishes the run itself.
    if (active.worker) await this.finish(active, by === 'time limit' ? 'limit' : 'stopped', stopText(by))
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.stop(id, 'app exit')))
    await Promise.all(this.launches)
  }

  private async launch(active: ActiveRun, bot: Bot, message: WorkerStart): Promise<void> {
    const { config } = bot
    this.record(active, { type: 'run.started', botId: bot.id, config, task: message.task })
    active.apiKey = await this.deps.apiKeyFor(config.model.providerId)
    const container = await this.deps.sandbox.start({ botId: bot.id, runId: active.run.id, ...config.sandbox })
    active.container = container
    if (active.stopping) return this.finish(active, 'stopped', stopText(active.stopping))
    this.record(active, { type: 'sandbox.started', container, image: this.deps.sandbox.image })

    active.timer = setTimeout(() => void this.stop(active.run.id, 'time limit'), config.limits.maxMinutes * 60_000)
    active.worker = this.deps.spawnWorker({
      onMessage: (raw) => this.onMessage(active, raw),
      onExit: (code) => void this.finish(active, 'failed', `The agent process exited unexpectedly (code ${code})`),
    })
    active.worker.send({ ...message, container, model: { ...message.model, apiKey: active.apiKey } })
  }

  private onMessage(active: ActiveRun, raw: unknown): void {
    if (active.finished) return
    try {
      const message = FromWorker.parse(raw)
      if (message.type === 'delta') {
        const delta = { ...message.delta, text: this.redact(active, message.delta.text) }
        this.deps.publish({ type: 'delta', runId: active.run.id, delta })
      } else if (message.type === 'audit') {
        this.record(active, message.event)
        // The worker waits for this before acting, so nothing happens that was not logged first.
        active.worker?.send({ type: 'ack', id: message.id })
      } else {
        void this.finish(active, message.status, message.reason)
      }
    } catch (error) {
      void this.finish(active, 'failed', `Could not record what the bot was doing: ${errorMessage(error)}`)
    }
  }

  private finish(active: ActiveRun, status: RunStatus, reason: string | null): Promise<void> {
    active.finished ??= this.tearDown(active, status, reason)
    return active.finished
  }

  private async tearDown(active: ActiveRun, status: RunStatus, reason: string | null): Promise<void> {
    if (active.timer) clearTimeout(active.timer)
    active.worker?.kill()
    let finalReason = reason === null ? null : this.redact(active, reason)
    if (active.container) {
      try {
        await this.deps.sandbox.stop(active.container)
      } catch (error) {
        finalReason = [finalReason, `The bot's computer could not be shut down: ${errorMessage(error)}`].filter(Boolean).join('. ')
      }
    }
    try {
      this.record(active, { type: 'run.finished', status, reason: finalReason })
    } catch (error) {
      console.error('Could not write the final audit entry:', errorMessage(error))
    }
    try {
      active.run = this.deps.store.finishRun(active.run.id, status, finalReason)
    } finally {
      this.active.delete(active.run.id)
      this.deps.publish({ type: 'run', run: active.run })
    }
  }

  private record(active: ActiveRun, event: AuditEvent): void {
    const safe = AuditEvent.parse(JSON.parse(this.redact(active, JSON.stringify(event))))
    this.deps.publish({ type: 'record', record: this.deps.store.append(active.run.id, safe) })
  }

  private redact(active: ActiveRun, text: string): string {
    return active.apiKey ? text.replaceAll(active.apiKey, '[redacted]') : text
  }
}

function stopText(by: StopReason): string {
  return { user: 'Stopped by you', 'time limit': 'Reached the time limit', 'app exit': 'Mithril was closed' }[by]
}
