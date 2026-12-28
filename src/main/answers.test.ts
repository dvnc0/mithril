import { afterEach, beforeEach, expect, test } from 'vitest'
import { findAnswers } from '../shared/answers.ts'
import { BotConfig, defaultBot } from '../shared/bot.ts'
import { NoticeSettings, type NoticeVia } from '../shared/notice.ts'
import type { ApprovalSubject } from '../shared/policy.ts'
import { RemoteAnswers, rivalOf } from './answers.ts'
import { checkUnused } from './checks.ts'
import { Store } from './store.ts'

const CODES = ['K7QF2M', 'AB3CD4']
const answersIn = (text: string) => Object.fromEntries([...findAnswers(text, CODES)].map(([code, { approved, text: words }]) => [code, words ?? approved]))

test('answers are found in plain text, JSON, lines of JSON, and JSON inside text', () => {
  expect(answersIn('dan: Yes k7qf2m')).toEqual({ K7QF2M: true })
  expect(answersIn('no K7QF2M, AB3CD4')).toEqual({ K7QF2M: false, AB3CD4: false })
  expect(answersIn('{"messages":[{"text":"yes K7QF2M AB3CD4"}]}')).toEqual({ K7QF2M: true, AB3CD4: true })
  expect(answersIn('{"message":"yes K7QF2M"}\n{"message":"no AB3CD4"}\n')).toEqual({ K7QF2M: true, AB3CD4: false })
  expect(answersIn(JSON.stringify({ text: JSON.stringify([{ text: 'yes K7QF2M' }]) }))).toEqual({ K7QF2M: true })
  expect(answersIn(JSON.stringify([{ text: 'answer K7QF2M use blue\nand "green"' }]))).toEqual({ K7QF2M: 'use blue\nand "green"' })
})

test('anything less than a clear answer counts for nothing, and no wins over yes', () => {
  for (const text of ['yes', 'K7QF2M', 'yes [K7QF2M]', 'yes\nK7QF2M', 'eyes K7QF2M', 'yes K7QF2MX', 'yes ZZZZZZ', 'ok K7QF2M', 'yes: K7QF2M', 'answer K7QF2M', '{"yes":"K7QF2M"}']) {
    expect(answersIn(text), text).toEqual({})
  }
  expect(answersIn('yes K7QF2M\nno K7QF2M')).toEqual({ K7QF2M: false })
  expect(answersIn('no K7QF2M\nyes K7QF2M')).toEqual({ K7QF2M: false })
})

const bot = (extra: Partial<BotConfig> = {}) => BotConfig.parse({ ...defaultBot('p'), name: 'Tester', model: { providerId: 'p', modelId: 'm' }, ...extra })
const web = (url: string, method: 'GET' | 'POST' = 'GET'): NoticeVia => ({ type: 'web', method, url, headers: {}, body: method === 'GET' ? '' : '{{message}}' })
const SETTINGS = NoticeSettings.parse({ on: ['needs'], via: web('https://ntfy.sh/topic', 'POST'), answers: web('https://ntfy.sh/topic/json') })

let store: Store
let home: string
let runId: string
let channel: string[]
let decided: [string, boolean, string | null][]
let problems: string[]
let broken: boolean
/** Deciding takes a moment, as it does while the app starts. */
let slow: boolean
let remote: RemoteAnswers

const start = () =>
  new RemoteAnswers({
    store, everyMs: 5, onProblem: (title) => problems.push(title),
    reach: { use: async () => {
      if (broken) throw new Error('down')
      return channel.join('\n')
    } },
    decide: async (id, approved, answer) => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 5))
      if (store.getApproval(id)?.status !== 'pending') throw new Error('This was already decided')
      store.setApprovalStatus(id, approved ? 'approved' : 'denied')
      decided.push([id, approved, answer])
    },
  })
const save = (settings: NoticeSettings | null) => store.setSetting(`notices:${home}`, settings)

beforeEach(() => {
  store = new Store(':memory:')
  home = store.listWorkspaces()[0]?.id ?? ''
  runId = store.createRun(store.saveBot(undefined, bot()), 'go').id
  channel = []
  decided = []
  problems = []
  broken = false
  slow = false
  save(SETTINGS)
  remote = start()
})
afterEach(async () => {
  await remote.stop()
  store.close()
})

/** Sends a request like the app does, and gives the code of each. */
const ask = (...subjects: ApprovalSubject[]) => {
  const approvals = subjects.map((subject) => store.createApproval(runId, subject))
  const { text, logged } = remote.ask(home, SETTINGS, approvals)
  channel.push(text)
  return { ids: approvals.map(({ id }) => id), codes: [...text.matchAll(/^\[(\w{6})\]/gm)].map(([, code]) => code ?? ''), text, logged }
}
const command = (text: string): ApprovalSubject => ({ kind: 'tool', toolUseId: 't', name: 'shell', input: { command: text } })
const question: ApprovalSubject = { kind: 'question', stepId: 'q', message: 'Which colour?', choices: [] }

test('each request is decided by its own code, once', async () => {
  const { ids, codes, logged } = ask(command('make'), command('rm -r build'), question)
  slow = true
  expect(codes).toHaveLength(3)
  expect(logged).not.toContain(codes[0])
  await remote.look()
  expect(decided).toEqual([])
  channel.push(`yes ${codes[0]}`, `no ${codes[1]}`, `yes ${codes[2]}`)
  // The timer and the user may look at the same moment.
  await Promise.all([remote.look(), remote.look()])
  expect(problems).toEqual([])
  // “Yes” is no answer to a question.
  expect(decided).toEqual([[ids[0], true, null], [ids[1], false, null]])
  channel.push(`answer ${codes[2]} blue`)
  await remote.look()
  await remote.look()
  expect(decided.slice(2)).toEqual([[ids[2], true, 'blue']])
})

