import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { startControl } from '../main/control.ts'
import { createDispatch, type Handlers } from '../main/dispatch.ts'
import { ideaHandlers } from '../main/ideas.ts'
import { RunReports } from '../main/reports.ts'
import { Store } from '../main/store.ts'
import { decode, encode, isControlChannel, isRead } from '../shared/control.ts'
import { readArguments } from './arguments.ts'
import { OPERATIONS } from './operations.ts'

const CLI = join(import.meta.dirname, 'index.ts')
const VALUE = 'canary-value-123'

let dir: string
let store: Store
let reports: RunReports
let control: { close: () => void }
let changes: number
let secretValue: string | undefined

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-cli-'))
  store = new Store(':memory:')
  reports = new RunReports(store)
  changes = 0
  secretValue = undefined
  store.saveProvider(undefined, { name: 'Mock', baseUrl: 'https://x.test', api: 'chat', keyEnc: null })
  const handlers: Partial<Handlers> = {
    'bots:list': () => store.listBots(),
    'workspaces:list': () => store.listWorkspaces(),
    'bots:save': ({ id, workspaceId, config }) => store.saveBot(id, config, { ...(workspaceId && { workspaceId }) }),
    'bots:delete': (id) => (store.deleteBot(id), null),
    'providers:list': () => store.listProviders(),
    'runs:list': (query) => store.listRuns(query),
    'runs:report': ({ runId, waitSec }) => reports.report(runId, waitSec),
    'approvals:pending': () => store.pendingApprovals(),
    'approvals:decide': ({ id, approved }, source) => {
      const approval = store.getApproval(id)
      if (!approval) throw new Error('missing')
      store.setApprovalStatus(id, approved ? 'approved' : 'denied')
      store.append(approval.runId, { type: 'approval.decided', approvalId: id, subject: approval.subject, approved, answer: null, by: source })
      return null
    },
    'secrets:list': () => store.listSecrets(),
    'secrets:save': ({ name, hosts, value }) => {
      secretValue = value
      return store.saveSecret(undefined, { name, hosts, valueEnc: new Uint8Array([1]) })
    },
    'blobs:image': () => new Uint8Array([255, 216, 255]),
    ...ideaHandlers({ store, check: async () => {}, changed: async () => {} }),
  }
  control = await startControl({ dataDir: dir, dispatch: createDispatch(handlers as Handlers), store, onRecord: () => {}, onChanged: () => (changes += 1) })
})
afterEach(() => {
  control.close()
  store.close()
  rmSync(dir, { recursive: true })
})

const cli = (args: string[], stdin = '') =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, MITHRIL_DATA_DIR: dir } }, (error, out, err) =>
      resolve({ code: error ? Number(error.code) : 0, out, err }),
    )
    child.stdin?.end(stdin)
  })
const actions = () => {
  const events: { source: string; action: string; target: string | null }[] = []
  for (const runId of [null, ...store.listRuns().map(({ id }) => id)]) for (const { event } of eventsOf(runId)) if (event.type === 'control.used') events.push(event)
  return events
}
const eventsOf = (runId: string | null) => (runId === null ? [] : store.runEvents(runId))

const BOT = 'name: Git helper\nmodel: { provider: Mock, modelId: m }\ninstructions: Be brief\ncommands: { only: [git] }\n'

test('only this user can open the socket, and it goes away with the app', () => {
  expect(statSync(join(dir, 'control.sock')).mode & 0o777).toBe(0o600)
  control.close()
  expect(existsSync(join(dir, 'control.sock'))).toBe(false)
})

