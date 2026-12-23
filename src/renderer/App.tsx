import { useCallback, useEffect, useRef, useState } from 'react'
import type { Bot } from '../shared/bot.ts'
import type { Run, VerifyResult } from '../shared/events.ts'
import type { SystemStatus } from '../shared/ipc.ts'
import logo from '../../resources/icon.svg'
import type { McpServer } from '../shared/mcp.ts'
import type { Approval } from '../shared/policy.ts'
import type { Provider } from '../shared/provider.ts'
import { fromYaml } from '../shared/document.ts'
import { describeSchedule } from '../shared/schedule.ts'
import type { Secret } from '../shared/secret.ts'
import { call, onDataChanged, onRunUpdate } from './api.ts'
import { BotView, RunList, type ImportedBot } from './BotView.tsx'
import { ConnectionsView } from './ConnectionsView.tsx'
import { HelpView } from './HelpView.tsx'
import { Icon } from './Icon.tsx'
import { ProvidersView } from './ProvidersView.tsx'
import { RunView } from './RunView.tsx'
import { SecretsView } from './SecretsView.tsx'
import { ErrorNote, OpenRun, useAction } from './ui.tsx'

type View =
  | { page: 'bot'; id: string | null; imported?: ImportedBot } | { page: 'runs'; runId: string | null } | { page: 'providers' } | { page: 'secrets' } | { page: 'connections' } | { page: 'help' }

export function App() {
  const [bots, setBots] = useState<Bot[]>([])
  const [providers, setProviders] = useState<Provider[]>([])
  const [secrets, setSecrets] = useState<Secret[]>([])
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [status, setStatus] = useState<SystemStatus | null>(null)
  const [servers, setServers] = useState<McpServer[]>([])
  const [view, showView] = useState<View | null>(null)
  const dirty = useRef(false)
  const setView = (next: View) => {
    if (dirty.current && !confirm('Leave without saving your changes?')) return
    dirty.current = false
    showView(next)
  }
  const { error, run: act } = useAction()

  const refreshBots = useCallback(async () => setBots(await call('bots:list')), [])
  const refreshProviders = useCallback(async () => setProviders(await call('providers:list')), [])
  const refreshSecrets = useCallback(async () => setSecrets(await call('secrets:list')), [])
  const refreshServers = useCallback(async () => setServers(await call('mcp:list')), [])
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
      const [botList, providerList, runList, approvalList] = await Promise.all([
        call('bots:list'), call('providers:list'), call('runs:list'), call('approvals:pending'), refreshSecrets(), refreshServers(),
      ])
      setApprovals(approvalList)
      setBots(botList)
      setProviders(providerList)
      setRuns(runList)
      setView(providerList.length === 0 ? { page: 'providers' } : { page: 'bot', id: botList[0]?.id ?? null })
      await refreshStatus()
    })
    return unsubscribe
  }, [])

  useEffect(
    () => onDataChanged(() => void act(async () => void (await Promise.all([refreshBots(), refreshProviders(), refreshSecrets(), refreshServers()])))),
    [],
  )

  const activeBot = view?.page === 'bot' ? (bots.find((bot) => bot.id === view.id) ?? null) : null
  const ready = status !== null && status.docker.ok && status.imageReady

  return (
    <OpenRun value={(runId) => setView({ page: 'runs', runId })}>
    <div className="app">
      <aside>
        <div className="brand">
          <img src={logo} alt="" />
          Mithril
        </div>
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
                if (file) void act(async () => setView({ page: 'bot', id: null, imported: fromYaml(await file.text(), providers) }))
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
              {bot.config.schedule && (
                <span className="side-icon" title={`Runs ${describeSchedule(bot.config.schedule)}`}>
                  <Icon name="wait" />
                </span>
              )}
              {runs.some((run) => run.botId === bot.id && run.status === 'running') && <span className="dot" title="Running" />}
              {runs.some((run) => run.botId === bot.id && run.status === 'waiting') && <span className="dot dot-waiting" title="Waiting" />}
            </button>
          ))}
        </nav>
        <nav className="side-foot">
          <button aria-current={view?.page === 'runs' ? 'page' : undefined} onClick={() => setView({ page: 'runs', runId: null })}>
            <Icon name="history" /> Run history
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
        {view?.page === 'secrets' && <SecretsView secrets={secrets} onChanged={refreshSecrets} />}
        {view?.page === 'connections' && <ConnectionsView servers={servers} onChanged={refreshServers} />}
        {view?.page === 'runs' && (
          <HistoryView runs={runs} approvals={approvals} runId={view.runId} onOpen={(runId) => setView({ page: 'runs', runId })} />
        )}
        {view?.page === 'bot' && (
          <BotView
            key={view.id ?? (view.imported ? `import ${importCount(view.imported)}` : 'new')}
            bot={activeBot}
            bots={bots}
            imported={view.imported ?? null}
            providers={providers}
            secrets={secrets}
            servers={servers}
            onDirty={(value) => (dirty.current = value)}
            approvals={approvals}
            runs={runs.filter((run) => run.botId === view.id)}
            ready={ready}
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
            }}
          />
        )}
      </main>
    </div>
    </OpenRun>
  )
}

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

function HistoryView({ runs, approvals, runId, onOpen }: { runs: Run[]; approvals: Approval[]; runId: string | null; onOpen: (id: string | null) => void }) {
  const [result, setResult] = useState<VerifyResult | null>(null)
  const [search, setSearch] = useState('')
  const found = runs.filter(({ botName, task }) => `${botName} ${task}`.toLowerCase().includes(search.trim().toLowerCase()))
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
    </>
  )
}
