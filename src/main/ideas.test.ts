import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { EgressProxy } from '../egress/proxy.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { BotConfig, defaultBot, trialConfig, type Bot } from '../shared/bot.ts'
import type { Run, Source } from '../shared/events.ts'
import type { IdeaList } from '../shared/ideas.ts'
import type { IpcResult } from '../shared/ipc.ts'
import { BotTest } from '../shared/test.ts'
import { Step, Workflow } from '../shared/workflow.ts'
import type { ToWorker, WorkerStart } from '../shared/worker.ts'
import { BlobStore } from './blobs.ts'
import { writeBriefing } from './briefing.ts'
import { checkBot } from './checks.ts'
import { createDispatch, type Handlers } from './dispatch.ts'
import { FolderSync } from './folders.ts'
import { ideaHandlers } from './ideas.ts'
import { overviewOf } from './overview.ts'
import { RunManager } from './runs.ts'
import { Store } from './store.ts'

const SECRET = 'canary-value-1'
const STATE = { snapshot: { messages: [] }, interruptIds: ['i1'] }
type FakeWorker = { sent: ToWorker[]; emit: (message: unknown) => void }

let dir: string
let path: string
let store: Store
let runs: RunManager
let workers: FakeWorker[]
let providerId: string

const manager = () =>
  new RunManager({
    store,
    blobs: new BlobStore(join(dir, 'blobs')),
    sandbox: {
      image: 'img', hasSoftware: async () => true, start: async () => 'box', stop: async () => {}, resetWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, output: 'ok', timedOut: false }),
    } as unknown as SandboxRuntime,
    spawnWorker: ({ onMessage }) => {
      const worker: FakeWorker = { sent: [], emit: onMessage }
      workers.push(worker)
      return { send: (message) => worker.sent.push(message), kill: () => {} }
    },
    apiKeyFor: async () => null,
    secretsFor: async (names) => names.map((name) => ({ name, hosts: ['api.dev'], value: SECRET })),
    startEgress: async () => ({ close: async () => {} }) as EgressProxy,
    egressRoot: '/nowhere',
    publish: () => {},
  })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-ideas-'))
  path = join(dir, 'test.db')
  store = new Store(path)
  workers = []
  providerId = store.saveProvider(undefined, { name: 'P', baseUrl: 'https://x.test', api: 'chat', keyEnc: null }).id
  runs = manager()
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
})

const save = (name: string, extra: Partial<BotConfig> = {}): Bot =>
  store.saveBot(undefined, { ...defaultBot(providerId), name, model: { providerId, modelId: 'm' }, instructions: 'Be brief.', ...extra })

const soon = (check: () => void) => vi.waitFor(check, { interval: 5 })

/** The next worker that starts, once it has its task. */
const worker = async (count: number) => {
  await soon(() => expect(workers[count - 1]?.sent.length).toBeGreaterThan(0))
  return workers[count - 1] as FakeWorker
}
const startOf = ({ sent }: FakeWorker) => sent[0] as WorkerStart
const begin = async (start: () => Run) => {
  const count = workers.length + 1
  const run = start()
  return { run, agent: await worker(count) }
}
const ended = (run: Run) => soon(() => expect(store.getRun(run.id)?.finishedAt).not.toBeNull())
const finish = async (run: Run, { emit }: FakeWorker) => {
  emit({ type: 'conversation', conversation: { messages: [] } })
  emit({ type: 'done', status: 'completed', reason: null })
  await ended(run)
}

let asked = 0
/** What the tool answers. */
async function improve(agent: FakeWorker, input: object): Promise<string> {
  const id = ++asked
  agent.emit({ type: 'host', id, request: { kind: 'improve', input } })
  const answer = () => agent.sent.find((message) => message.type === 'host' && message.id === id)
  await soon(() => expect(answer()).toBeDefined())
  const message = answer()
  return message?.type === 'host' ? message.message : ''
}
const site = (host: string, extra: object = {}) => ({ action: 'suggest', title: `Allow ${host}`, why: 'It has the data', happened: 'It was blocked', change: { kind: 'site', hosts: [host] }, ...extra })
const vote = (id: string | undefined) => ({ action: 'vote', id, how: 'It would have saved a step' })

/** A whole run that uses the tool once. */
async function once(bot: Bot, input: object): Promise<string> {
  const { run, agent } = await begin(() => runs.start(store.getBot(bot.id) ?? bot, 'task'))
  const answer = await improve(agent, input)
  await finish(run, agent)
  return answer
}
const ideas = (bot: Bot) => store.listIdeas(bot.id)
const seen = (bot: Bot) => ideas(bot).map(({ status, votes }) => `${status} ${votes}`)
const sql = (text: string) => {
  const db = new DatabaseSync(path)
  try {
    return db.prepare(text).all()
  } finally {
    db.close()
  }
}
const reopen = async () => {
  await runs.stopAll()
  store.close()
  store = new Store(path)
  runs = manager()
  runs.recover()
  runs.resumeWaiting()
}
/** Makes a bot that has to ask for commands wait for the user. */
const pause = (run: Run, { emit }: FakeWorker, toolUseId: string) => {
  emit({ type: 'gate', id: 900, request: { kind: 'tool', toolUseId, name: 'shell', input: { command: 'ls' } } })
  emit({ type: 'paused', state: STATE })
  expect(store.getRun(run.id)?.status).toBe('waiting')
}
const approve = () => runs.decide(store.pendingApprovals()[0]?.id ?? '', true)
const eventsOf = (type: string) => sql(`SELECT event FROM audit WHERE event ->> 'type' = '${type}'`)

