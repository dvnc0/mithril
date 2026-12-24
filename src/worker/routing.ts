import {
  ClassifierStrategy, DefaultModelRetryStrategy, FallbackStrategy, InvokeModelStage, ModelRouter, RoutingCandidate,
  type Agent, type Message, type Model, type RetryStrategy,
} from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { errorMessage } from '../shared/errors.ts'
import type { WorkerEvent } from '../shared/events.ts'
import type { WorkerModel, WorkerStart } from '../shared/worker.ts'

type Audit = (event: WorkerEvent) => Promise<WorkerEvent>
type Usage = Extract<WorkerEvent, { type: 'model.result' }>['usage']

/** A model that logs each call before it is made and how it went, whoever makes the call. */
class LoggedModel extends OpenAIModel {
  constructor(
    private readonly settings: WorkerModel,
    private readonly audit: Audit,
    private readonly reason: (modelId: string) => string | null,
    private readonly onError: (modelId: string, error: string) => void,
  ) {
    super({
      api: settings.api,
      modelId: settings.modelId,
      ...(settings.maxAnswer !== null && { maxTokens: settings.maxAnswer }),
      // Providers without a key still need a non-empty value, or the client looks for one in the environment.
      apiKey: settings.apiKey ?? 'none',
      clientConfig: { baseURL: settings.baseUrl },
    } as ConstructorParameters<typeof OpenAIModel>[0])
  }

  override async *stream(...input: Parameters<OpenAIModel['stream']>): ReturnType<OpenAIModel['stream']> {
    const { modelId } = this.settings
    await this.audit({ type: 'model.call', modelId, reason: this.reason(modelId) })
    const started = Date.now()
    let text = ''
    let usage: Usage = null
    let stopReason: string | null = null
    const result = (error: string | null): WorkerEvent => ({
      type: 'model.result', modelId, text, stopReason, usage, costUsd: null, durationMs: Date.now() - started, error,
    })
    try {
      for await (const event of super.stream(...input)) {
        if (event.type === 'modelContentBlockDeltaEvent' && event.delta.type === 'textDelta') text += event.delta.text
        if (event.type === 'modelMessageStopEvent') stopReason = event.stopReason
        if (event.type === 'modelMetadataEvent' && event.usage) {
          const { inputTokens, outputTokens, totalTokens } = event.usage
          usage = { inputTokens, outputTokens, totalTokens }
        }
        yield event
      }
    } catch (error) {
      this.onError(modelId, errorMessage(error))
      await this.audit(result(errorMessage(error)))
      throw error
    }
    await this.audit(result(null))
  }
}

export type Routed = {
  model: Model | ModelRouter
  retryStrategy?: RetryStrategy
  /** Finishes the setup that needs the agent. */
  attach: (agent: Agent) => void
}

export function createModel({ strategy, candidates, classifier }: WorkerStart['models'], audit: Audit): Routed {
  let failure: string | null = null
  let calls = 0
  const reason = (modelId: string): string | null => {
    calls += 1
    if (failure !== null && strategy === 'fallback' && modelId !== lastFailed) return `${lastFailed} failed: ${failure}`
    if (strategy === 'classifier' && calls === 1) return 'it picks the model for this task'
    if (strategy === 'classifier' && calls === 2) return 'it was picked for this task'
    if (strategy === 'images' && modelId === candidates[1]?.modelId) return 'the conversation has a screenshot'
    return null
  }
  let lastFailed = ''
  const make = (settings: WorkerModel) =>
    new LoggedModel(settings, audit, reason, (modelId, error) => {
      lastFailed = modelId
      failure = error.slice(0, 300)
    })
  const [first, ...others] = candidates.map((settings) => ({ settings, model: make(settings) }))
  if (!first) throw new Error('This bot has no model')
  if (strategy === 'single' || others.length === 0) return { model: first.model, attach: () => {} }

  if (strategy === 'images') {
    const seeing = others[0]?.model ?? first.model
    return {
      model: first.model,
      attach: (agent) => void agent.addMiddleware(InvokeModelStage.Input, (context) => (hasImage(context.messages) ? { ...context, model: seeing } : context)),
    }
  }
  const options = [first, ...others].map(
    ({ settings, model }, index) => new RoutingCandidate({ model, name: `${index + 1}: ${settings.modelId}`, description: settings.use || settings.modelId }),
  )
  if (strategy === 'fallback') {
    return {
      model: new ModelRouter(options, { strategy: new FallbackStrategy() }),
      // Another model is standing by, so do not wait long for a busy one.
      retryStrategy: new DefaultModelRetryStrategy({ maxAttempts: 2 }),
      attach: () => {},
    }
  }
  if (!classifier) throw new Error('This bot has no model to choose with')
  return { model: new ModelRouter(options, { strategy: new ClassifierStrategy(make(classifier)) }), attach: () => {} }
}

const hasImage = (messages: readonly Message[]) =>
  messages.some(({ content }) =>
    content.some((block) => block.type === 'imageBlock' || (block.type === 'toolResultBlock' && block.content.some((inner) => inner.type === 'imageBlock'))),
  )
