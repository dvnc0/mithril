import { randomBytes } from 'node:crypto'
import { Transform, type TransformCallback } from 'node:stream'
import { matchesHost } from '../shared/hosts.ts'

export type GrantedSecret = { name: string; hosts: string[]; value: string }
export type PlacedSecret = GrantedSecret & { placeholder: string }

const PLACEHOLDER = /mst_[0-9a-f]{32}/g

export const withPlaceholders = (secrets: GrantedSecret[]): PlacedSecret[] =>
  secrets.map((secret) => ({ ...secret, placeholder: `mst_${randomBytes(16).toString('hex')}` }))

export type Substitution =
  | { ok: true; headers: Record<string, string | string[]>; used: PlacedSecret[]; sensitive: string[] }
  | { ok: false; reason: string }

/** Swaps placeholders for real values in request headers, only for secrets bound to this host. */
export function substitute(headers: Record<string, string | string[]>, host: string, secrets: PlacedSecret[]): Substitution {
  const used = new Set<PlacedSecret>()
  const sensitive: string[] = []
  let problem: string | null = null

  const swap = (text: string) =>
    text.replace(PLACEHOLDER, (placeholder) => {
      const secret = secrets.find((candidate) => candidate.placeholder === placeholder)
      if (!secret) {
        problem ??= 'it contains a secret placeholder from another run'
        return placeholder
      }
      if (!secret.hosts.some((pattern) => matchesHost(pattern, host))) {
        problem ??= `${secret.name} may not be sent to ${host}`
        return placeholder
      }
      used.add(secret)
      return secret.value
    })

  const swapHeader = (value: string) => {
    // Basic auth hides the placeholder inside base64, as with `curl --user` and git over https.
    const basic = /^(basic\s+)([a-z0-9+/=]+)$/i.exec(value)
    if (basic?.[1] && basic[2]) {
      const decoded = Buffer.from(basic[2], 'base64').toString('utf8')
      const swapped = swap(decoded)
      if (swapped === decoded) return value
      const encoded = Buffer.from(swapped).toString('base64')
      sensitive.push(encoded)
      return basic[1] + encoded
    }
    return swap(value)
  }

  const result = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, Array.isArray(value) ? value.map(swapHeader) : swapHeader(value)]),
  )
  if (problem) return { ok: false, reason: problem }
  return { ok: true, headers: result, used: [...used], sensitive }
}

export const containsPlaceholder = (text: string) => text.search(PLACEHOLDER) !== -1

/** Stars out values as bytes stream past. Lengths are unchanged, so Content-Length stays correct. */
export class RedactStream extends Transform {
  private held: Buffer = Buffer.alloc(0)
  private readonly needles: Buffer[]

  constructor(values: string[]) {
    super()
    this.needles = values.filter(Boolean).map((value) => Buffer.from(value))
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    const data = Buffer.concat([this.held, chunk])
    for (const needle of this.needles) {
      for (let at = data.indexOf(needle); at !== -1; at = data.indexOf(needle, at + needle.length)) {
        data.fill('*', at, at + needle.length)
      }
    }
    // Hold back only what could be the start of a value, so streamed responses are not delayed.
    const keep = Math.max(0, ...this.needles.map((needle) => partialMatch(data, needle)))
    this.held = data.subarray(data.length - keep)
    callback(null, data.subarray(0, data.length - keep))
  }

  override _flush(callback: TransformCallback): void {
    callback(null, this.held)
  }
}

/** Length of the longest end of `data` that is also a beginning of `needle`. */
function partialMatch(data: Buffer, needle: Buffer): number {
  for (let length = Math.min(needle.length - 1, data.length); length > 0; length -= 1) {
    if (data.subarray(data.length - length).equals(needle.subarray(0, length))) return length
  }
  return 0
}
