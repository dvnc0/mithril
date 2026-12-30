import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, clipboard, dialog, Menu, nativeImage, Notification, session, shell, Tray, utilityProcess } from 'electron'
import icon from '../../resources/icon.png?asset'
import { describeOperation } from '../cli/arguments.ts'
import { guide, OPERATIONS } from '../cli/operations.ts'
import { DockerRuntime } from '../sandbox/docker.ts'
import { errorMessage } from '../shared/errors.ts'
import { BlobStore } from './blobs.ts'
import { Builder } from './builder.ts'
import { safeFileName } from './deliver.ts'
import { DesktopViews } from './desktop.ts'
import { handoffTargets, modelsOf, trialConfig, trialProblem, type BotConfig } from '../shared/bot.ts'
import { botsToMove, checkBot, checkFolder, checkUnused, placeFor } from './checks.ts'
import { standingsFrom } from '../shared/ahead.ts'
import { isRead } from '../shared/control.ts'
import { startControl } from './control.ts'
import { createDispatch, type Dispatch } from './dispatch.ts'
import { FolderSync } from './folders.ts'
import { ideaHandlers } from './ideas.ts'
import { registerIpc } from './ipc.ts'
import { RunReports } from './reports.ts'
import { fetchModels } from './models.ts'
import { RunManager, type SpawnWorker } from './runs.ts'
import { McpHub } from './mcp.ts'
import { Search } from './search.ts'
import { autostartFile, BACKGROUND_FLAG, setStartAtLogin, startsAtLogin } from './autostart.ts'
import { applyRestore, createBackup, restoreComputers, stageRestore } from './backup.ts'
import { isWorthRetry, Planned, Scheduler } from './scheduler.ts'
import { Spending, upkeepOf } from './spending.ts'
import { Storage } from './storage.ts'
import { TestQueue, withTests } from './tests.ts'
import { Triggers, Watched } from './triggers.ts'
import { filesIn, readNewFile } from './watch.ts'
import { makeNotice } from '../shared/notice.ts'
import { isOver } from '../shared/report.ts'
import { newTask } from '../shared/trigger.ts'
import { rivalOf, RemoteAnswers } from './answers.ts'
import { Notices } from './notices.ts'
import { duplicateBot, overviewOf } from './overview.ts'
import { Reach } from './reach.ts'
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

