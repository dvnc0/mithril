import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const HASH = /^[0-9a-f]{64}$/

/** Files named by the hash of their contents, so the audit log can prove which file it refers to. */
export class BlobStore {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  save(data: Uint8Array): string {
    const hash = createHash('sha256').update(data).digest('hex')
    const path = this.path(hash)
    if (!existsSync(path)) {
      writeFileSync(`${path}.partial`, data, { mode: 0o600 })
      renameSync(`${path}.partial`, path)
    }
    return hash
  }

  read(hash: string): Uint8Array {
    return readFileSync(this.existing(hash))
  }

  /** Throws if the file was deleted to save space. */
  existing(hash: string): string {
    const path = this.path(hash)
    if (!existsSync(path)) throw new Error('This file was deleted to save space')
    return path
  }

  list(): { hash: string; size: number; savedAt: number }[] {
    return readdirSync(this.dir).filter((name) => HASH.test(name)).flatMap((hash) => {
      const info = statSync(join(this.dir, hash), { throwIfNoEntry: false })
      return info?.isFile() ? [{ hash, size: info.size, savedAt: info.mtimeMs }] : []
    })
  }

  remove(hash: string): void {
    rmSync(this.path(hash), { force: true })
  }

  path(hash: string): string {
    if (!HASH.test(hash)) throw new Error('Invalid file reference')
    return join(this.dir, hash)
  }
}
