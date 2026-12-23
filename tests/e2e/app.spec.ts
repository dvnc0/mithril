import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electronPath from 'electron'
import { chromium, expect, test as base, type Page } from '@playwright/test'
import { startMockOpenAI, type Reply } from '../mock-openai.ts'

const KEY = 'sk-canary-9f8e7d6c5b4a'

type Session = { page: Page; restart: () => Promise<Page>; dataDir: string; requests: { authorization: string | undefined }[] }

/**
 * Starts the real app and attaches over DevTools. Playwright's own Electron launcher forces the
 * insecure password store, which Mithril rightly refuses to use.
 */
async function openApp(dataDir: string) {
  const child = spawn(String(electronPath), ['.', `--user-data-dir=${dataDir}`, '--remote-debugging-port=0'], {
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
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await exited
  }
  return { page, close }
}

const test = base.extend<{ launch: (replies: Reply[]) => Promise<Session> }>({
  launch: async ({}, use) => {
    const cleanups: (() => Promise<void> | void)[] = []
    await use(async (replies) => {
      const mock = await startMockOpenAI(replies)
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
      await page.getByRole('button', { name: 'Load models' }).click()
      await expect(page.getByText('1 models available')).toBeVisible()
      await page.getByRole('combobox', { name: 'Model' }).fill('mock-model')
      await page.getByRole('button', { name: 'Create bot' }).click()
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
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Tester' })).toBeVisible()
})

const SECRET = 'canary-e2e-secret-value'

test('an approval survives restarting the app, and the run continues', async ({ launch }) => {
  const { page, restart } = await launch([{ command: 'echo "deployed on $(hostname)"' }, { text: 'Deployment finished.' }])
  await page.getByRole('button', { name: 'Settings' }).click()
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
  await page.getByRole('button', { name: 'Settings' }).click()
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
