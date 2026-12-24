import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'yaml'
import { type Bot, type BotConfig } from '../shared/bot.ts'
import { fromShortYaml, toYaml, updateYaml } from '../shared/document.ts'
import { errorMessage } from '../shared/errors.ts'
import { canonical, reviewReasons } from '../shared/review.ts'
import { FileName, type FolderFile, type FolderStatus, type Workspace } from '../shared/workspace.ts'
import type { BotFile, Store } from './store.ts'

const POLL_MS = 1500
const SETTLE_MS = 250
const MAX_FILE = 1_000_000
const MAX_FILES = 500

type Deps = {
  store: Store
  /** Throws if the bot cannot work in that workspace. */
  check: (id: string | undefined, workspaceId: string, config: BotConfig) => Promise<void>
  /** Bots or the state of a folder changed. */
  changed: () => void
}
type Found = { path: string; text: string; hash: string }
type Resolution = { workspaceId: string; path: string; hash: string | null; use: 'file' | 'app' }

/**
 * Keeps the bots of a workspace and the YAML files in its folder the same. Bots always run from the database;
 * a file only becomes a bot's settings after the same checks as any save, and after the user's review if it
 * would give the bot more access. Compares both sides with what they were when they last agreed.
 */
export class FolderSync {
  private statuses: FolderStatus[] = []
  /** What each folder looked like when it was last handled. */
  private readonly seen = new Map<string, string>()
  private queue: Promise<unknown> = Promise.resolve()
  private timer: NodeJS.Timeout | null = null
  private polling = false

  constructor(private readonly deps: Deps) {}

  run(): void {
    void this.sync()
    // Looking is cheap, and unlike file events it survives a folder being replaced by git.
    this.timer = setInterval(() => void this.poll(), POLL_MS)
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.queue
  }

  status(): FolderStatus[] {
    return this.statuses
  }

  /** Brings every linked folder up to date. Problems end up in the status. */
  sync(): Promise<void> {
    return this.inTurn(() => this.syncAll())
  }

  /** Applies the user's decision about one file. */
  resolve({ workspaceId, path, hash, use }: Resolution): Promise<void> {
    return this.inTurn(async () => {
      const workspace = this.deps.store.getWorkspace(workspaceId)
      if (!workspace?.folder) throw new Error('That workspace has no folder')
      const file = await read(workspace.folder, path)
      if ((file?.hash ?? null) !== hash) throw new Error('This file has changed since. Look at it again.')
      const row = this.deps.store.botFiles(workspaceId).find((other) => other.path === path)
      if (use === 'app') {
        const bot = row && this.deps.store.getBot(row.botId)
        if (!bot) throw new Error('There is no bot for this file')
        await this.write(workspace.folder, bot, path, file)
      } else {
        if (!file) throw new Error('That file no longer exists')
        const config = this.parse(file)
        await this.deps.check(row?.botId, workspaceId, config)
        const bot = this.deps.store.saveBot(row?.botId, config, { workspaceId, from: 'folder' })
        this.markSynced(bot, path, file.hash)
      }
      await this.syncAll(true)
    })
  }

