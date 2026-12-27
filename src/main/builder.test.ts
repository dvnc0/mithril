import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { defaultBot, type Bot } from '../shared/bot.ts'
import type { ToWorker, WorkerStart } from '../shared/worker.ts'
import { Builder } from './builder.ts'
import { checkBot } from './checks.ts'
import { Spending } from './spending.ts'
import { Store } from './store.ts'

const KEY = 'sk-canary-123456'
const YAML = 'name: Digest\nmodel: { provider: P, modelId: m }\ninstructions: Sum up the news\n'

let store: Store
let builder: Builder
let bot: Bot
let sent: ToWorker[]
let emit: (message: unknown) => void
let exit: (code: number) => void
let overspent: string | null
let model: { providerId: string; modelId: string }

const create = () =>
  new Builder({
    store,
    spawnWorker: ({ onMessage, onExit }) => {
      emit = onMessage
      exit = onExit
      return { send: (message) => sent.push(message), kill: () => {} }
    },
    apiKeyFor: async () => KEY,
    check: (id, workspaceId, config) => checkBot(store, async () => {}, id, workspaceId, config),
    modelsOf: async () => ['small', 'large'].map((id) => ({ id, inputPrice: 1, outputPrice: 2, vision: null, tools: null, maxOutput: null, context: null })),
    guide: () => 'THE GUIDE',
    canSearch: () => false,
    overspent: () => overspent,
    publish: () => {},
  })

beforeEach(() => {
  store = new Store(':memory:')
  const provider = store.saveProvider(undefined, { name: 'P', baseUrl: 'https://x.test', api: 'chat', keyEnc: null })
  model = { providerId: provider.id, modelId: 'm' }
  bot = store.saveBot(undefined, { ...defaultBot(provider.id), name: 'Old', model })
  sent = []
  overspent = null
  builder = create()
})
afterEach(() => {
  vi.useRealTimers()
  store.close()
})

const typesOf = (id: string) => store.runEvents(id).map(({ event }) => event.type)
const say = async (text: string, chatId: string | null = null) => {
  sent = []
  const chat = builder.say(chatId, bot.workspaceId, text, model, 'user')
  await vi.waitFor(() => expect(sent).toHaveLength(1))
  return chat
}
let calls = 0
/** Does what the worker does for a tool: asks, logs, and has the main process do it. */
const use = async (name: string, input: object) => {
  const id = ++calls * 10
  emit({ type: 'gate', id, request: { kind: 'tool', toolUseId: 'same', name, input } })
  const answer = sent.at(-1)
  if (answer?.type !== 'verdict') throw new Error('No verdict')
  emit({ type: 'audit', id: id + 1, event: { type: 'tool.call', toolUseId: 'same', name, input } })
  let result = { text: answer.verdict.verdict === 'deny' ? answer.verdict.reason : '', failed: true }
  if (answer.verdict.verdict === 'proceed') {
    emit({ type: 'host', id: id + 2, request: { kind: 'build', tool: name, input } })
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'host', id: id + 2 }))
    const reply = sent.at(-1)
    if (reply?.type === 'host') result = { text: reply.message, failed: reply.failed ?? false }
  }
  emit({ type: 'audit', id: id + 3, event: { type: 'tool.result', toolUseId: 'same', name, status: result.failed ? 'error' : 'success', output: result.text, durationMs: 1 } })
  return { ...result, seq: store.runEvents(chatOf()).at(-2)?.seq ?? 0 }
}
const chatOf = () => store.listChats(null)[0]?.id ?? ''
const end = (conversation: object = { said: 1 }) => {
  emit({ type: 'conversation', conversation })
  emit({ type: 'done', status: 'completed', reason: null })
}

test('the assistant learns what there is, and the key never reaches the log', async () => {
  store.saveSecret(undefined, { name: 'GITHUB_TOKEN', workspaceId: null, hosts: ['api.github.com'], valueEnc: new Uint8Array([1]) })
  const chat = await say('Build me a bot')
  const start = sent[0] as WorkerStart
  expect(start).toMatchObject({ builder: true, task: 'Build me a bot', earlier: null, tools: [] })
  for (const part of ['THE GUIDE', 'GITHUB_TOKEN: api.github.com', '- Old (agent, m)', 'Web search is not set up']) expect(start.instructions).toContain(part)
  emit({ type: 'audit', id: 1, event: { type: 'model.result', text: `It is ${KEY}`, stopReason: 'endTurn', usage: null, durationMs: 1, error: null } })
  expect(JSON.stringify(store.runEvents(chat.id))).not.toContain(KEY)
  expect(store.verify().ok).toBe(true)
})

test('a new bot needs an approved plan, and is saved only by the user', async () => {
  const chat = await say('Build me a bot')
  expect(await use('propose_bot', { yaml: YAML })).toMatchObject({ failed: true, text: expect.stringContaining('needs a plan first') as string })
  const plan = await use('propose_plan', { title: 'News', plan: 'Reads the news' })
  expect((await use('propose_bot', { yaml: YAML })).text).toContain('not approved')
  expect(() => builder.approve(chat.id, plan.seq)).toThrow(/still working/)
  end()

  sent = []
  builder.approve(chat.id, plan.seq)
  await vi.waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0]).toMatchObject({ task: 'I approve the plan “News”. Build it now.', earlier: { said: 1 } })
  expect(await use('propose_bot', { yaml: `${YAML}secrets: [NOPE]\n` })).toMatchObject({ failed: true, text: 'There is no secret named NOPE' })
  const draft = await use('propose_bot', { yaml: YAML })
  expect(draft.failed).toBe(false)
  end({ said: 2 })
  expect(store.listBots()).toHaveLength(1)

  const [first, second] = await Promise.allSettled([builder.save(chat.id, draft.seq), builder.save(chat.id, draft.seq)])
  expect([first.status, second.status].toSorted()).toEqual(['fulfilled', 'rejected'])
  expect(store.listBots().map(({ config }) => config.name)).toEqual(['Old', 'Digest'])
  await say('Thanks', chat.id)
  expect(sent[0]).toMatchObject({ task: '(I saved your draft as the bot “Digest”.)\n\nThanks', earlier: { said: 2 } })
})