function createWindow(show: boolean): BrowserWindow {
  const window = new BrowserWindow({
    show,
    // Without this, a window that starts hidden thinks it can be seen.
    paintWhenInitiallyHidden: show,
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

async function main(): Promise<void> {
  await app.whenReady()
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))

  const dataDir = app.getPath('userData')
  const dbPath = join(dataDir, 'mithril.db')
  applyRestore(dataDir)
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
  let tray: Tray | null = null
  let quitting = false
  const showWindow = () => {
    if (window?.isMinimized()) window.restore()
    window?.show()
    window?.focus()
  }
  const runsInBackground = () => store.getSetting('background') === true
  /** The icon that is left when the window is closed. Says at a glance whether a bot needs the user. */
  const updateTray = () => {
    if (!runsInBackground() || quitting) {
      tray?.destroy()
      tray = null
      return
    }
    if (!tray) {
      tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 22, height: 22 }))
      tray.setToolTip('Mithril')
      tray.on('click', showWindow)
    }
    const waiting = store.pendingApprovals().length
    const running = store.unfinishedRuns().length
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: waiting > 0 ? `${waiting} ${waiting === 1 ? 'request needs' : 'requests need'} you` : 'Nothing needs you', enabled: waiting > 0, click: showWindow },
      { label: running > 0 ? `${running} ${running === 1 ? 'bot is' : 'bots are'} running` : 'No bots are running', enabled: false },
      { type: 'separator' },
      { label: 'Open Mithril', click: showWindow },
      { label: 'Quit', click: () => app.quit() },
    ]))
  }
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
    notification.on('click', showWindow)
    notification.show()
  }
  const spending = new Spending(store, notify)
  const storage = new Storage({ store, blobs, sandbox, dbPath })
  /** Set if the bots' files from a backup could not be put back. */
  let restoreProblem: string | null = null
  const mcp = new McpHub({ store, vault: { encrypt: encryptSecret, decrypt: decryptSecret }, openBrowser: (url) => shell.openExternal(url) })
  const search = new Search(store, { encrypt: encryptSecret, decrypt: decryptSecret })
  const secretsFor = (names: string[], workspaceId: string) =>
    Promise.all(
      names.map(async (name) => {
        const secret = store.findSecret(workspaceId, name)
        if (!secret) throw new Error(`The secret ${name} no longer exists. Remove it in Settings.`)
        return { name, hosts: secret.hosts, value: await decryptSecret(secret.valueEnc) }
      }),
    )
  const reports = new RunReports(store)
  const check = (id: string | undefined, workspaceId: string, config: BotConfig) => checkBot(store, learnModels, id, workspaceId, config)
  const send = (channel: 'run:update' | 'data:changed', ...args: unknown[]) => {
    if (window && !window.isDestroyed()) window.webContents.send(channel, ...args)
  }
  const reach = new Reach({ store, mcp, decrypt: decryptSecret })
  const answers = new RemoteAnswers({
    store,
    reach,
    decide: async (id, approved, answer) => {
      await ready()
      runs.decide(id, approved, answer, 'remote')
    },
    onProblem: notify,
  })
  const notices = new Notices({
    store,
    reach,
    ask: (workspaceId, settings, approvals) => answers.ask(workspaceId, settings, approvals),
    willRetry: (runId) => scheduler.willRetry(runId) || triggers.willRetry(runId),
    onRecord: (record) => send('run:update', { type: 'record', record }),
    onProblem: notify,
  })
  const runs = new RunManager({
    store,
    blobs,
    sandbox,
    spawnWorker,
    apiKeyFor,
    secretsFor,
    egressRoot,
    mcp,
    // Looked up each time, since the user can set it up while a bot works.
    get search() {
      return search.settings() ? (query: string) => search.find(query) : null
    },
    blocked: () => restoreProblem,
    overspent: () => spending.reached(),
    notify: (title, body, runId) => {
      notify(title, body)
      const run = store.getRun(runId)
      if (run) notices.tell(run.botId, runId, 'message', title, body)
    },
    publish: (update) => {
      if (update.type === 'approval' && update.approval.status === 'pending' && !window?.isFocused()) {
        notify('A bot is waiting for you', store.getRun(update.approval.runId)?.botName ?? '')
      }
      send('run:update', update)
      notices.update(update)
      if (update.type === 'record' && update.record.event.type === 'model.result') spending.check()
      if (update.type === 'run' || update.type === 'approval') {
        if (update.type === 'run' && isWorthRetry(update.run) && !triggers.willRetry(update.run.id) && store.runEvents(update.run.id).some(({ event }) => event.type === 'run.started' && event.trigger === 'trigger')) {
          notify(`${update.run.botName} failed`, update.run.reason ?? 'See its log for what went wrong')
        }
        if (update.type === 'run' && isOver(update.run)) tests.ended(update.run)
        reports.changed()
        updateTray()
      }
    },
  })
  const builder = new Builder({
    store,
    spawnWorker,
    apiKeyFor,
    check,
    modelsOf: refreshModels,
    guide: () => guide(app.getAppPath()),
    canSearch: () => search.settings() !== null,
    overspent: () => spending.reached(),
    publish: (update) => {
      send('run:update', update)
      if (update.type === 'record' && update.record.event.type === 'model.result') spending.check()
    },
  })
  const tests = new TestQueue({
    store,
    isBusy: (id) => runs.isActive(id),
    start: (bot, name, by) => {
      const test = bot.config.tests.find((other) => other.name === name)
      if (test) runs.start(bot, test.task, { trigger: by, test: name })
    },
    problem: (bot, reason) => notify(`The tests of ${bot.config.name} stopped`, reason),
  })
  /** Bots that may start by themselves. */
  const freeBots = () => {
    const paused = new Set(store.listWorkspaces().filter(({ schedulesPaused }) => schedulesPaused).map(({ id }) => id))
    return store.listBots().filter((bot) => !bot.paused && !paused.has(bot.workspaceId))
  }
  /** Whether no more bots may start by themselves now. */
  const isFull = (starting = 0) => {
    const { maxRunning } = upkeepOf(store)
    return maxRunning !== null && runs.running + starting >= maxRunning
  }
  const addUpload = async (botId: string, name: string, data: Uint8Array) => {
    const fileName = safeFileName(name)
    store.append(null, { type: 'file.uploaded', botId, name: fileName, size: data.length, hash: blobs.save(data) })
    await sandbox.upload(botId, fileName, data)
    return `/workspace/uploads/${fileName}`
  }
  const triggers = new Triggers({
    bots: freeBots,
    isBusy: (id) => runs.isActive(id),
    // Schedules go first, or a trigger with much to do would take every place.
    isFull: (starting) => isFull(starting) || scheduler.hasQueued(),
    files: filesIn,
    ask: (bot, via) => reach.use(bot.workspaceId, via, makeNotice('', '', '', ''), { publicOnly: true }),
    prepare: async (bot, trigger, { text }) => {
      const news = trigger.type === 'folder' ? await addUpload(bot.id, text, await readNewFile(trigger.folder, text)) : text
      return newTask(trigger.task, trigger.type === 'folder', news)
    },
    start: (bot, task) => runs.start(bot, task, { trigger: 'trigger' }).id,
    runOf: (id) => store.getRun(id),
    problem: (bot, reason) => {
      store.append(null, { type: 'trigger.failed', botId: bot.id, reason })
      notify(`The trigger of ${bot.config.name} has a problem`, reason)
      notices.tell(bot.id, null, 'failed', `The trigger of ${bot.config.name} has a problem`, reason)
    },
    load: () => Watched.array().catch([]).parse(store.getSetting('triggers') ?? []),
    save: (watched) => store.setSetting('triggers', watched),
  })
  const scheduler = new Scheduler({
    bots: freeBots,
    start: (bot, task) => runs.start(bot, task, { trigger: 'schedule' }).id,
    runOf: (id) => store.getRun(id),
    isFull,
    skipped: (bot, reason) => {
      store.append(null, { type: 'schedule.skipped', botId: bot.id, reason })
      notify(`${bot.config.name} did not run on schedule`, reason)
      notices.tell(bot.id, null, 'failed', `${bot.config.name} did not run on schedule`, reason)
    },
    failed: (bot, run) => notify(`${bot.config.name} failed on schedule`, run.reason ?? 'See its log for what went wrong'),
    load: () => Planned.array().catch([]).parse(store.getSetting('schedules') ?? []),
    save: (plans) => store.setSetting('schedules', plans),
  })
  // Ends runs that were cut off, which may be worth a message or another try.
  runs.recover()
  builder.recover()
  const folders = new FolderSync({ store, check, changed: () => send('data:changed') })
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
    .then(() => restoreComputers(dataDir, store, sandbox))
    .then(() => runs.resumeWaiting())
    .catch((error: unknown) => {
      restoreProblem = `The files of your bots are not back from the backup yet: ${errorMessage(error)}. Start Mithril again to go on`
      notify('The backup is not fully restored', restoreProblem)
    })
  /** Before anything that starts or continues a run. */
  const ready = async () => {
    await cleanup
    if (restoreProblem) throw new Error(restoreProblem)
  }
  const clean = () => {
    void storage.clean().catch((error: unknown) => console.error('Could not delete old files:', errorMessage(error)))
    void sandbox
      .forgetSoftware(store.listBots().map(({ config }) => config.sandbox.software))
      .catch((error: unknown) => console.error('Could not delete unused software:', errorMessage(error)))
  }
  void cleanup.then(clean)
  const cleaning = setInterval(clean, 6 * 60 * 60_000)
  let isMeasuring = false
  const measuring = setInterval(() => {
    if (isMeasuring) return
    isMeasuring = true
    void runs.checkDisks().catch((error: unknown) => console.error('Could not measure the bots’ computers:', errorMessage(error))).finally(() => (isMeasuring = false))
  }, 60_000)
  void cleanup.then(() => scheduler.run())
  const giveUpWaiting = () => {
    try {
      for (const { botId, id, botName } of runs.expire()) {
        const text = 'Nobody answered in time, so what it asked for counts as refused'
        notify(`${botName} got no answer`, text)
        notices.tell(botId, id, 'failed', `${botName} got no answer`, text)
      }
    } catch (error) {
      console.error('Could not end requests that waited too long:', errorMessage(error))
    }
  }
  let expiring: NodeJS.Timeout | undefined
  void cleanup.then(() => {
    if (quitting) return
    giveUpWaiting()
    expiring = setInterval(giveUpWaiting, 15_000)
  })
  void cleanup.then(() => triggers.run())
  answers.run()

  const loginFile = autostartFile()
  const answer = createDispatch({
    'overview:get': () => overviewOf({ store, runs, scheduler, triggers }),
    'settings:get': () => ({ background: runsInBackground(), startAtLogin: startsAtLogin(loginFile), ...upkeepOf(store) }),
    'settings:save': ({ background, startAtLogin: wanted, ...upkeep }) => {
      const startAtLogin = background && wanted
      const dataFlag = app.commandLine.hasSwitch('user-data-dir') ? [`--user-data-dir=${dataDir}`] : []
      if (startAtLogin !== startsAtLogin(loginFile)) setStartAtLogin(loginFile, startAtLogin ? [process.execPath, app.getAppPath(), ...dataFlag, BACKGROUND_FLAG] : null)
      store.transaction(() => {
        store.setSetting('background', background)
        store.setSetting('upkeep', upkeep)
        store.append(null, { type: 'config.changed', entity: 'settings', entityId: 'app', action: 'updated', detail: { background, startAtLogin, ...upkeep } })
      })
      updateTray()
      return { background, startAtLogin, ...upkeep }
    },
    'spending:get': (month) => spending.report(month ?? undefined),
    'storage:get': () => storage.report(),
    'storage:clean': () => storage.clean(),
    'storage:deleteComputer': async (id) => {
      await storage.deleteComputer(id)
      return null
    },
    'backup:create': async (folder) => {
      await ready()
      return storage.exclusive(() => createBackup({ store, sandbox, dataDir, isBusy: (id) => runs.isActive(id) }, folder))
    },
    'backup:restore': async ({ folder, reopen }) => {
      await ready()
      await storage.exclusive(() => stageRestore(dataDir, folder))
      if (reopen) app.relaunch()
      // Whoever asked gets an answer first.
      setTimeout(() => app.quit(), 300)
      return null
    },
    'workspaces:list': () => store.listWorkspaces(),
    'workspaces:save': ({ id, folder, ...rest }) => {
      if (store.listWorkspaces().some((other) => other.id !== id && other.name === rest.name)) throw new Error(`There is already a workspace called ${rest.name}`)
      return store.saveWorkspace(id, { ...rest, folder: checkFolder(store, id, folder) })
    },
    'workspaces:delete': (id) => {
      if (store.listWorkspaces().length === 1) throw new Error('There has to be at least one workspace')
      if (store.botsIn(id).length > 0) throw new Error('Move or delete the bots in this workspace first')
      if ([...store.listSecrets(), ...store.listMcpServers()].some(({ workspaceId }) => workspaceId === id)) throw new Error('Delete or share the secrets and connections of this workspace first')
      if (store.listChats(id).some(({ busy }) => busy)) throw new Error('Wait for the build chat in this workspace, or stop it first')
      store.deleteWorkspace(id)
      return null
    },
    'workspaces:chooseFolder': async () => {
      if (!window) throw new Error('There is no window')
      const { canceled, filePaths } = await dialog.showOpenDialog(window, { title: 'Choose a folder', properties: ['openDirectory', 'createDirectory'] })
      return canceled ? null : (filePaths[0] ?? null)
    },
    'notices:get': (id) => notices.get(id),
    'notices:save': ({ workspaceId, settings }) => {
      const rival = settings && rivalOf(store, workspaceId, settings)
      if (rival) throw new Error(`${rival} can use the same place, so it could answer for you. Take that away from the bot, or answer somewhere no bot can reach`)
      const saved = notices.save(workspaceId, settings)
      answers.forget(workspaceId)
      return saved
    },
    'notices:read': async (id) => {
      const found = await answers.read(id)
      await answers.look()
      return found.slice(0, 2000)
    },
    'notices:test': async (id) => {
      await notices.test(id)
      return null
    },
    'triggers:look': (id) => {
      const bot = store.getBot(id)
      if (!bot) throw new Error('That bot no longer exists')
      return triggers.look(bot)
    },
    'tests:run': async ({ botId, names }, source) => {
      await ready()
      const bot = store.getBot(botId)
      if (bot) void learnModels(bot.config)
      tests.add(botId, names, source)
      return null
    },
    'tests:results': (id) => tests.results(id),
    'folders:status': () => folders.status(),
    'folders:resolve': async (decision) => {
      await folders.resolve(decision)
      return null
    },
    'bots:list': () => store.listBots(),
    'bots:save': async ({ id, workspaceId: wanted, config }) => {
      const workspaceId = id === undefined ? wanted : store.getBot(id)?.workspaceId
      if (workspaceId === undefined) throw new Error(id === undefined ? 'Choose a workspace for the bot' : 'That bot no longer exists')
      await check(id, workspaceId, config)
      return store.saveBot(id, config, { workspaceId })
    },
    'bots:move': async ({ id, workspaceId }) => {
      const ids = botsToMove(store, id, workspaceId).map((bot) => bot.id)
      const move = (left: string[]): Promise<void> => {
        const [next, ...rest] = left
        if (next !== undefined) return runs.whileIdle(next, () => move(rest))
        return folders.release(ids, () => {
          // Checked again, since this may have waited for its turn.
          botsToMove(store, id, workspaceId)
          store.moveBots(ids, workspaceId)
        })
      }
      await move(ids)
      return store.listBots().filter((bot) => ids.includes(bot.id))
    },
    'bots:pause': ({ id, paused }) => store.setPaused(id, paused),
    'bots:duplicate': (id) => {
      const bot = store.getBot(id)
      if (!bot) throw new Error('That bot no longer exists')
      return duplicateBot(store, bot)
    },
    'bots:asked': (id) => {
      const bot = store.getBot(id)
      if (!bot) throw new Error('That bot no longer exists')
      return standingsFrom(store.askedBy(id), bot.config)
    },
    'bots:versions': (id) => withTests(store, id, store.botVersions(id)),
    'bots:restore': async ({ id, seq }) => {
      const bot = store.getBot(id)
      const version = store.botVersions(id).find((other) => other.seq === seq)
      if (!bot || !version) throw new Error('That version no longer exists')
      await check(id, bot.workspaceId, version.config)
      return store.saveBot(id, version.config, { from: 'restore' })
    },
    'bots:delete': (id) =>
      runs.whileIdle(id, async () => {
        const deleted = store.getBot(id)
        const user = deleted && store.botsIn(deleted.workspaceId).find((bot) => handoffTargets(bot.config).includes(deleted.config.name))
        if (user) throw new Error(`${user.config.name} hands off to this bot. Remove that step first.`)
        await sandbox.resetWorkspace(id)
        await folders.release([id], () => store.deleteBot(id))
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
    'memory:save': ({ botId, was, key, value }) => {
      if (!store.getBot(botId)) throw new Error('That bot no longer exists')
      store.transaction(() => {
        // The bot may have changed its memories while the user was typing.
        if (was !== null && store.recall(botId, was) === null) throw new Error(`The bot has forgotten ${was} in the meantime`)
        if (was !== key && store.recall(botId, key) !== null) throw new Error(`There is already a memory called ${key}`)
        if (was !== null && was !== key) store.forget(botId, was)
        store.remember(botId, key, value)
        store.append(null, { type: 'config.changed', entity: 'memory', entityId: botId, action: was === null ? 'created' : 'updated', detail: { key, ...(was !== null && was !== key && { was }) } })
      })
      return null
    },
    'memory:delete': ({ botId, key }) => {
      store.transaction(() => {
        store.forget(botId, key)
        store.append(null, { type: 'config.changed', entity: 'memory', entityId: botId, action: 'deleted', detail: { key } })
      })
      return null
    },
    'mcp:list': () => store.listMcpServers(),
    'mcp:save': async ({ id, name, workspaceId: wanted, url, auth, secret }) => {
      const servers = store.listMcpServers()
      const existing = servers.find((server) => server.id === id)
      if (id && existing?.name !== name) throw new Error('A connection cannot be renamed. Create a new one instead.')
      const workspaceId = placeFor(store, 'connections', id, name, wanted)
      return store.saveMcpServer(id, { name, workspaceId, url, auth, ...(secret !== undefined && { secretEnc: await encryptSecret(secret) }) })
    },
    'mcp:delete': (id) => {
      checkUnused(store, 'connections', id)
      store.deleteMcpServer(id)
      return null
    },
    'mcp:loadTools': (id) => mcp.loadTools(id),
    'mcp:signIn': (id) => mcp.signIn(id),
    'mcp:signOut': (id) => mcp.signOut(id),
    'search:get': () => search.settings(),
    'search:save': (input) => search.save(input),
    'search:test': () => search.find('Mithril'),
    'secrets:list': () => store.listSecrets(),
    'secrets:save': async ({ id, name, workspaceId: wanted, hosts, value }) => {
      const existing = id ? store.getSecret(id) : null
      if (id && existing?.name !== name) throw new Error('A secret cannot be renamed. Create a new one instead.')
      const workspaceId = placeFor(store, 'secrets', id, name, wanted)
      const valueEnc = value === undefined ? existing?.valueEnc : await encryptSecret(value)
      if (!valueEnc) throw new Error('Enter the secret’s value')
      return store.saveSecret(id, { name, workspaceId, hosts, valueEnc })
    },
    'secrets:delete': (id) => {
      checkUnused(store, 'secrets', id)
      store.deleteSecret(id)
      return null
    },
    ...ideaHandlers({
      store, check,
      changed: async () => {
        // Writing the files can take a moment, in which the window must not save the settings from before.
        send('data:changed')
        await folders.sync()
        send('data:changed')
      },
    }),
    'approvals:pending': () => store.pendingApprovals(),
    'approvals:decide': async ({ id, approved, answer, always }, source) => {
      await ready()
      if (approved && always) runs.allowAlways(id)
      runs.decide(id, approved, answer, source)
      if (approved && always) {
        await folders.sync()
        send('data:changed')
      }
      return null
    },
    'chats:list': (id) => store.listChats(id),
    'chats:events': (id) => store.runEvents(id),
    'chats:say': ({ chatId, workspaceId, text, model }, source) => builder.say(chatId, workspaceId, text, model, source),
    'chats:approve': ({ chatId, plan }) => builder.approve(chatId, plan),
    'chats:save': ({ chatId, draft }) => builder.save(chatId, draft),
    'chats:stop': (id) => {
      builder.stop(id)
      return null
    },
    'chats:delete': (id) => {
      builder.delete(id)
      return null
    },
    'runs:list': (query) => store.listRuns(query),
    'runs:events': (id) => store.runEvents(id),
    'runs:report': ({ runId, waitSec }) => reports.report(runId, waitSec),
    'runs:start': async ({ botId, task }, source) => {
      await ready()
      const bot = store.getBot(botId)
      if (!bot) throw new Error('That bot no longer exists')
      if (!task && bot.config.kind === 'agent') throw new Error('Describe the task')
      // Without this, runs of bots saved before prices were known would show no cost.
      void learnModels(bot.config)
      return runs.start(bot, task, { trigger: source })
    },
    'runs:say': async ({ runId, text }, source) => {
      await ready()
      const run = runs.say(runId, text, source)
      triggers.continued(runId, run.id)
      return run
    },
    'runs:continue': async (id, source) => {
      await ready()
      const run = runs.continueRun(id, source)
      scheduler.continued(id)
      triggers.continued(id)
      return run
    },
    'runs:tryStep': async ({ botId, config: draft, step, values }, source) => {
      await ready()
      const bot = store.getBot(botId)
      if (!bot) throw new Error('Save the bot first')
      const problem = trialProblem(draft, step)
      if (problem) throw new Error(problem)
      const config = trialConfig(draft)
      await check(botId, bot.workspaceId, config)
      return runs.start({ ...bot, config }, `Try the step ${step.id}`, { trigger: source, trial: { step, values: { task: '', ...values } } })
    },
    'runs:stop': async (id) => {
      const run = store.getRun(id)
      // Stopping a test stops the ones after it too.
      if (run && run.test !== null) tests.cancel(run.botId)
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
      await ready()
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
      return addUpload(botId, name, data)
    },
    'artifacts:save': async ({ runId, hash }) => {
      const artifact = artifactOf(runId, hash)
      const source = blobs.existing(hash)
      if (!window) throw new Error('There is no window')
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        defaultPath: join(app.getPath('downloads'), safeFileName(artifact.name)),
      })
      if (canceled) return false
      store.append(runId, { type: 'artifact.exported', name: artifact.name, hash })
      await copyFile(source, filePath)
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
  /** Files follow what was changed here, and a change that waited for a secret or connection may now go ahead. */
  const dispatch: Dispatch = async (channel, raw, source) => {
    const result = await answer(channel, raw, source)
    if (result.ok && !isRead(channel) && /^((workspaces|bots|providers|secrets|mcp):|chats:save$)/.test(channel)) await folders.sync()
    return result
  }
  registerIpc(dispatch, ({ senderFrame }) => {
    if (!window || senderFrame !== window.webContents.mainFrame) return false
    return devUrl ? new URL(senderFrame.url).origin === new URL(devUrl).origin : senderFrame.url.split('#')[0] === pageUrl
  })

  const startHidden = process.argv.includes(BACKGROUND_FLAG) && runsInBackground()
  window = createWindow(!startHidden)
  window.on('close', (event) => {
    if (quitting || !runsInBackground()) return
    event.preventDefault()
    window?.hide()
  })
  updateTray()
  folders.run()
  window.webContents.on('did-navigate', () => views.closeAll())
  // The app is still useful without it, so a problem here only disables the command line and MCP server.
  const control = await startControl({
    dataDir, dispatch, store,
    onRecord: (record) => send('run:update', { type: 'record', record }),
    onChanged: () => send('data:changed'),
  }).catch((error: unknown) => console.error('The mithril command will not work:', errorMessage(error)))
  app.on('second-instance', showWindow)
  app.on('window-all-closed', () => app.quit())

  let readyToQuit = false
  app.on('before-quit', (event) => {
    if (readyToQuit) return
    quitting = true
    event.preventDefault()
    scheduler.stop()
    clearInterval(cleaning)
    clearInterval(measuring)
    clearInterval(expiring)
    tests.close()
    builder.close()
    control?.close()
    void Promise.allSettled([runs.stopAll(), folders.stop(), notices.stop(), answers.stop(), triggers.stop()]).finally(() => {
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
