import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { defaultBot, type Bot, type BotConfig } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import { MAX_UPLOAD_BYTES } from '../shared/ipc.ts'
import type { McpServer } from '../shared/mcp.ts'
import type { Approval } from '../shared/policy.ts'
import type { Provider } from '../shared/provider.ts'
import type { Secret } from '../shared/secret.ts'
import { withFiles } from '../shared/report.ts'
import { call } from './api.ts'
import { BotForm } from './BotForm.tsx'
import { MemoryView } from './MemoryView.tsx'
import { Canvas } from './Canvas.tsx'
import { Icon } from './Icon.tsx'
import { RunView } from './RunView.tsx'
import { ErrorNote, StatusBadge, useAction } from './ui.tsx'
import { ImportReview, YamlEditor } from './YamlEditor.tsx'

export type ImportedBot = { config: BotConfig; missingProvider: string | null }

type Props = {
  bot: Bot | null
  bots: Bot[]
  imported: ImportedBot | null
  providers: Provider[]
  secrets: Secret[]
  servers: McpServer[]
  approvals: Approval[]
  runs: Run[]
  ready: boolean
  onSaved: (bot: Bot) => void
  onDeleted: () => void
  /** Whether leaving now would lose edits. */
  onDirty: (dirty: boolean) => void
}

type EditorProps = Pick<Props, 'bot' | 'bots' | 'providers' | 'secrets' | 'servers' | 'imported' | 'onSaved' | 'onDeleted'> & {
  tab: Exclude<Tab, 'run' | 'memory'>
  draft: BotConfig
  onDraft: Dispatch<SetStateAction<BotConfig>>
  onValid: (valid: boolean) => void
  dirty: boolean
  onDiscard: () => void
}

const TAB_LABELS: Record<Tab, string> = { run: 'Run', settings: 'Settings', steps: 'Steps', yaml: 'YAML', memory: 'Memory' }

/** The form, the canvas, and the YAML all edit one draft, so switching between them loses nothing. */
export function BotView({ bot, bots, imported, providers, secrets, servers, approvals, runs, ready, onSaved, onDeleted, onDirty }: Props) {
  const [tab, setTab] = useState<Tab>(bot ? 'run' : 'settings')
  const [original, setOriginal] = useState(() => bot?.config ?? imported?.config ?? defaultBot(providers[0]?.id))
  const [draft, setDraft] = useState(original)
  const [version, setVersion] = useState(0)
  const dirty = JSON.stringify(draft) !== JSON.stringify(original)
  useEffect(() => {
    onDirty(dirty || (imported !== null && !bot))
    return () => onDirty(false)
  }, [dirty])
  const [valid, setValid] = useState(true)
  const [isStale, setStale] = useState(false)
  // Another program, or renaming a bot this one hands off to, can change it while it is open here.
  useEffect(() => {
    if (!bot || JSON.stringify(bot.config) === JSON.stringify(original)) return setStale(false)
    if (dirty) return setStale(true)
    setOriginal(bot.config)
    setDraft(bot.config)
    setVersion((count) => count + 1)
  }, [bot])
  const tabs: Tab[] = [...(bot ? (['run'] as const) : []), 'settings', ...(draft.kind === 'workflow' ? (['steps'] as const) : []), 'yaml', ...(bot ? (['memory'] as const) : [])]
  return (
    <>
      <header className="page-head">
        <h1>{bot?.config.name ?? (imported ? 'Import bot' : 'New bot')}</h1>
        <nav className="tabs">
          {tabs.map((name) => (
            <button key={name} aria-pressed={tab === name} disabled={!valid && tab !== name} onClick={() => setTab(name)}>
              {TAB_LABELS[name]}
              {dirty && bot && tab !== name && name === 'settings' && <span className="dot dot-waiting" title="Unsaved changes" />}
            </button>
          ))}
        </nav>
      </header>
      {isStale && dirty && <p className="warn">This bot was changed somewhere else. Saving replaces that change; discarding shows it.</p>}
      {bot && tab === 'run' && <RunTab bot={bot} runs={runs} approvals={approvals} ready={ready} />}
      {bot && tab === 'memory' && <MemoryView botId={bot.id} />}
      {tab !== 'run' && tab !== 'memory' && (
        <EditorTabs
          key={version}
          {...{ tab, draft, bot, bots, providers, secrets, servers, imported, dirty }}
          onDeleted={() => {
            onDirty(false)
            onDeleted()
          }}
          onSaved={(next) => {
            setOriginal(next.config)
            setStale(false)
            setDraft(next.config)
            onDirty(false)
            onSaved(next)
          }}
          onDiscard={() => {
            setOriginal(bot?.config ?? original)
            setDraft(bot?.config ?? original)
            setStale(false)
            setValid(true)
            setVersion((count) => count + 1)
          }}
          onDraft={setDraft}
          onValid={setValid}
        />
      )}
    </>
  )
}

