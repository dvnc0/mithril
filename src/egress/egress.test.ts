import { mkdtempSync, readFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, test } from 'vitest'
import { startUpstream } from '../../tests/upstream.ts'
import { normalizeHost, HostPattern, matchesHost } from '../shared/hosts.ts'
import { BlockedAddressError, dialPublic, isPublicAddress } from './addresses.ts'
import { EgressProxy, type EgressPolicy, type EgressRequest, type Verdict } from './proxy.ts'
import { RedactStream, withPlaceholders } from './secrets.ts'

const VALUE = 'real-secret-value-42'
const API = 'api.bound.dev'
const OTHER = 'other.site.dev'

let cleanup: (() => Promise<void>) | null = null
afterEach(async () => {
  await cleanup?.()
  cleanup = null
})

async function setup(
  overrides: Partial<EgressPolicy> = {},
  handle = (request: IncomingMessage, response: ServerResponse) => void response.end(JSON.stringify(request.headers)),
) {
  const upstream = await startUpstream([API, OTHER], handle)
  const [api, second] = withPlaceholders([
    { name: 'API_TOKEN', hosts: [API], value: VALUE },
    { name: 'OTHER_TOKEN', hosts: ['elsewhere.dev'], value: 'second-secret-value' },
  ])
  if (!api || !second) throw new Error('unreachable')
  const log: (EgressRequest & { verdict: Verdict })[] = []
  const used: string[] = []
  const dir = mkdtempSync(join(tmpdir(), 'mithril-egress-'))
  const proxy = await EgressProxy.start({
    dir,
    secrets: [api, second],
    dial: upstream.dial,
    upstreamCa: upstream.ca,
    policy: {
      network: () => ({ allow: true }),
      secret: () => ({ allow: true }),
      logRequest: (request, verdict) => void log.push({ ...request, verdict }),
      logSecret: (name, host) => void used.push(`${name}@${host}`),
      ...overrides,
    },
  })
  const ca = [readFileSync(join(dir, 'ca.pem'), 'utf8'), upstream.ca]
  cleanup = async () => {
    await proxy.close()
    upstream.close()
  }
  return { ...upstream, log, used, api, second, ca, socketPath: join(dir, 'egress.sock') }
}

type Reply = { status: number; body: string; headers: IncomingMessage['headers'] }

const read = (response: IncomingMessage) =>
  new Promise<Reply>((resolve, reject) => {
    let body = ''
    response.on('data', (chunk) => (body += chunk))
    response.on('end', () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }))
    response.on('error', reject)
  })

/** Sends an https request the way curl does: CONNECT, then TLS inside the tunnel. */
async function https(
  env: { socketPath: string; ca: string[] }, host: string, path = '/', headers: Record<string, string> = {}, port = 443,
): Promise<Reply> {
  const tunnel = await new Promise<{ response: IncomingMessage; socket: Socket }>((resolve, reject) => {
    const connect = httpRequest({ socketPath: env.socketPath, method: 'CONNECT', path: `${host}:${port}` })
    connect.on('connect', (response, socket) => resolve({ response, socket }))
    connect.on('error', reject)
    connect.end()
  })
  if (tunnel.response.statusCode !== 200) {
    tunnel.socket.destroy()
    return { status: tunnel.response.statusCode ?? 0, body: '', headers: {} }
  }
  const secure = tlsConnect({ socket: tunnel.socket, servername: host, ca: env.ca })
  return new Promise((resolve, reject) => {
    secure.on('error', reject)
    const request = httpRequest({ createConnection: () => secure, path, headers: { host, ...headers } })
    request.on('response', (response) => void read(response).then(resolve, reject))
    request.on('error', reject)
    request.end()
  })
}

const plainHttp = (socketPath: string, url: string, headers: Record<string, string> = {}) =>
  new Promise<Reply>((resolve, reject) => {
    const request = httpRequest({ socketPath, path: url, headers: { host: new URL(url).host, ...headers } })
    request.on('response', (response) => void read(response).then(resolve, reject))
    request.on('error', reject)
    request.end()
  })

