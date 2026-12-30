import { casePort, portsOf, renameStep, Step, type Edge, type Port, type StepType, type Workflow } from '../shared/workflow.ts'

export const STEP_LABELS: Record<StepType, { name: string; about: string }> = {
  agent: { name: 'Agent', about: 'The AI works on a prompt, using the bot’s computer' },
  shell: { name: 'Command', about: 'Run a command on the bot’s computer' },
  code: { name: 'TypeScript', about: 'Run your own code on the bot’s computer' },
  browser: { name: 'Browser', about: 'Open a page, click, type, or take a picture' },
  http: { name: 'API request', about: 'Call an API and use its answer' },
  mcp: { name: 'Connected tool', about: 'Call a tool from one of your connections' },
  condition: { name: 'Condition', about: 'Go one of two ways' },
  switch: { name: 'Switch', about: 'Go one of several ways, depending on a value' },
  stop: { name: 'Stop', about: 'End the run here, as completed or failed' },
  loop: { name: 'Loop', about: 'Go back and repeat until something is true' },
  each: { name: 'For each', about: 'Do steps for every item of a list' },
  approval: { name: 'Approval', about: 'Ask you before continuing' },
  file: { name: 'File', about: 'Read, write, or save a file' },
  message: { name: 'Message', about: 'Show you a message or result' },
  question: { name: 'Question', about: 'Ask you something and use your answer' },
  memory: { name: 'Memory', about: 'Keep a fact for later runs, or look one up' },
  wait: { name: 'Wait', about: 'Pause for a while' },
  pick: { name: 'Pick a value', about: 'Take one value out of JSON' },
  handoff: { name: 'Handoff', about: 'Give work to another bot and wait for its answer' },
}

/** How the canvas offers them. */
export const STEP_GROUPS: { name: string; types: StepType[] }[] = [
  { name: 'Bots', types: ['agent', 'handoff'] },
  { name: 'Actions', types: ['shell', 'code', 'browser', 'http', 'mcp', 'file'] },
  { name: 'Flow', types: ['condition', 'switch', 'loop', 'each', 'wait', 'stop'] },
  { name: 'You', types: ['approval', 'question', 'message'] },
  { name: 'Data', types: ['pick', 'memory'] },
]

const ONE_TRY = { retries: 0, retryDelaySec: 5 }

const BLANK: { [T in StepType]: Omit<Extract<Step, { type: T }>, 'id'> } = {
  agent: { type: 'agent', prompt: '', fields: [], ...ONE_TRY },
  shell: { type: 'shell', command: '', ...ONE_TRY, allowFailure: false },
  http: { type: 'http', method: 'GET', url: 'https://', headers: {}, query: {}, body: '', ...ONE_TRY, pick: '', allowFailure: false },
  code: { type: 'code', code: '', ...ONE_TRY, allowFailure: false },
  browser: { type: 'browser', action: 'open', url: 'https://', target: '', text: '', ...ONE_TRY, allowFailure: false },
  mcp: { type: 'mcp', server: '', tool: '', input: {}, ...ONE_TRY, allowFailure: false },
  condition: { type: 'condition', if: '' },
  switch: { type: 'switch', value: '', cases: [] },
  stop: { type: 'stop', outcome: 'failed', message: '' },
  loop: { type: 'loop', until: '', maxTimes: 5 },
  each: { type: 'each', items: '', maxItems: 50 },
  approval: { type: 'approval', message: '' },
  file: { type: 'file', action: 'write', path: '', content: '', ...ONE_TRY },
  message: { type: 'message', text: '', notify: false },
  question: { type: 'question', question: '', choices: [] },
  memory: { type: 'memory', action: 'remember', key: '', value: '' },
  wait: { type: 'wait', minutes: 5 },
  pick: { type: 'pick', source: '', path: '' },
  handoff: { type: 'handoff', bot: '', task: '', files: [], ...ONE_TRY },
}

type Point = { x: number; y: number }
const GAP = { x: 270, y: 130 }

/** Places steps that have no saved position in rows, following the connections. */
export function layout({ steps, edges }: Workflow): Map<string, Point> {
  const rows = new Map(steps.map(({ id }) => [id, 0]))
  // Each pass settles at least one more row, so this many are enough even if the steps form a circle.
  for (let pass = 0; pass < steps.length; pass++) {
    for (const { from, to, when } of edges) {
      if (when !== 'again' && rows.has(to)) rows.set(to, Math.min(Math.max(rows.get(to) ?? 0, (rows.get(from) ?? 0) + 1), steps.length))
    }
  }
  const used = new Map<number, number>()
  return new Map(
    steps.map(({ id, position }) => {
      const row = rows.get(id) ?? 0
      const column = used.get(row) ?? 0
      used.set(row, column + 1)
      return [id, position ?? { x: column * GAP.x, y: row * GAP.y }]
    }),
  )
}

/** Ways out that are only for when things do not go as planned, so a new step is not put there by itself. */
const ASIDE: Port[] = ['again', 'error', 'denied', 'limit']

