import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { defaultBot, type Bot } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import type { ToWorker } from '../shared/worker.ts'
import { RunManager, type SpawnWorker } from './runs.ts'
import { Store } from './store.ts'

const KEY = 'sk-canary-123456'

let store: Store
let bot: Bot
let sent: ToWorker[]
let emit: (message: unknown) => void
let exit: (code: number) => void
let killed: number
let sandbox: { [K in keyof SandboxRuntime]: SandboxRuntime[K] }
let published: string[]
let runs: RunManager

beforeEach(() => {
  store = new Store(':memory:')
  const provider = store.saveProvider(undefined, { name: 'P', baseUrl: 'https://x.test', api: 'chat', keyEnc: new Uint8Array([1]) })
  bot = store.saveBot(undefined, { ...defaultBot(provider.id), name: 'Bot', model: { providerId: provider.id, modelId: 'm' } })
  sent = []
  killed = 0
  published = []
  sandbox = {
    image: 'img',
    problem: async () => null,
    imageReady: async () => true,
    buildImage: async () => {},
    start: vi.fn(async () => 'box'),
    exec: async () => ({ exitCode: 0, output: '', timedOut: false }),
    stop: vi.fn(async () => {}),
    resetWorkspace: async () => {},
    removeOrphans: async () => {},
  }
  const spawnWorker: SpawnWorker = ({ onMessage, onExit }) => {
    emit = onMessage
    exit = onExit
    return { send: (message) => sent.push(message), kill: () => (killed += 1) }
  }
  runs = new RunManager({
    store, sandbox, spawnWorker, apiKeyFor: async () => KEY, publish: (update) => published.push(JSON.stringify(update)),
  })
})
afterEach(() => {
  vi.useRealTimers()
  store.close()
})

const statusOf = (run: Run) => store.listRuns().find(({ id }) => id === run.id)?.status
const started = async () => {
  const run = runs.start(bot, 'task')
  await vi.waitFor(() => expect(sent).toHaveLength(1))
  return run
}

test('an event is logged before the worker is allowed to continue', async () => {
  const run = await started()
  emit({ type: 'audit', id: 7, event: { type: 'tool.call', toolUseId: 't', name: 'shell', input: { command: 'ls' } } })
  expect(store.runEvents(run.id).at(-1)?.event.type).toBe('tool.call')
  expect(sent.at(-1)).toEqual({ type: 'ack', id: 7 })
})

test('a run that cannot be logged is stopped and never acknowledged', async () => {
  const run = await started()
  vi.spyOn(store, 'append').mockImplementation(() => {
    throw new Error('disk full')
  })
  emit({ type: 'audit', id: 1, event: { type: 'model.call', modelId: 'm' } })
  await vi.waitFor(() => expect(statusOf(run)).toBe('failed'))
  expect(sent.filter(({ type }) => type === 'ack')).toEqual([])
  expect(killed).toBe(1)
  expect(sandbox.stop).toHaveBeenCalledWith('box')
})

test('the provider key is removed from the log and from UI updates', async () => {
  const run = await started()
  emit({ type: 'delta', delta: { kind: 'text', text: `key ${KEY}` } })
  emit({ type: 'audit', id: 1, event: { type: 'tool.call', toolUseId: 't', name: 'shell', input: { command: `echo ${KEY}` } } })
  emit({ type: 'done', status: 'failed', reason: `401 for ${KEY}` })
  await vi.waitFor(() => expect(statusOf(run)).toBe('failed'))
  expect(JSON.stringify([store.runEvents(run.id), store.listRuns(), published])).not.toContain(KEY)
})

test('stopping kills the worker and the computer, and finishes once', async () => {
  const run = await started()
  await Promise.all([runs.stop(run.id), runs.stop(run.id)])
  exit(1)
  emit({ type: 'done', status: 'completed', reason: null })
  expect(statusOf(run)).toBe('stopped')
  expect(killed).toBe(1)
  expect(store.runEvents(run.id).filter(({ event }) => event.type === 'run.finished')).toHaveLength(1)
  expect(runs.isActive(bot.id)).toBe(false)
})

test('stopping while the computer is starting still shuts it down', async () => {
  let ready: (name: string) => void = () => {}
  sandbox.start = () => new Promise((resolve) => (ready = resolve))
  const run = runs.start(bot, 'task')
  await runs.stop(run.id)
  ready('box')
  await runs.stopAll()
  expect(statusOf(run)).toBe('stopped')
  expect(sandbox.stop).toHaveBeenCalledWith('box')
  expect(sent).toEqual([])
})

test('the time limit ends a run', async () => {
  vi.useFakeTimers()
  const run = runs.start(bot, 'task')
  await vi.advanceTimersByTimeAsync(bot.config.limits.maxMinutes * 60_000 + 1)
  expect(statusOf(run)).toBe('limit')
})

test('a bot runs one task at a time and cannot be reset while running', async () => {
  await started()
  expect(() => runs.start(bot, 'again')).toThrow(/already running/)
  await expect(runs.whileIdle(bot.id, async () => {})).rejects.toThrow(/busy/)
})

test('a worker crash or failed start is reported as a failure', async () => {
  const crashed = await started()
  exit(9)
  await vi.waitFor(() => expect(statusOf(crashed)).toBe('failed'))
  sandbox.start = async () => Promise.reject(new Error('no docker'))
  const unstarted = runs.start(bot, 'task')
  await vi.waitFor(() => expect(store.listRuns().find(({ id }) => id === unstarted.id)?.reason).toBe('no docker'))
})

test('runs left open by a crash are marked interrupted', () => {
  const run = store.createRun(bot, 'task')
  runs.recover()
  expect(statusOf(run)).toBe('interrupted')
})
