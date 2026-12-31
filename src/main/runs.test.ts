import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import type { EgressPolicy, EgressProxy } from '../egress/proxy.ts'
import { defaultBot, type Bot, type BotConfig } from '../shared/bot.ts'
import { DEFAULT_POLICY } from '../shared/policy.ts'
import type { Run } from '../shared/events.ts'
import type { ToWorker } from '../shared/worker.ts'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BlobStore } from './blobs.ts'
import { RunManager, type SpawnWorker } from './runs.ts'
import { Store } from './store.ts'

const KEY = 'sk-canary-123456'
const SECRET = 'secret "canary" 789'
const STATE = { snapshot: { messages: [] }, interruptIds: ['i1'] }

let blobDir: string
let store: Store
let bot: Bot
let sent: ToWorker[]
let emit: (message: unknown) => void
let exit: (code: number) => void
let killed: number
let sandbox: { [K in keyof SandboxRuntime]: SandboxRuntime[K] }
let published: string[]
let runs: RunManager
let blocked: string | null
let overspent: string | null
let policy: EgressPolicy
let manager: () => RunManager
let egressRoot: string

beforeEach(() => {
  store = new Store(':memory:')
  egressRoot = '/nowhere'
  blobDir = mkdtempSync(join(tmpdir(), 'mithril-blobs-'))
  const provider = store.saveProvider(undefined, { name: 'P', baseUrl: 'https://x.test', api: 'chat', keyEnc: new Uint8Array([1]) })
  bot = store.saveBot(undefined, { ...defaultBot(provider.id), name: 'Bot', model: { providerId: provider.id, modelId: 'm' } })
  sent = []
  killed = 0
  published = []
  blocked = null
  overspent = null
  sandbox = {
    image: 'img',
    problem: async () => null,
    imageReady: async () => true,
    buildImage: async () => {},
    hasSoftware: async () => true,
    install: async () => {},
    forgetSoftware: async () => {},
    start: vi.fn(async () => 'box'),
    exec: async () => ({ exitCode: 0, output: '', timedOut: false }),
    stop: vi.fn(async () => {}),
    readFile: async () => Buffer.from('report'),
    upload: async () => {},
    openDesktop: () => {
      throw new Error('not used')
    },
    resetWorkspace: async () => {},
    removeOrphans: async () => {},
    computers: async () => [],
    diskUse: async (ids) => new Map(ids.map((id) => [id, 5e9])),
    exportFiles: async () => true,
    importFiles: async () => {},
  }
  const spawnWorker: SpawnWorker = ({ onMessage, onExit }) => {
    emit = onMessage
    exit = onExit
    return { send: (message) => sent.push(message), kill: () => (killed += 1) }
  }
  manager = () =>
    new RunManager({
      store,
      blobs: new BlobStore(blobDir),
      sandbox,
      spawnWorker,
      apiKeyFor: async () => KEY,
      secretsFor: async (names) => names.map((name) => ({ name, hosts: ['api.bound.dev'], value: SECRET })),
      startEgress: async (options) => {
        policy = options.policy
        return { close: async () => {} } as EgressProxy
      },
      egressRoot,
      blocked: () => blocked,
      overspent: () => overspent,
      publish: (update) => published.push(JSON.stringify(update)),
    })
  runs = manager()
})
afterEach(() => {
  vi.useRealTimers()
  store.close()
  rmSync(blobDir, { recursive: true })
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
  expect(sent.at(-1)).toMatchObject({ type: 'logged', id: 7 })
})

