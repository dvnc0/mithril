import { z } from 'zod'
import type { BotConnection } from './mcp.ts'
import { ModelRef } from './model.ts'
import { errorMessage } from './errors.ts'
import { expressionReferences, templateReferences } from './expression.ts'

const StepId = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'Step names use lowercase letters, numbers, - and _, and start with a letter')
const Text = z.string().max(50_000)
const step = <Type extends string, Shape extends z.ZodRawShape>(type: Type, shape: Shape) =>
  z.strictObject({
    id: StepId,
    type: z.literal(type),
    ...shape,
    /** Where the step sits on the canvas. */
    position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  })

/** One thing an agent step has to hand over, for later steps to use by name. */
export const ResultField = z.strictObject({
  name: z.string().regex(/^[A-Za-z]\w{0,39}$/, 'Names of results use letters, numbers and _, and start with a letter'),
  type: z.enum(['text', 'number', 'boolean', 'list']).default('text'),
  about: z.string().max(500).default(''),
})
export type ResultField = z.infer<typeof ResultField>

/** Continue even if the step fails. Later steps can check its exit code or status. */
const allowFailure = z.boolean().default(false)

/**
 * For steps that can go better a second time. Off unless asked for, since a step that posts something can post it
 * twice. Steps that only work with values they already have would fail in the same way again, so they have none.
 */
const tries = {
  /** How often to try again after the first time. */
  retries: z.number().int().min(0).max(5).default(0),
  /** How long to wait before each of those. */
  retryDelaySec: z.number().int().min(0).max(3600).default(5),
}

export const Step = z.discriminatedUnion('type', [
  step('agent', {
    prompt: Text.min(1, 'Say what the agent should do'),
    /** Used instead of the bot's own models. */
    model: ModelRef.optional(),
    /** Values the agent must give besides its answer. */
    fields: z.array(ResultField).max(20).default([]),
    ...tries,
  }),
  step('shell', { command: Text.min(1, 'Enter a command'), ...tries, allowFailure }),
  step('http', {
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    url: z.string().min(1, 'Enter an address').max(4000),
    headers: z.record(z.string().regex(/^[\w-]+$/, 'Header names use letters, numbers and -'), z.string().max(4000)).default({}),
    /** Added to the address, with special characters escaped. */
    query: z.record(z.string().min(1).max(200), z.string().max(4000)).default({}),
    body: Text.default(''),
    ...tries,
    /** Takes one value out of a JSON answer, like `items[0].name`. */
    pick: z.string().max(500).default(''),
    allowFailure,
  }),
  /** TypeScript that runs in the bot's container, never in Mithril itself. */
  step('code', { code: Text.min(1, 'Write some code'), ...tries, allowFailure }),
  /** One action in the bot's browser. Elements are found by the words a person would see. */
  step('browser', {
    action: z.enum(['open', 'read', 'click', 'type', 'press', 'screenshot']),
    url: z.string().max(4000).default(''),
    target: z.string().max(500).default(''),
    text: Text.default(''),
    ...tries,
    allowFailure,
  }),
  /** Calls one tool of an MCP server. Values are text, turned into what the tool expects. */
  step('mcp', {
    server: z.string().min(1, 'Choose a connection').max(24),
    tool: z.string().min(1, 'Choose a tool').max(200),
    input: z.record(z.string(), Text).default({}),
    ...tries,
    allowFailure,
  }),
  step('condition', { if: z.string().min(1, 'Enter a condition') }),
  /** Goes the way of the first case that is the same as the value, whatever its case, or else `other`. */
  step('switch', {
    value: Text.min(1, 'Choose the value to look at'),
    cases: z.array(z.string().trim().min(1, 'Enter what the value can be').max(100).regex(/^[^\r\n]*$/, 'Use one line for each case')).min(1, 'Add at least one case').max(12),
  }),
  /** Ends the run here, wherever it is. What it says is the run's answer, or the reason it failed. */
  step('stop', { outcome: z.enum(['completed', 'failed']), message: Text.default('') }),
  step('loop', { until: z.string().min(1, 'Enter a condition'), maxTimes: z.number().int().min(1).max(100).default(5) }),
  /** Does the steps after its `item` side once for each entry of a list, then goes on at `done`. */
  step('each', { items: Text.min(1, 'Choose the list'), maxItems: z.number().int().min(1).max(500).default(50) }),
  step('approval', { message: z.string().min(1, 'Enter a question').max(2000) }),
  step('file', { action: z.enum(['read', 'write', 'save']), path: z.string().min(1, 'Enter a path').max(1000), content: Text.default(''), ...tries }),
  /** Shown to the user, and the run's answer if nothing follows it. */
  step('message', { text: Text.min(1, 'Enter a message'), notify: z.boolean().default(false) }),
  step('question', {
    question: z.string().min(1, 'Enter a question').max(2000),
    /** If there are any, the answer has to be one of them. */
    choices: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  }),
  step('memory', {
    action: z.enum(['remember', 'recall', 'forget']),
    key: z.string().min(1, 'Enter a name for the memory').max(200),
    value: Text.default(''),
  }),
  step('wait', { minutes: z.number().min(0.01, 'Enter how long to wait').max(1440) }),
  step('pick', { source: Text.min(1, 'Choose where the JSON comes from'), path: z.string().max(500) }),
  step('handoff', { bot: z.string().min(1, 'Choose a bot').max(80), task: Text.min(1, 'Say what the bot should do'), files: z.array(z.string().min(1)).max(20).default([]), ...tries }),
])
export type Step = z.infer<typeof Step>
export type StepType = Step['type']

