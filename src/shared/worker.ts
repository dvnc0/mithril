import { z } from 'zod'
import { WorkerEvent } from './events.ts'

export type WorkerStart = {
  type: 'start'
  container: string
  task: string
  instructions: string
  model: { baseUrl: string; api: 'chat' | 'responses'; apiKey: string | null; modelId: string }
  limits: { maxTurns: number; maxTokens: number }
}

export type ToWorker = WorkerStart | { type: 'stop' } | { type: 'ack'; id: number }

export const FromWorker = z.discriminatedUnion('type', [
  z.object({ type: z.literal('audit'), id: z.number(), event: WorkerEvent }),
  z.object({
    type: z.literal('delta'),
    delta: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('text'), text: z.string() }),
      z.object({ kind: z.literal('output'), toolUseId: z.string(), text: z.string() }),
    ]),
  }),
  z.object({
    type: z.literal('done'),
    status: z.enum(['completed', 'stopped', 'limit', 'failed']),
    reason: z.string().nullable(),
  }),
])
export type FromWorker = z.infer<typeof FromWorker>
