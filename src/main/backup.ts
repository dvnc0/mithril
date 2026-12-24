import { constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { z } from 'zod'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import type { BackupResult } from '../shared/upkeep.ts'
import { Store } from './store.ts'

const DB = 'mithril.db'
const MANIFEST = 'mithril-backup.json'
const HASH = /^[0-9a-f]{64}$/
const ARCHIVE = /^([A-Za-z0-9]+)\.tar\.gz$/
/** What was replaced by the last restore. */
const REPLACED = 'before-restore'
const STAGED = 'restore'

const Manifest = z.object({ version: z.literal(1), createdAt: z.string(), incomplete: z.array(z.string()) })

type Deps = { store: Store; sandbox: SandboxRuntime; dataDir: string; isBusy: (botId: string) => boolean }

/**
 * Copies everything into a new folder inside `folder`: the database, stored files, and the files on every bot's computer.
 * Secrets stay encrypted with this computer's keyring.
 */
export async function createBackup({ store, sandbox, dataDir, isBusy }: Deps, folder: string): Promise<BackupResult> {
  const target = checkTarget(store, dataDir, folder)
  const createdAt = new Date()
  const [day, time] = new Date(createdAt.getTime() - createdAt.getTimezoneOffset() * 60_000).toISOString().split(/[T.]/)
  const path = join(target, `mithril-backup-${day}-${time?.replaceAll(':', '')}`)
  const partial = `${path}.partial`
  store.append(null, { type: 'backup.created', to: path })
  await mkdir(partial, { mode: 0o700 })
  try {
    // First, since every file that it mentions already exists.
    await store.backupTo(join(partial, DB))
    await chmod(join(partial, DB), 0o600)
    await copyFiles(join(dataDir, 'blobs'), join(partial, 'blobs'), HASH)
    await mkdir(join(partial, 'computers'), { mode: 0o700 })
    const existing = await sandbox.computers()
    const incomplete: string[] = []
    for (const { id, config } of store.listBots().filter((bot) => existing.includes(bot.id))) {
      const wasBusy = isBusy(id)
      const isWhole = await sandbox.exportFiles(id, join(partial, 'computers', `${id}.tar.gz`))
      if (!isWhole || wasBusy || isBusy(id)) incomplete.push(config.name)
    }
    await writeFile(join(partial, MANIFEST), JSON.stringify({ version: 1, createdAt: createdAt.toISOString(), incomplete }), { mode: 0o600 })
    await rename(partial, path)
    return { path, incomplete }
  } catch (error) {
    await rm(partial, { recursive: true, force: true })
    throw error
  }
}

function checkTarget(store: Store, dataDir: string, folder: string): string {
  if (!isAbsolute(folder)) throw new Error('Give the full path of the folder')
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${folder}`)
  const target = realpathSync(folder)
  const isIn = (parent: string) => `${target}${sep}`.startsWith(`${parent}${sep}`)
  if (isIn(realpathSync(dataDir))) throw new Error('Choose a folder outside Mithril’s own')
  const shared = store.listWorkspaces().find((workspace) => workspace.folder !== null && isIn(workspace.folder))
  if (shared) throw new Error(`That is in the folder of ${shared.name}, which may be shared with others. A backup holds everything your bots did`)
  return target
}

/** Checks a backup and puts a copy in place, to be used the next time Mithril starts. */
export async function stageRestore(dataDir: string, folder: string): Promise<void> {
  if (!isAbsolute(folder)) throw new Error('Give the full path of the backup')
  if (!existsSync(join(folder, MANIFEST)) || !existsSync(join(folder, DB))) throw new Error('This folder is not a backup of Mithril. Choose one called mithril-backup-…')
  const manifest = Manifest.safeParse(JSON.parse(readFileSync(join(folder, MANIFEST), 'utf8')))
  if (!manifest.success) throw new Error('This backup comes from another version of Mithril')
  const partial = join(dataDir, `${STAGED}.partial`)
  await rm(partial, { recursive: true, force: true })
  await mkdir(partial, { mode: 0o700 })
  try {
    await copyFile(join(folder, DB), join(partial, DB))
    await chmod(join(partial, DB), 0o600)
    const store = new Store(join(partial, DB))
    try {
      store.prepareRestored(manifest.data.createdAt)
    } finally {
      store.close()
    }
    await copyFiles(join(folder, 'blobs'), join(partial, 'blobs'), HASH)
    await copyFiles(join(folder, 'computers'), join(partial, 'computers'), ARCHIVE)
    // Only one earlier state is kept, and only once there is a new one to take its place.
    await rm(join(dataDir, REPLACED), { recursive: true, force: true })
    await rm(join(dataDir, STAGED), { recursive: true, force: true })
    await rename(partial, join(dataDir, STAGED))
  } catch (error) {
    await rm(partial, { recursive: true, force: true })
    throw error
  }
}

/** Swaps in a restored database and files. Call before opening the database. Safe to repeat if it was cut off. */
export function applyRestore(dataDir: string): void {
  const staged = join(dataDir, STAGED)
  if (!existsSync(staged)) return
  const replaced = join(dataDir, REPLACED)
  mkdirSync(replaced, { recursive: true, mode: 0o700 })
  // The write-ahead log must never meet another database, so everything old leaves before anything new comes.
  for (const [name, companions] of [[DB, [`${DB}-wal`, `${DB}-shm`]], ['blobs', []]] as const) {
    if (!existsSync(join(staged, name))) continue
    for (const old of [name, ...companions]) if (existsSync(join(dataDir, old))) renameSync(join(dataDir, old), join(replaced, old))
    renameSync(join(staged, name), join(dataDir, name))
  }
}

/** Puts back the files on the bots' computers after a restore. Needs Docker, and that no computer is running. */
export async function restoreComputers(dataDir: string, store: Store, sandbox: SandboxRuntime): Promise<void> {
  const staged = join(dataDir, STAGED)
  if (!existsSync(staged)) return
  const from = join(staged, 'computers')
  const done = join(staged, 'done')
  await mkdir(done, { recursive: true })
  const finished = new Set(await readdir(done))
  for (const { id } of store.listBots()) {
    if (finished.has(id)) continue
    // A bot that had no files then has none now.
    await sandbox.resetWorkspace(id)
    const archive = join(from, `${id}.tar.gz`)
    if (existsSync(archive)) await sandbox.importFiles(id, archive)
    await writeFile(join(done, id), '')
  }
  rmSync(staged, { recursive: true, force: true })
}

/** Only ordinary files with the names Mithril gives them. */
async function copyFiles(from: string, to: string, names: RegExp): Promise<void> {
  await mkdir(to, { mode: 0o700 })
  const entries = await readdir(from, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !names.test(entry.name)) continue
    await copyFile(join(from, entry.name), join(to, entry.name), constants.COPYFILE_FICLONE)
    await chmod(join(to, entry.name), 0o600)
  }
}