/** The ways out of each kind of step. Most have one, called `next`. */
const PORTS: Record<StepType, readonly Port[]> = {
  agent: ['next', 'error'], shell: ['next', 'error'], http: ['next', 'error'], approval: ['next', 'denied'], file: ['next', 'error'], handoff: ['next', 'error'],
  code: ['next', 'error'], browser: ['next', 'error'], mcp: ['next', 'error'],
  message: ['next'], question: ['next'], memory: ['next', 'error'], wait: ['next'], pick: ['next', 'error'],
  condition: ['true', 'false'],
  loop: ['again', 'done', 'limit'],
  each: ['item', 'done'],
  switch: ['other'],
  stop: [],
}
/**
 * `error` is taken when a step fails. Without it, a failure ends the run. `denied` is taken when an approval is
 * refused, which also ends the run without it. `limit` is taken when a loop gives up, which is `done` without it.
 * `is …` is the way of one case of a switch.
 */
const Port = z.union([z.enum(['next', 'true', 'false', 'again', 'done', 'item', 'error', 'denied', 'limit', 'other']), z.templateLiteral(['is ', z.string().min(1)])])
export type Port = z.infer<typeof Port>

export const casePort = (value: string): Port => `is ${value}`
export const portsOf = (step: Step): readonly Port[] => [...(step.type === 'switch' ? step.cases.map(casePort) : []), ...PORTS[step.type]]

export const Edge = z.strictObject({ from: StepId, to: StepId, when: Port.default('next') })
export type Edge = z.infer<typeof Edge>

export const Workflow = z.strictObject({ steps: z.array(Step).max(200), edges: z.array(Edge).max(500) })
export type Workflow = z.infer<typeof Workflow>

/** Named values each kind of step leaves behind for later steps. */
const VALUES: Record<StepType, readonly string[]> = {
  each: ['item', 'index', 'output'],
  agent: ['output'], shell: ['output', 'exitCode'], http: ['output', 'status'], condition: ['output'], switch: ['output'], loop: ['output'],
  stop: [],
  code: ['output'], browser: ['output'], mcp: ['output'],
  approval: ['output'], file: ['output'], handoff: ['output'],
  message: ['output'], question: ['output'], memory: ['output'], wait: ['output'], pick: ['output'],
}

/** Everything later steps can use from a step. Only a failure on its way to an error path leaves an `error`. */
export function valuesOf(step: Step, { edges }: Workflow): string[] {
  const failing = edges.some(({ from, when }) => from === step.id && when === 'error')
  return [...VALUES[step.type], ...(step.type === 'agent' ? step.fields.map(({ name }) => name) : []), ...(failing ? ['error'] : [])]
}

/** The steps that are done once for each entry of a list, by the `each` step they belong to. */
export function bodiesOf({ steps, edges }: Workflow): Map<string, Set<string>> {
  return new Map(
    steps.filter(({ type }) => type === 'each').map(({ id }) => {
      const body = new Set(edges.filter(({ from, when }) => from === id && when === 'item').map(({ to }) => to))
      // A set also visits what is added on the way.
      for (const member of body) if (member !== id) for (const { from, to } of edges) if (from === member) body.add(to)
      return [id, body]
    }),
  )
}

/** Where to go when the steps for one entry run out: back to the innermost `each` around `stepId`. */
export function eachAround(bodies: Map<string, Set<string>>, stepId: string): string | undefined {
  return [...bodies].filter(([, body]) => body.has(stepId)).toSorted(([, a], [, b]) => a.size - b.size)[0]?.[0]
}

