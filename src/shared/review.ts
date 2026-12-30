import { DEFAULT_ANSWER_TOKENS } from './model.ts'
import { handoffTargets, modelsOf, type BotConfig } from './bot.ts'
import { describeTrigger } from './trigger.ts'
import type { PolicyChoice } from './policy.ts'
import { softwareList } from './software.ts'

const RANK: Record<PolicyChoice, number> = { deny: 0, ask: 1, allow: 2 }
const added = (before: string[], after: string[]) => [...new Set(after)].filter((item) => !before.includes(item))
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const list = (label: string, items: string[]) => (items.length > 0 ? [`${label}: ${items.join(', ')}`] : [])

/** JSON that does not depend on the order of keys. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  )
}

type Check = (before: BotConfig, after: BotConfig) => string[]

/** One entry per setting, so that a new setting cannot be added without deciding this. */
const CHECKS: Record<keyof BotConfig, Check> = {
  schemaVersion: () => [],
  name: () => [],
  instructions: () => [],
  kind: (before, after) => (before.kind === after.kind ? [] : [`Becomes ${after.kind === 'agent' ? 'an agent that picks its own steps' : 'a workflow'}`]),
  model: newModels,
  routing: () => [],
  sandbox: ({ sandbox: before }, { sandbox: after }) => [
    ...(after.memoryMb > before.memoryMb || after.cpus > before.cpus || after.diskGb > before.diskGb ? ['Gets a bigger computer'] : []),
    ...list('Installs new software', added(softwareList(before.software), softwareList(after.software))),
  ],
  limits: ({ limits: before }, { limits: after }) => {
    const costLimit = (value: number | null) => value ?? Infinity
    const answer = (value: number | null) => value ?? DEFAULT_ANSWER_TOKENS
    const raised = answer(after.maxAnswerTokens) > answer(before.maxAnswerTokens) || after.maxTurns > before.maxTurns || after.maxTokens > before.maxTokens || after.maxMinutes > before.maxMinutes
    return raised || costLimit(after.maxCostUsd) > costLimit(before.maxCostUsd) ? ['Raises a limit'] : []
  },
  network: (before, after) => list('May reach new sites', added(before.network.allow, after.network.allow)),
  secrets: (before, after) => list('May use new secrets', added(before.secrets, after.secrets)),
  connections: (before, after) =>
    after.connections.flatMap(({ server, tools }) => {
      const known = before.connections.find((other) => other.server === server)
      if (!known) return [`May use a new connection: ${server}`]
      if (known.tools === null) return []
      return tools === null ? [`May use every tool of ${server}`] : list(`May use new tools of ${server}`, added(known.tools, tools))
    }),
  policy: ({ policy: before }, { policy: after }) =>
    (Object.keys(after) as (keyof typeof after)[]).filter((key) => RANK[after[key]] > RANK[before[key]]).map((key) => `Loosens a rule: ${key} goes from ${before[key]} to ${after[key]}`),
  commands: ({ commands: before }, { commands: after }) => {
    const opened = before.only.length > 0 && (after.only.length === 0 || added(before.only, after.only).length > 0)
    return [...(opened ? ['May run more commands'] : []), ...list('No longer blocks these commands', added(after.never, before.never))]
  },
  always: ({ always: before }, { always: after }) => [
    ...list('No longer asks before these commands', added(before.commands, after.commands)),
    ...list('No longer asks before using these secrets', added(before.secrets, after.secrets)),
    ...list('No longer asks before using these connected tools', added(before.tools, after.tools)),
  ],
  schedule: (before, after) => (same(before.schedule, after.schedule) ? [] : ['Changes when it runs by itself']),
  trigger: (before, after) => (same(before.trigger, after.trigger) ? [] : [after.trigger ? `Starts by itself when ${describeTrigger(after.trigger)}` : 'No longer starts when there is news']),
  saveTo: (before, after) => (after.saveTo === null || before.saveTo === after.saveTo ? [] : [`Puts the files it saves into ${after.saveTo}`]),
  // Ideas are only collected. The user decides about each one.
  ideaVotes: () => [],
  // They run only when the user asks, with the access the bot already has.
  tests: () => [],
  // Like instructions, they give no access.
  files: () => [],
  workflow: (before, after) => [...list('Hands work to other bots', added(handoffTargets(before), handoffTargets(after))), ...weakenedApprovals(before, after)],
}

/** Everything about a change that the user should see first. Empty when the bot gets no access it did not have. */
export const reviewReasons = (before: BotConfig, after: BotConfig): string[] =>
  Object.values(CHECKS).flatMap((check) => check(before, after))

/** Other models may cost more, or belong to another company. */
function newModels(before: BotConfig, after: BotConfig): string[] {
  const known = modelsOf(before).map(canonical)
  return list('Uses other models', [...new Set(modelsOf(after).filter((model) => !known.includes(canonical(model))).map(({ modelId }) => modelId))])
}

/** An approval can be removed, reworded, or gone around. Anything that decides the way through counts. */
function weakenedApprovals(before: BotConfig, after: BotConfig): string[] {
  const deciding = ({ workflow, kind }: BotConfig) => {
    if (kind !== 'workflow' || !workflow) return null
    const steps = workflow.steps.filter(({ type }) => type === 'approval' || type === 'condition' || type === 'switch' || type === 'loop' || type === 'each').map((step) => canonical({ ...step, position: undefined }))
    return { steps: steps.toSorted(), edges: workflow.edges.map(canonical).toSorted() }
  }
  const hasApproval = before.kind === 'workflow' && before.workflow?.steps.some(({ type }) => type === 'approval')
  return hasApproval && !same(deciding(before), deciding(after)) ? ['Changes the approval steps, or the way to them'] : []
}
