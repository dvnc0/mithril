import {
  AfterModelCallEvent,
  AfterToolCallEvent,
  Agent,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  InterruptResponseContent,
  ModelStreamUpdateEvent,
  TextBlock,
  tool,
  ToolResultBlock,
  type Snapshot,
} from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { z } from 'zod'
import type { ExecOptions, ExecResult } from '../sandbox/runtime.ts'
import { errorMessage } from '../shared/errors.ts'
import type { Delta, WorkerEvent } from '../shared/events.ts'
import type { FromWorker, GateRequest, GateVerdict, WorkerStart } from '../shared/worker.ts'

const COMPUTER_NOTES = `You have your own Linux computer, which you control with the shell tool.
- Your files live in /workspace and persist between runs. /tmp is cleared after each run.
- Each command runs in a new shell, so cd and variables do not carry over.
- When starting a background process, redirect its output to a file.`

const DEFAULT_TIMEOUT_SEC = 120
const MAX_TIMEOUT_SEC = 600

export type EngineDeps = {
  exec: (command: string, options: ExecOptions) => Promise<ExecResult>
  /** Resolves once the event is durably logged, with the event as it was logged. */
  audit: (event: WorkerEvent) => Promise<WorkerEvent>
  /** Asks whether the policy lets the agent continue. */
  gate: (request: GateRequest) => Promise<GateVerdict>
  onDelta: (delta: Delta) => void
  signal: AbortSignal
}

type Outcome = Extract<FromWorker, { type: 'done' | 'paused' }>

export async function runAgent(start: WorkerStart, deps: EngineDeps): Promise<Outcome> {
  const { exec, audit, gate, onDelta, signal } = deps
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
    systemPrompt: [start.instructions.trim(), COMPUTER_NOTES, `# Access briefing\n${start.briefing}`].filter(Boolean).join('\n\n'),
    tools: [shell],
    // Strands' sandbox feature is unused, so its built-in tools would run on the host. Never add them here:
    // every tool must go through `exec`, which runs inside the bot's container.
    sandbox: false,
    printer: false,
    toolExecutor: 'sequential',
  })

  let modelStarted = 0
  let usage: Extract<WorkerEvent, { type: 'model.result' }>['usage'] = null
  const toolStarted = new Map<string, number>()

  agent.addHook(BeforeModelCallEvent, async (event) => {
    const { verdict } = await gate({ kind: 'model' })
    if (verdict === 'pause') event.interrupt({ name: 'approval' })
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
  agent.addHook(BeforeToolCallEvent, async (event) => {
    const { toolUse } = event
    const decision = await gate({ kind: 'tool', toolUseId: toolUse.toolUseId, name: toolUse.name, input: toolUse.input })
    if (decision.verdict === 'pause') event.interrupt({ name: 'approval' })
    if (decision.verdict === 'deny') event.cancel = decision.reason
    toolStarted.set(toolUse.toolUseId, Date.now())
    await audit({ type: 'tool.call', toolUseId: toolUse.toolUseId, name: toolUse.name, input: toolUse.input })
  })
  agent.addHook(AfterToolCallEvent, async (event) => {
    const { toolUse, result } = event
    const logged = await audit({
      type: 'tool.result',
      toolUseId: toolUse.toolUseId,
      name: toolUse.name,
      status: result.status,
      output: result.content.map((block) => (block.type === 'textBlock' ? block.text : JSON.stringify(block))).join('\n'),
      durationMs: Date.now() - (toolStarted.get(toolUse.toolUseId) ?? Date.now()),
    })
    if (logged.type !== 'tool.result') throw new Error('Unexpected reply to a tool result')
    // The model sees exactly what was logged, so a secret removed from one is removed from both.
    event.result = new ToolResultBlock({ toolUseId: result.toolUseId, status: result.status, content: [new TextBlock(logged.output)] })
  })

  try {
    // The system prompt is rebuilt instead of restored, because the briefing changes with each decision.
    if (start.resume) agent.loadSnapshot(start.resume.snapshot as unknown as Snapshot)
    const input = start.resume
      ? start.resume.interruptIds.map((interruptId) => new InterruptResponseContent({ interruptId, response: 'decided' }))
      : start.task
    const stream = agent.stream(input, {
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
    const { stopReason, interrupts } = next.value
    if (stopReason === 'interrupt') {
      const snapshot = JSON.parse(JSON.stringify(agent.takeSnapshot({ preset: 'session', exclude: ['systemPrompt'] })))
      return { type: 'paused', state: { snapshot, interruptIds: (interrupts ?? []).map(({ id }) => id) } }
    }
    return outcomeOf(stopReason)
  } catch (error) {
    return signal.aborted
      ? { type: 'done', status: 'stopped', reason: null }
      : { type: 'done', status: 'failed', reason: errorMessage(error) }
  }
}

function outcomeOf(stopReason: string): Outcome {
  switch (stopReason) {
    case 'endTurn':
    case 'stopSequence':
      return { type: 'done', status: 'completed', reason: null }
    case 'cancelled':
      return { type: 'done', status: 'stopped', reason: null }
    case 'limitTurns':
      return { type: 'done', status: 'limit', reason: 'Reached the step limit' }
    case 'limitTotalTokens':
      return { type: 'done', status: 'limit', reason: 'Reached the token limit' }
    default:
      return { type: 'done', status: 'failed', reason: `The model stopped early (${stopReason})` }
  }
}
