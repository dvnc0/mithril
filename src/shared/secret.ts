import { z } from 'zod'
import { HostPattern } from './hosts.ts'

/** Names that would change how programs in the bot's computer behave. */
const RESERVED = /^(PATH|HOME|USER|SHELL|PWD|IFS|ENV|LANG|HOSTNAME|TERM|NODE_OPTIONS|(LD|LC|BASH|PYTHON|PERL5|RUBY|GIT|SSL|CURL|REQUESTS|MITHRIL)_?.*|.*_PROXY|NODE_EXTRA_CA_CERTS)$/

export const SecretName = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'Use capital letters, digits, and underscores, like GITHUB_TOKEN')
  .refine((name) => !RESERVED.test(name) || /_(TOKEN|KEY|SECRET|PASSWORD)$/.test(name), 'That name is reserved by the system')

export const SecretValue = z
  .string()
  .trim()
  .min(8, 'Secrets must be at least 8 characters, so they can be reliably hidden from logs')
  .max(8000)
  .regex(/^[\x20-\x7e]+$/, 'Secrets must be a single line of ordinary characters')

export const SecretInput = z.strictObject({
  id: z.string().optional(),
  name: SecretName,
  /** Null shares it with every workspace. Omitted: keep it where it is. */
  workspaceId: z.string().nullable().optional(),
  hosts: z.array(HostPattern).min(1, 'List at least one domain that may receive this secret').max(50),
  /** Omitted: keep the stored value. */
  value: SecretValue.optional(),
})

export type Secret = { id: string; name: string; workspaceId: string | null; hosts: string[] }
