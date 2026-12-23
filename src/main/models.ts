import { z } from 'zod'

const ModelList = z.object({ data: z.array(z.object({ id: z.string() })) })

export async function fetchModels(baseUrl: string, apiKey: string | null): Promise<string[]> {
  const response = await fetch(`${baseUrl}/models`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`The provider answered ${response.status} ${response.statusText}`)
  const parsed = ModelList.safeParse(await response.json())
  if (!parsed.success) throw new Error('The provider did not return a model list. You can still type a model name.')
  return parsed.data.data.map((model) => model.id).sort()
}