test('a newer plan has to be approved again', async () => {
  const chat = await say('Build me a bot')
  const first = await use('propose_plan', { title: 'One', plan: 'a' })
  const second = await use('propose_plan', { title: 'Two', plan: 'b' })
  end()
  expect(() => builder.approve(chat.id, first.seq)).toThrow(/newer plan/)
  sent = []
  builder.approve(chat.id, second.seq)
  await vi.waitFor(() => expect(sent).toHaveLength(1))
  await use('propose_plan', { title: 'Three', plan: 'c' })
  expect((await use('propose_bot', { yaml: YAML })).text).toContain('not approved')
})

test('changing a bot needs no plan, and keeps the bot itself', async () => {
  const chat = await say('Make Old brief')
  const { text } = await use('read_bot', { bot: 'Old' })
  expect(await use('propose_bot', { yaml: text, bot: 'Nobody' })).toMatchObject({ failed: true, text: 'There is no bot called Nobody' })
  const draft = await use('propose_bot', { yaml: text.replace('instructions: ""', 'instructions: Be brief'), bot: 'Old' })
  expect(draft).toMatchObject({ failed: false })
  end()
  expect((await builder.save(chat.id, draft.seq)).id).toBe(bot.id)
  expect(store.getBot(bot.id)?.config.instructions).toBe('Be brief')
})

test('what the assistant did not get to hear is said again', async () => {
  const chat = await say('First')
  exit(1)
  expect(store.getChat(chat.id)?.busy).toBe(false)
  await say('Second', chat.id)
  expect(sent[0]).toMatchObject({ task: 'First\n\nSecond' })
  // As if the app had closed.
  builder = create()
  builder.recover()
  expect(typesOf(chat.id).at(-1)).toBe('chat.finished')
  expect(store.getChat(chat.id)?.busy).toBe(false)
})

test('it can be stopped, even if the worker does not answer', async () => {
  const chat = await say('Go')
  vi.useFakeTimers()
  expect(() => builder.delete(chat.id)).toThrow(/still working/)
  builder.stop(chat.id)
  expect(sent.at(-1)).toEqual({ type: 'stop' })
  vi.advanceTimersByTime(6_000)
  expect(store.runEvents(chat.id).at(-1)?.event).toMatchObject({ type: 'chat.finished', status: 'stopped' })
  builder.delete(chat.id)
  expect(store.listChats(null)).toEqual([])
  expect(typesOf(chat.id).at(-1)).toBe('chat.deleted')
})

test('the monthly limit covers chats, and spending names them', async () => {
  store.saveModels(model.providerId, [{ id: 'm', inputPrice: 1, outputPrice: 1, vision: null, tools: null, maxOutput: null, context: null }])
  const chat = await say('Go')
  emit({ type: 'audit', id: 1, event: { type: 'model.result', text: 'ok', stopReason: 'endTurn', modelId: 'm', usage: { inputTokens: 500_000, outputTokens: 500_000, totalTokens: 1_000_000 }, durationMs: 1, error: null } })
  expect(new Spending(store, () => {}).report().bots).toMatchObject([{ name: 'Build chats', costUsd: 1 }])
  overspent = 'Too much this month'
  emit({ type: 'gate', id: 2, request: { kind: 'model' } })
  expect(store.runEvents(chat.id).at(-1)?.event).toMatchObject({ type: 'chat.finished', status: 'limit', reason: 'Too much this month' })
  expect(() => builder.say(chat.id, bot.workspaceId, 'More', model, 'user')).toThrow('Too much')
})

test('it finds models and sees how a bot did', async () => {
  await say('Go')
  expect((await use('list_models', { provider: 'P', search: 'LAR' })).text).toBe('large, $1.00 in, $2.00 out')
  expect((await use('read_last_run', { bot: 'Old' })).text).toContain('not run yet')
})

test('the assistant changes a bot without seeing or losing its reference files', async () => {
  const files = [{ name: 'api.md', use: 'always' as const, text: 'GET /owls\n' }]
  store.saveBot(bot.id, { ...bot.config, files })
  const chat = await say('Make Old brief')
  const { text } = await use('read_bot', { bot: 'Old' })
  expect(text).toContain('api.md')
  expect(text).not.toContain('/owls')
  const draft = await use('propose_bot', { yaml: text.replace('instructions: ""', 'instructions: Be brief'), bot: 'Old' })
  expect(draft.failed).toBe(false)
  expect(await use('propose_bot', { yaml: text.replace('api.md', 'other.md'), bot: 'Old' })).toMatchObject({ failed: true, text: expect.stringContaining('other.md') as string })
  end()
  await builder.save(chat.id, draft.seq)
  expect(store.getBot(bot.id)?.config).toMatchObject({ instructions: 'Be brief', files })
})
