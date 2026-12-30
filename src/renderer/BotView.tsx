import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { defaultBot, handoffGroup, type Bot, type BotConfig } from '../shared/bot.ts'
import type { Run } from '../shared/events.ts'
import { MAX_UPLOAD_BYTES, type RunQuery } from '../shared/ipc.ts'
import { isOpen } from '../shared/ideas.ts'
import type { McpServer } from '../shared/mcp.ts'
import type { Approval } from '../shared/policy.ts'
import type { Provider } from '../shared/provider.ts'
import type { Secret } from '../shared/secret.ts'
import { withFiles } from '../shared/report.ts'
import { describeVerdict } from '../shared/test.ts'
import type { Workspace } from '../shared/workspace.ts'
import { call } from './api.ts'
import { BotForm } from './BotForm.tsx'
import { HistoryTab } from './HistoryTab.tsx'
import { ImprovementsTab, type IdeaDrafts } from './ImprovementsTab.tsx'
import { MemoryView } from './MemoryView.tsx'
import { Canvas } from './Canvas.tsx'
import { Icon } from './Icon.tsx'
import { RunView } from './RunView.tsx'
import { ErrorNote, StatusBadge, useAction } from './ui.tsx'
import { useIdeas } from './useIdeas.ts'
import { useRunPages } from './useRunPages.ts'
import { newTest, TestsTab } from './TestsTab.tsx'
import { ImportReview, YamlEditor } from './YamlEditor.tsx'

export type ImportedBot = { config: BotConfig; missingProvider: string | null }

type Props = {
  bot: Bot | null
  workspace: Workspace
  workspaces: Workspace[]
  bots: Bot[]
  imported: ImportedBot | null
  /** One to show. Each time it is another object, its tab opens. */
  idea: { id: string } | null
  providers: Provider[]
  secrets: Secret[]
  servers: McpServer[]
  approvals: Approval[]
  runs: Run[]
  ready: boolean
  loadRuns: (query: RunQuery) => Promise<Run[]>
  /** The bot was paused or resumed. */
  onChanged: () => void
  onCopied: (copy: Bot) => void
  onSaved: (bot: Bot) => void
  onDeleted: () => void
  /** Whether leaving now would lose edits. */
  onDirty: (dirty: boolean) => void
}

type EditorProps = Pick<Props, 'bot' | 'workspace' | 'workspaces' | 'bots' | 'providers' | 'secrets' | 'servers' | 'imported' | 'runs' | 'onSaved' | 'onDeleted' | 'onCopied'> & {
  onOpenRun: (runId: string) => void
  tab: Exclude<Tab, 'run' | 'improvements' | 'memory' | 'history'>
  draft: BotConfig
  onDraft: Dispatch<SetStateAction<BotConfig>>
  onValid: (valid: boolean) => void
  dirty: boolean
  onDiscard: () => void
}

const TAB_LABELS: Record<Tab, string> = { run: 'Run', settings: 'Settings', steps: 'Steps', yaml: 'YAML', tests: 'Tests', improvements: 'Improvements', memory: 'Memory', history: 'History' }

