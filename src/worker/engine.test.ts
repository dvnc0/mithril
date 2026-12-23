import { afterEach, expect, test } from 'vitest'
import { startMockOpenAI, type Reply } from '../../tests/mock-openai.ts'
import type { ExecResult } from '../sandbox/runtime.ts'
import type { Delta, WorkerEvent } from '../shared/events.ts'
import { runAgent, type EngineDeps } from './engine.ts'

let close = () => {}
afterEach(() => close())

async function run(replies: Reply[], options: Partial<EngineDeps> & { maxTurns?: number } = {}) {
  const mock = await startMockOpenAI(replies)
  close = mock.close
  const events: WorkerEvent[] = []
  const deltas: Delta[] = []
  const commands: string[] = []
  const { maxTurns = 10, ...deps } = options
  const outcome = await runAgent(
    {
      type: 'start',
      container: 'box',
      task: 'Do it',
      instructions: 'Be brief',
      model: { baseUrl: mock.baseUrl, api: 'chat', apiKey: 'sk-test-key', modelId: 'mock-model' },
      limits: { maxTurns, maxTokens: 100_000 },
    },
    {
      exec: async (command): Promise<ExecResult> => {
        commands.push(command)
        return { exitCode: 0, output: 'hello\n', timedOut: false }
      },
      audit: async (event) => void events.push(event),
      onDelta: (delta) => deltas.push(delta),
      signal: new AbortController().signal,
      ...deps,
    },
  )
  return { outcome, events, deltas, commands, requests: mock.requests }
}

test('runs a command, feeds the result back, and logs each step in order', async () => {
  const { outcome, events, deltas, commands, requests } = await run([{ command: 'echo hello' }, { text: 'All done' }])
  expect(outcome).toEqual({ status: 'completed', reason: null })
  expect(commands).toEqual(['echo hello'])
  expect(events.map(({ type }) => type)).toEqual([
    'model.call', 'model.result', 'tool.call', 'tool.result', 'model.call', 'model.result',
  ])
  expect(events[3]).toMatchObject({ status: 'success', output: 'hello\n\n[exit code 0]' })
  expect(events[5]).toMatchObject({ text: 'All done', usage: { totalTokens: 15 } })
  expect(deltas).toContainEqual({ kind: 'text', text: 'All done' })
  expect(JSON.stringify(requests[1]?.body)).toContain('[exit code 0]')
  expect(requests[0]?.authorization).toBe('Bearer sk-test-key')
})

test('the model is offered only the sandboxed shell', async () => {
  const { requests } = await run([{ text: 'ok' }])
  const tools = requests[0]?.body['tools'] as { function: { name: string } }[]
  expect(tools.map((tool) => tool.function.name)).toEqual(['shell'])
})

test('a command does not run until its log entry is confirmed', async () => {
  let confirm = () => {}
  const commands: string[] = []
  const running = run([{ command: 'rm x' }, { text: 'ok' }], {
    exec: async (command) => {
      commands.push(command)
      return { exitCode: 0, output: '', timedOut: false }
    },
    audit: (event) => (event.type === 'tool.call' ? new Promise((resolve) => (confirm = resolve)) : Promise.resolve()),
  })
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(commands).toEqual([])
  confirm()
  await running
  expect(commands).toEqual(['rm x'])
})

test('stops at the step limit', async () => {
  const { outcome, commands } = await run([{ command: 'loop' }], { maxTurns: 3 })
  expect(outcome).toEqual({ status: 'limit', reason: 'Reached the step limit' })
  expect(commands).toHaveLength(3)
})

test('reports a provider error', async () => {
  const { outcome, events } = await run([{ status: 401, body: '{"error":{"message":"bad key"}}' }])
  expect(outcome.status).toBe('failed')
  expect(outcome.reason).toContain('bad key')
  expect(events.at(-1)).toMatchObject({ type: 'model.result', error: expect.stringContaining('bad key') })
})
