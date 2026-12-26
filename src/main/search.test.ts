import { afterEach, beforeEach, expect, test } from 'vitest'
import { SearchInput } from '../shared/search.ts'
import { Search } from './search.ts'
import { Store } from './store.ts'

const KEY = 'canary-search-key'
let store: Store
let asked: { url: string; init: RequestInit | undefined }[]
let reply: () => Response
let search: Search

beforeEach(() => {
  store = new Store(':memory:')
  asked = []
  const vault = { encrypt: async (text: string) => Buffer.from(text).reverse(), decrypt: async (data: Uint8Array) => Buffer.from(data).reverse().toString() }
  search = new Search(store, vault, async (url, init) => {
    asked.push({ url: String(url), init })
    return reply()
  })
})
afterEach(() => store.close())
const set = (input: object) => search.save(SearchInput.parse(input))
const HIT = { title: 'An <strong>owl</strong>', url: 'https://owl.dev', description: 'About\nowls', content: 'About owls' }

test('each service gets its key its own way, and the bot gets short results', async () => {
  reply = () => Response.json({ web: { results: [HIT] }, results: [HIT] })
  await set({ service: 'brave', key: KEY })
  expect(await search.find('a & b')).toBe('1. An owl\nhttps://owl.dev\nAbout owls')
  expect(asked[0]?.url).toContain('q=a+%26+b')
  expect(asked[0]?.init?.headers).toMatchObject({ 'X-Subscription-Token': KEY })
  await set({ service: 'tavily', key: KEY })
  await search.find('owl')
  expect(asked[1]?.init?.headers).toMatchObject({ Authorization: `Bearer ${KEY}` })
  await set({ service: 'searxng', url: 'http://localhost:8080' })
  await search.find('owl')
  expect(asked[2]?.url).toBe('http://localhost:8080/search?q=owl&format=json')
  expect(JSON.stringify(asked[2])).not.toContain(KEY)
})

test('a key is stored encrypted, kept when left out, and never given to another service', async () => {
  expect(await set({ service: 'brave', key: KEY })).toEqual({ service: 'brave', url: null, hasKey: true })
  expect(await set({ service: 'brave' })).toMatchObject({ hasKey: true })
  await expect(set({ service: 'tavily' })).rejects.toThrow(/API key/)
  expect(JSON.stringify(store.getSetting('search'))).not.toContain(KEY)
  await set({ service: 'searxng', url: 'https://one.dev', key: KEY })
  expect(await set({ service: 'searxng', url: 'https://two.dev' })).toMatchObject({ hasKey: false })
  expect(await search.save(null)).toBeNull()
  await expect(search.find('x')).rejects.toThrow(/not set up/)
})

test('failures are explained without the key', async () => {
  await set({ service: 'brave', key: KEY })
  reply = () => new Response('no', { status: 401 })
  await expect(search.find('x')).rejects.toThrow(/401, so check the key/)
  reply = () => {
    throw new Error(`cannot use ${KEY}`)
  }
  await expect(search.find('x')).rejects.toThrow(/\[redacted\]/)
  reply = () => Response.json({})
  expect(await search.find('x')).toBe('Nothing was found.')
})