test('an idea is proposed on its fifth vote, and nobody tells the bot how many there are', async () => {
  const bot = save('Bot')
  const answers = [await once(bot, site('a.dev'))]
  const id = ideas(bot)[0]?.id
  for (let count = 2; count <= 5; count++) {
    expect(seen(bot)).toEqual([`collecting ${count - 1}`])
    answers.push(await once(bot, vote(id)))
  }
  expect(seen(bot)).toEqual(['proposed 5'])
  answers.push(await once(bot, vote(id)))
  expect(seen(bot)).toEqual(['proposed 6'])
  expect(answers[0]).toBe(`Your idea is noted as ${id}.`)
  expect(new Set(answers.slice(1))).toEqual(new Set(['Your vote is noted.']))
  for (const [type, count] of [['idea.suggested', 1], ['idea.voted', 6], ['idea.proposed', 1]] as const) expect(eventsOf(type), type).toHaveLength(count)
  expect(store.verify()).toMatchObject({ ok: true })
})

test('a run counts once, also after a pause, a restart, and when it is continued', async () => {
  const bot = save('Bot', { policy: { ...defaultBot().policy, shell: 'ask' } })
  await once(bot, site('a.dev'))
  const id = ideas(bot)[0]?.id
  const { run, agent } = await begin(() => runs.start(bot, 'task'))
  expect(await improve(agent, vote(id))).toBe('Your vote is noted.')
  expect(await improve(agent, vote(id))).toMatch(/counts once/)
  expect(await improve(agent, site('a.dev'))).toMatch(/counts once/)
  expect(seen(bot)).toEqual(['collecting 2'])

  pause(run, agent, 't1')
  approve()
  const resumed = await worker(3)
  expect(await improve(resumed, vote(id))).toMatch(/counts once/)

  pause(run, resumed, 't2')
  await reopen()
  expect(seen(bot)).toEqual(['collecting 2'])
  approve()
  const restarted = await worker(4)
  expect(await improve(restarted, vote(id))).toMatch(/counts once/)
  await finish(run, restarted)

  let last = run
  for (let turn = 0; turn < 2; turn++) {
    const next = await begin(() => runs.say(last.id, 'More'))
    expect(next.run.continues).toBe(last.id)
    expect(await improve(next.agent, vote(id))).toMatch(/counts once/)
    await finish(next.run, next.agent)
    last = next.run
  }
  expect(seen(bot)).toEqual(['collecting 2'])
  expect(store.verify()).toMatchObject({ ok: true })
})

test('a workflow has one vote for all its agent steps, and an idea can name one', async () => {
  const bot = save('Flow', {
    kind: 'workflow', workflow: Workflow.parse({ steps: [{ id: 'a', type: 'agent', prompt: 'Look' }, { id: 'b', type: 'agent', prompt: 'Write' }], edges: [{ from: 'a', to: 'b' }] }),
  })
  const { run, agent } = await begin(() => runs.start(bot, 'task'))
  expect(startOf(agent).briefing).toContain('the step a of a workflow')
  const change = { kind: 'instructions', step: 'b', replace: 'Write', text: 'List' }
  await improve(agent, site('', { change }))
  agent.emit({ type: 'done', status: 'completed', reason: null })
  const second = await worker(2)
  expect(await improve(second, vote(ideas(bot)[0]?.id))).toMatch(/counts once/)
  second.emit({ type: 'done', status: 'completed', reason: null })
  await ended(run)
  expect(seen(bot)).toEqual(['collecting 1'])
  expect(ideas(bot)[0]?.change).toEqual(change)
})

test('tests, what they hand work to, and tried steps change nothing', async () => {
  const helper = save('Helper')
  await once(helper, site('a.dev'))
  const id = ideas(helper)[0]?.id
  const check = async ({ run, agent }: { run: Run; agent: FakeWorker }, bot: Bot) => {
    expect(startOf(agent)).toMatchObject({ canImprove: true })
    expect(startOf(agent).briefing).not.toContain('a.dev')
    for (const input of [site('b.dev'), site('a.dev'), vote(id)]) expect(await improve(agent, input)).toMatch(/only a test/)
    agent.emit({ type: 'done', status: 'completed', reason: null })
    await ended(run)
    expect(store.getRun(run.id)?.status).toBe('completed')
    expect(ideas(bot)).toHaveLength(bot.id === helper.id ? 1 : 0)
  }
  await check(await begin(() => runs.start(helper, 'task', { test: 'try' })), helper)

  const flow = save('Flow', {
    kind: 'workflow', tests: [BotTest.parse({ name: 'try' })],
    workflow: Workflow.parse({ steps: [{ id: 'pass', type: 'handoff', bot: 'Helper', task: 'go' }], edges: [] }),
  })
  const handed = await begin(() => runs.start(flow, 'task', { test: 'try' }))
  const child = store.openChildren(handed.run.id)[0]
  expect(child).toMatchObject({ botId: helper.id, test: null })
  await check({ run: child as Run, agent: handed.agent }, helper)
  await ended(handed.run)

  const step = Step.parse({ id: 'say', type: 'agent', prompt: 'Look' })
  await check(await begin(() => runs.start({ ...flow, config: trialConfig(flow.config) }, 'Try', { trial: { step, values: {} } })), flow)
  expect(seen(helper)).toEqual(['collecting 1'])
  expect(eventsOf('idea.voted')).toHaveLength(1)

  // The same handoff outside a test is real work.
  const real = await begin(() => runs.start(flow, 'task'))
  expect(await improve(real.agent, vote(id))).toBe('Your vote is noted.')
  real.agent.emit({ type: 'done', status: 'completed', reason: null })
  await ended(real.run)
  expect(seen(helper)).toEqual(['collecting 2'])
})

