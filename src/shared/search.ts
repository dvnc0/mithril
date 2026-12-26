import { z } from 'zod'
import { BaseUrl } from './provider.ts'

export const SEARCH_SERVICES = { brave: 'Brave Search', tavily: 'Tavily', searxng: 'SearXNG (your own server)' } as const
export const SearchService = z.enum(['brave', 'tavily', 'searxng'])
export type SearchService = z.infer<typeof SearchService>

export const SearchInput = z
  .strictObject({
    service: SearchService,
    /** Only for SearXNG. */
    url: BaseUrl.nullable().default(null),
    /** Omitted: keep the stored one. */
    key: z.string().trim().min(8, 'That looks too short').max(1000).regex(/^[\x21-\x7e]+$/, 'Use a single line of ordinary characters').optional(),
  })
  .refine(({ service, url }) => service !== 'searxng' || url !== null, 'Enter the address of your SearXNG server')
export type SearchInput = z.infer<typeof SearchInput>

export type SearchSettings = { service: SearchService; url: string | null; hasKey: boolean }
