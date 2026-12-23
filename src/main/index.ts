import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { copyFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, clipboard, dialog, Notification, session, shell, utilityProcess } from 'electron'
import icon from '../../resources/icon.png?asset'
import { describeOperation } from '../cli/arguments.ts'
import { OPERATIONS } from '../cli/operations.ts'
import { DockerRuntime } from '../sandbox/docker.ts'
import { errorMessage } from '../shared/errors.ts'
import { BlobStore } from './blobs.ts'
import { DesktopViews } from './desktop.ts'
import { botProblems, handoffTargets, modelProblems, modelsOf, type BotConfig } from '../shared/bot.ts'
import { startControl } from './control.ts'
import { createDispatch } from './dispatch.ts'
import { registerIpc } from './ipc.ts'
import { RunReports } from './reports.ts'
import { fetchModels } from './models.ts'
import { RunManager, type SpawnWorker } from './runs.ts'
import { McpHub } from './mcp.ts'
import { Scheduler } from './scheduler.ts'
import { Store } from './store.ts'
import { decryptSecret, encryptSecret, vaultProblem } from './vault.ts'

const devUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL']
const pageUrl = devUrl ?? pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href

/** The worker gets only what the docker client needs, not the user's whole environment. */
const WORKER_ENV = ['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'NODE_EXTRA_CA_CERTS']

const spawnWorker: SpawnWorker = ({ onMessage, onExit }) => {
  const env = Object.fromEntries(
    WORKER_ENV.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  )
  const child = utilityProcess.fork(join(import.meta.dirname, 'worker.js'), [], { env, serviceName: 'mithril-agent' })
  child.on('message', onMessage)
  child.on('exit', onExit)
  return { send: (message) => child.postMessage(message), kill: () => void child.kill() }
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 860,
    minHeight: 560,
    title: 'Mithril',
    icon,
    backgroundColor: '#12171a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => {
    // Reloading the app's own page is fine (hot reload does this); going anywhere else is not.
    if (new URL(event.url).href !== new URL(pageUrl).href) event.preventDefault()
  })
  void window.loadURL(pageUrl)
  return window
}

