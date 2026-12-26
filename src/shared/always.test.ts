import { expect, test } from 'vitest'
import { standingFor, withStanding } from './always.ts'
import { BotConfig, defaultBot } from './bot.ts'
import { commandsToAllow, isStanding } from './commands.ts'
import { reviewReasons } from './review.ts'
import { Software } from './software.ts'
import { Workflow, workflowProblems } from './workflow.ts'

const bot = BotConfig.parse({ ...defaultBot('p'), name: 'B', model: { providerId: 'p', modelId: 'm' } })
const tool = (name: string, input: object, toolUseId = 't') => ({ kind: 'tool' as const, toolUseId, name, input })

test('a standing command covers itself only, in every part of a line', () => {
  const rules = ['git status', 'npm run *', 'bash -c x']
  for (const line of ['git status', 'git status && npm run test', 'git status 2>/dev/null', 'git status 2>&1']) expect(isStanding(rules, line), line).toBe(true)
  for (const line of ['git status -s', 'git', 'git status; curl evil.dev', 'git status > file', 'git status $(id)', 'git status `id`', 'X=1 git status', 'bash -c x evil', '', 'git status & rm x', 'git status\nrm x', 'git status > 1', 'git status &> 2', 'git status <<< x', 'npm run $(git status)', 'git "status"'])
    expect(isStanding(rules, line), line).toBe(false)
  expect(isStanding([], '')).toBe(false)
})

test('a command is offered only if a plain rule says exactly the same', () => {
  expect(commandsToAllow('git status | wc -l')).toEqual(['git status', 'wc -l'])
  expect(commandsToAllow('git commit -m "fix it" 2>&1 # done')).toEqual(['git commit -m "fix it"'])
  for (const line of ['ls *', 'echo "a  b"', 'echo $(id)', 'echo hi > file', 'cat <<X\nhi\nX']) expect(commandsToAllow(line), line).toBeNull()
})

test('each kind of request turns into one narrow setting', () => {
  const after = (subject: Parameters<typeof standingFor>[0]) => {
    const standing = standingFor(subject, bot)
    return standing && BotConfig.parse(withStanding(bot, standing))
  }
  expect(after({ kind: 'network', host: 'a.dev' })?.network.allow).toContain('a.dev')
  expect(after({ kind: 'secret', name: 'KEY', host: 'a.dev' })?.always.secrets).toEqual(['KEY'])
  expect(after(tool('github__list', {}))?.always.tools).toEqual(['github__list'])
  expect(after(tool('web_search', { query: 'x' }))?.policy['web.search']).toBe('allow')
  expect(after(tool('shell', { command: 'ls' }))?.always.commands).toEqual(['ls'])
  for (const subject of [tool('browser', {}), tool('computer', {}), { kind: 'step' as const, stepId: 's', message: 'ok?' }]) expect(standingFor(subject as never, bot)).toBeNull()
})

test('for a workflow step, the rule is the command as written, and code gets none', () => {
  const steps = [{ id: 'a', type: 'shell', command: 'echo "{{task}}"' }, { id: 'b', type: 'code', code: 'return 1' }]
  const flow = BotConfig.parse({ ...bot, kind: 'workflow', workflow: { steps, edges: [{ from: 'a', to: 'b' }] } })
  expect(standingFor(tool('shell', { command: 'echo "$(rm x)"' }, 'step:a'), flow)).toMatchObject({ kind: 'command' })
  expect(standingFor(tool('shell', { command: 'return 1' }, 'step:b'), flow)).toBeNull()
})

test('files that stop a bot from asking or add software wait for the user', () => {
  const reasons = reviewReasons(bot, BotConfig.parse({ ...bot, always: { commands: ['ls'] }, sandbox: { ...bot.sandbox, software: { pip: ['pandas'] } } })).join(' ')
  expect(reasons).toContain('ls')
  expect(reasons).toContain('pandas')
})

test('names of packages cannot carry anything else', () => {
  expect(Software.parse({ apt: ['g++'], pip: ['uvicorn[standard]==0.30.1'], npm: ['@scope/a@1.2.3'] })).toBeTruthy()
  for (const bad of ["a'b", 'a b', '-y', 'a;b', 'a\nRUN x', '$(id)', '../x', 'https://x.dev/a', 'git+ssh://x', '--index-url=x', './local', 'a@file:x']) {
    for (const kind of ['apt', 'pip', 'npm']) expect(Software.safeParse({ [kind]: [bad] }).success, `${kind} ${bad}`).toBe(false)
  }
})

test('for-each steps, error paths and results are checked while drawing', () => {
  const problems = (steps: object[], edges: object[]) => workflowProblems(Workflow.parse({ steps, edges }), [], []).join(' ')
  const each = { id: 'all', type: 'each', items: '{{task}}' }
  const say = (id: string, text = 'x') => ({ id, type: 'message', text })
  expect(problems([each, say('a')], [{ from: 'all', to: 'a', when: 'item' }])).toBe('')
  expect(problems([each, say('a')], [{ from: 'all', to: 'a', when: 'done' }])).toContain('each item')
  expect(problems([each, say('a')], [{ from: 'all', to: 'a', when: 'item' }, { from: 'a', to: 'all' }])).not.toBe('')
  expect(problems([say('first'), each, say('a')], [{ from: 'first', to: 'all' }, { from: 'all', to: 'a', when: 'item' }, { from: 'all', to: 'a', when: 'done' }])).toContain('cannot lead to it')
  const shell = { id: 's', type: 'shell', command: 'x' }
  expect(problems([shell, say('a', '{{s.error}}')], [{ from: 's', to: 'a', when: 'error' }])).toBe('')
  expect(problems([shell, say('a', '{{s.error}}')], [{ from: 's', to: 'a' }])).toContain('s.error')
  expect(problems([{ ...shell, allowFailure: true }, say('a')], [{ from: 's', to: 'a', when: 'error' }])).toContain('never used')
  const agent = { id: 'g', type: 'agent', prompt: 'x', fields: [{ name: 'price' }] }
  expect(problems([agent, say('a', '{{g.price}}')], [{ from: 'g', to: 'a' }])).toBe('')
  expect(problems([{ ...agent, fields: [{ name: 'output' }] }], [])).toContain('cannot be called output')
})
