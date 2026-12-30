import { z } from 'zod'
import { BotConfig } from './bot.ts'
import { describeIssues } from './document.ts'
import type { Source } from './events.ts'
import { HostPattern, matchesHost } from './hosts.ts'
import { canonical } from './review.ts'
import { Software } from './software.ts'

const MAX_TITLE = 120
const MAX_REASON = 1000
const MAX_TEXT = 4000
const MAX_ENTRIES = 20
const MAX_DENY_REASON = 500

const Reason = z.string().trim().min(1).max(MAX_REASON)
const Text = z.string().max(MAX_TEXT)
/** So that the same change is written the same way each time. */
const sorted = (items: string[]) => [...new Set(items)].sort()

/**
 * Control characters, and what shows nothing or reorders text, so that the user sees all that an idea says. U+200C, U+200D and
 * U+FE0F are fine, since emoji and some languages need them.
 */
const HIDDEN = /[^\P{Cc}\n\r\t]|[\p{Co}\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0e\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e0fff}]/u
const HIDDEN_PROBLEM = 'Leave out control characters and invisible characters'
const isPlain = (text: string) => !HIDDEN.test(text)

/** One change to a bot's setup. A blank `step` or `replace` counts as left out. */
export const IdeaChange = z.discriminatedUnion('kind', [
  /** Adds `text`, or puts it in the place of the passage `replace`. With `step`, in the prompt of that agent step. */
  z
    .object({ kind: z.literal('instructions'), step: z.string().trim().max(40).default(''), replace: Text.default('').transform((passage) => (passage.trim() === '' ? '' : passage)), text: Text.default('') })
    .refine(({ replace, text }) => replace !== '' || text.trim() !== '', { path: ['text'], message: 'Give the text to add' })
    // Around a passage that is replaced, blanks matter.
    .transform((change) => (change.replace === '' ? { ...change, text: change.text.trim() } : change)),
  z.object({ kind: z.literal('site'), hosts: z.array(HostPattern).min(1).max(MAX_ENTRIES).transform(sorted) }),
  z
    .object({ kind: z.literal('software'), apt: Software.shape.apt.transform(sorted), pip: Software.shape.pip.transform(sorted), npm: Software.shape.npm.transform(sorted) })
    .refine(({ apt, pip, npm }) => apt.length + pip.length + npm.length > 0, 'Give at least one package under apt, pip or npm')
    .refine(({ apt, pip, npm }) => apt.length + pip.length + npm.length <= MAX_ENTRIES, `Give at most ${MAX_ENTRIES} packages`),
  /** Only the user can do anything about it. */
  z.object({ kind: z.literal('note'), text: Text.trim().min(1) }),
])
export type IdeaChange = z.infer<typeof IdeaChange>

/** Whether two changes do the same, although a package can be spelled differently. */
export const isSameChange = (a: IdeaChange, b: IdeaChange) => canonical(comparable(a)) === canonical(comparable(b))
const comparable = (change: IdeaChange) => (change.kind === 'software' ? { ...change, pip: sorted(change.pip.map((entry) => canonical(packageIn('pip', entry)))) } : change)

/** Checked only for what a bot gives now, so that ideas from before a rule still load. */
const VisibleReason = Reason.refine(isPlain, HIDDEN_PROBLEM)

/** What a bot gives the `improve` tool. */
export const ImproveInput = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('suggest'), title: z.string().trim().min(1).max(MAX_TITLE).regex(/^[^\r\n]*$/, 'Use one line').refine(isPlain, HIDDEN_PROBLEM), why: VisibleReason,
    /** What happened in the run that shows it. */
    happened: VisibleReason,
    // A passage to replace is copied from the current text, so it may hold such characters.
    change: IdeaChange.refine((change) => !('text' in change) || isPlain(change.text), { path: ['text'], message: HIDDEN_PROBLEM }),
  }),
  z.object({ action: z.literal('vote'), id: z.string().trim().min(1).max(40), /** How it would have helped in the run. */ how: VisibleReason }),
])
export type ImproveInput = z.infer<typeof ImproveInput>

/** An idea is `proposed` once it has enough votes. The user then accepts or denies it. */
export const IdeaStatus = z.enum(['collecting', 'proposed', 'accepted', 'denied'])
export type IdeaStatus = z.infer<typeof IdeaStatus>

export type Idea = {
  id: string; botId: string; title: string; why: string; change: IdeaChange; status: IdeaStatus; votes: number; createdAt: string
  /** Why the user denied it, if they said. */
  denyReason: string | null
  /** When and by whom it was accepted or denied. */
  decidedAt: string | null
  decidedBy: Source | null
  /** The version of the bot that accepting it saved. Null if it saved none, as for a note. */
  version: number | null
}

/** A run's vote, with how the idea would have helped in it. */
export type IdeaVote = { runId: string; reason: string; createdAt: string }

/** What the user needs to decide. `seen` stands for a bot's settings as they are now, and accepting an idea needs it. */
export type IdeaList = { bots: { botId: string; seen: number }[]; ideas: (Idea & { votesFrom: IdeaVote[] })[] }

/** The user's own words, which a bot reads in later briefings. */
export const DenyReason = z.string().trim().max(MAX_DENY_REASON).regex(/^[^\r\n]*$/, 'Use one line').refine(isPlain, HIDDEN_PROBLEM)
/** In the place of what an idea for instructions would write. */
export const EditedText = Text.refine(isPlain, HIDDEN_PROBLEM)