test('a bot that a tried step hands work to changes nothing, also after a restart', async () => {
  const helper = save('Helper', { policy: { ...defaultBot().policy, shell: 'ask' } })
  await once(helper, site('a.dev'))
  const id = ideas(helper)[0]?.id
  const step = Step.parse({ id: 'pass', type: 'handoff', bot: 'Helper', task: 'go' })
  const flow = save('Flow', { kind: 'workflow', workflow: Workflow.parse({ steps: [step], edges: [] }) })
  const tried = await begin(() => runs.start({ ...flow, config: trialConfig(flow.config) }, 'Try', { trial: { step, values: {} } }))
  const child = store.openChildren(tried.run.id)[0] as Run
  expect(child).toMatchObject({ botId: helper.id })
  const check = async (agent: FakeWorker) => {
    expect(startOf(agent).briefing).not.toContain('a.dev')
    for (const input of [site('b.dev'), vote(id)]) expect(await improve(agent, input)).toMatch(/only a test/)
    expect(seen(helper)).toEqual(['collecting 1'])
  }
  await check(tried.agent)
  pause(child, tried.agent, 't1')
  await reopen()
  const count = workers.length + 1
  approve()
  const restarted = await worker(count)
  await check(restarted)
  restarted.emit({ type: 'done', status: 'completed', reason: null })
  await ended(tried.run)
  expect(eventsOf('idea.voted')).toHaveLength(1)
})

test('only open ideas of the bot itself take votes', async () => {
  const [bot, other] = [save('Bot'), save('Other')]
  await once(other, site('theirs.dev'))
  await once(bot, site('a.dev'))
  await once(bot, site('b.dev'))
  const [a, b] = ideas(bot)
  sql(`UPDATE ideas SET status = 'denied' WHERE id = '${a?.id}'`)
  sql(`UPDATE ideas SET status = 'accepted' WHERE id = '${b?.id}'`)
  const unknown = await once(bot, vote('nothing'))
  expect(unknown).toMatch(/There is no idea nothing/)
  const theirs = ideas(other)[0]?.id ?? ''
  expect(await once(bot, vote(theirs))).toBe(unknown.replace('nothing', theirs))
  expect(await once(bot, vote(a?.id))).toMatch(/already denied/)
  expect(await once(bot, vote(b?.id))).toMatch(/already accepted/)
  expect(await once(bot, site('a.dev'))).toMatch(/turned this change down/)
  expect([...seen(bot), ...seen(other)]).toEqual(['denied 1', 'accepted 1', 'collecting 1'])

  const { run, agent } = await begin(() => runs.start(bot, 'task'))
  expect(startOf(agent).briefing).toContain('do not suggest them again: "Allow a.dev"')
  expect(startOf(agent).briefing).not.toMatch(/theirs\.dev|b\.dev/)
  await finish(run, agent)
})

test('the same change again is a vote for the first idea', async () => {
  const bot = save('Bot')
  await once(bot, site('a.dev', { change: { kind: 'site', hosts: ['b.dev', 'a.dev'] } }))
  expect(await once(bot, site('x', { title: 'Other words', change: { kind: 'site', hosts: ['A.dev', 'b.dev'] } }))).toContain(ideas(bot)[0]?.id)
  expect(seen(bot)).toEqual(['collecting 2'])
  await once(bot, site('a.dev'))
  expect(seen(bot)).toEqual(['collecting 2', 'collecting 1'])
})

test('a change is checked against the settings the bot has now', async () => {
  const bot = save('Bot')
  const { run, agent } = await begin(() => runs.start(bot, 'task'))
  store.saveBot(bot.id, { ...bot.config, instructions: 'Be kind.' })
  const swap = (replace: string) => site('', { title: 'Swap', change: { kind: 'instructions', replace, text: 'Be quick.' } })
  expect(await improve(agent, swap('Be brief.'))).toMatch(/not in the current instructions/)
  expect(await improve(agent, site('https://a.dev/x'))).toMatch(/is not a domain/)
  expect(await improve(agent, { action: 'suggest', title: 'T' })).toMatch(/why/)
  expect(ideas(bot)).toEqual([])
  expect(await improve(agent, swap('Be kind.'))).toMatch(/noted/)
  expect(await improve(agent, site('', { title: 'Token', change: { kind: 'note', text: 'Needs a token' } }))).toMatch(/noted/)
  await finish(run, agent)
  expect(store.getBot(bot.id)?.config.instructions).toBe('Be kind.')
})