function eachProblems(workflow: Workflow): string[] {
  const { steps, edges } = workflow
  const bodies = bodiesOf(workflow)
  return steps.flatMap((step) => {
    const body = bodies.get(step.id)
    if (step.type !== 'each' || !body) return []
    if (body.size === 0) return [`Connect the “each item” side of ${step.id} to the first step to do for each item`]
    if (body.has(step.id)) return [`The steps for each item of ${step.id} lead back to it. They return by themselves, so remove that connection`]
    const intruder = edges.find(({ from, to, when }) => body.has(to) && !body.has(from) && !(from === step.id && when === 'item'))
    return intruder ? [`${intruder.to} is done for each item of ${step.id}, so ${intruder.from} cannot lead to it`] : []
  })
}

export function firstStep({ steps, edges }: Workflow): Step | undefined {
  // A loop may lead back to the first step.
  const entered = new Set(edges.filter(({ when }) => when !== 'again').map(({ to }) => to))
  return steps.find(({ id }) => !entered.has(id))
}

/** Everything that would stop a workflow from running as drawn, in words for the user. */
export function workflowProblems(workflow: Workflow, secrets: string[] = [], connections: BotConnection[] = []): string[] {
  const { steps, edges } = workflow
  if (steps.length === 0) return ['Add at least one step']
  const problems: string[] = []
  const byId = new Map(steps.map((item) => [item.id, item]))
  if (byId.size < steps.length) problems.push('Two steps have the same name')

  const used = new Set<string>()
  for (const { from, to, when } of edges) {
    const source = byId.get(from)
    if (!source || !byId.has(to)) problems.push(`The connection from ${from} to ${to} leads to a step that does not exist`)
    else if (!portsOf(source).includes(when)) problems.push(`${from} has no “${when}” connection`)
    if (used.has(`${from} ${when}`)) problems.push(`${from} has more than one “${when}” connection`)
    used.add(`${from} ${when}`)
  }
  if (problems.length > 0) return problems

  for (const item of steps) {
    if (item.type === 'mcp') {
      const allowed = connections.find(({ server }) => server === item.server)
      if (!allowed) problems.push(`${item.id} uses ${item.server}, a connection this bot may not use`)
      else if (allowed.tools && !allowed.tools.includes(item.tool)) problems.push(`${item.id} uses ${item.tool}, a tool this bot may not use`)
    }
    if (item.type === 'agent') {
      const names = item.fields.map(({ name }) => name)
      if (new Set(names).size < names.length) problems.push(`${item.id} has two results with the same name`)
      const reserved = names.find((name) => name === 'output' || name === 'error')
      if (reserved) problems.push(`${item.id}: A result cannot be called ${reserved}`)
    }
    if (item.type === 'switch' && new Set(item.cases.map((value) => value.toLowerCase())).size < item.cases.length) problems.push(`${item.id} has two cases that are the same`)
    if (item.type === 'stop' && item.outcome === 'failed' && !item.message.trim()) problems.push(`${item.id}: Say why the run failed`)
    if ('allowFailure' in item && item.allowFailure && used.has(`${item.id} error`)) problems.push(`${item.id} continues when it fails, so its “if it fails” connection is never used. Remove one of them`)
    if (item.type !== 'browser') continue
    if (item.action === 'open' && !item.url) problems.push(`${item.id}: Enter an address`)
    if ((item.action === 'click' || item.action === 'type') && !item.target) problems.push(`${item.id}: Say which element to use`)
    if (item.action === 'press' && !item.text) problems.push(`${item.id}: Enter a key`)
  }

  const forward = edges.filter(({ when }) => when !== 'again')
  const entered = new Set(forward.map(({ to }) => to))
  const starts = steps.filter(({ id }) => !entered.has(id))
  if (starts.length > 1) problems.push(`Only one step can be first. Connect ${starts.map(({ id }) => id).join(' or ')} to another step`)
  if (hasCycle(steps.map(({ id }) => id), forward)) problems.push('Steps go round in a circle. Use a loop step to repeat steps')
  problems.push(...eachProblems(workflow))

  for (const { id, type, ...rest } of steps) {
    // What code refers to is only known when it runs.
    if (type === 'code') continue
    if (type === 'loop' && !used.has(`${id} again`)) problems.push(`Connect the “again” side of ${id} to the step to repeat from`)
    try {
      for (const name of referencesOf({ id, type, ...rest } as Step)) {
        const [owner = '', value] = name.split('.')
        const target = byId.get(owner)
        const known = name === 'task' || (owner === 'secrets' ? secrets.includes(value ?? '') : target && valuesOf(target, workflow).includes(value ?? ''))
        if (!known) problems.push(owner === 'secrets' ? `${id} uses ${value}, a secret this bot may not use` : `${id} uses “${name}”, which does not exist`)
      }
    } catch (error) {
      problems.push(`${id}: ${errorMessage(error)}`)
    }
  }
  return problems
}

