import { useCallback, useEffect, useRef, useState } from 'react'
import type { Bot } from '../shared/bot.ts'
import type { Run, VerifyResult } from '../shared/events.ts'
import type { RunQuery, SystemStatus } from '../shared/ipc.ts'
import logo from '../../resources/icon.svg'
import type { McpServer } from '../shared/mcp.ts'
import type { Approval } from '../shared/policy.ts'
import type { Provider } from '../shared/provider.ts'
import { fromYaml } from '../shared/document.ts'
import { describeTrigger } from '../shared/trigger.ts'
import { describeSchedule } from '../shared/schedule.ts'
import type { Secret } from '../shared/secret.ts'
import { needsUser, visibleIn, type FolderStatus, type Workspace } from '../shared/workspace.ts'
import { call, onDataChanged, onRunUpdate } from './api.ts'
import { BuildView } from './BuildView.tsx'
import { BotView, RunList, type ImportedBot } from './BotView.tsx'
import { ConnectionsView } from './ConnectionsView.tsx'
import { HelpView } from './HelpView.tsx'
import { Icon } from './Icon.tsx'
import { OverviewView } from './OverviewView.tsx'
import { PreferencesView } from './PreferencesView.tsx'
import { ProvidersView } from './ProvidersView.tsx'
import { RunView } from './RunView.tsx'
import { SpendingView } from './SpendingView.tsx'
import { SecretsView } from './SecretsView.tsx'
import { WorkspaceView } from './WorkspaceView.tsx'
import { useRunPages } from './useRunPages.ts'
import { ErrorNote, OpenRun, useAction } from './ui.tsx'

type View =
  | { page: 'overview' } | { page: 'bot'; id: string | null; imported?: ImportedBot; /** To show in its Improvements tab. */ idea?: { id: string } } | { page: 'build' } | { page: 'runs'; runId: string | null } | { page: 'providers' } | { page: 'secrets' } | { page: 'connections' } | { page: 'help' } | { page: 'preferences' } | { page: 'spending' } | { page: 'workspace'; id: string | null }

