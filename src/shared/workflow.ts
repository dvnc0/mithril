import { z } from 'zod'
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
    body: Text.default(''),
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
  approval: ['output'], file: ['output'], handoff: ['output'],
  message: ['output'], question: ['output'], memory: ['output'], wait: ['output'], pick: ['output'],
}

export function firstStep({ steps, edges }: Workflow): Step | undefined {
  // A loop may lead back to the first step.
  const entered = new Set(edges.filter(({ when }) => when !== 'again').map(({ to }) => to))
  return steps.find(({ id }) => !entered.has(id))
}

/** Everything that would stop a workflow from running as drawn, in words for the user. */
export function workflowProblems(workflow: Workflow, secrets: string[] = []): string[] {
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
      return [item.url, item.body, ...Object.values(item.headers)]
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

/** Renames a step everywhere it is mentioned. */
export function renameStep({ steps, edges }: Workflow, from: string, to: string): Workflow {
  const escaped = from.replace(/[-]/g, '\\-')
  const inTemplate = new RegExp(`(\\{\\{\\s*)${escaped}(?=\\.)`, 'g')
  const inExpression = new RegExp(`("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')|(?<![\\w.-])${escaped}(?=\\.)`, 'g')
  const template = (text: string) => text.replace(inTemplate, `$1${to}`)
  const expression = (text: string) => text.replace(inExpression, (_match, quoted?: string) => quoted ?? to)
  const mapped = steps.map((item): Step => {
    const id = item.id === from ? to : item.id
    switch (item.type) {
      case 'agent':
        return { ...item, id, prompt: template(item.prompt) }
      case 'shell':
        return { ...item, id, command: template(item.command) }
      case 'http': {
        const headers = Object.fromEntries(Object.entries(item.headers).map(([name, value]) => [name, template(value)]))
        return { ...item, id, url: template(item.url), body: template(item.body), headers }
      }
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
