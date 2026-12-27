import { z } from 'zod'

export const ModelRef = z.strictObject({
  providerId: z.string().min(1, 'Choose a provider'),
  modelId: z.string().trim().min(1, 'Model is required').max(200),
})
export type ModelRef = z.infer<typeof ModelRef>

/**
 * How a bot uses more than one model.
 * - `fallback`: try the others in order when a model fails.
 * - `classifier`: a small model reads the task and picks the best fit from each model's `use`.
 * - `images`: use the first other model whenever the conversation contains a screenshot.
 */
export const Routing = z.strictObject({
  strategy: z.enum(['single', 'fallback', 'classifier', 'images']),
  others: z.array(z.strictObject({ ...ModelRef.shape, use: z.string().max(500).default('') })).max(5).default([]),
  /** What the main model is good for. Only the classifier reads it. */
  use: z.string().max(500).default(''),
  classifier: ModelRef.nullable().default(null),
})
export type Routing = z.infer<typeof Routing>
export const NO_ROUTING: Routing = { strategy: 'single', others: [], use: '', classifier: null }

/**
 * Changes the strategy and adds blank models for the user to fill in. Models the new strategy does not show are
 * kept for switching back, unless they are blank: those would stop the bot from being saved with nothing to see.
 */
export function withStrategy(routing: Routing, strategy: Routing['strategy'], providerId: string): Routing {
  const blank: ModelRef = { providerId, modelId: '' }
  const isFilled = (model: ModelRef) => model.modelId.trim() !== ''
  const filled = routing.others.filter(isFilled)
  const shown = routing.others.length > 0 ? routing.others : [{ ...blank, use: '' }]
  const others = { single: filled, images: (filled.length > 0 ? filled : shown).slice(0, 1), fallback: shown, classifier: shown }[strategy]
  const classifier = strategy === 'classifier' ? (routing.classifier ?? blank) : routing.classifier && isFilled(routing.classifier) ? routing.classifier : null
  return { ...routing, strategy, others, classifier }
}

/** What a provider says about a model. Null means it does not say. Prices are US dollars per million tokens. */
export const ModelInfo = z.object({
  id: z.string(),
  inputPrice: z.number().nonnegative().nullable(),
  outputPrice: z.number().nonnegative().nullable(),
  vision: z.boolean().nullable(),
  tools: z.boolean().nullable(),
  /** Tokens in one answer. */
  maxOutput: z.number().positive().nullable().default(null),
  /** Tokens in a whole conversation. */
  context: z.number().positive().nullable().default(null),
})
export type ModelInfo = z.infer<typeof ModelInfo>

export function costOf(usage: { inputTokens: number; outputTokens: number }, info: ModelInfo | null): number | null {
  if (!info || info.inputPrice === null || info.outputPrice === null) return null
  return (usage.inputTokens * info.inputPrice + usage.outputTokens * info.outputPrice) / 1_000_000
}

export const DEFAULT_ANSWER_TOKENS = 16_000

/**
 * The most tokens to ask for in one answer. Null sends no limit.
 * OpenRouter refuses a call if the balance could not pay for the longest possible answer, so it always gets one.
 * Others only get one if the user chose it, since some refuse the setting or have small models.
 */
export function answerLimit(chosen: number | null, baseUrl: string, info: ModelInfo | null): number | null {
  if (chosen !== null) return chosen
  if (!URL.canParse(baseUrl) || new URL(baseUrl).hostname !== 'openrouter.ai') return null
  return Math.min(DEFAULT_ANSWER_TOKENS, info?.maxOutput ?? Infinity)
}

const CONDENSE_TOKENS = 50_000

/**
 * How long a conversation may get before its older part is summed up. Every call sends all of it, so long ones are slow and dear.
 * `standing` is what every call includes anyway, which summing up cannot shorten.
 */
export const condenseLimit = (info: ModelInfo | null, standing = 0): number => Math.min(CONDENSE_TOKENS + standing, Math.floor((info?.context ?? Infinity) * 0.6))

export const formatCost = (usd: number) => (usd === 0 ? '$0' : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`)
