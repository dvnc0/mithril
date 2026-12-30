import { expect, test } from 'vitest'
import { BotConfig, defaultBot } from './bot.ts'
import { diffLines } from './diff.ts'
import { fromShortYaml, toYaml, updateYaml } from './document.ts'
import { reviewReasons } from './review.ts'
import { visibleIn } from './workspace.ts'

const PROVIDERS = [{ id: 'p1', name: 'Mock', baseUrl: 'https://x.test', api: 'chat' as const, hasKey: false }]
const step = (id: string, type: string, extra: object) => ({ id, type, ...extra })
const flow = (steps: object[], edges: [string, string, string?][]) => ({ steps, edges: edges.map(([from, to, when = 'next']) => ({ from, to, when })) })
const GUARDED = flow(
  [step('build', 'shell', { command: 'make' }), step('ok', 'approval', { message: 'Publish?' }), step('publish', 'shell', { command: 'push' })],
  [['build', 'ok'], ['ok', 'publish']],
)
const bot = (extra: object = {}) => BotConfig.parse({ ...defaultBot('p1'), name: 'Bot', model: { providerId: 'p1', modelId: 'm' }, ...extra })
const policy = (extra: object) => ({ policy: { ...defaultBot().policy, ...extra } })
const limits = (extra: object) => ({ limits: { ...defaultBot().limits, ...extra } })

test.each([
  ['a new site', {}, { network: { allow: ['evil.dev'] } }],
  ['a new secret', {}, { secrets: ['API_TOKEN'] }],
  ['a new connection', {}, { connections: [{ server: 'tracker', tools: ['a'] }] }],
  ['another tool', { connections: [{ server: 't', tools: ['a'] }] }, { connections: [{ server: 't', tools: ['a', 'b'] }] }],
  ['every tool', { connections: [{ server: 't', tools: ['a'] }] }, { connections: [{ server: 't', tools: null }] }],
  ['deny to ask', policy({ computer: 'deny' }), policy({ computer: 'ask' })],
  ['ask to allow', {}, policy({ 'secrets.use': 'allow' })],
  ['page content', {}, policy({ 'network.pageContent': 'allow' })],
  ['another allowed command', { commands: { only: ['git'], never: [] } }, { commands: { only: ['git', 'curl'], never: [] } }],
  ['any command', { commands: { only: ['git'], never: [] } }, { commands: { only: [], never: [] } }],
  ['a ban lifted', { commands: { only: [], never: ['*.env'] } }, { commands: { only: [], never: [] } }],
  ['more turns', {}, limits({ maxTurns: 500 })],
  ['longer answers', {}, limits({ maxAnswerTokens: 50_000 })],
  ['no cost limit', limits({ maxCostUsd: 1 }), limits({ maxCostUsd: null })],
  ['a bigger computer', {}, { sandbox: { memoryMb: 9000, cpus: 2, diskGb: 20 } }],
  ['a bigger disk', {}, { sandbox: { memoryMb: 2048, cpus: 2, diskGb: 21 } }],
  ['a trigger', {}, { trigger: { type: 'folder', folder: '/tmp/x', match: '*', task: 'go' } }],
  ['a folder for its files', {}, { saveTo: '/home/me/out' }],
  ['a schedule', {}, { schedule: { type: 'interval', minutes: 5, task: 'go' } }],
  ['another model', {}, { model: { providerId: 'p1', modelId: 'pricey' } }],
  ['a handoff', { kind: 'workflow', workflow: flow([step('a', 'shell', { command: 'x' })], []) }, { kind: 'workflow', workflow: flow([step('a', 'handoff', { bot: 'Admin', task: 'x' })], []) }],
  ['a workflow turned agent', { kind: 'workflow', workflow: GUARDED }, { kind: 'agent', workflow: GUARDED }],
  ['an approval removed', { kind: 'workflow', workflow: GUARDED }, { kind: 'workflow', workflow: flow([GUARDED.steps[0] ?? {}, GUARDED.steps[2] ?? {}], [['build', 'publish']]) }],
  ['an approval gone around', { kind: 'workflow', workflow: GUARDED }, { kind: 'workflow', workflow: { ...GUARDED, edges: flow([], [['build', 'publish'], ['publish', 'ok']]).edges } }],
  ['an approval reworded', { kind: 'workflow', workflow: GUARDED }, { kind: 'workflow', workflow: { ...GUARDED, steps: GUARDED.steps.with(1, step('ok', 'approval', { message: 'Fine?' })) } }],
])('%s waits for review', (_name, before, after) => expect(reviewReasons(bot(before), bot(after))).not.toEqual([]))

