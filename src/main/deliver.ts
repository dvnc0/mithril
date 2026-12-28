import { open, stat, unlink } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { pathOf } from './watch.ts'

const MAX_COPIES = 1000

/** Bots and other programs choose names, so this leaves only a plain one that is not hidden. */
export function safeFileName(name: string): string {
  const cleaned = basename(name.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').replace(/^\.+/, '')
  return cleaned.slice(0, 200) || 'file'
}

/**
 * Copies a file that a bot saved into a folder of the user, and gives its path. The bot chose the name, so it never
 * replaces a file, follows a link, or makes a hidden file that some program might load.
 */
export async function deliver(folder: string, wanted: string, data: Uint8Array): Promise<string> {
  const dir = pathOf(folder)
  // Not created, since a drive that is not connected would look just the same.
  if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new Error(`The folder ${folder} is not there`)
  const name = safeFileName(wanted)
  const ending = extname(name)
  const stem = name.slice(0, name.length - ending.length)
  for (let copy = 1; copy <= MAX_COPIES; copy++) {
    const path = join(dir, copy === 1 ? name : `${stem} (${copy})${ending}`)
    const file = await open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return null
      throw new Error(`${name} could not be saved in ${folder} (${error.code ?? error.message})`)
    })
    if (!file) continue
    try {
      await file.writeFile(data)
      return path
    } catch (error) {
      // Half a file is worse than none.
      await unlink(path).catch(() => {})
      throw new Error(`${name} could not be saved in ${folder} (${(error as NodeJS.ErrnoException).code ?? 'unknown problem'})`)
    } finally {
      await file.close()
    }
  }
  throw new Error(`${folder} has too many files called ${name}`)
}
