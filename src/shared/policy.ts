import { z } from 'zod'

export const PolicyChoice = z.enum(['allow', 'ask', 'deny'])
export type PolicyChoice = z.infer<typeof PolicyChoice>

export const Policy = z.strictObject({
  shell: PolicyChoice,
  // Defaults let policies saved before these tools existed still load.
  browser: PolicyChoice.default('allow'),
  computer: PolicyChoice.default('deny'),
  'network.newDomain': PolicyChoice,
  'secrets.use': PolicyChoice,
})
export type Policy = z.infer<typeof Policy>

/**
 * Work inside the sandbox is free; reaching outside it asks first. Mouse and keyboard control is off
 * because it needs a model that can read images.
 */
export const DEFAULT_POLICY: Policy = {
  shell: 'allow',
  browser: 'allow',
  computer: 'deny',
  'network.newDomain': 'ask',
  'secrets.use': 'ask',
}

/** Tools a bot can be given. Each has a policy entry of the same name. */
export const TOOL_NAMES = ['shell', 'browser', 'computer'] as const
export type ToolName = (typeof TOOL_NAMES)[number]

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