/** The form, the canvas, and the YAML all edit one draft, so switching between them loses nothing. */
export function BotView({ bot, workspace, workspaces, bots, imported, idea, providers, secrets, servers, approvals, runs, ready, loadRuns, onChanged, onCopied, onSaved, onDeleted, onDirty }: Props) {
  const [tab, setTab] = useState<Tab>(!bot ? 'settings' : idea ? 'improvements' : 'run')
  const [original, setOriginal] = useState(() => bot?.config ?? imported?.config ?? defaultBot(providers[0]?.id))
  const [draft, setDraft] = useState(original)
  const [version, setVersion] = useState(0)
  const [shownRun, setShownRun] = useState<string | null>(null)
  const dirty = JSON.stringify(draft) !== JSON.stringify(original)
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
  const { loaded: improvements, error: ideasError, reload: reloadIdeas } = useIdeas(bot)
  const proposed = improvements?.ideas.filter(({ status }) => status === 'proposed').length ?? 0
  const [ideaDrafts, setIdeaDrafts] = useState<IdeaDrafts>({})
  const editsIdea = improvements?.ideas.some((other) => isOpen(other) && ideaDrafts[other.id]?.text !== undefined) ?? false
  // Saving the settings takes a moment, in which the user can edit an idea.
  const editsIdeaNow = useRef(editsIdea)
  editsIdeaNow.current = editsIdea
  const unsaved = dirty || editsIdea || (imported !== null && !bot)
  useEffect(() => {
    onDirty(unsaved)
    return () => onDirty(false)
  }, [unsaved])
  const [wantedIdea, setWantedIdea] = useState<string | null>(null)
  useEffect(() => {
    // Leaving the YAML tab would lose text that is not valid yet.
    if (!idea || !valid) return
    setTab('improvements')
    setWantedIdea(idea.id)
  }, [idea])
  const tabs: Tab[] = [...(bot ? (['run'] as const) : []), 'settings', ...(draft.kind === 'workflow' ? (['steps'] as const) : []), 'yaml', 'tests', ...(bot ? (['improvements', 'memory', 'history'] as const) : [])]
  return (
    <>
      <header className="page-head">
        <h1>{bot?.config.name ?? (imported ? 'Import bot' : 'New bot')}</h1>
        <nav className="tabs">
          {tabs.map((name) => (
            <button
              key={name} aria-pressed={tab === name} disabled={!valid && tab !== name}
              aria-label={name === 'improvements' && proposed > 0 ? `${TAB_LABELS[name]}, ${proposed} to decide` : undefined}
              onClick={() => setTab(name)}
            >
              {TAB_LABELS[name]}
              {dirty && bot && tab !== name && name === 'settings' && <span className="dot dot-waiting" title="Unsaved changes" />}
              {name === 'improvements' && proposed > 0 && <span className="count">{proposed}</span>}
            </button>
          ))}
        </nav>
      </header>
      {bot && (bot.config.schedule || bot.config.trigger || bot.paused) && <PauseBar bot={bot} isWorkspacePaused={workspace.schedulesPaused} onChanged={onChanged} />}
      {isStale && dirty && <p className="warn">This bot was changed somewhere else. Saving replaces that change; discarding shows it.</p>}
      {bot && tab === 'run' && (
        <RunTab
          bot={bot} runs={runs} approvals={approvals} ready={ready} shown={shownRun} loadRuns={loadRuns}
          onTest={(task) => {
            setDraft((current) => ({ ...current, tests: [...current.tests, newTest(current.tests, task)] }))
            setTab('tests')
          }}
        />
      )}
      {bot && tab === 'memory' && <MemoryView botId={bot.id} />}
      {bot && tab === 'history' && <HistoryTab bot={bot} providers={providers} dirty={dirty} />}
      {bot && tab === 'improvements' && (
        <ImprovementsTab
          loaded={improvements} loadError={ideasError} providers={providers} dirty={dirty} wanted={wantedIdea} drafts={ideaDrafts} onDrafts={setIdeaDrafts}
          onShown={() => setWantedIdea(null)} onReload={reloadIdeas} onOpenSettings={() => setTab('settings')}
        />
      )}
      {tab !== 'run' && tab !== 'improvements' && tab !== 'memory' && tab !== 'history' && (
        <EditorTabs
          key={version}
          {...{ tab, draft, bot, workspace, workspaces, bots, providers, secrets, servers, imported, dirty, runs, onCopied }}
          onOpenRun={(runId) => {
            setShownRun(runId)
            setTab('run')
          }}
          onDeleted={() => {
            onDirty(false)
            onDeleted()
          }}
          onSaved={(next) => {
            setOriginal(next.config)
            setStale(false)
            setDraft(next.config)
            onDirty(editsIdeaNow.current)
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

const OLDER = '(older)'

type RunTabProps = { bot: Bot; runs: Run[]; approvals: Approval[]; ready: boolean; shown: string | null; onTest: (task: string) => void; loadRuns: Props['loadRuns'] }

/** Whether the bot starts by itself. Works right away, unlike the settings. */
function PauseBar({ bot, isWorkspacePaused, onChanged }: { bot: Bot; isWorkspacePaused: boolean; onChanged: () => void }) {
  const { busy, error, run: act } = useAction()
  const { paused } = bot
  const starts = bot.config.schedule && bot.config.trigger ? 'schedule and trigger' : bot.config.trigger ? 'trigger' : 'schedule'
  return (
    <div className="pause-bar">
      <span className={paused || isWorkspacePaused ? 'warn' : 'hint'}>
        {paused ? 'Paused. It does not start by itself, but you can start it.' : isWorkspacePaused ? 'Its workspace is paused, so it does not start by itself.' : `Starts by itself, by its ${starts}.`}
      </span>
      <button
        type="button"
        disabled={busy}
        title={paused ? 'What came while it was paused is not made up for' : `Keeps the ${starts}. A run that is going on is not stopped`}
        onClick={() =>
          void act(async () => {
            await call('bots:pause', { id: bot.id, paused: !paused })
            onChanged()
          })
        }
      >
        {paused ? 'Resume bot' : 'Pause bot'}
      </button>
      <ErrorNote message={error} />
    </div>
  )
}

function RunTab({ bot, runs, approvals, ready, shown, onTest, loadRuns }: RunTabProps) {
  const [task, setTask] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [selectedId, setSelectedId] = useState(shown)
  const { busy, error, run: act } = useAction()
  const { hasMore, isLoaded, loadOlder } = useRunPages({ botId: bot.id }, loadRuns)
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
        <select aria-label="Show run" value={selected?.id} onChange={(event) => (event.target.value === OLDER ? void act(loadOlder) : setSelectedId(event.target.value))}>
          {runs.filter((run) => isLoaded(run) || run.id === selected?.id).map((run) => (
            <option key={run.id} value={run.id}>
              {new Date(run.startedAt).toLocaleString()}: {describeVerdict(run) ?? run.task.slice(0, 80)}
            </option>
          ))}
          {hasMore && <option value={OLDER}>Load older runs…</option>}
        </select>
      )}
      {selected ? (
        <RunView key={selected.id} run={selected} approvals={approvals} onRepeat={setTask} onTest={onTest} onFollow={setSelectedId} />
      ) : (
        <p className="empty">No runs yet. Describe a task above and the bot will work on it in its own computer.</p>
      )}
    </div>
  )
}

type Tab = 'run' | 'settings' | 'steps' | 'yaml' | 'tests' | 'improvements' | 'memory' | 'history'

function EditorTabs({ tab, draft, onDraft, dirty, onDiscard, bot, workspace, workspaces, bots, providers, secrets, servers, imported, runs, onOpenRun, onSaved, onDeleted, onCopied, onValid }: EditorProps) {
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
          onSaved(await call('bots:save', { ...(bot ? { id: bot.id } : { workspaceId: workspace.id }), config: draft }))
          setSaved(true)
        })
      }}
    >
      {imported && !bot && (
        <ImportReview config={draft} missingProvider={imported.missingProvider} secretNames={secrets.map(({ name }) => name)} botNames={botNames} serverNames={servers.map(({ name }) => name)} />
      )}
      {tab === 'settings' && <BotForm saved={bot} config={draft} providers={providers} secrets={secrets} servers={servers} onChange={change} onFiles={(edit) => change((current) => ({ ...current, files: edit(current.files) }))} />}
      {tab === 'steps' && (
        <Canvas
          config={draft}
          bot={bot}
          servers={servers}
          onOpenRun={onOpenRun}
          botNames={botNames}
          providers={providers}
          onChange={(edit) => change((current) => ({ ...current, workflow: edit(current.workflow ?? { steps: [], edges: [] }) }))}
        />
      )}
      {tab === 'tests' && <TestsTab config={draft} bot={bot} runs={runs} dirty={dirty} onChange={(tests) => change((current) => ({ ...current, tests }))} onOpenRun={onOpenRun} />}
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
              disabled={busy || dirty}
              title="Makes another bot with these settings, and an empty computer and memory"
              onClick={() => void act(async () => onCopied(await call('bots:duplicate', bot.id)))}
            >
              Duplicate
            </button>
            {workspaces.length > 1 && (
              <select
                className="move"
                aria-label="Move to another workspace"
                value=""
                disabled={busy || dirty}
                onChange={(event) => {
                  const target = workspaces.find(({ id }) => id === event.target.value)
                  const names = handoffGroup(bot, bots).map(({ config }) => config.name)
                  if (!target || !confirm(`Move ${names.join(', ')} to ${target.name}?${names.length > 1 ? ' Bots that hand work to each other move together.' : ''}`)) return
                  void act(async () => {
                    await call('bots:move', { id: bot.id, workspaceId: target.id })
                    onDeleted()
                  })
                }}
              >
                <option value="">Move to…</option>
                {workspaces.filter(({ id }) => id !== workspace.id).map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            )}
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
                if (confirm(`Delete ${bot.config.name} and all files on its computer${workspace.folder ? ', and its file in the workspace’s folder' : ''}? Its run history is kept.`)) {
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
            {run.test !== null && <span className="hint">{describeVerdict(run)}</span>}
            <span className="clip">{run.task}</span>
            <time className="hint">{new Date(run.startedAt).toLocaleString()}</time>
          </button>
        </li>
      ))}
    </ul>
  )
}
