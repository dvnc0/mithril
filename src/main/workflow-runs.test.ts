import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { EgressPolicy, EgressProxy } from '../egress/proxy.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { BotConfig, defaultBot, trialConfig, type Bot } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import { BotTest, problemsWith, readJudge } from '../shared/test.ts'
import { answerOf } from '../shared/report.ts'
import { Workflow } from '../shared/workflow.ts'
import type { ToWorker } from '../shared/worker.ts'
import { BlobStore } from './blobs.ts'
import { RunManager } from './runs.ts'
import { shellCommand } from './steps.ts'
import { Store } from './store.ts'
import { TestQueue, withTests } from './tests.ts'

type FakeWorker = { sent: ToWorker[]; emit: (message: unknown) => void; exit: (code: number) => void }

let dir: string
let store: Store
let runs: RunManager
let workers: FakeWorker[]
let commands: string[]
let during: () => Promise<void>
let uploads: string[]
let homes: string[]
let cleared: string[]
let respond: (command: string) => { exitCode: number; output: string }
let providerId: string
let manager: () => RunManager
let toolCalls: { tool: string; input: unknown }[]
let toolAnswer: string
let callTool: () => Promise<string>
let egress: EgressPolicy
let reset: (home: string) => Promise<void>
let stopBox: () => Promise<void>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-flow-'))
  store = new Store(':memory:')
  providerId = store.saveProvider(undefined, { name: 'P', baseUrl: 'https://x.test', api: 'chat', keyEnc: null }).id
  workers = []
  commands = []
  during = async () => {}
  uploads = []
  homes = []
  cleared = []
  toolCalls = []
  toolAnswer = 'done'
  callTool = async () => toolAnswer
  reset = async (home) => void cleared.push(home)
  stopBox = async () => {}
  respond = () => ({ exitCode: 0, output: 'ok' })
  const sandbox: SandboxRuntime = {
    image: 'img',
    problem: async () => null,
    imageReady: async () => true,
    buildImage: async () => {},
    hasSoftware: async () => true,
    install: async () => {},
    forgetSoftware: async () => {},
    start: async ({ botId }) => {
      homes.push(botId)
      return `box-${botId}`
    },
    exec: async (_name, command, { stdin }) => {
      commands.push(stdin ? `${command} <<< ${stdin}` : command)
      const result = respond(command)
      await during()
      return { ...result, timedOut: false }
    },
    stop: () => stopBox(),
    readFile: async (_name, path) => Buffer.from(`contents of ${path}`),
    upload: async (botId, name, data) => void uploads.push(`${botId} ${name} ${Buffer.from(data).toString()}`),
    openDesktop: () => {
      throw new Error('not used')
    },
    resetWorkspace: (home) => reset(home),
    removeOrphans: async () => {},
    computers: async () => [],
    diskUse: async (ids) => new Map(ids.map((id) => [id, 5e9])),
    exportFiles: async () => true,
    importFiles: async () => {},
  }
  manager = () =>
    new RunManager({
      store, sandbox,
      blobs: new BlobStore(dir),
      spawnWorker: ({ onMessage, onExit }) => {
        const worker: FakeWorker = { sent: [], emit: onMessage, exit: onExit }
        workers.push(worker)
        return { send: (message) => worker.sent.push(message), kill: () => {} }
      },
      apiKeyFor: async (id) => (id === providerId ? null : 'sk-second-provider'),
      secretsFor: async (names) => names.map((name) => ({ name, hosts: ['api.dev'], value: 'canary-value-1' })),
      startEgress: async ({ policy }) => {
        egress = policy
        return { close: async () => {} } as EgressProxy
      },
      egressRoot: '/nowhere',
      publish: () => {},
      mcp: {
        connect: async () => ({
          call: async (tool, input) => {
            toolCalls.push({ tool, input })
            return callTool()
          },
          close: async () => {},
        }),
        secretsOf: async () => ['canary-token-9'],
      },
    })
  runs = manager()
})
afterEach(() => {
  vi.useRealTimers()
  store.close()
  rmSync(dir, { recursive: true })
})

const save = (name: string, steps: object[], edges: object[], extra: Partial<BotConfig> = {}): Bot =>
  store.saveBot(undefined, { ...defaultBot(providerId), name, model: { providerId, modelId: 'm' }, kind: 'workflow', workflow: Workflow.parse({ steps, edges }), ...extra })
const line = (...ids: string[]) => ids.slice(1).map((to, index) => ({ from: ids[index], to }))
const statusOf = (run: Run) => store.getRun(run.id)?.status
const until = (run: Run, status: string) => vi.waitFor(() => expect(statusOf(run)).toBe(status))
const finished = (run: Run) =>
  store.runEvents(run.id).flatMap(({ event }) => (event.type === 'step.finished' ? [`${event.stepId}:${event.port}:${event.values['output']}`] : []))
const answer = (approved: boolean) => {
  for (const { id } of store.pendingApprovals()) runs.decide(id, approved)
}
const agentReplies = (text: string) => {
  const worker = workers.at(-1)
  worker?.emit({ type: 'audit', id: 1, event: { type: 'model.result', text, stopReason: 'endTurn', usage: null, durationMs: 1, error: null } })
  worker?.emit({ type: 'done', status: 'completed', reason: null })
}

test('steps run in order and use what earlier steps produced', async () => {
  respond = (command) => ({ exitCode: 0, output: command.includes('curl') ? 'body\nmithril-status:201' : '42' })
  const bot = save('W', [
    { id: 'count', type: 'shell', command: 'wc -l' },
    { id: 'think', type: 'agent', prompt: 'Explain {{count.output}} for {{task}}' },
    { id: 'post', type: 'http', method: 'POST', url: 'https://api.dev/x', headers: { Authorization: 'Bearer {{secrets.KEY}}' }, body: '{{think.output}}' },
    { id: 'check', type: 'condition', if: 'post.status == 201 and count.output > 40' },
    { id: 'good', type: 'file', action: 'write', path: 'out/{{task}}.txt', content: '{{think.output}}' },
    { id: 'bad', type: 'file', action: 'write', path: 'bad', content: '' },
  ], [...line('count', 'think', 'post', 'check'), { from: 'check', to: 'good', when: 'true' }, { from: 'check', to: 'bad', when: 'false' }], { secrets: ['KEY'] })
  const run = runs.start(bot, 'Ada')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  expect(workers[0]?.sent[0]).toMatchObject({ type: 'start', task: 'Explain 42 for Ada' })
  agentReplies('It is 42')
  await until(run, 'completed')
  expect(finished(run)).toEqual(['count:next:42', 'think:next:It is 42', 'post:next:body', 'check:true:true', 'good:next:out/Ada.txt'])
  expect(commands[1]).toMatch(/'Authorization: Bearer mst_[0-9a-f]{32}'[^]* <<< It is 42/)
  expect(commands[2]).toMatch(/FILE='out\/Ada.txt'.* <<< It is 42/)
  expect(JSON.stringify(store.runEvents(run.id))).not.toContain('canary-value-1')
})

test('earlier output cannot run as a command', () => {
  const nasty = `x'; echo INJECTED; $(echo INJECTED) \`echo INJECTED\` " \nline`
  const run = (command: string) => {
    const built = shellCommand(command, new Map([['a.output', nasty]]), new Map())
    return execFileSync('bash', ['-c', built.command], { input: built.stdin, encoding: 'utf8' })
  }
  expect(run('printf %s "<{{a.output}}>"')).toBe(`<${nasty}>`)
  // Unquoted, it splits into words, but still does not run.
  expect(run('printf %s {{a.output}}')).not.toMatch(/(?<!echo)INJECTED/)
})

test('a failing command ends the run unless failure is allowed', async () => {
  respond = () => ({ exitCode: 3, output: 'broken' })
  const strict = runs.start(save('S', [{ id: 'a', type: 'shell', command: 'x' }], []), '')
  await until(strict, 'failed')
  expect(store.getRun(strict.id)?.reason).toBe('a: the command failed with exit code 3')
  const lenient = runs.start(save('L', [{ id: 'a', type: 'shell', command: 'x', allowFailure: true }], []), '')
  await until(lenient, 'completed')
})

test('a loop repeats until its condition holds, or its limit', async () => {
  let count = 0
  respond = () => ({ exitCode: 0, output: String(++count) })
  const steps = (until: string) => [{ id: 'a', type: 'shell', command: 'x' }, { id: 'l', type: 'loop', until, maxTimes: 3 }]
  const edges = [...line('a', 'l'), { from: 'l', to: 'a', when: 'again' }]
  const first = runs.start(save('A', steps('a.output >= 2'), edges), '')
  await until(first, 'completed')
  expect(count).toBe(2)
  count = 10
  const second = runs.start(save('B', steps('a.output == 0'), edges), '')
  await until(second, 'completed')
  expect(count).toBe(14)
  expect(finished(second).at(-1)).toBe('l:done:Stopped after repeating 3 times')
})

test('an approval step waits, survives a restart, and is asked again on each visit', async () => {
  const bot = save('W', [{ id: 'a', type: 'shell', command: 'x' }, { id: 'ok', type: 'approval', message: 'Publish {{a.output}}?' }, { id: 'l', type: 'loop', until: 'false', maxTimes: 1 }],
    [...line('a', 'ok', 'l'), { from: 'l', to: 'a', when: 'again' }])
  const run = runs.start(bot, '')
  await until(run, 'waiting')
  expect(store.pendingApprovals()[0]?.subject).toEqual({ kind: 'step', stepId: 'ok', message: 'Publish ok?' })
  await runs.stopAll()
  runs = manager()
  runs.recover()
  runs.resumeWaiting()
  answer(true)
  await vi.waitFor(() => expect(store.pendingApprovals()).toHaveLength(1))
  await until(run, 'waiting')
  expect(commands).toHaveLength(2)
  answer(false)
  await until(run, 'stopped')
})

