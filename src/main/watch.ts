import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAX_UPLOAD_BYTES } from '../shared/ipc.ts'
import { matchesName, type Found, type Trigger } from '../shared/trigger.ts'

/** Names that programs use while they are still writing. */
const UNFINISHED = /^[.~]|\.(part|partial|crdownload|download|tmp|swp)$|~$/i

/** The news is gone, so there is no point in trying again. */
export class GoneError extends Error {}

/** Where a folder in a bot's settings is. */
export const pathOf = (folder: string) => (folder.startsWith('~/') ? join(homedir(), folder.slice(2)) : folder)

/** The files directly in a folder. A changed file counts as another one. Links are left out, since they could lead anywhere. */
export async function filesIn({ folder, match }: Extract<Trigger, { type: 'folder' }>): Promise<Found[]> {
  const dir = pathOf(folder)
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => {
    throw new Error(`The folder ${folder} cannot be read`)
  })
  const files = await Promise.all(
    entries.filter((entry) => entry.isFile() && !UNFINISHED.test(entry.name) && matchesName(match, entry.name)).map(async ({ name }) => {
      const info = await lstat(join(dir, name)).catch(() => null)
      return info?.isFile() ? [{ id: `${name}|${info.mtimeMs}|${info.size}`, text: name, at: info.mtimeMs }] : []
    }),
  )
  return files.flat().toSorted((a, b) => a.at - b.at).map(({ id, text }) => ({ id, text }))
}

export async function readNewFile(folder: string, name: string): Promise<Uint8Array> {
  const file = await open(join(pathOf(folder), name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw new GoneError(`${name} is no longer there, or cannot be read`)
  })
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new GoneError(`${name} is not a file`)
    if (info.size > MAX_UPLOAD_BYTES) throw new GoneError(`${name} is over 200 MB`)
    return await file.readFile()
  } finally {
    await file.close()
  }
}