test('a run that cannot be logged is stopped and never acknowledged', async () => {
  const run = await started()
  vi.spyOn(store, 'append').mockImplementation(() => {
    throw new Error('disk full')
  })
  emit({ type: 'audit', id: 1, event: { type: 'model.call', modelId: 'm' } })
  await vi.waitFor(() => expect(statusOf(run)).toBe('failed'))
  expect(sent.filter(({ type }) => type === 'logged')).toEqual([])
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
  let ready: ((name: string) => void) | null = null
  sandbox.start = () => new Promise((resolve) => (ready = resolve))
  const run = runs.start(bot, 'task')
  await vi.waitFor(() => expect(ready).not.toBeNull())
  await runs.stop(run.id)
  ready!('box')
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

const configure = (patch: Partial<BotConfig>) => {
  bot = store.saveBot(bot.id, { ...bot.config, ...patch })
}
const ASK_SHELL = { ...DEFAULT_POLICY, shell: 'ask', 'network.newDomain': 'ask', 'secrets.use': 'ask' } as const
const toolGate = (id: number, command = 'deploy') => ({
  type: 'gate', id, request: { kind: 'tool', toolUseId: 'call_0', name: 'shell', input: { command } },
})
const verdict = () => {
  const message = sent.at(-1)
  return message?.type === 'verdict' ? message.verdict.verdict : null
}
const approveAll = (on: RunManager, approved = true) => {
  for (const { id } of store.pendingApprovals()) on.decide(id, approved)
}

test('a command that needs approval pauses the run, then runs exactly once', async () => {
  configure({ policy: ASK_SHELL })
  const run = await started()
  emit(toolGate(1))
  expect(verdict()).toBe('pause')
  emit({ type: 'paused', state: STATE })
  expect(statusOf(run)).toBe('waiting')
  expect(sandbox.stop).not.toHaveBeenCalled()
  expect(() => runs.start(bot, 'again')).toThrow(/waiting for you/)

  approveAll(runs)
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'start', resume: STATE }))
  expect(sandbox.start).toHaveBeenCalledTimes(1)
  emit(toolGate(1, 'something else'))
  expect(verdict()).toBe('pause')
  emit(toolGate(2))
  expect(verdict()).toBe('proceed')
  emit(toolGate(3))
  expect(verdict()).toBe('pause')
})

test('an approval outlives the app: another instance resumes on a new computer', async () => {
  configure({ policy: ASK_SHELL })
  const run = await started()
  emit(toolGate(1))
  emit({ type: 'paused', state: STATE })
  await runs.stopAll()
  expect(sandbox.stop).toHaveBeenCalledWith('box')
  expect(statusOf(run)).toBe('waiting')

  const reopened = manager()
  reopened.recover()
  expect(statusOf(run)).toBe('waiting')
  reopened.resumeWaiting()
  configure({ policy: { ...ASK_SHELL, shell: 'deny' } })
  approveAll(reopened)
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'start', resume: STATE, briefing: expect.stringContaining('restarted') }))
  emit(toolGate(2))
  expect(verdict()).toBe('proceed')
  emit({ type: 'done', status: 'completed', reason: null })
  await vi.waitFor(() => expect(statusOf(run)).toBe('completed'))
  expect(store.getPausedRun(run.id)).toBeNull()
  expect(store.verify().ok).toBe(true)
})

test('a waiting run can be stopped, with or without a restart', async () => {
  configure({ policy: ASK_SHELL })
  for (const restart of [false, true]) {
    sent = []
    const run = await started()
    emit(toolGate(1))
    emit({ type: 'paused', state: STATE })
    if (restart) {
      await runs.stopAll()
      runs = manager()
    }
    await runs.stop(run.id)
    expect(statusOf(run)).toBe('stopped')
    expect(store.pendingApprovals()).toEqual([])
  }
})

