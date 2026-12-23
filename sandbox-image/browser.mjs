// Drives the bot's visible browser. Mithril sends one JSON action per request over a Unix socket.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join } from 'node:path'
import { chromium } from 'playwright-core'

const SOCKET = '/tmp/mithril/browser.sock'
const PROFILE = '/workspace/.mithril/browser'
const DOWNLOADS = '/workspace/downloads'
const NSS = '/workspace/.pki/nssdb'
/** Chromium contacts these by itself. Skipping the proxy leads nowhere, since there is no network. */
const BACKGROUND_SERVICES = ['update.googleapis.com', 'content-autofill.googleapis.com']
const ACTION_TIMEOUT = 15_000
const MAX_SNAPSHOT = 30_000
/** A page may load the same address this often before further loads are refused. */
const MAX_LOADS = 3
const LOAD_WINDOW = 30_000

let context = null
let page = null
let notes = []
/** Recent page loads by address, across all tabs. */
let loads = new Map()
/** DevTools sessions by tab, and the tabs caught reloading themselves. */
const sessions = new WeakMap()
const looping = new WeakSet()

/** Lets the browser accept the proxy's certificate on sites that receive secrets. */
function trustProxy() {
  const db = `sql:${NSS}`
  if (!existsSync(join(NSS, 'cert9.db'))) {
    mkdirSync(NSS, { recursive: true })
    execFileSync('certutil', ['-N', '-d', db, '--empty-password'])
  }
  try {
    execFileSync('certutil', ['-D', '-d', db, '-n', 'mithril'], { stdio: 'ignore' })
  } catch {
    // It was not there from an earlier run.
  }
  if (existsSync('/run/mithril/proxy-ca.pem')) {
    execFileSync('certutil', ['-A', '-d', db, '-n', 'mithril', '-t', 'C,,', '-i', '/run/mithril/proxy-ca.pem'])
  }
}

/**
 * Some pages reload themselves for as long as their ads are blocked, which never settles and gets the
 * bot rate limited. Extra loads are refused, and `readWithoutScripts` then recovers the page. Only page
 * loads are intercepted.
 */
async function stopReloadLoops(next) {
  const session = await context.newCDPSession(next)
  sessions.set(next, session)
  const { frameTree } = await session.send('Page.getFrameTree')
  session.on('Fetch.requestPaused', ({ requestId, request, frameId }) => {
    const address = request.url.split(/[?#]/)[0]
    const now = Date.now()
    const recent = (loads.get(address) ?? []).filter((time) => now - time < LOAD_WINDOW)
    const refuse = frameId === frameTree.frame.id && request.method === 'GET' && recent.length >= MAX_LOADS
    if (frameId === frameTree.frame.id && !refuse) loads.set(address, [...recent, now])
    if (refuse) looping.add(next)
    session
      .send(refuse ? 'Fetch.failRequest' : 'Fetch.continueRequest', { requestId, ...(refuse && { errorReason: 'Aborted' }) })
      .catch(() => {})
  })
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] })
}

const setScripts = (tab, on) => sessions.get(tab)?.send('Emulation.setScriptExecutionDisabled', { value: !on })

/** Such pages often blank themselves too, but what the server sent is usually readable. */
async function readWithoutScripts(current) {
  looping.delete(current)
  loads = new Map()
  await setScripts(current, false)
  await current.goto(current.url(), { waitUntil: 'domcontentloaded', timeout: 15_000 })
  notes.push(
    'This page kept reloading itself, probably because sites it uses are blocked. It is shown with its scripts turned off, so buttons may not work. To use it fully, ask for the sites it needs and open it again.',
  )
}

function adopt(next) {
  page = next
  stopReloadLoops(next).catch((error) => notes.push(`Reload protection is off for this tab: ${error.message}`))
  next.on('download', async (download) => {
    const path = join(DOWNLOADS, basename(download.suggestedFilename()))
    try {
      await download.saveAs(path)
      notes.push(`Downloaded ${path}`)
    } catch (error) {
      notes.push(`A download failed: ${error.message}`)
    }
  })
  next.on('dialog', (dialog) => {
    notes.push(`The page showed a ${dialog.type()}, which was dismissed: ${dialog.message().slice(0, 500)}`)
    dialog.dismiss().catch(() => {})
  })
}

