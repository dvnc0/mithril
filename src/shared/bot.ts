import { z } from 'zod'
import { Always, NO_ALWAYS } from './always.ts'
import { CommandRules, NO_COMMAND_RULES } from './commands.ts'
import { HostPattern } from './hosts.ts'
import { costOf, ModelRef, NO_ROUTING, Routing, type ModelInfo } from './model.ts'
import { BotConnection } from './mcp.ts'
import { DEFAULT_POLICY, Policy } from './policy.ts'
import { referenceProblem, ReferenceFiles, referenceTokens } from './reference.ts'
import { Schedule } from './schedule.ts'
import { SecretName } from './secret.ts'
import { NO_SOFTWARE, Software } from './software.ts'
import { BotTest } from './test.ts'
import { Trigger, triggerProblem } from './trigger.ts'
import { Workflow, workflowProblems, type Step, type StepType } from './workflow.ts'

const MAX_NAME = 80
export const DEFAULT_IDEA_VOTES = 5

export const BotConfig = z
  .strictObject({
  schemaVersion: z.literal(1),
  name: z.string().trim().min(1, 'Name is required').max(MAX_NAME),
  /** An agent picks its own steps. A workflow follows the steps in `workflow`. */
  kind: z.enum(['agent', 'workflow']),
  instructions: z.string().max(50_000),
  model: ModelRef,
  routing: Routing.default(NO_ROUTING),
  sandbox: z.strictObject({
    memoryMb: z.number().int().min(256).max(65_536),
    cpus: z.number().min(0.25).max(64),
    /** For the files in /workspace. Measured while the bot runs, since Docker cannot enforce it. */
    diskGb: z.number().min(0.1).max(10_000).default(20),
    software: Software.default(NO_SOFTWARE),
  }),
  limits: z.strictObject({
    maxTurns: z.number().int().min(1).max(1000),
    maxTokens: z.number().int().min(1000).max(100_000_000),
    maxMinutes: z.number().min(1).max(1440),
    /** Needs a known price for every model the bot uses. */
    maxCostUsd: z.number().positive().max(100_000).nullable().default(null),
    /** For each model call. Null leaves it to `answerLimit`. */
    maxAnswerTokens: z.number().int().min(100).max(1_000_000).nullable().default(null),
    /** What the bot asks for counts as refused after this long. Null waits for the user however long it takes. */
    maxWaitHours: z.number().min(0.01).max(8760).nullable().default(null),
  }),
  // Defaults let bots saved before these existed still load.
  network: z.strictObject({ allow: z.array(HostPattern).max(500) }).default({ allow: [] }),
  secrets: z.array(SecretName).max(100).default([]),
  /** MCP servers, by name. */
  connections: z.array(BotConnection).max(50).default([]),
  policy: Policy.default(DEFAULT_POLICY),
  /** Narrows what the shell policy lets through. */
  commands: CommandRules.default(NO_COMMAND_RULES),
  /** What needs no approval although the policy says to ask. */
  always: Always.default(NO_ALWAYS),
  /** Runs by itself while Mithril is open. */
  schedule: Schedule.nullable().default(null),
  /** Starts by itself when something is new. */
  trigger: Trigger.nullable().default(null),
  /** A folder of the user that gets a copy of every file the bot saves. */
  saveTo: z.string().trim().max(4000).regex(/^(\/|~\/)/, 'Give the full path of the folder for saved files').nullable().default(null),
  /** In how many runs an idea of the bot for its own setup has to help before it is proposed. Null: it may not suggest any. */
  ideaVotes: z.number().int().min(1).max(100).nullable().default(DEFAULT_IDEA_VOTES),
  /** Example tasks to try after a change. */
  tests: z.array(BotTest).max(50).default([]),
  /** Texts for its agents, which every call includes or which are on its computer. */
  files: ReferenceFiles.default([]),
  // Kept while the bot is an agent, so switching back and forth loses nothing.
  workflow: Workflow.optional(),
})
  .superRefine((config, context) => {
    const { strategy, others, classifier } = config.routing
    if (strategy !== 'single' && others.length === 0) context.addIssue({ code: 'custom', path: ['routing'], message: 'Add at least one other model' })
    if (strategy === 'classifier' && !classifier) context.addIssue({ code: 'custom', path: ['routing'], message: 'Choose the model that picks' })
    if (config.schedule && config.kind === 'agent' && !config.schedule.task.trim()) {
      context.addIssue({ code: 'custom', path: ['schedule'], message: 'Say what the bot should do on its schedule' })
    }
    if (config.trigger) {
      const problem = config.kind === 'agent' && !config.trigger.task.trim() ? 'Say what the bot should do when its trigger starts it' : triggerProblem(config.trigger, config)
      if (problem) context.addIssue({ code: 'custom', path: ['trigger'], message: problem })
    }
    const fileProblem = referenceProblem(config.files)
    if (fileProblem) context.addIssue({ code: 'custom', path: ['files'], message: fileProblem })
    if (config.policy.shell === 'deny' && config.files.some(({ use }) => use === 'lookup')) {
      context.addIssue({ code: 'custom', path: ['files'], message: 'Looking things up in reference files needs shell commands, which are blocked for this bot. Allow them, or always include the files' })
    }
    const names = config.tests.map(({ name }) => name)
    const twice = names.find((name, index) => names.indexOf(name) !== index)
    if (twice !== undefined) context.addIssue({ code: 'custom', path: ['tests'], message: `Two tests are called ${twice}` })
    const blank = config.kind === 'agent' && config.tests.find(({ task }) => !task.trim())
    if (blank) context.addIssue({ code: 'custom', path: ['tests'], message: `Give the test ${blank.name} a task` })
    if (config.kind !== 'workflow') return
    const problems = workflowProblems(config.workflow ?? { steps: [], edges: [] }, config.secrets, config.connections)
    const uses = (...types: StepType[]) => config.workflow?.steps.some(({ type }) => types.includes(type))
    if (config.policy.shell === 'deny' && uses('shell', 'code')) problems.push('This workflow runs commands or code, but shell commands are blocked for this bot')
    if (config.commands.only.length > 0 && uses('code')) problems.push('This workflow runs TypeScript, but this bot may only run certain commands')
    if (config.policy.browser === 'deny' && uses('browser')) problems.push('This workflow uses the browser, which is blocked for this bot')
    if (config.policy['mcp.use'] === 'deny' && uses('mcp')) problems.push('This workflow calls connected tools, which are blocked for this bot')
    for (const message of problems) context.addIssue({ code: 'custom', path: ['workflow'], message })
  })
