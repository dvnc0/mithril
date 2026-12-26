import { useEffect, useRef, useState } from 'react'
import { trialConfig, type Bot, type BotConfig } from '../shared/bot.ts'
import type { AuditEvent } from '../shared/events.ts'
import { isOver } from '../shared/report.ts'
import { referencesOf, type Step } from '../shared/workflow.ts'
import { call } from './api.ts'
import { ErrorNote, Field, useAction } from './ui.tsx'

type Props = { step: Step; config: BotConfig; bot: Bot | null; problem: string | undefined; onOpenRun: (runId: string) => void }
type Result = { runId: string; state: 'running' | 'waiting' | 'done'; values: Record<string, string>; reason: string | null }

/** Does one step by itself, so that a workflow can be built without running all of it each time. */
export function TryStep({ step, config, bot, problem, onOpenRun }: Props) {
  const [recent, setRecent] = useState<Record<string, string>>({})
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [result, setResult] = useState<Result | null>(null)
  const { busy, error, run: act } = useAction()
  const open = useRef(true)
  const names = namesIn(step)

  useEffect(() => {
    open.current = true
    if (bot) void valuesOfLastRun(bot.id).then((values) => open.current && setRecent(values)).catch(() => {})
    return () => void (open.current = false)
  }, [bot?.id])

  if (!bot) return <p className="hint">Create the bot to try single steps here.</p>
  const start = () =>
    act(async () => {
      const { id: runId } = await call('runs:tryStep', {
        botId: bot.id, config: trialConfig(config), step, values: Object.fromEntries(names.map((name) => [name, typed[name] ?? recent[name] ?? ''])),
      })
      setResult({ runId, state: 'running', values: {}, reason: null })
      while (open.current) {
        const { run, approvals } = await call('runs:report', { runId, waitSec: 20 })
        const over = isOver(run)
        const finish = over ? (await call('runs:events', runId)).findLast(({ event }) => event.type === 'step.finished')?.event : undefined
        const values = finish?.type === 'step.finished' ? finish.values : {}
        setResult({ runId, state: over ? 'done' : approvals.length > 0 ? 'waiting' : 'running', values, reason: run.status === 'completed' ? null : (run.reason ?? 'The step did not finish') })
        if (over) return
        // A decision that is still open is reported right away.
        if (approvals.length > 0) await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    })
  const shown = Object.entries(result?.values ?? {})
  return (
    <details className="nested try-step">
      <summary>Try this step</summary>
      <div className="stack">
        <p className="hint">Really does the step, on the bot’s own computer. Nothing after it happens.</p>
        {names.map((name) => (
          <Field key={name} label={name}>
            <textarea rows={2} value={typed[name] ?? recent[name] ?? ''} onChange={(event) => setTyped({ ...typed, [name]: event.target.value })} />
          </Field>
        ))}
        <button type="button" disabled={busy || problem !== undefined} onClick={() => void start()}>
          {busy ? 'Trying…' : 'Try it'}
        </button>
        <ErrorNote message={error} />
        {result && (
          <div className="stack-tight" role="status">
            {result.state === 'waiting' && <p className="warn">Waiting for you. Open the run to decide.</p>}
            {result.state === 'done' && (result.reason ? <ErrorNote message={result.reason} /> : <p>It worked.</p>)}
            {shown.map(([name, value]) => (
              <div key={name}>
                <span className="field-label">{`${step.id}.${name}`}</span>
                <pre>{value.slice(0, 5000) || '(empty)'}</pre>
              </div>
            ))}
            <button type="button" className="link" onClick={() => onOpenRun(result.runId)}>
              Open the run
            </button>
          </div>
        )}
      </div>
    </details>
  )
}

/** What the step needs from earlier ones. */
function namesIn(step: Step): string[] {
  try {
    return [...new Set(referencesOf(step))].filter((name) => !name.startsWith('secrets.'))
  } catch {
    // A condition cannot be read while it is being typed.
    return []
  }
}

/** What the steps gave in the latest real run, as examples. */
async function valuesOfLastRun(botId: string): Promise<Record<string, string>> {
  const runs = (await call('runs:list')).filter((run) => run.botId === botId).slice(0, 5)
  for (const { id } of runs) {
    const events: AuditEvent[] = (await call('runs:events', id)).map(({ event }) => event)
    const started = events.find((event) => event.type === 'run.started')
    if (started?.type !== 'run.started' || started.trial || started.trigger === 'computer' || started.config.kind !== 'workflow') continue
    const results = events.flatMap((event) => (event.type === 'step.finished' ? Object.entries(event.values).map(([name, value]) => [`${event.stepId}.${name}`, value]) : []))
    return Object.fromEntries([['task', started.task], ...results])
  }
  return {}
}
