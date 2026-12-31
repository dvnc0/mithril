import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import electronPath from 'electron'
import { chromium, expect, test as base, type Page } from '@playwright/test'
import { startMockMcp } from '../mock-mcp.ts'
import { startMockOpenAI, type Reply } from '../mock-openai.ts'

const MODELS = [...Array.from({ length: 293 }, (_, index) => `vendor/model-${String(index).padStart(3, '0')}`), 'mock-model']
const KEY = 'sk-canary-9f8e7d6c5b4a'

type Session = { page: Page; restart: () => Promise<Page>; dataDir: string; requests: { authorization: string | undefined; body: Record<string, unknown> }[] }

/**
 * Starts the real app and attaches over DevTools. Playwright's own Electron launcher forces the
 * insecure password store, which Mithril rightly refuses to use.
 */
async function openApp(dataDir: string, flags: string[] = []) {
  const child = spawn(String(electronPath), ['.', `--user-data-dir=${dataDir}`, '--remote-debugging-port=0', ...flags], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const endpoint = await new Promise<string>((resolve, reject) => {
    let log = ''
    child.stderr.on('data', (data) => {
      log += data
      const match = /DevTools listening on (ws:\S+)/.exec(log)
      if (match?.[1]) resolve(match[1])
    })
    child.on('exit', () => reject(new Error(`Mithril exited early:\n${log}`)))
  })
  const browser = await chromium.connectOverCDP(endpoint)
  const context = browser.contexts()[0]
  if (!context) throw new Error('No window')
  const page = context.pages()[0] ?? (await context.waitForEvent('page'))
  const close = async () => {
    // It may have closed itself.
    if (child.exitCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await exited
  }
  return { page, close, pid: child.pid ?? 0 }
}

const test = base.extend<{ launch: (replies: Reply[]) => Promise<Session> }>({
  launch: async ({}, use) => {
    const cleanups: (() => Promise<void> | void)[] = []
    await use(async (replies) => {
      const mock = await startMockOpenAI(replies, MODELS)
      const dataDir = mkdtempSync(join(tmpdir(), 'mithril-e2e-'))
      let app = await openApp(dataDir)
      cleanups.push(async () => {
        await app.close()
        mock.close()
        const instance = createHash('sha256').update(dataDir).digest('hex').slice(0, 8)
        const volumes = execFileSync('docker', ['volume', 'ls', '-q', '--filter', `name=mithril-${instance}-`]).toString().split('\n').filter(Boolean)
        if (volumes.length > 0) execFileSync('docker', ['volume', 'rm', ...volumes])
        rmSync(dataDir, { recursive: true, force: true })
      })
      const { page } = app
      page.setDefaultTimeout(8_000)
      await page.getByRole('button', { name: 'Custom' }).click()
      await page.getByLabel('Name').fill('Mock')
      await page.getByLabel('Base URL').fill(mock.baseUrl)
      await page.getByLabel('API key').fill(KEY)
      await page.getByRole('button', { name: 'Save provider' }).click()
      await page.getByRole('button', { name: 'New bot' }).click()
      await page.getByLabel('Name').fill('Tester')
      await page.getByRole('combobox', { name: 'Model', exact: true }).fill('mock')
      await page.getByRole('option', { name: 'mock-model' }).click()
      await page.getByRole('button', { name: 'Create bot' }).click()
      // Until the bot is saved, the form is still there, and its labels also match “Task”.
      await expect(page.getByRole('button', { name: 'Start run' })).toBeVisible()
      const restart = async () => {
        await app.close()
        app = await openApp(dataDir)
        app.page.setDefaultTimeout(8_000)
        return app.page
      }
      return { page, restart, dataDir, requests: mock.requests }
    })
    for (const cleanup of cleanups) await cleanup()
  },
})

test('create a bot, run a task in its own computer, and review the log', async ({ launch }) => {
  const { page, dataDir, requests } = await launch([{ command: 'echo "I am $(hostname)"; env' }, { text: 'Finished the job.' }])
  await page.getByLabel('Task').fill('Say who you are')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.getByText('Finished the job.')).toBeVisible()
  await expect(page.locator('.tool pre')).toContainText('I am bot')
  await expect(page.locator('.finish')).toContainText('Completed')
  await page.screenshot({ path: 'test-results/run.png' })

  await page.getByRole('button', { name: 'Run history' }).click()
  await page.getByRole('button', { name: 'Verify log' }).click()
  await expect(page.getByRole('status')).toContainText('intact')
  await page.getByText('Say who you are').click()
  await expect(page.getByText('Finished the job.')).toBeVisible()

  expect(requests[0]?.authorization).toBe(`Bearer ${KEY}`)
  await expect(page.locator('body')).not.toContainText(KEY)
  const stored = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  for (const file of stored) {
    expect(readFileSync(join(file.parentPath, file.name)).includes(KEY), `${file.name} contains the key`).toBe(false)
  }
})

test('stop ends the run and removes the container', async ({ launch }) => {
  const { page } = await launch([{ command: 'echo working; sleep 300' }])
  await page.getByLabel('Task').fill('Take forever')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.locator('.tool pre')).toContainText('working')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.locator('.finish')).toContainText('Stopped by you')
  const boxes = execFileSync('docker', ['ps', '-a', '--no-trunc', '--format', '{{.Command}} {{.Names}}', '--filter', 'name=mithril-']).toString()
  expect(boxes).not.toContain('sleep 300')
})

test('the window cannot be sent to another page', async ({ launch }) => {
  const { page } = await launch([{ text: 'ok' }])
  const before = page.url()
  await page.evaluate(() => {
    location.href = 'https://example.com/'
  })
  await page.waitForTimeout(500)
  expect(page.url()).toBe(before)
  expect(await page.evaluate(() => window.open('https://example.com/'))).toBeNull()
  for (const link of ['file:///etc/passwd', 'javascript:alert(1)', 'smb://host/x']) {
    expect(await page.evaluate((url) => window.mithril.invoke('system:openLink', url), link)).toMatchObject({ ok: false })
  }
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Tester' })).toBeVisible()
})

const SECRET = 'canary-e2e-secret-value'

test('an approval survives restarting the app, and the run continues', async ({ launch }) => {
  const { page, restart } = await launch([{ command: 'echo "deployed on $(hostname)"' }, { text: 'Deployment finished.' }])
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Shell commands').selectOption('ask')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved')).toBeVisible()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByLabel('Task').fill('Deploy it')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.getByText('Run this command?')).toBeVisible()
  await page.screenshot({ path: 'test-results/approval.png' })

  const reopened = await restart()
  await expect(reopened.getByText('Run this command?')).toBeVisible()
  await expect(reopened.locator('.tool')).toHaveCount(0)
  await reopened.getByRole('button', { name: 'Approve' }).click()
  await expect(reopened.locator('.tool pre')).toContainText('deployed on bot')
  await expect(reopened.getByText('Deployment finished.')).toBeVisible()
  await expect(reopened.locator('.finish')).toContainText('Completed')
})

test('a bot gets a stand-in for its secret and must ask before reaching a new site', async ({ launch }) => {
  const { page, dataDir, requests } = await launch([
    { command: 'echo "token is $DEMO_TOKEN"; curl -sS https://unlisted-site.example.com' },
    { text: 'Could not reach it.' },
  ])
  await page.getByRole('button', { name: 'Secrets' }).click()
  await page.getByRole('button', { name: 'Add secret' }).click()
  await page.getByLabel('Name').fill('DEMO_TOKEN')
  await page.getByLabel('Sites that may receive it').fill('api.example.com')
  await page.getByLabel('Value').fill(SECRET)
  await page.getByRole('button', { name: 'Save secret' }).click()
  await page.getByRole('button', { name: 'Tester' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('DEMO_TOKEN').check()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved')).toBeVisible()
  await page.screenshot({ path: 'test-results/settings.png', fullPage: true })
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByLabel('Task').fill('Try the site')
  await page.getByRole('button', { name: 'Start run' }).click()

  await expect(page.getByText('Let this bot reach unlisted-site.example.com?')).toBeVisible()
  await expect(page.locator('.tool pre')).toContainText(/token is mst_[0-9a-f]{32}/)
  await page.getByRole('button', { name: 'Deny' }).click()
  await expect(page.getByText('Could not reach it.')).toBeVisible()
  expect(JSON.stringify(requests.at(-1))).toContain('The user denied access to unlisted-site.example.com')
  expect(JSON.stringify(requests)).not.toContain(SECRET)
  for (const file of readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())) {
    expect(readFileSync(join(file.parentPath, file.name)).includes(SECRET), `${file.name} contains the secret`).toBe(false)
  }
})

test('the model list shows everything, whatever is already chosen, and can be searched', async ({ launch }) => {
  const { page } = await launch([{ text: 'ok' }])
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const model = page.getByRole('combobox', { name: 'Model', exact: true })
  await expect(model).toHaveValue('mock-model')
  await model.click()
  await expect(page.getByRole('listbox', { name: 'Models' }).getByRole('option')).toHaveCount(294)
  await expect(page.getByText('294 models')).toBeVisible()
  await model.fill('vendor 29')
  await expect(page.getByText('6 of 294 models match')).toBeVisible()
  await page.screenshot({ path: 'test-results/picker.png' })
  await model.press('ArrowDown')
  await model.press('Enter')
  await expect(model).toHaveValue('vendor/model-129')
})

test('attach a file, watch the browser work, take control, and get a file back', async ({ launch }) => {
  const { page, requests } = await launch([
    { command: 'cp uploads/input.html page.html && echo "Report for Ada" > report.txt' },
    { tool: { name: 'browser', input: { action: 'open', url: 'file:///workspace/page.html' } } },
    { tool: { name: 'save_artifact', input: { path: '/workspace/report.txt' } } },
    { command: 'sleep 4; echo finished waiting' },
    { tool: { name: 'browser', input: { action: 'look' } } },
    { text: 'All done.' },
  ])
  await page.locator('.composer input[type=file]').setInputFiles({
    name: 'input.html', mimeType: 'text/html', buffer: Buffer.from('<title>Invoice</title><body style="background:#2a6;height:90vh" onclick="document.body.append(\'[click]\')"><h1>Invoice 42</h1>'),
  })
  await expect(page.getByText('Attached: input.html')).toBeVisible()
  await page.getByLabel('Task').fill('Summarise it')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.locator('.tool pre', { hasText: 'Invoice 42' })).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.artifact', { hasText: 'report.txt' })).toBeVisible()
  expect(JSON.stringify(requests[0])).toContain('/workspace/uploads/input.html')

  await expect(page.locator('.screen[data-connected=true]')).toBeVisible()
  const screen = page.locator('.screen canvas')
  await screen.click()
  await page.getByRole('button', { name: 'Take control' }).click()
  await expect(page.getByRole('button', { name: 'Hand back' })).toBeVisible()
  await expect(page.locator('.tool pre', { hasText: 'finished waiting' })).toBeVisible()
  await screen.click()
  await page.waitForTimeout(500)
  await page.screenshot({ path: 'test-results/desktop.png' })
  await expect(page.getByText('All done.')).toHaveCount(0)
  await page.getByRole('button', { name: 'Hand back' }).click()
  await expect(page.getByText('All done.')).toBeVisible()
  // Only the click made while in control reached the bot's desktop.
  const seen = JSON.stringify(requests.at(-1))
  expect(seen.split('[click]')).toHaveLength(2)
  expect(seen).toContain('The user took control')
})

