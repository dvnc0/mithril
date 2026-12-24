import { statSync } from 'node:fs'
import type { SandboxRuntime } from '../sandbox/runtime.ts'
import { errorMessage } from '../shared/errors.ts'
import { isOver } from '../shared/report.ts'
import type { StorageReport } from '../shared/upkeep.ts'
import type { BlobStore } from './blobs.ts'
import { upkeepOf } from './spending.ts'
import type { Store } from './store.ts'

const DAY = 24 * 60 * 60_000

type Deps = { store: Store; blobs: BlobStore; sandbox: SandboxRuntime; dbPath: string }

/** What Mithril keeps on disk. Deleting files never touches the log, which still says that they existed. */
export class Storage {
  private busy: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: Deps) {}

  /** Runs `work` while no files are being deleted. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.busy.then(work)
    this.busy = result.catch(() => {})
    return result
  }

  async report(): Promise<StorageReport> {
    const { store, blobs, sandbox, dbPath } = this.deps
    const files = store.filesSince('files', null)
    const pile = (wanted: boolean) => {
      const items = blobs.list().filter(({ hash }) => files.has(hash) === wanted)
      return { count: items.length, bytes: items.reduce((sum, { size }) => sum + size, 0) }
    }
    const report = { pictures: pile(false), files: pile(true), databaseBytes: ['', '-wal'].reduce((sum, end) => sum + (statSync(`${dbPath}${end}`, { throwIfNoEntry: false })?.size ?? 0), 0) }
    try {
      const names = new Map(store.listBots().map(({ id, config }) => [id, config.name]))
      const sizes = await sandbox.diskUse(await sandbox.computers())
      const computers = [...sizes].filter(([id]) => !id.startsWith('test-')).map(([id, bytes]) => ({ id, name: names.get(id) ?? null, bytes }))
      return { ...report, computers: computers.toSorted((a, b) => b.bytes - a.bytes), problem: null }
    } catch (error) {
      return { ...report, computers: [], problem: errorMessage(error) }
    }
  }

  /** Deletes what is older than the user wants to keep, and computers of tests that a crash left behind. */
  clean(now = Date.now()): Promise<{ count: number; bytes: number }> {
    return this.exclusive(async () => {
      const deleted = this.cleanFiles(now)
      await this.cleanTests()
      return deleted
    })
  }

  private cleanFiles(now: number): { count: number; bytes: number } {
    const { store, blobs } = this.deps
    const { keepPicturesDays, keepFilesDays } = upkeepOf(store)
    if (keepPicturesDays === null && keepFilesDays === null) return { count: 0, bytes: 0 }
    const since = (days: number | null) => (days === null ? null : new Date(now - days * DAY))
    // The same contents are stored once, so a file stays as long as anything recent refers to it.
    const kept = new Set([...store.filesSince('pictures', since(keepPicturesDays)), ...store.filesSince('files', since(keepFilesDays))])
    // A new file is stored just before the log mentions it.
    const old = blobs.list().filter(({ hash, savedAt }) => !kept.has(hash) && savedAt < now - DAY)
    const deleted = { count: old.length, bytes: old.reduce((sum, { size }) => sum + size, 0) }
    if (old.length === 0) return deleted
    store.append(null, { type: 'files.deleted', ...deleted })
    for (const { hash } of old) blobs.remove(hash)
    return deleted
  }

  private async cleanTests(): Promise<void> {
    const { store, sandbox } = this.deps
    for (const id of await sandbox.computers().catch(() => [])) {
      const runId = /^test-([^-]+)-/.exec(id)?.[1]
      const run = runId === undefined ? null : store.getRun(runId)
      if (run && isOver(run)) await sandbox.resetWorkspace(id).catch((error: unknown) => console.error('Could not delete the computer of a test:', errorMessage(error)))
    }
  }

  /** Deletes a computer that no bot uses. */
  async deleteComputer(id: string): Promise<void> {
    const { store, sandbox } = this.deps
    if (store.getBot(id) || id.startsWith('test-')) throw new Error('A bot still uses this computer')
    if (!(await sandbox.computers()).includes(id)) throw new Error('That computer no longer exists')
    store.append(null, { type: 'config.changed', entity: 'computer', entityId: id, action: 'deleted', detail: null })
    await sandbox.resetWorkspace(id)
  }
}
