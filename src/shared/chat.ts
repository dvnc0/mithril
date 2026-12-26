import { z } from 'zod'
import type { AuditRecord } from './events.ts'
import type { ModelRef } from './model.ts'

/** A conversation in which the user plans and builds bots with an assistant. */
export type Chat = {
  id: string
  workspaceId: string
  title: string
  model: ModelRef
  startedAt: string
  updatedAt: string
  /** The assistant is working. */
  busy: boolean
}

const Name = z.string().trim().min(1).max(200)

/** What the assistant can do. It can look and suggest, and only the user can save. */
export const BUILDER_TOOLS = {
  propose_plan: {
    about: 'Show the user a plan to approve. Call this before you draft a new bot, and again if the plan changes. End your turn afterwards.',
    input: z.object({ title: z.string().trim().min(1).max(120), plan: z.string().trim().min(1).max(20_000).describe('Markdown in plain words') }),
  },
  propose_bot: {
    about: 'Show the user a draft of a whole bot as YAML, which they can save. The draft is checked first; if something is wrong you learn what, and can send a better one. A new bot needs an approved plan.',
    input: z.object({
      yaml: z.string().min(1).max(500_000),
      bot: Name.optional().describe('The name of the existing bot to change. Leave out for a new bot'),
    }),
  },
  read_bot: { about: 'Read an existing bot as YAML. Always do this before you change one.', input: z.object({ bot: Name }) },
  read_last_run: { about: 'See how the latest run of a bot went, to find out what to improve.', input: z.object({ bot: Name }) },
  list_models: {
    about: 'Find models of a provider, with prices in dollars per million tokens.',
    input: z.object({ provider: Name, search: z.string().max(100).default('').describe('Part of the model’s id') }),
  },
} as const
export type BuilderTool = keyof typeof BUILDER_TOOLS
export const isBuilderTool = (name: string): name is BuilderTool => Object.hasOwn(BUILDER_TOOLS, name)

export type Plan = { seq: number; title: string; plan: string; approved: boolean; /** A later plan took its place. */ replaced: boolean }
export type Draft = { seq: number; yaml: string; /** The bot it changes. */ bot: string | null; /** The bot it was saved as. */ savedAs: string | null }

/** The input of each call to a tool that worked. Models may use an id twice, so a call is known by its place in the log. */
function worked<T extends BuilderTool>(records: AuditRecord[], tool: T): { seq: number; input: z.output<(typeof BUILDER_TOOLS)[T]['input']> }[] {
  return records.flatMap(({ seq, event }, index) => {
    if (event.type !== 'tool.call' || event.name !== tool) return []
    const result = records.slice(index + 1).find(({ event: other }) => other.type === 'tool.result' && other.toolUseId === event.toolUseId)?.event
    const input = BUILDER_TOOLS[tool].input.safeParse(event.input)
    return result?.type === 'tool.result' && result.status === 'success' && input.success ? [{ seq, input: input.data as z.output<(typeof BUILDER_TOOLS)[T]['input']> }] : []
  })
}

export function plansIn(records: AuditRecord[]): Plan[] {
  const approved = new Set(records.flatMap(({ event }) => (event.type === 'chat.approved' ? [event.plan] : [])))
  return worked(records, 'propose_plan').map(({ seq, input }, index, all) => ({ seq, ...input, approved: approved.has(seq), replaced: index < all.length - 1 }))
}

export function draftsIn(records: AuditRecord[]): Draft[] {
  const saved = new Map(records.flatMap(({ event }) => (event.type === 'chat.saved' ? [[event.draft, event.botId] as const] : [])))
  return worked(records, 'propose_bot').map(({ seq, input }) => ({ seq, yaml: input.yaml, bot: input.bot ?? null, savedAs: saved.get(seq) ?? null }))
}

/** What the assistant has not heard yet, in the user's words. */
export function unheard(records: AuditRecord[], heard: number): string {
  const plans = plansIn(records)
  return records
    .filter(({ seq }) => seq > heard)
    .flatMap(({ event }) => {
      if (event.type === 'user.message') return [event.text]
      if (event.type === 'chat.approved') return [`I approve the plan “${plans.find(({ seq }) => seq === event.plan)?.title ?? ''}”. Build it now.`]
      if (event.type === 'chat.saved') return [`(I saved your draft as the bot “${event.botName}”.)`]
      return []
    })
    .join('\n\n')
}