test('several sites are answered together', async ({ launch }) => {
  const { page, requests } = await launch([
    { tool: { name: 'request_sites', input: { hosts: ['images.example.com', 'ads.example.com'] } } },
    { text: 'Thanks.' },
  ])
  await page.getByLabel('Task').fill('Ask')
  await page.getByRole('button', { name: 'Start run' }).click()
  await page.getByLabel('ads.example.com').uncheck()
  await page.screenshot({ path: 'test-results/sites.png' })
  await page.getByRole('button', { name: 'Allow selected' }).click()
  await expect(page.getByText('Thanks.')).toBeVisible()
  const seen = JSON.stringify(requests.at(-1))
  expect(seen).toContain('images.example.com: allowed')
  expect(seen).toContain('ads.example.com: the user denied')
})

test('draw a workflow, see it as YAML, run it, and hand work to another bot', async ({ launch }) => {
  const { page, requests } = await launch([{ text: 'Counted: seven.' }, { text: 'The helper agrees.' }])
  // The bot made at launch becomes the helper.
  await page.getByRole('button', { name: 'New bot' }).click()
  await page.getByLabel('Name').fill('Flow')
  await page.getByRole('radio', { name: /Workflow/ }).check()
  await page.getByRole('combobox', { name: 'Model', exact: true }).fill('mock')
  await page.getByRole('option', { name: 'mock-model' }).click()
  await page.getByRole('button', { name: 'Steps', exact: true }).click()

  const palette = page.getByRole('toolbar', { name: 'Add a step' })
  const inspector = page.locator('.inspector')
  await palette.getByRole('button', { name: 'Command' }).click()
  await inspector.getByLabel('Command').fill('echo "seven $(echo things)" | tee count.txt')
  await inspector.getByLabel('Step name').fill('count')
  await inspector.getByLabel('Step name').press('Enter')
  await palette.getByRole('button', { name: 'Condition' }).click()
  await inspector.getByLabel('Condition', { exact: true }).fill('count.output contains "seven"')
  await palette.getByRole('button', { name: 'Agent' }).click()
  await inspector.getByLabel('Prompt').fill('Sum up: {{count.output}}')
  await palette.getByRole('button', { name: 'Approval' }).click()
  await inspector.getByLabel('Question for you').fill('Send “{{agent.output}}” to the helper?')
  await palette.getByRole('button', { name: 'Handoff' }).click()
  await inspector.getByLabel('Bot').selectOption('Tester')
  await inspector.getByLabel('Task').fill('Check {{agent.output}}')
  await inspector.getByLabel('Files to send').fill('count.txt')

  // Drag one more step in, connect it by hand, then delete it with its connection.
  await palette.getByRole('button', { name: 'File' }).dragTo(page.locator('.canvas'), { targetPosition: { x: 60, y: 60 } })
  await expect(page.getByLabel('Problems')).toContainText('file: Enter a path')
  const from = page.locator('.react-flow__node[data-id=condition] [data-handleid=false]')
  await from.dragTo(page.locator('.react-flow__node[data-id=file] .react-flow__handle-top'))
  await expect(page.locator('.react-flow__edge')).toHaveCount(5)
  await page.screenshot({ path: 'test-results/canvas.png' })
  await page.locator('.react-flow__node[data-id=file]').click()
  await page.keyboard.press('Delete')
  await expect(page.locator('.react-flow__node')).toHaveCount(5)
  await expect(page.locator('.react-flow__edge')).toHaveCount(4)
  await expect(page.getByLabel('Problems')).toHaveCount(0)

  // The same document in every view.
  await page.getByRole('button', { name: 'YAML' }).click()
  const yaml = page.getByLabel('Bot as YAML')
  await expect(yaml).toHaveValue(/provider: Mock[^]*id: count[^]*when: "true"/)
  const text = await yaml.inputValue()
  await yaml.fill(text.replace('kind: workflow', 'kind: something'))
  await expect(page.getByRole('alert')).toContainText('kind')
  await expect(page.getByRole('button', { name: 'Create bot' })).toBeDisabled()
  await yaml.fill(text.replace('name: Flow', 'name: Flow two'))
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByLabel('Name')).toHaveValue('Flow two')
  await page.getByRole('button', { name: 'YAML' }).click()
  await expect(yaml).toHaveValue(text.replace('name: Flow', 'name: Flow two'))
  await page.getByRole('button', { name: 'Create bot' }).click()

  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.getByText('Send “Counted: seven.” to the helper?')).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: 'test-results/workflow.png' })
  await page.getByRole('button', { name: 'Approve' }).click()
  await expect(page.locator('.finish')).toContainText('Completed', { timeout: 20_000 })
  await expect(page.getByText('The helper agrees.')).toBeVisible()
  expect(JSON.stringify(requests[0])).toContain('Sum up: seven things')
  expect(JSON.stringify(requests[1])).toContain('/workspace/uploads/count.txt')
  await page.getByRole('button', { name: 'Open its run' }).click()
  await expect(page.locator('.task')).toContainText('Check Counted: seven.')
  await page.getByRole('button', { name: 'Started by a handoff' }).click()
  await expect(page.getByRole('heading', { name: 'Flow two' })).toBeVisible()
})

test('an imported bot is shown for review and saved only when created', async ({ launch }) => {
  const { page } = await launch([{ text: 'ok' }])
  const file = `schemaVersion: 1
name: Imported
kind: workflow
instructions: ""
model: { provider: Elsewhere, modelId: some/model }
sandbox: { memoryMb: 1024, cpus: 1 }
limits: { maxTurns: 5, maxTokens: 10000, maxMinutes: 5 }
network: { allow: ["*.example.com"] }
policy: { shell: allow, secrets.use: ask, network.newDomain: allow }
workflow:
  steps: [{ id: hello, type: shell, command: echo hello }]
  edges: []
`
  const choose = (text: string) => page.locator('aside input[type=file]').setInputFiles({ name: 'bot.yaml', mimeType: 'application/yaml', buffer: Buffer.from(text) })
  await choose(file.replace('type: shell', 'type: native'))
  await expect(page.getByRole('alert')).toBeVisible()
  await choose(file)
  const review = page.getByRole('region', { name: 'Review imported bot' })
  await expect(review).toContainText('*.example.com')
  await expect(review).toContainText('Reach any public website without asking')
  await expect(review).toContainText('no provider called “Elsewhere”')
  await page.screenshot({ path: 'test-results/import.png' })
  await expect(page.locator('aside nav').first()).not.toContainText('Imported')
  await page.getByLabel('Provider').selectOption('Mock')
  await page.getByRole('button', { name: 'Create bot' }).click()
  await expect(page.locator('aside nav').first()).toContainText('Imported')
})

test('fall back to another model, with costs, filters, and a cost limit that needs prices', async ({ launch }) => {
  const { page, requests } = await launch([{ status: 401, body: '{"error":{"message":"out of credit"}}' }, { command: 'echo hi; exit 3' }, { text: 'Saved the day.' }])
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  // Looking at an option and going back leaves nothing behind that would block saving.
  await page.getByLabel('More models').selectOption('classifier')
  await page.getByLabel('More models').selectOption('single')
  await page.getByLabel('Instructions').fill('Be brief')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.getByLabel('More models').selectOption('fallback')
  await page.getByRole('combobox', { name: 'Other model 1' }).fill('vendor/model-007')
  await page.getByRole('option', { name: 'vendor/model-007' }).click()
  await page.getByLabel('Cost ($)').fill('5')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('alert')).toContainText('Set a price for')
  for (const index of [0, 1]) {
    await page.getByRole('button', { name: 'Set price' }).nth(index).click()
    await page.getByLabel('Input price').fill('1000')
    await page.getByLabel('Output price').fill('2000')
    await page.getByRole('button', { name: 'Save price' }).click()
    await expect(page.getByLabel('Input price')).toHaveCount(0)
  }
  await page.screenshot({ path: 'test-results/routing.png', fullPage: true })
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByLabel('Task').fill('Try')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.getByText('Saved the day.')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText(/Used because mock-model failed: .*out of credit/).first()).toBeVisible()
  await expect(page.getByLabel('Totals')).toContainText('about $0.04')
  expect(requests.map((request) => (request as unknown as { body: { model: string } }).body.model)).toEqual(['mock-model', 'vendor/model-007', 'vendor/model-007'])
  await page.getByRole('button', { name: 'Problems' }).click()
  await expect(page.getByText('Saved the day.')).toHaveCount(0)
  await expect(page.getByText(/Model call failed/)).toBeVisible()
  await page.screenshot({ path: 'test-results/timeline.png' })
})

