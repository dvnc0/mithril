import { expect, test } from 'vitest'
import { defaultBot } from '../shared/bot.ts'
import type { call } from './api.ts'
import { loadIdeas, newestOnly } from './useIdeas.ts'

test('a save between the two reads gives the old `seen` with the newer settings, so that accepting is refused', async () => {
  let saves = 1
  const asked: string[] = []
  const ask = (async (channel: string) => {
    asked.push(channel)
    const answer = channel === 'ideas:list' ? { bots: [{ botId: 'b', seen: saves }], ideas: [] } : [{ id: 'b', config: { ...defaultBot('p'), instructions: `Save ${saves}` } }]
    saves++
    return answer
  }) as unknown as typeof call
  expect(await loadIdeas(ask, 'b')).toMatchObject({ seen: 1, config: { instructions: 'Save 2' } })
  expect(asked).toEqual(['ideas:list', 'bots:list'])
  expect(await loadIdeas(ask, 'gone')).toBeNull()
})

test('a slow older answer does not replace a newer one', async () => {
  const waiting: ((answer: string | null) => void)[] = []
  const shown: string[] = []
  const reload = newestOnly(() => new Promise<string | null>((resolve) => waiting.push(resolve)), (answer) => shown.push(answer))
  const loads = [reload(), reload(), reload()]
  waiting[1]?.('second')
  await loads[1]
  waiting[0]?.('first')
  await loads[0]
  expect(shown).toEqual(['second'])
  waiting[2]?.('third')
  await loads[2]
  expect(shown).toEqual(['second', 'third'])
})
