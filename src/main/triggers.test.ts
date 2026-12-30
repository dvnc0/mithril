import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { BotConfig, defaultBot, type Bot } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import { newTask, Trigger, type Found } from '../shared/trigger.ts'
import { fetchPublic } from './public.ts'
import { Triggers, Watched } from './triggers.ts'
import { filesIn, GoneError, readNewFile } from './watch.ts'

const FOLDER: Trigger = { type: 'folder', folder: '/inbox', match: '*', task: 'go', retries: 0 }
const LIST: Trigger = { type: 'tool', connection: 'tracker', tool: 'list', input: {}, minutes: 5, each: { list: 'items', id: 'id' }, task: 'go', retries: 0 }

/** Triggers whose saved state outlives them, like the app's. */
function watch(initial: Trigger) {
  const world = {
    trigger: initial as Trigger | null, busy: false, full: false, answer: '{"items":[]}', files: [] as Found[], failing: null as Error | null,
    status: 'completed' as Run['status'], /** Of single runs, instead of `status`. */ statuses: {} as Record<string, Run['status']>, gone: [] as string[], preparing: async () => {},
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
        prepare: async (_bot, _trigger, { text }) => {
          await world.preparing()
          return text
        },
        start: (_bot, task) => {
          if (world.failing) throw world.failing
          return `run ${world.started.push(task)}`
        },
        runOf: (id) => (world.gone.includes(id) ? null : ({ id, status: world.statuses[id] ?? world.status }) as Run),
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

/** A trigger whose first entry has started run 1, at minute 5. */
async function failing(retries: number, trigger: Trigger = LIST) {
  const world = watch({ ...trigger, retries })
  await world.tick(0)
  if (trigger.type === 'folder') {
    world.files = [{ id: 'a|1', text: 'a' }]
    await world.tick(4)
  } else world.answer = items(1)
  world.status = 'running'
  await world.tick(5)
  expect(world.started).toHaveLength(1)
  world.status = 'failed'
  return world
}

test('a failed run is tried again with the same news, further apart each time, and then given up', async () => {
  const world = await failing(3)
  for (const [run, before, due] of [[1, 6.9, 7], [2, 12.9, 13], [3, 28.9, 29]] as const) {
    expect(world.triggers.willRetry(`run ${run}`)).toBe(true)
    // The failure is noticed one minute after the start.
    await world.tick([6, 8, 14][run - 1]!, before)
    expect(world.started).toHaveLength(run)
    expect(world.triggers.waitingFor('b')).toBe(1)
    await world.tick(due)
    expect(world.started).toHaveLength(run + 1)
    expect(world.triggers.waitingFor('b')).toBe(0)
  }
  expect(new Set(world.started)).toEqual(new Set(['{"id":1}']))
  expect(world.triggers.willRetry('run 4')).toBe(false)
  await world.tick(30, 60, 90)
  expect(world.started).toHaveLength(4)
  expect(world.state[0]?.waiting).toEqual([])
  expect(world.problems).toEqual([])
})

test('only runs that failed or were cut off are tried again, and only if the user wants', async () => {
  for (const [status, retries, started] of [['interrupted', 1, 2], ['failed', 0, 1], ['completed', 3, 1], ['stopped', 3, 1], ['limit', 3, 1]] as const) {
    const world = await failing(retries)
    world.status = status
    expect(world.triggers.willRetry('run 1')).toBe(started === 2)
    await world.tick(6)
    expect(world.state[0]?.waiting).toHaveLength(started - 1)
    await world.tick(7, 8, 30)
    expect(world.started).toHaveLength(started)
  }
})

test('news stays saved while its run is going on, and a restart neither repeats nor forgets it', async () => {
  const world = await failing(1)
  for (const status of ['running', 'waiting'] as const) {
    world.status = status
    world.restart()
    await world.tick(6, 30)
    expect(world.started).toHaveLength(1)
    expect(world.state[0]?.waiting).toMatchObject([{ id: '1', runId: 'run 1' }])
  }
  // Cut off by the restart, which is asked about before the first tick.
  world.status = 'interrupted'
  world.restart()
  expect(world.triggers.willRetry('run 1')).toBe(true)
  await world.tick(40)
  world.restart()
  await world.tick(40.9)
  expect(world.started).toHaveLength(1)
  await world.tick(41)
  expect(world.started).toHaveLength(2)
})

test('a run that the user continues by hand is followed and not also tried again', async () => {
  const world = await failing(2)
  await world.tick(6)
  world.triggers.continued('another run')
  world.triggers.continued('run 1')
  world.status = 'running'
  world.restart()
  await world.tick(7, 30)
  expect(world.started).toHaveLength(1)
  world.status = 'failed'
  expect(world.triggers.willRetry('run 1')).toBe(true)
  await world.tick(31, 35)
  expect(world.started).toHaveLength(1)
  await world.tick(36)
  expect(world.started).toHaveLength(2)
  // Continued while the next try is being prepared.
  const other = await failing(1)
  await other.tick(6)
  other.preparing = async () => other.triggers.continued('run 1')
  await other.tick(7)
  expect(other.started).toHaveLength(1)
  expect(other.state[0]?.waiting).toMatchObject([{ runId: 'run 1', retryAt: null }])
})

test('a reply to a failed run takes its place, whether or not the failure was noticed yet', async () => {
  for (const isNoticed of [false, true]) {
    for (const [outcome, started] of [['completed', 1], ['failed', 3 - Number(isNoticed)]] as const) {
      const world = await failing(2)
      world.statuses = { 'run 1': 'failed', reply: 'running' }
      if (isNoticed) await world.tick(6)
      world.triggers.continued('run 1', 'reply')
      world.restart()
      await world.tick(7, 30)
      expect(world.started).toHaveLength(1)
      expect(world.state[0]?.waiting).toMatchObject([{ runId: 'reply', retryAt: null, failedRunId: null }])
      world.statuses['reply'] = outcome
      expect(world.triggers.willRetry('reply')).toBe(outcome === 'failed')
      await world.tick(31, 36, 37, 42, 60, 90)
      expect(world.started).toHaveLength(started)
      expect(world.state[0]?.waiting).toEqual([])
    }
  }
})

test('a message to a run that is going on, or a reply to one that did its job, changes nothing', async () => {
  const world = await failing(1)
  world.status = 'running'
  await world.tick(6)
  const before = structuredClone(world.state)
  world.triggers.continued('run 1', 'run 1')
  expect(world.state).toEqual(before)
  world.statuses = { 'run 1': 'completed', reply: 'failed' }
  world.triggers.continued('run 1', 'reply')
  expect(world.state).toEqual(before)
  await world.tick(7, 8, 30)
  expect(world.started).toHaveLength(1)
})

test('state and keys from before there were retries still count, and changing the retries resets nothing', async () => {
  const web = { type: 'web', url: 'https://a.dev/x', headers: { A: 'b' }, minutes: 5, each: null, task: 'go' }
  const old = [
    { type: 'folder', folder: '/inbox', match: '*', task: 'go' },
    { type: 'tool', connection: 'tracker', tool: 'list', input: { z: '1', a: '2' }, minutes: 5, each: { list: 'items', id: 'id' }, task: 'go' }, web,
  ]
  for (const saved of old) {
    const trigger = Trigger.parse(saved)
    expect(trigger.retries).toBe(0)
    const world = watch(trigger)
    world.busy = true
    world.state = Watched.array().parse([{ botId: 'b', key: JSON.stringify(saved), seen: ['1', '2'], waiting: [{ id: '2', text: 'two' }] }])
    world.restart()
    for (const retries of [0, 3]) {
      world.trigger = { ...trigger, retries }
      // An answer that does not parse leaves what was seen alone.
      world.answer = saved === web ? '' : 'oops'
      world.triggers.tick(1e12)
      expect(world.state[0]).toMatchObject({ key: JSON.stringify(saved), seen: ['1', '2'], waiting: [{ id: '2', text: 'two', runId: null }] })
    }
    await world.triggers.settled()
  }
})

test('other news goes ahead of a run that waits for another try, which also waits for its turn', async () => {
  const world = await failing(1)
  await world.tick(6)
  world.answer = items(1, 2)
  world.status = 'completed'
  world.busy = true
  await world.tick(10)
  world.busy = false
  world.full = true
  await world.tick(11)
  expect(world.started).toHaveLength(1)
  expect(world.triggers.waitingFor('b')).toBe(2)
  world.full = false
  await world.tick(12, 13)
  expect(world.started).toEqual(['{"id":1}', '{"id":1}', '{"id":2}'])

  const other = await failing(1)
  other.answer = items(1, 2)
  // Noticed as failed at the same moment as the new entry arrives.
  await other.tick(10)
  expect(other.started).toEqual(['{"id":1}', '{"id":2}'])
  await other.tick(11)
  expect(other.started).toEqual(['{"id":1}', '{"id":2}', '{"id":1}'])
})

test('what a run works with takes no room, and a full queue stays full when it comes back', async () => {
  const world = await failing(1)
  world.status = 'running'
  world.busy = true
  const ids = Array.from({ length: 21 }, (_, index) => index + 1)
  world.answer = items(...ids)
  await world.tick(10)
  expect(world.triggers.waitingFor('b')).toBe(20)
  expect(world.problems).toEqual([])
  world.status = 'failed'
  world.answer = items(...ids, 22, 23)
  await world.tick(15)
  expect(world.state[0]?.waiting).toHaveLength(21)
  expect(world.problems).toEqual([expect.stringContaining('2 were left out')])
})

test('a newer version of a file takes the place of one that is worked with or waits for another try', async () => {
  for (const isOver of [true, false]) {
    const world = await failing(3, FOLDER)
    if (isOver) await world.tick(5.5)
    else world.status = 'running'
    world.busy = true
    world.files = [{ id: 'a|2', text: 'a' }]
    await world.tick(5.6, 5.7)
    expect(world.state[0]?.waiting).toMatchObject([{ id: 'a|2', runId: null, retries: 0 }])
    world.status = 'failed'
    expect(world.triggers.willRetry('run 1')).toBe(false)
    world.busy = false
    world.status = 'completed'
    await world.tick(8, 9, 30)
    expect(world.started).toEqual(['a', 'a'])
  }
})

test('another try that cannot start is kept, and one whose file is gone is reported', async () => {
  const world = await failing(1)
  await world.tick(6)
  world.failing = new Error('no Docker')
  await world.tick(7, 8)
  expect(world.problems).toEqual(['no Docker'])
  expect(world.started).toHaveLength(1)
  world.failing = new GoneError('a is gone')
  await world.tick(9, 10)
  // Said although there was a problem already, since nobody knows about the failed run.
  expect(world.problems).toEqual(['no Docker', 'a is gone, so its failed run is not tried again'])
  expect(world.state[0]?.waiting).toEqual([])
})

test('another try is dropped with its trigger, with fewer retries, or with its run', async () => {
  const drops: ((world: Awaited<ReturnType<typeof failing>>) => void)[] = [
    (world) => (world.trigger = null),
    (world) => (world.trigger = { ...LIST, minutes: 7, retries: 3 }),
    (world) => (world.trigger = { ...LIST, retries: 0 }),
  ]
  for (const drop of drops) {
    const world = await failing(3)
    drop(world)
    expect(world.triggers.willRetry('run 1')).toBe(false)
    const later = await failing(3)
    await later.tick(6)
    drop(later)
    await later.tick(7, 8, 30)
    expect(later.started).toHaveLength(1)
  }
  const world = await failing(3)
  world.gone = ['run 1']
  expect(world.triggers.willRetry('run 1')).toBe(false)
  await world.tick(6, 7, 30)
  expect(world.started).toHaveLength(1)
  expect(world.state[0]?.waiting).toEqual([])
  // Changed while the next try is being prepared.
  const other = await failing(3)
  await other.tick(6)
  other.preparing = async () => {
    await Promise.resolve()
    other.trigger = null
    other.triggers.tick(1e12)
  }
  await other.tick(7)
  expect(other.started).toHaveLength(1)
})
