import { Message, TextBlock, type Model } from '@strands-agents/sdk'
import { afterEach, expect, test } from 'vitest'
import { startMockOpenAI, type Reply } from '../../tests/mock-openai.ts'
import type { ExecResult } from '../sandbox/runtime.ts'
import type { Delta, WorkerEvent } from '../shared/events.ts'
import type { Routing } from '../shared/model.ts'
import type { ToolName } from '../shared/policy.ts'
import type { Conversation, GateRequest, GateVerdict, PausedState, WorkerStart } from '../shared/worker.ts'
import { runAgent, type EngineDeps } from './engine.ts'
import { createModel } from './routing.ts'
import { xdotool } from '../shared/computer.ts'

let close = () => {}
afterEach(() => close())

async function run(replies: Reply[], options: Partial<EngineDeps> & { maxTurns?: number; resume?: PausedState; plain?: boolean; builder?: boolean; tools?: ToolName[]; strategy?: Routing['strategy']; others?: string[]; connected?: WorkerStart['connected']; maxAnswer?: number; condenseAt?: number; fields?: WorkerStart['fields']; canSearch?: boolean; canImprove?: boolean; earlier?: Conversation; task?: string } = {}) {
  const mock = await startMockOpenAI(replies)
  close = mock.close
  const events: WorkerEvent[] = []
  const deltas: Delta[] = []
  const commands: string[] = []
  const { maxTurns = 10, resume = null, plain = false, builder = false, tools = ['shell'], strategy = 'single', others = [], connected = [], maxAnswer = null, condenseAt = 50_000, fields = [], canSearch = false, canImprove = false, earlier = null, task = 'Do it', ...deps } = options
  const connection = { baseUrl: mock.baseUrl, api: 'chat', apiKey: 'sk-test-key', maxAnswer, condenseAt } as const
  const outcome = await runAgent(
    {
      type: 'start',
      container: 'box',
      task,
      fields,
      canSearch,
      canImprove,
      earlier,
      instructions: 'Be brief',
      models: {
        strategy,
        candidates: ['mock-model', ...others].map((modelId) => ({ ...connection, modelId, use: '' })),
        classifier: strategy === 'classifier' ? { ...connection, modelId: 'picker', use: '' } : null,
      },
      limits: { maxTurns, maxTokens: 100_000 },
      briefing: resume ? '- The user approved it.' : '- Nothing yet.',
      resume,
      plain,
      builder,
      tools,
      connected,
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
      host: async () => 'done',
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

test('the model is offered only Mithril’s own tools, and only the ones this bot may use', async () => {
  const offered = async (tools: ToolName[]) => {
    const { requests } = await run([{ text: 'ok' }], { tools })
    close()
    return (requests[0]?.body['tools'] as { function: { name: string } }[]).map((tool) => tool.function.name).sort()
  }
  expect(await offered([])).toEqual(['memory', 'request_sites', 'save_artifact'])
  expect(await offered(['shell', 'browser', 'computer'])).toEqual(['browser', 'computer', 'memory', 'request_sites', 'save_artifact', 'shell'])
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

test('a screenshot reaches the audit log and the model, and survives a pause', async () => {
  const jpeg = Buffer.from('not really a jpeg')
  const images: (string | undefined)[] = []
  let modelCalls = 0
  const first = await run([{ tool: { name: 'computer', input: { action: 'screenshot' } } }], {
    tools: ['computer'],
    exec: async () => ({ exitCode: 0, output: jpeg.toString('base64'), timedOut: false }),
    audit: async (event, image) => {
      if (event.type === 'tool.result') images.push(image)
      return event
    },
    gate: async ({ kind }) => ({ verdict: kind === 'model' && ++modelCalls === 2 ? 'pause' : 'proceed' }),
  })
  if (first.outcome.type !== 'paused') throw new Error('Expected a pause')
  close()
  expect(images).toEqual([jpeg.toString('base64')])
  const saved = JSON.parse(JSON.stringify(first.outcome.state)) as PausedState
  const second = await run([{ text: 'I see' }], { tools: ['computer'], resume: saved })
  expect(JSON.stringify(second.requests[0]?.body)).toContain(`data:image/jpeg;base64,${jpeg.toString('base64')}`)
})

test('an answer from the gate becomes the tool result', async () => {
  const { requests } = await run([{ tool: { name: 'request_sites', input: { hosts: ['a.dev'] } } }, { text: 'ok' }], {
    gate: async ({ kind }) => (kind === 'tool' ? { verdict: 'proceed', note: 'a.dev: allowed' } : { verdict: 'proceed' }),
  })
  expect(JSON.stringify(requests[1]?.body)).toContain('a.dev: allowed')
})

test('text typed on the desktop cannot escape into the shell', () => {
  expect(xdotool({ action: 'type', text: `it's $(id); rm` })).toBe(`xdotool type --delay 8 -- 'it'\\''s $(id); rm'`)
  expect(xdotool({ action: 'click', x: 5, y: 6, button: 'right' })).toBe('xdotool mousemove --sync 5 6 click 3')
  expect(() => xdotool({ action: 'click', x: 5 })).toThrow('click needs y')
})

const modelsUsed = (events: WorkerEvent[]) => events.flatMap((event) => (event.type === 'model.call' ? [`${event.modelId} (${event.reason})`] : []))

test('when a model fails, the run continues on the next one and the log says why', async () => {
  const { outcome, events, requests } = await run(
    [{ status: 401, body: '{"error":{"message":"out of credit"}}' }, { command: 'ls' }, { text: 'Done' }],
    { strategy: 'fallback', others: ['backup'] },
  )
  expect(outcome).toMatchObject({ status: 'completed' })
  expect(requests.map(({ body }) => body['model'])).toEqual(['mock-model', 'backup', 'backup'])
  expect(events[1]).toMatchObject({ type: 'model.result', modelId: 'mock-model', error: expect.stringContaining('out of credit') })
  expect(modelsUsed(events).slice(0, 2)).toEqual(['mock-model (null)', expect.stringMatching(/^backup \(mock-model failed: .*out of credit/)])
})

test('a run fails when every model fails', async () => {
  const { outcome, requests } = await run([{ status: 401, body: '{"error":{"message":"no"}}' }], { strategy: 'fallback', others: ['backup'] })
  expect(outcome).toMatchObject({ status: 'failed' })
  expect(new Set(requests.map(({ body }) => body['model']))).toEqual(new Set(['mock-model', 'backup']))
})

test('a small model picks which model does the task', async () => {
  const { outcome, events } = await run([{ text: '1' }, { text: 'Done' }], { strategy: 'classifier', others: ['clever'] })
  expect(outcome).toMatchObject({ status: 'completed' })
  expect(modelsUsed(events)[0]).toBe('picker (it picks the model for this task)')
  expect(modelsUsed(events)).toHaveLength(2)
})

test('screenshots go to the model that can read them', async () => {
  const jpeg = Buffer.from('/9j/4AAQ', 'base64').toString('base64')
  const { events } = await run([{ tool: { name: 'computer', input: { action: 'screenshot' } } }, { text: 'Done' }], {
    strategy: 'images', others: ['seeing'], tools: ['computer'],
    exec: async () => ({ exitCode: 0, output: jpeg, timedOut: false }),
  })
  expect(modelsUsed(events)).toEqual(['mock-model (null)', 'seeing (the conversation has a screenshot)'])
})

test('an agent can use its memory', async () => {
  const asked: unknown[] = []
  const { requests } = await run([{ tool: { name: 'memory', input: { action: 'recall', key: 'city' } } }, { text: 'ok' }], {
    host: async (request) => {
      asked.push(request)
      return 'Paris'
    },
  })
  expect(asked).toEqual([{ kind: 'memory', action: 'recall', key: 'city', value: '' }])
  expect(JSON.stringify(requests[1]?.body)).toContain('Paris')
})

test('an agent can suggest improvements only if its bot may', async () => {
  const asked: unknown[] = []
  const input = { action: 'suggest', title: 'Allow owls', why: 'w', happened: 'h', change: { kind: 'site', hosts: ['owls.dev'] } }
  const { requests } = await run([{ tool: { name: 'improve', input } }, { text: 'ok' }], {
    canImprove: true,
    host: async (request) => {
      asked.push(request)
      return 'Noted'
    },
  })
  expect(asked).toEqual([{ kind: 'improve', input }])
  expect(JSON.stringify(requests[1]?.body)).toContain('Noted')
  close()
  const without = await run([{ text: 'ok' }])
  expect(JSON.stringify(without.requests[0]?.body['tools'])).not.toContain('improve')
  close()
  const building = await run([{ text: 'ok' }], { builder: true, canImprove: true })
  expect(JSON.stringify(building.requests[0]?.body['tools'])).not.toContain('"improve"')
})

test('a model is not called until the call is logged', async () => {
  const mock = await startMockOpenAI([{ text: 'ok' }])
  let confirm = () => {}
  const { model } = createModel(
    { strategy: 'single', candidates: [{ baseUrl: mock.baseUrl, api: 'chat', apiKey: null, modelId: 'm', use: '', maxAnswer: null, condenseAt: 50_000 }], classifier: null },
    (event) => (event.type === 'model.call' ? new Promise((resolve) => (confirm = () => resolve(event))) : Promise.resolve(event)),
  )
  close = mock.close
  const reading = (async () => {
    for await (const _event of (model as Model).stream([new Message({ role: 'user', content: [new TextBlock('hi')] })])) void _event
  })()
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(mock.requests).toHaveLength(0)
  confirm()
  await reading
  expect(mock.requests).toHaveLength(1)
})

test('a plain question gets one answer, without tools or notes about a computer', async () => {
  const { outcome, requests } = await run([{ text: 'PASS. Fine.' }], { plain: true, maxTurns: 1 })
  expect(outcome).toMatchObject({ type: 'done', status: 'completed' })
  expect(requests[0]?.body['tools'] ?? []).toEqual([])
  expect(JSON.stringify(requests[0]?.body)).not.toContain('Linux computer')
})

test('an answer limit is sent only if there is one, and a cut-off answer says what to do', async () => {
  const free = await run([{ text: 'Hi' }])
  expect(free.requests[0]?.body).not.toHaveProperty('max_completion_tokens')
  close()
  const { outcome, events, requests } = await run([{ text: 'Half an ans', finish: 'length' }], { maxAnswer: 500 })
  expect(requests).toHaveLength(1)
  expect(requests[0]?.body).toMatchObject({ max_completion_tokens: 500 })
  expect(events.at(-1)).toMatchObject({ type: 'model.result', text: 'Half an ans', stopReason: 'maxTokens' })
  expect(outcome).toMatchObject({ status: 'limit', reason: expect.stringContaining('Longest answer') })
})

/** What a model was sent, as role and text. */
const sentTo = (request: { body: Record<string, unknown> } | undefined) =>
  (request?.body['messages'] as { role: string; content: unknown }[]).map(({ role, content }) => `${role}: ${typeof content === 'string' ? content : JSON.stringify(content)}`)

test('what the user says meanwhile reaches the model as a message of its own, not in a tool’s result', async () => {
  let calls = 0
  const { outcome, requests } = await run([{ command: 'ls' }, { text: 'Skipped it' }], {
    gate: async ({ kind }) => ({ verdict: 'proceed', ...(kind === 'model' && ++calls === 2 && { messages: ['Skip that site'] }) }),
  })
  expect(outcome).toMatchObject({ status: 'completed' })
  const sent = sentTo(requests[1])
  expect(sent.at(-1)).toMatch(/^user: .*Skip that site/)
  expect(sent.filter((line) => line.startsWith('tool'))).toHaveLength(1)
  expect(sent.find((line) => line.startsWith('tool'))).not.toContain('Skip that site')
})

test('a message that arrives as the agent finishes is still answered, within the same limits', async () => {
  const late = (messages: string[][]) => async ({ kind }: GateRequest): Promise<GateVerdict> => {
    const next = kind === 'end' ? messages.shift() : undefined
    return { verdict: 'proceed', ...(next && { messages: next }) }
  }
  const { outcome, requests } = await run([{ text: 'Done' }, { text: 'Shorter' }], { gate: late([['Make it shorter']]) })
  expect(outcome).toMatchObject({ status: 'completed' })
  expect(sentTo(requests[1]).at(-1)).toContain('Make it shorter')
  close()
  const limited = await run([{ text: 'Done' }], { gate: late([['a'], ['b'], ['c']]), maxTurns: 2 })
  expect(limited.outcome).toMatchObject({ status: 'limit', reason: 'Reached the step limit' })
  expect(limited.requests).toHaveLength(2)
})

test('a conversation is kept and a new run goes on with it', async () => {
  let kept: Conversation | undefined
  await run([{ command: 'ls' }, { text: 'Report ready' }], { task: 'Write a report', keep: (conversation) => (kept = conversation) })
  close()
  const saved = JSON.parse(JSON.stringify(kept)) as Conversation
  const { outcome, requests } = await run([{ text: 'Short report' }], { earlier: saved, task: 'Now make it shorter' })
  expect(outcome).toMatchObject({ status: 'completed' })
  const sent = sentTo(requests[0]).join('\n')
  for (const part of ['Write a report', 'Report ready', 'Now make it shorter']) expect(sent).toContain(part)
})

test('a conversation cut off during a tool call can still be continued', async () => {
  let kept: Conversation | undefined
  await run([{ command: 'one' }, { command: 'two' }], { maxTurns: 1, keep: (conversation) => (kept = conversation), gate: async ({ kind }) => ({ verdict: kind === 'tool' ? 'pause' : 'proceed' }) })
  close()
  if (!kept) throw new Error('Nothing was kept')
  const { requests } = await run([{ text: 'ok' }], { earlier: JSON.parse(JSON.stringify(kept)) as Conversation, task: 'Go on' })
  expect(JSON.stringify(requests[0]?.body['messages'])).not.toContain('tool_calls')
})

test('an agent hands over its results, and is reminded if it forgets', async () => {
  const fields: WorkerStart['fields'] = [{ name: 'price', type: 'number', about: 'In dollars' }, { name: 'tags', type: 'list', about: '' }]
  const good = await run([{ text: 'It costs 5' }, { tool: { name: 'give_result', input: { price: 5, tags: ['a'] } } }, { text: 'Done' }], { fields })
  expect(good.outcome).toMatchObject({ status: 'completed' })
  expect(sentTo(good.requests[1]).at(-1)).toContain('give_result')
  expect(good.events).toContainEqual({ type: 'tool.call', toolUseId: 'call_2', name: 'give_result', input: { price: 5, tags: ['a'] } })
  close()
  const wrong = await run([{ tool: { name: 'give_result', input: { price: 'five', tags: [] } } }, { text: 'Done' }], { fields })
  expect(wrong.outcome).toMatchObject({ status: 'failed', reason: 'The agent did not give the results this step asks for' })
  // The first attempt, its answer, and two reminders.
  expect(wrong.requests).toHaveLength(4)
})

test('searching is offered only if it is set up, and done outside the worker', async () => {
  const asked: unknown[] = []
  const { requests } = await run([{ tool: { name: 'web_search', input: { query: 'owls' } } }, { text: 'ok' }], {
    canSearch: true,
    host: async (request) => {
      asked.push(request)
      return '1. Owls'
    },
  })
  expect(asked).toEqual([{ kind: 'search', query: 'owls' }])
  expect(JSON.stringify(requests[1]?.body)).toContain('1. Owls')
  close()
  const without = await run([{ text: 'ok' }])
  expect(JSON.stringify(without.requests[0]?.body['tools'])).not.toContain('web_search')
})

const LONG = Array.from({ length: 9 }, (_, index): Reply => ({ command: `step ${index}`, inputTokens: 100 }))

test('a long conversation is summed up, keeping the task and what the user said', async () => {
  let calls = 0
  const { outcome, requests, events } = await run([...LONG.slice(0, 5), { text: 'NOTES: step 0 is done', inputTokens: 200 }, ...LONG.slice(0, 3), { text: 'Finished', inputTokens: 50 }], {
    condenseAt: 90, maxTurns: 30, task: 'Count the owls',
    gate: async ({ kind }) => ({ verdict: 'proceed', ...(kind === 'model' && ++calls === 2 && { messages: ['Use metric units'] }) }),
  })
  expect(outcome).toMatchObject({ status: 'completed' })
  const summary = events.find((event) => event.type === 'model.result' && event.purpose === 'summary')
  expect(summary).toBeDefined()
  const position = events.filter(({ type }) => type === 'model.result').indexOf(summary as WorkerEvent)
  // The transcript goes out as plain text, without tools.
  expect(requests[position]?.body['tools'] ?? []).toEqual([])
  // Not again before every call, although the latest messages alone are over the limit.
  expect(events.filter((event) => event.type === 'model.result' && event.purpose === 'summary')).toHaveLength(1)
  expect(JSON.stringify(requests[position - 1]?.body['messages'])).toContain('step 0')
  const after = sentTo(requests[position + 1])
  expect(JSON.stringify(requests[position + 1]?.body['messages']).replace('step 0 is done', '')).not.toContain('step 0')
  expect(after.join()).toContain('NOTES: step 0 is done')
  const all = after.join('\n')
  expect(all).toContain('Count the owls')
  expect(all).toContain('Use metric units')
})

test('a summary that fails does not stop the run', async () => {
  let sums = 0
  const { outcome } = await run([...LONG.slice(0, 7), { status: 400, body: '{"error":{"message":"no"}}' }, { text: 'Finished' }], {
    condenseAt: 90, maxTurns: 30,
    audit: async (event) => {
      if (event.type === 'model.result' && event.purpose === 'summary') sums += 1
      return event
    },
  })
  expect(sums).toBe(1)
  expect(outcome).toMatchObject({ status: 'completed' })
})

test('the assistant that builds bots has only its own tools, and hears why one failed', async () => {
  const asked: unknown[] = []
  const { outcome, events, requests } = await run([{ tool: { name: 'read_bot', input: { bot: 'Digest' } } }, { text: 'It is gone.' }], {
    builder: true,
    host: async (request) => {
      asked.push(request)
      throw new Error('There is no bot called Digest')
    },
  })
  expect(outcome).toMatchObject({ status: 'completed' })
  expect(asked).toEqual([{ kind: 'build', tool: 'read_bot', input: { bot: 'Digest' } }])
  expect(events.find(({ type }) => type === 'tool.result')).toMatchObject({ status: 'error', output: expect.stringContaining('no bot called Digest') as string })
  const { tools, messages } = requests[0]?.body as { tools: { function: { name: string } }[]; messages: { content: unknown }[] }
  expect(tools.map(({ function: { name } }) => name).toSorted()).toEqual(['list_models', 'propose_bot', 'propose_plan', 'read_bot', 'read_last_run'])
  expect(JSON.stringify(messages[0])).not.toContain('Linux computer')
})
