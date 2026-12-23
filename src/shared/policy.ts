import { z } from 'zod'

export const PolicyChoice = z.enum(['allow', 'ask', 'deny'])
export type PolicyChoice = z.infer<typeof PolicyChoice>

export const Policy = z.strictObject({
  shell: PolicyChoice,
  'network.newDomain': PolicyChoice,
  'secrets.use': PolicyChoice,
})
export type Policy = z.infer<typeof Policy>

/** Work inside the sandbox is free; reaching outside it asks first. */
export const DEFAULT_POLICY: Policy = { shell: 'allow', 'network.newDomain': 'ask', 'secrets.use': 'ask' }

export const ApprovalSubject = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tool'), toolUseId: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ kind: z.literal('network'), host: z.string() }),
  z.object({ kind: z.literal('secret'), name: z.string(), host: z.string() }),
])
export type ApprovalSubject = z.infer<typeof ApprovalSubject>

/** `used` is an approved tool call that has since run, so the approval cannot cover another call. */
export const ApprovalStatus = z.enum(['pending', 'approved', 'denied', 'used', 'cancelled'])
export type ApprovalStatus = z.infer<typeof ApprovalStatus>

export type Approval = { id: string; runId: string; subject: ApprovalSubject; status: ApprovalStatus; createdAt: string }
