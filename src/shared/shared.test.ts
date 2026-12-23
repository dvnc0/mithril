import { expect, test } from 'vitest'
import { BoundedOutput } from '../sandbox/output.ts'
import { BotConfig, defaultBot } from './bot.ts'
import { ApiKey, BaseUrl } from './provider.ts'
import { SecretName, SecretValue } from './secret.ts'

test.each(['https://api.example.com/v1', 'http://localhost:11434/v1', 'http://127.0.0.1:1/v1'])('accepts %s', (url) => {
  expect(BaseUrl.parse(`${url}/`)).toBe(url)
})

test.each(['http://api.example.com/v1', 'https://user:pw@example.com', 'file:///etc/passwd', 'nope', 'http://localhost.evil.com'])(
  'rejects %s',
  (url) => expect(BaseUrl.safeParse(url).success).toBe(false),
)

test('keys that would break redaction are rejected', () => {
  expect(ApiKey.safeParse('abc"defghi').success).toBe(false)
  expect(ApiKey.safeParse('abc\\defghi').success).toBe(false)
  expect(ApiKey.safeParse('short').success).toBe(false)
})

test('bot configs reject unknown fields and out-of-range limits', () => {
  const valid = { ...defaultBot('p'), name: 'Bot', model: { providerId: 'p', modelId: 'm' } }
  expect(BotConfig.safeParse(valid).success).toBe(true)
  expect(BotConfig.safeParse({ ...valid, privileged: true }).success).toBe(false)
  expect(BotConfig.safeParse({ ...valid, sandbox: { memoryMb: 1, cpus: 1 } }).success).toBe(false)
})

test('bots saved before access settings existed get the cautious defaults', () => {
  const { schemaVersion, kind, instructions, sandbox, limits } = defaultBot('p')
  const old = { schemaVersion, kind, instructions, sandbox, limits, name: 'Bot', model: { providerId: 'p', modelId: 'm' } }
  expect(BotConfig.parse(old)).toMatchObject({ network: { allow: [] }, secrets: [], policy: { 'network.newDomain': 'ask' } })
})

test('secret names cannot override system settings', () => {
  for (const name of ['PATH', 'LD_PRELOAD', 'HTTPS_PROXY', 'NODE_OPTIONS', 'BASH_ENV', 'SSL_CERT_FILE', 'lower', 'A']) {
    expect(SecretName.safeParse(name).success, name).toBe(false)
  }
  for (const name of ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'STRIPE']) expect(SecretName.safeParse(name).success, name).toBe(true)
  expect(SecretValue.safeParse('two\r\nlines here').success).toBe(false)
})

test('long output keeps its start and end', () => {
  const output = new BoundedOutput(4)
  for (const text of ['ab', 'cdef', 'ghijkl', 'mn']) output.append(text)
  expect(output.toString()).toBe('abcd\n[... 6 characters omitted ...]\nklmn')
  const short = new BoundedOutput(4)
  short.append('abcdef')
  expect(short.toString()).toBe('abcdef')
})
