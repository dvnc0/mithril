import { expect, test } from 'vitest'
import { BotConfig, defaultBot } from './bot.ts'
import { fromShortYaml, fromYaml, toYaml, updateYaml } from './document.ts'
import { describeCall, describeChange } from './describe.ts'
import { applyChange, editedChange, IdeaChange, ImproveInput, isSameChange } from './ideas.ts'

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
  ['a passage that is not there', bot({ instructions: 'Be brief' }), { kind: 'instructions', replace: 'Be long', text: 'x' }, /not in the current instructions/, false],
  ['a passage that is there twice', bot({ instructions: 'aaa' }), { kind: 'instructions', replace: 'aa', text: 'x' }, /more than once/, false],
  ['the same text again', bot({ instructions: 'Be brief\nBe kind' }), { kind: 'instructions', text: 'Be kind' }, /already/, true],
  ['a passage replaced with itself', bot({ instructions: 'Be brief' }), { kind: 'instructions', replace: 'brief', text: 'brief' }, /same/, true],
  ['a step of an agent', bot(), { kind: 'instructions', step: 'write', text: 'x' }, /leave out the step/, false],
  ['an unknown step', flow, { kind: 'instructions', step: 'send', text: 'x' }, /no step called send.*are: write/, false],
  ['a step without a prompt', flow, { kind: 'instructions', step: 'fetch', text: 'x' }, /not an agent step/, false],
  ['a prompt that would not work', flow, { kind: 'instructions', step: 'write', text: 'Use {{gone.output}}' }, /gone\.output/, false],
  ['an empty prompt', flow, { kind: 'instructions', step: 'write', replace: 'Sum up {{fetch.output}}' }, /Say what the agent should do/, false],
  ['instructions that get too long', bot({ instructions: 'x'.repeat(49_999) }), { kind: 'instructions', text: 'more' }, /instructions/, false],
  ['a site it has', bot({ network: { allow: ['a.dev'] } }), { kind: 'site', hosts: ['A.dev'] }, /already reach/, true],
  ['software it has', bot({ sandbox: { ...defaultBot().sandbox, software: { apt: [], pip: ['pandas==2.3.1'], npm: [] } } }), { kind: 'software', pip: ['pandas'] }, /already has/, true],
  ['another version', bot({ sandbox: { ...defaultBot().sandbox, software: { apt: [], pip: ['pandas==2.3.1'], npm: [] } } }), { kind: 'software', pip: ['pandas==2.4'] }, /pandas==2\.3\.1.*note/, false],
  ['another version with an extra', bot({ sandbox: { ...defaultBot().sandbox, software: { apt: [], pip: ['pandas==2.3.1'], npm: [] } } }), { kind: 'software', pip: ['Pandas[excel]==2.4'] }, /pandas==2\.3\.1.*note/, false],
  ['an extra it has', bot({ sandbox: { ...defaultBot().sandbox, software: { apt: [], pip: ['pandas[excel,html]==2.3.1'], npm: [] } } }), { kind: 'software', pip: ['pandas[Excel]'] }, /already has/, true],
  ['two versions of a package', bot(), { kind: 'software', pip: ['pandas==1.0', 'pandas==2.0'] }, /lists one package twice/, false],
  ['a note', bot(), { kind: 'note', text: 'Needs a token' }, /Only the user/, false],
])('%s cannot be applied', (_name, config, change, problem, isDone) => {
  // When the bot already has what it asks for, accepting it is fine but changes nothing.
  expect(apply(config, change)).toEqual({ config: null, problem: expect.stringMatching(problem) as string, isDone })
})

test.each([
  { kind: 'instructions', text: '  ' }, { kind: 'instructions', text: 'x'.repeat(4001) }, { kind: 'site', hosts: ['https://a.dev'] }, { kind: 'site', hosts: [] },
  { kind: 'software' }, { kind: 'software', apt: ['x; rm -rf /'] }, { kind: 'software', apt: Array.from({ length: 21 }, (_, index) => `p${index}`) }, { kind: 'note', text: '' }, { kind: 'policy' },
])('a change like %j is not valid', (change) => expect(IdeaChange.safeParse(change).success).toBe(false))

test('a new extra of a package it has is a real change', () => {
  const config = bot({ sandbox: { ...defaultBot().sandbox, software: { apt: [], pip: ['pandas==2.3.1'], npm: [] } } })
  for (const pip of ['pandas[excel]', 'pandas[excel]==2.3.1']) expect(apply(config, { kind: 'software', pip: [pip] }).config?.sandbox.software.pip).toEqual(['pandas==2.3.1', pip])
})

test('a blank passage or step counts as left out', () => {
  const change = IdeaChange.parse({ kind: 'instructions', step: ' ', replace: ' \n', text: 'Be kind.' })
  expect(change).toEqual({ kind: 'instructions', step: '', replace: '', text: 'Be kind.' })
  expect(applyChange(bot({ instructions: 'Be brief.' }), change).config?.instructions).toBe('Be brief.\n\nBe kind.')
})