async function ensurePage() {
  if (!context) {
    trustProxy()
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) rmSync(join(PROFILE, name), { force: true })
    context = await chromium.launchPersistentContext(PROFILE, {
      executablePath: '/usr/bin/chromium',
      headless: false,
      chromiumSandbox: true,
      viewport: null,
      ignoreDefaultArgs: ['--enable-automation'],
      proxy: { server: 'http://127.0.0.1:3129', bypass: ['localhost', '127.0.0.1', ...BACKGROUND_SERVICES].join(',') },
      args: ['--start-maximized', '--disable-quic', '--disable-gpu', '--safebrowsing-disable-auto-update', '--no-pings'],
    })
    context.setDefaultTimeout(ACTION_TIMEOUT)
    context.on('page', adopt)
    context.on('close', () => {
      context = null
      page = null
    })
    adopt(context.pages()[0] ?? (await context.newPage()))
  }
  if (page?.isClosed()) page = context.pages().at(-1) ?? (await context.newPage())
  return page
}

const target = (current, ref) => {
  if (!/^[a-z0-9]+$/.test(ref ?? '')) throw new Error('Give the ref of an element from the latest page snapshot, like e12')
  return current.locator(`aria-ref=${ref}`)
}

const CLICKABLE = ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch']

/** Finds an element by its visible name, waiting for the page to show it. An exact match wins. */
async function named(current, name, typing) {
  const until = Date.now() + 10_000
  do {
    for (const exact of [true, false]) {
      const options = typing
        ? [current.getByLabel(name, { exact }), current.getByPlaceholder(name, { exact }), current.getByRole('textbox', { name, exact })]
        : [...CLICKABLE.map((role) => current.getByRole(role, { name, exact })), current.getByText(name, { exact })]
      for (const option of options) {
        const visible = option.filter({ visible: true })
        if ((await visible.count()) > 0) return visible.first()
      }
    }
    await current.waitForTimeout(250)
  } while (Date.now() < until)
  throw new Error(`Nothing on the page is called “${name}”`)
}

const find = (current, { ref, name }, typing = false) => (name ? named(current, name, typing) : target(current, ref))

const ACTIONS = {
  open: (current, { url }) => current.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
  look: async () => {},
  click: async (current, action) => (await find(current, action)).click(),
  type: async (current, action) => {
    const field = await find(current, action, true)
    await field.fill(action.text ?? '')
    if (action.submit) await field.press('Enter')
  },
  select: (current, { ref, text }) => target(current, ref).selectOption({ label: text }),
  press: (current, { text }) => current.keyboard.press(text),
  scroll: (current, { text }) => current.mouse.wheel(0, text === 'up' ? -600 : 600),
  back: (current) => current.goBack({ waitUntil: 'domcontentloaded' }),
}

async function perform(action) {
  const act = Object.hasOwn(ACTIONS, action.action) ? ACTIONS[action.action] : null
  if (!act) throw new Error(`Unknown action ${action.action}`)
  let failure = null
  const before = await ensurePage()
  // What the bot does on purpose is not a loop.
  if (action.action !== 'look') loads = new Map()
  if (action.action === 'open') {
    looping.delete(before)
    await setScripts(before, true)
  }
  try {
    await act(before, action)
  } catch (error) {
    failure = error.message.split('\n')[0]
  }
  const current = await ensurePage()
  const settle = () => current.waitForLoadState('networkidle', { timeout: 2_500 }).catch(() => {})
  await settle()
  if (looping.has(current)) {
    await readWithoutScripts(current).catch((error) => notes.push(`This page kept reloading itself and could not be recovered: ${error.message.split('\n')[0]}`))
    await settle()
  }
  const snapshot = await current.ariaSnapshot({ mode: 'ai' }).catch((error) => `(the page could not be read: ${error.message.split('\n')[0]})`)
  const lines = [
    ...(failure ? [`The action failed: ${failure}`] : []),
    ...notes.splice(0),
    `Page: ${current.url()}`,
    `Title: ${await current.title().catch(() => '')}`,
    snapshot.length > MAX_SNAPSHOT ? `${snapshot.slice(0, MAX_SNAPSHOT)}\n(the rest of the page was cut off)` : snapshot,
  ]
  return { ok: failure === null, text: lines.join('\n') }
}

let queue = Promise.resolve()
rmSync(SOCKET, { force: true })
createServer((request, response) => {
  let body = ''
  request.on('data', (chunk) => (body += chunk))
  request.on('end', () => {
    queue = queue.then(async () => {
      const result = await perform(JSON.parse(body)).catch((error) => ({ ok: false, text: `The browser failed: ${error.message}` }))
      response.end(JSON.stringify(result))
    })
  })
}).listen(SOCKET)