test('an unlisted site is blocked, explained to the model, and allowed once approved', async () => {
  configure({ network: { allow: ['listed.dev'] } })
  const run = await started()
  expect(policy.network('listed.dev', false)).toEqual({ allow: true })
  const blocked = policy.network('new.dev', false)
  expect(blocked.allow).toBe(false)
  policy.network('new.dev', false)
  expect(store.pendingApprovals()).toHaveLength(1)
  policy.logRequest({ host: 'new.dev', method: 'CONNECT', path: null }, blocked, false)

  emit({ type: 'audit', id: 1, event: { type: 'tool.result', toolUseId: 't', name: 'shell', status: 'success', output: 'failed', durationMs: 1 } })
  expect(sent.at(-1)).toMatchObject({ event: { output: expect.stringContaining('[Mithril: Blocked new.dev') } })
  emit({ type: 'gate', id: 2, request: { kind: 'model' } })
  expect(verdict()).toBe('pause')
  emit({ type: 'paused', state: STATE })
  approveAll(runs)
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ briefing: expect.stringContaining('approved access to new.dev') }))
  expect(policy.network('new.dev', false)).toEqual({ allow: true })
  expect(policy.network('sub.new.dev', false).allow).toBe(false)
  expect(statusOf(run)).toBe('running')
})

test('a denial sticks for the rest of the run', async () => {
  await started()
  policy.network('new.dev', false)
  approveAll(runs, false)
  expect(policy.network('new.dev', false)).toEqual({ allow: false, reason: 'the user denied access to new.dev' })
  expect(store.pendingApprovals()).toEqual([])
})

test('secret values never reach the container, the model, the log, or the UI', async () => {
  configure({ secrets: ['API_TOKEN'] })
  const run = await started()
  expect(JSON.stringify(vi.mocked(sandbox.start).mock.calls)).toMatch(/"API_TOKEN":"mst_[0-9a-f]{32}"/)
  emit({ type: 'audit', id: 1, event: { type: 'tool.result', toolUseId: 't', name: 'shell', status: 'success', output: `got ${SECRET}`, durationMs: 1 } })
  emit({ type: 'delta', delta: { kind: 'text', text: SECRET } })
  emit({ type: 'paused', state: { ...STATE, snapshot: { text: SECRET } } })
  const everything = [vi.mocked(sandbox.start).mock.calls, sent, published.map((text) => JSON.parse(text)), store.runEvents(run.id), store.getPausedRun(run.id)]
  expect(JSON.stringify(everything)).not.toContain(JSON.stringify(SECRET).slice(1, -1))
})

test('time and token limits carry across a pause', async () => {
  configure({ policy: ASK_SHELL, limits: { ...bot.config.limits, maxTokens: 1000 } })
  const run = await started()
  const usage = { inputTokens: 900, outputTokens: 100, totalTokens: 1000 }
  emit({ type: 'audit', id: 1, event: { type: 'model.result', text: '', stopReason: 'toolUse', usage, durationMs: 1, error: null } })
  emit(toolGate(2))
  emit({ type: 'paused', state: STATE })
  approveAll(runs)
  await vi.waitFor(() => expect(statusOf(run)).toBe('limit'))
})

const browse = (id: number, url: string) => ({
  type: 'gate', id, request: { kind: 'tool', toolUseId: `b${id}`, name: 'browser', input: { action: 'open', url } },
})

test('opening an unlisted page asks first and needs no retry', async () => {
  await started()
  emit(browse(1, 'https://new.dev/page'))
  expect(verdict()).toBe('pause')
  expect(store.pendingApprovals().map(({ subject }) => subject)).toEqual([{ kind: 'network', host: 'new.dev' }])
  emit({ type: 'paused', state: STATE })
  approveAll(runs)
  await vi.waitFor(() => expect(sent.at(-1)?.type).toBe('start'))
  emit(browse(1, 'https://new.dev/page'))
  expect(verdict()).toBe('proceed')
})

test('page parts from unlisted sites are blocked without asking, until requested', async () => {
  await started()
  expect(policy.network('cdn.dev', true).allow).toBe(false)
  expect(store.pendingApprovals()).toEqual([])
  const ask = { type: 'gate', id: 1, request: { kind: 'tool', toolUseId: 'r', name: 'request_sites', input: { hosts: ['cdn.dev', '10.0.0.1'] } } }
  emit(ask)
  expect(verdict()).toBe('pause')
  approveAll(runs)
  emit(ask)
  expect(sent.at(-1)).toMatchObject({ verdict: { verdict: 'proceed', note: 'cdn.dev: allowed\n10.0.0.1: not a valid site name' } })
  expect(policy.network('cdn.dev', true)).toEqual({ allow: true })
})

