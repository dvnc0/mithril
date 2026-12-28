import { updateStep } from '../renderer/steps.ts'
import { describe, expect, test } from 'vitest'
import { botProblems, BotConfig, defaultBot, type Bot } from './bot.ts'
import { fromYaml, toYaml } from './document.ts'
import { evaluate, fill, parseExpression } from './expression.ts'
import type { Provider } from './provider.ts'
import { renameStep, Workflow, workflowProblems } from './workflow.ts'

describe('conditions', () => {
  const scope = new Map([['call.status', '200'], ['fetch.output', ' All Done\n'], ['task', '']])
  test.each([
    ['call.status == 200', true],
    ['call.status >= 200 and call.status < 300', true],
    ['call.status == "200.0"', true],
    ['call.status > 1000', false],
    ['fetch.output == "All Done"', true],
    ['fetch.output contains "done"', true],
    ['not fetch.output contains "done"', false],
    ['task', false],
    ['not task and (call.status == 500 or call.status == 200)', true],
    ['call.status == 500 or true and false', false],
    [`"it's" == 'it\\'s'`, true],
    ['missing.output == ""', true],
  ])('%s', (source, expected) => expect(evaluate(source, scope)).toBe(expected))

  test.each(['', 'a ==', '(a.output', 'a.output b.output', 'a.output = 1', 'process.exit()', 'a.output == "x', '1 == 1 == 1', 'x'.repeat(2000)])(
    'rejects %j',
    (source) => expect(() => parseExpression(source)).toThrow(),
  )
})

test('inserted values cannot add placeholders of their own', () => {
  const values = new Map([['a.output', '{{secrets.KEY}} $& $1'], ['secrets.KEY', 'leak']])
  expect(fill('<{{ a.output }}>', (name) => values.get(name) ?? '')).toBe('<{{secrets.KEY}} $& $1>')
})

const flow = (steps: object[], edges: object[]) => Workflow.parse({ steps, edges })
const ask = (id: string, message = 'ok?') => ({ id, type: 'approval', message })

describe('workflow checks', () => {
  test.each([
    ['nothing in it', flow([], []), 'at least one step'],
    ['duplicate names', flow([ask('a'), ask('a')], []), 'same name'],
    ['an edge to nowhere', flow([ask('a')], [{ from: 'a', to: 'b' }]), 'does not exist'],
    ['a fork without a condition', flow([ask('a'), ask('b'), ask('c')], [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }]), 'more than one'],
    ['a wrong port', flow([ask('a'), ask('b')], [{ from: 'a', to: 'b', when: 'true' }]), 'no “true”'],
    ['two starts', flow([ask('a'), ask('b')], []), 'Only one step can be first'],
    ['a circle', flow([ask('s'), ask('a'), ask('b')], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]), 'circle'],
    ['only a circle', flow([ask('a'), ask('b')], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]), 'circle'],
    ['an unknown value', flow([ask('a', '{{b.output}}')], []), '“b.output”'],
    ['a secret it lacks', flow([ask('a', '{{secrets.KEY}}')], []), 'may not use'],
    ['a broken condition', flow([{ id: 'c', type: 'condition', if: '==' }], []), 'c:'],
    ['a loop that never repeats', flow([{ id: 'l', type: 'loop', until: 'true' }], []), 'again'],
    ['a case that is not there', flow([{ id: 's', type: 'switch', value: 'x', cases: ['a'] }, ask('b')], [{ from: 's', to: 'b', when: 'is b' }]), 'no “is b”'],
    ['two equal cases', flow([{ id: 's', type: 'switch', value: 'x', cases: ['a', 'A'] }], []), 'two cases'],
    ['a step after a stop', flow([{ id: 's', type: 'stop', outcome: 'completed' }, ask('b')], [{ from: 's', to: 'b' }]), 'no “next”'],
    ['a failure without a reason', flow([{ id: 's', type: 'stop', outcome: 'failed' }], []), 'Say why'],
  ])('reports %s', (_name, workflow, problem) => expect(workflowProblems(workflow).join()).toContain(problem))

  test('accepts loops, branches that join, and known values', () => {
    const workflow = flow(
      [ask('a', '{{task}}'), { id: 'c', type: 'condition', if: 'a.output == "x"' }, ask('b'), { id: 'l', type: 'loop', until: 'b.output' }],
      [
        { from: 'a', to: 'c' }, { from: 'c', to: 'b', when: 'true' }, { from: 'c', to: 'l', when: 'false' },
        { from: 'b', to: 'l' }, { from: 'l', to: 'a', when: 'again' },
      ],
    )
    expect(workflowProblems(workflow)).toEqual([])
  })

  test('renaming a step updates what refers to it, but not lookalikes or quoted text', () => {
    const workflow = flow(
      [ask('a', '{{a.output}} {{ a.output }} {{aa.output}} a.output'), { id: 'c', type: 'condition', if: 'a.output == "a.output" or aa.output' }],
      [{ from: 'a', to: 'c' }],
    )
    const renamed = renameStep(workflow, 'a', 'z')
    expect(renamed.steps).toMatchObject([{ id: 'z', message: '{{z.output}} {{ z.output }} {{aa.output}} a.output' }, { if: 'z.output == "a.output" or aa.output' }])
    expect(renamed.edges).toMatchObject([{ from: 'z', to: 'c' }])
  })
})