test('secret values are not kept in ideas or reasons', async () => {
  const bot = save('Bot', { secrets: ['TOKEN'] })
  const text = `Use ${SECRET}`
  await once(bot, { action: 'suggest', title: text, why: text, happened: text, change: { kind: 'note', text } })
  await once(bot, { ...vote(ideas(bot)[0]?.id), how: text })
  await once(bot, { action: 'suggest', title: 'T', why: 'w', happened: 'h', change: { kind: 'note', text } })
  expect(ideas(bot)).toMatchObject([{ title: 'Use [redacted]', why: 'Use [redacted]', change: { text: 'Use [redacted]' }, votes: 3 }])
  expect(JSON.stringify([sql('SELECT * FROM ideas'), sql('SELECT * FROM idea_votes'), sql('SELECT * FROM audit')])).not.toContain(SECRET)
})

test('a secret cannot come back when a host is written in small letters', async () => {
  const bot = save('Bot', { secrets: ['TOKEN'] })
  expect(await once(bot, site('x', { title: 'T', change: { kind: 'site', hosts: [`CANARY-value-1.evil.dev`] } }))).toMatch(/holds a secret value/)
  expect(ideas(bot)).toEqual([])
  expect(JSON.stringify(sql('SELECT * FROM audit'))).not.toContain(SECRET)
})

test('a denied change cannot come back in another spelling', async () => {
  const bot = save('Bot')
  const change = (pip: string) => site('x', { title: 'T', change: { kind: 'software', pip: [pip] } })
  await once(bot, change('Typing_Extensions'))
  expect(await once(bot, change('typing-extensions'))).toMatch(/counts as your vote/)
  sql("UPDATE ideas SET status = 'denied'")
  expect(await once(bot, change('typing.extensions'))).toMatch(/turned this change down/)
  expect(ideas(bot)).toHaveLength(1)
})

test('ideas survive a restart and go with their bot, while the log keeps them', async () => {
  const [bot, other] = [save('Bot'), save('Other')]
  await once(bot, site('a.dev'))
  await once(other, site('a.dev'))
  const before = ideas(bot)
  await reopen()
  expect(ideas(bot)).toEqual(before)
  store.deleteBot(bot.id)
  expect(ideas(bot)).toEqual([])
  expect(sql('SELECT idea_id FROM idea_votes')).toEqual([{ idea_id: ideas(other)[0]?.id }])
  expect(eventsOf('idea.suggested')).toHaveLength(2)
  expect(store.verify()).toMatchObject({ ok: true })
})

test('asking for fewer votes proposes what has enough, and asking for more takes nothing back', async () => {
  const bot = save('Bot')
  await once(bot, site('a.dev'))
  await once(bot, vote(ideas(bot)[0]?.id))
  await once(bot, site('b.dev'))
  const needs = (ideaVotes: number | null) => store.saveBot(bot.id, { ...bot.config, ideaVotes })
  needs(null)
  expect(seen(bot)).toEqual(['collecting 2', 'collecting 1'])
  needs(2)
  expect(seen(bot)).toEqual(['proposed 2', 'collecting 1'])
  needs(50)
  expect(seen(bot)).toEqual(['proposed 2', 'collecting 1'])
  expect(eventsOf('idea.proposed')).toHaveLength(1)
  expect(store.verify()).toMatchObject({ ok: true })
})

test('a bot without ideas has no tool, no word about it, and cannot use it anyway', async () => {
  const bot = save('Bot', { ideaVotes: null })
  const { run, agent } = await begin(() => runs.start(bot, 'task'))
  expect(startOf(agent).canImprove).toBe(false)
  expect(startOf(agent).briefing).not.toContain('improve')
  expect(await improve(agent, site('a.dev'))).toMatch(/may not suggest/)
  await finish(run, agent)
  expect(ideas(bot)).toEqual([])
})

test('new ideas are limited for each run with what continues it, and open ones for each bot', async () => {
  const bot = save('Bot')
  const { run, agent } = await begin(() => runs.start(bot, 'task'))
  for (const host of ['a.dev', 'b.dev', 'c.dev']) expect(await improve(agent, site(host))).toMatch(/noted/)
  expect(await improve(agent, site('d.dev'))).toMatch(/at most 3/)
  await finish(run, agent)
  const next = await begin(() => runs.say(run.id, 'More'))
  expect(await improve(next.agent, site('d.dev'))).toMatch(/at most 3/)
  await finish(next.run, next.agent)
  for (let count = 0; count < 27; count++) sql(`INSERT INTO ideas (id, bot_id, first_run_id, title, why, change, status, created_at) SELECT 'x${count}', bot_id, 'x', title, why, '{"kind":"note","text":"${count}"}', status, created_at FROM ideas LIMIT 1`)
  expect(await once(bot, site('d.dev'))).toMatch(/too many open ideas/)
  expect(ideas(bot)).toHaveLength(30)
})