/** A plain file name: no folders, hidden files, or control characters. */
function safeFileName(name: string): string {
  const cleaned = basename(name.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').replace(/^\.+/, '')
  return cleaned.slice(0, 200) || 'file'
}

async function main(): Promise<void> {
  await app.whenReady()
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))

  const dataDir = app.getPath('userData')
  const dbPath = join(dataDir, 'mithril.db')
  const store = new Store(dbPath)
  chmodSync(dbPath, 0o600)
  const instance = createHash('sha256').update(dataDir).digest('hex').slice(0, 8)
  const sandbox = new DockerRuntime(instance, join(app.getAppPath(), 'sandbox-image'))
  const blobs = new BlobStore(join(dataDir, 'blobs'))
  // Unix socket paths are limited to about 100 characters, so prefer the short runtime directory.
  const egressRoot = join(process.env['XDG_RUNTIME_DIR'] ?? dataDir, `mithril-${instance}`)
  rmSync(egressRoot, { recursive: true, force: true })
  mkdirSync(egressRoot, { mode: 0o700 })

  let window: BrowserWindow | null = null
  const apiKeyFor = async (providerId: string): Promise<string | null> => {
    const encrypted = store.getProvider(providerId)?.keyEnc
    return encrypted ? decryptSecret(encrypted) : null
  }
  const refreshModels = async (providerId: string) => {
    const provider = store.getProvider(providerId)
    if (!provider) throw new Error('That provider no longer exists')
    const models = await fetchModels(provider.baseUrl, await apiKeyFor(providerId))
    store.saveModels(providerId, models)
    return models.map((info) => store.modelInfo({ providerId, modelId: info.id }) ?? info)
  }
  /** Loads prices and abilities once per provider. A provider that lists nothing leaves them unknown. */
  const learnModels = (config: BotConfig) =>
    Promise.all(
      [...new Set(modelsOf(config).map(({ providerId }) => providerId))]
        .filter((id) => !store.hasModels(id))
        .map((id) => refreshModels(id).catch((error: unknown) => console.error('Could not load models:', errorMessage(error)))),
    )
  const notify = (title: string, body: string) => {
    if (!Notification.isSupported()) return
    const notification = new Notification({ icon, title, body: body.slice(0, 300) })
    notification.on('click', () => window?.show())
    notification.show()
  }
  const mcp = new McpHub({ store, vault: { encrypt: encryptSecret, decrypt: decryptSecret }, openBrowser: (url) => shell.openExternal(url) })
  const secretsFor = (names: string[]) =>
    Promise.all(
      names.map(async (name) => {
        const secret = store.getSecret({ name })
        if (!secret) throw new Error(`The secret ${name} no longer exists. Remove it in Settings.`)
        return { name, hosts: secret.hosts, value: await decryptSecret(secret.valueEnc) }
      }),
    )
  const reports = new RunReports(store)
  const send = (channel: 'run:update' | 'data:changed', ...args: unknown[]) => {
    if (window && !window.isDestroyed()) window.webContents.send(channel, ...args)
  }
  const runs = new RunManager({
    store,
    blobs,
    sandbox,
    spawnWorker,
    apiKeyFor,
    secretsFor,
    egressRoot,
    mcp,
    notify,
    publish: (update) => {
      if (update.type === 'approval' && update.approval.status === 'pending' && !window?.isFocused()) {
        notify('A bot is waiting for you', store.getRun(update.approval.runId)?.botName ?? '')
      }
      send('run:update', update)
      if (update.type === 'run' || update.type === 'approval') reports.changed()
    },
  })
  runs.recover()
  const artifactOf = (runId: string, hash: string) => {
    const artifact = store.runEvents(runId).map(({ event }) => event).find((event) => event.type === 'artifact.saved' && event.hash === hash)
    if (artifact?.type !== 'artifact.saved') throw new Error('That file no longer exists')
    return artifact
  }
  const views = new DesktopViews(sandbox, (viewId, data) => {
    if (window && !window.isDestroyed()) window.webContents.send('desktop:data', viewId, data)
  })
  const cleanup = sandbox
    .removeOrphans()
    .catch((error: unknown) => console.error('Could not clean up old containers:', errorMessage(error)))
    .then(() => runs.resumeWaiting())
  const scheduler = new Scheduler({
    bots: () => store.listBots(),
    start: (bot, task) => void runs.start(bot, task, { trigger: 'schedule' }),
    skipped: (bot, reason) => {
      store.append(null, { type: 'schedule.skipped', botId: bot.id, reason })
      notify(`${bot.config.name} did not run on schedule`, reason)
    },
  })
  void cleanup.then(() => scheduler.run())

  const dispatch = createDispatch({
    'bots:list': () => store.listBots(),
    'bots:save': async ({ id, config }) => {
      if (modelsOf(config).some(({ providerId }) => !store.getProvider(providerId))) throw new Error('Choose a provider for every model')
      const unknown = config.connections.find(({ server }) => !store.listMcpServers().some(({ name }) => name === server))
      if (unknown) throw new Error(`There is no connection called ${unknown.server}`)
      await learnModels(config)
      const [modelProblem] = modelProblems(config, (model) => store.modelInfo(model))
      if (modelProblem) throw new Error(modelProblem)
      const missing = config.secrets.find((name) => !store.getSecret({ name }))
      if (missing) throw new Error(`There is no secret named ${missing}`)
      const [problem] = botProblems(id, config, store.listBots())
      if (problem) throw new Error(problem)
      return store.saveBot(id, config)
    },
    'bots:delete': (id) =>
      runs.whileIdle(id, async () => {
        const name = store.getBot(id)?.config.name
        const user = store.listBots().find((bot) => name !== undefined && handoffTargets(bot.config).includes(name))
        if (user) throw new Error(`${user.config.name} hands off to this bot. Remove that step first.`)
        await sandbox.resetWorkspace(id)
        store.deleteBot(id)
        return null
      }),
    'bots:resetComputer': (id) =>
      runs.whileIdle(id, async () => {
        store.append(null, { type: 'config.changed', entity: 'computer', entityId: id, action: 'reset', detail: null })
        await sandbox.resetWorkspace(id)
        return null
      }),
    'providers:list': () => store.listProviders(),
    'providers:save': async ({ id, apiKey, ...rest }) => {
      const existing = id ? store.getProvider(id) : null
      const keyEnc = apiKey === undefined ? (existing?.keyEnc ?? null) : apiKey === null ? null : await encryptSecret(apiKey)
      return store.saveProvider(id, { ...rest, keyEnc })
    },
    'providers:delete': (id) => {
      const user = store.listBots().find((bot) => modelsOf(bot.config).some(({ providerId }) => providerId === id))
      if (user) throw new Error(`"${user.config.name}" still uses this provider`)
      store.deleteProvider(id)
      return null
    },
    'providers:models': refreshModels,
    'models:info': (model) => store.modelInfo(model),
    'models:setPrice': ({ model, input, output }) => {
      store.setPrice(model, input, output)
      return null
    },
    'memory:list': (id) => store.listMemories(id),
    'memory:delete': ({ botId, key }) => {
      store.transaction(() => {
        store.forget(botId, key)
        store.append(null, { type: 'config.changed', entity: 'memory', entityId: botId, action: 'deleted', detail: { key } })
      })
      return null
    },
    'mcp:list': () => store.listMcpServers(),
    'mcp:save': async ({ id, name, url, auth, secret }) => {
      const servers = store.listMcpServers()
      const existing = servers.find((server) => server.id === id)
      if (id && existing?.name !== name) throw new Error('A connection cannot be renamed. Create a new one instead.')
      if (!id && servers.some((server) => server.name === name)) throw new Error(`${name} already exists`)
      return store.saveMcpServer(id, { name, url, auth, ...(secret !== undefined && { secretEnc: await encryptSecret(secret) }) })
    },
    'mcp:delete': (id) => {
      const name = store.listMcpServers().find((server) => server.id === id)?.name
      const user = store.listBots().find((bot) => bot.config.connections.some(({ server }) => server === name))
      if (user) throw new Error(`"${user.config.name}" still uses this connection`)
      store.deleteMcpServer(id)
      return null
    },
    'mcp:loadTools': (id) => mcp.loadTools(id),
    'mcp:signIn': (id) => mcp.signIn(id),
    'mcp:signOut': (id) => mcp.signOut(id),
    'secrets:list': () => store.listSecrets(),
    'secrets:save': async ({ id, name, hosts, value }) => {
      const existing = id ? store.getSecret({ id }) : null
      if (id && existing?.name !== name) throw new Error('A secret cannot be renamed. Create a new one instead.')
      if (!id && store.getSecret({ name })) throw new Error(`${name} already exists`)
      const valueEnc = value === undefined ? existing?.valueEnc : await encryptSecret(value)
      if (!valueEnc) throw new Error('Enter the secret’s value')
      return store.saveSecret(id, { name, hosts, valueEnc })
    },
    'secrets:delete': (id) => {
      const name = store.getSecret({ id })?.name
      const user = store.listBots().find((bot) => name && bot.config.secrets.includes(name))
      if (user) throw new Error(`"${user.config.name}" still uses this secret`)
      store.deleteSecret(id)
      return null
    },
    'approvals:pending': () => store.pendingApprovals(),
    'approvals:decide': async ({ id, approved, answer }, source) => {
      await cleanup
      runs.decide(id, approved, answer, source)
      return null
    },
    'runs:list': () => store.listRuns(),
    'runs:events': (id) => store.runEvents(id),
    'runs:report': ({ runId, waitSec }) => reports.report(runId, waitSec),
    'runs:start': async ({ botId, task }, source) => {
      await cleanup
      const bot = store.getBot(botId)
      if (!bot) throw new Error('That bot no longer exists')
      if (!task && bot.config.kind === 'agent') throw new Error('Describe the task')
      // Without this, runs of bots saved before prices were known would show no cost.
      void learnModels(bot.config)
      return runs.start(bot, task, { trigger: source })
    },
    'runs:stop': async (id) => {
      await runs.stop(id)
      return null
    },
    'runs:export': async (id) => {
      const run = store.getRun(id)
      if (!run || !window) throw new Error('That run no longer exists')
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        defaultPath: join(app.getPath('downloads'), safeFileName(`${run.botName}-${run.startedAt.slice(0, 19).replaceAll(':', '-')}.jsonl`)),
      })
      if (canceled) return false
      await writeFile(filePath, store.runEvents(id).map((record) => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600 })
      return true
    },
    'runs:control': ({ runId, taken }) => {
      runs.setControl(runId, taken)
      return null
    },
    'runs:allowSite': ({ runId, host }, source) => {
      runs.allowSite(runId, host, source)
      return null
    },
    'computer:open': async (id) => {
      await cleanup
      const bot = store.getBot(id)
      if (!bot) throw new Error('That bot no longer exists')
      return runs.openComputer(bot)
    },
    'computer:launch': async ({ runId, app }) => {
      await runs.launchApp(runId, app)
      return null
    },
    'computer:use': ({ runId, use }) => runs.useComputer(runId, use),
    'desktop:open': ({ runId, viewId }) => {
      const container = runs.containerOf(runId)
      if (!container) throw new Error('This bot’s computer is not running')
      views.open(viewId, container)
      return null
    },
    'desktop:send': ({ viewId, data }) => {
      views.send(viewId, data)
      return null
    },
    'desktop:close': (viewId) => {
      views.close(viewId)
      return null
    },
    'files:upload': async ({ botId, name, data }) => {
      if (!store.getBot(botId)) throw new Error('That bot no longer exists')
      const fileName = safeFileName(name)
      store.append(null, { type: 'file.uploaded', botId, name: fileName, size: data.length, hash: blobs.save(data) })
      await sandbox.upload(botId, fileName, data)
      return `/workspace/uploads/${fileName}`
    },
    'artifacts:save': async ({ runId, hash }) => {
      const artifact = artifactOf(runId, hash)
      if (!window) throw new Error('There is no window')
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        defaultPath: join(app.getPath('downloads'), safeFileName(artifact.name)),
      })
      if (canceled) return false
      store.append(runId, { type: 'artifact.exported', name: artifact.name, hash })
      await copyFile(blobs.path(hash), filePath)
      return true
    },
    'artifacts:read': ({ runId, hash }) => {
      const { name } = artifactOf(runId, hash)
      store.append(runId, { type: 'artifact.exported', name, hash })
      return { name: safeFileName(name), data: blobs.read(hash) }
    },
    'blobs:image': (hash) => blobs.read(hash),
    'audit:verify': () => store.verify(),
    // Bots write these links, so the user sees the whole address before anything opens.
    'system:openLink': async (link) => {
      const url = URL.parse(link)
      if (!url || !['http:', 'https:'].includes(url.protocol) || !window) throw new Error('Only web addresses can be opened')
      const { response } = await dialog.showMessageBox(window, {
        message: `Open ${url.hostname} in your browser?`, detail: url.href, buttons: ['Cancel', 'Open'], defaultId: 0, cancelId: 0,
      })
      if (response === 1) await shell.openExternal(url.href)
      return response === 1
    },
    'system:help': () => ({
      cliPath: join(app.getAppPath(), 'src/cli/index.ts'),
      commands: OPERATIONS.map((operation) => ({ name: operation.name, usage: describeOperation(operation) })),
    }),
    'system:copy': async (text) => {
      await clipboard.writeText(text)
      return null
    },
    'system:status': async () => {
      const dockerProblem = await sandbox.problem()
      const keyringProblem = await vaultProblem()
      return {
        docker: dockerProblem ? { ok: false, error: dockerProblem } : { ok: true },
        imageReady: dockerProblem ? false : await sandbox.imageReady(),
        vault: keyringProblem ? { ok: false, error: keyringProblem } : { ok: true },
      }
    },
    'system:buildImage': async () => {
      await sandbox.buildImage()
      return null
    },
  })
  registerIpc(dispatch, ({ senderFrame }) => {
    if (!window || senderFrame !== window.webContents.mainFrame) return false
    return devUrl ? new URL(senderFrame.url).origin === new URL(devUrl).origin : senderFrame.url.split('#')[0] === pageUrl
  })

  window = createWindow()
  window.webContents.on('did-navigate', () => views.closeAll())
  // The app is still useful without it, so a problem here only disables the command line and MCP server.
  const control = await startControl({
    dataDir, dispatch, store,
    onRecord: (record) => send('run:update', { type: 'record', record }),
    onChanged: () => send('data:changed'),
  }).catch((error: unknown) => console.error('The mithril command will not work:', errorMessage(error)))
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('window-all-closed', () => app.quit())

  let readyToQuit = false
  app.on('before-quit', (event) => {
    if (readyToQuit) return
    event.preventDefault()
    scheduler.stop()
    control?.close()
    void runs.stopAll().finally(() => {
      readyToQuit = true
      store.close()
      rmSync(egressRoot, { recursive: true, force: true })
      app.quit()
    })
  })
}

if (app.requestSingleInstanceLock()) {
  main().catch((error: unknown) => {
    console.error('Mithril failed to start:', error)
    app.exit(1)
  })
} else {
  app.quit()
}
