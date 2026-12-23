import type { AuditEvent } from '../shared/events.ts'
import { evaluate, fill, type Scope } from '../shared/expression.ts'
import { firstStep, type Step, type Workflow } from '../shared/workflow.ts'

export type Position = {
  step: Step
  /** True when this step began before a pause and has to be continued. */
  started: boolean
  /** The run this step handed off to, once it has. */
  childRunId: string | null
  /** How often a loop step has already sent the workflow back. */
  repeats: number
  scope: Map<string, string>
}

/**
 * Finds where a workflow is from what its run has logged, so there is no other state to save or to
 * disagree with the log. Null means every step is done.
 */
export function locate(workflow: Workflow, task: string, events: AuditEvent[]): Position | null {
  const scope = new Map([['task', task]])
  const repeats = new Map<string, number>()
  let step = firstStep(workflow)
  let started = false
  let childRunId: string | null = null
  for (const event of events) {
    if (event.type === 'step.started') started = true
    else if (event.type === 'handoff.started') childRunId = event.childRunId
    else if (event.type === 'step.finished') {
      const { stepId, port, values } = event
      for (const [name, value] of Object.entries(values)) scope.set(`${stepId}.${name}`, value)
      repeats.set(stepId, port === 'again' ? (repeats.get(stepId) ?? 0) + 1 : 0)
      const edge = workflow.edges.find(({ from, when }) => from === stepId && when === port)
      step = workflow.steps.find(({ id }) => id === edge?.to)
      started = false
      childRunId = null
    }
  }
  return step ? { step, started, childRunId, repeats: repeats.get(step.id) ?? 0, scope } : null
}

export type StepResult = { status: 'success' | 'error'; port: string; values: Record<string, string>; reason?: string }

export const succeeded = (output: string, port = 'next'): StepResult => ({ status: 'success', port, values: { output } })
export const failed = (reason: string): StepResult => ({ status: 'error', port: 'next', values: { output: reason }, reason })

/** Steps that only decide where to go next. */
export function decide(step: Extract<Step, { type: 'condition' | 'loop' }>, { scope, repeats }: Position): StepResult {
  if (step.type === 'condition') {
    const answer = String(evaluate(step.if, scope))
    return succeeded(answer, answer)
  }
  if (evaluate(step.until, scope)) return succeeded('The condition was met', 'done')
  if (repeats >= step.maxTimes) return succeeded(`Stopped after repeating ${step.maxTimes} times`, 'done')
  return succeeded(`Repeat ${repeats + 1} of up to ${step.maxTimes}`, 'again')
}

/** `secrets` maps names to the stand-ins the proxy recognises, never to real values. */
export function render(template: string, scope: Scope, secrets: ReadonlyMap<string, string>): string {
  return fill(template, (name) => (name.startsWith('secrets.') ? secrets.get(name.slice(8)) : scope.get(name)) ?? '')
}

export type ContainerCommand = { command: string; stdin: string }

export const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Earlier outputs can contain anything, so they reach the command as variables. Bash does not run
 * what a variable contains, wherever in the command it is used.
 */
export function shellCommand(command: string, scope: Scope, secrets: ReadonlyMap<string, string>): ContainerCommand {
  const variables: string[] = []
  const body = fill(command, (name) => {
    variables.push(`MITHRIL_${variables.length}=${quote(render(`{{${name}}}`, scope, secrets))}`)
    return `\${MITHRIL_${variables.length - 1}}`
  })
  return { command: variables.length > 0 ? `source <(cat)\n${body}` : body, stdin: variables.join('\n') }
}

const STATUS_MARK = '\nmithril-status:'

export function httpCommand(step: Extract<Step, { type: 'http' }>, text: (template: string) => string): ContainerCommand & { url: string } {
  const url = text(step.url)
  const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ')
  const headers = Object.entries(step.headers).map(([name, value]) => `--header ${quote(`${name}: ${oneLine(text(value))}`)}`)
  const parts = [
    'curl --silent --show-error --location --max-time 120 --proto =http,https',
    `--request ${step.method}`,
    ...headers,
    ...(step.body ? ['--data-binary @-'] : []),
    `--write-out ${quote(`${STATUS_MARK}%{http_code}`)}`,
    `--url ${quote(url)}`,
  ]
  return { url, command: parts.join(' '), stdin: step.body ? text(step.body) : '' }
}

export function readHttpOutput(output: string): { output: string; status: string } {
  const at = output.lastIndexOf(STATUS_MARK)
  return at < 0 ? { output, status: '0' } : { output: output.slice(0, at), status: output.slice(at + STATUS_MARK.length).trim() }
}

/** Reads a value out of JSON by a path like `items[0].name`. An empty path gives the whole document. */
export function pick(source: string, path: string): StepResult {
  let value: unknown
  try {
    value = JSON.parse(source)
  } catch {
    return failed('the source is not valid JSON')
  }
  for (const key of path.match(/[^.[\]]+/g) ?? []) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return failed(`there is no ${key} in the JSON at ${path}`)
    value = (value as Record<string, unknown>)[key]
  }
  return succeeded(typeof value === 'string' ? value : JSON.stringify(value))
}