test('a shell step follows the bot’s policy and shows the real command', async () => {
  const bot = save('W', [{ id: 'a', type: 'shell', command: 'rm {{task}}' }], [], { policy: { ...defaultBot().policy, shell: 'ask' } })
  const run = runs.start(bot, '-rf data')
  await until(run, 'waiting')
  expect(commands).toEqual([])
  expect(store.pendingApprovals()[0]?.subject).toMatchObject({ name: 'shell', input: { command: 'rm -rf data' } })
  answer(true)
  await until(run, 'completed')
  expect(commands).toHaveLength(1)
})

test('a request asks about a new site first, and refuses private addresses', async () => {
  respond = () => ({ exitCode: 0, output: 'hi\nmithril-status:200' })
  const run = runs.start(save('W', [{ id: 'a', type: 'http', url: 'https://{{task}}/x' }], []), 'new.dev')
  await until(run, 'waiting')
  expect(commands).toEqual([])
  answer(true)
  await until(run, 'completed')
  const local = runs.start(save('X', [{ id: 'a', type: 'http', url: 'http://127.0.0.1/' }], []), '')
  await until(local, 'failed')
  expect(commands).toHaveLength(1)
})

test('a handoff runs the other bot with only the task and listed files, and returns its answer', async () => {
  const helper = store.saveBot(undefined, { ...defaultBot(providerId), name: 'Helper', model: { providerId, modelId: 'm' } })
  const bot = save('W', [{ id: 'go', type: 'handoff', bot: 'Helper', task: 'Check {{task}}', files: ['out/a.txt'] }, { id: 'end', type: 'shell', command: 'echo {{go.output}}' }], line('go', 'end'))
  const run = runs.start(bot, 'this')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  await until(run, 'waiting')
  const child = store.openChildren(run.id)[0]
  expect(child).toMatchObject({ botId: helper.id, parentRunId: run.id, task: 'Check this\n\nAttached files:\n- /workspace/uploads/a.txt' })
  expect(uploads).toEqual([`${helper.id} a.txt contents of out/a.txt`])
  expect(store.runEvents(child?.id ?? '')[0]?.event).toMatchObject({ type: 'run.started', parentRunId: run.id })
  agentReplies('Looks fine')
  await until(run, 'completed')
  expect(finished(run)[0]).toBe('go:next:Looks fine')
})

test('stopping a run stops its handoff, and a failed handoff fails the run', async () => {
  store.saveBot(undefined, { ...defaultBot(providerId), name: 'Helper', model: { providerId, modelId: 'm' } })
  const bot = save('W', [{ id: 'go', type: 'handoff', bot: 'Helper', task: 'x' }], [])
  const handedOff = async () => {
    const run = runs.start(bot, '')
    await until(run, 'waiting')
    const [child] = store.openChildren(run.id)
    if (!child) throw new Error('No handoff')
    return { run, child }
  }
  const first = await handedOff()
  await runs.stop(first.run.id)
  expect([statusOf(first.run), statusOf(first.child)]).toEqual(['stopped', 'stopped'])
  const second = await handedOff()
  await runs.stop(second.child.id)
  await until(second.run, 'failed')
  expect(store.getRun(second.run.id)?.reason).toContain('Helper did not finish')
  // Closing the app mid-handoff ends the helper; the waiting run learns about it at the next start.
  const third = await handedOff()
  await runs.stopAll()
  expect(statusOf(third.run)).toBe('waiting')
  runs = manager()
  runs.recover()
  runs.resumeWaiting()
  await until(third.run, 'failed')
})

test('while the user has control, the next step waits', async () => {
  const bot = save('W', [{ id: 'a', type: 'agent', prompt: 'x' }, { id: 'b', type: 'shell', command: 'y' }], line('a', 'b'))
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers[0]?.sent).toHaveLength(1))
  runs.setControl(run.id, true)
  agentReplies('done')
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(commands).toEqual([])
  runs.setControl(run.id, false)
  await until(run, 'completed')
})

test('renaming a bot updates the handoffs that use it', () => {
  const helper = save('Helper', [{ id: 'a', type: 'approval', message: 'x' }], [])
  const user = save('User', [{ id: 'go', type: 'handoff', bot: 'Helper', task: 'x' }], [])
  store.saveBot(helper.id, { ...helper.config, name: 'Renamed' })
  expect(store.getBot(user.id)?.config.workflow?.steps[0]).toMatchObject({ bot: 'Renamed' })
})

test('a secret that shows up in a step’s output reaches neither the log nor later steps', async () => {
  respond = () => ({ exitCode: 0, output: 'leaked canary-value-1' })
  const bot = save('W', [{ id: 'a', type: 'shell', command: 'x' }, { id: 'b', type: 'agent', prompt: 'See {{a.output}}' }], line('a', 'b'), { secrets: ['KEY'] })
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers[0]?.sent[0]).toMatchObject({ task: expect.stringContaining('See leaked') }))
  expect(JSON.stringify([store.runEvents(run.id), workers[0]?.sent])).not.toContain('canary-value-1')
})

test('a question waits for an answer, survives a restart, and its answer can be used', async () => {
  const bot = save('Q', [
    { id: 'ask', type: 'question', question: 'Which city?' },
    { id: 'say', type: 'message', text: 'Going to {{ask.output}}' },
  ], line('ask', 'say'))
  const run = runs.start(bot, '')
  await until(run, 'waiting')
  runs = manager()
  runs.recover()
  runs.resumeWaiting()
  const [question] = store.pendingApprovals()
  expect(question?.subject).toMatchObject({ kind: 'question', message: 'Which city?' })
  runs.decide(question?.id ?? '', true, 'Oslo')
  await until(run, 'completed')
  expect(finished(run)).toEqual(['ask:next:Oslo', 'say:next:Going to Oslo'])
})

test('memory lasts between runs, and a secret cannot be kept in it', async () => {
  respond = () => ({ exitCode: 0, output: 'canary-value-1 and more' })
  const bot = save('M', [
    { id: 'before', type: 'memory', action: 'recall', key: 'last' },
    { id: 'read', type: 'shell', command: 'x' },
    { id: 'keep', type: 'memory', action: 'remember', key: 'last', value: '{{read.output}}' },
  ], line('before', 'read', 'keep'), { secrets: ['KEY'] })
  const first = runs.start(bot, '')
  await until(first, 'completed')
  expect(finished(first)[0]).toBe('before:next:')
  const [memory] = store.listMemories(bot.id)
  expect(memory?.value).toContain('and more')
  expect(memory?.value).not.toContain('canary-value-1')
  const second = runs.start(bot, '')
  await until(second, 'completed')
  expect(finished(second)[0]).toContain('and more')
})

test('a wait step waits, and stopping the run ends it', async () => {
  const quick = runs.start(save('W1', [{ id: 'w', type: 'wait', minutes: 0.01 }], []), '')
  await until(quick, 'completed')
  const slow = runs.start(save('W2', [{ id: 'w', type: 'wait', minutes: 60 }, { id: 'x', type: 'shell', command: 'x' }], line('w', 'x')), '')
  await vi.waitFor(() => expect(store.runEvents(slow.id).at(-1)?.event.type).toBe('step.started'))
  await runs.stop(slow.id)
  expect(statusOf(slow)).toBe('stopped')
  expect(commands).toEqual([])
})

test('an agent step can use its own model', async () => {
  const other = store.saveProvider(undefined, { name: 'O', baseUrl: 'https://o.test', api: 'chat', keyEnc: null }).id
  runs.start(save('A', [{ id: 'a', type: 'agent', prompt: 'x', model: { providerId: other, modelId: 'special' } }], []), '')
  await vi.waitFor(() => expect(workers[0]?.sent[0]).toBeDefined())
  expect(workers[0]?.sent[0]).toMatchObject({ models: { strategy: 'single', candidates: [{ baseUrl: 'https://o.test', modelId: 'special' }] } })
})

