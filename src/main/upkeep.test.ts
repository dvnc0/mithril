import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { BotConfig, defaultBot } from '../shared/bot.ts'
import { applyRestore, createBackup, restoreComputers, stageRestore } from './backup.ts'
import { BlobStore } from './blobs.ts'
import { Spending } from './spending.ts'
import { Storage } from './storage.ts'
import { Store } from './store.ts'

let dir: string
let dataDir: string
let store: Store
let blobs: BlobStore
/** Files on the bots' computers, as one text each. */
let disks: Map<string, string>
let sandbox: SandboxRuntime

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-upkeep-'))
  dataDir = join(dir, 'data')
  mkdirSync(dataDir)
  store = new Store(join(dataDir, 'mithril.db'))
  blobs = new BlobStore(join(dataDir, 'blobs'))
  disks = new Map()
  sandbox = {
    computers: async () => [...disks.keys()],
    diskUse: async (ids: string[]) => new Map(ids.map((id) => [id, disks.get(id)?.length ?? 0])),
    exportFiles: async (id: string, archive: string) => {
      writeFileSync(archive, disks.get(id) ?? '')
      return disks.get(id) !== 'locked'
    },
    importFiles: async (id: string, archive: string) => void disks.set(id, readFileSync(archive, 'utf8')),
    resetWorkspace: async (id: string) => void disks.delete(id),
  } as unknown as SandboxRuntime
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
})

const addBot = (name: string) => store.saveBot(undefined, BotConfig.parse({ ...defaultBot('p'), name, model: { providerId: 'p', modelId: 'm' } }))
const pay = (bot: ReturnType<typeof addBot>, costUsd: number | null, modelId = 'm') =>
  store.append(store.createRun(bot, 'go').id, {
    type: 'model.result', text: '', stopReason: null, usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 }, modelId, costUsd, durationMs: 1, error: null, purpose: 'work',
  })
const settle = (settings: object) => store.setSetting('upkeep', settings)

test('spending adds up by bot and model, and says what it does not know', () => {
  const [a, b] = [addBot('A'), addBot('B')]
  pay(a, 1)
  pay(a, 2, 'big')
  pay(b, null)
  store.deleteBot(b.id)
  const spending = new Spending(store, () => {})
  const report = spending.report()
  expect(report.total).toMatchObject({ costUsd: 3, tokens: 30, calls: 3, unpriced: 1 })
  expect(report.bots.map(({ name, costUsd }) => [name, costUsd])).toEqual([['A', 3], ['B (deleted)', 0]])
  expect(report.models.map(({ name, costUsd }) => [name, costUsd])).toEqual([['big', 2], ['m', 1]])
  expect(report.months).toEqual([{ month: report.month, costUsd: 3 }])
  expect(spending.report('2001-02')).toMatchObject({ total: { calls: 0 }, now: { costUsd: 3 } })
})

test('the monthly limit covers all bots, warns once at each stage, and starts again next month', () => {
  const told: string[] = []
  const spending = new Spending(store, (title) => told.push(title))
  pay(addBot('A'), 8)
  expect(spending.reached()).toBeNull()
  settle({ monthlyCapUsd: 10 })
  for (let count = 0; count < 2; count++) spending.check()
  expect(told).toEqual([expect.stringContaining('close')])
  expect(spending.reached()).toBeNull()
  pay(addBot('B'), 2)
  for (let count = 0; count < 2; count++) spending.check()
  expect(told).toHaveLength(2)
  expect(spending.reached()).toContain('$10.00')
  const now = new Date()
  expect(spending.reached(new Date(now.getFullYear(), now.getMonth() + 1, 1))).toBeNull()
})

test('costs are looked up with the index, since this happens before every model call', () => {
  const db = new DatabaseSync(join(dataDir, 'mithril.db'))
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT total(event ->> 'costUsd') FROM audit WHERE event ->> 'type' = 'model.result' AND ts >= ? AND ts < ?").all('a', 'b')
  db.close()
  expect(JSON.stringify(plan)).toContain('audit_costs')
})

test('old files go, what recent entries mention stays, and the log is untouched', async () => {
  const bot = addBot('A')
  const save = (text: string) => {
    const hash = blobs.save(Buffer.from(text))
    utimesSync(blobs.path(hash), 1, 1)
    return hash
  }
  const [picture, file, unknown] = [save('picture'), save('file'), save('unknown')]
  const fresh = blobs.save(Buffer.from('not logged yet'))
  store.append(null, { type: 'tool.result', toolUseId: 't', name: 'computer', status: 'success', output: '', image: picture, durationMs: 1 })
  store.append(null, { type: 'artifact.saved', name: 'f', path: 'f', hash: file, size: 4 })
  const storage = new Storage({ store, blobs, sandbox, dbPath: join(dataDir, 'mithril.db') })
  const left = () => blobs.list().map(({ hash }) => hash).toSorted()

  expect(await storage.clean()).toEqual({ count: 0, bytes: 0 })
  settle({ keepPicturesDays: 30 })
  expect(await storage.clean()).toEqual({ count: 1, bytes: 7 })
  expect(left()).toEqual([picture, file, fresh].toSorted())
  expect(await storage.clean(Date.now() + 40 * 86_400_000)).toMatchObject({ count: 2 })
  expect(left()).toEqual([file])
  expect(() => blobs.read(picture)).toThrow('deleted to save space')
  expect(blobs.list().some(({ hash }) => hash === unknown)).toBe(false)
  expect(store.verify().ok).toBe(true)

  disks.set(bot.id, 'abc').set('gone', 'abcde')
  expect(await storage.report()).toMatchObject({ files: { count: 1, bytes: 4 }, computers: [{ id: 'gone', name: null, bytes: 5 }, { name: 'A', bytes: 3 }] })
  await expect(storage.deleteComputer(bot.id)).rejects.toThrow('still uses')
  await storage.deleteComputer('gone')
  expect([...disks.keys()]).toEqual([bot.id])
})

