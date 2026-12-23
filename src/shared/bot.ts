import { z } from 'zod'
import { HostPattern } from './hosts.ts'
import { DEFAULT_POLICY, Policy } from './policy.ts'
import { SecretName } from './secret.ts'

export const BotConfig = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.string().trim().min(1, 'Name is required').max(80),
  kind: z.literal('agent'),
  instructions: z.string().max(50_000),
  model: z.strictObject({
    providerId: z.string().min(1, 'Choose a provider'),
    modelId: z.string().trim().min(1, 'Model is required').max(200),
  }),
  sandbox: z.strictObject({
    memoryMb: z.number().int().min(256).max(65_536),
    cpus: z.number().min(0.25).max(64),
  }),
  limits: z.strictObject({
    maxTurns: z.number().int().min(1).max(1000),
    maxTokens: z.number().int().min(1000).max(100_000_000),
    maxMinutes: z.number().min(1).max(1440),
  }),
  // Defaults let bots saved before these existed still load.
  network: z.strictObject({ allow: z.array(HostPattern).max(500) }).default({ allow: [] }),
  secrets: z.array(SecretName).max(100).default([]),
  policy: Policy.default(DEFAULT_POLICY),
})
export type BotConfig = z.infer<typeof BotConfig>

export type Bot = { id: string; config: BotConfig; updatedAt: string }

export const defaultBot = (providerId = ''): BotConfig => ({
  schemaVersion: 1,
  name: '',
  kind: 'agent',
  instructions: '',
  model: { providerId, modelId: '' },
  sandbox: { memoryMb: 2048, cpus: 2 },
  limits: { maxTurns: 40, maxTokens: 500_000, maxMinutes: 30 },
  network: { allow: [] },
  secrets: [],
  policy: DEFAULT_POLICY,
})
