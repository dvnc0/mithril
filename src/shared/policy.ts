import { z } from 'zod'

export const PolicyChoice = z.enum(['allow', 'ask', 'deny'])
export type PolicyChoice = z.infer<typeof PolicyChoice>

export const Policy = z.strictObject({
  shell: PolicyChoice,
  // Defaults let policies saved before these tools existed still load.
  browser: PolicyChoice.default('allow'),
  computer: PolicyChoice.default('deny'),
  'network.newDomain': PolicyChoice,
  /** Whether pages in the browser may load parts from any public site. Has no effect if other sites are blocked. */
  'network.pageContent': z.enum(['allow', 'deny']).default('deny'),
  'secrets.use': PolicyChoice,
  /** Calling tools of connected MCP servers. */
  'mcp.use': PolicyChoice.default('ask'),
  /** Searching the web with the service the user set up. What a bot searches for leaves this computer. */
  'web.search': PolicyChoice.default('ask'),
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
  'network.pageContent': 'deny',
  'secrets.use': 'ask',
  'mcp.use': 'ask',
  'web.search': 'ask',
}

/** Tools a bot can be given. Each has a policy entry of the same name. */
export const TOOL_NAMES = ['shell', 'browser', 'computer'] as const
export type ToolName = (typeof TOOL_NAMES)[number]

export const ApprovalSubject = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tool'), toolUseId: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ kind: z.literal('network'), host: z.string() }),
  z.object({ kind: z.literal('secret'), name: z.string(), host: z.string() }),
  z.object({ kind: z.literal('step'), stepId: z.string(), message: z.string() }),
  /** Approving a question means answering it. */
  z.object({ kind: z.literal('question'), stepId: z.string(), message: z.string(), choices: z.array(z.string()).default([]) }),
])
export type ApprovalSubject = z.infer<typeof ApprovalSubject>

/** The answer as the bot gets it, or null if it is not one of the choices the question gives. */
export function acceptedAnswer(subject: ApprovalSubject, answer: string): string | null {
  if (subject.kind !== 'question' || subject.choices.length === 0) return answer
  const same = (text: string) => text.trim().toLowerCase()
  return subject.choices.find((choice) => same(choice) === same(answer)) ?? null
}

/** `used` is an approved tool call that has since run, so the approval cannot cover another call. */
export const ApprovalStatus = z.enum(['pending', 'approved', 'denied', 'used', 'cancelled'])
export type ApprovalStatus = z.infer<typeof ApprovalStatus>

export type Approval = { id: string; runId: string; subject: ApprovalSubject; status: ApprovalStatus; answer: string | null; createdAt: string }