export type BotConfig = z.infer<typeof BotConfig>

export type Bot = { id: string; workspaceId: string; config: BotConfig; updatedAt: string; /** Does not start by itself. The user can still start it. */ paused: boolean }

/** Every model a bot could call. */
export function modelsOf(config: BotConfig): ModelRef[] {
  const { strategy, others, classifier } = config.routing
  const steps = config.kind === 'workflow' ? (config.workflow?.steps ?? []) : []
  return [
    config.model,
    ...(strategy === 'single' ? [] : others.map(({ providerId, modelId }) => ({ providerId, modelId }))),
    ...(strategy === 'classifier' && classifier ? [classifier] : []),
    ...steps.flatMap((step) => (step.type === 'agent' && step.model ? [step.model] : [])),
  ]
}

/** Problems that depend on what the models can do. Unknown facts are not problems, except a price for a cost limit. */
export function modelProblems(config: BotConfig, infoOf: (model: ModelRef) => ModelInfo | null): string[] {
  const { strategy, classifier } = config.routing
  const working = modelsOf(config).filter((model) => strategy !== 'classifier' || model !== classifier)
  // With image routing, only the second model has to understand screenshots.
  const seeing = strategy === 'images' ? working.filter((model) => model !== config.model).slice(0, 1) : working
  const tokens = referenceTokens(config.files)
  const usesScreen = config.policy.computer !== 'deny' || strategy === 'images'
  return [
    ...working.filter((model) => infoOf(model)?.tools === false).map(({ modelId }) => `${modelId} cannot use tools, which bots need`),
    ...(usesScreen ? seeing : []).filter((model) => infoOf(model)?.vision === false).map(({ modelId }) => `${modelId} cannot read images, which mouse and keyboard control needs`),
    // The rest is for the instructions, the tools and the work itself.
    ...working.flatMap((model) => {
      const context = infoOf(model)?.context ?? Infinity
      return tokens > context / 2 ? [`The reference files are too long for ${model.modelId}: about ${tokens.toLocaleString('en')} tokens, and they may fill at most half of the ${context.toLocaleString('en')} it can read`] : []
    }),
    ...(config.limits.maxCostUsd === null ? [] : modelsOf(config))
      .filter((model) => costOf({ inputTokens: 1, outputTokens: 1 }, infoOf(model)) === null)
      .map(({ modelId }) => `Set a price for ${modelId} to use a cost limit`),
  ]
}

