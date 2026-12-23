import { z } from 'zod'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export const BaseUrl = z
  .string()
  .trim()
  .refine((value) => {
    const url = URL.parse(value)
    if (!url || url.username || url.password || url.search || url.hash) return false
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
  }, 'Use an https:// URL without credentials or a query (http:// is allowed for localhost only)')
  .transform((value) => value.replace(/\/+$/, ''))

export const ApiKey = z
  .string()
  .trim()
  .min(8, 'That key looks too short')
  .regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/, 'The key contains unexpected characters')

export const ProviderInput = z.strictObject({
  id: z.string().optional(),
  name: z.string().trim().min(1, 'Name is required').max(80),
  baseUrl: BaseUrl,
  api: z.enum(['chat', 'responses']),
  /** Omitted: keep the stored key. Null: remove it. */
  apiKey: ApiKey.nullable().optional(),
})
export type ProviderInput = z.input<typeof ProviderInput>

export type Provider = {
  id: string
  name: string
  baseUrl: string
  api: 'chat' | 'responses'
  hasKey: boolean
}

export const PROVIDER_PRESETS = [
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { label: 'Azure OpenAI', baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/v1' },
  { label: 'Fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1' },
  { label: 'Local (Ollama)', baseUrl: 'http://localhost:11434/v1' },
  { label: 'Custom', baseUrl: '' },
] as const