describe('secret injection', () => {
  test('the bound site receives the real value and the bot does not get it back', async () => {
    let received: string | undefined
    const env = await setup({}, (request, response) => {
      received = request.headers.authorization
      response.setHeader('x-echo', String(received)).end(`you sent ${received}`)
    })
    const reply = await https(env, API, '/v1/me?page=2', { authorization: `Bearer ${env.api.placeholder}` })
    expect(received).toBe(`Bearer ${VALUE}`)
    expect(reply.body).toBe(`you sent Bearer ${'*'.repeat(VALUE.length)}`)
    expect(JSON.stringify(reply.headers)).not.toContain(VALUE)
    expect(env.used).toEqual([`API_TOKEN@${API}`])
    expect(env.log).toMatchObject([{ host: API, method: 'GET', path: '/v1/me', verdict: { allow: true } }])
  })

  test('works inside Basic auth, and hides the encoded form too', async () => {
    let received = ''
    const env = await setup({}, (request, response) => {
      received = request.headers.authorization ?? ''
      response.end(received)
    })
    const basic = Buffer.from(`user:${env.api.placeholder}`).toString('base64')
    const reply = await https(env, API, '/', { authorization: `Basic ${basic}` })
    expect(Buffer.from(received.slice(6), 'base64').toString()).toBe(`user:${VALUE}`)
    expect(reply.body).toMatch(/^Basic \*+$/)
  })

  test('compressed responses are still scanned', async () => {
    const env = await setup({}, (_request, response) => {
      response.setHeader('content-encoding', 'gzip').end(gzipSync(`value=${VALUE}`))
    })
    expect((await https(env, API)).body).toBe(`value=${'*'.repeat(VALUE.length)}`)
  })

  test('a site cannot receive a secret bound to another site', async () => {
    const env = await setup()
    const reply = await https(env, API, '/', { authorization: env.second.placeholder })
    expect(reply).toMatchObject({ status: 403, body: expect.stringContaining('OTHER_TOKEN may not be sent') })
    expect(env.dialed).toEqual([])
    expect(env.log.at(-1)?.verdict.allow).toBe(false)
  })

  test('an unbound site receives only the useless placeholder', async () => {
    const env = await setup()
    const reply = await https(env, OTHER, '/', { authorization: env.api.placeholder })
    expect(JSON.parse(reply.body)).toMatchObject({ authorization: env.api.placeholder })
    expect(env.used).toEqual([])
  })

  test('refuses placeholders in the address, over http, and when policy says no', async () => {
    const env = await setup({ secret: () => ({ allow: false, reason: 'needs approval', undecided: true }) })
    expect((await https(env, API, `/?key=${env.api.placeholder}`)).status).toBe(403)
    expect((await plainHttp(env.socketPath, `http://${API}/`, { authorization: env.api.placeholder })).status).toBe(403)
    expect((await https(env, API, '/', { authorization: env.api.placeholder })).body).toContain('needs approval')
    // The log tells a refusal from a question the user has not answered.
    expect(env.log.at(-1)?.verdict).toEqual({ allow: false, reason: 'needs approval', undecided: true })
    expect(env.log[0]?.verdict).not.toHaveProperty('undecided')
    expect(env.dialed).toEqual([])
    expect(env.used).toEqual([])
    expect(JSON.stringify(env.log)).not.toContain(env.api.placeholder)
  })
})

test('an approved secret is still never sent over plain http', async () => {
  const env = await setup()
  const reply = await plainHttp(env.socketPath, `http://${API}/`, { authorization: env.api.placeholder })
  expect(reply).toMatchObject({ status: 403, body: expect.stringContaining('only sent over https') })
  expect(env.dialed).toEqual([])
})

test('a public name that resolves to a private address is refused, even alongside a public one', async () => {
  const at = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: 4 }))
  await expect(dialPublic('rebind.dev', 443, at('127.0.0.1'))).rejects.toThrow(BlockedAddressError)
  await expect(dialPublic('rebind.dev', 443, at('1.1.1.1', '192.168.1.1'))).rejects.toThrow(BlockedAddressError)
  await expect(dialPublic('nowhere.dev', 443, at())).rejects.toThrow(BlockedAddressError)
})