test('tools that only keep something for later need no permission', async () => {
  configure({ policy: ASK_SHELL })
  await started()
  for (const name of ['memory', 'improve']) {
    emit({ type: 'gate', id: 1, request: { kind: 'tool', toolUseId: 'c', name, input: {} } })
    expect(verdict(), name).toBe('proceed')
  }
})

test('odd addresses cannot be opened, and tools a bot lacks are refused', async () => {
  await started()
  for (const url of ['chrome://settings', 'http://192.168.1.1/', 'ftp://new.dev', 'nonsense']) {
    emit(browse(1, url))
    expect(verdict(), url).toBe('deny')
  }
  for (const name of ['computer', 'something_else']) {
    emit({ type: 'gate', id: 2, request: { kind: 'tool', toolUseId: 'c', name, input: {} } })
    expect(verdict(), name).toBe('deny')
  }
})

test('while the user has control the bot waits, the clock stops, and the bot is told afterwards', async () => {
  vi.useFakeTimers()
  const run = runs.start(bot, 'task')
  await vi.advanceTimersByTimeAsync(10)
  runs.setControl(run.id, true)
  sent = []
  emit(toolGate(1))
  await vi.advanceTimersByTimeAsync(bot.config.limits.maxMinutes * 60_000 * 2)
  expect(sent).toEqual([])
  expect(statusOf(run)).toBe('running')
  runs.setControl(run.id, false)
  expect(verdict()).toBe('proceed')
  emit({ type: 'audit', id: 2, event: { type: 'tool.result', toolUseId: 't', name: 'shell', status: 'success', output: 'ok', durationMs: 1 } })
  expect(sent.at(-1)).toMatchObject({ event: { output: expect.stringContaining('user took control') } })
  await vi.advanceTimersByTimeAsync(bot.config.limits.maxMinutes * 60_000 + 1)
  expect(statusOf(run)).toBe('limit')
})

test('the user can allow a site directly, but not on a finished run', async () => {
  const run = await started()
  runs.allowSite(run.id, 'cdn.dev')
  expect(policy.network('cdn.dev', true)).toEqual({ allow: true })
  expect(() => runs.allowSite(run.id, '127.0.0.1')).toThrow()
  await runs.stop(run.id)
  expect(() => runs.allowSite(run.id, 'other.dev')).toThrow()
})

test('saved files are stored by their hash and recorded', async () => {
  const run = await started()
  emit({ type: 'host', id: 5, request: { kind: 'artifact', path: '/workspace/out/report.txt' } })
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'host', id: 5, message: expect.stringContaining('Saved report.txt') }))
  const event = store.runEvents(run.id).at(-1)?.event
  if (event?.type !== 'artifact.saved') throw new Error('No artifact recorded')
  expect(Buffer.from(new BlobStore(blobDir).read(event.hash)).toString()).toBe('report')
  expect(() => new BlobStore(blobDir).path('../../etc/passwd')).toThrow()
})

test('many blocked sites make one note', async () => {
  await started()
  for (const host of ['a.dev', 'b.dev']) policy.logRequest({ host, method: 'CONNECT', path: null }, policy.network(host, true), true)
  emit({ type: 'audit', id: 1, event: { type: 'tool.result', toolUseId: 't', name: 'browser', status: 'success', output: 'page', durationMs: 1 } })
  const { event } = sent.at(-1) as { event: { output: string } }
  expect(event.output).toContain('Blocked a.dev, b.dev: not allowed sites')
  expect(event.output.match(/Mithril:/g)).toHaveLength(1)
})

test('page parts can be allowed for browsing bots, but never against the user’s wishes', async () => {
  const parts = { ...DEFAULT_POLICY, 'network.pageContent': 'allow' } as const
  configure({ policy: parts })
  await started()
  expect(policy.network('cdn.dev', true).allow).toBe(true)
  expect(policy.network('cdn.dev', false).allow).toBe(false)
  for (const { id } of store.pendingApprovals()) runs.decide(id, false)
  expect(policy.network('cdn.dev', true).allow).toBe(false)
})