export function App() {
  const [allBots, setBots] = useState<Bot[]>([])
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [folders, setFolders] = useState<FolderStatus[]>([])
  const [chosen, setChosen] = useState(() => localStorage.getItem('workspace'))
  const workspace = workspaces.find(({ id }) => id === chosen) ?? workspaces[0]
  const bots = allBots.filter(({ workspaceId }) => workspaceId === workspace?.id)
  const [providers, setProviders] = useState<Provider[]>([])
  const [secrets, setSecrets] = useState<Secret[]>([])
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [status, setStatus] = useState<SystemStatus | null>(null)
  const [servers, setServers] = useState<McpServer[]>([])
  const [view, showView] = useState<View | null>(null)
  const dirty = useRef(false)
  const setView = (next: View) => {
    // The same bot stays open with its draft, and only shows another tab.
    if (view?.page === 'bot' && next.page === 'bot' && next.idea && next.id === view.id) {
      showView(next)
      return true
    }
    if (dirty.current && !confirm('Leave without saving your changes?')) return false
    dirty.current = false
    showView(next)
    return true
  }
  const openWorkspace = (id: string, next?: View) => {
    if (!setView(next ?? { page: 'bot', id: allBots.find((bot) => bot.workspaceId === id)?.id ?? null })) return
    localStorage.setItem('workspace', id)
    setChosen(id)
  }
  const { error, run: act } = useAction()

  const refreshBots = useCallback(async () => setBots(await call('bots:list')), [])
  const refreshProviders = useCallback(async () => setProviders(await call('providers:list')), [])
  const refreshSecrets = useCallback(async () => setSecrets(await call('secrets:list')), [])
  const refreshServers = useCallback(async () => setServers(await call('mcp:list')), [])
  const refreshWorkspaces = useCallback(async () => {
    const [list, statuses] = await Promise.all([call('workspaces:list'), call('folders:status')])
    setWorkspaces(list)
    setFolders(statuses)
  }, [])
  /** Adds what it finds to the known runs. */
  const loadRuns = useCallback(async (query: RunQuery) => {
    const found = await call('runs:list', query)
    setRuns((current) => {
      // Updates can overtake an answer, so what is known already wins.
      const known = new Set(current.map(({ id }) => id))
      return [...current, ...found.filter(({ id }) => !known.has(id))].toSorted((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
    })
    return found
  }, [])
  const refreshStatus = useCallback(async () => setStatus(await call('system:status')), [])

  useEffect(() => {
    const unsubscribe = onRunUpdate((update) => {
      if (update.type === 'approval') {
        const { approval } = update
        setApprovals((current) => [...current.filter(({ id }) => id !== approval.id), ...(approval.status === 'pending' ? [approval] : [])])
      }
      if (update.type !== 'run') return
      setRuns((current) =>
        current.some((run) => run.id === update.run.id)
          ? current.map((run) => (run.id === update.run.id ? update.run : run))
          : [update.run, ...current],
      )
    })
    void act(async () => {
      const [botList, providerList, approvalList, workspaceList] = await Promise.all([
        call('bots:list'), call('providers:list'), call('approvals:pending'), call('workspaces:list'), loadRuns({}), loadRuns({ open: true }), refreshSecrets(), refreshServers(), refreshWorkspaces(),
      ])
      setApprovals(approvalList)
      setBots(botList)
      setProviders(providerList)
      setView(providerList.length === 0 ? { page: 'providers' } : { page: 'bot', id: botList.find(({ workspaceId }) => workspaceId === (workspaceList.find(({ id }) => id === chosen) ?? workspaceList[0])?.id)?.id ?? null })
      await refreshStatus()
    })
    return unsubscribe
  }, [])

  useEffect(
    () => onDataChanged(() => void act(async () => void (await Promise.all([refreshBots(), refreshProviders(), refreshSecrets(), refreshServers(), refreshWorkspaces()])))),
    [],
  )

  // A run can be older than those that were loaded, or belong to a handoff.
  const missingRun = view?.page === 'runs' && view.runId !== null && !runs.some(({ id }) => id === view.runId) ? view.runId : null
  useEffect(() => {
    if (missingRun !== null) void act(async () => void (await loadRuns({ id: missingRun })))
  }, [missingRun])

  const activeBot = view?.page === 'bot' ? (bots.find((bot) => bot.id === view.id) ?? null) : null
  const ready = status !== null && status.docker.ok && status.imageReady

  const isBusy = (id: string, state: Run['status']) => allBots.some((bot) => bot.workspaceId === id && runs.some((run) => run.botId === bot.id && run.status === state))
  const waitingIn = (id: string) => folders.find(({ workspaceId }) => workspaceId === id)?.files.filter(needsUser).length ?? 0
  const pending = workspace ? waitingIn(workspace.id) : 0
  const folderProblem = folders.find(({ workspaceId }) => workspaceId === workspace?.id)?.problem

  return (
    <OpenRun value={(runId) => setView({ page: 'runs', runId })}>
    <div className="app">
      <aside>
        <div className="brand">
          <img src={logo} alt="" />
          Mithril
        </div>
        <div className="workspaces">
          <select
            aria-label="Workspace"
            value={workspace?.id ?? ''}
            onChange={(event) => (event.target.value === NEW_WORKSPACE ? void setView({ page: 'workspace', id: null }) : openWorkspace(event.target.value))}
          >
            {workspaces.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
                {id !== workspace?.id && (isBusy(id, 'waiting') || waitingIn(id) > 0) ? ' (needs you)' : ''}
              </option>
            ))}
            <option value={NEW_WORKSPACE}>New workspace…</option>
          </select>
          <button aria-label="Manage workspace" title="Manage workspace" aria-current={view?.page === 'workspace' ? 'page' : undefined} onClick={() => workspace && setView({ page: 'workspace', id: workspace.id })}>
            <Icon name="settings" />
          </button>
          {workspaces.some(({ id }) => id !== workspace?.id && (isBusy(id, 'waiting') || waitingIn(id) > 0)) && <span className="dot dot-waiting" title="Another workspace needs you" />}
        </div>
        {workspace && (pending > 0 || folderProblem) && (
          <button className="side-notice" onClick={() => setView({ page: 'workspace', id: workspace.id })}>
            {folderProblem ? 'The folder has a problem' : `${pending} ${pending === 1 ? 'file needs' : 'files need'} you`}
          </button>
        )}
        <div className="side-head">
          <h2>Bots</h2>
          <span className="spacer" />
          <label className="button">
            Import
            <input
              type="file"
              accept=".yaml,.yml,.json"
              onChange={(event) => {
                const [file] = event.target.files ?? []
                event.target.value = ''
                if (file) void act(async () => void setView({ page: 'bot', id: null, imported: fromYaml(await file.text(), providers) }))
              }}
            />
          </label>
          <button aria-label="New bot" disabled={providers.length === 0} onClick={() => setView({ page: 'bot', id: null })}>
            New
          </button>
        </div>
        <nav>
          {bots.map((bot) => (
            <button
              key={bot.id}
              aria-current={view?.page === 'bot' && view.id === bot.id ? 'page' : undefined}
              onClick={() => setView({ page: 'bot', id: bot.id })}
            >
              <Icon name={bot.config.kind === 'agent' ? 'agent' : 'condition'} />
              <span className="clip">{bot.config.name}</span>
              {bot.config.trigger && (
                <span className={bot.paused ? 'side-icon is-paused' : 'side-icon'} title={bot.paused ? 'Paused' : `Starts when ${describeTrigger(bot.config.trigger)}`}>
                  <Icon name="mcp" />
                </span>
              )}
              {bot.config.schedule && (
                <span className={bot.paused ? 'side-icon is-paused' : 'side-icon'} title={bot.paused ? 'Paused' : `Runs ${describeSchedule(bot.config.schedule)}`}>
                  <Icon name="wait" />
                </span>
              )}
              {runs.some((run) => run.botId === bot.id && run.status === 'running') && <span className="dot" title="Running" />}
              {runs.some((run) => run.botId === bot.id && run.status === 'waiting') && <span className="dot dot-waiting" title="Waiting" />}
            </button>
          ))}
        </nav>
        <nav className="side-foot">
          <button disabled={providers.length === 0} aria-current={view?.page === 'overview' ? 'page' : undefined} onClick={() => setView({ page: 'overview' })}>
            <Icon name="overview" /> Overview
            {approvals.length > 0 && <span className="dot dot-waiting" title="Something needs you" />}
          </button>
          <button disabled={providers.length === 0} aria-current={view?.page === 'build' ? 'page' : undefined} onClick={() => setView({ page: 'build' })}>
            <Icon name="message" /> Build with chat
          </button>
          <button aria-current={view?.page === 'runs' ? 'page' : undefined} onClick={() => setView({ page: 'runs', runId: null })}>
            <Icon name="history" /> Run history
          </button>
          <button aria-current={view?.page === 'spending' ? 'page' : undefined} onClick={() => setView({ page: 'spending' })}>
            <Icon name="spending" /> Spending
          </button>
          <button aria-current={view?.page === 'connections' ? 'page' : undefined} onClick={() => setView({ page: 'connections' })}>
            <Icon name="mcp" /> Connections
          </button>
          <button aria-current={view?.page === 'secrets' ? 'page' : undefined} onClick={() => setView({ page: 'secrets' })}>
            <Icon name="secrets" /> Secrets
          </button>
          <button aria-current={view?.page === 'providers' ? 'page' : undefined} onClick={() => setView({ page: 'providers' })}>
            <Icon name="providers" /> Providers
          </button>
          <button aria-current={view?.page === 'preferences' ? 'page' : undefined} onClick={() => setView({ page: 'preferences' })}>
            <Icon name="settings" /> Preferences
          </button>
          <button aria-current={view?.page === 'help' ? 'page' : undefined} onClick={() => setView({ page: 'help' })}>
            <Icon name="help" /> Help
          </button>
        </nav>
      </aside>
      <main>
        <ErrorNote message={error} />
        {status && <SetupNotice status={status} onRefresh={refreshStatus} />}
        {view?.page === 'providers' && <ProvidersView providers={providers} onChanged={refreshProviders} />}
        {view?.page === 'help' && <HelpView />}
        {view?.page === 'overview' && <OverviewView bots={allBots} workspaces={workspaces} onOpenBot={({ id, workspaceId }, ideaId) => openWorkspace(workspaceId, { page: 'bot', id, ...(ideaId !== undefined && { idea: { id: ideaId } }) })} />}
        {view?.page === 'build' && workspace && (
          <BuildView
            key={workspace.id}
            workspace={workspace}
            bots={bots}
            providers={providers}
            onSaved={async () => void (await Promise.all([refreshBots(), refreshWorkspaces()]))}
            onOpenBot={(id) => setView({ page: 'bot', id })}
            onEdit={(imported) => setView({ page: 'bot', id: null, imported })}
          />
        )}
        {view?.page === 'spending' && <SpendingView />}
        {view?.page === 'preferences' && <PreferencesView />}
        {view?.page === 'secrets' && workspace && <SecretsView key={workspace.id} secrets={secrets} workspace={workspace} onChanged={refreshSecrets} />}
        {view?.page === 'connections' && workspace && <ConnectionsView key={workspace.id} servers={servers} workspace={workspace} onChanged={refreshServers} />}
        {view?.page === 'runs' && (
          <HistoryView runs={runs} approvals={approvals} runId={view.runId} loadRuns={loadRuns} onOpen={(runId) => setView({ page: 'runs', runId })} />
        )}
        {view?.page === 'workspace' && workspace && (
          <WorkspaceView
            key={view.id === null ? 'new' : JSON.stringify(workspaces.find(({ id }) => id === view.id))}
            workspace={workspaces.find(({ id }) => id === view.id) ?? null}
            status={folders.find(({ workspaceId }) => workspaceId === view.id) ?? null}
            canDelete={workspaces.length > 1}
            bots={bots}
            secrets={visibleIn(secrets, workspace.id)}
            servers={visibleIn(servers, workspace.id)}
            onChanged={async () => void (await Promise.all([refreshWorkspaces(), refreshBots()]))}
            onCreated={(id) => openWorkspace(id, { page: 'workspace', id })}
            onDeleted={() => {
              const next = workspaces.find(({ id }) => id !== view.id)
              if (next) openWorkspace(next.id)
            }}
          />
        )}
        {view?.page === 'bot' && workspace && (
          <BotView
            key={view.id ?? `${workspace.id} ${view.imported ? `import ${importCount(view.imported)}` : 'new'}`}
            workspace={workspace}
            workspaces={workspaces}
            bot={activeBot}
            bots={bots}
            imported={view.imported ?? null}
            idea={view.idea ?? null}
            providers={providers}
            secrets={visibleIn(secrets, workspace.id)}
            servers={visibleIn(servers, workspace.id)}
            onDirty={(value) => (dirty.current = value)}
            approvals={approvals}
            runs={runs.filter((run) => run.botId === view.id)}
            ready={ready}
            loadRuns={loadRuns}
            onChanged={() => void refreshBots()}
            onCopied={(copy) => {
              setBots((current) => [...current.filter(({ id }) => id !== copy.id), copy])
              setView({ page: 'bot', id: copy.id })
            }}
            onSaved={(bot) => {
              void refreshBots()
              if (!view.id) {
                setBots((current) => [...current, bot])
                setView({ page: 'bot', id: bot.id })
              }
            }}
            onDeleted={() => {
              setView({ page: 'bot', id: null })
              void refreshBots()
              void refreshWorkspaces()
            }}
          />
        )}
      </main>
    </div>
    </OpenRun>
  )
}

