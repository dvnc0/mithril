import { useState } from 'react'
import { BotConfig, defaultBot, type Bot } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import type { Provider } from '../shared/provider.ts'
import { call } from './api.ts'
import { RunView } from './RunView.tsx'
import { ErrorNote, Field, StatusBadge, useAction } from './ui.tsx'

type Props = {
  bot: Bot | null
  providers: Provider[]
  runs: Run[]
  ready: boolean
  onSaved: (bot: Bot) => void
  onDeleted: () => void
}

export function BotView({ bot, providers, runs, ready, onSaved, onDeleted }: Props) {
  const [tab, setTab] = useState<'run' | 'settings'>(bot ? 'run' : 'settings')
  return (
    <>
      <header className="page-head">
        <h1>{bot?.config.name ?? 'New bot'}</h1>
        {bot && (
          <nav className="tabs">
            <button aria-pressed={tab === 'run'} onClick={() => setTab('run')}>
              Run
            </button>
            <button aria-pressed={tab === 'settings'} onClick={() => setTab('settings')}>
              Settings
            </button>
          </nav>
        )}
      </header>
      {bot && tab === 'run' ? (
        <RunTab bot={bot} runs={runs} ready={ready} />
      ) : (
        <Settings bot={bot} providers={providers} onSaved={onSaved} onDeleted={onDeleted} />
      )}
    </>
  )
}

function RunTab({ bot, runs, ready }: { bot: Bot; runs: Run[]; ready: boolean }) {
  const [task, setTask] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const { busy, error, run: act } = useAction()
  const selected = runs.find((run) => run.id === selectedId) ?? runs[0]
  const running = runs.some((run) => run.status === 'running')

  const start = () =>
    act(async () => {
      const run = await call('runs:start', { botId: bot.id, task })
      setSelectedId(run.id)
      setTask('')
    })

  return (
    <div className="run-tab">
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault()
          void start()
        }}
      >
        <textarea
          aria-label="Task"
          placeholder={`What should ${bot.config.name} do?`}
          rows={3}
          value={task}
          onChange={(event) => setTask(event.target.value)}
        />
        <button className="primary" disabled={busy || running || !ready || !task.trim()}>
          {running ? 'Running…' : 'Start run'}
        </button>
      </form>
      <ErrorNote message={error} />
      {runs.length > 1 && (
        <select aria-label="Show run" value={selected?.id} onChange={(event) => setSelectedId(event.target.value)}>
          {runs.map((run) => (
            <option key={run.id} value={run.id}>
              {new Date(run.startedAt).toLocaleString()}: {run.task.slice(0, 80)}
            </option>
          ))}
        </select>
      )}
      {selected ? (
        <RunView key={selected.id} run={selected} />
      ) : (
        <p className="empty">No runs yet. Describe a task above and the bot will work on it in its own computer.</p>
      )}
    </div>
  )
}

function Settings({ bot, providers, onSaved, onDeleted }: Pick<Props, 'bot' | 'providers' | 'onSaved' | 'onDeleted'>) {
  const [config, setConfig] = useState(() => bot?.config ?? defaultBot(providers[0]?.id))
  const [models, setModels] = useState<string[]>([])
  const [saved, setSaved] = useState(false)
  const { busy, error, run: act } = useAction()

  const update = (patch: Partial<BotConfig>) => {
    setSaved(false)
    setConfig((current) => ({ ...current, ...patch }))
  }
  const setModel = (patch: Partial<BotConfig['model']>) => update({ model: { ...config.model, ...patch } })
  const setLimit = (patch: Partial<BotConfig['limits']>) => update({ limits: { ...config.limits, ...patch } })
  const setSandbox = (patch: Partial<BotConfig['sandbox']>) => update({ sandbox: { ...config.sandbox, ...patch } })

  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          onSaved(await call('bots:save', { ...(bot && { id: bot.id }), config }))
          setSaved(true)
        })
      }}
    >
      <Field label="Name">
        <input value={config.name} onChange={(event) => update({ name: event.target.value })} />
      </Field>
      <Field label="Instructions" hint="Standing guidance for every run. You give the specific task when you start one.">
        <textarea rows={7} value={config.instructions} onChange={(event) => update({ instructions: event.target.value })} />
      </Field>
      <div className="row">
        <Field label="Provider">
          <select
            value={config.model.providerId}
            onChange={(event) => {
              setModels([])
              setModel({ providerId: event.target.value })
            }}
          >
            <option value="">Choose…</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Model" hint={models.length > 0 ? `${models.length} models available` : 'Must support tool calling'}>
          <input list="models" value={config.model.modelId} onChange={(event) => setModel({ modelId: event.target.value })} />
          <datalist id="models">
            {models.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </Field>
        <button
          type="button"
          disabled={busy || !config.model.providerId}
          onClick={() => void act(async () => setModels(await call('providers:models', config.model.providerId)))}
        >
          Load models
        </button>
      </div>
      <fieldset>
        <legend>Computer</legend>
        <div className="row">
          <NumberField label="Memory (MB)" value={config.sandbox.memoryMb} step={256} onChange={(memoryMb) => setSandbox({ memoryMb })} />
          <NumberField label="CPUs" value={config.sandbox.cpus} step={0.25} onChange={(cpus) => setSandbox({ cpus })} />
        </div>
      </fieldset>
      <fieldset>
        <legend>Limits per run</legend>
        <div className="row">
          <NumberField label="Steps" value={config.limits.maxTurns} step={1} onChange={(maxTurns) => setLimit({ maxTurns })} />
          <NumberField label="Tokens" value={config.limits.maxTokens} step={1000} onChange={(maxTokens) => setLimit({ maxTokens })} />
          <NumberField label="Minutes" value={config.limits.maxMinutes} step={1} onChange={(maxMinutes) => setLimit({ maxMinutes })} />
        </div>
      </fieldset>
      <ErrorNote message={error} />
      <div className="actions">
        <button className="primary" disabled={busy}>
          {bot ? 'Save changes' : 'Create bot'}
        </button>
        {saved && <span className="hint">Saved</span>}
        {bot && (
          <>
            <span className="spacer" />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (confirm('Delete every file on this bot’s computer? This cannot be undone.')) {
                  void act(async () => void (await call('bots:resetComputer', bot.id)))
                }
              }}
            >
              Reset computer
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => {
                if (confirm(`Delete ${bot.config.name} and all files on its computer? Its run history is kept.`)) {
                  void act(async () => {
                    await call('bots:delete', bot.id)
                    onDeleted()
                  })
                }
              }}
            >
              Delete bot
            </button>
          </>
        )}
      </div>
    </form>
  )
}

function NumberField(props: { label: string; value: number; step: number; onChange: (value: number) => void }) {
  return (
    <Field label={props.label}>
      <input
        type="number"
        step={props.step}
        value={Number.isNaN(props.value) ? '' : props.value}
        onChange={(event) => props.onChange(event.target.valueAsNumber)}
      />
    </Field>
  )
}

export function RunList({ runs, onOpen }: { runs: Run[]; onOpen: (run: Run) => void }) {
  if (runs.length === 0) return <p className="empty">Runs from all bots appear here.</p>
  return (
    <ul className="list">
      {runs.map((run) => (
        <li key={run.id}>
          <button onClick={() => onOpen(run)}>
            <StatusBadge status={run.status} />
            <strong>{run.botName}</strong>
            <span className="clip">{run.task}</span>
            <time className="hint">{new Date(run.startedAt).toLocaleString()}</time>
          </button>
        </li>
      ))}
    </ul>
  )
}