test('blocking other sites also blocks page parts', async () => {
  configure({ policy: { ...DEFAULT_POLICY, 'network.pageContent': 'allow', 'network.newDomain': 'deny' } })
  await started()
  expect(policy.network('cdn.dev', true).allow).toBe(false)
})

test('command rules hold whatever the shell policy says, and also cover reading files', async () => {
  bot = store.saveBot(bot.id, { ...bot.config, commands: { only: ['git', 'cat'], never: ['*.env'] } })
  await started()
  const ask = (name: string, input: object) => {
    emit({ type: 'gate', id: 1, request: { kind: 'tool', toolUseId: 'step:x', name, input } })
    return sent.at(-1)
  }
  expect(ask('shell', { command: 'git status' })).toMatchObject({ verdict: { verdict: 'proceed' } })
  expect(ask('shell', { command: 'git status; ls' })).toMatchObject({ verdict: { verdict: 'deny', reason: expect.stringContaining('may only run') } })
  expect(ask('shell', { command: 'cat .env' })).toMatchObject({ verdict: { verdict: 'deny', reason: expect.stringContaining('*.env') } })
  expect(ask('save_artifact', { path: '/workspace/.env' })).toMatchObject({ verdict: { verdict: 'deny' } })
  expect(ask('save_artifact', { path: '/workspace/a.pdf' })).toMatchObject({ verdict: { verdict: 'proceed' } })
  expect(ask('browser', { action: 'open', url: 'file:///workspace/%2Eenv' })).toMatchObject({ verdict: { verdict: 'deny' } })
  expect(sent[0]).toMatchObject({ type: 'start', briefing: expect.stringContaining('The only shell commands you may run are: git, cat.') })
})

test('a program can use a computer only while it is under control, and what it does is logged without secrets', async () => {
  bot = store.saveBot(bot.id, { ...bot.config, secrets: ['TOKEN'] })
  sandbox.exec = async () => ({ exitCode: 0, output: `x ${SECRET}`, timedOut: false })
  const run = await started()
  const use = () => runs.useComputer(run.id, { tool: 'shell', input: { command: 'ls' }, timeoutSec: 5 })
  await expect(use()).rejects.toThrow('Take control')
  runs.setControl(run.id, true)
  expect(await use()).toEqual({ ok: true, text: expect.stringContaining('[exit code 0]'), image: null })
  const events = store.runEvents(run.id).map(({ event }) => event)
  expect(events.slice(-2)).toMatchObject([{ type: 'tool.call', name: 'shell' }, { type: 'tool.result', status: 'success' }])
  expect(JSON.stringify([events, await use()])).not.toContain('canary')
})

test('at the monthly limit no agent starts, and a running one stops before its next model call', async () => {
  const run = await started()
  emit({ type: 'gate', id: 1, request: { kind: 'model' } })
  expect(sent.at(-1)).toMatchObject({ type: 'verdict', verdict: { verdict: 'proceed' } })
  overspent = 'Limit for this month'
  emit({ type: 'gate', id: 2, request: { kind: 'tool', toolUseId: 't', name: 'memory', input: {} } })
  expect(sent.at(-1)).toMatchObject({ id: 2, verdict: { verdict: 'proceed' } })
  emit({ type: 'gate', id: 3, request: { kind: 'model' } })
  await vi.waitFor(() => expect(statusOf(run)).toBe('limit'))
  expect(sent.at(-1)).not.toMatchObject({ id: 3 })
  expect(() => runs.start(bot, 'again')).toThrow('Limit for this month')
  // The user can still use the computer.
  const visit = runs.openComputer(bot)
  await vi.waitFor(() => expect(sandbox.start).toHaveBeenCalledTimes(2))
  await runs.stop(visit.id)
  blocked = 'Not restored yet'
  expect(() => runs.openComputer(bot)).toThrow('Not restored yet')
})

