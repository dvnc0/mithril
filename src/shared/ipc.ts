import { z } from 'zod'
import { BotConfig, type Bot } from './bot.ts'
import type { AuditRecord, Run, RunUpdate, VerifyResult } from './events.ts'
import type { Approval } from './policy.ts'
import { ProviderInput, type Provider } from './provider.ts'
import { SecretInput, type Secret } from './secret.ts'

const Id = z.string().min(1).max(100)
const Nothing = z.undefined()

export const IPC_INPUTS = {
  'bots:list': Nothing,
  'bots:save': z.strictObject({ id: Id.optional(), config: BotConfig }),
  'bots:delete': Id,
  'bots:resetComputer': Id,
  'providers:list': Nothing,
  'providers:save': ProviderInput,
  'providers:delete': Id,
  'providers:models': Id,
  'secrets:list': Nothing,
  'secrets:save': SecretInput,
  'secrets:delete': Id,
  'approvals:pending': Nothing,
  'approvals:decide': z.strictObject({ id: Id, approved: z.boolean() }),
  'runs:list': Nothing,
  'runs:events': Id,
  'runs:start': z.strictObject({ botId: Id, task: z.string().trim().min(1, 'Describe the task').max(100_000) }),
  'runs:stop': Id,
  'audit:verify': Nothing,
  'system:status': Nothing,
  'system:buildImage': Nothing,
} as const

export type Channel = keyof typeof IPC_INPUTS

export type SystemStatus = {
  docker: { ok: true } | { ok: false; error: string }
  imageReady: boolean
  vault: { ok: true } | { ok: false; error: string }
}

export type IpcOutputs = {
  'bots:list': Bot[]
  'bots:save': Bot
  'bots:delete': null
  'bots:resetComputer': null
  'providers:list': Provider[]
  'providers:save': Provider
  'providers:delete': null
  'providers:models': string[]
  'secrets:list': Secret[]
  'secrets:save': Secret
  'secrets:delete': null
  'approvals:pending': Approval[]
  'approvals:decide': null
  'runs:list': Run[]
  'runs:events': AuditRecord[]
  'runs:start': Run
  'runs:stop': null
  'audit:verify': VerifyResult
  'system:status': SystemStatus
  'system:buildImage': null
}

export type IpcInput<C extends Channel> = z.input<(typeof IPC_INPUTS)[C]>
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: string }

export type MithrilApi = {
  invoke<C extends Channel>(channel: C, input: IpcInput<C>): Promise<IpcResult<IpcOutputs[C]>>
  onRunUpdate(listener: (update: RunUpdate) => void): () => void
}