/** The change with the user's own text in the place of the bot's. The window previews what this gives, so it is what gets saved. */
export function editedChange(change: IdeaChange, text: string | undefined): IdeaChange {
  if (text === undefined) return change
  if (change.kind !== 'instructions') throw new Error('Only instructions can be edited before accepting. Accept or deny this idea as it is')
  const own = EditedText.safeParse(text)
  const checked = own.success ? IdeaChange.safeParse({ ...change, text: own.data }) : own
  if (!checked.success) throw new Error(describeIssues(checked.error))
  return checked.data
}

/** The user has not decided about it yet. */
export const isOpen = ({ status }: Pick<Idea, 'status'>) => status === 'collecting' || status === 'proposed'

type Applied = { config: BotConfig; problem: null } | { config: null; problem: string; /** The bot already has what the change asks for. */ isDone: boolean }

/** Says that the bot already has what a change asks for. */
class Done {
  readonly problem: string
  constructor(problem: string) {
    this.problem = problem
  }
}

/** The settings with a change made to them, or why it cannot be made. Changes nothing itself. */
export function applyChange(config: BotConfig, change: IdeaChange): Applied {
  const draft = draftOf(config, change)
  if (draft instanceof Done) return { config: null, problem: draft.problem, isDone: true }
  if (typeof draft === 'string') return { config: null, problem: draft, isDone: false }
  const checked = BotConfig.safeParse(draft)
  if (checked.success) return { config: checked.data, problem: null }
  return { config: null, problem: `The bot would not work with this change. ${describeIssues(checked.error)}`, isDone: false }
}

/** Text says what is wrong. */
function draftOf(config: BotConfig, change: IdeaChange): BotConfig | string | Done {
  switch (change.kind) {
    case 'instructions':
      return change.step === '' ? withInstructions(config, change) : withPrompt(config, change)
    case 'site': {
      const { allow } = config.network
      const added = change.hosts.filter((host) => !allow.some((pattern) => matchesHost(pattern, host)))
      return added.length === 0 ? new Done('The bot may already reach these sites') : { ...config, network: { allow: [...allow, ...added] } }
    }
    case 'software':
      return withSoftware(config, change)
    case 'note':
      return 'Only the user can act on a note'
  }
}

type TextChange = Extract<IdeaChange, { kind: 'instructions' }>

function withInstructions(config: BotConfig, change: TextChange): BotConfig | string | Done {
  return textProblem(config.instructions, change, 'the current instructions') ?? { ...config, instructions: edited(config.instructions, change) }
}

function withPrompt(config: BotConfig, change: TextChange): BotConfig | string | Done {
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

function textProblem(current: string, { replace, text }: TextChange, where: string): string | Done | null {
  if (replace === '') return `\n${current}\n`.includes(`\n${text}\n`) ? new Done(`This text is already in ${where}`) : null
  const at = current.indexOf(replace)
  if (at === -1) return `The passage to replace is not in ${where}. Copy it exactly, or leave out the passage to add text instead`
  if (current.lastIndexOf(replace) !== at) return `The passage to replace is more than once in ${where}. Give a longer one that is there only once`
  return replace === text ? new Done('The new text is the same as the passage it replaces') : null
}

// A function, because in a plain text `$&` and the like would mean something.
const edited = (current: string, { replace, text }: TextChange) =>
  replace === '' ? [current.trimEnd(), text].filter(Boolean).join('\n\n') : current.replace(replace, () => text)

function withSoftware(config: BotConfig, change: Extract<IdeaChange, { kind: 'software' }>): BotConfig | string | Done {
  const software = { ...config.sandbox.software }
  let isNew = false
  for (const kind of ['apt', 'pip', 'npm'] as const) {
    const wanted = change[kind].map((entry) => ({ entry, ...packageIn(kind, entry) }))
    for (const { entry, name, extras, version } of wanted) {
      const twice = wanted.find((other) => other.name === name && other.version !== version)
      if (twice) return `This idea lists one package twice, as ${entry} and ${twice.entry}. Give it once`
      const known = software[kind].map((other) => ({ entry: other, ...packageIn(kind, other) })).filter((other) => other.name === name)
      // Two versions of one package cannot be installed together, whatever extras they come with.
      if (known[0] && version !== '' && !known.some((other) => other.version === version)) return `The bot already has ${known[0].entry}, so ${entry} cannot be added. To ask for another version, suggest a note`
      if (known.length > 0 && extras.every((extra) => known.some((other) => other.extras.includes(extra)))) continue
      software[kind] = [...software[kind], entry]
      isNew = true
    }
  }
  return isNew ? { ...config, sandbox: { ...config.sandbox, software } } : new Done('The bot already has this software')
}

/** Takes an entry like `pandas[excel]==2.3.1` or `@scope/name@1.2.3` apart. */
function packageIn(kind: keyof Software, entry: string): { name: string; extras: string[]; version: string } {
  // The @ of a scope comes first, and the one of a version does not.
  const at = kind === 'apt' ? -1 : entry.indexOf(kind === 'pip' ? '==' : '@', 1)
  const [plain, version] = at === -1 ? [entry, ''] : [entry.slice(0, at), entry.slice(at)]
  if (kind !== 'pip') return { name: plain, extras: [], version }
  // To pip, `Typing_Extensions` and `typing-extensions` are one name. The same goes for extras.
  const [name = '', extras = ''] = plain.toLowerCase().replace(/[-_.]+/g, '-').replace(']', '').split('[')
  return { name, extras: sorted(extras.split(',').filter(Boolean)), version }
}
