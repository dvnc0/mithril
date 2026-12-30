import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { EgressProxy } from '../egress/proxy.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { standingsFrom } from '../shared/ahead.ts'
import { BotConfig, defaultBot, type Bot } from '../shared/bot.ts'
import type { ToWorker } from '../shared/worker.ts'
import { BlobStore } from './blobs.ts'
import { checkBot } from './checks.ts'
import { deliver } from './deliver.ts'
import { duplicateBot, overviewOf } from './overview.ts'
import { RunManager } from './runs.ts'
import { Store } from './store.ts'

const HOUR = 3_600_000

let dir: string
let store: Store
let runs: RunManager
let sent: ToWorker[]
let emit: (message: unknown) => void
let notified: string[]
let provider: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-unattended-'))
  store = new Store(':memory:')
  provider = store.saveProvider(undefined, { name: 'P', baseUrl: 'https://x.test', api: 'chat', keyEnc: null }).id
  sent = []
  notified = []
  const sandbox = {
    image: 'img', start: async () => 'box', stop: async () => {}, hasSoftware: async () => true, readFile: async () => Buffer.from('report'),
    exec: async () => ({ exitCode: 0, output: '', timedOut: false }), resetWorkspace: async () => {}, upload: async () => {},
  } as unknown as SandboxRuntime
  runs = new RunManager({
    store, sandbox, blobs: new BlobStore(join(dir, 'blobs')), egressRoot: join(dir, 'egress'),
    spawnWorker: ({ onMessage }) => {
      emit = onMessage
      return { send: (message) => sent.push(message), kill: () => {} }
    },
    apiKeyFor: async () => null, secretsFor: async () => [], startEgress: async () => ({ close: async () => {} }) as EgressProxy,
    notify: (title) => notified.push(title), publish: () => {},
  })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
})

const save = (extra: object = {}): Bot => store.saveBot(undefined, BotConfig.parse({ ...defaultBot(provider), name: 'Bot', model: { providerId: provider, modelId: 'm' }, ...extra }))
const patient = (maxWaitHours: number | null) => ({ limits: { ...defaultBot().limits, maxWaitHours } })
const flow = (...steps: object[]) => ({ kind: 'workflow', workflow: { steps, edges: steps.slice(1).map((step, index) => ({ from: (steps[index] as { id: string }).id, to: (step as { id: string }).id })) } })
const statusOf = (id: string) => store.getRun(id)?.status

/** Starts an agent that asks to reach a site, and waits for the user. */
async function asking(bot: Bot) {
  const before = sent.length
  const run = runs.start(bot, 'go')
  await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before))
  emit({ type: 'gate', id: 1, request: { kind: 'tool', toolUseId: 't', name: 'request_sites', input: { hosts: ['example.com'] } } })
  emit({ type: 'paused', state: { snapshot: { messages: [] }, interruptIds: ['i'] } })
  expect(statusOf(run.id)).toBe('waiting')
  return run
}

test('a request that waited too long counts as refused, and the bot goes on', async () => {
  const run = await asking(save(patient(2)))
  expect(runs.running).toBe(0)
  expect(runs.expire(Date.now() + HOUR)).toEqual([])
  expect(statusOf(run.id)).toBe('waiting')
  expect(runs.expire(Date.now() + 2 * HOUR + 1000).map(({ id }) => id)).toEqual([run.id])
  expect(statusOf(run.id)).toBe('running')
  expect(runs.running).toBe(1)
  expect(store.runEvents(run.id).findLast(({ event }) => event.type === 'approval.decided')?.event).toMatchObject({ approved: false, by: 'timeout' })
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'start', briefing: expect.stringContaining('denied access to example.com') }))
  // Not answering is not the same as saying no, so it is still offered for the next time.
  expect(standingsFrom(store.askedBy(run.botId), defaultBot())).toEqual([{ kind: 'site', host: 'example.com' }])
})

