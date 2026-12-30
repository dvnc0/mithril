import { expect, test } from 'vitest'
import { BotConfig, defaultBot } from './bot.ts'
import { fromShortYaml, fromYaml, toYaml, updateYaml } from './document.ts'
import { applyChange, IdeaChange, ImproveInput } from './ideas.ts'

const PROVIDERS = [{ id: 'p1', name: 'Mock', baseUrl: 'https://x.test', api: 'chat' as const, hasKey: false }]
const bot = (extra: object = {}) => BotConfig.parse({ ...defaultBot('p1'), name: 'Bot', model: { providerId: 'p1', modelId: 'm' }, ...extra })
const flow = bot({
  kind: 'workflow', instructions: 'Be brief.',
  workflow: { steps: [{ id: 'fetch', type: 'shell', command: 'ls' }, { id: 'write', type: 'agent', prompt: 'Sum up {{fetch.output}}' }], edges: [{ from: 'fetch', to: 'write' }] },
})
const apply = (config: BotConfig, change: object) => applyChange(config, IdeaChange.parse(change))
const promptIn = (config: BotConfig | null) => config?.workflow?.steps.flatMap((step) => (step.type === 'agent' ? [step.prompt] : []))[0]

test('text is added to the instructions, or takes the place of one passage', () => {
  const config = bot({ instructions: 'Be brief.\nUse curl.' })
  expect(apply(config, { kind: 'instructions', text: 'Be kind.' }).config?.instructions).toBe('Be brief.\nUse curl.\n\nBe kind.')
  expect(apply(bot(), { kind: 'instructions', text: 'Be kind.' }).config?.instructions).toBe('Be kind.')
  expect(apply(config, { kind: 'instructions', replace: 'Use curl.', text: "Pay $& and $'" }).config?.instructions).toBe("Be brief.\nPay $& and $'")
  expect(apply(config, { kind: 'instructions', replace: '\nUse curl.' }).config?.instructions).toBe('Be brief.')
  expect(config.instructions).toBe('Be brief.\nUse curl.')
})

test('a change can name an agent step of a workflow', () => {
  const { config } = apply(flow, { kind: 'instructions', step: 'write', replace: 'Sum up', text: 'List' })
  expect(promptIn(config)).toBe('List {{fetch.output}}')
  expect(config?.instructions).toBe('Be brief.')
  expect(promptIn(flow)).toBe('Sum up {{fetch.output}}')
  expect(apply(flow, { kind: 'instructions', text: 'Be kind.' }).config).toMatchObject({ instructions: 'Be brief.\n\nBe kind.', workflow: flow.workflow })
})

test('sites and software are added once', () => {
  const config = bot({ network: { allow: ['*.a.dev'] }, sandbox: { ...defaultBot().sandbox, software: { apt: ['ffmpeg'], pip: ['Typing_Extensions'], npm: ['@x/y'] } } })
  expect(apply(config, { kind: 'site', hosts: ['b.dev', 'www.a.dev', 'a.dev', 'B.dev'] }).config?.network.allow).toEqual(['*.a.dev', 'a.dev', 'b.dev'])
  expect(apply(config, { kind: 'software', apt: ['ffmpeg', 'jq'], pip: ['typing-extensions', 'pandas==2.3.1'], npm: ['@x/z@1.2.3'] }).config?.sandbox.software)
    .toEqual({ apt: ['ffmpeg', 'jq'], pip: ['Typing_Extensions', 'pandas==2.3.1'], npm: ['@x/y', '@x/z@1.2.3'] })
})