test('computers of tests that a crash left behind are deleted, and those of waiting tests are not', async () => {
  const bot = addBot('A')
  const [over, waiting] = [store.createRun(bot, 'x', null, 'T'), store.createRun(bot, 'x', null, 'T')]
  store.finishRun(over.id, 'interrupted', null)
  store.setRunStatus(waiting.id, 'waiting')
  for (const run of [over, waiting]) disks.set(`test-${run.id}-${bot.id}`, 'x')
  await new Storage({ store, blobs, sandbox, dbPath: '' }).clean()
  expect([...disks.keys()]).toEqual([`test-${waiting.id}-${bot.id}`])
})

test('a backup brings everything back, starts nothing by itself, and keeps what it replaced', async () => {
  const bot = addBot('A')
  const second = addBot('New computer')
  store.remember(bot.id, 'k', 'then')
  store.setSetting('triggers', [{}])
  const hash = blobs.save(Buffer.from('report'))
  disks.set(bot.id, 'files then')
  const { path, incomplete } = await createBackup({ store, sandbox, dataDir, isBusy: () => false }, dir)
  expect(incomplete).toEqual([])
  expect(readdirSync(dir).toSorted()).toEqual(['data', path.split('/').at(-1)].toSorted())
  expect([path, join(path, 'mithril.db'), join(path, 'blobs', hash)].map((item) => statSync(item).mode & 0o077)).toEqual([0, 0, 0])

  store.remember(bot.id, 'k', 'now')
  addBot('Later')
  blobs.remove(hash)
  disks.set(bot.id, 'files now').set(second.id, 'came later')
  await stageRestore(dataDir, path)
  store.close()
  applyRestore(dataDir)
  applyRestore(dataDir)
  store = new Store(join(dataDir, 'mithril.db'))
  expect(store.listBots().map(({ config }) => config.name)).toEqual(['A', 'New computer'])
  expect(store.recall(bot.id, 'k')).toBe('then')
  expect(store.verify().ok).toBe(true)
  expect(store.listWorkspaces().every(({ schedulesPaused }) => schedulesPaused)).toBe(true)
  expect(store.getSetting('triggers')).toBeNull()
  expect(new BlobStore(join(dataDir, 'blobs')).read(hash).toString()).toBe('report')

  // Docker is not there at first. Nothing is lost, and the next start goes on.
  const broken = { ...sandbox, importFiles: async () => Promise.reject(new Error('no Docker')) }
  await expect(restoreComputers(dataDir, store, broken)).rejects.toThrow('no Docker')
  await restoreComputers(dataDir, store, sandbox)
  expect([...disks]).toEqual([[bot.id, 'files then']])
  expect(existsSync(join(dataDir, 'restore'))).toBe(false)
  const before = new Store(join(dataDir, 'before-restore', 'mithril.db'))
  expect(before.listBots()).toHaveLength(3)
  before.close()
})

test('a backup goes only to a safe place, says what is incomplete, and leaves nothing half done', async () => {
  const bot = addBot('A')
  const deps = { store, sandbox, dataDir, isBusy: () => false }
  await expect(createBackup(deps, dataDir)).rejects.toThrow('outside')
  const shared = join(dir, 'repo')
  mkdirSync(join(shared, 'sub'), { recursive: true })
  store.saveWorkspace(undefined, { name: 'Shared', folder: shared, review: 'risky', schedulesPaused: false })
  await expect(createBackup(deps, join(shared, 'sub'))).rejects.toThrow('folder of Shared')
  disks.set(bot.id, 'locked')
  const target = join(dir, 'backups')
  mkdirSync(target)
  expect((await createBackup(deps, target)).incomplete).toEqual(['A'])
  rmSync(target, { recursive: true })
  mkdirSync(target)
  await expect(createBackup({ ...deps, sandbox: { ...sandbox, exportFiles: async () => Promise.reject(new Error('disk full')) } }, target)).rejects.toThrow('disk full')
  expect(readdirSync(target)).toEqual([])

  await expect(stageRestore(dataDir, target)).rejects.toThrow('not a backup')
  writeFileSync(join(target, 'mithril-backup.json'), JSON.stringify({ version: 1, createdAt: 'x', incomplete: [] }))
  writeFileSync(join(target, 'mithril.db'), 'garbage')
  await expect(stageRestore(dataDir, target)).rejects.toThrow()
  expect(readdirSync(dataDir).filter((name) => name.startsWith('restore'))).toEqual([])
})
