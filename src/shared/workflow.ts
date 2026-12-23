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

/** Continue even if the step fails. Later steps can check its exit code or status. */
const allowFailure = z.boolean().default(false)

export const Step = z.discriminatedUnion('type', [
  step('agent', {
    prompt: Text.min(1, 'Say what the agent should do'),
    /** Used instead of the bot's own models. */
    model: ModelRef.optional(),
  }),
  step('shell', { command: Text.min(1, 'Enter a command'), allowFailure }),
  step('http', {
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    url: z.string().min(1, 'Enter an address').max(4000),
    headers: z.record(z.string().regex(/^[\w-]+$/, 'Header names use letters, numbers and -'), z.string().max(4000)).default({}),
    /** Added to the address, with special characters escaped. */
    query: z.record(z.string().min(1).max(200), z.string().max(4000)).default({}),
    body: Text.default(''),
    /** Tries again when the site is busy or down. */
    retries: z.number().int().min(0).max(5).default(0),
    /** Takes one value out of a JSON answer, like `items[0].name`. */
    pick: z.string().max(500).default(''),
    allowFailure,
  }),
  /** TypeScript that runs in the bot's container, never in Mithril itself. */
  step('code', { code: Text.min(1, 'Write some code'), allowFailure }),
  /** One action in the bot's browser. Elements are found by the words a person would see. */
  step('browser', {
    action: z.enum(['open', 'read', 'click', 'type', 'press', 'screenshot']),
    url: z.string().max(4000).default(''),
    target: z.string().max(500).default(''),
    text: Text.default(''),
    allowFailure,
  }),
  /** Calls one tool of an MCP server. Values are text, turned into what the tool expects. */
  step('mcp', {
    server: z.string().min(1, 'Choose a connection').max(24),
    tool: z.string().min(1, 'Choose a tool').max(200),
    input: z.record(z.string(), Text).default({}),
    allowFailure,
  }),
  step('condition', { if: z.string().min(1, 'Enter a condition') }),
  step('loop', { until: z.string().min(1, 'Enter a condition'), maxTimes: z.number().int().min(1).max(100).default(5) }),
  step('approval', { message: z.string().min(1, 'Enter a question').max(2000) }),
  step('file', { action: z.enum(['read', 'write', 'save']), path: z.string().min(1, 'Enter a path').max(1000), content: Text.default('') }),
  /** Shown to the user, and the run's answer if nothing follows it. */
  step('message', { text: Text.min(1, 'Enter a message'), notify: z.boolean().default(false) }),
  step('question', { question: z.string().min(1, 'Enter a question').max(2000) }),
  step('memory', {
    action: z.enum(['remember', 'recall', 'forget']),
    key: z.string().min(1, 'Enter a name for the memory').max(200),
    value: Text.default(''),
  }),
  step('wait', { minutes: z.number().min(0.01, 'Enter how long to wait').max(1440) }),
  step('pick', { source: Text.min(1, 'Choose where the JSON comes from'), path: z.string().max(500) }),
  step('handoff', { bot: z.string().min(1, 'Choose a bot').max(80), task: Text.min(1, 'Say what the bot should do'), files: z.array(z.string().min(1)).max(20).default([]) }),
])
export type Step = z.infer<typeof Step>
export type StepType = Step['type']

/** The ways out of a step. Most have one, called `next`. */
export const PORTS: Record<StepType, readonly Port[]> = {
  agent: ['next'], shell: ['next'], http: ['next'], approval: ['next'], file: ['next'], handoff: ['next'],
  code: ['next'], browser: ['next'], mcp: ['next'],
  message: ['next'], question: ['next'], memory: ['next'], wait: ['next'], pick: ['next'],
  condition: ['true', 'false'],
  loop: ['again', 'done'],
}
const Port = z.enum(['next', 'true', 'false', 'again', 'done'])
export type Port = z.infer<typeof Port>

export const Edge = z.strictObject({ from: StepId, to: StepId, when: Port.default('next') })
export type Edge = z.infer<typeof Edge>

export const Workflow = z.strictObject({ steps: z.array(Step).max(200), edges: z.array(Edge).max(500) })
export type Workflow = z.infer<typeof Workflow>

/** Named values each kind of step leaves behind for later steps. */
const VALUES: Record<StepType, readonly string[]> = {
  agent: ['output'], shell: ['output', 'exitCode'], http: ['output', 'status'], condition: ['output'], loop: ['output'],
  code: ['output'], browser: ['output'], mcp: ['output'],
  approval: ['output'], file: ['output'], handoff: ['output'],
  message: ['output'], question: ['output'], memory: ['output'], wait: ['output'], pick: ['output'],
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
    else if (!PORTS[source.type].includes(when)) problems.push(`${from} has no “${when}” connection`)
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

  for (const { id, type, ...rest } of steps) {
    if (type === 'loop' && !used.has(`${id} again`)) problems.push(`Connect the “again” side of ${id} to the step to repeat from`)
    try {
      for (const name of referencesOf({ id, type, ...rest } as Step)) {
        const [owner = '', value] = name.split('.')
        const target = byId.get(owner)
        const known = name === 'task' || (owner === 'secrets' ? secrets.includes(value ?? '') : target && VALUES[target.type].includes(value ?? ''))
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
    case 'file':
      return [item.path, item.content]
    case 'handoff':
      return [item.task, ...item.files]
    case 'message':
      return [item.text]
    case 'question':
      return [item.question]
    case 'memory':
      return [item.key, item.value]
    case 'pick':
      return [item.source]
    default:
      return []
  }
}

function referencesOf(item: Step): string[] {
  if (item.type === 'condition') return expressionReferences(item.if)
  if (item.type === 'loop') return expressionReferences(item.until)
  return texts(item).flatMap(templateReferences)
}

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
      case 'approval':
        return { ...item, id, message: template(item.message) }
      case 'file':
        return { ...item, id, path: template(item.path), content: template(item.content) }
      case 'message':
        return { ...item, id, text: template(item.text) }
      case 'question':
        return { ...item, id, question: template(item.question) }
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
