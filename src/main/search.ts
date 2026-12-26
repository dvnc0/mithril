import { z } from 'zod'
import { errorMessage } from '../shared/errors.ts'
import { SearchService, type SearchInput, type SearchSettings } from '../shared/search.ts'
import type { Store } from './store.ts'

const MAX_RESULTS = 8
const MAX_TEXT = 600
const MAX_ANSWER_BYTES = 5_000_000

const Stored = z.object({ service: SearchService, url: z.string().nullable(), /** Encrypted, as base64. */ key: z.string().nullable() })
const Text = z.string().catch('')
const Results = z.array(z.object({ title: Text, url: z.string(), description: Text.optional(), content: Text.optional() }))

type Vault = { encrypt: (value: string) => Promise<Uint8Array>; decrypt: (value: Uint8Array) => Promise<string> }

/** Searches the web for bots. The key stays here, and a bot only gets titles, addresses and short texts. */
export class Search {
  constructor(private readonly store: Store, private readonly vault: Vault, private readonly request: typeof fetch = fetch) {}

  settings(): SearchSettings | null {
    const stored = this.stored()
    return stored && { service: stored.service, url: stored.url, hasKey: stored.key !== null }
  }

  async save(input: SearchInput | null): Promise<SearchSettings | null> {
    const before = this.stored()
    let stored: z.infer<typeof Stored> | null = null
    if (input) {
      const { service, url, key } = input
      // A key belongs to one service, and must not be sent to another.
      const kept = before?.service === service && before.url === (service === 'searxng' ? url : null) ? before.key : null
      stored = { service, url: service === 'searxng' ? url : null, key: key === undefined ? kept : Buffer.from(await this.vault.encrypt(key)).toString('base64') }
      if (service !== 'searxng' && stored.key === null) throw new Error('Enter an API key')
    }
    this.store.transaction(() => {
      this.store.setSetting('search', stored)
      this.store.append(null, {
        type: 'config.changed', entity: 'search', entityId: 'app', action: stored ? 'updated' : 'deleted', detail: stored && { service: stored.service, url: stored.url, hasKey: stored.key !== null },
      })
    })
    return this.settings()
  }

  async find(query: string): Promise<string> {
    const stored = this.stored()
    if (!stored) throw new Error('Web search is not set up')
    const key = stored.key === null ? null : await this.vault.decrypt(Buffer.from(stored.key, 'base64'))
    const { url, init, read } = requestFor(stored.service, stored.url, key, query)
    let answer: unknown
    try {
      const response = await this.request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) })
      if (!response.ok) throw new Error(`it answered ${response.status}${response.status === 401 || response.status === 403 ? ', so check the key' : ''}`)
      const text = await response.text()
      if (text.length > MAX_ANSWER_BYTES) throw new Error('its answer is too long')
      answer = JSON.parse(text)
    } catch (error) {
      const reason = errorMessage(error)
      throw new Error(`The search service did not help: ${key === null ? reason : reason.replaceAll(key, '[redacted]')}`)
    }
    const results = Results.safeParse(read(answer))
    if (!results.success) throw new Error('The search service gave an answer Mithril does not understand')
    if (results.data.length === 0) return 'Nothing was found.'
    return results.data.slice(0, MAX_RESULTS).map(({ title, url: address, description, content }, index) => `${index + 1}. ${plain(title)}\n${address}\n${plain(description ?? content ?? '').slice(0, MAX_TEXT)}`).join('\n\n')
  }

  private stored(): z.infer<typeof Stored> | null {
    return Stored.nullable().catch(null).parse(this.store.getSetting('search'))
  }
}

type Request = { url: string; init: RequestInit; read: (answer: unknown) => unknown }
const field = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined)

function requestFor(service: SearchService, base: string | null, key: string | null, query: string): Request {
  if (service === 'brave') {
    const url = `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(MAX_RESULTS) })}`
    return { url, init: { headers: { Accept: 'application/json', 'X-Subscription-Token': key ?? '' } }, read: (answer) => field(field(answer, 'web'), 'results') ?? [] }
  }
  if (service === 'tavily') {
    const body = JSON.stringify({ query, max_results: MAX_RESULTS })
    return { url: 'https://api.tavily.com/search', init: { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body }, read: (answer) => field(answer, 'results') }
  }
  const headers: Record<string, string> = key === null ? {} : { Authorization: `Bearer ${key}` }
  return { url: `${base}/search?${new URLSearchParams({ q: query, format: 'json' })}`, init: { headers }, read: (answer) => field(answer, 'results') }
}

/** Services mark the words they found with tags. */
const plain = (text: string) => text.replace(/<\/?(strong|b|em|mark)>/g, '').replace(/\s+/g, ' ').trim()
