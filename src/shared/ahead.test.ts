import { expect, test } from 'vitest'
import { alwaysStops, foreseen, standingsFrom } from './ahead.ts'
import { withStanding } from './always.ts'
import { BotConfig, defaultBot } from './bot.ts'
import type { McpServer } from './mcp.ts'

const bot = (extra: object = {}) => BotConfig.parse({ ...defaultBot('p'), name: 'B', model: { providerId: 'p', modelId: 'm' }, ...extra })
const policy = (extra: object) => ({ policy: { ...defaultBot().policy, ...extra } })
const servers = [{ name: 'tracker', tools: ['list', 'add'].map((name) => ({ name, description: '', inputSchema: {} })) }] as unknown as McpServer[]
const world = { servers, secrets: [{ name: 'TOKEN', hosts: ['api.bound.dev'] }] }
const flow = {
  kind: 'workflow',
  workflow: {
    steps: [
      { id: 'get', type: 'http', url: 'https://api.open.dev/x' },
      { id: 'own', type: 'http', url: 'https://api.bound.dev/x' },
      { id: 'any', type: 'http', url: 'https://{{task}}/x' },
      { id: 'run', type: 'shell', command: 'make all' },
      { id: 'add', type: 'mcp', server: 'tracker', tool: 'add' },
      { id: 'ok', type: 'approval', message: 'Fine?' },
    ],
    edges: [['get', 'own'], ['own', 'any'], ['any', 'run'], ['run', 'add'], ['add', 'ok']].map(([from, to]) => ({ from, to })),
  },
  secrets: ['TOKEN'], connections: [{ server: 'tracker', tools: null }],
}

test('what the settings show can be allowed ahead of time, and then no longer comes up', () => {
  const config = bot({ ...flow, ...policy({ shell: 'ask' }) })
  const found = foreseen(config, world, [])
  expect(found).toEqual([
    { kind: 'secret', name: 'TOKEN' }, { kind: 'site', host: 'api.open.dev' }, { kind: 'command', commands: ['make all'] }, { kind: 'tool', id: 'tracker__add' },
  ])
  expect(foreseen(found.reduce(withStanding, config), world, [])).toEqual([])
  expect(alwaysStops(config)).toEqual(['the step ok'])
})

test('nothing is offered that is already allowed, or that is blocked', () => {
  const rules = { 'network.newDomain': 'deny', 'secrets.use': 'allow', 'mcp.use': 'allow', shell: 'allow' }
  expect(foreseen(bot({ ...flow, ...policy(rules) }), world, [{ kind: 'site', host: 'new.dev' }])).toEqual([])
  expect(foreseen(bot({ connections: [{ server: 'tracker', tools: ['list'] }], ...policy({ 'mcp.use': 'deny' }) }), world, [])).toEqual([])
})

test('an agent’s tools count only if they were picked one by one', () => {
  const tools = (chosen: string[] | null) => foreseen(bot({ connections: [{ server: 'tracker', tools: chosen }] }), world, [])
  expect(tools(null)).toEqual([])
  expect(tools(['list'])).toEqual([{ kind: 'tool', id: 'tracker__list' }])
})

test('earlier requests come up unless the user last said no', () => {
  const site = (host: string, refused = false) => ({ subject: { kind: 'network', host } as const, refused })
  const step = { subject: { kind: 'step', stepId: 'ok', message: 'Fine?' } as const, refused: false }
  const earlier = standingsFrom([site('a.dev'), site('b.dev', true), site('b.dev'), site('a.dev', true), step], bot())
  expect(earlier).toEqual([{ kind: 'site', host: 'a.dev' }])
  expect(foreseen(bot(), world, earlier)).toEqual(earlier)
  expect(foreseen(bot({ network: { allow: ['a.dev'] } }), world, earlier)).toEqual([])
})
