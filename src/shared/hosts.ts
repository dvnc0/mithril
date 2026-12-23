import { z } from 'zod'

const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?'
const HOSTNAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`)

/** Lower-cases a host and drops the optional trailing dot. Null when it is not a plain DNS name. */
export function normalizeHost(host: string): string | null {
  const value = host.toLowerCase().replace(/\.$/, '')
  // A numeric last label means some spelling of an IP address, never a public DNS name.
  return HOSTNAME.test(value) && !/^(\d+|0x[0-9a-f]*)$/.test(value.split('.').at(-1) ?? '') ? value : null
}

/** An exact host, or `*.example.com` for every subdomain of example.com (but not example.com itself). */
export const HostPattern = z
  .string()
  .trim()
  .transform((value, context) => {
    const wildcard = value.startsWith('*.')
    const host = normalizeHost(wildcard ? value.slice(2) : value)
    if (host) return wildcard ? `*.${host}` : host
    context.addIssue({ code: 'custom', message: `"${value}" is not a domain. Use example.com or *.example.com, without https://` })
    return z.NEVER
  })

export function matchesHost(pattern: string, host: string): boolean {
  return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern
}