test('a run stops when its computer holds too much', async () => {
  const run = await started()
  await runs.checkDisks()
  expect(statusOf(run)).toBe('running')
  sandbox.diskUse = async (ids) => new Map(ids.map((id) => [id, 21e9]))
  await runs.checkDisks()
  await vi.waitFor(() => expect(statusOf(run)).toBe('limit'))
  expect(store.getRun(run.id)?.reason).toContain('21.0 GB')
})

const typesOf = (run: Run) => store.runEvents(run.id).map(({ event }) => event.type)

test('a message to a running bot is logged, delivered once, and refused once the bot is ending', async () => {
  const run = await started()
  expect(runs.say(run.id, 'Skip that site').id).toBe(run.id)
  emit({ type: 'gate', id: 1, request: { kind: 'model' } })
  expect(sent.at(-1)).toMatchObject({ type: 'verdict', verdict: { verdict: 'proceed', messages: ['Skip that site'] } })
  emit({ type: 'gate', id: 2, request: { kind: 'model' } })
  expect(sent.at(-1)).toEqual({ type: 'verdict', id: 2, verdict: { verdict: 'proceed' } })
  expect(typesOf(run).filter((type) => type === 'user.message' || type === 'messages.read')).toEqual(['user.message', 'messages.read'])
  emit({ type: 'gate', id: 3, request: { kind: 'end' } })
  expect(() => runs.say(run.id, 'Too late')).toThrow(/just ending/)
})

test('a message with a key in it is not logged with the key', async () => {
  const run = await started()
  runs.say(run.id, `Use ${KEY}`)
  expect(JSON.stringify([store.runEvents(run.id), published])).not.toContain(KEY)
})

test('a follow-up starts a new run from the conversation of the finished one', async () => {
  const run = await started()
  emit({ type: 'conversation', conversation: { data: { messages: [`secret ${KEY}`] } } })
  emit({ type: 'done', status: 'completed', reason: null })
  await vi.waitFor(() => expect(statusOf(run)).toBe('completed'))
  expect(store.getRun(run.id)?.hasConversation).toBe(true)
  expect(JSON.stringify(store.conversationOf(run.id))).not.toContain(KEY)
  sent = []
  const next = runs.say(run.id, 'Make it shorter')
  expect(next).toMatchObject({ continues: run.id, task: 'Make it shorter' })
  await vi.waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0]).toMatchObject({ type: 'start', task: 'Make it shorter', earlier: { data: { messages: ['secret [redacted]'] } } })
})

test('stopping a run waits a moment for its conversation, and nothing new begins meanwhile', async () => {
  const run = await started()
  const stopping = runs.stop(run.id)
  await vi.waitFor(() => expect(sent.at(-1)).toEqual({ type: 'stop' }))
  emit({ type: 'gate', id: 5, request: { kind: 'model' } })
  expect(sent.at(-1)).toEqual({ type: 'stop' })
  emit({ type: 'conversation', conversation: { data: {} } })
  emit({ type: 'done', status: 'stopped', reason: null })
  await stopping
  expect(store.getRun(run.id)).toMatchObject({ status: 'stopped', reason: 'Stopped by you', hasConversation: true })
})

test('only the latest conversations are kept, and they go with the bot', () => {
  const made = Array.from({ length: 22 }, () => store.createRun(bot, 'x'))
  for (const run of made) store.saveConversation(run, {})
  expect(made.filter((run) => store.getRun(run.id)?.hasConversation)).toHaveLength(20)
  store.deleteBot(bot.id)
  expect(made.some((run) => store.getRun(run.id)?.hasConversation)).toBe(false)
})