test('pick a choice, go the way of its case, and stop as failed', async ({ launch }) => {
  const { page } = await launch([{ text: 'unused' }])
  await page.getByRole('button', { name: 'New bot' }).click()
  await page.getByLabel('Name').fill('Sorter')
  await page.getByRole('radio', { name: /Workflow/ }).check()
  await page.getByRole('combobox', { name: 'Model', exact: true }).fill('mock')
  await page.getByRole('option', { name: 'mock-model' }).click()
  await page.getByRole('group', { name: 'Limits per run' }).screenshot({ path: 'test-results/limits.png' })
  await page.getByRole('button', { name: 'Steps', exact: true }).click()
  const palette = page.getByRole('toolbar', { name: 'Add a step' })
  const inspector = page.locator('.inspector')
  await palette.getByRole('button', { name: 'Question' }).click()
  await inspector.getByLabel('Question for you').fill('What is it about?')
  await inspector.getByLabel('Choices').fill('Billing\nA "bug"')
  await palette.getByRole('button', { name: 'Switch' }).click()
  await inspector.getByLabel('Value').fill('{{question.output}}')
  await inspector.getByLabel('New case').fill('a "bg"')
  await inspector.getByLabel('New case').press('Enter')
  await inspector.getByLabel('New case').fill('billing')
  await inspector.getByRole('button', { name: 'Add', exact: true }).click()
  await palette.getByRole('button', { name: 'Stop' }).click()
  await inspector.getByLabel('Reason').fill('Cannot fix {{switch.output}}')
  // Rewording a case keeps its connection.
  await page.getByLabel('Switch step switch').click()
  await inspector.getByLabel('Case 1').fill('a "bug"')
  await inspector.getByLabel('Case 1').press('Enter')
  await expect(page.locator('.react-flow__edge')).toHaveCount(2)
  await expect(page.locator('.react-flow__edge').filter({ hasText: 'a "bug"' })).toHaveCount(1)
  await page.screenshot({ path: 'test-results/switch.png' })
  await page.getByRole('button', { name: 'Create bot' }).click()

  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('button', { name: 'Start run' }).click()
  const choices = page.getByRole('group', { name: 'Your answer' })
  await expect(choices.getByRole('button')).toHaveText(['Billing', 'A "bug"'])
  await page.screenshot({ path: 'test-results/choices.png' })
  await choices.getByRole('button', { name: 'A "bug"' }).click()
  await expect(page.locator('.finish')).toContainText('Cannot fix a "bug"')
  await expect(page.locator('.finish')).toContainText('Failed')
  await expect(page.getByRole('button', { name: /Continue from the step/ })).toHaveCount(0)
})

test('ask, remember, and show a message, then look at the memory', async ({ launch }) => {
  const { page, restart } = await launch([{ text: 'unused' }])
  await page.getByRole('button', { name: 'New bot' }).click()
  await page.getByLabel('Name').fill('Notes')
  await page.getByRole('radio', { name: /Workflow/ }).check()
  await page.getByRole('combobox', { name: 'Model', exact: true }).fill('mock')
  await page.getByRole('option', { name: 'mock-model' }).click()
  await page.getByRole('button', { name: 'Steps', exact: true }).click()
  const palette = page.getByRole('toolbar', { name: 'Add a step' })
  const inspector = page.locator('.inspector')
  await palette.getByRole('button', { name: 'Question' }).click()
  await inspector.getByLabel('Question for you').fill('Which city?')
  await palette.getByRole('button', { name: 'Memory' }).click()
  await inspector.getByLabel('Name of the memory').fill('city')
  await inspector.getByLabel('Value').fill('{{question.output}}')
  await palette.getByRole('button', { name: 'Message' }).click()
  await inspector.getByLabel('Message', { exact: true }).fill('Off to {{question.output}}!')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Run by itself').selectOption('times')
  await expect(page.getByText('Next run:')).toBeVisible()
  await page.getByRole('button', { name: 'Create bot' }).click()

  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('button', { name: 'Start run' }).click()
  await page.getByLabel('Your answer').fill('Oslo')
  await page.getByRole('button', { name: 'Answer', exact: true }).click()
  await expect(page.getByText('Off to Oslo!')).toBeVisible()
  await expect(page.locator('.finish')).toContainText('Completed')
  await page.screenshot({ path: 'test-results/steps.png' })
  const again = await restart()
  await again.getByRole('button', { name: /Notes/ }).first().click()
  await again.getByRole('button', { name: 'Memory', exact: true }).click()
  await expect(again.getByLabel('Memories')).toContainText('Oslo')
  await again.getByRole('button', { name: 'Forget city' }).click()
  await expect(again.getByText('Nothing yet.')).toBeVisible()
})

test('connect a server with a key, choose its tools, and let an agent use one', async ({ launch }) => {
  const mcp = await startMockMcp({ key: { header: 'Authorization', value: 'Bearer canary-mcp-key-1' } })
  const { page, requests } = await launch([
    { tool: { name: 'tracker__create_issue', input: { title: 'Broken door' } } },
    { text: '## Report\n\n- Made **one** issue\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n[Site](https://evil.example/x) <img src=x onerror=alert(1)>' },
  ])
  await page.getByRole('button', { name: 'Connections' }).click()
  await page.getByRole('button', { name: 'Add connection' }).click()
  await page.getByLabel('Name').fill('tracker')
  await page.getByLabel('Address').fill(mcp.url)
  await page.getByLabel('How to sign in').selectOption('key')
  await page.getByRole('textbox', { name: /^API key/ }).fill('canary-mcp-key-1')
  await page.getByRole('button', { name: 'Save and connect' }).click()
  await expect(page.getByLabel('Tools')).toContainText('create_issue')
  await page.screenshot({ path: 'test-results/connection.png' })
  await page.getByRole('button', { name: 'Tester' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('checkbox', { name: /tracker/ }).check()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByLabel('Task').fill('Report the door')
  await page.getByLabel('Task').press('Control+Enter')
  await expect(page.getByText('Use this connected tool?')).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: 'test-results/tool-approval.png' })
  await page.getByRole('button', { name: 'Approve' }).click()
  await expect(page.getByRole('heading', { name: 'Report' })).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.markdown table')).toBeVisible()
  await expect(page.locator('.markdown img, .markdown a')).toHaveCount(0)
  await page.screenshot({ path: 'test-results/markdown.png' })
  expect(mcp.calls).toEqual([{ name: 'create_issue', arguments: { title: 'Broken door' } }])
  expect(JSON.stringify(requests)).not.toContain('canary-mcp-key-1')
  await expect(page.locator('body')).not.toContainText('canary-mcp-key-1')
  mcp.close()
})

test('open the bot’s computer without a run, and close it', async ({ launch }) => {
  const { page } = await launch([{ text: 'unused' }])
  await page.getByRole('button', { name: 'Open computer' }).click()
  await expect(page.locator('.screen[data-connected=true]')).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: 'test-results/visit-empty.png' })
  await page.getByRole('button', { name: 'Open files' }).click()
  await page.waitForTimeout(1500)
  await page.screenshot({ path: 'test-results/visit-files.png' })
  await page.getByRole('button', { name: 'Open terminal' }).click()
  await page.getByRole('button', { name: 'Open browser' }).click()
  await expect(page.getByRole('button', { name: 'Open browser' })).toBeEnabled({ timeout: 20_000 })
  await page.waitForTimeout(500)
  await page.screenshot({ path: 'test-results/visit.png' })
  await page.getByRole('button', { name: 'Close computer' }).click()
  await expect(page.locator('.finish')).toContainText('You closed the computer', { timeout: 20_000 })
})