test.each([
  ['a passage that is not there', bot({ instructions: 'Be brief' }), { kind: 'instructions', replace: 'Be long', text: 'x' }, /not in the current instructions/],
  ['a passage that is there twice', bot({ instructions: 'aaa' }), { kind: 'instructions', replace: 'aa', text: 'x' }, /more than once/],
  ['the same text again', bot({ instructions: 'Be brief\nBe kind' }), { kind: 'instructions', text: 'Be kind' }, /already/],
  ['a passage replaced with itself', bot({ instructions: 'Be brief' }), { kind: 'instructions', replace: 'brief', text: 'brief' }, /same/],
  ['a step of an agent', bot(), { kind: 'instructions', step: 'write', text: 'x' }, /leave out the step/],
  ['an unknown step', flow, { kind: 'instructions', step: 'send', text: 'x' }, /no step called send.*are: write/],
  ['a step without a prompt', flow, { kind: 'instructions', step: 'fetch', text: 'x' }, /not an agent step/],
  ['a prompt that would not work', flow, { kind: 'instructions', step: 'write', text: 'Use {{gone.output}}' }, /gone\.output/],
  ['an empty prompt', flow, { kind: 'instructions', step: 'write', replace: 'Sum up {{fetch.output}}' }, /Say what the agent should do/],
  ['instructions that get too long', bot({ instructions: 'x'.repeat(49_999) }), { kind: 'instructions', text: 'more' }, /instructions/],
  ['a site it has', bot({ network: { allow: ['a.dev'] } }), { kind: 'site', hosts: ['A.dev'] }, /already reach/],
  ['software it has', bot({ sandbox: { ...defaultBot().sandbox, software: { apt: [], pip: ['pandas==2.3.1'], npm: [] } } }), { kind: 'software', pip: ['pandas'] }, /already has/],
  ['another version', bot({ sandbox: { ...defaultBot().sandbox, software: { apt: [], pip: ['pandas==2.3.1'], npm: [] } } }), { kind: 'software', pip: ['pandas==2.4'] }, /pandas==2\.3\.1.*note/],
  ['a note', bot(), { kind: 'note', text: 'Needs a token' }, /Only the user/],
])('%s cannot be applied', (_name, config, change, problem) => {
  expect(apply(config, change)).toEqual({ config: null, problem: expect.stringMatching(problem) as string })
})

test.each([
  { kind: 'instructions', text: '  ' }, { kind: 'instructions', text: 'x'.repeat(4001) }, { kind: 'site', hosts: ['https://a.dev'] }, { kind: 'site', hosts: [] },
  { kind: 'software' }, { kind: 'software', apt: ['x; rm -rf /'] }, { kind: 'software', apt: Array.from({ length: 21 }, (_, index) => `p${index}`) }, { kind: 'note', text: '' }, { kind: 'policy' },
])('a change like %j is not valid', (change) => expect(IdeaChange.safeParse(change).success).toBe(false))

test('an idea has a short title and short reasons', () => {
  const idea = { action: 'suggest', title: 'T', why: 'w', happened: 'h', change: { kind: 'note', text: 'n' } }
  expect(ImproveInput.safeParse(idea).success).toBe(true)
  for (const wrong of [{ title: 'x'.repeat(121) }, { title: 'two\nlines' }, { why: 'x'.repeat(1001) }, { happened: ' ' }]) expect(ImproveInput.safeParse({ ...idea, ...wrong }).success).toBe(false)
})

test('the number of votes has a default, limits and an off, and survives YAML', () => {
  const { ideaVotes, ...old } = bot()
  expect(ideaVotes).toBe(5)
  expect(BotConfig.parse(old).ideaVotes).toBe(5)
  for (const wrong of [0, 101, 2.5, 'off']) expect(BotConfig.safeParse({ ...old, ideaVotes: wrong }).success).toBe(false)
  for (const votes of [null, 1, 5, 100]) {
    const config = bot({ ideaVotes: votes })
    expect(fromYaml(toYaml(config, PROVIDERS), PROVIDERS).config).toEqual(config)
    const updated = updateYaml('name: Bot\nmodel: { provider: Mock, modelId: m }\n', config, PROVIDERS)
    expect(fromShortYaml(updated, PROVIDERS).config.ideaVotes).toBe(votes)
  }
})