test('“always allow” saves a narrow rule that counts right away, and never opens what is blocked', async () => {
  bot = store.saveBot(bot.id, { ...bot.config, policy: { ...DEFAULT_POLICY, shell: 'ask' } })
  const run = await started()
  const ask = (command: string, id: string) => {
    emit({ type: 'gate', id: 1, request: { kind: 'tool', toolUseId: id, name: 'shell', input: { command } } })
    return sent.at(-1)
  }
  expect(ask('git status', 'a')).toMatchObject({ verdict: { verdict: 'pause' } })
  const [approval] = store.pendingApprovals()
  runs.allowAlways(approval?.id ?? '')
  runs.decide(approval?.id ?? '', true)
  expect(store.getBot(bot.id)?.config.always.commands).toEqual(['git status'])
  expect(ask('git status', 'b')).toMatchObject({ verdict: { verdict: 'proceed' } })
  expect(ask('git status && rm -rf x', 'c')).toMatchObject({ verdict: { verdict: 'pause' } })
  expect(ask('git status > notes', 'd')).toMatchObject({ verdict: { verdict: 'pause' } })
  await runs.stop(run.id)
  bot = store.saveBot(bot.id, { ...bot.config, always: { commands: ['git status'], secrets: [], tools: [] }, policy: { ...DEFAULT_POLICY, shell: 'deny' } })
  sent = []
  await started()
  expect(ask('git status', 'e')).toMatchObject({ verdict: { verdict: 'deny' } })
})

test('software is installed before the computer starts, and stopping gives it up', async () => {
  const software = { apt: ['ffmpeg'], pip: [], npm: [] }
  bot = store.saveBot(bot.id, { ...bot.config, sandbox: { ...bot.config.sandbox, software } })
  sandbox.hasSoftware = async () => false
  let aborted = false
  sandbox.install = (_software, signal) =>
    new Promise((_resolve, reject) => signal?.addEventListener('abort', () => {
      aborted = true
      reject(new Error('aborted'))
    }))
  const run = runs.start(bot, 'task')
  await vi.waitFor(() => expect(typesOf(run)).toContain('software.installing'))
  await runs.stop(run.id)
  await vi.waitFor(() => expect(store.getRun(run.id)).toMatchObject({ status: 'stopped', reason: 'Stopped by you' }))
  expect(aborted).toBe(true)
  expect(sandbox.start).not.toHaveBeenCalled()
  sandbox.install = async () => Promise.reject(new Error('Unable to locate package ffmpeg'))
  const failing = runs.start(bot, 'task')
  await vi.waitFor(() => expect(store.getRun(failing.id)).toMatchObject({ status: 'failed', reason: 'Unable to locate package ffmpeg' }))
})

test('an agent gets the reference files of its bot, and more room for its conversation', async () => {
  bot = store.saveBot(bot.id, { ...bot.config, instructions: 'Be brief', files: [{ name: 'api.md', use: 'always', text: `GET /owls${' '.repeat(4000)}.` }] })
  await started()
  const start = sent[0]
  if (start?.type !== 'start') throw new Error('Not started')
  expect(start.instructions).toMatch(/^Be brief\n[^]*<file name="api.md">\nGET \/owls/)
  expect(start.models.candidates[0]?.condenseAt).toBeGreaterThan(51_000)
})

test('files to look up are placed on the computer, and the others are not', async () => {
  egressRoot = join(blobDir, 'runs')
  runs = manager()
  bot = store.saveBot(bot.id, { ...bot.config, files: [{ name: 'big.md', use: 'lookup', text: 'GET /owls' }, { name: 'small.md', use: 'always', text: 'GET /mice' }] })
  const run = await started()
  const referenceDir = join(egressRoot, run.id, 'reference')
  expect(sandbox.start).toHaveBeenCalledWith(expect.objectContaining({ referenceDir }))
  expect(readdirSync(referenceDir)).toEqual(['big.md'])
  expect(readFileSync(join(referenceDir, 'big.md'), 'utf8')).toBe('GET /owls')
  const start = sent[0]
  expect(start?.type === 'start' && start.instructions).toMatch(/GET \/mice[^]*"\/reference\/big.md"/)
})
