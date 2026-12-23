import { parse, stringify } from 'yaml'
import { z } from 'zod'
import { BotConfig } from './bot.ts'
import type { Provider } from './provider.ts'

const MAX_DOCUMENT = 1_000_000
/** A bot as YAML. Providers appear by name, since their ids mean nothing on another computer. */
export function toYaml(config: BotConfig, providers: Provider[]): string {
  const named = mapProviders(config, 'providerId', 'provider', (id) => providers.find((provider) => provider.id === id)?.name ?? '')
  return stringify(named, { lineWidth: 0 })
}

/**
 * Reads YAML or JSON. A provider this computer lacks becomes an empty choice for the user to fill in.
 * Throws a message for the user if the document is not a valid bot.
 */
export function fromYaml(text: string, providers: Provider[]): { config: BotConfig; missingProvider: string | null } {
  if (text.length > MAX_DOCUMENT) throw new Error('This file is too large to be a bot')
  const document = z.record(z.string(), z.unknown()).safeParse(parse(text))
  if (!document.success) throw new Error('This is not a bot file')
  const missing: string[] = []
  const resolved = mapProviders(document.data, 'provider', 'providerId', (name) => {
    const known = providers.find((provider) => provider.name === name)
    if (!known) missing.push(String(name))
    // The missing provider gets a stand-in, so that everything else is still checked.
    return known?.id ?? MISSING
  })
  const result = BotConfig.safeParse(resolved)
  if (!result.success) throw new Error(describeIssues(result.error))
  const config = mapProviders(result.data, 'providerId', 'providerId', (id) => (id === MISSING ? '' : id)) as BotConfig
  return { config, missingProvider: missing[0] ?? null }
}

const MISSING = '(missing)'

/** Rewrites the provider in every model reference, wherever it is. Those are the objects with a modelId. */
function mapProviders(value: unknown, from: string, to: string, change: (provider: unknown) => unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => mapProviders(item, from, to, change))
  if (typeof value !== 'object' || value === null) return value
  const isModel = 'modelId' in value && from in value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => (isModel && key === from ? [to, change(item)] : [key, mapProviders(item, from, to, change)])),
  )
}

const describeIssues = (error: z.ZodError) =>
  error.issues
    .slice(0, 5)
    .map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message))
    .join('\n')
