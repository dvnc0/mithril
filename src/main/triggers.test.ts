import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { BotConfig, defaultBot, type Bot } from '../shared/bot.ts'
import { newTask, Trigger, type Found } from '../shared/trigger.ts'
import { fetchPublic } from './public.ts'
import { Triggers, type Watched } from './triggers.ts'
import { filesIn, GoneError, readNewFile } from './watch.ts'

const FOLDER: Trigger = { type: 'folder', folder: '/inbox', match: '*', task: 'go' }
const LIST: Trigger = { type: 'tool', connection: 'tracker', tool: 'list', input: {}, minutes: 5, each: { list: 'items', id: 'id' }, task: 'go' }

/** Triggers whose saved state outlives them, like the app's. */
function watch(initial: Trigger) {
  const world = {
    trigger: initial as Trigger | null, busy: false, full: false, answer: '{"items":[]}', files: [] as Found[], failing: null as Error | null,
    started: [] as string[], problems: [] as string[], asked: 0, state: [] as Watched[], triggers: null as unknown as Triggers,
    restart: () => {
      world.triggers = new Triggers({
        bots: () => [{ id: 'b', workspaceId: 'w', config: { ...defaultBot('p'), name: 'B', trigger: world.trigger } } as Bot],
        isBusy: () => world.busy,
        isFull: () => world.full,
        files: async () => world.files,
        ask: async () => {
          world.asked += 1
          return world.answer
        },
        start: async (_bot, _trigger, { text }) => {
          if (world.failing) throw world.failing
          world.started.push(text)
        },
        problem: (_bot, reason) => world.problems.push(reason),
        load: () => structuredClone(world.state),
        save: (state) => (world.state = structuredClone(state)),
      })
    },
    tick: async (...minutes: number[]) => {
      for (const minute of minutes) {
        world.triggers.tick(1e12 + minute * 60_000)
        await world.triggers.settled()
      }
    },
  }
  world.restart()
  return world
}
const items = (...ids: number[]) => JSON.stringify({ items: ids.map((id) => ({ id })) })

test('each new entry starts one run, and what was there before starts none', async () => {
  const world = watch(LIST)
  world.answer = items(1, 2)
  await world.tick(0)
  world.answer = items(4, 3, 2)
  await world.tick(1)
  expect(world.asked).toBe(1)
  await world.tick(5, 6, 7)
  expect(world.started).toEqual(['{"id":4}', '{"id":3}'])
  // Entries that come back are not new.
  world.answer = items(1, 2, 3, 4)
  await world.tick(11, 12)
  expect(world.started).toHaveLength(2)
})

test('an answer without a list starts a run whenever it changes, even back', async () => {
  const world = watch({ ...LIST, each: null })
  for (const [index, answer] of ['a', 'a', 'b', 'a'].entries()) {
    world.answer = answer
    await world.tick(index * 5)
  }
  expect(world.started).toEqual(['b', 'a'])
})

test('news waits for a busy bot, survives a restart, and is not handled twice', async () => {
  const world = watch(LIST)
  await world.tick(0)
  world.busy = true
  world.answer = items(1)
  await world.tick(5)
  world.restart()
  world.busy = false
  world.answer = items(1, 2)
  await world.tick(6, 7, 12)
  expect(world.started).toEqual(['{"id":1}', '{"id":2}'])
  world.restart()
  await world.tick(20, 21)
  expect(world.started).toHaveLength(2)
})

test('a file counts once it has stopped changing', async () => {
  const world = watch(FOLDER)
  world.files = [{ id: 'old|1|1', text: 'old' }]
  await world.tick(0, 1)
  world.files = [...world.files, { id: 'new|2|1', text: 'new' }]
  await world.tick(2)
  world.files = [world.files[0]!, { id: 'new|3|9', text: 'new' }]
  await world.tick(3)
  expect(world.started).toEqual([])
  await world.tick(4, 5)
  expect(world.started).toEqual(['new'])
})

test('a problem is reported once, and news is kept unless it is gone', async () => {
  const world = watch(LIST)
  await world.tick(0)
  world.answer = 'oops'
  await world.tick(5, 10)
  expect(world.problems).toEqual([expect.stringContaining('not JSON')])
  world.answer = items(1, 2)
  world.failing = new Error('no Docker')
  await world.tick(15, 16)
  world.failing = null
  await world.tick(17, 18)
  expect(world.started).toEqual(['{"id":1}', '{"id":2}'])
  world.answer = items(1, 2, 3)
  world.failing = new GoneError('gone')
  await world.tick(20)
  world.failing = null
  await world.tick(22, 23)
  expect(world.started).toHaveLength(2)
  expect(world.problems.at(-1)).toBe('gone')
})