const texts = (item: Step): string[] => {
  switch (item.type) {
    case 'agent':
      return [item.prompt]
    case 'shell':
      return [item.command]
    case 'http':
      return [item.url, item.body, ...Object.values(item.headers), ...Object.values(item.query)]
    case 'mcp':
      return Object.values(item.input)
    case 'browser':
      return [item.url, item.target, item.text]
    case 'approval':
      return [item.message]
    case 'each':
      return [item.items]
    case 'file':
      return [item.path, item.content]
    case 'handoff':
      return [item.task, ...item.files]
    case 'message':
      return [item.text]
    case 'question':
      return [item.question, ...item.choices]
    case 'switch':
      return [item.value]
    case 'stop':
      return [item.message]
    case 'memory':
      return [item.key, item.value]
    case 'pick':
      return [item.source]
    default:
      return []
  }
}

/** The values a step mentions, like `fetch.output`. */
export function referencesOf(item: Step): string[] {
  if (item.type === 'condition') return expressionReferences(item.if)
  if (item.type === 'loop') return expressionReferences(item.until)
  if (item.type === 'code') return codeReferences(item.code)
  return texts(item).flatMap(templateReferences)
}

/** Code is not read like a program, so this can miss some and is only used to ask for examples. */
const codeReferences = (code: string): string[] =>
  [...code.matchAll(/\bsteps(?:\.(\w+)|\[(['"])([\w-]+)\2\])\.(\w+)/g)].map(([, plain, , quoted, field]) => `${plain ?? quoted}.${field}`)

function hasCycle(ids: string[], edges: Edge[]): boolean {
  let remaining = ids
  for (;;) {
    const blocked = new Set(edges.filter(({ from }) => remaining.includes(from)).map(({ to }) => to))
    const left = remaining.filter((id) => blocked.has(id))
    if (left.length === 0) return false
    if (left.length === remaining.length) return true
    remaining = left
  }
}

/** How code in a `code` step refers to a step. */
export const codeReference = (id: string) => (id.includes('-') ? `steps['${id}']` : `steps.${id}`)

/** Renames a step everywhere it is mentioned. */
export function renameStep({ steps, edges }: Workflow, from: string, to: string): Workflow {
  const escaped = from.replace(/[-]/g, '\\-')
  const inTemplate = new RegExp(`(\\{\\{\\s*)${escaped}(?=\\.)`, 'g')
  const inExpression = new RegExp(`("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')|(?<![\\w.-])${escaped}(?=\\.)`, 'g')
  const inCode = new RegExp(`\\bsteps(?:\\.${escaped}(?![\\w$-])|\\[(['"])${escaped}\\1\\])`, 'g')
  const template = (text: string) => text.replace(inTemplate, `$1${to}`)
  const each = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).map(([name, value]) => [name, template(value)]))
  const expression = (text: string) => text.replace(inExpression, (_match, quoted?: string) => quoted ?? to)
  const mapped = steps.map((item): Step => {
    const id = item.id === from ? to : item.id
    switch (item.type) {
      case 'agent':
        return { ...item, id, prompt: template(item.prompt) }
      case 'shell':
        return { ...item, id, command: template(item.command) }
      case 'http': {
        return { ...item, id, url: template(item.url), body: template(item.body), headers: each(item.headers), query: each(item.query) }
      }
      case 'mcp':
        return { ...item, id, input: each(item.input) }
      case 'code':
        return { ...item, id, code: item.code.replace(inCode, codeReference(to)) }
      case 'browser':
        return { ...item, id, url: template(item.url), target: template(item.target), text: template(item.text) }
      case 'condition':
        return { ...item, id, if: expression(item.if) }
      case 'loop':
        return { ...item, id, until: expression(item.until) }
      case 'each':
        return { ...item, id, items: template(item.items) }
      case 'approval':
        return { ...item, id, message: template(item.message) }
      case 'file':
        return { ...item, id, path: template(item.path), content: template(item.content) }
      case 'message':
        return { ...item, id, text: template(item.text) }
      case 'question':
        return { ...item, id, question: template(item.question), choices: item.choices.map(template) }
      case 'switch':
        return { ...item, id, value: template(item.value) }
      case 'stop':
        return { ...item, id, message: template(item.message) }
      case 'memory':
        return { ...item, id, key: template(item.key), value: template(item.value) }
      case 'wait':
        return { ...item, id }
      case 'pick':
        return { ...item, id, source: template(item.source) }
      case 'handoff':
        return { ...item, id, task: template(item.task), files: item.files.map(template) }
    }
  })
  const end = (id: string) => (id === from ? to : id)
  return { steps: mapped, edges: edges.map((edge) => ({ ...edge, from: end(edge.from), to: end(edge.to) })) }
}