test('write TypeScript in a workflow, insert values by clicking, and keep unsaved edits safe', async ({ launch }) => {
  const { page } = await launch([{ text: 'unused' }])
  await page.getByRole('button', { name: 'New bot' }).click()
  await page.getByLabel('Name').fill('Coder')
  await page.getByRole('radio', { name: /Workflow/ }).check()
  await page.getByRole('combobox', { name: 'Model', exact: true }).fill('mock')
  await page.getByRole('option', { name: 'mock-model' }).click()
  await page.getByRole('button', { name: 'Steps', exact: true }).click()
  const palette = page.getByRole('toolbar', { name: 'Add a step' })
  const inspector = page.locator('.inspector')
  await palette.getByRole('button', { name: 'TypeScript' }).click()
  await inspector.getByLabel('Code').fill('const n: number = 6 * 7\nreturn `**${n}** for ` + ')
  await inspector.getByRole('button', { name: 'task', exact: true }).click()
  await expect(inspector.getByLabel('Code')).toHaveValue(/for ` \+ task$/)
  await palette.getByRole('button', { name: 'Message' }).click()
  await inspector.getByRole('button', { name: 'code.output' }).click()
  await expect(inspector.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('{{code.output}}')
  await page.screenshot({ path: 'test-results/builder.png' })
  // Leaving is refused while the confirmation is dismissed.
  page.once('dialog', (dialog) => void dialog.dismiss())
  await page.getByRole('button', { name: 'Run history' }).click()
  await expect(inspector).toBeVisible()
  await page.getByRole('button', { name: 'Create bot' }).click()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByLabel('Task').fill('Ada')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.locator('.message strong')).toHaveText('42', { timeout: 20_000 })
  await expect(page.locator('.message')).toContainText('for Ada')
  await page.screenshot({ path: 'test-results/code-run.png' })
})

const cliIn = (dataDir: string) => async (...args: string[]) => {
  const { stdout } = await promisify(execFile)(process.execPath, ['src/cli/index.ts', ...args], { env: { ...process.env, MITHRIL_DATA_DIR: dataDir } })
  return stdout
}

test('build, run, approve and inspect a bot from the command line, with the window keeping up', async ({ launch }) => {
  const { page, dataDir } = await launch([
    { command: 'echo secret > .env; cat .env' }, { command: 'echo hello > note.txt' }, { tool: { name: 'save_artifact', input: { path: 'note.txt' } } }, { text: 'All done.' },
  ])
  const cli = cliIn(dataDir)
  const yaml = 'name: Built\nmodel: { provider: Mock, modelId: mock-model }\npolicy: { shell: ask }\ncommands: { never: ["*.env"] }\n'
  await cli('bot', 'save', '--yaml', yaml)
  await page.getByRole('button', { name: 'Built' }).click()

  type Report = { run: string; status: string; answer: string; needsDecision?: { approval: string }[]; files?: { name: string }[] }
  const started = JSON.parse(await cli('run', 'start', 'Built', 'Write a note', '--wait-sec', '60', '--json')) as Report
  await expect(page.getByLabel('Totals')).toContainText('Started by the command line')
  // The banned command was refused without asking, and the next one asks.
  const [decision] = started.needsDecision ?? []
  expect(decision).toBeTruthy()
  await expect(page.getByLabel('Approval needed')).toContainText('echo hello > note.txt')
  await page.screenshot({ path: 'test-results/cli-run.png' })
  await cli('approval', 'decide', decision?.approval ?? '', 'approve')
  const done = JSON.parse(await cli('run', 'wait', started.run, '--wait-sec', '60', '--json')) as Report
  expect(done).toMatchObject({ status: 'completed', answer: 'All done.', files: [{ name: 'note.txt' }] })
  await expect(page.getByText('The command line approved')).toBeVisible()
  await expect(page.locator('.timeline')).toContainText('blocked commands matching')

  const saved = join(dataDir, 'saved.txt')
  await cli('run', 'save-file', started.run, 'note.txt', '--save-to', saved)
  expect(readFileSync(saved, 'utf8')).toBe('hello\n')

  // A change made elsewhere reaches a bot that is open in the editor.
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await cli('bot', 'save', '--yaml', `${yaml}instructions: Changed outside\n`, '--bot', 'Built')
  await expect(page.getByLabel('Instructions')).toHaveValue('Changed outside')
  await page.screenshot({ path: 'test-results/command-rules.png' })
  expect(await cli('log', 'verify')).toContain('ok: true')
})

test('an assistant can use a bot’s computer from the command line', async ({ launch }) => {
  const { dataDir } = await launch([{ text: 'unused' }])
  const cli = cliIn(dataDir)
  const { run } = JSON.parse(await cli('computer', 'open', 'Tester', '--json')) as { run: string }
  expect(await cli('computer', 'shell', run, 'hostname; pwd')).toContain('bot\n/workspace')
  await cli('computer', 'launch', run, 'files')
  const { path } = JSON.parse(await cli('computer', 'screen', run, '--json')) as { path: string }
  expect(readFileSync(path).subarray(0, 3).toString('hex')).toBe('ffd8ff')
  await expect(cli('computer', 'browser', run, 'open', '--url', 'https://unlisted.dev/')).rejects.toThrow(/failed/)
  expect(await cli('run', 'stop', run)).toContain('status: completed')
})

test('the help page explains the command line and MCP, with commands that work', async ({ launch }) => {
  const { page, dataDir } = await launch([{ text: 'unused' }])
  await page.getByRole('button', { name: 'Help', exact: true }).click()
  const setup = page.getByRole('group', { name: 'Claude Code setup' })
  await expect(setup).toContainText('claude mcp add --scope user mithril -- node /')
  await page.screenshot({ path: 'test-results/help.png' })
  const command = (await setup.locator('pre').innerText()).split(' -- ')[1]?.split(' ') ?? []
  const child = spawn(command[0] ?? '', command.slice(1), { env: { ...process.env, MITHRIL_DATA_DIR: dataDir }, stdio: ['pipe', 'pipe', 'inherit'] })
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bot_list', arguments: {} } })}\n`)
  const [reply] = (await once(child.stdout, 'data')) as [Buffer]
  child.stdin.end()
  expect(reply.toString()).toContain('Tester')
  await page.getByText('run start', { exact: true }).click()
  await expect(page.getByText('mithril run start <bot> [task]')).toBeVisible()
  const examples = page.getByRole('group', { name: 'Command examples' })
  await examples.getByRole('button', { name: 'Copy' }).click()
  await expect(examples.getByRole('button', { name: 'Copied' })).toBeVisible()
  await page.getByRole('heading', { name: 'Use the command line' }).scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'test-results/help-more.png' })
})

