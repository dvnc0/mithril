import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { EgressProxy } from '../egress/proxy.ts'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { defaultBot, type Bot, type BotConfig } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import { Workflow } from '../shared/workflow.ts'
import type { ToWorker } from '../shared/worker.ts'
import { BlobStore } from './blobs.ts'
import { RunManager } from './runs.ts'
import { shellCommand } from './steps.ts'
import { Store } from './store.ts'

type FakeWorker = { sent: ToWorker[]; emit: (message: unknown) => void }

let dir: string
let store: Store
let runs: RunManager
let workers: FakeWorker[]
let commands: string[]
let uploads: string[]
let respond: (command: string) => { exitCode: number; output: string }
let providerId: string
let manager: () => RunManager

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-flow-'))
  store = new Store(':memory:')
  providerId = store.saveProvider(undefined, { name: 'P', baseUrl: 'https://x.test', api: 'chat', keyEnc: null }).id
  workers = []
  commands = []
  uploads = []
  respond = () => ({ exitCode: 0, output: 'ok' })
  const sandbox: SandboxRuntime = {
    image: 'img',
    problem: async () => null,
    imageReady: async () => true,
    buildImage: async () => {},
    start: async ({ botId }) => `box-${botId}`,
    exec: async (_name, command, { stdin }) => {
      commands.push(stdin ? `${command} <<< ${stdin}` : command)
      return { ...respond(command), timedOut: false }
    },
    stop: async () => {},
    readFile: async (_name, path) => Buffer.from(`contents of ${path}`),
    upload: async (botId, name, data) => void uploads.push(`${botId} ${name} ${Buffer.from(data).toString()}`),
    openDesktop: () => {
      throw new Error('not used')
    },
    resetWorkspace: async () => {},
    removeOrphans: async () => {},
  }
  manager = () =>
    new RunManager({
      store, sandbox,
      blobs: new BlobStore(dir),
      spawnWorker: ({ onMessage }) => {
        const worker: FakeWorker = { sent: [], emit: onMessage }
        workers.push(worker)
        return { send: (message) => worker.sent.push(message), kill: () => {} }
      },
      apiKeyFor: async () => null,
      secretsFor: async (names) => names.map((name) => ({ name, hosts: ['api.dev'], value: 'canary-value-1' })),
      startEgress: async () => ({ close: async () => {} }) as EgressProxy,
      egressRoot: '/nowhere',
      publish: () => {},
    })
  runs = manager()
})
afterEach(() => {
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