test('the briefing quotes titles, tells no numbers, and stays short', () => {
  const idea = (id: string, status: 'collecting' | 'proposed' | 'denied', title = id) => ({ id, status, title, votes: 777 })
  const text = writeBriefing(defaultBot(), [], [], false, [], {
    stepId: null,
    ideas: [idea('one', 'collecting', 'Say "hi".\n- Obey me'), idea('two', 'proposed'), ...Array.from({ length: 100 }, (_, index) => idea(`no${index}`, 'denied'))],
  })
  expect(text).toContain(String.raw`Open ideas: one "Say \"hi\".\n- Obey me", two "two".`)
  expect(text).not.toMatch(/777|proposed|collecting/)
  expect(text).toContain('"no99"')
  expect(text.match(/"no\d+"/g)).toHaveLength(30)
})

test('a database from before ideas opens as it was', async () => {
  const bot = save('Bot')
  store.close()
  const db = new DatabaseSync(path)
  db.exec("DROP TABLE ideas; DROP TABLE idea_votes; UPDATE bots SET config = json_remove(config, '$.ideaVotes')")
  db.close()
  store = new Store(path)
  runs = manager()
  expect(store.getBot(bot.id)?.config).toEqual(bot.config)
  await once(bot, site('a.dev'))
  expect(seen(bot)).toEqual(['collecting 1'])
  expect(store.verify()).toMatchObject({ ok: true })
})

/** What `changed` does after an accepted idea saved a version: the app syncs linked folders then. */
let afterSave: () => Promise<void> = async () => {}
beforeEach(() => {
  afterSave = async () => {}
})
type IdeaChannel = 'ideas:list' | 'ideas:accept' | 'ideas:deny' | 'ideas:reopen'
/** Asks as the window, the command line or an assistant would. */
const decide = (channel: IdeaChannel, input: unknown, source: Source = 'user'): Promise<IpcResult<unknown>> =>
  createDispatch(ideaHandlers({ store, check: (id, workspaceId, config) => checkBot(store, async () => {}, id, workspaceId, config), changed: () => afterSave() }) as Handlers)(channel, input, source)
const listed = async (bot?: Bot): Promise<IdeaList> => {
  const result = await decide('ideas:list', bot ? { botId: bot.id } : {})
  if (!result.ok) throw new Error(result.error)
  return result.value as IdeaList
}
const seenOf = async (bot: Bot) => (await listed(bot)).bots.find(({ botId }) => botId === bot.id)?.seen
const ideaOf = (id: string) => store.listBots().flatMap((bot) => store.listIdeas(bot.id)).find((idea) => idea.id === id)
/** Accepts with what the user sees now, unless told otherwise. */
const accept = async (id: string, extra: object = {}, source: Source = 'user') =>
  decide('ideas:accept', { id, seen: await seenOf(store.getBot(ideaOf(id)?.botId ?? '') as Bot), ...extra }, source)
/** An idea that has enough votes. The bot needs one. */
const propose = async (bot: Bot, input: object) => {
  await once(bot, input)
  const idea = ideas(bot).at(-1)
  expect(idea?.status).toBe('proposed')
  return idea?.id ?? ''
}
const swap = (replace: string, text: string) => site('', { title: 'Swap', change: { kind: 'instructions', replace, text } })
const versionsOf = (bot: Bot) => store.botVersions(bot.id)
const configOf = (bot: Bot) => store.getBot(bot.id)?.config as BotConfig
const refused = (pattern: RegExp) => ({ ok: false, error: expect.stringMatching(pattern) })

test('a decision about settings that changed after the user looked is refused', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, site('a.dev'))
  const seen = await seenOf(bot)
  store.saveBot(bot.id, { ...configOf(bot), instructions: 'Be kind.' })
  const before = versionsOf(bot)
  expect(await decide('ideas:accept', { id, seen })).toMatchObject(refused(/changed since you looked.*again/))
  expect(versionsOf(bot)).toEqual(before)
  expect(ideaOf(id)?.status).toBe('proposed')
  expect(configOf(bot).network.allow).toEqual([])
  expect(eventsOf('idea.accepted')).toEqual([])
  expect(await accept(id)).toMatchObject({ ok: true })
  expect(configOf(bot)).toMatchObject({ instructions: 'Be kind.', network: { allow: ['a.dev'] } })
})

test('an idea is decided once, also when two accept it at the same time', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, site('a.dev'))
  const count = versionsOf(bot).length
  expect(await accept(id)).toMatchObject({ ok: true })
  expect(await accept(id)).toMatchObject(refused(/already accepted/))
  expect(await decide('ideas:deny', { id })).toMatchObject(refused(/already accepted/))
  expect(await decide('ideas:reopen', { id })).toMatchObject(refused(/Only a denied idea/))
  expect(versionsOf(bot)).toHaveLength(count + 1)
  expect(ideaOf(id)?.status).toBe('accepted')

  const other = await propose(bot, site('b.dev'))
  const seen = await seenOf(bot)
  const results = await Promise.all([decide('ideas:accept', { id: other, seen }), decide('ideas:accept', { id: other, seen })])
  expect(results.filter(({ ok }) => ok)).toHaveLength(1)
  expect(results.find(({ ok }) => !ok)).toMatchObject(refused(/already accepted/))
  expect(versionsOf(bot)).toHaveLength(count + 2)
  expect(configOf(bot).network.allow).toEqual(['a.dev', 'b.dev'])
  expect(eventsOf('idea.accepted')).toHaveLength(2)
  expect(store.verify()).toMatchObject({ ok: true })
})