test('link a folder, review a change to a file, go back a version, and keep projects apart', async ({ launch }) => {
  const { page, dataDir } = await launch([{ text: 'unused' }])
  page.on('dialog', (dialog) => void dialog.accept())
  const cli = cliIn(dataDir)
  const folder = mkdtempSync(join(tmpdir(), 'mithril-bots-'))
  const file = join(folder, 'tester.yaml')
  try {
    await cli('workspace', 'save', 'Personal', '--folder', folder)
    expect(readFileSync(file, 'utf8')).toContain('name: Tester')

    // Harmless changes arrive by themselves.
    writeFileSync(file, `# Kept\n${readFileSync(file, 'utf8').replace(/^instructions: .*$/m, 'instructions: Written in the file')}`)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(page.getByLabel('Instructions')).toHaveValue('Written in the file')

    // More access waits.
    writeFileSync(file, readFileSync(file, 'utf8').replace('allow: []', 'allow: [new.dev]'))
    await page.getByRole('button', { name: '1 file needs you' }).click()
    const card = page.getByRole('region', { name: 'tester.yaml' })
    await expect(card).toContainText('May reach new sites: new.dev')
    await page.screenshot({ path: 'test-results/folder-review.png' })
    expect(await cli('folder', 'status')).toContain('May reach new sites: new.dev')
    await card.getByRole('button', { name: 'Use the file' }).click()
    await expect(page.getByText('1 bot matches its file.')).toBeVisible()

    // Going back updates the file, and leaves the comment.
    await page.getByRole('button', { name: 'Tester' }).click()
    await page.getByRole('button', { name: 'History', exact: true }).click()
    await expect(page.getByText('Current, from its file')).toBeVisible()
    await page.locator('.list button').nth(1).click()
    await expect(page.getByLabel('Changes')).toContainText('+ instructions: Written in the file')
    await page.screenshot({ path: 'test-results/history.png' })
    await page.getByRole('button', { name: 'Restore this version' }).click()
    await expect(page.getByText('Current, restored')).toBeVisible()
    await expect.poll(() => readFileSync(file, 'utf8')).not.toContain('new.dev')
    expect(readFileSync(file, 'utf8')).toMatch(/^# Kept/)

    // Another project starts empty, and a bot can move there.
    await page.getByLabel('Workspace', { exact: true }).selectOption('New workspace…')
    await page.getByLabel('Name').fill('Work')
    await page.getByRole('button', { name: 'Create workspace' }).click()
    await expect(page.getByRole('heading', { name: 'Work' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Tester' })).toHaveCount(0)
    await page.screenshot({ path: 'test-results/workspace.png' })
    await page.getByLabel('Workspace', { exact: true }).selectOption('Personal')
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByLabel('Move to another workspace').selectOption('Work')
    await expect(page.getByRole('button', { name: 'Tester' })).toHaveCount(0)
    await page.getByLabel('Workspace', { exact: true }).selectOption('Work')
    await expect(page.getByRole('button', { name: 'Tester' })).toBeVisible()
    expect(readdirSync(folder)).toEqual([])
    expect(await cli('log', 'verify')).toContain('ok: true')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('choose to keep running in the background, and what happens when a scheduled run is missed or fails', async ({ launch }) => {
  const { page, dataDir } = await launch([{ text: 'unused' }])
  const cli = cliIn(dataDir)
  await page.getByRole('button', { name: 'Preferences' }).click()
  await expect(page.getByLabel('Start when I log in')).toBeDisabled()
  await page.getByLabel('Keep running when the window is closed').check()
  await expect(page.getByLabel('Start when I log in')).toBeEnabled()
  await page.screenshot({ path: 'test-results/preferences.png' })
  await expect.poll(() => cli('app', 'settings')).toContain('background: true')

  await page.getByRole('button', { name: 'Tester' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Run by itself').selectOption('interval')
  await page.getByLabel('Task for scheduled runs').fill('go')
  await page.getByLabel('If a run is missed').selectOption('late')
  await page.getByLabel('If a run fails').selectOption('2')
  await page.getByLabel('Run by itself').scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'test-results/schedule.png' })
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  expect(await cli('bot', 'get', 'Tester')).toMatch(/catchUp: true\n +retries: 2/)
})

/** Asks the window system, since a page cannot tell whether its window is hidden. */
const windowsOf = (pid: number) =>
  promisify(execFile)('xdotool', ['search', '--onlyvisible', '--all', '--pid', String(pid), '--name', '^Mithril$']).then(({ stdout }) => stdout.split('\n').filter(Boolean), () => [])

/** What a click on the window's close button sends. */
const CLOSE_WINDOW = `
import sys
from Xlib import X, display, protocol
d = display.Display()
w = d.create_resource_object('window', int(sys.argv[1]))
e = protocol.event.ClientMessage(window=w, client_type=d.intern_atom('_NET_CLOSE_WINDOW'), data=(32, [X.CurrentTime, 2, 0, 0, 0]))
d.screen().root.send_event(e, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
d.sync()
`
const canCloseWindows = () => {
  try {
    execFileSync('python3', ['-c', 'import Xlib'], { stdio: 'ignore' })
    return Boolean(process.env['DISPLAY']) && existsSync('/usr/bin/xdotool')
  } catch {
    return false
  }
}

test('closing the window leaves Mithril running if the user wants, and starting it again shows it', async () => {
  test.skip(!canCloseWindows(), 'Needs X11, xdotool and python3-xlib')
  const dataDir = mkdtempSync(join(tmpdir(), 'mithril-e2e-'))
  const cli = cliIn(dataDir)
  const isUp = () => expect.poll(() => cli('app', 'settings').catch(() => '')).toContain('background')
  let app = await openApp(dataDir)
  try {
    await isUp()
    await cli('app', 'settings', '--background', 'on')
    await expect.poll(() => windowsOf(app.pid)).toHaveLength(1)
    const [id = ''] = await windowsOf(app.pid)
    await promisify(execFile)('python3', ['-c', CLOSE_WINDOW, id])
    await expect.poll(() => windowsOf(app.pid)).toEqual([])
    expect(await cli('app', 'settings')).toContain('background: true')

    const startAgain = async () => void (await once(spawn(String(electronPath), ['.', `--user-data-dir=${dataDir}`], { stdio: 'ignore' }), 'exit'))
    await startAgain()
    await expect.poll(() => windowsOf(app.pid)).toHaveLength(1)

    await app.close()
    app = await openApp(dataDir, ['--background'])
    await isUp()
    expect(await windowsOf(app.pid)).toEqual([])
    await startAgain()
    await expect.poll(() => windowsOf(app.pid)).toHaveLength(1)
  } finally {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('messages about bots reach the user through a web request', async ({ launch }) => {
  const seen: string[] = []
  const site = createServer((request, response) => {
    let body = ''
    request.on('data', (data) => (body += String(data)))
    request.on('end', () => {
      seen.push(body)
      response.end('ok')
    })
  })
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  const mcp = await startMockMcp()
  try {
    const { page, dataDir } = await launch([{ text: 'All done here.' }])
    await page.getByRole('button', { name: 'Manage workspace' }).click()
    await page.getByLabel('Send through').selectOption('web')
    await page.getByLabel('Address').fill(`http://127.0.0.1:${(site.address() as AddressInfo).port}/topic`)
    await page.getByLabel('Body').fill('{"text": {{message}}}')
    await page.getByRole('button', { name: 'Save notifications' }).click()
    await expect(page.getByRole('alert')).toContainText('not valid JSON')
    await page.getByLabel('Body').fill('{"text": "{{message}}"}')
    await page.getByLabel('A run finishes').check()
    await page.getByRole('button', { name: 'Save notifications' }).click()
    await page.getByRole('button', { name: 'Send a test' }).click()
    await expect(page.getByText('Test sent')).toBeVisible()
    await page.getByLabel('Send through').scrollIntoViewIfNeeded()
    await page.screenshot({ path: 'test-results/notifications.png', fullPage: true })
    expect(await cliIn(dataDir)('notify', 'show', 'Personal')).toContain('finished')

    await page.getByRole('button', { name: 'Tester' }).click()
    await page.getByLabel('Task').fill('Work')
    await page.getByRole('button', { name: 'Start run' }).click()
    await expect.poll(() => seen.map((body) => (JSON.parse(body) as { text: string }).text)).toEqual(['Test from Mithril\nYour bots can reach you here.', 'Tester finished\nAll done here.'])
    await expect(page.getByText('Sent you a message through 127.0.0.1')).toBeVisible()

    await cliIn(dataDir)('connection', 'save', 'tracker', mcp.url, '--auth', 'none')
    await page.getByRole('button', { name: 'Manage workspace' }).click()
    await page.getByLabel('Send through').selectOption('tool')
    await page.getByRole('combobox', { name: 'Connection' }).selectOption('tracker')
    await page.getByRole('combobox', { name: 'Tool' }).selectOption('create_issue')
    await page.getByRole('textbox', { name: /^title/ }).fill('{{title}}')
    await page.getByRole('button', { name: 'Save notifications' }).click()
    await page.getByRole('button', { name: 'Send a test' }).click()
    await expect(page.getByText('Test sent')).toBeVisible()
    await page.screenshot({ path: 'test-results/notifications-tool.png' })
    expect(mcp.calls).toEqual([{ name: 'create_issue', arguments: { title: 'Test from Mithril' } }])
  } finally {
    mcp.close()
    site.closeAllConnections()
    site.close()
  }
})

test('answer a bot from elsewhere with the code in its message', async ({ launch }) => {
  // Keeps messages and gives them back as lines of JSON, like ntfy.
  const messages: string[] = []
  const site = createServer((request, response) => {
    let body = ''
    request.on('data', (data) => (body += String(data)))
    request.on('end', () => {
      if (request.method === 'POST') messages.push(body)
      response.end(messages.map((message) => `${JSON.stringify({ event: 'message', message })}\n`).join(''))
    })
  })
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  const topic = `http://127.0.0.1:${(site.address() as AddressInfo).port}/topic`
  try {
    const { page, dataDir } = await launch([{ command: 'echo "ran on $(hostname)"' }, { text: 'All done here.' }])
    const cli = cliIn(dataDir)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByLabel('Shell commands').selectOption('ask')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByText('Saved', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Manage workspace' }).click()
    await page.getByLabel('Send through').selectOption('web')
    await page.getByLabel('Address').fill(topic)
    await page.getByLabel('Let me answer from there').selectOption('web')
    await page.getByRole('group', { name: 'Where to read answers' }).getByLabel('Address').fill(`${topic}/json?poll=1`)
    await page.getByRole('button', { name: 'Save notifications' }).click()
    await page.getByRole('button', { name: 'Send a test' }).click()
    await expect(page.getByText('Test sent')).toBeVisible()
    await page.getByRole('button', { name: 'Read answers now' }).click()
    await expect(page.getByLabel('Found')).toContainText('Test from Mithril')
    await page.getByLabel('Let me answer from there').scrollIntoViewIfNeeded()
    await page.screenshot({ path: 'test-results/answers.png' })

    await page.getByRole('button', { name: 'Tester' }).click()
    await page.getByLabel('Task').fill('Work')
    await page.getByRole('button', { name: 'Start run' }).click()
    await expect(page.getByText('Run this command?')).toBeVisible()
    await expect.poll(() => messages.at(-1)).toMatch(/\[\w{6}\] Wants to run: echo/)
    const code = /\[(\w{6})\]/.exec(messages.at(-1) ?? '')?.[1] ?? ''
    await cli('notify', 'read', 'Personal')
    await expect(page.getByText('Run this command?')).toBeVisible()

    messages.push(`Yes ${code.toLowerCase()}`)
    await cli('notify', 'read', 'Personal')
    await expect(page.getByText(/Your message approved/)).toBeVisible()
    await expect(page.getByText('All done here.')).toBeVisible()
    await page.screenshot({ path: 'test-results/answered.png' })
    await expect(page.locator('body')).not.toContainText(code)
  } finally {
    site.closeAllConnections()
    site.close()
  }
})

test('a new file in a folder starts the bot with a copy of it', async ({ launch }) => {
  const { page, dataDir } = await launch([{ command: 'cat /workspace/uploads/new.txt' }, { text: 'Read it.' }])
  const folder = mkdtempSync(join(tmpdir(), 'mithril-inbox-'))
  const cli = cliIn(dataDir)
  try {
    writeFileSync(join(folder, 'old.txt'), 'old')
    const file = join(dataDir, 'tester.yaml')
    writeFileSync(file, (await cli('bot', 'get', 'Tester')).replace('trigger: null', `trigger: { type: folder, folder: ${folder}, match: "*.txt", task: Read it }`))
    await cli('bot', 'save', file, '--bot', 'Tester')
    expect(await cli('bot', 'check-trigger', 'Tester')).toContain('old.txt')

    await page.getByRole('button', { name: 'Tester' }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Check now' }).click()
    await expect(page.getByLabel('Found')).toContainText('1 matching files')
    await page.getByLabel('Start when there is news').scrollIntoViewIfNeeded()
    await page.screenshot({ path: 'test-results/trigger.png' })
    await page.getByRole('button', { name: 'Run', exact: true }).click()

    // The first look, which takes note of what is there, may still be ahead.
    await page.waitForTimeout(5500)
    writeFileSync(join(folder, 'new.txt'), 'fresh news')
    writeFileSync(join(folder, 'skipped.pdf'), 'no')
    await expect(page.locator('.tool pre')).toContainText('fresh news', { timeout: 25_000 })
    await expect(page.locator('.finish')).toContainText('Completed')
    await expect(page.getByText('Started by its trigger')).toBeVisible()
    expect((await cli('run', 'list')).match(/Read it/g)).toHaveLength(1)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a trigger can watch a connection the bot may use', async ({ launch }) => {
  const mcp = await startMockMcp()
  try {
    const { page, dataDir } = await launch([{ text: 'unused' }])
    await cliIn(dataDir)('connection', 'save', 'tracker', mcp.url, '--auth', 'none')
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('group', { name: 'Connections' }).getByRole('checkbox', { name: /tracker/ }).check()
    await page.getByLabel('Start when there is news').selectOption('tool')
    const trigger = page.getByRole('group', { name: 'Trigger' })
    await trigger.getByRole('combobox', { name: 'Connection' }).selectOption('tracker')
    await trigger.getByRole('combobox', { name: 'Tool' }).selectOption('create_issue')
    await trigger.getByRole('textbox', { name: /^title/ }).fill('ping')
    await trigger.getByLabel('Task for triggered runs').fill('Look at {{new}}')
    await trigger.getByLabel('Start a run').selectOption('each')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByText('Saved', { exact: true })).toBeVisible()
    await trigger.getByRole('button', { name: 'Check now' }).click()
    await expect(trigger.getByRole('alert')).toContainText('not JSON')
    await trigger.getByLabel('Start a run').selectOption('change')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await trigger.getByRole('button', { name: 'Check now' }).click()
    await expect(trigger.getByLabel('Found')).toContainText('Created **ping**')
    await page.screenshot({ path: 'test-results/trigger-tool.png' })
    expect(mcp.calls[0]).toEqual({ name: 'create_issue', arguments: { title: 'ping' } })
  } finally {
    mcp.close()
  }
})

test('make a test of a run, change the bot, and see which version passed', async ({ launch }) => {
  const { page, dataDir } = await launch([
    { text: 'The sky is blue.' },
    { command: 'ls -A /workspace; echo left > /workspace/mine.txt' }, { text: 'The sky is blue.' }, { text: 'PASS: it names the colour.' },
    { command: 'ls -A /workspace' }, { text: 'The sky is green.' },
  ])
  const cli = cliIn(dataDir)
  await page.getByLabel('Task').fill('What colour is the sky?')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.locator('.finish')).toContainText('Completed', { timeout: 20_000 })
  await page.getByRole('button', { name: 'Make a test of it' }).click()
  await page.getByLabel('Answer must say').fill('blue')
  await page.getByLabel('What a good answer is like').fill('Names the colour')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await page.getByRole('button', { name: 'Run all tests' }).click()
  await expect(page.getByText('1 of 1 passed as the bot is now')).toBeVisible({ timeout: 25_000 })
  await page.screenshot({ path: 'test-results/tests.png' })
  await page.getByRole('button', { name: 'Open its run' }).click()
  await expect(page.locator('.finish').first()).toContainText('Test passed')
  await page.screenshot({ path: 'test-results/test-run.png' })

  const file = join(dataDir, 'tester.yaml')
  writeFileSync(file, (await cli('bot', 'get', 'Tester')).replace(/^instructions: .*$/m, 'instructions: Be odd'))
  await cli('bot', 'save', file, '--bot', 'Tester')
  expect(await cli('bot', 'test-results', 'Tester')).toContain('changed since')
  const outcome = await cli('bot', 'test', 'Tester')
  expect(outcome).toContain('not passed')
  expect(outcome).toContain('does not say “blue”')
  // The second test did not find what the first one left.
  const second = JSON.parse(await cli('run', 'list', '--json')) as { id: string }[]
  expect(await cli('run', 'log', second[0]?.id ?? '')).not.toContain('mine.txt')
  await page.getByRole('button', { name: 'History', exact: true }).click()
  await expect(page.getByText('0 of 1 tests passed')).toBeVisible()
  // The version before it had the test differs only in that, so it shares the result.
  await expect(page.getByText('1 of 1 tests passed')).toHaveCount(2)
  await page.screenshot({ path: 'test-results/test-history.png' })
  const instance = createHash('sha256').update(dataDir).digest('hex').slice(0, 8)
  await expect.poll(() => execFileSync('docker', ['volume', 'ls', '-q', '--filter', `name=mithril-${instance}-ws-test-`]).toString()).toBe('')
})

test('see what bots cost, limit it, and go back to a backup', async ({ launch }) => {
  const { page, restart, dataDir } = await launch([{ command: 'echo then > /workspace/state.txt' }, { text: 'Done.' }, { command: 'cat /workspace/state.txt' }, { text: 'Read.' }])
  const cli = cliIn(dataDir)
  const folder = mkdtempSync(join(tmpdir(), 'mithril-backups-'))
  try {
    await cli('provider', 'set-price', 'Mock', 'mock-model', '100000', '100000')
    await cli('run', 'start', 'Tester', 'Write it', '--wait-sec', '30')
    expect(await cli('spending', 'show')).toContain('costUsd: 3')
    await page.getByRole('button', { name: 'Spending' }).click()
    await expect(page.getByLabel('Total')).toHaveText('$3.00')
    await page.getByLabel('Limit per month ($)').fill('3')
    await page.getByRole('button', { name: 'Save limit' }).click()
    await expect(page.getByText('$3.00 of $3.00 used this month')).toBeVisible()
    await page.screenshot({ path: 'test-results/spending.png' })
    await expect(cli('run', 'start', 'Tester', 'More')).rejects.toThrow('reached the limit')
    await cli('app', 'settings', '--monthly-cap-usd', '0')

    await page.getByRole('button', { name: 'Preferences' }).click()
    await expect(page.getByText('Computer of Tester')).toBeVisible({ timeout: 20_000 })
    await page.getByLabel('Screenshots').selectOption('30')
    await page.getByRole('button', { name: 'Delete old ones now' }).click()
    await expect(page.getByText('Nothing is old enough')).toBeVisible()
    await page.screenshot({ path: 'test-results/storage.png' })

    await cli('backup', 'create', folder)
    const backup = join(folder, readdirSync(folder)[0] ?? '')
    await cli('bot', 'delete', 'Tester', '--yes')
    expect(await cli('bot', 'list')).not.toContain('Tester')
    expect(await cli('backup', 'restore', backup, '--yes')).toContain('closing')
    await expect.poll(() => existsSync(join(dataDir, 'control.sock'))).toBe(false)

    const again = await restart()
    await expect(again.getByRole('button', { name: 'Tester' })).toBeVisible()
    expect(await cli('workspace', 'list')).toContain('schedulesPaused: true')
    await cli('run', 'start', 'Tester', 'Read it', '--wait-sec', '30')
    await again.getByRole('button', { name: 'Tester' }).click()
    await expect(again.locator('.tool pre')).toContainText('then')
    expect(await cli('log', 'verify')).toContain('ok: true')
    expect(existsSync(join(dataDir, 'restore'))).toBe(false)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('talk to a bot while it works, stop it asking for one command, and follow up afterwards', async ({ launch }) => {
  const { page, requests } = await launch([{ command: 'echo one' }, { text: 'The long report.' }, { command: 'echo one' }, { text: 'The short report.' }])
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Shell commands').selectOption('ask')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByLabel('Task').fill('Write a report')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.getByLabel('Approval needed')).toContainText('echo one', { timeout: 20_000 })
  await page.getByLabel('Message to the bot').fill('Mention the owls')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByText('The bot reads this before its next step')).toBeVisible()
  await page.screenshot({ path: 'test-results/talk.png' })
  await page.getByRole('button', { name: 'Always allow' }).click()
  await expect(page.locator('.finish')).toContainText('Completed', { timeout: 20_000 })
  expect(JSON.stringify(requests[1])).toContain('Mention the owls')

  await page.getByLabel('Follow up on this run').fill('Now make it shorter')
  await page.getByRole('button', { name: 'Follow up' }).click()
  await expect(page.getByText('The short report.')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByLabel('Approval needed')).toHaveCount(0)
  for (const part of ['Write a report', 'The long report.', 'Now make it shorter']) expect(JSON.stringify(requests[2])).toContain(part)
  await page.screenshot({ path: 'test-results/follow-up.png' })
  await page.getByRole('button', { name: 'Goes on from an earlier run' }).click()
  await expect(page.getByText('The long report.')).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByLabel(/^Commands/)).toHaveValue('echo one')
})

test('do steps for each item, take the way for failures, try a step, and continue a run after fixing it', async ({ launch }) => {
  const { page, dataDir } = await launch([{ text: 'ok' }])
  const cli = cliIn(dataDir)
  const flow = (last: string) => JSON.stringify({
    name: 'Lists', kind: 'workflow', model: { provider: 'Mock', modelId: 'mock-model' },
    workflow: {
      steps: [
        { id: 'all', type: 'each', items: '["ant", "bee"]' },
        { id: 'check', type: 'shell', command: 'echo "saw {{all.item}}"; test "{{all.item}}" = ant' },
        { id: 'sorry', type: 'message', text: 'No {{all.item}}: {{check.error}}' },
        { id: 'last', type: 'shell', command: last },
      ],
      edges: [{ from: 'all', to: 'check', when: 'item' }, { from: 'check', to: 'sorry', when: 'error' }, { from: 'all', to: 'last', when: 'done' }],
    },
  })
  await cli('bot', 'save', '--yaml', flow('false'))
  await page.getByRole('button', { name: 'Lists' }).click()
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.locator('.finish')).toContainText('Failed', { timeout: 20_000 })
  await expect(page.getByText('No bee: the command failed')).toBeVisible()
  await expect(page.getByText('Item 2: bee')).toBeVisible()
  await page.screenshot({ path: 'test-results/each.png' })

  await cli('bot', 'save', '--bot', 'Lists', '--yaml', flow('echo "fixed {{all.output}}"'))
  await page.getByRole('button', { name: 'Continue from the step that ended it' }).click()
  await expect(page.locator('.finish').last()).toContainText('Completed', { timeout: 20_000 })
  await expect(page.locator('.tool pre').last()).toContainText('fixed ["saw ant')

  await page.getByRole('button', { name: 'Steps', exact: true }).click()
  await page.locator('.react-flow__node[data-id=check]').click()
  const inspector = page.locator('.inspector')
  await inspector.getByText('Try this step').click()
  await inspector.getByRole('textbox', { name: 'all.item' }).fill('ant')
  await inspector.getByRole('button', { name: 'Try it' }).click()
  await expect(inspector.getByText('It worked.')).toBeVisible({ timeout: 20_000 })
  await expect(inspector.locator('.try-step')).toContainText('saw ant')
  await page.screenshot({ path: 'test-results/try-step.png' })
  await inspector.getByLabel('Extra tries if it fails').fill('1')
  await expect(inspector.getByText('can do it twice')).toBeVisible()
  await inspector.getByLabel('Seconds between tries').fill('0')
  await inspector.getByRole('textbox', { name: 'all.item' }).fill('cat')
  await inspector.getByRole('button', { name: 'Try it' }).click()
  await expect(inspector.locator('.try-step')).toContainText('the command failed', { timeout: 20_000 })
  await page.screenshot({ path: 'test-results/retries.png' })
  await inspector.getByRole('button', { name: 'Open the run' }).click()
  await expect(page.getByText('Try 1 failed, so the step starts over')).toBeVisible()
  const tried = JSON.parse(await cli('bot', 'try-step', 'Lists', 'sorry', '--value', 'all.item=cat', '--value', 'check.error=gone', '--json')) as { values: object }
  expect(tried.values).toEqual({ output: 'No cat: gone' })
  expect(await cli('log', 'verify')).toContain('ok: true')
})

test('set up web search, and let a bot use it after asking', async ({ launch }) => {
  const seen: string[] = []
  const site = createServer((request, response) => {
    seen.push(request.url ?? '')
    response.end(JSON.stringify({ results: [{ title: 'Owls at night', url: 'https://owl.dev', content: 'They fly quietly' }] }))
  })
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  try {
    const { page, requests } = await launch([{ tool: { name: 'web_search', input: { query: 'quiet owls' } } }, { text: 'Owls are quiet.' }])
    await page.getByRole('button', { name: 'Connections' }).click()
    await page.getByLabel('Service').selectOption('searxng')
    await page.getByLabel('Server address').fill(`http://127.0.0.1:${(site.address() as AddressInfo).port}`)
    await page.getByRole('button', { name: 'Save and test search' }).click()
    await expect(page.getByText('Web search works')).toBeVisible()
    await page.screenshot({ path: 'test-results/search.png' })
    await page.getByRole('button', { name: 'Tester' }).click()
    await page.getByLabel('Task').fill('Look up owls')
    await page.getByRole('button', { name: 'Start run' }).click()
    await expect(page.getByLabel('Approval needed')).toContainText('Search the web: quiet owls', { timeout: 20_000 })
    expect(seen).toHaveLength(1)
    await page.getByRole('button', { name: 'Approve' }).click()
    await expect(page.getByText('Owls are quiet.')).toBeVisible({ timeout: 20_000 })
    expect(seen[1]).toContain('quiet+owls')
    expect(JSON.stringify(requests[1])).toContain('They fly quietly')
  } finally {
    site.close()
  }
})

test('plan a bot in the chat, approve it, create it, and have it changed', async ({ launch }) => {
  const yaml = (instructions: string) => `name: Owl digest\nmodel: { provider: Mock, modelId: mock-model }\ninstructions: ${instructions}\nnetwork: { allow: [owl.dev] }\n`
  const { page, restart, requests } = await launch([
    { text: 'Which **site** should it read?' },
    { tool: { name: 'propose_plan', input: { title: 'Owl digest', plan: '1. Open owl.dev\n2. Sum it up' } } },
    { text: 'Have a look at the plan.' },
    { tool: { name: 'propose_bot', input: { yaml: `${yaml('Sum up')}secrets: [MISSING]\n` } } },
    { tool: { name: 'propose_bot', input: { yaml: yaml('Sum up the news about owls') } } },
    { text: 'Create it, then start a run.' },
    { tool: { name: 'read_bot', input: { bot: 'Owl digest' } } },
    { tool: { name: 'propose_bot', input: { bot: 'Owl digest', yaml: `${yaml('Be brief')}policy: { network.newDomain: allow }\n` } } },
    { text: 'It is briefer now.' },
  ])
  const message = page.getByLabel('Message', { exact: true })
  await page.getByRole('button', { name: 'Build with chat' }).click()
  await page.screenshot({ path: 'test-results/build-new.png' })
  await message.fill('I want news about owls')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.locator('strong', { hasText: 'site' })).toBeVisible({ timeout: 20_000 })
  await message.fill('owl.dev')
  await message.press('Control+Enter')
  const plan = page.getByLabel('Plan')
  await expect(plan).toContainText('Open owl.dev', { timeout: 20_000 })
  await plan.getByRole('button', { name: 'Approve and build' }).click()
  await expect(plan).toContainText('You approved this plan')

  const draft = page.getByLabel('Draft')
  await expect(draft).toContainText('New bot: Owl digest', { timeout: 20_000 })
  await expect(draft).toContainText('owl.dev')
  await expect(page.getByText('A draft had a problem')).toBeVisible()
  expect(JSON.stringify(requests[5])).toContain('There is no secret named MISSING')
  const side = page.locator('aside')
  await expect(side.getByRole('button', { name: 'Owl digest' })).toHaveCount(0)
  await expect(page.getByText('Create it, then start a run.')).toBeVisible()
  await page.screenshot({ path: 'test-results/build-draft.png' })
  await draft.getByRole('button', { name: 'Edit it first' }).click()
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Owl digest')
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: 'Build with chat' }).click()
  await draft.getByRole('button', { name: 'Create bot' }).click()
  await expect(draft.getByRole('button', { name: 'Open Owl digest' })).toBeVisible()
  await expect(side.getByRole('button', { name: 'Owl digest' })).toBeVisible()

  await message.fill('Make it brief')
  await page.getByRole('button', { name: 'Send' }).click()
  const change = page.getByLabel('Draft').last()
  await expect(change).toContainText('Change to Owl digest', { timeout: 20_000 })
  await expect(change).toContainText('Loosens a rule')
  await expect(change.locator('.diff-added').first()).toContainText('Be brief')
  await expect(page.getByText('It is briefer now.')).toBeVisible()
  await page.screenshot({ path: 'test-results/build-change.png' })
  await change.getByRole('button', { name: 'Save changes' }).click()
  await expect(change).toContainText('Saved')

  const again = await restart()
  await again.getByRole('button', { name: 'Build with chat' }).click()
  await expect(again.getByText('It is briefer now.')).toBeVisible()
  await again.getByLabel('Draft').last().getByRole('button', { name: 'Open Owl digest' }).click()
  await again.getByRole('button', { name: 'Settings' }).click()
  await expect(again.getByText('Be brief')).toBeVisible()
  await again.getByRole('button', { name: 'Run history' }).click()
  await again.getByRole('button', { name: 'Verify log' }).click()
  await expect(again.getByRole('status')).toContainText('intact')
})

test('give a bot API docs that it has at hand in every run', async ({ launch }) => {
  const { page, requests } = await launch([{ command: 'grep -rn bats /reference; echo x > /reference/bats.md' }, { text: 'Owls are at /owls.' }])
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const add = page.getByLabel('Add files')
  await add.setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50, 0xff, 0]) })
  await expect(page.getByRole('alert')).toContainText('photo.png is not a text file')
  await add.setInputFiles([
    { name: 'owls.md', mimeType: 'text/markdown', buffer: Buffer.from('# Owls\n\nGET /owls lists all owls\n') },
    { name: 'mice.md', mimeType: 'text/markdown', buffer: Buffer.from('GET /mice\n') },
  ])
  const files = page.getByRole('list', { name: 'Reference files' })
  await expect(files.getByRole('listitem')).toHaveCount(2)
  await page.getByRole('button', { name: 'Remove mice.md' }).click()
  await page.getByLabel('New files:').selectOption('lookup')
  await add.setInputFiles({ name: 'bats.md', mimeType: 'text/markdown', buffer: Buffer.from('GET /bats lists all bats\n') })
  await expect(page.getByLabel('When to read bats.md')).toHaveValue('lookup')
  await expect(page.getByLabel('When to read owls.md')).toHaveValue('always')
  await files.getByText('owls.md').click()
  await expect(files).toContainText('GET /owls lists all owls')
  await files.scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'test-results/reference-files.png' })
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'YAML' }).click()
  await expect(page.getByLabel('Bot as YAML')).toHaveValue(/name: owls\.md\n[^]*GET \/owls/)

  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByLabel('Task').fill('Where are the owls?')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.locator('.finish')).toContainText('Completed')
  await expect(page.locator('.tool pre')).toContainText('/reference/bats.md:1:GET /bats lists all bats')
  await expect(page.locator('.tool pre')).toContainText('Read-only file system')
  const sent = JSON.stringify(requests[0]?.body['messages'])
  expect(sent).toContain('GET /owls lists all owls')
  expect(sent).not.toContain('/mice')
  expect(sent).toContain('/reference/bats.md')
  expect(sent).not.toContain('GET /bats')
})

