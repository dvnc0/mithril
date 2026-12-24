import { z } from 'zod'
import { WorkerEvent } from './events.ts'
import type { Routing } from './model.ts'
import type { ToolName } from './policy.ts'

/** A paused agent, opaque to everything but the worker that saved it. */
export const PausedState = z.object({ snapshot: z.record(z.string(), z.unknown()), interruptIds: z.array(z.string()).min(1) })
export type PausedState = z.infer<typeof PausedState>

export type WorkerModel = { baseUrl: string; api: 'chat' | 'responses'; apiKey: string | null; modelId: string; use: string; /** Tokens. */ maxAnswer: number | null }

/** Things an agent asks the main process to do, answered with text for the model. */
export const HostRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('artifact'), path: z.string() }),
  z.object({ kind: z.literal('mcp'), id: z.string(), input: z.record(z.string(), z.unknown()) }),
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
  /** Only answers: no tools, and no word about a computer. */
  plain?: boolean
  tools: ToolName[]
  /** Tools of connected servers. The main process makes the calls. */
  connected: { id: string; description: string; inputSchema: Record<string, unknown> }[]
}

export const GateRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('model') }),
  z.object({ kind: z.literal('tool'), toolUseId: z.string(), name: z.string(), input: z.unknown() }),
])
export type GateRequest = z.infer<typeof GateRequest>
export type GateVerdict = { verdict: 'proceed'; note?: string } | { verdict: 'pause' } | { verdict: 'deny'; reason: string }

export type ToWorker =
  | WorkerStart
  | { type: 'stop' }
  /** The event as it was logged: secrets removed, and any notes about blocked requests added. */
  | { type: 'logged'; id: number; event: WorkerEvent }
  | { type: 'verdict'; id: number; verdict: GateVerdict }
  | { type: 'host'; id: number; message: string }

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
  z.object({ type: z.literal('paused'), state: PausedState }),
  z.object({
    type: z.literal('done'),
    status: z.enum(['completed', 'stopped', 'limit', 'failed']),
    reason: z.string().nullable(),
  }),
])
export type FromWorker = z.infer<typeof FromWorker>
