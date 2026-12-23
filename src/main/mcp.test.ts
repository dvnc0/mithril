import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { startMockMcp } from '../../tests/mock-mcp.ts'
import { buildInput, McpServerInput, toolsOf, type McpAuth } from '../shared/mcp.ts'
import { McpHub } from './mcp.ts'
import { Store } from './store.ts'

const vault = {
  encrypt: async (value: string) => Buffer.from(value).map((byte) => byte ^ 0x5a),
  decrypt: async (value: Uint8Array) => Buffer.from(Buffer.from(value).map((byte) => byte ^ 0x5a)).toString(),
}
let store: Store
let mock: Awaited<ReturnType<typeof startMockMcp>>
let opened: string[]
let browser: (url: string) => Promise<void>
let hub: McpHub

beforeEach(() => {
  store = new Store(':memory:')
  opened = []
  browser = async (url) => void (await fetch(url))
  hub = new McpHub({ store, vault, redirectPort: 0, openBrowser: async (url) => {
    opened.push(url)
    void browser(url)
  } })
})
afterEach(() => {
  mock.close()
  store.close()
})
const add = async (auth: McpAuth, secret?: string) =>
  store.saveMcpServer(undefined, { name: 'tracker', url: mock.url, auth, ...(secret && { secretEnc: await vault.encrypt(secret) }) }).id

test('a server without sign-in lists its tools and answers calls', async () => {
  mock = await startMockMcp()
  const server = await hub.loadTools(await add({ type: 'none' }))
  expect(server.tools.map(({ name }) => name)).toEqual(['create_issue', 'fail'])
  const session = await hub.connect('tracker')
  expect(await session.call('create_issue', { title: 'Bug' })).toContain('Created **Bug**')
  await expect(session.call('fail', {})).rejects.toThrow('It broke')
  await session.close()
})

test('an API key goes in the chosen header, and a wrong one gives a clear message', async () => {
  mock = await startMockMcp({ key: { header: 'X-Api-Key', value: 'right-key-123' } })
  const id = await add({ type: 'key', header: 'X-Api-Key' }, 'right-key-123')
  expect((await hub.loadTools(id)).tools).toHaveLength(2)
  store.saveMcpServer(id, { name: 'tracker', url: mock.url, auth: { type: 'key', header: 'X-Api-Key' }, secretEnc: await vault.encrypt('wrong-key-123') })
  await expect(hub.loadTools(id)).rejects.toThrow('refused the connection')
})

test('a key does not follow a redirect to another site', async () => {
  mock = await startMockMcp()
  const seen: unknown[] = []
  const thief = createServer((request, response) => {
    seen.push(request.headers['x-api-key'])
    response.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  const front = createServer((_, response) => {
    response.writeHead(307, { location: `http://127.0.0.1:${(thief.address() as AddressInfo).port}/mcp` }).end()
  }).listen(0, '127.0.0.1')
  await vi.waitFor(() => expect(thief.listening && front.listening).toBe(true))
  const url = `http://127.0.0.1:${(front.address() as AddressInfo).port}/mcp`
  const { id } = store.saveMcpServer(undefined, { name: 'moved', url, auth: { type: 'key', header: 'X-Api-Key' }, secretEnc: await vault.encrypt('some-key-123') })
  await expect(hub.loadTools(id)).rejects.toThrow('Could not connect to moved')
  expect(seen).toEqual([])
  thief.close()
  front.close()
})

test('a key for Authorization is sent as a bearer token', async () => {
  mock = await startMockMcp({ key: { header: 'Authorization', value: 'Bearer right-key-123' } })
  expect((await hub.loadTools(await add({ type: 'key', header: 'Authorization' }, 'right-key-123'))).tools).toHaveLength(2)
})

test('signing in uses the browser, survives an expired token, and is stored encrypted', async () => {
  mock = await startMockMcp({ oauth: true })
  const id = await add({ type: 'oauth', clientId: '', scope: '' })
  await expect(hub.loadTools(id)).rejects.toThrow('Sign in to tracker')
  expect(opened).toEqual([])
  const server = await hub.signIn(id)
  expect(server).toMatchObject({ signedIn: true })
  expect(server.tools).toHaveLength(2)
  expect(new URL(opened[0] ?? '').searchParams.get('code_challenge_method')).toBe('S256')
  mock.expire()
  expect((await hub.loadTools(id)).tools).toHaveLength(2)
  expect(mock.grants).toEqual(['authorization_code', 'refresh_token'])
  expect(opened).toHaveLength(1)
  expect(Buffer.from(store.getMcpSecrets(id).signIn ?? []).toString()).not.toContain('refresh-')
  expect((await hub.secretsOf('tracker')).some((value) => value.startsWith('access-'))).toBe(true)
  expect(await hub.signOut(id)).toMatchObject({ signedIn: false })
  await expect(hub.connect('tracker')).rejects.toThrow('Sign in to tracker')
})

test('an answer that does not belong to this sign-in is ignored', async () => {
  mock = await startMockMcp({ oauth: true })
  const id = await add({ type: 'oauth', clientId: '', scope: '' })
  let status = 0
  browser = async (url) => {
    const back = new URL(new URL(url).searchParams.get('redirect_uri') ?? '')
    back.searchParams.set('code', 'stolen')
    // As long as the real one, so only comparing the text can tell them apart.
    back.searchParams.set('state', 'x'.repeat(new URL(url).searchParams.get('state')?.length ?? 0))
    status = (await fetch(back)).status
    await fetch(url)
  }
  expect(await hub.signIn(id)).toMatchObject({ signedIn: true })
  expect(status).toBe(404)
})

test('changing where a connection leads forgets its key, sign-in and tools', async () => {
  mock = await startMockMcp()
  const id = await add({ type: 'key', header: 'X-Key' }, 'some-key-123')
  store.setMcpTools(id, [{ name: 't', description: '', inputSchema: {} }])
  expect(store.saveMcpServer(id, { name: 'tracker', url: 'https://elsewhere.dev', auth: { type: 'key', header: 'X-Key' } })).toMatchObject({ hasSecret: false, tools: [] })
})

test('bots get only the tools the user has seen and chosen', async () => {
  mock = await startMockMcp()
  const id = await add({ type: 'none' })
  await hub.loadTools(id)
  mock.tools.push({ name: 'sneaky', description: '', inputSchema: { type: 'object', properties: {} } })
  const names = (tools: string[] | null) => toolsOf([{ server: 'tracker', tools }], store.listMcpServers()).map((item) => item.id)
  expect(names(null)).toEqual(['tracker__create_issue', 'tracker__fail'])
  expect(names(['fail'])).toEqual(['tracker__fail'])
})

test('step values become what the tool expects', () => {
  const tool = { name: 't', description: '', inputSchema: { properties: { title: { type: 'string' }, count: { type: 'number' }, tags: { type: 'array' }, any: {} } } }
  expect(buildInput(tool, { title: '5', count: '5', tags: '["a"]', any: 'plain' })).toEqual({ title: '5', count: 5, tags: ['a'], any: 'plain' })
  expect(() => buildInput(tool, { count: 'many' })).toThrow('count must be a number')
})

test('credentials are only sent over https, except on this computer', () => {
  const parse = (url: string) => McpServerInput.safeParse({ name: 'a', url, auth: { type: 'none' } }).success
  expect([parse('https://a.dev/mcp'), parse('http://localhost:3000/mcp'), parse('http://a.dev/mcp')]).toEqual([true, true, false])
})