test('a run stops at its cost limit, across agents', async () => {
  store.setPrice({ providerId, modelId: 'm' }, 10, 10)
  const bot = save('C', [{ id: 'a', type: 'agent', prompt: 'x' }, { id: 'b', type: 'agent', prompt: 'y' }], line('a', 'b'))
  const limited = store.saveBot(bot.id, { ...bot.config, limits: { ...bot.config.limits, maxCostUsd: 0.5 } })
  const run = runs.start(limited, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  const usage = { inputTokens: 30_000, outputTokens: 20_000, totalTokens: 50_000 }
  workers[0]?.emit({ type: 'audit', id: 1, event: { type: 'model.result', modelId: 'm', text: 'hi', stopReason: 'endTurn', usage, durationMs: 1, error: null } })
  workers[0]?.emit({ type: 'done', status: 'completed', reason: null })
  expect(store.runEvents(run.id).find(({ event }) => event.type === 'model.result')?.event).toMatchObject({ costUsd: 0.5 })
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  workers[1]?.emit({ type: 'gate', id: 2, request: { kind: 'model' } })
  await until(run, 'limit')
  expect(store.getRun(run.id)?.reason).toBe('Reached the cost limit')
})

test('keys of every provider a bot uses are hidden, in the log and in what an agent remembers', async () => {
  const other = store.saveProvider(undefined, { name: 'O', baseUrl: 'https://o.test', api: 'chat', keyEnc: null }).id
  const routing = { strategy: 'fallback' as const, others: [{ providerId: other, modelId: 'n', use: '' }], use: '', classifier: null }
  const bot = save('K', [{ id: 'a', type: 'agent', prompt: 'x' }], [], { routing, secrets: ['KEY'] })
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  expect(workers[0]?.sent[0]).toMatchObject({ models: { candidates: [{ apiKey: null }, { apiKey: 'sk-second-provider' }] } })
  workers[0]?.emit({ type: 'host', id: 3, request: { kind: 'memory', action: 'remember', key: 'k', value: 'has sk-second-provider and canary-value-1' } })
  await vi.waitFor(() => expect(workers[0]?.sent.at(-1)).toMatchObject({ type: 'host', id: 3, message: 'Remembered k' }))
  expect(store.recall(bot.id, 'k')).toMatch(/^has (?!.*(sk-second|canary))/)
  agentReplies('It is sk-second-provider')
  await until(run, 'completed')
  expect(JSON.stringify(store.runEvents(run.id))).not.toContain('sk-second-provider')
})

const TOOL = { name: 'create_issue', description: 'Creates', inputSchema: { type: 'object', properties: { title: { type: 'string' }, count: { type: 'number' } } } }
const connect = () => store.setMcpTools(store.saveMcpServer(undefined, { name: 'tracker', url: 'https://t.dev', auth: { type: 'none' } }).id, [TOOL, { ...TOOL, name: 'delete_all' }])
const CALL = { id: 'call', type: 'mcp', server: 'tracker', tool: 'create_issue', input: { title: 'From {{task}}', count: '2' } }

test('a connected tool asks first, then runs, and its credentials stay out of the log', async () => {
  connect()
  toolAnswer = 'Made it with canary-token-9'
  const bot = save('T', [CALL], [], { connections: [{ server: 'tracker', tools: null }] })
  const run = runs.start(bot, 'Ada')
  await until(run, 'waiting')
  expect(toolCalls).toEqual([])
  expect(store.pendingApprovals()[0]?.subject).toMatchObject({ kind: 'tool', name: 'tracker__create_issue', input: { title: 'From Ada', count: 2 } })
  answer(true)
  await until(run, 'completed')
  expect(toolCalls).toEqual([{ tool: 'create_issue', input: { title: 'From Ada', count: 2 } }])
  expect(finished(run)[0]).toContain('Made it with')
  expect(JSON.stringify(store.runEvents(run.id))).not.toContain('canary-token-9')
})

test('a bot cannot call tools it was not given, whatever its agent asks for', async () => {
  connect()
  const policy = { ...defaultBot().policy, 'mcp.use': 'allow' as const }
  const run = runs.start(save('A', [{ id: 'a', type: 'agent', prompt: 'x' }], [], { policy, connections: [{ server: 'tracker', tools: ['create_issue'] }] }), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  expect(workers[0]?.sent[0]).toMatchObject({ connected: [{ id: 'tracker__create_issue' }] })
  workers[0]?.emit({ type: 'host', id: 1, request: { kind: 'mcp', id: 'tracker__delete_all', input: {} } })
  await vi.waitFor(() => expect(workers[0]?.sent.at(-1)).toMatchObject({ type: 'host', message: expect.stringContaining('may not use that tool') }))
  expect(toolCalls).toEqual([])
  await runs.stop(run.id)
  expect(() => save('B', [CALL], [], { policy, connections: [{ server: 'tracker', tools: ['delete_all'] }] })).not.toThrow()
  expect(BotConfig.safeParse(save('B2', [CALL], [], { connections: [] }).config).success).toBe(false)
})

test('code and browser steps follow the bot’s permissions', async () => {
  const policy = { ...defaultBot().policy, shell: 'ask' as const, browser: 'ask' as const }
  const bot = save('C', [{ id: 'c', type: 'code', code: 'return 1' }, { id: 'b', type: 'browser', action: 'read' }], line('c', 'b'), { policy })
  respond = (command) => ({ exitCode: 0, output: command.startsWith('node') ? 'log line\nmithril-result:one' : '{"ok":true,"text":"Page: x"}' })
  const run = runs.start(bot, '')
  await until(run, 'waiting')
  expect(commands).toEqual([])
  answer(true)
  await vi.waitFor(() => expect(store.pendingApprovals()[0]?.subject).toMatchObject({ name: 'browser' }))
  expect(commands).toHaveLength(1)
  answer(true)
  await until(run, 'completed')
  expect(finished(run)).toEqual(['c:next:one', 'b:next:Page: x'])
})

test('opening the computer starts no agent, blocks the bot, and closes cleanly', async () => {
  const bot = save('V', [{ id: 'a', type: 'shell', command: 'x' }], [])
  const run = runs.openComputer(bot)
  await vi.waitFor(() => expect(store.runEvents(run.id).at(-1)?.event).toMatchObject({ type: 'user.control', taken: true }))
  expect(() => runs.start(bot, '')).toThrow('already running')
  expect(() => runs.setControl(run.id, false)).toThrow('No bot is using')
  await runs.launchApp(run.id, 'terminal')
  expect(commands[0]).toContain('xterm')
  expect(workers).toEqual([])
  await runs.stop(run.id)
  expect(store.getRun(run.id)).toMatchObject({ status: 'completed', reason: 'You closed the computer' })
})

test('command rules look at the command as written, not at values, and cover file steps', async () => {
  const steps = [
    { id: 'first', type: 'shell', command: 'git log {{task}}' },
    { id: 'peek', type: 'file', action: 'read', path: 'config/{{task}}' },
  ]
  const rules = (only: string[], never: string[]) => ({ commands: { only, never } })
  const strict = runs.start(save('Strict', steps, line('first', 'peek'), rules(['git'], [])), '; rm x')
  await until(strict, 'completed')
  const banned = runs.start(save('Banned', steps, line('first', 'peek'), rules([], ['*.env'])), '.env')
  await until(banned, 'failed')
  expect(store.getRun(banned.id)?.reason).toMatch(/^peek: .*covers reading/)
  const refused = runs.start(save('Refused', [{ id: 'list', type: 'shell', command: 'ls' }], [], rules(['git'], [])), '')
  await until(refused, 'failed')
  expect(commands.filter((command) => command.startsWith('ls'))).toEqual([])
})

test('code cannot be used to get round a list of allowed commands', () => {
  const config = { ...defaultBot(providerId), name: 'C', model: { providerId, modelId: 'm' }, kind: 'workflow', workflow: { steps: [{ id: 'c', type: 'code', code: 'return 1' }], edges: [] } }
  expect(BotConfig.safeParse(config).success).toBe(true)
  expect(BotConfig.safeParse({ ...config, commands: { only: ['git'], never: [] } }).error?.message).toContain('may only run certain commands')
})

test('a run finds bots and connections only in its own workspace', async () => {
  const other = store.saveWorkspace(undefined, { name: 'Other', folder: null, review: 'risky', schedulesPaused: false }).id
  store.saveBot(undefined, { ...defaultBot(providerId), name: 'Helper', model: { providerId, modelId: 'm' } }, { workspaceId: other })
  const lost = runs.start(save('Caller', [{ id: 'go', type: 'handoff', bot: 'Helper', task: 'x' }], []), '')
  await until(lost, 'failed')
  expect(store.getRun(lost.id)?.reason).toContain('there is no bot called Helper')

  store.setMcpTools(store.saveMcpServer(undefined, { name: 'tracker', workspaceId: other, url: 'https://t.dev', auth: { type: 'none' } }).id, [TOOL])
  const refused = runs.start(save('T', [CALL], [], { connections: [{ server: 'tracker', tools: null }] }), '')
  await until(refused, 'failed')
  expect(toolCalls).toEqual([])
})

const tests = (...items: object[]) => ({ tests: BotTest.array().parse(items) })
const verdictOf = (run: Run) => store.getRun(run.id)?.verdict

test('a test has a computer and memories of its own, also for bots it hands work to, and leaves nothing behind', async () => {
  const helper = save('Helper', [{ id: 'keep', type: 'memory', action: 'remember', key: 'k', value: 'from test' }, { id: 'sh', type: 'shell', command: 'x' }], line('keep', 'sh'))
  const bot = save('W', [
    { id: 'had', type: 'memory', action: 'recall', key: 'k' },
    { id: 'keep', type: 'memory', action: 'remember', key: 'k', value: 'from test' },
    { id: 'give', type: 'handoff', bot: 'Helper', task: 'go', files: ['a.txt'] },
    { id: 'end', type: 'message', text: 'Had [{{had.output}}]', notify: true },
  ], line('had', 'keep', 'give', 'end'), tests({ name: 'T', says: ['had []'] }))
  store.remember(bot.id, 'k', 'real')
  const run = runs.start(bot, '', { test: 'T' })
  await until(run, 'completed')
  expect(verdictOf(run)).toEqual({ passed: true, problems: [] })
  expect(homes).toEqual([`test-${run.id}-${bot.id}`, `test-${run.id}-${helper.id}`])
  expect(uploads[0]).toContain(`test-${run.id}-${helper.id} a.txt`)
  expect(cleared.toSorted()).toEqual(homes.toSorted())
  expect(store.recall(bot.id, 'k')).toBe('real')
  expect([helper.id, ...homes].flatMap((home) => store.listMemories(home))).toEqual([])
})

test('a model checks the answer only if the plain checks pass, and what it says is not the answer', async () => {
  const steps = [{ id: 'say', type: 'message', text: 'Hello {{task}}' }]
  const bot = save('W', steps, [], tests({ name: 'T', says: ['hello'], judge: 'Friendly' }))
  const failing = runs.start(bot, '', { test: 'T' })
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  expect(workers[0]?.sent[0]).toMatchObject({ plain: true, tools: [], connected: [], models: { strategy: 'single' } })
  agentReplies('FAIL: too short')
  await until(failing, 'completed')
  expect(verdictOf(failing)).toEqual({ passed: false, problems: ['too short'] })
  expect(answerOf(store.runEvents(failing.id).map(({ event }) => event))).toBe('Hello ')

  const strict = save('S', steps, [], tests({ name: 'T', says: ['bye'], judge: 'Friendly' }))
  const early = runs.start(strict, '', { test: 'T' })
  await until(early, 'completed')
  expect(verdictOf(early)?.problems).toEqual(['The answer does not say “bye”'])
  expect(workers).toHaveLength(1)
})

test('a run that fails does not pass, one that is stopped has no verdict, and a restart keeps a waiting test apart', async () => {
  respond = () => ({ exitCode: 1, output: 'no' })
  const bad = runs.start(save('Bad', [{ id: 'sh', type: 'shell', command: 'x' }], [], tests({ name: 'T' })), '', { test: 'T' })
  await until(bad, 'failed')
  expect(verdictOf(bad)?.problems[0]).toContain('did not finish')

  const ask = [{ id: 'ok', type: 'approval', message: 'Go on?' }, { id: 'keep', type: 'memory', action: 'remember', key: 'k', value: 'v' }]
  const bot = save('Ask', ask, line('ok', 'keep'), tests({ name: 'T' }))
  const stopped = runs.start(bot, '', { test: 'T' })
  await until(stopped, 'waiting')
  await runs.stop(stopped.id)
  expect(verdictOf(stopped)).toBeNull()

  const denied = runs.start(bot, '', { test: 'T' })
  await until(denied, 'waiting')
  answer(false)
  await until(denied, 'stopped')
  expect(verdictOf(denied)?.passed).toBe(false)

  const kept = runs.start(bot, '', { test: 'T' })
  await until(kept, 'waiting')
  await runs.stopAll()
  runs = manager()
  runs.recover()
  runs.resumeWaiting()
  answer(true)
  await until(kept, 'completed')
  expect(verdictOf(kept)?.passed).toBe(true)
  expect(store.listMemories(bot.id)).toEqual([])
})

test('tests run in turn, and results belong to the version they ran on', async () => {
  const bot = save('W', [{ id: 'say', type: 'message', text: 'one' }], [], tests({ name: 'A', says: ['one'] }, { name: 'B', says: ['two'] }))
  const order: string[] = []
  const ends: Promise<void>[] = []
  const queue = new TestQueue({
    store, isBusy: (id) => runs.isActive(id), problem: (_bot, reason) => order.push(reason),
    start: (current, name) => {
      order.push(name)
      const run = runs.start(current, '', { test: name })
      ends.push(until(run, 'completed').then(() => queue.ended(run)))
    },
  })
  const settled = () => vi.waitFor(() => expect(queue.results(bot.id)).toMatchObject({ queued: [], results: [{ run: { status: 'completed' } }, { run: { status: 'completed' } }] }))
  expect(() => queue.add(bot.id, ['C'], 'user')).toThrow('no test called C')
  queue.add(bot.id, null, 'user')
  expect(queue.results(bot.id).queued).toEqual(['B'])
  await settled()
  await Promise.all(ends)
  expect(order).toEqual(['A', 'B'])
  expect(queue.results(bot.id).results.map(({ run, current }) => [run.test, run.verdict?.passed, current])).toEqual([['A', true, true], ['B', false, true]])

  const [first, second] = bot.config.tests
  if (!first || !second) throw new Error('no tests')
  // Changing one test makes only its own result old.
  store.saveBot(bot.id, { ...bot.config, tests: [first, { ...second, says: ['one'] }] })
  expect(queue.results(bot.id).results.map(({ current }) => current)).toEqual([true, false])
  store.saveBot(bot.id, { ...bot.config, instructions: 'new' })
  expect(queue.results(bot.id).results.map(({ current }) => current)).toEqual([false, false])
  expect(withTests(store, bot.id, store.botVersions(bot.id)).map((version) => version.tests)).toEqual([undefined, { passed: 1, total: 2 }, { passed: 1, total: 2 }])
})

test('expectations and replies are read strictly', () => {
  const wanted = BotTest.parse({ name: 'T', says: ['Yes'], avoids: ['sorry'], files: ['a.md'] })
  expect(problemsWith(wanted, { answer: 'YES', files: ['a.md'] })).toEqual([])
  expect(problemsWith(wanted, { answer: 'Sorry', files: [] })).toHaveLength(3)
  expect(readJudge('**PASS** good')).toEqual([])
  expect(readJudge('FAIL')).toHaveLength(1)
  for (const reply of ['', 'It should PASS', 'PASSABLE']) expect(readJudge(reply)[0]).toContain('did not say PASS or FAIL')
  const problem = (kind: string, ...items: object[]) => BotConfig.safeParse({ ...defaultBot('p'), name: 'B', model: { providerId: 'p', modelId: 'm' }, kind, tests: items, ...(kind === 'workflow' && { workflow: { steps: [{ id: 'a', type: 'message', text: 'x' }], edges: [] } }) }).error?.issues[0]?.message
  expect(problem('agent', { name: 'A', task: 'x' }, { name: 'A', task: 'y' })).toContain('Two tests')
  expect(problem('agent', { name: 'A' })).toContain('a task')
  expect(problem('workflow', { name: 'A' })).toBeUndefined()
})

const shell = (id: string, command = id, extra: object = {}) => ({ id, type: 'shell', command, ...extra })

test('steps are done for each item, also nested, and the results come out as a list', async () => {
  respond = (command) => ({ exitCode: 0, output: /say (\S+)/.exec(command)?.[1]?.toUpperCase() ?? '' })
  const bot = save('W', [
    { id: 'all', type: 'each', items: '["a b", "c"]' },
    { id: 'words', type: 'each', items: '{{all.item}}\n\nx' },
    { id: 'show', type: 'message', text: '{{all.index}}{{words.index}} {{words.item}}' },
    { id: 'end', type: 'message', text: '{{all.output}}' },
  ], [{ from: 'all', to: 'words', when: 'item' }, { from: 'words', to: 'show', when: 'item' }, { from: 'all', to: 'end', when: 'done' }])
  const run = runs.start(bot, '')
  await until(run, 'completed')
  expect(finished(run).filter((entry) => entry.startsWith('show'))).toEqual(['show:next:11 a b', 'show:next:12 x', 'show:next:21 c', 'show:next:22 x'])
  expect(finished(run).at(-1)).toBe(`end:next:${JSON.stringify([JSON.stringify(['11 a b', '12 x']), JSON.stringify(['21 c', '22 x'])])}`)
})

test('an empty list goes straight on, and a list that is too long or no list fails', async () => {
  const each = (items: string) => save(`W${items.length}`, [{ id: 'all', type: 'each', items, maxItems: 2 }, shell('do'), shell('after')], [{ from: 'all', to: 'do', when: 'item' }, { from: 'all', to: 'after', when: 'done' }])
  const empty = runs.start(each('[]'), '')
  await until(empty, 'completed')
  expect(commands).toHaveLength(1)
  const long = runs.start(each('[1,2,3]'), '')
  await until(long, 'failed')
  expect(store.getRun(long.id)?.reason).toContain('3 items')
  const wrong = runs.start(each('{"a":1}'), '')
  await until(wrong, 'failed')
  expect(store.getRun(wrong.id)?.reason).toContain('not a list')
})

test('a step that fails takes its error path, with the reason, and the run goes on', async () => {
  respond = (command) => ({ exitCode: command.includes('bad') ? 3 : 0, output: 'out' })
  const bot = save('W', [shell('bad'), { id: 'tell', type: 'message', text: '{{bad.error}} / {{bad.exitCode}}' }, shell('never')], [{ from: 'bad', to: 'tell', when: 'error' }, { from: 'bad', to: 'never' }])
  const run = runs.start(bot, '')
  await until(run, 'completed')
  expect(finished(run)).toEqual(['bad:error:out', 'tell:next:the command failed with exit code 3 / 3'])
})

test('an agent that fails takes its error path, but a limit still ends the run', async () => {
  const bot = save('W', [{ id: 'think', type: 'agent', prompt: 'Go' }, { id: 'tell', type: 'message', text: '{{think.error}}' }], [{ from: 'think', to: 'tell', when: 'error' }])
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  workers[0]?.emit({ type: 'done', status: 'failed', reason: 'No answer' })
  await until(run, 'completed')
  expect(finished(run).at(-1)).toBe('tell:next:No answer')
  const limited = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  workers[1]?.emit({ type: 'done', status: 'limit', reason: 'Reached the step limit' })
  await until(limited, 'limit')
})

test('results an agent hands over can be used by name, and a list by a for-each step', async () => {
  const bot = save('W', [
    { id: 'find', type: 'agent', prompt: 'Find', fields: [{ name: 'price', type: 'number' }, { name: 'names', type: 'list' }] },
    { id: 'all', type: 'each', items: '{{find.names}}' },
    { id: 'show', type: 'message', text: '{{all.item}} {{find.price}}' },
  ], [line('find', 'all')[0] ?? {}, { from: 'all', to: 'show', when: 'item' }])
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  expect(workers[0]?.sent[0]).toMatchObject({ fields: [{ name: 'price' }, { name: 'names' }] })
  workers[0]?.emit({ type: 'audit', id: 1, event: { type: 'tool.call', toolUseId: 't', name: 'give_result', input: { price: 5, names: ['Ada', 'Bo'] } } })
  workers[0]?.emit({ type: 'audit', id: 2, event: { type: 'tool.result', toolUseId: 't', name: 'give_result', status: 'success', output: 'Noted', durationMs: 1 } })
  agentReplies('Found them')
  await until(run, 'completed')
  expect(finished(run).filter((entry) => entry.startsWith('show'))).toEqual(['show:next:Ada 5', 'show:next:Bo 5'])
})

test('a failed run goes on at the broken step with the fixed bot, keeping earlier results', async () => {
  respond = (command) => ({ exitCode: command.includes('broken') ? 1 : 0, output: command.includes('fixed') ? 'good' : 'first' })
  const steps = (command: string) => [shell('one'), shell('two', command), { id: 'end', type: 'message', text: '{{one.output}} {{two.output}}' }]
  const bot = save('W', steps('broken'), line('one', 'two', 'end'))
  const run = runs.start(bot, 'x')
  await until(run, 'failed')
  store.saveBot(bot.id, { ...bot.config, workflow: Workflow.parse({ steps: steps('fixed'), edges: line('one', 'two', 'end') }) })
  expect(runs.continueRun(run.id)).toMatchObject({ id: run.id, status: 'running' })
  await until(run, 'completed')
  expect(finished(run)).toEqual(['one:next:first', 'two:next:first', 'two:next:good', 'end:next:first good'])
  expect(commands.filter((command) => command.includes('one'))).toHaveLength(1)
  expect(() => runs.continueRun(run.id)).toThrow(/without completing/)
  expect(store.verify()).toMatchObject({ ok: true })
})

test('a run is not continued if its step is gone', async () => {
  respond = () => ({ exitCode: 1, output: '' })
  const bot = save('W', [shell('one')], [])
  const run = runs.start(bot, '')
  await until(run, 'failed')
  store.saveBot(bot.id, { ...bot.config, workflow: Workflow.parse({ steps: [shell('other')], edges: [] }) })
  expect(() => runs.continueRun(run.id)).toThrow(/no longer has the step one/)
})

test('continuing inside a for-each goes on with the same item', async () => {
  let broken = true
  respond = (command) => ({ exitCode: command.includes('b') && broken ? 1 : 0, output: 'ok' })
  const bot = save('W', [{ id: 'all', type: 'each', items: 'a\nb\nc' }, { id: 'do', type: 'file', action: 'write', path: '{{all.item}}', content: '' }], [{ from: 'all', to: 'do', when: 'item' }])
  const run = runs.start(bot, '')
  respond = (command) => ({ exitCode: command.includes("FILE='b'") && broken ? 1 : 0, output: 'ok' })
  await until(run, 'failed')
  broken = false
  runs.continueRun(run.id)
  await until(run, 'completed')
  expect(commands.map((command) => /FILE='(\w)'/.exec(command)?.[1])).toEqual(['a', 'b', 'b', 'c'])
})

test('one step can be tried with examples, without the rest of the workflow', async () => {
  const bot = save('W', [shell('one'), { id: 'two', type: 'message', text: '{{one.output}} for {{task}}' }], line('one', 'two'))
  const step = bot.config.workflow?.steps[1]
  if (!step) throw new Error('unreachable')
  const run = runs.start({ ...bot, config: trialConfig(bot.config) }, 'Try two', { trial: { step, values: { 'one.output': '42', task: 'Ada' } } })
  await until(run, 'completed')
  expect(finished(run)).toEqual(['two:next:42 for Ada'])
  expect(commands).toEqual([])
  expect(store.getRun(run.id)?.hasConversation).toBe(false)
})

test('the user can talk to the agent of a workflow, but not between steps', async () => {
  const bot = save('W', [{ id: 'think', type: 'agent', prompt: 'Go' }, { id: 'ask', type: 'approval', message: 'Fine?' }], line('think', 'ask'))
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  runs.say(run.id, 'Hurry')
  workers[0]?.emit({ type: 'gate', id: 1, request: { kind: 'model' } })
  expect(workers[0]?.sent.at(-1)).toMatchObject({ verdict: { messages: ['Hurry'] } })
  agentReplies('Done')
  await until(run, 'waiting')
  expect(() => runs.say(run.id, 'Hello?')).toThrow(/nobody would read it/)
  answer(false)
  await until(run, 'stopped')
  expect(() => runs.say(run.id, 'And now?')).toThrow(/Only agents/)
})

test('a loop that gives up takes its own way out, if there is one', async () => {
  const steps = [shell('a'), { id: 'l', type: 'loop', until: 'false', maxTimes: 1 }, { id: 'fine', type: 'message', text: 'fine' }, { id: 'gave-up', type: 'message', text: 'gave up' }]
  const edges = [...line('a', 'l'), { from: 'l', to: 'a', when: 'again' }, { from: 'l', to: 'fine', when: 'done' }, { from: 'l', to: 'gave-up', when: 'limit' }]
  const run = runs.start(save('W', steps, edges), '')
  await until(run, 'completed')
  expect(commands).toHaveLength(2)
  expect(finished(run).slice(-2)).toEqual(['l:limit:Stopped after repeating 1 times', 'gave-up:next:gave up'])
  const met = runs.start(save('M', steps.with(1, { id: 'l', type: 'loop', until: 'true', maxTimes: 1 }), edges), '')
  await until(met, 'completed')
  expect(finished(met).at(-1)).toBe('fine:next:fine')
})

test('a switch goes the way of the matching case, or else the other way', async () => {
  const bot = save('W', [
    { id: 'sort', type: 'switch', value: ' {{task}} ', cases: ['Billing', 'a "bug"'] },
    { id: 'pay', type: 'message', text: 'pay {{sort.output}}' }, { id: 'fix', type: 'message', text: 'fix' }, { id: 'rest', type: 'message', text: 'rest {{sort.output}}' },
  ], [{ from: 'sort', to: 'pay', when: 'is Billing' }, { from: 'sort', to: 'fix', when: 'is a "bug"' }, { from: 'sort', to: 'rest', when: 'other' }])
  for (const [task, last] of [['billing', 'pay:next:pay Billing'], ['a "bug"', 'fix:next:fix'], ['bill', 'rest:next:rest bill']] as const) {
    const run = runs.start(bot, task)
    await until(run, 'completed')
    expect(finished(run).at(-1)).toBe(last)
  }
})

test('a stop step ends the run as failed with its reason, and such a run is not continued', async () => {
  respond = () => ({ exitCode: 1, output: 'boom' })
  const bot = save('W', [shell('bad'), { id: 'end', type: 'stop', outcome: 'failed', message: 'No good: {{bad.output}}' }], [{ from: 'bad', to: 'end', when: 'error' }])
  const run = runs.start(bot, '')
  await until(run, 'failed')
  expect(store.getRun(run.id)?.reason).toBe('No good: boom')
  expect(() => runs.continueRun(run.id)).toThrow(/on purpose/)
})

test('a stop step ends a for-each early, and without a message the answer stays', async () => {
  const bot = save('W', [
    { id: 'all', type: 'each', items: 'a\nb\nc' }, { id: 'show', type: 'message', text: '{{all.item}}' },
    { id: 'found', type: 'condition', if: 'all.item == "b"' }, { id: 'end', type: 'stop', outcome: 'completed' }, shell('after'),
  ], [{ from: 'all', to: 'show', when: 'item' }, ...line('show', 'found'), { from: 'found', to: 'end', when: 'true' }, { from: 'all', to: 'after', when: 'done' }])
  const run = runs.start(bot, '')
  await until(run, 'completed')
  expect(commands).toEqual([])
  expect(finished(run).filter((entry) => entry.startsWith('show'))).toEqual(['show:next:a', 'show:next:b'])
  const loud = runs.start(save('L', [{ id: 'hi', type: 'message', text: 'hi' }, { id: 'end', type: 'stop', outcome: 'completed', message: 'Bye' }], line('hi', 'end')), '')
  await until(loud, 'completed')
  expect(answerOf(store.runEvents(loud.id).map(({ event }) => event))).toBe('Bye')
  const quiet = runs.start(save('Q', [{ id: 'hi', type: 'message', text: 'hi' }, { id: 'end', type: 'stop', outcome: 'completed' }], line('hi', 'end')), '')
  await until(quiet, 'completed')
  expect(answerOf(store.runEvents(quiet.id).map(({ event }) => event))).toBe('hi')
})

test('a refused approval goes its own way if there is one, also when nobody answered', async () => {
  const bot = save('W', [{ id: 'ok', type: 'approval', message: 'Go?' }, shell('go'), { id: 'no', type: 'message', text: 'No: {{ok.output}}' }], [{ from: 'ok', to: 'go' }, { from: 'ok', to: 'no', when: 'denied' }],
    { limits: { ...defaultBot(providerId).limits, maxWaitHours: 1 } })
  const run = runs.start(bot, '')
  await until(run, 'waiting')
  answer(false)
  await until(run, 'completed')
  expect(finished(run)).toEqual(['ok:denied:denied', 'no:next:No: denied'])
  const ignored = runs.start(bot, '')
  await until(ignored, 'waiting')
  runs.expire(Date.now() + 2 * 3_600_000)
  await until(ignored, 'completed')
  expect(finished(ignored).at(-1)).toBe('no:next:No: nobody answered')
  expect(commands).toEqual([])
})

test('a question with choices takes only one of them', async () => {
  const bot = save('W', [{ id: 'ask', type: 'question', question: 'Which?', choices: ['Red', '{{task}}', ' red2 '] }], [])
  const run = runs.start(bot, 'Blue')
  await until(run, 'waiting')
  const [question] = store.pendingApprovals()
  expect(question?.subject).toMatchObject({ choices: ['Red', 'Blue', 'red2'] })
  expect(() => runs.decide(question?.id ?? '', true, 'Green')).toThrow('Red, Blue')
  expect(() => runs.decide(question?.id ?? '', true)).toThrow('Red, Blue')
  expect(statusOf(run)).toBe('waiting')
  runs.decide(question?.id ?? '', true, 'blue ')
  await until(run, 'completed')
  expect(finished(run)).toEqual(['ask:next:Blue'])
})

const retried = (run: Run) => store.runEvents(run.id).flatMap(({ event }) => (event.type === 'step.retrying' ? [`${event.stepId}:${event.tries}:${event.reason}`] : []))
const twice = { retries: 2, retryDelaySec: 0 }

test('a step tries again until it works, and only then is it finished', async () => {
  let count = 0
  respond = () => ({ exitCode: ++count < 3 ? 7 : 0, output: `try ${count}` })
  const run = runs.start(save('W', [shell('a', 'x', twice), { id: 'end', type: 'message', text: '{{a.output}} {{a.exitCode}}' }], line('a', 'end')), '')
  await until(run, 'completed')
  expect(retried(run)).toEqual(['a:1:the command failed with exit code 7', 'a:2:the command failed with exit code 7'])
  expect(finished(run)).toEqual(['a:next:try 3', 'end:next:try 3 0'])
})

test('a step gets one try unless asked, and fails, goes its error path or is tolerated only after the last', async () => {
  respond = () => ({ exitCode: 1, output: 'no' })
  const once = runs.start(save('Once', [shell('a')], []), '')
  await until(once, 'failed')
  expect(commands).toHaveLength(1)
  const strict = runs.start(save('Strict', [shell('a', 'x', twice)], []), '')
  await until(strict, 'failed')
  expect(store.getRun(strict.id)?.reason).toBe('a: the command failed with exit code 1')
  expect(commands).toHaveLength(4)
  // Continuing gives it all its tries again.
  runs.continueRun(strict.id)
  await until(strict, 'failed')
  await vi.waitFor(() => expect(commands).toHaveLength(7))
  const caught = runs.start(save('Caught', [shell('a', 'x', twice), { id: 'tell', type: 'message', text: '{{a.error}}' }], [{ from: 'a', to: 'tell', when: 'error' }]), '')
  await until(caught, 'completed')
  expect(commands).toHaveLength(10)
  expect(finished(caught)).toEqual(['a:error:no', 'tell:next:the command failed with exit code 1'])
  const lenient = runs.start(save('Lenient', [shell('a', 'x', { ...twice, allowFailure: true })], []), '')
  await until(lenient, 'completed')
  expect(commands).toHaveLength(13)
})

test('code, browser, file, API and connected tool steps try again too', async () => {
  connect()
  let fail = true
  respond = (command) => {
    fail = !fail
    if (command.includes('curl --silent')) return { exitCode: 0, output: `x\nmithril-status:${fail ? 200 : 503}` }
    return { exitCode: fail ? 0 : 1, output: fail ? '{"ok":true,"text":"fine"}' : 'broken' }
  }
  const policy = { ...defaultBot().policy, 'network.newDomain': 'allow' as const, 'mcp.use': 'allow' as const }
  const steps = [
    { id: 'c', type: 'code', code: 'return 1', ...twice }, { id: 'b', type: 'browser', action: 'read', ...twice }, { id: 'f', type: 'file', action: 'write', path: 'a', ...twice },
    { id: 'h', type: 'http', url: 'https://x.dev/', ...twice },
  ]
  const run = runs.start(save('W', steps, line('c', 'b', 'f', 'h'), { policy }), '')
  await vi.waitFor(() => expect(store.getRun(run.id)).toMatchObject({ status: 'completed', reason: null }))
  expect(retried(run).map((entry) => entry.slice(0, 3))).toEqual(['c:1', 'b:1', 'f:1', 'h:1'])
  toolAnswer = ''
  const call = vi.spyOn(toolCalls, 'push').mockImplementationOnce(() => {
    throw new Error('Server is away')
  })
  const tool = runs.start(save('T', [{ ...CALL, ...twice }], [], { policy, connections: [{ server: 'tracker', tools: null }] }), '')
  await vi.waitFor(() => expect(store.getRun(tool.id)).toMatchObject({ status: 'completed', reason: null }))
  expect(retried(tool)).toEqual(['call:1:Server is away'])
  expect(call).toHaveBeenCalledTimes(2)
})

test('what a rule or the user refuses is not tried again, but each try asks', async () => {
  respond = () => ({ exitCode: 1, output: 'no' })
  const denied = runs.start(save('D', [shell('a', 'x', twice)], [], { commands: { only: ['git'], never: [] } }), '')
  await until(denied, 'failed')
  expect(retried(denied)).toEqual([])
  const run = runs.start(save('W', [shell('a', 'x', twice)], [], { policy: { ...defaultBot().policy, shell: 'ask' } }), '')
  await until(run, 'waiting')
  answer(true)
  await vi.waitFor(() => expect(retried(run)).toHaveLength(1))
  await until(run, 'waiting')
  expect(commands).toHaveLength(1)
  // The log says which try this is, also after a restart.
  await runs.stopAll()
  runs = manager()
  runs.recover()
  runs.resumeWaiting()
  answer(true)
  await vi.waitFor(() => expect(retried(run).map((entry) => entry.slice(0, 3))).toEqual(['a:1', 'a:2']))
  await until(run, 'waiting')
  answer(false)
  await until(run, 'failed')
  expect(commands).toHaveLength(2)
  expect(store.getRun(run.id)?.reason).toContain('denied')
  expect(retried(run)).toHaveLength(2)
})

test('a command that failed after a site was refused is not tried again', async () => {
  const bot = save('W', [shell('a', 'x', twice)], [])
  let current = ''
  respond = () => {
    store.append(current, { type: 'network.request', host: 'bad.dev', method: 'GET', path: '/', allowed: false, reason: 'no' })
    return { exitCode: 1, output: 'no' }
  }
  const run = runs.start(bot, '')
  current = run.id
  await until(run, 'failed')
  expect(commands).toHaveLength(1)
  expect(retried(run)).toEqual([])
})

const HELD = { site: () => egress.network('new.dev', false), secret: () => egress.secret('KEY', 'api.dev') }
test.each([['site', true], ['site', false], ['secret', true], ['secret', false]] as const)('a command that failed while the user was asked about a %s is tried again only after a yes (%s)', async (kind, approved) => {
  const policy = { ...defaultBot().policy, 'network.newDomain': 'ask', 'secrets.use': 'ask' } as const
  respond = () => {
    const verdict = HELD[kind]()
    egress.logRequest({ host: 'new.dev', method: 'GET', path: '/' }, verdict, false)
    return { exitCode: verdict.allow ? 0 : 1, output: 'x' }
  }
  // The answer comes before the command ends, so the run never waits.
  during = async () => answer(approved)
  const run = runs.start(save('W', [shell('a', 'x', twice)], [], { policy }), '')
  await until(run, approved ? 'completed' : 'failed')
  expect(commands).toHaveLength(approved ? 2 : 1)
  expect(retried(run)).toHaveLength(approved ? 1 : 0)
  const events = store.runEvents(run.id).map(({ event }) => event)
  expect(events.some(({ type }) => type === 'run.paused')).toBe(false)
  expect(events).toContainEqual(expect.objectContaining({ type: 'network.request', allowed: false, undecided: true }))
  if (!approved) expect(events).toContainEqual(expect.objectContaining({ type: 'step.finished', final: true }))
})

test('a yes to one site does not make up for another that a rule refused', async () => {
  const policy = { ...defaultBot().policy, 'network.newDomain': 'ask' } as const
  respond = () => {
    egress.logRequest({ host: 'new.dev', method: 'GET', path: '/' }, egress.network('new.dev', false), false)
    egress.logRequest({ host: 'bad.dev', method: 'GET', path: '/' }, { allow: false, reason: 'no' }, false)
    return { exitCode: 1, output: 'x' }
  }
  during = async () => answer(true)
  const run = runs.start(save('W', [shell('a', 'x', twice)], [], { policy }), '')
  await until(run, 'failed')
  expect(commands).toHaveLength(1)
})

test('what an open page is refused does not keep a later step from trying again', async () => {
  respond = () => {
    egress.logRequest({ host: 'ads.dev', method: 'GET', path: '/' }, { allow: false, reason: 'no' }, true)
    return { exitCode: commands.length < 3 ? 1 : 0, output: 'x' }
  }
  const run = runs.start(save('W', [shell('a', 'x', twice)], []), '')
  await until(run, 'completed')
  expect(retried(run)).toHaveLength(2)
  expect(store.runEvents(run.id).map(({ event }) => event)).toContainEqual(expect.objectContaining({ type: 'network.request', host: 'ads.dev', fromBrowser: true }))
})

test('a request that worked is not sent again when its answer lacks the value', async () => {
  respond = () => ({ exitCode: 0, output: '{}\nmithril-status:200' })
  const policy = { ...defaultBot().policy, 'network.newDomain': 'allow' as const }
  const run = runs.start(save('W', [{ id: 'a', type: 'http', method: 'POST', url: 'https://x.dev/', pick: 'id', ...twice }], [], { policy }), '')
  await until(run, 'failed')
  expect(commands).toHaveLength(1)
})

test('an agent that tries again starts over, hears the user again, and leaves nothing of the try before', async () => {
  const bot = save('W', [{ id: 'think', type: 'agent', prompt: 'Go', fields: [{ name: 'price' }], ...twice }, { id: 'tell', type: 'message', text: '{{think.output}}[{{think.price}}]' }], line('think', 'tell'))
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  runs.say(run.id, 'Hurry')
  workers[0]?.emit({ type: 'gate', id: 1, request: { kind: 'model' } })
  workers[0]?.emit({ type: 'audit', id: 2, event: { type: 'tool.call', toolUseId: 't', name: 'give_result', input: { price: 'old' } } })
  workers[0]?.emit({ type: 'audit', id: 3, event: { type: 'tool.result', toolUseId: 't', name: 'give_result', status: 'success', output: 'Noted', durationMs: 1 } })
  workers[0]?.emit({ type: 'audit', id: 4, event: { type: 'model.result', text: 'half', stopReason: 'endTurn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 100 }, durationMs: 1, error: null } })
  workers[0]?.emit({ type: 'done', status: 'failed', reason: 'No answer' })
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  const { limits } = bot.config
  expect(workers[1]?.sent[0]).toMatchObject({ type: 'start', task: 'Go', resume: null, earlier: null, limits: { maxTurns: limits.maxTurns - 1, maxTokens: limits.maxTokens - 100 } })
  workers[1]?.emit({ type: 'gate', id: 1, request: { kind: 'model' } })
  expect(workers[1]?.sent.at(-1)).toMatchObject({ verdict: { messages: ['Hurry'] } })
  agentReplies('Done')
  await until(run, 'completed')
  expect(retried(run)).toEqual(['think:1:No answer'])
  expect(finished(run).at(-1)).toBe('tell:next:Done[]')

  const limited = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(3))
  workers[2]?.emit({ type: 'done', status: 'limit', reason: 'Reached the step limit' })
  await until(limited, 'limit')
  expect(retried(limited)).toEqual([])
})

test('a handoff tries again with a new run, unless the user stopped the other bot', async () => {
  store.saveBot(undefined, { ...defaultBot(providerId), name: 'Helper', model: { providerId, modelId: 'm' } })
  const bot = save('W', [{ id: 'go', type: 'handoff', bot: 'Helper', task: 'x', ...twice }], [])
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  workers[0]?.emit({ type: 'done', status: 'failed', reason: 'No answer' })
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  await until(run, 'waiting')
  const child = store.openChildren(run.id)[0]
  await runs.stop(child?.id ?? '')
  await until(run, 'failed')
  expect(retried(run)).toHaveLength(1)
  expect(workers).toHaveLength(2)
})

const runsOf = (bot: Bot) => store.listRuns().filter(({ botId }) => botId === bot.id)
const asks = { policy: { ...defaultBot().policy, shell: 'ask' as const } }
const handTo = (bot: string, extra: object = twice) => ({ id: 'go', type: 'handoff', bot, task: 'x', ...extra })

test('a handoff is not tried again when the user or a rule refused the other workflow something', async () => {
  const helper = save('Helper', [shell('a')], [], asks)
  const run = runs.start(save('W', [handTo('Helper')], []), '')
  await vi.waitFor(() => expect(store.pendingApprovals()).toHaveLength(1))
  answer(false)
  await until(run, 'failed')
  expect(runsOf(helper).map(({ status }) => status)).toEqual(['failed'])
  expect(retried(run)).toEqual([])
  expect(store.pendingApprovals()).toEqual([])

  const ruled = save('Ruled', [shell('a')], [], { commands: { only: ['git'], never: [] } })
  const other = runs.start(save('V', [handTo('Ruled')], []), '')
  await until(other, 'failed')
  expect(runsOf(ruled)).toHaveLength(1)
  expect(retried(other)).toEqual([])
  expect(commands).toEqual([])
})

/** What the worker of an agent does when it calls a tool. */
const callsTool = (worker: FakeWorker | undefined, toolUseId: string, name: string, input: object) => {
  worker?.emit({ type: 'gate', id: 1, request: { kind: 'tool', toolUseId, name, input } })
  const verdict = worker?.sent.at(-1)
  if (verdict?.type === 'verdict' && verdict.verdict.verdict === 'pause') worker?.emit({ type: 'paused', state: { snapshot: {}, interruptIds: ['i'] } })
  else worker?.emit({ type: 'audit', id: 2, event: { type: 'tool.call', toolUseId, name, input } })
}
const gaveUp = { type: 'done', status: 'failed', reason: 'No results' }
const refusedCalls = (run: Run) => store.runEvents(run.id).flatMap(({ event }) => (event.type === 'tool.call' && event.refused ? [event.name] : []))

test('an agent step that fails after the user said no is not tried again, and neither is its handoff', async () => {
  const think = { id: 'think', type: 'agent', prompt: 'Go', fields: [{ name: 'price' }], ...twice }
  // Also without tries of its own, the bot that handed the work over has to hear of it.
  for (const step of [think, { ...think, retries: 0 }]) {
    workers = []
    const helper = save(`Helper ${step.retries}`, [step], [], asks)
    const run = runs.start(save(`W ${step.retries}`, [handTo(helper.config.name)], []), '')
    await vi.waitFor(() => expect(workers).toHaveLength(1))
    callsTool(workers[0], 't', 'shell', { command: 'rm x' })
    await vi.waitFor(() => expect(store.pendingApprovals()).toHaveLength(1))
    answer(false)
    await vi.waitFor(() => expect(workers).toHaveLength(2))
    callsTool(workers[1], 't', 'shell', { command: 'rm x' })
    workers[1]?.emit(gaveUp)
    await until(run, 'failed')
    const [child] = runsOf(helper)
    if (!child) throw new Error('unreachable')
    expect(runsOf(helper)).toHaveLength(1)
    expect(refusedCalls(child)).toEqual(['shell'])
    expect([retried(run), retried(child)]).toEqual([[], []])
    expect(store.runEvents(child.id).map(({ event }) => event)).toContainEqual(expect.objectContaining({ type: 'step.finished', stepId: 'think', final: true }))
  }
})

test('a tool name that the agent made up does not keep its step from trying again', async () => {
  const run = runs.start(save('W', [{ id: 'think', type: 'agent', prompt: 'Go', ...twice }], []), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  callsTool(workers[0], 't', 'read_mind', {})
  expect(workers[0]?.sent).toContainEqual(expect.objectContaining({ verdict: expect.objectContaining({ verdict: 'deny', reason: 'There is no tool called read_mind.' }) }))
  workers[0]?.emit(gaveUp)
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  expect(refusedCalls(run)).toEqual([])
  agentReplies('Done')
  await until(run, 'completed')
})

test('an agent step that fails after a rule refused a tool is not tried again, but a blocked site, a mistake or an earlier refusal does not count', async () => {
  const agent = (id: string) => ({ id, type: 'agent', prompt: 'Go', ...twice })
  const bot = save('W', [agent('a'), agent('b')], line('a', 'b'), { commands: { only: ['git'], never: [] }, policy: { ...defaultBot().policy, 'network.newDomain': 'deny' } })
  const run = runs.start(bot, '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  callsTool(workers[0], 't', 'shell', { command: 'curl x' })
  agentReplies('Did without')
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  callsTool(workers[1], 't', 'browser', { action: 'open', url: 'nonsense' })
  callsTool(workers[1], 'u', 'browser', { action: 'open', url: 'https://blocked.dev' })
  workers[1]?.emit(gaveUp)
  await vi.waitFor(() => expect(workers).toHaveLength(3))
  expect(retried(run)).toEqual(['b:1:No results'])
  callsTool(workers[2], 't', 'shell', { command: 'curl x' })
  workers[2]?.emit(gaveUp)
  await until(run, 'failed')
  expect(retried(run)).toHaveLength(1)
  expect(refusedCalls(run)).toEqual(['shell', 'shell'])
})

test('a handoff to an agent that failed after a refusal is not tried again', async () => {
  const helper = store.saveBot(undefined, { ...defaultBot(providerId), name: 'Helper', model: { providerId, modelId: 'm' }, commands: { only: ['git'], never: [] } })
  const run = runs.start(save('W', [handTo('Helper')], []), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  callsTool(workers[0], 't', 'shell', { command: 'curl x' })
  workers[0]?.emit(gaveUp)
  await until(run, 'failed')
  expect(runsOf(helper)).toHaveLength(1)
  expect(retried(run)).toEqual([])
})

test('a handoff that was cut off by closing the app is tried again', async () => {
  const helper = store.saveBot(undefined, { ...defaultBot(providerId), name: 'Helper', model: { providerId, modelId: 'm' } })
  const run = runs.start(save('W', [handTo('Helper')], []), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  await until(run, 'waiting')
  await runs.stopAll()
  expect(runsOf(helper).map(({ status }) => status)).toEqual(['stopped'])
  runs = manager()
  runs.recover()
  runs.resumeWaiting()
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  expect(retried(run)).toEqual(['go:1:Helper did not finish (stopped: Mithril was closed)'])
  agentReplies('Done')
  await until(run, 'completed')
})

test('after a crash, a handoff is tried again only once the old containers are gone, and only once', async () => {
  const helper = store.saveBot(undefined, { ...defaultBot(providerId), name: 'Helper', model: { providerId, modelId: 'm' } })
  const run = runs.start(save('W', [handTo('Helper')], []), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  await until(run, 'waiting')
  // A crash: nothing gets to end.
  runs = manager()
  const before = homes.length
  runs.recover()
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(runsOf(helper).map(({ status }) => status)).toEqual(['interrupted'])
  expect([statusOf(run), homes.length, workers.length, retried(run).length]).toEqual(['waiting', before, 1, 0])
  runs.resumeWaiting()
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  expect(runsOf(helper)).toHaveLength(2)
  expect(retried(run)).toHaveLength(1)
  agentReplies('Done')
  await until(run, 'completed')
  expect(runsOf(helper)).toHaveLength(2)
})

test('after a crash, an answer or a stopped handoff does not start anything before the old containers are gone', async () => {
  const asking = [{ id: 'ok', type: 'approval', message: 'Go on?' }, shell('a')]
  const asked = runs.start(save('Asks', asking, line('ok', 'a')), '')
  await until(asked, 'waiting')
  save('Helper', asking, line('ok', 'a'))
  const run = runs.start(save('W', [handTo('Helper', {})], []), '')
  await vi.waitFor(() => expect(store.pendingApprovals()).toHaveLength(2))
  await until(run, 'waiting')
  runs = manager()
  const before = homes.length
  runs.recover()
  const [child] = store.openChildren(run.id)
  await runs.stop(child?.id ?? '')
  answer(true)
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect([statusOf(asked), statusOf(run), homes.length]).toEqual(['waiting', 'waiting', before])
  runs.resumeWaiting()
  await until(asked, 'completed')
  await until(run, 'failed')
})

test('in a test, a handoff that tries again waits until the computer of the try before is deleted', async () => {
  const helper = save('Helper', [shell('a')], [])
  const bot = save('W', [handTo('Helper', { ...twice, files: ['f.txt'] })], [], { tests: [BotTest.parse({ name: 'T', task: 'x' })] })
  let release = () => {}
  reset = (home) => (home.endsWith(helper.id) && cleared.push(home) === 1 ? new Promise((resolve) => (release = resolve)) : Promise.resolve())
  respond = () => ({ exitCode: commands.length === 1 ? 1 : 0, output: 'x' })
  const run = runs.start(bot, 'x', { test: 'T' })
  await vi.waitFor(() => expect(retried(run)).toHaveLength(1))
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(uploads).toHaveLength(1)
  release()
  await until(run, 'completed')
  expect(uploads).toHaveLength(2)
})

test('a refusal is passed on through several handoffs, and still goes the error path', async () => {
  const last = save('Last', [shell('a')], [], asks)
  const middle = save('Middle', [handTo('Last')], [])
  const run = runs.start(save('W', [handTo('Middle'), { id: 'tell', type: 'message', text: '{{go.error}}' }], [{ from: 'go', to: 'tell', when: 'error' }]), '')
  await vi.waitFor(() => expect(store.pendingApprovals()).toHaveLength(1))
  answer(false)
  await until(run, 'completed')
  expect([runsOf(last), runsOf(middle)].map(({ length }) => length)).toEqual([1, 1])
  expect(retried(run)).toEqual([])
  expect(finished(run).at(-1)).toContain('Middle did not finish')
})

test('a handoff is tried again when the other workflow had a way out of the refusal and failed later', async () => {
  respond = () => ({ exitCode: 1, output: 'no' })
  const helper = save('Helper', [shell('a', 'curl x'), shell('b', 'git x')], [{ from: 'a', to: 'b', when: 'error' }], { commands: { only: ['git'], never: [] } })
  const run = runs.start(save('W', [handTo('Helper')], []), '')
  await until(run, 'failed')
  expect(runsOf(helper)).toHaveLength(3)
  expect(retried(run)).toHaveLength(2)
})

test('an agent step whose process crashes has its extra tries and error path too', async () => {
  const steps = [{ id: 'think', type: 'agent', prompt: 'Go', retries: 1, retryDelaySec: 0 }, { id: 'tell', type: 'message', text: '{{think.error}}' }]
  const run = runs.start(save('W', steps, [{ from: 'think', to: 'tell', when: 'error' }]), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  workers[0]?.exit(9)
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  expect(retried(run)).toEqual(['think:1:The agent process exited unexpectedly (code 9)'])
  // The process that is gone has no more say.
  workers[0]?.exit(9)
  workers[1]?.exit(9)
  await until(run, 'completed')
  expect(finished(run).at(-1)).toBe('tell:next:The agent process exited unexpectedly (code 9)')

  const plain = runs.start(save('Plain', [{ id: 'think', type: 'agent', prompt: 'Go' }], []), '')
  await vi.waitFor(() => expect(workers).toHaveLength(3))
  workers[2]?.exit(9)
  await until(plain, 'failed')
  expect(workers).toHaveLength(3)
})

/** A workflow whose agent has crashed while its computer takes its time to shut down. */
const crashing = async (extra: object) => {
  const steps = [{ id: 'think', type: 'agent', prompt: 'Go', retryDelaySec: 0, ...extra }, shell('tidy')]
  const run = runs.start(save('W', steps, [{ from: 'think', to: 'tidy', when: 'error' }]), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  const settle: { resolve: () => void; reject: (error: Error) => void }[] = []
  stopBox = () => new Promise((resolve, reject) => void settle.push({ resolve, reject }))
  workers[0]?.exit(9)
  await vi.waitFor(() => expect(settle).toHaveLength(1))
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect([homes.length, workers.length, commands.length]).toEqual([1, 1, 0])
  return { run, settle }
}

test.each([['another try', { retries: 1 }], ['the error path', {}]])('after an agent process crashes, %s waits until its computer is gone and gets a new one', async (_what, extra) => {
  const { run, settle } = await crashing(extra)
  // What it left running can still ask for sites. That belongs to the try that crashed.
  egress.logRequest({ host: 'late.dev', method: 'GET', path: '/' } as Parameters<EgressPolicy['logRequest']>[0], { allow: false, reason: 'not allowed' }, false)
  settle[0]?.resolve()
  stopBox = async () => {}
  if ('retries' in extra) {
    await vi.waitFor(() => expect(workers).toHaveLength(2))
    expect(workers[0]?.sent[0]).not.toMatchObject({ briefing: expect.stringContaining('Your computer restarted') })
    expect(workers[1]?.sent[0]).toMatchObject({ briefing: expect.stringContaining('Your computer restarted') })
    agentReplies('Done')
  }
  await until(run, 'completed')
  expect(homes).toHaveLength(2)
  const types = store.runEvents(run.id).map(({ event }) => event.type)
  expect(types.indexOf('network.request')).toBeLessThan(types.indexOf('retries' in extra ? 'step.retrying' : 'step.finished'))
  expect(types.filter((type) => type === 'sandbox.started')).toHaveLength(2)
})

test('a run whose computer does not shut down after a crash ends, and tries to shut it down once more', async () => {
  const { run, settle } = await crashing({ retries: 1 })
  settle[0]?.reject(new Error('docker is stuck'))
  await vi.waitFor(() => expect(settle).toHaveLength(2))
  expect(statusOf(run)).toBe('running')
  settle[1]?.reject(new Error('docker is stuck'))
  await until(run, 'failed')
  expect(store.getRun(run.id)?.reason).toMatch(/exited unexpectedly \(code 9\).*did not shut down.*docker is stuck/)
  expect([homes.length, workers.length, retried(run).length]).toEqual([1, 1, 0])
})

test('stopping a run while the computer of a crashed agent shuts down waits for that, and nothing starts', async () => {
  const { run, settle } = await crashing({ retries: 1 })
  const stopped = runs.stop(run.id)
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(statusOf(run)).toBe('running')
  settle[0]?.resolve()
  await stopped
  expect(statusOf(run)).toBe('stopped')
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect([settle.length, homes.length, workers.length, retried(run).length]).toEqual([1, 1, 1, 0])
})

test('what a crashed agent asked while the user had control is dropped when its step starts over', async () => {
  const policy = { ...defaultBot().policy, shell: 'ask' } as const
  const run = runs.start(save('W', [{ id: 'think', type: 'agent', prompt: 'Go', ...twice }], [], { policy }), '')
  await vi.waitFor(() => expect(workers).toHaveLength(1))
  await vi.waitFor(() => expect(statusOf(run)).toBe('running'))
  runs.say(run.id, 'Hurry')
  runs.setControl(run.id, true)
  workers[0]?.emit({ type: 'gate', id: 1, request: { kind: 'model' } })
  workers[0]?.emit({ type: 'gate', id: 2, request: { kind: 'tool', toolUseId: 't', name: 'shell', input: { command: 'x' } } })
  let stops = 0
  stopBox = async () => void stops++
  workers[0]?.exit(9)
  // The user keeps the computer until they hand it back.
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect([stops, retried(run).length, runs.containerOf(run.id)]).toEqual([0, 0, homes.map((home) => `box-${home}`)[0]])
  runs.setControl(run.id, false)
  await vi.waitFor(() => expect(retried(run)).toHaveLength(1))
  expect(stops).toBe(1)
  await vi.waitFor(() => expect(workers).toHaveLength(2))
  expect(store.pendingApprovals()).toEqual([])
  workers[1]?.emit({ type: 'gate', id: 1, request: { kind: 'model' } })
  expect(workers[1]?.sent.at(-1)).toMatchObject({ verdict: { messages: ['Hurry'] } })
  agentReplies('Done')
  await until(run, 'completed')
})

test('the wait between tries is kept, and stopping the run ends it', async () => {
  respond = () => ({ exitCode: 1, output: 'no' })
  const run = runs.start(save('W', [shell('a', 'x', { retries: 1, retryDelaySec: 3600 })], []), '')
  await vi.waitFor(() => expect(retried(run)).toHaveLength(1))
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(commands).toHaveLength(1)
  await runs.stop(run.id)
  expect(statusOf(run)).toBe('stopped')
  expect(commands).toHaveLength(1)
  const soon = runs.start(save('S', [shell('a', 'x', { retries: 1, retryDelaySec: 1 })], []), '')
  await vi.waitFor(() => expect(statusOf(soon)).toBe('failed'), 3000)
  expect(commands).toHaveLength(3)
})

/** A run whose first step is a tool call that is still going on, before there is any computer. */
const calling = async (needsApproval = false) => {
  connect()
  let settle!: { resolve: (answer: string) => void; reject: (error: Error) => void }
  callTool = () => new Promise((resolve, reject) => (settle = { resolve, reject }))
  const policy = { ...defaultBot().policy, 'mcp.use': needsApproval ? 'ask' as const : 'allow' as const }
  const steps = [{ ...CALL, retries: 1, retryDelaySec: 3600 }]
  const run = runs.start(save('W', steps, [], { policy, connections: [{ server: 'tracker', tools: null }] }), '')
  if (needsApproval) {
    await until(run, 'waiting')
    answer(true)
  }
  await vi.waitFor(() => expect(toolCalls).toHaveLength(1))
  return { run, settle }
}

test.each([['at once', false], ['after an approval', true]])('stopping during a tool call that then fails does not wait for another try, when it ran %s', async (_when, needsApproval) => {
  const { run, settle } = await calling(needsApproval)
  await runs.stop(run.id)
  settle.reject(new Error('gone'))
  await until(run, 'stopped')
  expect(retried(run)).toEqual([])
  expect(toolCalls).toHaveLength(1)
})

test('closing the app during a tool call that then fails does not wait for another try', async () => {
  const { run, settle } = await calling()
  const closed = runs.stopAll()
  settle.reject(new Error('gone'))
  await closed
  expect(statusOf(run)).toBe('stopped')
  expect(retried(run)).toEqual([])
})

test('a tool call that works while the run is being stopped is still logged as done', async () => {
  const { run, settle } = await calling()
  await runs.stop(run.id)
  settle.resolve('made it')
  await until(run, 'stopped')
  expect(finished(run)).toEqual(['call:next:made it'])
})

test('handing the computer back during the wait between tries does not count the rest of it towards the time limit', async () => {
  vi.useFakeTimers()
  respond = () => ({ exitCode: commands.length === 1 ? 1 : 0, output: 'x' })
  const limits = { ...defaultBot().limits, maxMinutes: 1 }
  const run = runs.start(save('W', [shell('a', 'x', { retries: 1, retryDelaySec: 600 })], [], { limits }), '')
  await vi.advanceTimersByTimeAsync(10)
  expect(retried(run)).toHaveLength(1)
  runs.setControl(run.id, true)
  await vi.advanceTimersByTimeAsync(1000)
  runs.setControl(run.id, false)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(statusOf(run)).toBe('running')
  await vi.advanceTimersByTimeAsync(300_000)
  expect(statusOf(run)).toBe('completed')
  expect(commands).toHaveLength(2)
})