  /** Runs `work`, which takes bots out of their workspace, then removes their files. A file with changes of its own stays. */
  release(ids: string[], work: () => void): Promise<void> {
    return this.inTurn(async () => {
      const { store } = this.deps
      const files = store.listWorkspaces().flatMap(({ id, folder }) => (folder ? store.botFiles(id).filter(({ botId }) => ids.includes(botId)).map((row) => ({ folder, row })) : []))
      work()
      for (const { folder, row } of files) {
        const file = await read(folder, row.path).catch(() => null)
        if (file && file.hash === row.hash) await unlink(join(folder, row.path)).catch(() => {})
      }
    })
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work)
    this.queue = result.catch(() => {})
    return result
  }

  private async poll(): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      for (const { id, folder } of this.deps.store.listWorkspaces()) {
        if (!folder || (await signature(folder).catch(errorMessage)) === this.seen.get(id)) continue
        await this.sync()
        return
      }
    } finally {
      this.polling = false
    }
  }

  private async syncAll(changed = false): Promise<void> {
    const before = JSON.stringify(this.statuses)
    const statuses: FolderStatus[] = []
    for (const workspace of this.deps.store.listWorkspaces()) {
      const { id, folder } = workspace
      if (!folder) {
        this.seen.delete(id)
        continue
      }
      try {
        const { files, applied } = await this.syncFolder(workspace, folder)
        statuses.push({ workspaceId: id, folder, problem: null, files })
        changed ||= applied
      } catch (error) {
        this.seen.set(id, await signature(folder).catch(errorMessage))
        statuses.push({ workspaceId: id, folder, problem: errorMessage(error), files: [] })
      }
    }
    this.statuses = statuses
    if (changed || JSON.stringify(statuses) !== before) this.deps.changed()
  }

  private async syncFolder(workspace: Workspace, folder: string): Promise<{ files: FolderFile[]; applied: boolean }> {
    let applied = false
    // One change can make another possible, such as a handoff to a bot that comes later in the list.
    for (let pass = 0; ; pass++) {
      const mark = await settled(folder)
      const result = await this.pass(workspace, folder)
      applied ||= result.applied
      if ((!result.applied && !result.wrote) || pass > MAX_FILES) {
        this.seen.set(workspace.id, mark)
        return { files: result.files, applied }
      }
    }
  }

  private async pass(workspace: Workspace, folder: string): Promise<{ files: FolderFile[]; applied: boolean; wrote: boolean }> {
    const { store } = this.deps
    const files: FolderFile[] = []
    const found = new Map<string, Found>()
    for (const path of await list(folder)) {
      try {
        const file = await read(folder, path)
        if (file) found.set(path, file)
      } catch (error) {
        files.push({ ...blank(path), hash: null, state: 'error', problem: errorMessage(error) })
      }
    }
    const unreadable = new Set(files.map(({ path }) => path))
    const bots = store.botsIn(workspace.id)
    const rows = new Map(store.botFiles(workspace.id).map((row) => [row.botId, row]))
    const claimed = new Set([...rows.values()].map(({ path }) => path))
    let applied = false
    let wrote = false

    for (const file of found.values()) {
      if (claimed.has(file.path)) continue
      if (!looksLikeBot(file.text)) continue
      const base = { ...blank(file.path), hash: file.hash }
      try {
        const { config, missingProvider } = this.parseLoosely(file)
        const bot = bots.find((other) => other.config.name === config.name)
        const row = bot && rows.get(bot.id)
        if (bot && row && (found.has(row.path) || unreadable.has(row.path))) {
          files.push({ ...base, name: config.name, state: 'error', problem: `${row.path} already has the bot called ${config.name}` })
        } else if (bot) {
          // The same bot under a new file name, or a bot that was in both places before they were linked.
          const next: BotFile = { botId: bot.id, workspaceId: workspace.id, path: file.path, hash: row?.hash ?? null, synced: row?.synced ?? null }
          store.setBotFile(next)
          rows.set(bot.id, next)
        } else {
          const problem = await this.problemWith(undefined, workspace.id, config, missingProvider)
          files.push({ ...base, name: config.name, state: 'new', problem, config, after: this.text(config) })
        }
      } catch (error) {
        files.push({ ...base, state: 'error', problem: errorMessage(error) })
      }
    }

    for (const { id } of bots) {
      // An earlier change may have renamed something in this one.
      const bot = store.getBot(id)
      if (!bot) continue
      const row = rows.get(bot.id)
      if (!row) {
        const path = freeName(bot.config.name, new Set([...(await readdir(folder)), ...[...rows.values()].map((other) => other.path)].map((name) => name.toLowerCase())))
        await this.write(folder, bot, path, null)
        rows.set(bot.id, { botId: bot.id, workspaceId: workspace.id, path, hash: null, synced: null })
        wrote = true
        continue
      }
      if (unreadable.has(row.path)) {
        Object.assign(files.find(({ path }) => path === row.path) ?? {}, { botId: bot.id, name: bot.config.name })
        continue
      }
      const file = found.get(row.path)
      const base = { ...blank(row.path), botId: bot.id, name: bot.config.name, hash: file?.hash ?? null }
      if (!file) {
        files.push({ ...base, state: 'missing', before: this.text(bot.config) })
        continue
      }
      const fileChanged = file.hash !== row.hash
      const botChanged = !this.agreesWith(row, bot.config)
      if (!fileChanged) {
        if (botChanged) {
          await this.write(folder, bot, row.path, file)
          wrote = true
        }
        files.push(base)
        continue
      }
      try {
        const { config, missingProvider } = this.parseLoosely(file)
        if (canonical(config) === canonical(bot.config)) {
          this.markSynced(bot, row.path, file.hash)
          files.push(base)
          continue
        }
        const compared = { ...base, config, before: this.text(bot.config), after: this.text(config) }
        const reasons = reviewReasons(bot.config, config)
        const problem = await this.problemWith(bot.id, workspace.id, config, missingProvider)
        if (botChanged) files.push({ ...compared, state: 'conflict', reasons, problem })
        else if (reasons.length > 0 || problem !== null || workspace.review === 'all') files.push({ ...compared, state: 'review', reasons, problem })
        // The check can take a while. If the bot was edited meanwhile, the next pass looks at it afresh.
        else if (canonical(store.getBot(bot.id)?.config) === canonical(bot.config)) {
          this.markSynced(store.saveBot(bot.id, config, { from: 'folder' }), row.path, file.hash)
          applied = true
        } else applied = store.getBot(bot.id) !== null
      } catch (error) {
        files.push({ ...base, state: 'error', problem: errorMessage(error), before: this.text(bot.config) })
      }
    }
    return { files: files.sort((a, b) => a.path.localeCompare(b.path)), applied, wrote }
  }

  private async problemWith(id: string | undefined, workspaceId: string, config: BotConfig, missingProvider: string | null): Promise<string | null> {
    if (missingProvider !== null) return `There is no provider called “${missingProvider}”`
    return this.deps.check(id, workspaceId, config).then(() => null, errorMessage)
  }

  private parseLoosely({ text }: Found) {
    if (/^(<{7}|>{7}) /m.test(text)) throw new Error('This file has merge conflicts that are not resolved yet')
    return fromShortYaml(text, this.deps.store.listProviders())
  }

  private parse(file: Found): BotConfig {
    const { config, missingProvider } = this.parseLoosely(file)
    if (missingProvider !== null) throw new Error(`There is no provider called “${missingProvider}”`)
    return config
  }

  private text(config: BotConfig): string {
    return toYaml(config, this.deps.store.listProviders())
  }

  /** False too if a provider was renamed, so that the file gets the new name. */
  private agreesWith({ synced }: BotFile, config: BotConfig): boolean {
    if (synced === null) return false
    try {
      return canonical(fromShortYaml(synced, this.deps.store.listProviders()).config) === canonical(config)
    } catch {
      return false
    }
  }

  private markSynced(bot: Bot, path: string, hash: string): void {
    this.deps.store.setBotFile({ botId: bot.id, workspaceId: bot.workspaceId, path, hash, synced: this.text(bot.config) })
  }

  /** `before` is the content being replaced. Null means the file must not exist yet. */
  private async write(folder: string, bot: Bot, path: string, before: Found | null): Promise<void> {
    if (!before) {
      const text = this.text(bot.config)
      await writeFile(join(folder, path), text, { flag: 'wx' })
      return this.markSynced(bot, path, hashOf(text))
    }
    const text = updateYaml(before.text, bot.config, this.deps.store.listProviders())
    const draft = join(folder, `.${randomUUID()}.tmp`)
    await writeFile(draft, text, { flag: 'wx' })
    try {
      if ((await read(folder, path))?.hash !== before.hash) throw new Error(`${path} changed while it was being saved`)
      // Replaces the name itself, so a link put there meanwhile is never followed.
      await rename(draft, join(folder, path))
    } finally {
      await unlink(draft).catch(() => {})
    }
    this.markSynced(bot, path, hashOf(text))
  }
}