test('creates a bot from short YAML, shows it, replaces it, and deletes it when told to', async () => {
  const file = join(dir, 'bot.yaml')
  writeFileSync(file, BOT)
  expect(await cli(['bot', 'save', file])).toMatchObject({ code: 0, out: expect.stringContaining('Created') })
  expect(store.listBots()[0]?.config).toMatchObject({ name: 'Git helper', kind: 'agent', commands: { only: ['git'], never: [] }, policy: { computer: 'deny' } })
  const shown = await cli(['bot', 'get', 'git helper'])
  expect(shown.out).toContain('provider: Mock')
  writeFileSync(file, shown.out.replace('Be brief', 'Be thorough'))
  expect((await cli(['bot', 'save', file, '--bot', 'Git helper'])).out).toContain('Saved')
  expect(store.listBots()).toHaveLength(1)
  expect(store.listBots()[0]?.config.instructions).toBe('Be thorough')
  expect(changes).toBe(2)

  expect(await cli(['bot', 'delete', 'Git helper'])).toMatchObject({ code: 1, err: expect.stringContaining('--yes') })
  expect(store.listBots()).toHaveLength(1)
  expect((await cli(['bot', 'delete', 'Git helper', '--yes'])).code).toBe(0)
  expect(store.listBots()).toHaveLength(0)
})

test('mistakes are explained', async () => {
  const [unknown, noBot, badProvider, badFlag] = await Promise.all([
    cli(['bot', 'fly']), cli(['bot', 'get', 'Nobody']),
    cli(['bot', 'save', '--yaml', BOT.replace('Mock', 'Other')]), cli(['bot', 'list', '--colour', 'red']),
  ])
  expect(unknown).toMatchObject({ code: 1, err: expect.stringContaining('There is no command “bot fly”') })
  expect(noBot).toMatchObject({ code: 1, err: expect.stringContaining('There is no bot called Nobody') })
  expect(badProvider.err).toContain('There is no provider called “Other”. There are: Mock')
  expect(badFlag.err).toContain('Unknown option --colour')
  control.close()
  expect((await cli(['bot', 'list'])).err).toContain('Mithril is not running')
})

test('a secret is piped in, and never logged', async () => {
  const appended: string[] = []
  const append = store.append.bind(store)
  store.append = (runId, event) => (appended.push(JSON.stringify(event)), append(runId, event))
  expect((await cli(['secret', 'save', 'API_TOKEN', '--hosts', 'a.dev', '--hosts', 'b.dev', '--value-file', '-'], `${VALUE}\n`)).code).toBe(0)
  expect(secretValue).toBe(VALUE)
  expect(store.listSecrets()).toMatchObject([{ name: 'API_TOKEN', hosts: ['a.dev', 'b.dev'] }])
  expect(appended.some((event) => event.includes('control.used'))).toBe(true)
  expect(appended.join()).not.toContain(VALUE)
})

test('waiting for a run ends when it needs a decision, which is logged with who made it', async () => {
  await cli(['bot', 'save', '--yaml', BOT])
  const [bot] = store.listBots()
  if (!bot) throw new Error('No bot')
  const run = store.createRun(bot, 'task')
  const waiting = cli(['run', 'wait', run.id, '--wait-sec', '20', '--json'])
  await new Promise((resolve) => setTimeout(resolve, 600))
  const approval = store.createApproval(run.id, { kind: 'network', host: 'example.com' })
  reports.changed()
  const report = JSON.parse((await waiting).out) as { needsDecision: { approval: string }[] }
  expect(report.needsDecision[0]?.approval).toBe(approval.id)
  expect((await cli(['approval', 'decide', approval.id, 'approve'])).code).toBe(0)
  expect(eventsOf(run.id).map(({ event }) => event)).toMatchObject([
    { type: 'control.used', source: 'cli', action: 'approvals:decide', target: approval.id }, { type: 'approval.decided', by: 'cli', approved: true },
  ])
  store.finishRun(run.id, 'completed', null)
  reports.changed()
  expect((await cli(['run', 'show', run.id])).out).toContain('status: completed')
})

