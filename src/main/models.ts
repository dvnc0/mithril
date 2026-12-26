import { z } from 'zod'
import type { ModelInfo } from '../shared/model.ts'

// OpenRouter describes its models. Most other providers only list ids, so everything else is optional.
const Price = z.coerce.number().nonnegative().optional().catch(undefined)
const Size = z.number().positive().optional().catch(undefined)
const ModelList = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      pricing: z.object({ prompt: Price, completion: Price }).optional().catch(undefined),
      architecture: z.object({ input_modalities: z.array(z.string()) }).optional().catch(undefined),
      context_length: Size,
      top_provider: z.object({ max_completion_tokens: Size }).optional().catch(undefined),
      supported_parameters: z.array(z.string()).optional().catch(undefined),
    }),
  ),
})

/** An answer shares the context with the conversation, so a small model must keep room for both. */
function largestAnswer(max: number | undefined, context: number | undefined): number | null {
  const sizes = [max, context && Math.ceil(context / 2)].filter((size) => size !== undefined)
  return sizes.length > 0 ? Math.min(...sizes) : null
}

export async function fetchModels(baseUrl: string, apiKey: string | null): Promise<ModelInfo[]> {
  const response = await fetch(`${baseUrl}/models`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`The provider answered ${response.status} ${response.statusText}`)
  const parsed = ModelList.safeParse(await response.json())
  if (!parsed.success) throw new Error('The provider did not return a model list. You can still type a model name.')
  const perMillion = (price: number | undefined) => (price === undefined ? null : Number((price * 1_000_000).toFixed(6)))
  return parsed.data.data
    .map(({ id, pricing, architecture, supported_parameters: parameters, context_length: context, top_provider: provider }) => ({
      id,
      inputPrice: perMillion(pricing?.prompt),
      outputPrice: perMillion(pricing?.completion),
      vision: architecture ? architecture.input_modalities.includes('image') : null,
      tools: parameters ? parameters.includes('tools') : null,
      maxOutput: largestAnswer(provider?.max_completion_tokens, context),
      context: context ?? null,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}