function RunTab({ bot, runs, approvals, ready }: { bot: Bot; runs: Run[]; approvals: Approval[]; ready: boolean }) {
  const [task, setTask] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const { busy, error, run: act } = useAction()
  const selected = runs.find((run) => run.id === selectedId) ?? runs[0]
  const running = runs.some((run) => run.status === 'running')
  const waiting = runs.some((run) => run.status === 'waiting')
  const needsUser = approvals.some(({ runId }) => runs.some(({ id }) => id === runId))
  const isWorkflow = bot.config.kind === 'workflow'

  const start = () =>
    act(async () => {
      const run = await call('runs:start', { botId: bot.id, task: withFiles(task, files) })
      setSelectedId(run.id)
      setTask('')
      setFiles([])
    })
  const attach = (chosen: File[]) =>
    act(async () => {
      for (const file of chosen) {
        if (file.size > MAX_UPLOAD_BYTES) throw new Error(`${file.name} is larger than 200 MB`)
        const path = await call('files:upload', { botId: bot.id, name: file.name, data: new Uint8Array(await file.arrayBuffer()) })
        setFiles((current) => [...current.filter((other) => other !== path), path])
      }
    })

  return (
    <div className="run-tab">
      <form
        className="composer"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault()
          if (ready) void attach([...event.dataTransfer.files])
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void start()
        }}
      >
        <textarea
          aria-label="Task"
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) event.currentTarget.form?.requestSubmit()
          }}
          placeholder={isWorkflow ? 'Input for the workflow, available to its steps as {{task}} (optional)' : `What should ${bot.config.name} do?`}
          rows={2}
          value={task}
          onChange={(event) => setTask(event.target.value)}
        />
        <div className="composer-actions">
        <label className="button" aria-disabled={busy || !ready}>
          Attach files
          <input
            type="file"
            multiple
            disabled={busy || !ready}
            onChange={(event) => {
              void attach([...(event.target.files ?? [])])
              event.target.value = ''
            }}
          />
        </label>
        <button
          type="button"
          disabled={busy || running || waiting || !ready}
          title="Use this bot’s computer yourself"
          onClick={() => void act(async () => setSelectedId((await call('computer:open', bot.id)).id))}
        >
          <Icon name="computer" /> Open computer
        </button>
        <span className="spacer" />
        <span className="hint">Ctrl+Enter</span>
        <button className="primary" disabled={busy || running || waiting || !ready || (!isWorkflow && !task.trim())}>
          {running ? 'Running…' : waiting ? (needsUser ? 'Waiting for you' : 'Waiting…') : 'Start run'}
        </button>
        </div>
      </form>
      {files.length > 0 && (
        <p className="hint">
          Attached: {files.map((path) => path.split('/').at(-1)).join(', ')}{' '}
          <button type="button" className="link" onClick={() => setFiles([])}>
            Clear
          </button>
        </p>
      )}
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
        <RunView key={selected.id} run={selected} approvals={approvals} onRepeat={setTask} />
      ) : (
        <p className="empty">No runs yet. Describe a task above and the bot will work on it in its own computer.</p>
      )}
    </div>
  )
}

type Tab = 'run' | 'settings' | 'steps' | 'yaml' | 'memory'

function EditorTabs({ tab, draft, onDraft, dirty, onDiscard, bot, bots, providers, secrets, servers, imported, onSaved, onDeleted, onValid }: EditorProps) {
  const [saved, setSaved] = useState(false)
  const [valid, setValid] = useState(true)
  const { busy, error, run: act } = useAction()
  const botNames = bots.filter(({ id }) => id !== bot?.id).map(({ config }) => config.name)
  const change: typeof onDraft = (config) => {
    setSaved(false)
    onDraft(config)
  }
  return (
    <form
      className={tab === 'settings' ? 'form' : 'form form-wide'}
      onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          onSaved(await call('bots:save', { ...(bot && { id: bot.id }), config: draft }))
          setSaved(true)
        })
      }}
    >
      {imported && !bot && (
        <ImportReview config={draft} missingProvider={imported.missingProvider} secretNames={secrets.map(({ name }) => name)} botNames={botNames} serverNames={servers.map(({ name }) => name)} />
      )}
      {tab === 'settings' && <BotForm config={draft} providers={providers} secrets={secrets} servers={servers} onChange={change} />}
      {tab === 'steps' && (
        <Canvas
          workflow={draft.workflow ?? { steps: [], edges: [] }}
          secrets={draft.secrets}
          servers={servers}
          connections={draft.connections}
          botNames={botNames}
          providers={providers}
          onChange={(edit) => change((current) => ({ ...current, workflow: edit(current.workflow ?? { steps: [], edges: [] }) }))}
        />
      )}
      {tab === 'yaml' && (
        <YamlEditor
          config={draft}
          providers={providers}
          onChange={change}
          onValid={(ok) => {
            setValid(ok)
            onValid(ok)
          }}
        />
      )}
      <ErrorNote message={error} />
      <div className="actions save-bar">
        <button className="primary" disabled={busy || !valid}>
          {bot ? 'Save changes' : 'Create bot'}
        </button>
        {saved && !dirty && <span className="hint">Saved</span>}
        {dirty && bot && (
          <>
            <span className="warn">Unsaved changes</span>
            <button type="button" className="quiet" onClick={onDiscard}>
              Discard
            </button>
          </>
        )}
        {bot && tab === 'settings' && (
          <>
            <span className="spacer" />
            <button
              type="button"
              className="quiet"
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
              className="danger quiet"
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
