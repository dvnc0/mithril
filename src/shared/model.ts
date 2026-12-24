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
})
export type ModelInfo = z.infer<typeof ModelInfo>

export function costOf(usage: { inputTokens: number; outputTokens: number }, info: ModelInfo | null): number | null {
  if (!info || info.inputPrice === null || info.outputPrice === null) return null
  return (usage.inputTokens * info.inputPrice + usage.outputTokens * info.outputPrice) / 1_000_000
}

export const formatCost = (usd: number) => (usd === 0 ? '$0' : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`)