test('without a limit a request waits for ever, and a limit set meanwhile counts', async () => {
  const bot = save()
  const run = await asking(bot)
  expect(runs.expire(Date.now() + 9000 * HOUR)).toEqual([])
  store.saveBot(bot.id, { ...bot.config, ...patient(1) })
  expect(runs.expire(Date.now() + 2 * HOUR)).toHaveLength(1)
  expect(statusOf(run.id)).toBe('running')
})

test('a question nobody answers ends the run and says so', async () => {
  const run = runs.start(save({ ...patient(1), ...flow({ id: 'which', type: 'question', question: 'Which one?' }) }), '')
  await vi.waitFor(() => expect(statusOf(run.id)).toBe('waiting'))
  runs.expire(Date.now() + 2 * HOUR)
  await vi.waitFor(() => expect(store.getRun(run.id)).toMatchObject({ status: 'stopped', reason: 'Nobody answered which in time' }))
})

test('a bot that handed work over does not wait longer than its own limit', async () => {
  save({ name: 'Helper', ...flow({ id: 'ok', type: 'approval', message: 'Fine?' }) })
  const parent = runs.start(save({ name: 'Boss', ...patient(1), ...flow({ id: 'give', type: 'handoff', bot: 'Helper', task: 'x' }) }), '')
  await vi.waitFor(() => expect(store.pendingApprovals()).toHaveLength(1))
  runs.expire(Date.now() + 2 * HOUR)
  await vi.waitFor(() => expect(store.getRun(parent.id)).toMatchObject({ status: 'failed', reason: expect.stringContaining('Nobody answered at ok in time') }))
})

test('saved files are copied to the chosen folder, and a problem there does not hurt the run', async () => {
  const out = join(dir, 'out')
  mkdirSync(out)
  const bot = save({ saveTo: out, ...flow({ id: 'keep', type: 'file', action: 'save', path: '/workspace/report.md' }) })
  for (const count of [1, 2]) {
    const run = runs.start(bot, '')
    await vi.waitFor(() => expect(statusOf(run.id)).toBe('completed'))
    expect(readdirSync(out)).toHaveLength(count)
  }
  expect(readdirSync(out).toSorted()).toEqual(['report (2).md', 'report.md'])
  rmSync(out, { recursive: true })
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(statusOf(run.id)).toBe('completed'))
  const events = store.runEvents(run.id).map(({ event }) => event)
  expect(events.some(({ type }) => type === 'artifact.saved')).toBe(true)
  expect(events.find(({ type }) => type === 'artifact.delivered')).toMatchObject({ problem: expect.stringContaining('is not there') })
  expect(notified).toEqual([expect.stringContaining('did not reach its folder')])
})

test('a test of a bot leaves the user’s folder alone', async () => {
  const bot = save({ saveTo: dir, tests: [{ name: 'T' }], ...flow({ id: 'keep', type: 'file', action: 'save', path: '/workspace/report.md' }) })
  const run = runs.start(bot, '', { test: 'T' })
  await vi.waitFor(() => expect(statusOf(run.id)).toBe('completed'))
  expect(readdirSync(dir)).not.toContain('report.md')
})

test('a delivered file never replaces one, follows a link, or hides', async () => {
  const data = Buffer.from('new')
  writeFileSync(join(dir, 'a.txt'), 'mine')
  symlinkSync(join(dir, 'elsewhere'), join(dir, 'link.txt'))
  expect(await deliver(dir, 'a.txt', data)).toBe(join(dir, 'a (2).txt'))
  expect(await deliver(dir, 'link.txt', data)).toBe(join(dir, 'link (2).txt'))
  expect(await deliver(dir, '.bashrc', data)).toBe(join(dir, 'bashrc'))
  expect(await deliver(dir, '../up', data)).toBe(join(dir, 'up'))
  expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('mine')
  expect(readdirSync(dir)).not.toContain('elsewhere')
})

