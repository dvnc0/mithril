import { parse, stringify } from 'yaml'
import { z } from 'zod'
import { BotConfig } from './bot.ts'
import type { Provider } from './provider.ts'

const MAX_DOCUMENT = 1_000_000
const DocumentModel = z.strictObject({ provider: z.string(), modelId: z.string() })

/** A bot as YAML. Providers appear by name, since their ids mean nothing on another computer. */
export function toYaml(config: BotConfig, providers: Provider[]): string {
  const { model, ...rest } = config
  const provider = providers.find(({ id }) => id === model.providerId)?.name ?? ''
  const { schemaVersion, name, kind, instructions, ...settings } = rest
  return stringify({ schemaVersion, name, kind, instructions, model: { provider, modelId: model.modelId }, ...settings }, { lineWidth: 0 })
}

/**
 * Reads YAML or JSON. A provider this computer lacks becomes an empty choice for the user to fill in.
 * Throws a message for the user if the document is not a valid bot.
 */
export function fromYaml(text: string, providers: Provider[]): { config: BotConfig; missingProvider: string | null } {
  if (text.length > MAX_DOCUMENT) throw new Error('This file is too large to be a bot')
  const document = z.record(z.string(), z.unknown()).safeParse(parse(text))
  if (!document.success) throw new Error('This is not a bot file')
  const model = DocumentModel.safeParse(document.data['model'])
  if (!model.success) throw new Error('model: needs a provider and a modelId')
  const known = providers.find(({ name }) => name === model.data.provider)
  // The missing provider gets a stand-in, so that everything else is still checked.
  const result = BotConfig.safeParse({ ...document.data, model: { providerId: known?.id ?? 'missing', modelId: model.data.modelId } })
  if (!result.success) throw new Error(describeIssues(result.error))
  const { data: config } = result
  if (known) return { config, missingProvider: null }
  return { config: { ...config, model: { ...config.model, providerId: '' } }, missingProvider: model.data.provider }
}

const describeIssues = (error: z.ZodError) =>
  error.issues
    .slice(0, 5)
    .map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message))
    .join('\n')