/** The settings for trying one step by itself. What belongs to the rest of the workflow is left out, since it may be unfinished. */
export function trialConfig(config: BotConfig): BotConfig {
  const trial: BotConfig = { ...config, kind: 'agent', schedule: null, trigger: null, tests: [] }
  delete trial.workflow
  return trial
}

/** Why a step cannot be tried by itself. The run checks everything else as usual. */
export function trialProblem(config: BotConfig, step: Step): string | null {
  return step.type === 'code' && config.commands.only.length > 0 ? 'This bot may only run certain commands, so it cannot run TypeScript' : null
}

/** Bots that `config` hands work to, by name. */
export const handoffTargets = (config: BotConfig): string[] =>
  config.kind === 'workflow' ? (config.workflow?.steps ?? []).flatMap((step) => (step.type === 'handoff' ? [step.bot] : [])) : []

/** A bot and all others it is linked to by handoffs, in either direction. They have to stay in one workspace. */
export function handoffGroup(bot: Bot, bots: Bot[]): Bot[] {
  const near = bots.filter(({ workspaceId }) => workspaceId === bot.workspaceId)
  const group = new Set([bot])
  for (const member of group) {
    for (const other of near) {
      if (other.id === bot.id) continue
      if (handoffTargets(member.config).includes(other.config.name) || handoffTargets(other.config).includes(member.config.name)) group.add(other)
    }
  }
  return [...group]
}

/** Problems that depend on the other bots of the workspace. Handoffs refer to bots by name, so names must be unique in it. */
export function botProblems(id: string | undefined, config: BotConfig, others: Bot[]): string[] {
  const rest = others.filter((bot) => bot.id !== id)
  if (rest.some((bot) => bot.config.name === config.name)) return [`Another bot is already called ${config.name}`]
  const targets = new Map([...rest.map(({ config: other }) => [other.name, handoffTargets(other)] as const), [config.name, handoffTargets(config)] as const])
  const missing = handoffTargets(config).filter((name) => !targets.has(name))
  if (missing.length > 0) return missing.map((name) => `There is no bot called ${name} to hand off to`)
  const seen = new Set<string>()
  const queue = [...handoffTargets(config)]
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (name === config.name) return ['Handoffs would lead back to this bot']
    if (seen.has(name)) continue
    seen.add(name)
    queue.push(...(targets.get(name) ?? []))
  }
  return []
}

/** Like “Digest copy”, then “Digest copy 2”. */
export function nameOfCopy(name: string, taken: string[]): string {
  const base = name.replace(/ copy( \d+)?$/, '')
  for (let count = 1; ; count++) {
    const ending = count === 1 ? ' copy' : ` copy ${count}`
    const wanted = `${base.slice(0, MAX_NAME - ending.length)}${ending}`
    if (!taken.includes(wanted)) return wanted
  }
}

export const defaultBot = (providerId = ''): BotConfig => ({
  schemaVersion: 1,
  name: '',
  kind: 'agent',
  instructions: '',
  model: { providerId, modelId: '' },
  routing: NO_ROUTING,
  sandbox: { memoryMb: 2048, cpus: 2, diskGb: 20, software: NO_SOFTWARE },
  limits: { maxTurns: 40, maxTokens: 500_000, maxMinutes: 30, maxCostUsd: null, maxAnswerTokens: null, maxWaitHours: null },
  network: { allow: [] },
  secrets: [],
  connections: [],
  policy: DEFAULT_POLICY,
  commands: NO_COMMAND_RULES,
  always: NO_ALWAYS,
  schedule: null,
  trigger: null,
  saveTo: null,
  ideaVotes: DEFAULT_IDEA_VOTES,
  tests: [],
  files: [],
})