const freePort = ({ edges }: Workflow, step: Step): Port | undefined =>
  portsOf(step).find((port) => !ASIDE.includes(port) && !edges.some(({ from, when }) => from === step.id && when === port))

/** Adds a step. Without a position it goes below `after`, or the last step, and is connected to it. */
export function addStep(workflow: Workflow, type: StepType, position: Point | null, after: string | null): { workflow: Workflow; id: string } {
  const taken = new Set(workflow.steps.map(({ id }) => id))
  let id: string = type
  for (let number = 2; taken.has(id); number++) id = `${type}-${number}`
  const places = layout(workflow)
  const previous = position ? undefined : (workflow.steps.find((step) => step.id === after) ?? workflow.steps.at(-1))
  const port = previous && freePort(workflow, previous)
  const above = previous && places.get(previous.id)
  const place = position ?? (above ? { x: above.x + (port === 'false' ? 1 : previous?.type === 'switch' && port ? portsOf(previous).indexOf(port) : 0) * GAP.x, y: above.y + GAP.y } : { x: 0, y: 0 })
  // Fixing every position keeps the other steps still when one is added.
  const steps = workflow.steps.map((step) => ({ ...step, position: step.position ?? places.get(step.id) }))
  const edges: Edge[] = previous && port ? [...workflow.edges, { from: previous.id, to: id, when: port }] : workflow.edges
  return { id, workflow: { steps: [...steps, { id, ...BLANK[type], position: place } as Step], edges } }
}

export const removeSteps = ({ steps, edges }: Workflow, ids: string[]): Workflow => ({
  steps: steps.filter(({ id }) => !ids.includes(id)),
  edges: edges.filter(({ from, to }) => !ids.includes(from) && !ids.includes(to)),
})

/** Connects two steps, replacing whatever that way out led to. */
export const connect = (workflow: Workflow, edge: Edge): Workflow => ({
  ...workflow,
  edges: [...workflow.edges.filter(({ from, when }) => from !== edge.from || when !== edge.when), edge],
})

export const updateStep = (workflow: Workflow, step: Step): Workflow => ({
  edges: followCases(workflow, step),
  steps: workflow.steps.map((other) => (other.id === step.id ? step : other)),
})

/** Keeps the connections of a switch when one of its cases is reworded, and drops those of a case that is gone. */
function followCases({ steps, edges }: Workflow, step: Step): Edge[] {
  const before = steps.find(({ id }) => id === step.id)
  if (step.type !== 'switch' || before?.type !== 'switch') return edges
  const ports = portsOf(step)
  return edges.flatMap((edge) => {
    if (edge.from !== step.id || ports.includes(edge.when)) return [edge]
    const reworded = before.cases.length === step.cases.length ? step.cases[before.cases.findIndex((value) => casePort(value) === edge.when)] : undefined
    return reworded === undefined ? [] : [{ ...edge, when: casePort(reworded) }]
  })
}

/** Returns a message for the user when the name cannot be used. */
export function tryRename(workflow: Workflow, from: string, to: string): Workflow | string {
  if (from === to) return workflow
  if (workflow.steps.some(({ id }) => id === to)) return 'Another step has this name'
  if (to === 'task' || to === 'secrets') return 'This name is reserved'
  if (!Step.options[0].shape.id.safeParse(to).success) return 'Use lowercase letters, numbers, - and _, starting with a letter'
  return renameStep(workflow, from, to)
}

/** What still has to be filled in, by step. */
export function incomplete({ steps }: Workflow): Map<string, string> {
  return new Map(
    steps.flatMap((step) => {
      const result = Step.safeParse(step)
      return result.success ? [] : [[step.id, result.error.issues[0]?.message ?? 'Incomplete'] as const]
    }),
  )
}

export function summary(step: Step): string {
  switch (step.type) {
    case 'agent':
      return step.prompt
    case 'shell':
      return step.command
    case 'http':
      return `${step.method} ${step.url}`
    case 'code':
      return step.code.trim()
    case 'browser':
      return `${step.action} ${step.action === 'open' ? step.url : step.target || step.text}`
    case 'mcp':
      return step.tool ? `${step.server}: ${step.tool}` : ''
    case 'condition':
      return `If ${step.if}`
    case 'switch':
      return `Depending on ${step.value}`
    case 'stop':
      return `${step.outcome === 'failed' ? 'As failed' : 'As completed'}${step.message ? `: ${step.message}` : ''}`
    case 'loop':
      return `Until ${step.until}`
    case 'each':
      return `For each of ${step.items}`
    case 'approval':
      return step.message
    case 'file':
      return `${step.action} ${step.path}`
    case 'message':
      return step.text
    case 'question':
      return step.question
    case 'memory':
      return `${step.action} ${step.key}`
    case 'wait':
      return `${step.minutes} minutes`
    case 'pick':
      return step.path || 'Everything'
    case 'handoff':
      return `To ${step.bot}`
  }
}