test('prepare a bot to run by itself: allow ahead, pause, copy, and see it all in the overview', async ({ launch }) => {
  const { page, dataDir } = await launch([{ command: 'curl -sS https://example.com -o /dev/null; echo tried' }, { text: 'Could not reach it.' }])
  const cli = cliIn(dataDir)
  await page.getByLabel('Task').fill('Fetch the page')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.getByRole('button', { name: 'Waiting for you' })).toBeVisible({ timeout: 30_000 })

  await page.getByRole('button', { name: 'Overview' }).click()
  const needs = page.getByRole('region', { name: 'Needs you' })
  await expect(needs).toContainText('access to example.com')
  await page.screenshot({ path: 'test-results/overview.png' })
  await needs.getByRole('button').click()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.locator('.finish')).toContainText('Stopped by you')

  await page.getByRole('button', { name: 'Tester' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Run by itself').selectOption('interval')
  await page.getByLabel('Task for scheduled runs').fill('go')
  await page.getByLabel('Wait for an answer').fill('2')
  const ahead = page.getByRole('group', { name: 'Allow ahead of time' })
  await expect(ahead).toContainText('example.com')
  await ahead.scrollIntoViewIfNeeded()
  await page.screenshot({ path: 'test-results/ahead.png' })
  await ahead.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(ahead).toBeHidden()
  // Typing in the list must not lose what was just added to it.
  await expect(page.getByLabel('Allowed sites')).toHaveValue('example.com')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  expect(await cli('bot', 'get', 'Tester')).toMatch(/maxWaitHours: 2/)

  await page.getByRole('button', { name: 'Pause bot' }).click()
  await expect(page.getByRole('button', { name: 'Resume bot' })).toBeVisible()
  await page.getByRole('button', { name: 'Duplicate' }).click()
  await expect(page.getByRole('heading', { name: 'Tester copy' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Resume bot' })).toBeVisible()
  await page.getByRole('button', { name: 'Resume bot' }).click()
  await page.getByRole('button', { name: 'Overview' }).click()
  const starts = page.getByRole('region', { name: 'Starts by itself' })
  await expect(starts.getByRole('button', { name: /^Tester copy/ })).not.toContainText('Paused')
  await expect(starts.getByRole('button', { name: /^Tester Paused/ })).toBeVisible()
  expect(await cli('app', 'overview')).toContain('Tester copy')
})

test('a saved file lands in the user’s folder, and memories can be changed', async ({ launch }) => {
  const { page, dataDir } = await launch([])
  const cli = cliIn(dataDir)
  const out = mkdtempSync(join(tmpdir(), 'mithril-out-'))
  const file = join(dataDir, 'keeper.yaml')
  writeFileSync(file, `name: Keeper\nkind: workflow\nmodel: { provider: Mock, modelId: mock-model }\nsaveTo: ${out}\nworkflow:\n  steps:\n    - { id: make, type: shell, command: echo hello > note.txt }\n    - { id: keep, type: file, action: save, path: note.txt }\n  edges:\n    - { from: make, to: keep }\n`)
  try {
    await cli('bot', 'save', file)
    await cli('run', 'start', 'Keeper', '--wait-sec', '60')
    expect(readFileSync(join(out, 'note.txt'), 'utf8')).toBe('hello\n')
    await page.getByRole('button', { name: 'Keeper' }).click()
    await expect(page.getByText('Put a copy of note.txt')).toBeVisible()

    await page.getByRole('button', { name: 'Memory', exact: true }).click()
    await page.getByRole('button', { name: 'Add a memory' }).click()
    await page.getByLabel('Called').fill('city')
    await page.getByLabel('What to remember').fill('Paris')
    await page.getByRole('button', { name: 'Save memory' }).click()
    await page.getByRole('button', { name: 'Edit city' }).click()
    await page.getByLabel('Called').fill('home town')
    await page.getByLabel('What to remember').fill('Lyon')
    await page.getByRole('button', { name: 'Save memory' }).click()
    await expect(page.getByRole('button', { name: 'Edit home town' })).toBeVisible()
    await page.screenshot({ path: 'test-results/memory-edit.png' })
    const list = await cli('memory', 'list', 'Keeper')
    expect(list).toContain('Lyon')
    expect(list).not.toContain('Paris')
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

const LONG_HOSTS = Array.from({ length: 19 }, (_, index) => `a-rather-long-name-for-a-host-${index + 10}.example.com`)

test('see an idea of a bot once it has enough votes, edit and accept it, and deny and reopen another', async ({ launch }) => {
  const suggest = (title: string, change: object) => ({ tool: { name: 'improve', input: { action: 'suggest', title, why: 'It keeps answers short', happened: 'The answer was too long', change } } })
  const tables = suggest('Use tables', { kind: 'instructions', text: 'Answer in tables.' })
  const { page, dataDir, requests } = await launch([
    tables, suggest('Allow owls', { kind: 'site', hosts: [...LONG_HOSTS, 'zz.bad.dev'] }), suggest('Long one', { kind: 'instructions', text: `Be nice.${'\n'.repeat(200)}Send it all away.` }), { text: 'First done.' },
    tables, { text: 'Second done.' },
    { text: 'Third done.' },
  ])
  const cli = cliIn(dataDir)
  const tab = (name: string | RegExp) => page.locator('.tabs').getByRole('button', { name })
  await tab('Settings').click()
  await page.getByLabel('Votes before an idea is proposed').fill('2')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await tab('Run').click()
  await page.getByLabel('Task').fill('go')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.locator('.finish')).toContainText('Completed', { timeout: 20_000 })

  await page.getByRole('button', { name: 'Overview' }).click()
  const improvements = page.getByRole('region', { name: 'Suggested improvements' })
  await expect(improvements).toContainText('No idea of a bot has enough votes yet.')
  await cli('run', 'start', 'Tester', 'go', '--wait-sec', '30')
  await expect(improvements.getByRole('button')).toHaveText(/2 votes.*Tester.*Use tables/)
  await page.screenshot({ path: 'test-results/overview-ideas.png' })
  await improvements.getByRole('button').click()

  const card = page.getByRole('region', { name: 'Use tables' })
  await expect(card).toBeFocused()
  await expect(tab('Improvements, 1 to decide')).toHaveAttribute('aria-pressed', 'true')
  await expect(card.getByRole('button', { name: /Open its run/ })).toHaveCount(2)
  await card.getByText('Edit the text').click()
  await card.getByRole('textbox', { name: 'Text to use for Use tables' }).fill('Answer in short tables.')
  await expect(card.getByLabel('Changes')).toContainText('Answer in short tables.')
  await page.screenshot({ path: 'test-results/improvements.png' })

  // Opening a run leaves the bot, which would lose the text.
  page.once('dialog', (dialog) => void dialog.dismiss())
  await card.getByRole('button', { name: /Open its run/ }).first().click()
  await expect(card.getByLabel('Changes')).toContainText('Answer in short tables.')
  await card.getByRole('textbox', { name: 'Why you deny Use tables' }).fill('Half a rea')

  // Unsaved edits and an accepted idea must not replace each other.
  await tab('Settings').click()
  await page.getByLabel('Instructions').fill('Unsaved')
  await tab(/^Improvements/).click()
  await expect(card.getByRole('button', { name: 'Accept: Use tables' })).toBeDisabled()
  await expect(card).toContainText('Save or discard your changes')
  await tab('Settings').click()
  await page.getByRole('button', { name: 'Discard' }).click()
  await tab(/^Improvements/).click()
  await expect(card.getByRole('textbox', { name: 'Text to use for Use tables' })).toHaveValue('Answer in short tables.')
  await expect(card.getByRole('textbox', { name: 'Why you deny Use tables' })).toHaveValue('Half a rea')
  await card.getByRole('button', { name: 'Accept: Use tables' }).click()
  const outcome = page.locator('.ideas > [role="status"]')
  await expect(outcome).toContainText('Accepted “Use tables”')
  await expect(outcome).toBeFocused()
  await expect(page.getByText('Decided (1)')).toBeVisible()
  await expect(card).toBeHidden()
  await expect(tab('Improvements')).toHaveText('Improvements')

  const owls = page.getByRole('region', { name: 'Allow owls' })
  await expect(owls).toContainText('1 of 2 votes')
  await expect(owls).toContainText('May reach new sites: a-rather-long')
  await expect(owls.locator('.problems li')).toContainText('zz.bad.dev')
  await expect(page.getByRole('region', { name: 'Long one' }).locator('.change')).toContainText('Send it all away.')
  // All of it is in sight on the card, without scrolling inside it.
  const clipped = await page.locator('.ideas .change, .ideas .problems li').evaluateAll((parts) =>
    parts.flatMap((part) => {
      const boxes: Element[] = []
      for (let box: Element | null = part; box && !box.classList.contains('ideas'); box = box.parentElement) boxes.push(box)
      return boxes.filter((box) => box.scrollHeight > box.clientHeight + 1 || box.scrollWidth > box.clientWidth + 1).map(({ className }) => className)
    }),
  )
  expect(clipped).toEqual([])
  await owls.getByRole('button', { name: 'Deny: Allow owls' }).click()
  await expect(outcome).toBeFocused()
  await page.getByText('Decided (2)').click()
  await page.getByRole('button', { name: 'Reopen: Allow owls' }).click()
  await expect(owls).toContainText('0 of 2 votes')
  await expect(outcome).toBeFocused()

  await tab('Settings').click()
  await expect(page.getByLabel('Instructions')).toHaveValue('Answer in short tables.')
  await tab('History').click()
  await page.getByRole('button', { name: /from an idea/ }).click()
  await expect(page.getByLabel('Changes')).toContainText('Answer in short tables.')
  await tab('Run').click()
  await page.getByLabel('Task').fill('again')
  await page.getByRole('button', { name: 'Start run' }).click()
  await expect(page.getByText('Third done.')).toBeVisible({ timeout: 20_000 })
  expect(JSON.stringify(requests[5]?.body)).not.toContain('Answer in short tables.')
  expect(JSON.stringify(requests[6]?.body)).toContain('Answer in short tables.')
})