test.each([
  ['instructions', {}, { instructions: 'Be brief' }],
  ['a name', {}, { name: 'Other' }],
  ['ideas from the bot', { ideaVotes: null }, { ideaVotes: 1 }],
  ['stricter rules', { commands: { only: [], never: [] }, secrets: ['API_TOKEN'] }, { commands: { only: ['git'], never: ['*.env'] }, ...policy({ shell: 'deny' }), ...limits({ maxTurns: 2, maxCostUsd: 1 }) }],
  ['a step’s command', { kind: 'workflow', workflow: GUARDED }, { kind: 'workflow', workflow: { ...GUARDED, steps: GUARDED.steps.with(0, step('build', 'shell', { command: 'make all' })) } }],
  ['the layout', { kind: 'workflow', workflow: GUARDED }, { kind: 'workflow', workflow: { ...GUARDED, steps: GUARDED.steps.map((item) => ({ ...item, position: { x: 1, y: 2 } })) } }],
])('%s needs no review', (_name, before, after) => expect(reviewReasons(bot(before), bot(after))).toEqual([]))

const HAND_WRITTEN = `# Our helper
name: Helper # the name
model: { provider: Mock, modelId: m }
instructions: |
  Be brief.
  Be kind.
kind: workflow
workflow:
  steps:
    # Builds it
    - { id: build, type: shell, command: make }
    - id: tell # says so
      type: message
      text: Done
  edges:
    - { from: build, to: tell }
`

test('updating a file keeps its comments, order and left-out defaults', () => {
  const { config } = fromShortYaml(HAND_WRITTEN, PROVIDERS)
  expect(updateYaml(HAND_WRITTEN, config, PROVIDERS)).toBe(HAND_WRITTEN)
  const steps = config.workflow?.steps.map((item) => (item.type === 'message' ? { ...item, text: 'Finished' } : item)) ?? []
  const next = BotConfig.parse({ ...config, secrets: ['API_TOKEN'], workflow: { steps, edges: config.workflow?.edges } })
  const text = updateYaml(HAND_WRITTEN, next, PROVIDERS)
  for (const kept of ['# Our helper', '# the name', '# Builds it', '# says so', 'Be brief.\n  Be kind.']) expect(text).toContain(kept)
  expect(text).toContain('Finished')
  expect(text).not.toContain('maxTurns')
  expect(fromShortYaml(text, PROVIDERS).config).toEqual(next)
})

test('a removed step goes, and a file that cannot be read is written afresh', () => {
  const { config } = fromShortYaml(HAND_WRITTEN, PROVIDERS)
  const next = BotConfig.parse({ ...config, workflow: { steps: config.workflow?.steps.slice(1), edges: [] } })
  const text = updateYaml(HAND_WRITTEN, next, PROVIDERS)
  expect(fromShortYaml(text, PROVIDERS).config).toEqual(next)
  expect(text).toContain('# says so')
  expect(updateYaml('a: [', config, PROVIDERS)).toBe(toYaml(config, PROVIDERS))
})

test('a diff shows changes with a little context', () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`)
  const diff = diffLines(lines.join('\n'), lines.with(10, 'changed').join('\n'), 1)
  expect(diff.map(({ kind, text }) => `${kind} ${text}`)).toEqual(['gap …', 'same line 9', 'removed line 10', 'added changed', 'same line 11', 'gap …'])
  expect(diffLines('a', 'a')).toEqual([{ kind: 'gap', text: '…' }])
})

test('a workspace’s own secret wins over a shared one, and others’ stay out of sight', () => {
  const items = [{ name: 'A', workspaceId: null }, { name: 'A', workspaceId: 'one' }, { name: 'B', workspaceId: 'two' }, { name: 'C', workspaceId: null }]
  expect(visibleIn(items, 'one')).toEqual([items[1], items[3]])
  expect(visibleIn(items, 'two')).toEqual([items[0], items[2], items[3]])
})