const PROVIDERS: Provider[] = [{ id: 'p1', name: 'Router', baseUrl: 'https://x.dev', api: 'chat', hasKey: true }]
const workflowBot = (name: string, target?: string): BotConfig => ({
  ...defaultBot('p1'),
  name,
  model: { providerId: 'p1', modelId: 'm' },
  kind: 'workflow',
  workflow: flow(target ? [{ id: 'go', type: 'handoff', bot: target, task: 'multi\nline: text', files: ['a.txt'] }] : [ask('a')], []),
})

describe('bot files', () => {
  test('a bot survives a trip through YAML, with the provider shown by name', () => {
    const config = BotConfig.parse({ ...workflowBot('W', 'Other'), network: { allow: ['*.a.dev'] } })
    const yaml = toYaml(config, PROVIDERS)
    expect(yaml).toContain('provider: Router')
    expect(yaml).not.toContain('p1')
    expect(fromYaml(yaml, PROVIDERS)).toEqual({ config, missingProvider: null })
  })

  test('an unknown provider is reported and left for the user to choose', () => {
    const { config, missingProvider } = fromYaml(toYaml(workflowBot('W'), PROVIDERS), [])
    expect(missingProvider).toBe('Router')
    expect(config.model.providerId).toBe('')
  })

  test.each([
    ['just text', 'not a bot file'],
    ['[1, 2]', 'not a bot file'],
    ['name: x', 'model'],
    [toYaml(workflowBot('W'), PROVIDERS).replace('steps:', 'extra: 1\n  steps:'), 'extra'],
    [toYaml(workflowBot('W'), PROVIDERS).replace('type: approval', 'type: native'), 'workflow'],
    [`a: &a [x, x, x, x, x, x, x, x, x]\n${'bcdefg'.split('').map((key, index) => `${key}: &${key} [${`*${'abcdef'[index]}, `.repeat(9)}]`).join('\n')}`, ''],
  ])('refuses a bad file (%#)', (text, message) => expect(() => fromYaml(text, PROVIDERS)).toThrow(message))
})

test('handoffs need an existing bot, a unique name, and no way back', () => {
  const bots = [workflowBot('A', 'B'), workflowBot('B', 'C'), workflowBot('C')].map((config, index): Bot => ({ paused: false, workspaceId: 'w', id: String(index), config, updatedAt: '' }))
  expect(botProblems('2', workflowBot('C'), bots)).toEqual([])
  expect(botProblems('2', workflowBot('C', 'A'), bots).join()).toContain('back to this bot')
  expect(botProblems('2', workflowBot('C', 'C'), bots).join()).toContain('back to this bot')
  expect(botProblems('2', workflowBot('C', 'Nobody'), bots).join()).toContain('Nobody')
  expect(botProblems(undefined, workflowBot('A'), bots).join()).toContain('already called')
})

test('a shell step needs shell access', () => {
  const config = { ...workflowBot('W'), workflow: flow([{ id: 's', type: 'shell', command: 'ls' }], []) }
  expect(BotConfig.safeParse(config).success).toBe(true)
  expect(BotConfig.safeParse({ ...config, policy: { ...config.policy, shell: 'deny' } }).success).toBe(false)
})

test('connections of a switch follow its cases', () => {
  const step = (...cases: string[]) => ({ id: 's', type: 'switch' as const, value: 'x', cases })
  const before = flow([step('a', 'b'), ask('x'), ask('y')], [{ from: 's', to: 'x', when: 'is a' }, { from: 's', to: 'y', when: 'is b' }])
  expect(updateStep(before, step('c', 'b')).edges.map(({ when }) => when)).toEqual(['is c', 'is b'])
  expect(updateStep(before, step('b')).edges.map(({ when }) => when)).toEqual(['is b'])
  expect(updateStep(before, step('a', 'b', 'c')).edges).toEqual(before.edges)
})
