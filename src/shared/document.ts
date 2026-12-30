import { isMap, isScalar, isSeq, parse, parseDocument, stringify, type Document, type Node } from 'yaml'
import { z } from 'zod'
import { BotConfig, defaultBot } from './bot.ts'
import type { Provider } from './provider.ts'
import { canonical } from './review.ts'

/** Room for all reference files, which indenting and escaping make longer. */
const MAX_DOCUMENT = 5_000_000
/** A bot as YAML. Providers appear by name, since their ids mean nothing on another computer. */
export function toYaml({ files, ...config }: BotConfig, providers: Provider[]): string {
  // Last, since their texts are long and would hide the rest.
  const named = mapProviders({ ...config, files }, 'providerId', 'provider', (id) => providers.find((provider) => provider.id === id)?.name ?? '')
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

const isGroup = (item: unknown): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item)

/** Like `fromYaml`, for documents written by hand: only a name and a model are needed, and the rest gets its defaults. */
export function fromShortYaml(text: string, providers: Provider[]): ReturnType<typeof fromYaml> {
  if (text.length > MAX_DOCUMENT) throw new Error('This file is too large to be a bot')
  const given: unknown = parse(text)
  if (!isGroup(given)) throw new Error('This is not a bot file')
  const filled = Object.fromEntries(
    Object.entries(defaultBot()).filter(([key]) => key !== 'model' && key !== 'routing').map(([key, value]) => {
      const mine = given[key]
      return [key, mine === undefined ? value : isGroup(value) && isGroup(mine) ? { ...value, ...mine } : mine]
    }),
  )
  return fromYaml(stringify({ ...given, ...filled }), providers)
}

/**
 * Brings a file up to date with a bot by changing only what differs, so that comments, order and left-out
 * defaults stay as the user wrote them. Starts over if the file cannot be read.
 */
export function updateYaml(text: string, config: BotConfig, providers: Provider[]): string {
  const fresh = toYaml(config, providers)
  try {
    const before: unknown = parse(toYaml(fromShortYaml(text, providers).config, providers))
    const document = parseDocument(text)
    patch(document, document.contents, before, parse(fresh))
    const updated = document.toString({ lineWidth: 0 })
    return canonical(fromShortYaml(updated, providers).config) === canonical(config) ? updated : fresh
  } catch {
    return fresh
  }
}

/** Changes `node`, which says `before`, to say `after`. Returns what should stand in its place. */
function patch(document: Document, node: unknown, before: unknown, after: unknown): unknown {
  if (canonical(before) === canonical(after)) return node
  if (isMap(node) && isGroup(before) && isGroup(after)) {
    for (const key of Object.keys(before)) if (!(key in after)) node.delete(key)
    for (const [key, value] of Object.entries(after)) {
      if (canonical(before[key]) === canonical(value)) continue
      const child = node.get(key, true)
      node.set(key, child === undefined ? document.createNode(value) : patch(document, child, before[key], value))
    }
    return node
  }
  if (isSeq(node) && Array.isArray(before) && Array.isArray(after)) {
    const idOf = (item: unknown) => (isGroup(item) && 'id' in item ? item['id'] : canonical(item))
    const old = new Map(before.map((item: unknown, index) => [idOf(item), { item, node: node.items[index] }]))
    node.items = after.map((item: unknown) => {
      const known = old.get(idOf(item))
      return (known?.node === undefined ? document.createNode(item) : patch(document, known.node, known.item, item)) as Node
    })
    return node
  }
  if (isScalar(node) && !isGroup(after) && !Array.isArray(after)) {
    node.value = after
    return node
  }
  return document.createNode(after)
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

export const describeIssues = (error: z.ZodError) =>
  error.issues
    .slice(0, 5)
    .map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message))
    .join('\n')