test('an MCP client can list the tools, use them, and see errors and pictures', async () => {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...(process.env as Record<string, string>), MITHRIL_DATA_DIR: dir } }))
  try {
    expect(client.getInstructions()).toContain('bot_guide')
    const { tools } = await client.listTools()
    expect(tools.map(({ name }) => name)).toEqual(OPERATIONS.map(({ name }) => name.replaceAll(/[ -]/g, '_')))
    expect(tools.find(({ name }) => name === 'bot_delete')?.annotations).toMatchObject({ destructiveHint: true })
    const use = (name: string, args = {}) => client.callTool({ name, arguments: args })
    expect(await use('bot_save', { yaml: BOT })).not.toHaveProperty('isError', true)
    expect(JSON.stringify(await use('bot_list'))).toContain('Git helper')
    expect(JSON.stringify(await use('bot_guide'))).toContain('Workflow steps')
    expect(await use('bot_get', { bot: 'Nobody' })).toMatchObject({ isError: true })
    expect(await use('bot_get', { wrong: 1 })).toMatchObject({ isError: true })
    expect(await use('secret_save', { name: 'API_TOKEN', valueFile: '-' })).toMatchObject({ isError: true })
    expect(await use('run_picture', { hash: 'a'.repeat(64) })).toMatchObject({ content: [{ type: 'text' }, { type: 'image', data: '/9j/', mimeType: 'image/jpeg' }] })
  } finally {
    await client.close()
  }
})

test('window-only requests and unknown clients are refused', async () => {
  const { request } = await import('node:http')
  const post = (path: string, client: string) =>
    new Promise<string>((resolve, reject) => {
      const sent = request({ socketPath: join(dir, 'control.sock'), method: 'POST', path, headers: { 'x-mithril-client': client } }, (response) => {
        let text = ''
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () => resolve(text))
      })
      sent.on('error', reject)
      sent.end('null')
    })
  expect(await post('/system:openLink', 'cli')).toContain('Unknown request')
  expect(await post('/toString', 'cli')).toContain('Unknown request')
  // Nobody can pass as the user in the window.
  expect(await post('/bots:list', 'user')).toContain('Unknown client')
  expect(await post('/bots:list', 'cli')).toContain('"ok":true')
  expect(actions()).toEqual([])
})

test('file contents survive the trip', () => {
  const data = { name: 'x', data: Buffer.from([0, 255, 10]) }
  expect(decode(encode(data))).toEqual({ name: 'x', data: new Uint8Array([0, 255, 10]) })
})

test('command-line words become typed input', () => {
  const operation = OPERATIONS.find(({ name }) => name === 'run start')
  if (!operation) throw new Error('missing')
  expect(readArguments(operation, ['Bot', '--files', 'a', '--files=b', '--wait-sec', '5', '--', '--task'])).toEqual({ bot: 'Bot', task: '--task', files: ['a', 'b'], waitSec: 5 })
  expect(() => readArguments(operation, ['Bot', 'two', 'words'])).toThrow('quotes')
  expect(() => readArguments(operation, ['Bot', '--wait-sec', 'soon'])).toThrow(/waitSec/)
  expect(() => readArguments(operation, [])).toThrow(/bot/)
})

test('the guide describes every kind of step and the command rules', async () => {
  const { out } = await cli(['bot', 'guide'])
  for (const word of ['"const":"handoff"', '"const":"browser"', '"only"', '"never"', '## Workflow steps', '## Bot settings', '## Bots as YAML']) expect(out).toContain(word)
  expect(readFileSync(join(import.meta.dirname, '../../README.md'), 'utf8')).toContain('mithril mcp')
})

test('gives a bot reference files, keeps them when it is changed, and takes them away', async () => {
  const docs = join(dir, 'api.md')
  writeFileSync(docs, 'GET /owls\n')
  await cli(['bot', 'save', '--yaml', BOT])
  expect(await cli(['bot', 'add-files', 'Git helper', '--files', docs])).toMatchObject({ code: 0, out: expect.stringContaining('api.md') as string })
  const files = () => store.listBots()[0]?.config.files
  expect(files()).toEqual([{ name: 'api.md', use: 'always', text: 'GET /owls\n' }])
  expect((await cli(['bot', 'get', 'Git helper'])).out).toContain('GET /owls')
  const { out } = await cli(['bot', 'get', 'Git helper', '--short-files'])
  expect(out).not.toContain('GET /owls')
  expect(await cli(['bot', 'save', '--yaml', out.replace('Be brief', 'Be kind'), '--bot', 'Git helper'])).toMatchObject({ code: 0 })
  expect(store.listBots()[0]?.config.instructions).toBe('Be kind')
  expect(files()).toEqual([{ name: 'api.md', use: 'always', text: 'GET /owls\n' }])
  await cli(['bot', 'add-files', 'Git helper', '--files', docs, '--use', 'lookup'])
  expect(files()?.[0]?.use).toBe('lookup')
  // A newer version is used like the one before.
  writeFileSync(docs, 'GET /mice\n')
  await cli(['bot', 'add-files', 'Git helper', '--files', docs])
  expect(files()).toEqual([{ name: 'api.md', use: 'lookup', text: 'GET /mice\n' }])
  expect(await cli(['bot', 'remove-file', 'Git helper', 'nope.md'])).toMatchObject({ code: 1, err: expect.stringContaining('no reference file') as string })
  expect(await cli(['bot', 'remove-file', 'Git helper', 'api.md'])).toMatchObject({ code: 0 })
  expect(files()).toEqual([])
})