test('changes that do the same are the same', () => {
  const same = (a: object, b: object) => isSameChange(IdeaChange.parse(a), IdeaChange.parse(b))
  const text = (value: string, replace = '') => ({ kind: 'instructions', text: value, replace })
  const pip = (...names: string[]) => ({ kind: 'software', pip: names })
  expect(same(text(' Be kind.\n'), text('Be kind.'))).toBe(true)
  expect(same(text(' Be kind.', 'Be brief.'), text('Be kind.', 'Be brief.'))).toBe(false)
  expect(same(pip('Typing_.Extensions==1.0', 'b'), pip('b', 'typing-extensions==1.0'))).toBe(true)
  expect(same(pip('a==1.0'), pip('a==2.0'))).toBe(false)
  expect(same(pip('a[x]'), pip('a'))).toBe(false)
})

test('an idea cannot hide characters from the user', () => {
  const idea = { action: 'suggest', title: 'T', why: 'w', happened: 'h', change: { kind: 'note', text: 'n' } }
  const allows = (input: object) => ImproveInput.safeParse(input).success
  for (const hidden of [
    '\u0007', '\u00ad', '\u034f', '\u061c', '\u115f', '\u1160', '\u17b4', '\u17b5', '\u180b', '\u180f', '\u200b', '\u200e', '\u200f', '\u202e', '\u2066', '\u2800', '\u3164',
    '\ufe00', '\ufe0e', '\ufeff', '\uffa0', '\ufff9', '\ufffb', '\ue000', '\u{e0041}', '\u{f0000}',
  ]) {
    const text = `a${hidden}b`
    const code = hidden.codePointAt(0)?.toString(16)
    for (const wrong of [{ title: text }, { why: text }, { happened: text }, { change: { kind: 'note', text } }, { change: { kind: 'instructions', text } }]) {
      expect(ImproveInput.safeParse({ ...idea, ...wrong }).error?.issues[0]?.message, `${code} in ${Object.keys(wrong)[0]}`).toMatch(/invisible/)
    }
    expect(allows({ action: 'vote', id: 'x', how: text }), code).toBe(false)
    expect(allows({ ...idea, change: { kind: 'instructions', replace: text, text: 'ab' } }), code).toBe(true)
    // What is stored already still loads.
    expect(IdeaChange.safeParse({ kind: 'note', text }).success, code).toBe(true)
  }
  const fine = '\u2764\ufe0f Family \u{1f468}\u200d\u{1f469}\u200d\u{1f467}, \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'
  expect(allows({ ...idea, title: fine, why: `${fine}\n\tmore`, happened: fine, change: { kind: 'note', text: fine } })).toBe(true)
  expect(allows({ action: 'vote', id: 'x', how: fine })).toBe(true)
})

test('the log shows a call in one line, and a change word for word', () => {
  expect(describeCall('improve', { action: 'vote', id: 'x', how: 'One\ntwo' })).toBe('Vote for idea x: One two')
  expect(describeCall('improve', { action: 'suggest', title: 'One\ntwo' })).toBe('Suggest an improvement: One two')
  const shown = (change: object) => describeChange(IdeaChange.parse(change))
  expect(shown({ kind: 'instructions', step: 'write', replace: 'Old  one', text: 'New\none' })).toBe('In the prompt of write, replace:\nOld  one\n\nwith:\nNew\none')
  expect(shown({ kind: 'instructions', replace: 'Old' })).toBe('In the instructions, remove:\nOld')
  expect(shown({ kind: 'instructions', text: 'New' })).toBe('In the instructions, add:\nNew')
  expect(shown({ kind: 'site', hosts: ['b.dev', 'a.dev'] })).toBe('Allow these sites: a.dev, b.dev')
  expect(shown({ kind: 'software', apt: ['jq'], pip: ['pandas'] })).toBe('Install: jq, pandas (Python)')
})

test('the user’s own text takes the place of the bot’s, by the same rules', () => {
  const added = IdeaChange.parse({ kind: 'instructions', text: 'New' })
  const replaced = IdeaChange.parse({ kind: 'instructions', replace: ' Old ', text: 'New' })
  expect(editedChange(added, undefined)).toBe(added)
  expect(editedChange(added, '  Newer\n')).toMatchObject({ text: 'Newer' })
  // Blanks matter around a passage that is replaced.
  expect(editedChange(replaced, ' Newer ')).toMatchObject({ replace: ' Old ', text: ' Newer ' })
  expect(editedChange(replaced, '')).toMatchObject({ text: '' })
  expect(() => editedChange(added, ' ')).toThrow(/Give the text to add/)
  expect(() => editedChange(added, 'a\u200bb')).toThrow(/invisible/)
  expect(() => editedChange(IdeaChange.parse({ kind: 'site', hosts: ['a.dev'] }), 'b.dev')).toThrow(/Only instructions/)
})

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
