import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
    return readFileSync(this.path(hash))
  }

  path(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid file reference')
    return join(this.dir, hash)
  }
}
