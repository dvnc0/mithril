import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { defaultBot, type BotConfig } from '../shared/bot.ts'
import { needsUser, type ReviewChoice } from '../shared/workspace.ts'
import { botsToMove, checkBot, checkFolder, placeFor, userOf } from './checks.ts'
import { FolderSync } from './folders.ts'
import { Store } from './store.ts'

const VALUE = new Uint8Array([1])
let dir: string
let store: Store
let sync: FolderSync
let providerId: string
let home: string
let changes: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-folder-'))
  store = new Store(':memory:')
  providerId = store.saveProvider(undefined, { name: 'Mock', baseUrl: 'https://x.test', api: 'chat', keyEnc: null }).id
  home = store.listWorkspaces()[0]?.id ?? ''
  changes = 0
  sync = new FolderSync({ store, check: (id, workspaceId, config) => checkBot(store, async () => {}, id, workspaceId, config), changed: () => (changes += 1) })
})
afterEach(async () => {
  await sync.stop()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const config = (name: string, extra: Partial<BotConfig> = {}): BotConfig => ({ ...defaultBot(providerId), name, model: { providerId, modelId: 'm' }, ...extra })
const handsTo = (name: string, target: string) => config(name, { kind: 'workflow', workflow: { steps: [{ id: 'go', type: 'handoff', bot: target, task: 'x', files: [], retries: 0, retryDelaySec: 5 }], edges: [] } })
const workspace = (name: string) => store.saveWorkspace(undefined, { name, folder: null, review: 'risky', schedulesPaused: false }).id
const linkFolder = async (review: ReviewChoice = 'risky') => {
  store.saveWorkspace(home, { name: 'Personal', folder: dir, review, schedulesPaused: false })
  await sync.sync()
}
const put = (path: string, text: string) => writeFileSync(join(dir, path), text)
const get = (path: string) => readFileSync(join(dir, path), 'utf8')
const swap = (path: string, from: string, to: string) => put(path, get(path).replace(from, to))
const files = () => sync.status()[0]?.files ?? []
const waiting = () => files().filter(needsUser)
const botNamed = (name: string) => store.listBots().find((bot) => bot.config.name === name)
const resolve = (use: 'file' | 'app') => sync.resolve({ workspaceId: home, path: waiting()[0]?.path ?? '', hash: waiting()[0]?.hash ?? null, use })
const FILE = (name: string, extra = '') => `name: ${name}\nmodel: { provider: Mock, modelId: m }\ninstructions: one\n${extra}`

test('a database from before workspaces keeps its bots, secrets and connections', () => {
  const path = join(dir, 'old.db')
  const old = new DatabaseSync(path)
  old.exec(`
    CREATE TABLE bots (id TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
    CREATE TABLE secrets (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, hosts TEXT NOT NULL, value_enc BLOB NOT NULL) STRICT;
    CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, auth TEXT NOT NULL, secret_enc BLOB, sign_in_enc BLOB,
      signed_in INTEGER NOT NULL DEFAULT 0, tools TEXT NOT NULL DEFAULT '[]') STRICT;
    INSERT INTO secrets VALUES ('s', 'API_TOKEN', '["a.dev"]', x'0102');
    INSERT INTO mcp_servers VALUES ('c', 'tracker', 'https://t.dev', '{"type":"none"}', x'03', NULL, 1, '[]');`)
  old.prepare('INSERT INTO bots VALUES (?, ?, ?)').run('b', JSON.stringify(config('Old', { secrets: ['API_TOKEN'] })), 'then')
  old.close()
  for (let opening = 0; opening < 2; opening++) {
    const opened = new Store(path)
    const [first] = opened.listWorkspaces()
    expect(opened.listWorkspaces()).toMatchObject([{ name: 'Personal', folder: null, review: 'risky' }])
    expect(opened.listBots()).toMatchObject([{ id: 'b', workspaceId: first?.id, config: { name: 'Old' } }])
    expect(opened.findSecret(first?.id ?? '', 'API_TOKEN')).toMatchObject({ workspaceId: null, valueEnc: new Uint8Array([1, 2]) })
    expect(opened.listMcpServers()).toMatchObject([{ id: 'c', workspaceId: null, signedIn: true, hasSecret: true }])
    opened.close()
  }
})

test('a bot cannot use a secret of another workspace, and its own wins over a shared one', async () => {
  const [one, two] = [workspace('One'), workspace('Two')]
  const own = store.saveSecret(undefined, { name: 'API_TOKEN', workspaceId: one, hosts: ['one.dev'], valueEnc: VALUE })
  const check = (id: string) => checkBot(store, async () => {}, undefined, id, config('Bot', { secrets: ['API_TOKEN'] }))
  await check(one)
  await expect(check(two)).rejects.toThrow('no secret named API_TOKEN')
  const shared = store.saveSecret(undefined, { name: 'API_TOKEN', hosts: ['all.dev'], valueEnc: VALUE })
  expect(store.findSecret(one, 'API_TOKEN')?.id).toBe(own.id)
  expect(store.findSecret(two, 'API_TOKEN')?.id).toBe(shared.id)
  expect(() => store.saveSecret(undefined, { name: 'API_TOKEN', hosts: ['x.dev'], valueEnc: VALUE })).toThrow()
  expect(() => placeFor(store, 'secrets', undefined, 'API_TOKEN', one)).toThrow('already exists')

  const bot = store.saveBot(undefined, config('Bot', { secrets: ['API_TOKEN'] }), { workspaceId: two })
  expect(userOf(store, 'secrets', shared.id)?.id).toBe(bot.id)
  expect(userOf(store, 'secrets', own.id)).toBeUndefined()
  // Taking the shared one into another workspace would leave this bot without it.
  store.deleteSecret(own.id)
  expect(() => placeFor(store, 'secrets', shared.id, 'API_TOKEN', one)).toThrow('still uses API_TOKEN')
  expect(placeFor(store, 'secrets', shared.id, 'API_TOKEN', two)).toBe(two)
})

test('names and handoffs stay inside a workspace', async () => {
  const [one, two] = [workspace('One'), workspace('Two')]
  store.saveBot(undefined, config('Target'), { workspaceId: one })
  const there = store.saveBot(undefined, config('Target'), { workspaceId: two })
  await expect(checkBot(store, async () => {}, undefined, home, handsTo('Caller', 'Target'))).rejects.toThrow('no bot called Target')
  const caller = store.saveBot(undefined, handsTo('Caller', 'Target'), { workspaceId: one })
  store.saveBot(there.id, config('Renamed'))
  expect(store.getBot(caller.id)?.config.workflow?.steps[0]).toMatchObject({ bot: 'Target' })
})

test('bots linked by handoffs move together, if the other workspace has what they need', () => {
  const two = workspace('Two')
  const target = store.saveBot(undefined, config('Target', { secrets: ['API_TOKEN'] }))
  const caller = store.saveBot(undefined, handsTo('Caller', 'Target'))
  store.saveBot(undefined, config('Loner'))
  const secret = store.saveSecret(undefined, { name: 'API_TOKEN', workspaceId: home, hosts: ['a.dev'], valueEnc: VALUE })
  expect(() => botsToMove(store, target.id, two)).toThrow('uses API_TOKEN, which Two does not have')
  store.saveSecret(secret.id, { name: 'API_TOKEN', workspaceId: null, hosts: ['a.dev'], valueEnc: VALUE })
  expect(botsToMove(store, target.id, two).map(({ id }) => id).sort()).toEqual([target.id, caller.id].sort())
  store.saveBot(undefined, config('Caller'), { workspaceId: two })
  expect(() => botsToMove(store, target.id, two)).toThrow('already has a bot called Caller')
})

test('one folder cannot be linked twice, even through a link', () => {
  mkdirSync(join(dir, 'real'))
  symlinkSync(join(dir, 'real'), join(dir, 'alias'))
  const folder = checkFolder(store, home, join(dir, 'alias'))
  store.saveWorkspace(home, { name: 'Personal', folder, review: 'risky', schedulesPaused: false })
  expect(() => checkFolder(store, undefined, join(dir, 'real'))).toThrow('already uses that folder')
  expect(() => checkFolder(store, undefined, 'bots')).toThrow('full path')
  expect(() => checkFolder(store, undefined, join(dir, 'nowhere'))).toThrow('no folder')
})

test('linking writes the bots, and saving one updates its file without losing comments', async () => {
  const bot = store.saveBot(undefined, config('My Bot!', { instructions: 'one' }))
  await linkFolder()
  expect(readdirSync(dir)).toEqual(['my-bot.yaml'])
  expect(waiting()).toEqual([])
  put('my-bot.yaml', `# Mine\n${get('my-bot.yaml')}`)
  await sync.sync()
  store.saveBot(bot.id, { ...bot.config, name: 'New name', instructions: 'two' })
  await sync.sync()
  expect(readdirSync(dir)).toEqual(['my-bot.yaml'])
  expect(get('my-bot.yaml')).toMatch(/^# Mine\n[^]*name: New name[^]*instructions: two/)
})

test('a harmless change to a file is applied and logged; one that gives access waits', async () => {
  const bot = store.saveBot(undefined, config('Bot', { instructions: 'one' }))
  await linkFolder()
  swap('bot.yaml', 'instructions: one', 'instructions: two')
  await sync.sync()
  expect(store.getBot(bot.id)?.config.instructions).toBe('two')
  expect(store.botVersions(bot.id).map(({ from }) => from)).toEqual(['folder', null])

  swap('bot.yaml', 'allow: []', 'allow: [evil.dev]')
  await sync.sync()
  expect(waiting()).toMatchObject([{ state: 'review', botId: bot.id, reasons: ['May reach new sites: evil.dev'] }])
  expect(store.getBot(bot.id)?.config.network.allow).toEqual([])
  await resolve('file')
  expect(store.getBot(bot.id)?.config.network.allow).toEqual(['evil.dev'])
  expect(waiting()).toEqual([])
})

test('every change waits if the workspace says so, and can be turned down', async () => {
  const bot = store.saveBot(undefined, config('Bot', { instructions: 'one' }))
  await linkFolder('all')
  swap('bot.yaml', 'instructions: one', 'instructions: two')
  await sync.sync()
  expect(waiting()).toMatchObject([{ state: 'review', reasons: [] }])
  await resolve('app')
  expect(get('bot.yaml')).toContain('instructions: one')
  expect(store.getBot(bot.id)?.config.instructions).toBe('one')
})

test('a decision does not carry over to a file that changed since', async () => {
  const bot = store.saveBot(undefined, config('Bot'))
  await linkFolder()
  swap('bot.yaml', 'allow: []', 'allow: [fine.dev]')
  await sync.sync()
  const [seen] = waiting()
  swap('bot.yaml', 'fine.dev', 'evil.dev')
  await expect(sync.resolve({ workspaceId: home, path: 'bot.yaml', hash: seen?.hash ?? null, use: 'file' })).rejects.toThrow('changed since')
  expect(store.getBot(bot.id)?.config.network.allow).toEqual([])
})

test('changes on both sides are a conflict, and neither is lost', async () => {
  const bot = store.saveBot(undefined, config('Bot', { instructions: 'one' }))
  await linkFolder()
  swap('bot.yaml', 'instructions: one', 'instructions: from file')
  store.saveBot(bot.id, { ...bot.config, instructions: 'from app' })
  await sync.sync()
  expect(waiting()).toMatchObject([{ state: 'conflict' }])
  expect(get('bot.yaml')).toContain('from file')
  expect(store.getBot(bot.id)?.config.instructions).toBe('from app')
  await resolve('file')
  expect(store.getBot(bot.id)?.config.instructions).toBe('from file')
})

test('a new file waits, whatever the setting, and becomes a bot when accepted', async () => {
  await linkFolder()
  put('new.yaml', FILE('New'))
  put('compose.yaml', 'services: {}\n')
  await sync.sync()
  expect(store.listBots()).toEqual([])
  expect(files()).toMatchObject([{ path: 'new.yaml', state: 'new', name: 'New' }])
  await resolve('file')
  expect(botNamed('New')).toMatchObject({ workspaceId: home })
  expect(get('new.yaml')).toBe(FILE('New'))
})

test('a file that is gone leaves the bot alone, and coming back changes nothing', async () => {
  store.saveBot(undefined, config('Bot'))
  await linkFolder()
  const text = get('bot.yaml')
  unlinkSync(join(dir, 'bot.yaml'))
  await sync.sync()
  expect(waiting()).toMatchObject([{ state: 'missing' }])
  expect(readdirSync(dir)).toEqual([])
  put('bot.yaml', text)
  await sync.sync()
  expect(waiting()).toEqual([])
  renameSync(join(dir, 'bot.yaml'), join(dir, 'moved.yaml'))
  await sync.sync()
  expect(files()).toMatchObject([{ path: 'moved.yaml', state: 'synced' }])
  expect(store.listBots()).toHaveLength(1)
})

test('a folder that is gone is a problem of the folder, not of each bot', async () => {
  store.saveBot(undefined, config('Bot'))
  await linkFolder()
  rmSync(dir, { recursive: true })
  await sync.sync()
  expect(sync.status()).toMatchObject([{ problem: expect.stringContaining('is not there'), files: [] }])
  expect(store.listBots()).toHaveLength(1)
})

test('broken files, merge conflicts and links are explained, and the bot keeps working', async () => {
  const bot = store.saveBot(undefined, config('Bot', { instructions: 'one' }))
  await linkFolder()
  put('bot.yaml', `<<<<<<< HEAD\n${get('bot.yaml')}=======\n>>>>>>> other\n`)
  const outside = join(dir, 'outside.txt')
  writeFileSync(outside, FILE('Linked'))
  symlinkSync(outside, join(dir, 'link.yaml'))
  put('twin.yaml', FILE('Bot'))
  await sync.sync()
  expect(waiting()).toMatchObject([
    { path: 'bot.yaml', state: 'error', botId: bot.id, problem: expect.stringContaining('merge conflicts') },
    { path: 'link.yaml', state: 'error', problem: expect.stringContaining('link') },
    { path: 'twin.yaml', state: 'error', problem: expect.stringContaining('already has the bot') },
  ])
  expect(store.getBot(bot.id)?.config.instructions).toBe('one')
})

test('a file replaced by a link is never written through', async () => {
  const bot = store.saveBot(undefined, config('Bot'))
  await linkFolder()
  const outside = join(dir, 'outside.txt')
  writeFileSync(outside, 'precious')
  unlinkSync(join(dir, 'bot.yaml'))
  symlinkSync(outside, join(dir, 'bot.yaml'))
  store.saveBot(bot.id, { ...bot.config, instructions: 'changed' })
  await sync.sync()
  expect(readFileSync(outside, 'utf8')).toBe('precious')
  await sync.release([bot.id], () => store.deleteBot(bot.id))
  expect(readFileSync(outside, 'utf8')).toBe('precious')
})

test('a change waits for a missing secret, then goes ahead', async () => {
  await linkFolder()
  put('a.yaml', FILE('A', 'secrets: [API_TOKEN]\n'))
  await sync.sync()
  expect(waiting()).toMatchObject([{ state: 'new', problem: 'There is no secret named API_TOKEN' }])
  await expect(resolve('file')).rejects.toThrow('no secret named')
  store.saveSecret(undefined, { name: 'API_TOKEN', workspaceId: home, hosts: ['a.dev'], valueEnc: VALUE })
  await sync.sync()
  expect(waiting()).toMatchObject([{ problem: null }])
})

test('renaming a bot in files, with the handoffs to it, arrives in one go', async () => {
  store.saveBot(undefined, config('Target'))
  const caller = store.saveBot(undefined, handsTo('Caller', 'Target'))
  await linkFolder()
  swap('target.yaml', 'name: Target', 'name: Goal')
  swap('caller.yaml', 'bot: Target', 'bot: Goal')
  await sync.sync()
  expect(waiting()).toEqual([])
  expect(store.getBot(caller.id)?.config.workflow?.steps[0]).toMatchObject({ bot: 'Goal' })
})

test('renaming a provider updates the files', async () => {
  store.saveBot(undefined, config('Bot'))
  await linkFolder()
  store.saveProvider(providerId, { name: 'Better', baseUrl: 'https://x.test', api: 'chat', keyEnc: null })
  await sync.sync()
  expect(get('bot.yaml')).toContain('provider: Better')
  expect(waiting()).toEqual([])
})

test('deleting a bot deletes its file, unless the file has changes of its own', async () => {
  const [a, b] = ['A', 'B'].map((name) => store.saveBot(undefined, config(name)))
  await linkFolder()
  put('b.yaml', `# note\n${get('b.yaml')}`)
  for (const bot of [a, b]) await sync.release([bot?.id ?? ''], () => store.deleteBot(bot?.id ?? ''))
  expect(readdirSync(dir)).toEqual(['b.yaml'])
})

test('notices changes by itself, and says nothing when there are none', async () => {
  const bot = store.saveBot(undefined, config('Bot', { instructions: 'one' }))
  await linkFolder()
  const quiet = changes
  await sync.sync()
  expect(changes).toBe(quiet)
  sync.run()
  swap('bot.yaml', 'instructions: one', 'instructions: two')
  await expect.poll(() => store.getBot(bot.id)?.config.instructions, { timeout: 4000 }).toBe('two')
  await expect.poll(() => changes).toBeGreaterThan(quiet)
})

test('versions leave out saves that changed nothing', () => {
  const bot = store.saveBot(undefined, config('Bot', { instructions: 'one' }))
  store.saveBot(bot.id, bot.config)
  store.saveBot(bot.id, { ...bot.config, instructions: 'two' })
  store.saveBot(undefined, config('Other'))
  expect(store.botVersions(bot.id).map((version) => version.config.instructions)).toEqual(['two', 'one'])
  expect(store.verify().ok).toBe(true)
})
