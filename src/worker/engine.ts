import {
  AfterModelCallEvent,
  AfterToolCallEvent,
  Agent,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  ModelStreamUpdateEvent,
  tool,
} from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { z } from 'zod'
import type { ExecOptions, ExecResult } from '../sandbox/runtime.ts'
import { errorMessage } from '../shared/errors.ts'
import type { Delta, WorkerEvent } from '../shared/events.ts'
import type { FromWorker, WorkerStart } from '../shared/worker.ts'

const COMPUTER_NOTES = `You have your own Linux computer, which you control with the shell tool.
- Your files live in /workspace and persist between runs. /tmp is cleared after each run.
- The computer has no network access.
- Each command runs in a new shell, so cd and variables do not carry over.
- When starting a background process, redirect its output to a file.`

const DEFAULT_TIMEOUT_SEC = 120
const MAX_TIMEOUT_SEC = 600

export type EngineDeps = {
  exec: (command: string, options: ExecOptions) => Promise<ExecResult>
  /** Resolves once the event is durably logged. */
  audit: (event: WorkerEvent) => Promise<void>
  onDelta: (delta: Delta) => void
  signal: AbortSignal
}

type Outcome = Omit<Extract<FromWorker, { type: 'done' }>, 'type'>

export async function runAgent(start: WorkerStart, deps: EngineDeps): Promise<Outcome> {
  const { exec, audit, onDelta, signal } = deps
  const { baseUrl, api, apiKey, modelId } = start.model

  const shell = tool({
    name: 'shell',
    description: "Run a bash command on the bot's own computer. Returns combined stdout and stderr with the exit code.",
    inputSchema: z.object({
      command: z.string().min(1),
      timeout_seconds: z.number().int().min(1).max(MAX_TIMEOUT_SEC).optional().describe(`Default ${DEFAULT_TIMEOUT_SEC}`),
    }),
    callback: async ({ command, timeout_seconds }, context) => {
      const toolUseId = context?.toolUse.toolUseId ?? ''
      const result = await exec(command, {
        timeoutSec: timeout_seconds ?? DEFAULT_TIMEOUT_SEC,
        signal,
        onOutput: (text) => onDelta({ kind: 'output', toolUseId, text }),
      })
      const status = result.timedOut ? 'timed out' : `exit code ${result.exitCode}`
      return `${result.output}\n[${status}]`.trimStart()
    },
  })

  const agent = new Agent({
    model: new OpenAIModel({
      api,
      modelId,
      // Providers without a key still need a non-empty value, or the client looks for one in the environment.
      apiKey: apiKey ?? 'none',
      clientConfig: { baseURL: baseUrl },
    }),
    systemPrompt: [start.instructions.trim(), COMPUTER_NOTES].filter(Boolean).join('\n\n'),
    tools: [shell],
    // Without this Strands falls back to running its own tools directly on the host.
    sandbox: false,
    printer: false,
    toolExecutor: 'sequential',
  })

  let modelStarted = 0
  let usage: Extract<WorkerEvent, { type: 'model.result' }>['usage'] = null
  const toolStarted = new Map<string, number>()

  agent.addHook(BeforeModelCallEvent, async () => {
    usage = null
    modelStarted = Date.now()
    await audit({ type: 'model.call', modelId })
  })
  agent.addHook(AfterModelCallEvent, async (event) => {
    const text = event.stopData?.message.content.map((block) => (block.type === 'textBlock' ? block.text : '')).join('') ?? ''
    await audit({
      type: 'model.result',
      text,
      stopReason: event.stopData?.stopReason ?? null,
      usage,
      durationMs: Date.now() - modelStarted,
      error: event.error ? errorMessage(event.error) : null,
    })
  })
  agent.addHook(BeforeToolCallEvent, async ({ toolUse }) => {
    toolStarted.set(toolUse.toolUseId, Date.now())
    await audit({ type: 'tool.call', toolUseId: toolUse.toolUseId, name: toolUse.name, input: toolUse.input })
  })
  agent.addHook(AfterToolCallEvent, async ({ toolUse, result }) => {
    await audit({
      type: 'tool.result',
      toolUseId: toolUse.toolUseId,
      name: toolUse.name,
      status: result.status,
      output: result.content.map((block) => (block.type === 'textBlock' ? block.text : JSON.stringify(block))).join('\n'),
      durationMs: Date.now() - (toolStarted.get(toolUse.toolUseId) ?? Date.now()),
    })
  })

  try {
    const stream = agent.stream(start.task, {
      cancelSignal: signal,
      limits: { turns: start.limits.maxTurns, totalTokens: start.limits.maxTokens },
    })
    let next = await stream.next()
    while (!next.done) {
      const event = next.value
      if (event instanceof ModelStreamUpdateEvent) {
        const update = event.event
        if (update.type === 'modelContentBlockDeltaEvent' && update.delta.type === 'textDelta') {
          onDelta({ kind: 'text', text: update.delta.text })
        } else if (update.type === 'modelMetadataEvent' && update.usage) {
          const { inputTokens, outputTokens, totalTokens } = update.usage
          usage = { inputTokens, outputTokens, totalTokens }
        }
      }
      next = await stream.next()
    }
    return outcomeOf(next.value.stopReason)
  } catch (error) {
    return signal.aborted ? { status: 'stopped', reason: null } : { status: 'failed', reason: errorMessage(error) }
  }
}

function outcomeOf(stopReason: string): Outcome {
  switch (stopReason) {
    case 'endTurn':
    case 'stopSequence':
      return { status: 'completed', reason: null }
    case 'cancelled':
      return { status: 'stopped', reason: null }
    case 'limitTurns':
      return { status: 'limit', reason: 'Reached the step limit' }
    case 'limitTotalTokens':
      return { status: 'limit', reason: 'Reached the token limit' }
    default:
      return { status: 'failed', reason: `The model stopped early (${stopReason})` }
  }
}