const NEW_WORKSPACE = '(new)'

const imports = new WeakMap<ImportedBot, number>()
let importsSeen = 0

/** Tells one import from the next, so that importing again starts a fresh draft. */
function importCount(imported: ImportedBot): number {
  const known = imports.get(imported) ?? ++importsSeen
  imports.set(imported, known)
  return known
}

function SetupNotice({ status, onRefresh }: { status: SystemStatus; onRefresh: () => Promise<void> }) {
  const { busy, error, run } = useAction()
  if (status.docker.ok && status.imageReady && status.vault.ok) return null
  return (
    <div className="notice">
      {!status.docker.ok && <p>{status.docker.error} Bots need Docker to run.</p>}
      {status.docker.ok && !status.imageReady && (
        <p>
          The bots’ computer image has not been built yet.{' '}
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await call('system:buildImage')
                await onRefresh()
              })
            }
          >
            {busy ? 'Building… this can take a few minutes' : 'Build it'}
          </button>
        </p>
      )}
      {!status.vault.ok && <p>{status.vault.error}</p>}
      <ErrorNote message={error} />
      {!status.docker.ok && (
        <button disabled={busy} onClick={() => void run(onRefresh)}>
          Check again
        </button>
      )}
    </div>
  )
}

function HistoryView({ runs, approvals, runId, loadRuns, onOpen }: { runs: Run[]; approvals: Approval[]; runId: string | null; loadRuns: (query: RunQuery) => Promise<Run[]>; onOpen: (id: string | null) => void }) {
  const [result, setResult] = useState<VerifyResult | null>(null)
  const [search, setSearch] = useState('')
  const { hasMore, isLoaded, loadOlder } = useRunPages({ search: search.trim() }, loadRuns)
  const found = runs.filter((run) => isLoaded(run) && `${run.botName} ${run.task}`.toLowerCase().includes(search.trim().toLowerCase()))
  const { busy, error, run: act } = useAction()
  const selected = runs.find((run) => run.id === runId)
  if (selected) {
    return (
      <>
        <header className="page-head">
          <h1>{selected.botName}</h1>
          <button onClick={() => onOpen(null)}>All runs</button>
        </header>
        <RunView key={selected.id} run={selected} approvals={approvals} />
      </>
    )
  }
  return (
    <>
      <header className="page-head">
        <h1>Run history</h1>
        <button disabled={busy} onClick={() => void act(async () => setResult(await call('audit:verify')))}>
          Verify log
        </button>
      </header>
      <ErrorNote message={error} />
      {result && (
        <p className={result.ok ? 'ok' : 'error'} role="status">
          {result.ok ? `All ${result.count} log entries are intact.` : `Entry ${result.seq}: ${result.problem}.`}
        </p>
      )}
      {runs.length > 0 && <input type="search" aria-label="Search runs" placeholder="Search by bot or task" value={search} onChange={(event) => setSearch(event.target.value)} />}
      {runs.length > 0 && found.length === 0 && <p className="empty">No runs match.</p>}
      {(runs.length === 0 || found.length > 0) && <RunList runs={found} onOpen={(run) => onOpen(run.id)} />}
      {hasMore && (
        <div className="actions">
          <button disabled={busy} onClick={() => void act(loadOlder)}>
            Show older runs
          </button>
        </div>
      )}
    </>
  )
}
