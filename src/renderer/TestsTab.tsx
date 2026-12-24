import { useEffect, useState } from 'react'
import type { Bot, BotConfig } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import { isOver } from '../shared/report.ts'
import type { BotTest, TestResults } from '../shared/test.ts'
import { call } from './api.ts'
import { LinesField } from './StepFields.tsx'
import { ErrorNote, Field, StatusBadge, useAction } from './ui.tsx'

type Props = {
  config: BotConfig
  bot: Bot | null
  runs: Run[]
  dirty: boolean
  onChange: (tests: BotTest[]) => void
  onOpenRun: (runId: string) => void
}

const NONE: TestResults = { results: [], queued: [] }

/** Example tasks with expected results, and how they went last time. */
export function TestsTab({ config, bot, runs, dirty, onChange, onOpenRun }: Props) {
  const { tests } = config
  const [{ results, queued }, setResults] = useState(NONE)
  /** Removing a test gives the others new fields, since some keep what was typed. */
  const [removals, setRemovals] = useState(0)
  const { busy, error, run: act } = useAction()
  const progress = runs.map(({ id, status }) => `${id} ${status}`).join()
  const load = async () => {
    if (bot) setResults(await call('tests:results', bot.id))
  }
  useEffect(() => void act(load), [bot?.updatedAt, progress])
  const testing = queued.length > 0 || results.some(({ run }) => !isOver(run))
  const isBusy = !testing && runs.some((run) => !isOver(run))
  const start = (names: string[] | null) =>
    act(async () => {
      if (!bot) return
      await call('tests:run', { botId: bot.id, names })
      await load()
    })
  const change = (index: number, next: Partial<BotTest>) => onChange(tests.map((test, at) => (at === index ? { ...test, ...next } : test)))
  const passed = results.filter(({ run, current }) => current && run.verdict?.passed).length
  const cannotRun = busy || dirty || !bot || isBusy
  return (
    <div className="stack">
      <p className="hint">
        Example tasks with what should come of them, to run again after you change the bot. A test really does its task: it uses the bot’s models, secrets,
        connections and sites. Only its computer and memory are new and empty, and are deleted afterwards.
      </p>
      {tests.length > 0 && (
        <div className="actions">
          <button type="button" className="primary" disabled={cannotRun || testing} onClick={() => void start(null)}>
            Run all tests
          </button>
          <span className="hint" role="status">
            {dirty || !bot ? 'Save first to run them' : isBusy ? 'The bot is busy with a run' : testing ? 'Testing…' : results.length > 0 ? `${passed} of ${tests.length} passed as the bot is now` : 'Not run yet'}
          </span>
        </div>
      )}
      <ErrorNote message={error} />
      {tests.map((test, index) => {
        const result = results.find(({ run }) => run.test === test.name)
        return (
          <fieldset key={`${removals} ${index}`} className="card">
            <legend>{test.name || 'New test'}</legend>
            <div className="stack">
              <div className="actions">
                {queued.includes(test.name) ? <span className="hint">Waiting for its turn</span> : result ? <Result {...result} /> : <span className="hint">Not run yet</span>}
                {result && (
                  <button type="button" className="link" onClick={() => onOpenRun(result.run.id)}>
                    Open its run
                  </button>
                )}
                <span className="spacer" />
                <button type="button" disabled={cannotRun || queued.includes(test.name)} onClick={() => void start([test.name])}>
                  Run test
                </button>
                <button type="button" className="danger quiet" onClick={() => {
                  setRemovals(removals + 1)
                  onChange(tests.filter((_, at) => at !== index))
                }}>
                  Remove
                </button>
              </div>
              {result?.run.verdict && result.run.verdict.problems.length > 0 && (
                <ul className="error" aria-label="Problems">
                  {result.run.verdict.problems.map((problem) => <li key={problem}>{problem}</li>)}
                </ul>
              )}
              <Field label="Test name">
                <input value={test.name} onChange={(event) => change(index, { name: event.target.value })} />
              </Field>
              <Field label={config.kind === 'workflow' ? 'Input' : 'Task'}>
                <textarea rows={3} value={test.task} onChange={(event) => change(index, { task: event.target.value })} />
              </Field>
              <Field label="What a good answer is like" hint="The bot’s main model compares the answer with this, which costs one more call. Blank to skip it.">
                <textarea rows={2} value={test.judge} placeholder="Names the three newest issues, each with a link" onChange={(event) => change(index, { judge: event.target.value })} />
              </Field>
              <div className="row">
                <LinesField label="Answer must say" hint="One text per line. Capitals do not matter." lines={test.says} onChange={(says) => change(index, { says })} />
                <LinesField label="Answer must not say" hint="One text per line" lines={test.avoids} onChange={(avoids) => change(index, { avoids })} />
                <LinesField label="Files it must save" hint="One name per line, like report.md" lines={test.files} onChange={(files) => change(index, { files })} />
              </div>
            </div>
          </fieldset>
        )
      })}
      <div className="actions">
        <button type="button" onClick={() => onChange([...tests, newTest(tests, '')])}>
          Add test
        </button>
      </div>
    </div>
  )
}

function Result({ run, current }: TestResults['results'][number]) {
  const { verdict } = run
  return (
    <>
      {verdict ? <span className={`badge badge-${verdict.passed ? 'completed' : 'failed'}`}>{verdict.passed ? 'Passed' : 'Not passed'}</span> : <StatusBadge status={run.status} />}
      {!current && <span className="warn">Before the last change</span>}
    </>
  )
}

/** A test for a task, with a name that is not taken. */
export function newTest(tests: BotTest[], task: string): BotTest {
  const base = task.trim().split('\n')[0]?.slice(0, 60).trim() || 'Test'
  let name = base
  for (let count = 2; tests.some((test) => test.name === name); count++) name = `${base} ${count}`
  return { name, task, says: [], avoids: [], files: [], judge: '' }
}
