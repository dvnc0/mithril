import { afterEach, expect, test } from 'vitest'
import { startMockOpenAI, type Reply } from '../../tests/mock-openai.ts'
import type { ExecResult } from '../sandbox/runtime.ts'
import type { Delta, WorkerEvent } from '../shared/events.ts'
import type { GateRequest, GateVerdict, PausedState } from '../shared/worker.ts'
import { runAgent, type EngineDeps } from './engine.ts'

let close = () => {}
afterEach(() => close())

async function run(replies: Reply[], options: Partial<EngineDeps> & { maxTurns?: number; resume?: PausedState } = {}) {
  const mock = await startMockOpenAI(replies)
  close = mock.close
  const events: WorkerEvent[] = []
  const deltas: Delta[] = []
  const commands: string[] = []
  const { maxTurns = 10, resume = null, ...deps } = options
  const outcome = await runAgent(
    {
      type: 'start',
      container: 'box',
      task: 'Do it',
      instructions: 'Be brief',
      model: { baseUrl: mock.baseUrl, api: 'chat', apiKey: 'sk-test-key', modelId: 'mock-model' },
      limits: { maxTurns, maxTokens: 100_000 },
      briefing: resume ? '- The user approved it.' : '- Nothing yet.',
      resume,
    },
    {
      exec: async (command): Promise<ExecResult> => {
        commands.push(command)
        return { exitCode: 0, output: 'hello\n', timedOut: false }
      },
      audit: async (event) => {
        events.push(event)
        return event
      },
      gate: async () => ({ verdict: 'proceed' }),
      onDelta: (delta) => deltas.push(delta),
      signal: new AbortController().signal,
      ...deps,
    },
  )
  return { outcome, events, deltas, commands, requests: mock.requests }
}

test('runs a command, feeds the result back, and logs each step in order', async () => {
  const { outcome, events, deltas, commands, requests } = await run([{ command: 'echo hello' }, { text: 'All done' }])
  expect(outcome).toEqual({ type: 'done', status: 'completed', reason: null })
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
    audit: (event) => (event.type === 'tool.call' ? new Promise((resolve) => (confirm = () => resolve(event))) : Promise.resolve(event)),
  })
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(commands).toEqual([])
  confirm()
  await running
  expect(commands).toEqual(['rm x'])
})

test('stops at the step limit', async () => {
  const { outcome, commands } = await run([{ command: 'loop' }], { maxTurns: 3 })
  expect(outcome).toEqual({ type: 'done', status: 'limit', reason: 'Reached the step limit' })
  expect(commands).toHaveLength(3)
})

test('reports a provider error', async () => {
  const { outcome, events } = await run([{ status: 401, body: '{"error":{"message":"bad key"}}' }])
  expect(outcome).toMatchObject({ type: 'done', status: 'failed', reason: expect.stringContaining('bad key') })
  expect(events.at(-1)).toMatchObject({ type: 'model.result', error: expect.stringContaining('bad key') })
})

test.each(['tool', 'model'] as const)('pausing at a %s gate survives being saved and resumed by a new agent', async (kind) => {
  const gate = (approved: boolean) => {
    let modelCalls = 0
    return async (request: GateRequest): Promise<GateVerdict> => {
      if (request.kind === 'model') modelCalls += 1
      const isPausePoint = request.kind === kind && (kind === 'tool' || modelCalls === 2)
      return { verdict: isPausePoint && !approved ? 'pause' : 'proceed' }
    }
  }
  const first = await run([{ command: 'deploy' }], { gate: gate(false) })
  if (first.outcome.type !== 'paused') throw new Error(`Expected a pause, got ${JSON.stringify(first.outcome)}`)
  expect(first.commands).toEqual(kind === 'tool' ? [] : ['deploy'])
  close()

  const saved = JSON.parse(JSON.stringify(first.outcome.state)) as PausedState
  const second = await run([{ text: 'Deployed' }], { gate: gate(true), resume: saved })
  expect(second.outcome).toMatchObject({ status: 'completed' })
  expect(second.commands).toEqual(kind === 'tool' ? ['deploy'] : [])
  const messages = JSON.stringify(second.requests[0]?.body['messages'])
  expect(messages).toContain('Do it')
  expect(messages).toContain('The user approved it.')
  expect(messages).not.toContain('Nothing yet.')
  expect(messages).toContain('[exit code 0]')
})

test('a denied command never runs and the model is told why', async () => {
  const { commands, requests, outcome } = await run([{ command: 'rm -rf /' }, { text: 'ok' }], {
    gate: async ({ kind }) => (kind === 'tool' ? { verdict: 'deny', reason: 'The user denied this.' } : { verdict: 'proceed' }),
  })
  expect(outcome).toMatchObject({ status: 'completed' })
  expect(commands).toEqual([])
  expect(JSON.stringify(requests[1]?.body)).toContain('The user denied this.')
})

test('the model sees tool output as it was logged, not as it was produced', async () => {
  const { requests } = await run([{ command: 'x' }, { text: 'ok' }], {
    audit: async (event) => (event.type === 'tool.result' ? { ...event, output: 'CLEANED' } : event),
  })
  const body = JSON.stringify(requests[1]?.body)
  expect(body).toContain('CLEANED')
  expect(body).not.toContain('hello')
})
