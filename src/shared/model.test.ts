import { expect, test } from 'vitest'
import { NO_ROUTING, Routing, withStrategy } from './model.ts'

const STRATEGIES = Routing.shape.strategy.options
const model = (modelId: string) => ({ providerId: 'p', modelId })

test('trying a strategy and going back changes nothing', () => {
  for (const strategy of STRATEGIES) expect(withStrategy(withStrategy(NO_ROUTING, strategy, 'p'), 'single', 'p')).toEqual(NO_ROUTING)
})

test('no blank model is left where the user cannot see it', () => {
  const picking = withStrategy(NO_ROUTING, 'classifier', 'p')
  expect(picking).toMatchObject({ others: [model('')], classifier: model('') })
  for (const strategy of STRATEGIES) {
    if (strategy !== 'classifier') expect(withStrategy(picking, strategy, 'p').classifier).toBeNull()
  }
})

test('models the user chose survive switching back and forth', () => {
  const chosen: Routing = { strategy: 'classifier', others: [{ ...model('big'), use: 'hard' }, { ...model(''), use: '' }], use: 'easy', classifier: model('small') }
  const single = withStrategy(chosen, 'single', 'p')
  expect(Routing.parse(single)).toEqual({ ...chosen, strategy: 'single', others: chosen.others.slice(0, 1) })
  expect(withStrategy(single, 'classifier', 'p')).toEqual({ ...single, strategy: 'classifier' })
})