test('ideas are listed with the settings the user sees, and decided from the command line and by an assistant', async () => {
  await cli(['bot', 'save', '--yaml', `${BOT}ideaVotes: 1\n`])
  const [bot] = store.listBots()
  if (!bot) throw new Error('No bot')
  const run = store.createRun(bot, 'task')
  const [a, b] = ['a.dev', 'b.dev'].map((host) => store.suggestIdea(run, { title: `Allow ${host}`, why: 'It has the data', happened: 'It was blocked', change: { kind: 'site', hosts: [host] } }).ideaId)
  const listed = JSON.parse((await cli(['idea', 'list', 'Git helper', '--json'])).out) as { seen: number }[]
  expect(listed).toMatchObject([{ bot: 'Git helper', seen: expect.any(Number), ideas: [{ id: a, status: 'proposed', change: { kind: 'site', hosts: ['a.dev'] }, votes: [{ run: run.id, reason: 'It was blocked' }] }, { id: b }] }])
  const seen = listed[0]?.seen ?? 0
  expect(await cli(['idea', 'accept', a ?? '', '--seen', String(seen - 1)])).toMatchObject({ code: 1, err: expect.stringContaining('changed since you looked') })
  expect(await cli(['idea', 'accept', a ?? '', '--seen', String(seen)])).toMatchObject({ code: 0, out: expect.stringContaining('Accepted') })
  expect(store.getBot(bot.id)?.config.network.allow).toEqual(['a.dev'])
  const decided = (id: string | undefined) => store.listIdeas(bot.id).find((idea) => idea.id === id)
  expect(decided(a)).toMatchObject({ status: 'accepted', decidedBy: 'cli' })

  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env: { ...(process.env as Record<string, string>), MITHRIL_DATA_DIR: dir } }))
  try {
    const { tools } = await client.listTools()
    expect(tools.find(({ name }) => name === 'idea_list')?.annotations).toMatchObject({ readOnlyHint: true })
    for (const name of ['idea_accept', 'idea_deny', 'idea_reopen']) expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false })
    expect(await client.callTool({ name: 'idea_deny', arguments: { idea: b, reason: 'Not needed' } })).not.toHaveProperty('isError', true)
    expect(decided(b)).toMatchObject({ status: 'denied', denyReason: 'Not needed', decidedBy: 'mcp' })
    expect(await client.callTool({ name: 'idea_reopen', arguments: { idea: b } })).not.toHaveProperty('isError', true)
    expect(decided(b)).toMatchObject({ status: 'collecting', votes: 0 })
  } finally {
    await client.close()
  }
  const kinds = Object.fromEntries(OPERATIONS.filter(({ name }) => name.startsWith('idea ')).map(({ name, kind }) => [name, kind]))
  expect(kinds).toEqual({ 'idea list': 'read', 'idea accept': 'write', 'idea deny': 'write', 'idea reopen': 'write' })
  expect((['ideas:list', 'ideas:accept', 'ideas:deny', 'ideas:reopen'] as const).map((channel) => [isControlChannel(channel), isRead(channel)])).toEqual([[true, true], [true, false], [true, false], [true, false]])
})