describe('network policy', () => {
  test('browser traffic is marked, so pages do not cause a flood of questions', async () => {
    const quiet: boolean[] = []
    const logged: boolean[] = []
    const env = await setup({
      network: (_host, isQuiet) => {
        quiet.push(isQuiet)
        return { allow: false, reason: 'no' }
      },
      logRequest: (_request, _verdict, isQuiet) => void logged.push(isQuiet),
    })
    const browser = { ...env, socketPath: env.socketPath.replace('egress.sock', 'browser.sock') }
    await https(env, OTHER)
    expect(quiet).toEqual([false])
    await https(browser, OTHER)
    await https(browser, API)
    await plainHttp(browser.socketPath, `http://${OTHER}/`)
    expect(quiet.slice(1).every(Boolean)).toBe(true)
    expect(logged).toEqual([false, true, true, true])
    expect(env.dialed).toEqual([])
  })

  test('a refused site is never contacted, by either protocol', async () => {
    const env = await setup({ network: () => ({ allow: false, reason: 'not listed' }) })
    expect((await https(env, OTHER)).status).toBe(403)
    expect((await https(env, API)).status).toBe(403)
    expect((await plainHttp(env.socketPath, `http://${OTHER}/`)).body).toContain('not listed')
    expect(env.dialed).toEqual([])
    expect(env.log.map(({ verdict }) => verdict.allow)).toEqual([false, false, false])
  })

  test('nothing is sent when the request cannot be logged', async () => {
    const env = await setup({
      logRequest: () => {
        throw new Error('disk full')
      },
    })
    expect((await https(env, OTHER)).status).toBe(502)
    expect((await https(env, API)).status).toBe(502)
    expect(env.dialed).toEqual([])
  })

  test('IP addresses, unusual ports, and mismatched Host headers are refused', async () => {
    const env = await setup()
    for (const host of ['127.0.0.1', '169.254.169.254', '2130706433', '0x7f.1', '127.1', 'localhost']) {
      expect((await https(env, host)).status, host).toBe(403)
    }
    expect((await https(env, OTHER, '/', {}, 22)).status).toBe(403)
    expect((await https(env, API, '/', { host: OTHER })).status).toBe(403)
    expect(env.dialed).toEqual([])
  })
})

test.each([
  '127.0.0.1', '10.1.2.3', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
  '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '2002:7f00:1::', '2001::1',
])('%s is not public', (address) => expect(isPublicAddress(address)).toBe(false))

test.each(['1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'])('%s is public', (address) => {
  expect(isPublicAddress(address)).toBe(true)
})

test('host patterns match whole names only', () => {
  expect(normalizeHost('Example.COM.')).toBe('example.com')
  for (const bad of ['localhost', '1.2.3.4', 'a..b', 'x.com/path', 'x.com:80', '*.com.', '']) expect(normalizeHost(bad), bad).toBeNull()
  expect(HostPattern.parse('*.Example.com')).toBe('*.example.com')
  expect(HostPattern.safeParse('https://example.com').success).toBe(false)
  expect(matchesHost('*.example.com', 'a.b.example.com')).toBe(true)
  expect(matchesHost('*.example.com', 'example.com')).toBe(false)
  expect(matchesHost('*.example.com', 'evilexample.com')).toBe(false)
  expect(matchesHost('example.com', 'example.com.evil.dev')).toBe(false)
})

test('redaction catches a value split at any point, without delaying other text', async () => {
  const text = Buffer.from(`before ${VALUE} after ${VALUE}`)
  const expected = text.toString().replaceAll(VALUE, '*'.repeat(VALUE.length))
  for (let split = 0; split <= text.length; split += 1) {
    const stream = new RedactStream([VALUE])
    stream.write(text.subarray(0, split))
    stream.end(text.subarray(split))
    expect(Buffer.concat(await stream.toArray()).toString()).toBe(expected)
  }
  const live = new RedactStream([VALUE])
  live.write('data: hello\n\n')
  expect(String(live.read())).toBe('data: hello\n\n')
})