test('a flood is cut off, and a changed trigger starts afresh', async () => {
  const world = watch(LIST)
  await world.tick(0)
  world.answer = items(...Array.from({ length: 50 }, (_, index) => index))
  world.busy = true
  await world.tick(5)
  expect(world.state[0]?.waiting).toHaveLength(20)
  expect(world.problems[0]).toContain('30 were left out')
  world.trigger = { ...LIST, minutes: 7 }
  world.busy = false
  await world.tick(6, 7)
  expect(world.started).toEqual([])
  world.trigger = null
  await world.tick(8)
  expect(world.state).toEqual([])
})

test('only ordinary, finished files directly in the folder are seen, and links are never read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mithril-watch-'))
  try {
    for (const name of ['a.PDF', 'b.txt', '.hidden.pdf', 'c.pdf.part']) writeFileSync(join(dir, name), name)
    symlinkSync('/etc/passwd', join(dir, 'link.pdf'))
    expect((await filesIn({ ...FOLDER, folder: dir, match: '*.pdf' })).map(({ text }) => text)).toEqual(['a.PDF'])
    expect(Buffer.from(await readNewFile(dir, 'a.PDF')).toString()).toBe('a.PDF')
    await expect(readNewFile(dir, 'link.pdf')).rejects.toThrow(GoneError)
    await expect(filesIn({ ...FOLDER, folder: join(dir, 'none') })).rejects.toThrow('cannot be read')
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('a web trigger cannot reach this computer or its network', async () => {
  await expect(fetchPublic('https://localhost/', {}, 1000)).rejects.toThrow('private network')
  await expect(fetchPublic('https://127.0.0.1/', {}, 1000)).rejects.toThrow('private network')
  await expect(fetchPublic('http://example.com/', {}, 1000)).rejects.toThrow('https')
  expect(Trigger.safeParse({ type: 'web', url: 'http://localhost/x' }).success).toBe(false)
})

test('a trigger can use only what its bot may use', () => {
  const problem = (extra: object) => BotConfig.safeParse({ ...defaultBot('p'), name: 'B', model: { providerId: 'p', modelId: 'm' }, ...extra }).error?.issues[0]?.message
  expect(problem({ trigger: LIST })).toContain('may not use tracker')
  expect(problem({ trigger: LIST, connections: [{ server: 'tracker', tools: ['other'] }] })).toContain('may not use list')
  expect(problem({ trigger: LIST, connections: [{ server: 'tracker', tools: null }] })).toBeUndefined()
  const web = { type: 'web', url: 'https://a.dev/x', headers: { Authorization: 'Bearer {{secrets.TOKEN}}' }, task: 'go' }
  expect(problem({ trigger: web })).toContain('may not use TOKEN')
  expect(problem({ trigger: web, secrets: ['TOKEN'] })).toBeUndefined()
  expect(problem({ trigger: { ...web, url: 'https://a.dev/{{message}}' }, secrets: ['TOKEN'] })).toContain('Only {{secrets.NAME}}')
  expect(problem({ trigger: { ...FOLDER, folder: 'inbox' } })).toContain('full path')
  expect(problem({ trigger: { ...FOLDER, task: '' } })).toContain('Say what')
})

test('the news goes where the task wants it', () => {
  expect(newTask('Read {{new}} and {{ new }}', true, '$& x')).toBe('Read $& x and $& x')
  expect(newTask('', false, '{"id":1}')).toBe('{"id":1}')
  expect(newTask('Look', true, '/workspace/uploads/a')).toBe('Look\n\nThe new file:\n/workspace/uploads/a')
})

test('news waits while no more bots may run', async () => {
  const world = watch(LIST)
  world.answer = items(1)
  await world.tick(0)
  world.answer = items(1, 2)
  world.full = true
  await world.tick(5, 6)
  expect(world.started).toEqual([])
  expect(world.triggers.waitingFor('b')).toBe(1)
  world.full = false
  await world.tick(7)
  expect(world.started).toEqual(['{"id":2}'])
  expect(world.problems).toEqual([])
})
