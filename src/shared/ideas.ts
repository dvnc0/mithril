import { z } from 'zod'
import { BotConfig } from './bot.ts'
import { describeIssues } from './document.ts'
import { HostPattern, matchesHost } from './hosts.ts'
import { Software } from './software.ts'

const MAX_TITLE = 120
const MAX_REASON = 1000
const MAX_TEXT = 4000
const MAX_ENTRIES = 20

const Reason = z.string().trim().min(1).max(MAX_REASON)
const Text = z.string().max(MAX_TEXT)
/** So that the same change is written the same way each time. */
const sorted = (items: string[]) => [...new Set(items)].sort()

/** One change to a bot's setup. A blank `step` or `replace` counts as left out. */
export const IdeaChange = z.discriminatedUnion('kind', [
  /** Adds `text`, or puts it in the place of the passage `replace`. With `step`, in the prompt of that agent step. */
  z
    .object({ kind: z.literal('instructions'), step: z.string().max(40).default(''), replace: Text.default(''), text: Text.default('') })
    .refine(({ replace, text }) => replace !== '' || text.trim() !== '', { path: ['text'], message: 'Give the text to add' }),
  z.object({ kind: z.literal('site'), hosts: z.array(HostPattern).min(1).max(MAX_ENTRIES).transform(sorted) }),
  z
    .object({ kind: z.literal('software'), apt: Software.shape.apt.transform(sorted), pip: Software.shape.pip.transform(sorted), npm: Software.shape.npm.transform(sorted) })
    .refine(({ apt, pip, npm }) => apt.length + pip.length + npm.length > 0, 'Give at least one package under apt, pip or npm')
    .refine(({ apt, pip, npm }) => apt.length + pip.length + npm.length <= MAX_ENTRIES, `Give at most ${MAX_ENTRIES} packages`),
  /** Only the user can do anything about it. */
  z.object({ kind: z.literal('note'), text: Text.trim().min(1) }),
])
export type IdeaChange = z.infer<typeof IdeaChange>

/** What a bot gives the `improve` tool. */
export const ImproveInput = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('suggest'), title: z.string().trim().min(1).max(MAX_TITLE).regex(/^[^\r\n]*$/, 'Use one line'), why: Reason,
    /** What happened in the run that shows it. */
    happened: Reason,
    change: IdeaChange,
  }),
  z.object({ action: z.literal('vote'), id: z.string().trim().min(1).max(40), /** How it would have helped in the run. */ how: Reason }),
])
export type ImproveInput = z.infer<typeof ImproveInput>

/** An idea is `proposed` once it has enough votes. The user then accepts or denies it. */
export const IdeaStatus = z.enum(['collecting', 'proposed', 'accepted', 'denied'])
export type IdeaStatus = z.infer<typeof IdeaStatus>

export type Idea = { id: string; botId: string; title: string; why: string; change: IdeaChange; status: IdeaStatus; votes: number; createdAt: string }

/** The user has not decided about it yet. */
export const isOpen = ({ status }: Pick<Idea, 'status'>) => status === 'collecting' || status === 'proposed'

type Applied = { config: BotConfig; problem: null } | { config: null; problem: string }

/** The settings with a change made to them, or why it cannot be made. Changes nothing itself. */
export function applyChange(config: BotConfig, change: IdeaChange): Applied {
  const draft = draftOf(config, change)
  if (typeof draft === 'string') return { config: null, problem: draft }
  const checked = BotConfig.safeParse(draft)
  if (checked.success) return { config: checked.data, problem: null }
  return { config: null, problem: `The bot would not work with this change. ${describeIssues(checked.error)}` }
}

/** Text says what is wrong. */
function draftOf(config: BotConfig, change: IdeaChange): BotConfig | string {
  switch (change.kind) {
    case 'instructions':
      return change.step === '' ? withInstructions(config, change) : withPrompt(config, change)
    case 'site': {
      const { allow } = config.network
      const added = change.hosts.filter((host) => !allow.some((pattern) => matchesHost(pattern, host)))
      return added.length === 0 ? 'The bot may already reach these sites' : { ...config, network: { allow: [...allow, ...added] } }
    }
    case 'software':
      return withSoftware(config, change)
    case 'note':
      return 'Only the user can act on a note'
  }
}

type TextChange = Extract<IdeaChange, { kind: 'instructions' }>

function withInstructions(config: BotConfig, change: TextChange): BotConfig | string {
  return textProblem(config.instructions, change, 'the current instructions') ?? { ...config, instructions: edited(config.instructions, change) }
}

function withPrompt(config: BotConfig, change: TextChange): BotConfig | string {
  const { workflow } = config
  if (config.kind !== 'workflow' || !workflow) return 'This bot is an agent without steps, so leave out the step'
  const step = workflow.steps.find(({ id }) => id === change.step)
  if (step?.type !== 'agent') {
    const names = workflow.steps.filter(({ type }) => type === 'agent').map(({ id }) => id)
    return `${step ? `${change.step} is not an agent step, so it has no prompt` : `There is no step called ${change.step}`}. The agent steps are: ${names.join(', ') || 'none'}`
  }
  const problem = textProblem(step.prompt, change, `the current prompt of ${step.id}, where values of earlier steps are not filled in yet`)
  if (problem !== null) return problem
  const prompt = edited(step.prompt, change)
  return { ...config, workflow: { ...workflow, steps: workflow.steps.map((other) => (other === step ? { ...step, prompt } : other)) } }
}

function textProblem(current: string, { replace, text }: TextChange, where: string): string | null {
  if (replace === '') return `\n${current}\n`.includes(`\n${text.trim()}\n`) ? `This text is already in ${where}` : null
  const at = current.indexOf(replace)
  if (at === -1) return `The passage to replace is not in ${where}. Copy it exactly, or leave out the passage to add text instead`
  if (current.lastIndexOf(replace) !== at) return `The passage to replace is more than once in ${where}. Give a longer one that is there only once`
  return replace === text ? 'The new text is the same as the passage it replaces' : null
}

// A function, because in a plain text `$&` and the like would mean something.
const edited = (current: string, { replace, text }: TextChange) =>
  replace === '' ? [current.trimEnd(), text.trim()].filter(Boolean).join('\n\n') : current.replace(replace, () => text)

function withSoftware(config: BotConfig, change: Extract<IdeaChange, { kind: 'software' }>): BotConfig | string {
  const software = { ...config.sandbox.software }
  let isNew = false
  for (const kind of ['apt', 'pip', 'npm'] as const) {
    for (const name of change[kind]) {
      const known = software[kind].find((other) => packageOf(kind, other) === packageOf(kind, name))
      // Two versions of one package cannot be installed together.
      if (known !== undefined && known !== name && VERSION.test(name)) return `The bot already has ${known}, so ${name} cannot be added. To ask for another version, suggest a note`
      if (known !== undefined) continue
      software[kind] = [...software[kind], name]
      isNew = true
    }
  }
  return isNew ? { ...config, sandbox: { ...config.sandbox, software } } : 'The bot already has this software'
}

/** The @ of a scope comes first, and the one of a version does not. */
const VERSION = /(?<=.)(==|@).*$/

function packageOf(kind: keyof Software, name: string): string {
  const plain = name.replace(VERSION, '')
  // To pip, these are spellings of one name.
  return kind === 'pip' ? plain.toLowerCase().replace(/[-_.]+/g, '-') : plain
}