const blank = (path: string): FolderFile => ({ path, botId: null, name: path, state: 'synced', hash: null, reasons: [], problem: null, config: null, before: null, after: null })
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex')

/** Other YAML files can live in the folder too. One that cannot be read at all might be a bot, so the user hears of it. */
function looksLikeBot(text: string): boolean {
  try {
    const document: unknown = parse(text)
    return typeof document === 'object' && document !== null && 'name' in document && 'model' in document
  } catch {
    return true
  }
}

function freeName(name: string, taken: Set<string>): string {
  const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'bot'
  for (let count = 1; ; count++) {
    const path = `${slug}${count === 1 ? '' : `-${count}`}.yaml`
    if (!taken.has(path)) return path
  }
}

async function list(folder: string): Promise<string[]> {
  const names = await readdir(folder).catch(() => {
    throw new Error(`The folder ${folder} is not there`)
  })
  const paths = names.filter((name) => FileName.safeParse(name).success).sort()
  if (paths.length > MAX_FILES) throw new Error(`This folder has more than ${MAX_FILES} YAML files`)
  return paths
}

/** Null if there is no such file. A repository can contain links, which could lead anywhere, so they are refused. */
async function read(folder: string, path: string): Promise<Found | null> {
  const missing = (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
  const info = await lstat(join(folder, path)).catch(missing)
  if (!info) return null
  if (!info.isFile()) throw new Error('This is a link or a folder, not a file')
  if (info.size > MAX_FILE) throw new Error('This file is too large to be a bot')
  const file = await open(join(folder, path), constants.O_RDONLY | constants.O_NOFOLLOW).catch(missing)
  if (!file) return null
  try {
    const text = await file.readFile('utf8')
    return { path, text, hash: hashOf(text) }
  } finally {
    await file.close()
  }
}

/** Changes whenever a file in the folder does. */
async function signature(folder: string): Promise<string> {
  const parts = await Promise.all(
    (await list(folder)).map(async (path) => {
      const info = await lstat(join(folder, path), { bigint: true }).catch(() => null)
      return `${path} ${info?.ino} ${info?.size} ${info?.mtimeNs}`
    }),
  )
  return parts.join('\n')
}

/** Waits until nothing has changed for a moment, so that a file git is still writing is not read half done. */
async function settled(folder: string): Promise<string> {
  let last = await signature(folder)
  for (let attempt = 0; attempt < 20; attempt++) {
    const recent = await newest(folder)
    if (Date.now() - recent > SETTLE_MS) return last
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
    const next = await signature(folder)
    if (next === last) return last
    last = next
  }
  return last
}

async function newest(folder: string): Promise<number> {
  const times = await Promise.all((await list(folder)).map((path) => lstat(join(folder, path)).then(({ mtimeMs }) => mtimeMs, () => 0)))
  return Math.max(0, ...times.filter((time) => time <= Date.now()))
}
