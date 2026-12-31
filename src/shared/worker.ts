import { z } from 'zod'
import { isBuilderTool, type BuilderTool } from './chat.ts'
import { WorkerEvent } from './events.ts'
import type { Routing } from './model.ts'
import type { ToolName } from './policy.ts'
import type { ResultField } from './workflow.ts'

/** What was said in a run that ended, without pictures. */
export const Conversation = z.record(z.string(), z.unknown())
export type Conversation = z.infer<typeof Conversation>

/** A paused agent, opaque to everything but the worker that saved it. */
export const PausedState = z.object({ snapshot: z.record(z.string(), z.unknown()), interruptIds: z.array(z.string()).min(1) })
export type PausedState = z.infer<typeof PausedState>

export type WorkerModel = { baseUrl: string; api: 'chat' | 'responses'; apiKey: string | null; modelId: string; use: string; /** Tokens. */ maxAnswer: number | null; /** Tokens at which older parts are summed up. */ condenseAt: number }

/** Things an agent asks the main process to do, answered with text for the model. */
export const HostRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('build'), tool: z.custom<BuilderTool>((name) => typeof name === 'string' && isBuilderTool(name)), input: z.unknown() }),
  z.object({ kind: z.literal('artifact'), path: z.string() }),
  z.object({ kind: z.literal('search'), query: z.string().min(1).max(400) }),
  z.object({ kind: z.literal('mcp'), id: z.string(), input: z.record(z.string(), z.unknown()) }),
  /** Checked by the main process, which can say what is wrong with it. */
  z.object({ kind: z.literal('improve'), input: z.record(z.string(), z.unknown()) }),
  z.object({ kind: z.literal('memory'), action: z.enum(['remember', 'recall', 'forget']), key: z.string().max(200), value: z.string().max(50_000) }),
])
export type HostRequest = z.infer<typeof HostRequest>

export type WorkerStart = {
  type: 'start'
  container: string
  task: string
  instructions: string
  /** What the bot should know about its access right now. Rebuilt every time a worker starts. */
  briefing: string
  models: { strategy: Routing['strategy']; candidates: WorkerModel[]; classifier: WorkerModel | null }
  limits: { maxTurns: number; maxTokens: number }
  resume: PausedState | null
  /** An earlier conversation to go on with. */
  earlier?: Conversation | null
  /** What the agent has to hand over besides its answer. */
  fields?: ResultField[]
  canSearch?: boolean
  /** May suggest changes to its own setup. */
  canImprove?: boolean
  /** Only answers: no tools, and no word about a computer. */
  plain?: boolean
  /** Helps the user build bots: has the tools for that and no computer. */
  builder?: boolean
  tools: ToolName[]
  /** Tools of connected servers. The main process makes the calls. */
  connected: { id: string; description: string; inputSchema: Record<string, unknown> }[]
}

export const GateRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('model') }),
  /** The agent thinks it is done. The user may have said something meanwhile. */
  z.object({ kind: z.literal('end') }),
  z.object({ kind: z.literal('tool'), toolUseId: z.string(), name: z.string(), input: z.unknown() }),
])
export type GateRequest = z.infer<typeof GateRequest>
export type GateVerdict = { verdict: 'proceed'; note?: string; /** What the user said since the last time. */ messages?: string[] } | { verdict: 'pause' } | { verdict: 'deny'; reason: string; /** Not a refusal that keeps a step from trying again: the site is blocked, the address makes no sense, or there is no such tool. */ isMinor?: true }

export type ToWorker =
  | WorkerStart
  | { type: 'stop' }
  /** The event as it was logged: secrets removed, and any notes about blocked requests added. */
  | { type: 'logged'; id: number; event: WorkerEvent }
  | { type: 'verdict'; id: number; verdict: GateVerdict }
  /** With `failed`, the message says what went wrong. */
  | { type: 'host'; id: number; message: string; failed?: boolean }

export const FromWorker = z.discriminatedUnion('type', [
  z.object({ type: z.literal('audit'), id: z.number(), event: WorkerEvent, image: z.base64().optional() }),
  z.object({ type: z.literal('host'), id: z.number(), request: HostRequest }),
  z.object({ type: z.literal('gate'), id: z.number(), request: GateRequest }),
  z.object({
    type: z.literal('delta'),
    delta: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('text'), text: z.string() }),
      z.object({ kind: z.literal('output'), toolUseId: z.string(), text: z.string() }),
    ]),
  }),
  z.object({ type: z.literal('conversation'), conversation: Conversation }),
  z.object({ type: z.literal('paused'), state: PausedState }),
  z.object({
    type: z.literal('done'),
    status: z.enum(['completed', 'stopped', 'limit', 'failed']),
    reason: z.string().nullable(),
  }),
])
export type FromWorker = z.infer<typeof FromWorker>