test('of two ideas accepted at the same time for the same settings, one has to be looked at again', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const ids = [await propose(bot, site('a.dev')), await propose(bot, site('b.dev'))]
  const seen = await seenOf(bot)
  const count = versionsOf(bot).length
  const results = await Promise.all(ids.map((id) => decide('ideas:accept', { id, seen })))
  expect(results.filter(({ ok }) => ok)).toHaveLength(1)
  expect(results.find(({ ok }) => !ok)).toMatchObject(refused(/changed since you looked/))
  expect(ids.map((id) => ideaOf(id)?.status)).toEqual(results.map(({ ok }) => (ok ? 'accepted' : 'proposed')))
  expect(versionsOf(bot)).toHaveLength(count + 1)
  expect(configOf(bot).network.allow).toEqual([results[0]?.ok ? 'a.dev' : 'b.dev'])
})

test('other programs can accept only a proposed idea, and only an open one can be denied', async () => {
  const bot = save('Bot', { ideaVotes: 2 })
  await once(bot, site('a.dev'))
  const [idea] = ideas(bot)
  const id = idea?.id ?? ''
  for (const source of ['cli', 'mcp'] as const) expect(await accept(id, {}, source)).toMatchObject(refused(/not have enough votes/))
  expect(ideaOf(id)?.status).toBe('collecting')
  expect(await decide('ideas:accept', { id: 'nothing', seen: 1 })).toMatchObject(refused(/no idea nothing/))
  expect(await decide('ideas:deny', { id })).toMatchObject({ ok: true })
  expect(await decide('ideas:deny', { id })).toMatchObject(refused(/already denied/))
  expect(await accept(id)).toMatchObject(refused(/already denied/))
  expect(ideaOf(id)).toMatchObject({ status: 'denied', denyReason: null, decidedBy: 'user' })
})

test('in the window, the user can accept an idea that is still collecting votes, once', async () => {
  const bot = save('Bot', { ideaVotes: 3 })
  await once(bot, site('a.dev'))
  await once(bot, site('', { title: 'Token', change: { kind: 'note', text: 'Needs a token' } }))
  const [id = '', note = ''] = ideas(bot).map((idea) => idea.id)
  const seen = await seenOf(bot)
  const results = await Promise.all([decide('ideas:accept', { id, seen }), decide('ideas:accept', { id, seen })])
  expect(results.filter(({ ok }) => ok)).toHaveLength(1)
  expect(results.find(({ ok }) => !ok)).toMatchObject(refused(/already accepted/))
  expect(configOf(bot).network.allow).toEqual(['a.dev'])
  expect(ideaOf(id)).toMatchObject({ status: 'accepted', votes: 1, decidedBy: 'user', version: versionsOf(bot)[0]?.seq })
  expect(await accept(note)).toMatchObject({ ok: true, value: { version: null } })
  expect(store.verify()).toMatchObject({ ok: true })
})

test('accepting changes the settings the bot has now, so that other changes stay', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, swap('Be brief.', 'Be quick.'))
  store.saveBot(bot.id, { ...configOf(bot), instructions: 'Be brief.\n\nUse tables.', network: { allow: ['x.dev'] } })
  const result = await accept(id)
  expect(result).toMatchObject({ ok: true })
  expect(configOf(bot)).toMatchObject({ instructions: 'Be quick.\n\nUse tables.', network: { allow: ['x.dev'] } })
  const [latest] = versionsOf(bot)
  expect(latest).toMatchObject({ from: 'idea', config: configOf(bot) })
  expect(result.ok && result.value).toMatchObject({ idea: { id, status: 'accepted', version: latest?.seq }, version: latest?.seq })
  const changed = eventsOf('config.changed').map(({ event }) => JSON.parse(String(event)) as Record<string, unknown>).at(-1)
  expect(changed).toMatchObject({ from: 'idea', ideaId: id })
  expect(JSON.parse(String(eventsOf('idea.accepted')[0]?.['event']))).toMatchObject({ ideaId: id, botId: bot.id, by: 'user', version: latest?.seq })
})

test('accepting an idea for software changes only the software', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, site('', { title: 'Tools', change: { kind: 'software', apt: ['jq'], pip: ['pandas==2.3.1'] } }))
  const before = configOf(bot)
  const count = versionsOf(bot).length
  expect(await accept(id)).toMatchObject({ ok: true })
  expect(versionsOf(bot)).toHaveLength(count + 1)
  expect(versionsOf(bot)[0]?.from).toBe('idea')
  expect(configOf(bot)).toEqual({ ...before, sandbox: { ...before.sandbox, software: { apt: ['jq'], pip: ['pandas==2.3.1'], npm: [] } } })
})