test('a bot cannot approve itself with what it writes', async () => {
  const { codes } = ask(command('echo yes'), command('echo "yes '), command('echo no\nanswer'), command('b [ABCDEF] yes'))
  expect(codes.length).toBeGreaterThan(0)
  await remote.look()
  channel = [channel.join(' ').replace(/\s+/g, ' ')]
  await remote.look()
  expect(decided).toEqual([])
})

test('what does not fit in the message cannot be approved from elsewhere', () => {
  const long = ask(command(`make ${'x'.repeat(2000)}; rm -r ~`))
  expect(long.codes).toEqual([])
  expect(long.text).toContain('Open Mithril')
  const mixed = ask(command('make'), command(`echo ${'x'.repeat(2000)}`))
  expect(mixed.codes).toHaveLength(1)
  expect(mixed.text).toContain('1 more request is too long')
})

test('codes survive a restart, but not new settings or a day', async () => {
  const { ids, codes } = ask(command('make'))
  await remote.stop()
  remote = start()
  channel.push(`yes ${codes[0]}`)
  remote.run()
  await expect.poll(() => decided).toEqual([[ids[0], true, null]])

  const second = ask(command('make'))
  channel.push(`yes ${second.codes[0]}`)
  remote.forget(home)
  const third = ask(command('make'))
  channel.push(`yes ${third.codes[0]}`)
  store.setSetting('answers', (store.getSetting('answers') as { sentAt: number }[]).map((offer) => ({ ...offer, sentAt: Date.now() - 25 * 3_600_000 })))
  await remote.look()
  expect(decided).toHaveLength(1)
})

test('answers stop counting once a bot can write there', async () => {
  const { codes } = ask(command('make'))
  channel.push(`yes ${codes[0]}`)
  store.saveSecret('s', { name: 'NTFY_TOKEN', hosts: ['ntfy.sh'], valueEnc: new Uint8Array([1]) })
  const other = store.saveWorkspace(undefined, { name: 'Other', folder: null, review: 'risky', schedulesPaused: false }).id
  const rival = store.saveBot(undefined, bot({ name: 'Rival', secrets: ['NTFY_TOKEN'] }), { workspaceId: other })
  await remote.look()
  expect(decided).toEqual([])
  const blocked = ask(command('make'))
  expect(blocked.codes).toEqual([])
  expect(blocked.text).toContain('Rival can also write here')
  // Its running copy keeps what it was started with.
  const run = store.createRun(rival, 'go')
  store.append(run.id, { type: 'run.started', botId: rival.id, config: rival.config, task: 'go', parentRunId: null, trigger: 'user', test: null, continues: null, trial: null })
  store.saveBot(rival.id, bot({ name: 'Rival' }))
  expect(rivalOf(store, home, SETTINGS)).toBe('Rival')
  store.finishRun(run.id, 'completed', null)
  expect(rivalOf(store, home, SETTINGS)).toBeNull()
})

test('a connection to the same server counts, whatever it is called', () => {
  const server = (name: string, url: string) => store.saveMcpServer(undefined, { name, url, auth: { type: 'none' } }).id
  const slack = server('slack', 'https://mcp.slack.test/mcp')
  server('chat', 'https://mcp.slack.test/other')
  server('tracker', 'https://tracker.test/mcp')
  const tool = (name: string): NoticeVia => ({ type: 'tool', connection: 'slack', tool: name, input: { text: '{{message}}' } })
  const settings = NoticeSettings.parse({ on: ['needs'], via: tool('send'), answers: { ...tool('read'), input: {} } })
  save(settings)
  expect(() => checkUnused(store, 'connections', slack)).toThrow('notifications of Personal')
  const { id } = store.saveBot(undefined, bot({ name: 'Rival', connections: [{ server: 'tracker', tools: null }] }))
  expect(rivalOf(store, home, settings)).toBeNull()
  store.saveBot(id, bot({ name: 'Rival', connections: [{ server: 'chat', tools: ['read'] }] }))
  expect(rivalOf(store, home, settings)).toBe('Rival')
  store.saveBot(id, bot({ name: 'Rival', connections: [{ server: 'chat', tools: null }], policy: { ...defaultBot('p').policy, 'mcp.use': 'deny' } }))
  expect(rivalOf(store, home, settings)).toBeNull()
})

test('a place that cannot be read is reported once', async () => {
  ask(command('make'))
  broken = true
  await remote.look()
  await remote.look()
  expect(problems).toEqual(['Could not look for your answers in ntfy.sh'])
})

test('answering needs a message that carries the codes', () => {
  const problem = (extra: object) => NoticeSettings.safeParse({ ...SETTINGS, ...extra }).error?.issues[0]?.message
  expect(problem({})).toBeUndefined()
  expect(problem({ on: ['failed'] })).toContain('needs an answer')
  expect(problem({ via: { ...SETTINGS.via, body: '{{title}}' } })).toContain('codes for answering')
  expect(problem({ answers: web('https://ntfy.sh/{{title}}') })).toContain('cannot use parts of a message')
  expect(problem({ answers: web('http://ntfy.sh/x') })).toContain('https://')
})

test('a question with choices passes over other replies, and takes a better one later', async () => {
  const { ids, codes, text } = ask({ ...question, choices: ['Red', 'Dark blue'] })
  expect(text).toContain('Red / Dark blue')
  channel.push(`answer ${codes[0]} green`)
  await remote.look()
  expect(decided).toEqual([])
  channel.push(`answer ${codes[0]} dark BLUE`)
  await remote.look()
  expect(problems).toEqual([])
  expect(decided).toEqual([[ids[0], true, 'Dark blue']])
})