test('a bot cannot save into the folder that starts it', async () => {
  const { config } = save()
  const check = (saveTo: string) => checkBot(store, async () => {}, undefined, 'personal', { ...config, name: 'Other', saveTo, trigger: { type: 'folder', folder: '/data/in', match: '*', task: 'go', retries: 0 } })
  await expect(check('/data/in/')).rejects.toThrow('start it again')
  await expect(check('/data/out')).resolves.toBeUndefined()
})

test('runs are found for each bot, however many others there were', () => {
  const [rare, busy] = [save({ name: 'Weekly' }), save({ name: 'Often' })]
  const old = store.createRun(rare, 'Sum up 100% of it')
  const often = Array.from({ length: 250 }, (_, index) => store.createRun(busy, `check ${index}`).id)
  expect(store.listRuns()).toHaveLength(200)
  expect(store.listRuns({ botId: rare.id }).map(({ id }) => id)).toEqual([old.id])
  expect(store.listRuns({ search: '100% OF' }).map(({ id }) => id)).toEqual([old.id])
  expect(store.listRuns({ search: 'weekly' })).toHaveLength(1)
  const page = store.listRuns({ botId: busy.id })
  const rest = store.listRuns({ botId: busy.id, before: page.at(-1)?.id ?? '' })
  expect([...page, ...rest].map(({ id }) => id)).toEqual(often.toReversed())
  store.finishRun(old.id, 'completed', null)
  expect(store.listRuns({ open: true, botId: rare.id })).toEqual([])
})

test('pausing a bot is kept apart from its settings', () => {
  const bot = save()
  expect(store.setPaused(bot.id, true).paused).toBe(true)
  expect(store.saveBot(bot.id, { ...bot.config, instructions: 'New' }).paused).toBe(true)
  expect(store.getBot(bot.id)?.paused).toBe(true)
  expect(store.botVersions(bot.id)).toHaveLength(2)
  expect(store.setPaused(bot.id, false).paused).toBe(false)
})

test('a copy gets a free name, and waits if it would start by itself', () => {
  const bot = save({ name: 'x'.repeat(80), schedule: { type: 'interval', minutes: 5, task: 'go' } })
  const copy = duplicateBot(store, bot)
  expect(copy).toMatchObject({ paused: true, config: { name: `${'x'.repeat(75)} copy`, schedule: bot.config.schedule } })
  const plain = save({ name: 'Digest' })
  const names = [duplicateBot(store, plain), duplicateBot(store, plain)]
  expect(names.map(({ config, paused }) => [config.name, paused])).toEqual([['Digest copy', false], ['Digest copy 2', false]])
  expect(duplicateBot(store, names[0] ?? plain).config.name).toBe('Digest copy 3')
})

test('the overview shows what needs the user, runs, comes next and went wrong', async () => {
  const schedule = { type: 'interval', minutes: 5, task: 'go' }
  const [asks, next, resting] = [save({ name: 'Asks' }), save({ name: 'Next', schedule }), save({ name: 'Resting', schedule })]
  store.setPaused(resting.id, true)
  const waiting = await asking(asks)
  const broken = store.createRun(next, 'go')
  store.finishRun(broken.id, 'failed', 'It broke')
  store.finishRun(store.createRun(next, 'go', null, 'Some test').id, 'failed', 'Expected')
  const overview = overviewOf({ store, runs, scheduler: { upcoming: () => [{ botId: next.id, at: 5000, queued: true }] }, triggers: { waitingFor: () => 0 } })
  expect(overview.needs.map(({ run }) => run.id)).toEqual([waiting.id])
  expect(overview.active.map(({ id }) => id)).toEqual([waiting.id])
  expect(overview.upcoming).toEqual([
    { botId: next.id, next: new Date(5000).toISOString(), queued: true, news: 0, paused: null },
    { botId: resting.id, next: null, queued: false, news: 0, paused: 'bot' },
  ])
  expect(overview.problems.map(({ id }) => id)).toEqual([broken.id])
  expect(overview).toMatchObject({ running: 0, maxRunning: 4 })
})