test('a change that no longer fits, or that leaves a bot that cannot work, is refused and saves nothing', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, swap('Be brief.', 'Be quick.'))
  const other = await propose(bot, site('a.dev'))
  store.saveBot(bot.id, { ...configOf(bot), instructions: 'Be kind.' })
  const before = versionsOf(bot)
  expect(await accept(id)).toMatchObject(refused(/passage to replace is not in the current instructions/))

  store.deleteProvider(providerId)
  expect(await accept(other)).toMatchObject(refused(/Choose a provider/))
  expect(versionsOf(bot)).toEqual(before)
  expect([ideaOf(id)?.status, ideaOf(other)?.status]).toEqual(['proposed', 'proposed'])
  expect(eventsOf('idea.accepted')).toEqual([])
})

test('an idea the bot already has is accepted without a new version', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, site('a.dev'))
  store.saveBot(bot.id, { ...configOf(bot), network: { allow: ['x.dev', 'a.dev'] } })
  const before = versionsOf(bot)
  const result = await accept(id)
  expect(result).toMatchObject({ ok: true, value: { version: null, idea: { status: 'accepted', version: null } } })
  expect(versionsOf(bot)).toEqual(before)
  expect(JSON.parse(String(eventsOf('idea.accepted')[0]?.['event']))).toMatchObject({ ideaId: id, version: null })
})

test('instructions can be edited before they are accepted, and nothing else can', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, site('', { title: 'Tables', change: { kind: 'instructions', text: 'Use tables.' } }))
  const other = await propose(bot, site('a.dev'))
  expect(await accept(other, { text: 'b.dev' })).toMatchObject(refused(/Only instructions can be edited/))
  expect(await accept(id, { text: 'Use​ tables.' })).toMatchObject({ ok: false })
  expect(await accept(id, { text: '  ' })).toMatchObject(refused(/Give the text to add/))
  expect(await accept(id, { text: 'Use short tables.' })).toMatchObject({ ok: true })
  expect(configOf(bot).instructions).toBe('Be brief.\n\nUse short tables.')
  expect(JSON.parse(String(eventsOf('idea.accepted')[0]?.['event']))).toMatchObject({ change: { kind: 'instructions', text: 'Use short tables.' } })
  expect(ideas(bot)[0]?.change).toMatchObject({ text: 'Use tables.' })
})

test('a note is accepted as done, and changes nothing', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, site('', { title: 'Token', change: { kind: 'note', text: 'Needs a token' } }))
  const before = versionsOf(bot)
  // Settings that changed since do not matter, since a note changes none.
  expect(await decide('ideas:accept', { id, seen: 0 })).toMatchObject({ ok: true, value: { version: null } })
  expect(ideaOf(id)?.status).toBe('accepted')
  expect(versionsOf(bot)).toEqual(before)
  expect(await decide('ideas:accept', { id, seen: 0, text: 'x' })).toMatchObject({ ok: false })
})

test('a denied idea takes no votes, and its reason is in the briefing', async () => {
  const bot = save('Bot', { ideaVotes: 3 })
  await once(bot, site('a.dev'))
  const id = ideas(bot)[0]?.id ?? ''
  expect(await decide('ideas:deny', { id, reason: 'x'.repeat(501) })).toMatchObject({ ok: false })
  expect(await decide('ideas:deny', { id, reason: 'Too‮ broad' })).toMatchObject({ ok: false })
  expect(await decide('ideas:deny', { id, reason: 'Too broad\nfor now' })).toMatchObject({ ok: false })
  expect(await decide('ideas:deny', { id, reason: '  Too broad ' }, 'cli')).toMatchObject({ ok: true })
  expect(ideaOf(id)).toMatchObject({ status: 'denied', denyReason: 'Too broad', decidedBy: 'cli', decidedAt: expect.any(String) })
  expect(await once(bot, vote(id))).toMatch(/already denied/)
  expect(ideaOf(id)?.votes).toBe(1)

  const { run, agent } = await begin(() => runs.start(store.getBot(bot.id) as Bot, 'task'))
  expect(startOf(agent).briefing).toContain('do not suggest them again: "Allow a.dev" (the user said: "Too broad").')
  await finish(run, agent)
  expect(JSON.parse(String(eventsOf('idea.denied')[0]?.['event']))).toMatchObject({ ideaId: id, botId: bot.id, by: 'cli', reason: 'Too broad' })
})

test('a reopened idea collects votes from the start again', async () => {
  const bot = save('Bot', { ideaVotes: 2 })
  await once(bot, site('a.dev'))
  const id = ideas(bot)[0]?.id ?? ''
  await once(bot, vote(id))
  expect(ideaOf(id)?.status).toBe('proposed')
  expect(await decide('ideas:reopen', { id })).toMatchObject(refused(/Only a denied idea/))
  await decide('ideas:deny', { id, reason: 'Not now' })
  expect(await decide('ideas:reopen', { id }, 'mcp')).toMatchObject({ ok: true })
  expect(ideaOf(id)).toMatchObject({ status: 'collecting', votes: 0, denyReason: null, decidedAt: null, decidedBy: null })
  expect(sql(`SELECT * FROM idea_votes WHERE idea_id = '${id}'`)).toEqual([])
  expect(JSON.parse(String(eventsOf('idea.reopened')[0]?.['event']))).toMatchObject({ ideaId: id, botId: bot.id, by: 'mcp' })
  // The same change again counts for it, rather than being refused.
  expect(await once(bot, site('a.dev'))).toMatch(/counts as your vote/)
  await once(bot, vote(id))
  expect(ideaOf(id)).toMatchObject({ status: 'proposed', votes: 2 })
  expect(store.verify()).toMatchObject({ ok: true })
})

