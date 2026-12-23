import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, session, utilityProcess } from 'electron'
import { DockerRuntime } from '../sandbox/docker.ts'
import { errorMessage } from '../shared/errors.ts'
import { BlobStore } from './blobs.ts'
import { DesktopViews } from './desktop.ts'
import { botProblems, handoffTargets } from '../shared/bot.ts'
import { registerIpc } from './ipc.ts'
import { fetchModels } from './models.ts'
import { RunManager, type SpawnWorker } from './runs.ts'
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
  const secretsFor = (names: string[]) =>
    Promise.all(
      names.map(async (name) => {
        const secret = store.getSecret({ name })
        if (!secret) throw new Error(`The secret ${name} no longer exists. Remove it in Settings.`)
        return { name, hosts: secret.hosts, value: await decryptSecret(secret.valueEnc) }
      }),
    )
  const runs = new RunManager({
    store,
    blobs,
    sandbox,
    spawnWorker,
    apiKeyFor,
    secretsFor,
    egressRoot,
    publish: (update) => {
      if (window && !window.isDestroyed()) window.webContents.send('run:update', update)
    },
  })
  runs.recover()
  const views = new DesktopViews(sandbox, (viewId, data) => {
    if (window && !window.isDestroyed()) window.webContents.send('desktop:data', viewId, data)
  })
  const cleanup = sandbox
    .removeOrphans()
    .catch((error: unknown) => console.error('Could not clean up old containers:', errorMessage(error)))
    .then(() => runs.resumeWaiting())

  registerIpc(
    {
      'bots:list': () => store.listBots(),
      'bots:save': ({ id, config }) => {
        if (!store.getProvider(config.model.providerId)) throw new Error('Choose a provider')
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
        const user = store.listBots().find((bot) => bot.config.model.providerId === id)
        if (user) throw new Error(`"${user.config.name}" still uses this provider`)
        store.deleteProvider(id)
        return null
      },
      'providers:models': async (id) => {
        const provider = store.getProvider(id)
        if (!provider) throw new Error('That provider no longer exists')
        return fetchModels(provider.baseUrl, await apiKeyFor(id))
      },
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
      'approvals:decide': async ({ id, approved }) => {
        await cleanup
        runs.decide(id, approved)
        return null
      },
      'runs:list': () => store.listRuns(),
      'runs:events': (id) => store.runEvents(id),
      'runs:start': async ({ botId, task }) => {
        await cleanup
        const bot = store.getBot(botId)
        if (!bot) throw new Error('That bot no longer exists')
        if (!task && bot.config.kind === 'agent') throw new Error('Describe the task')
        return runs.start(bot, task)
      },
      'runs:stop': async (id) => {
        await runs.stop(id)
        return null
      },
      'runs:control': ({ runId, taken }) => {
        runs.setControl(runId, taken)
        return null
      },
      'runs:allowSite': ({ runId, host }) => {
        runs.allowSite(runId, host)
        return null
      },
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
        const artifact = store
          .runEvents(runId)
          .map(({ event }) => event)
          .find((event) => event.type === 'artifact.saved' && event.hash === hash)
        if (artifact?.type !== 'artifact.saved' || !window) throw new Error('That file no longer exists')
        const { canceled, filePath } = await dialog.showSaveDialog(window, {
          defaultPath: join(app.getPath('downloads'), safeFileName(artifact.name)),
        })
        if (canceled) return false
        store.append(runId, { type: 'artifact.exported', name: artifact.name, hash })
        await copyFile(blobs.path(hash), filePath)
        return true
      },
      'blobs:image': (hash) => blobs.read(hash),
      'audit:verify': () => store.verify(),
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
    },
    ({ senderFrame }) => {
      if (!window || senderFrame !== window.webContents.mainFrame) return false
      return devUrl ? new URL(senderFrame.url).origin === new URL(devUrl).origin : senderFrame.url.split('#')[0] === pageUrl
    },
  )

  window = createWindow()
  window.webContents.on('did-navigate', () => views.closeAll())
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('window-all-closed', () => app.quit())

  let readyToQuit = false
  app.on('before-quit', (event) => {
    if (readyToQuit) return
    event.preventDefault()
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