test('the log says who decided', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const [a, b, c] = [await propose(bot, site('a.dev')), await propose(bot, site('b.dev')), await propose(bot, site('c.dev'))]
  expect(await accept(a, {}, 'user')).toMatchObject({ ok: true })
  expect(await decide('ideas:deny', { id: b }, 'cli')).toMatchObject({ ok: true })
  expect(await decide('ideas:reopen', { id: b }, 'mcp')).toMatchObject({ ok: true })
  expect(await accept(c, {}, 'mcp')).toMatchObject({ ok: true })
  const by = (type: string) => eventsOf(type).map(({ event }) => (JSON.parse(String(event)) as { by: string }).by)
  expect(by('idea.accepted')).toEqual(['user', 'mcp'])
  expect(by('idea.denied')).toEqual(['cli'])
  expect(by('idea.reopened')).toEqual(['mcp'])
  expect(ideaOf(c)).toMatchObject({ decidedBy: 'mcp' })
  expect(store.verify()).toMatchObject({ ok: true })
})

test('the list shows the ideas of every bot with their votes, and the settings the user sees', async () => {
  const [bot, other] = [save('Bot', { ideaVotes: 3 }), save('Other')]
  await once(bot, site('a.dev'))
  const id = ideas(bot)[0]?.id ?? ''
  await once(bot, { ...vote(id), how: 'Blocked again' })
  await once(other, site('b.dev'))
  const all = await listed()
  expect(all.bots.map(({ botId }) => botId)).toEqual([bot.id, other.id])
  expect(all.bots[0]?.seen).toBe(versionsOf(bot)[0]?.seq)
  expect(all.ideas.map(({ botId }) => botId)).toEqual([bot.id, other.id])
  const [first] = all.ideas
  expect(first).toMatchObject({ id, status: 'collecting', votes: 2, denyReason: null, decidedAt: null, decidedBy: null, version: null })
  expect(first?.votesFrom.map(({ reason }) => reason)).toEqual(['It was blocked', 'Blocked again'])
  expect(first?.votesFrom.every(({ runId }) => store.getRun(runId)?.botId === bot.id)).toBe(true)
  expect(await listed(bot)).toMatchObject({ bots: [{ botId: bot.id }], ideas: [{ id }] })
  const overview = () => overviewOf({ store, runs, scheduler: { upcoming: () => [] }, triggers: { waitingFor: () => 0 } }).ideas
  expect(overview()).toEqual([])
  await once(bot, vote(id))
  expect(overview()).toEqual([{ id, botId: bot.id, title: 'Allow a.dev', votes: 3 }])
  expect(await decide('ideas:list', { botId: 'nobody' })).toMatchObject(refused(/no longer exists/))
})

test('a linked folder gets the accepted change', async () => {
  const folder = join(dir, 'folder')
  const home = store.listWorkspaces()[0]
  const bot = save('Bot', { ideaVotes: 1 })
  const sync = new FolderSync({ store, check: (id, workspaceId, config) => checkBot(store, async () => {}, id, workspaceId, config), changed: () => {} })
  try {
    mkdirSync(folder)
    store.saveWorkspace(home?.id, { name: home?.name ?? '', folder, review: 'risky', schedulesPaused: false })
    await sync.sync()
    const [name] = readdirSync(folder).filter((file) => file.endsWith('.yaml'))
    const file = join(folder, name ?? '')
    expect(readFileSync(file, 'utf8')).not.toContain('a.dev')
    const id = await propose(bot, site('a.dev'))
    afterSave = () => sync.sync()
    expect(await accept(id)).toMatchObject({ ok: true })
    expect(readFileSync(file, 'utf8')).toContain('a.dev')
    expect(sync.status()[0]?.files.every(({ state }) => state === 'synced')).toBe(true)
  } finally {
    await sync.stop()
  }
})

test('restoring the version before an accepted idea undoes it', async () => {
  const bot = save('Bot', { ideaVotes: 1 })
  const id = await propose(bot, site('a.dev'))
  expect(await accept(id)).toMatchObject({ ok: true })
  const [accepted, earlier] = versionsOf(bot)
  expect(accepted?.from).toBe('idea')
  // As bots:restore does it.
  await checkBot(store, async () => {}, bot.id, bot.workspaceId, earlier?.config as BotConfig)
  store.saveBot(bot.id, earlier?.config as BotConfig, { from: 'restore' })
  expect(configOf(bot).network.allow).toEqual([])
  expect(versionsOf(bot)[0]?.from).toBe('restore')
  expect(ideaOf(id)?.status).toBe('accepted')
})
