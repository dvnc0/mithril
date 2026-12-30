import type { AuditEvent } from '../shared/events.ts'
import { evaluate, fill, type Scope } from '../shared/expression.ts'
import { bodiesOf, casePort, eachAround, firstStep, type Step, type Workflow } from '../shared/workflow.ts'

export type Position = {
  step: Step
  /** True when this step began before a pause and has to be continued. */
  started: boolean
  /** How many tries of this step have failed since it began. */
  tries: number
  /** The run this step handed off to, once it has. */
  childRunId: string | null
  /** How often a loop step has already sent the workflow back. */
  repeats: number
  /** For an `each` step: how many entries are done, and what came of them. */
  done: string[]
  scope: Map<string, string>
}

/**
 * Finds where a workflow is from what its run has logged, so there is no other state to save or to
 * disagree with the log. Null means every step is done.
 */
export function locate(workflow: Workflow, task: string, events: AuditEvent[], examples: Record<string, string> = {}): Position | null {
  const scope = new Map([['task', task], ...Object.entries(examples)])
  const bodies = bodiesOf(workflow)
  const results = new Map<string, string[]>()
  const repeats = new Map<string, number>()
  /** How things were before the last step, in case the run ended there and has to do it again. */
  let before = { stepId: '', results: new Map(results), repeats: 0 }
  let step = firstStep(workflow)
  let started = false
  let tries = 0
  let childRunId: string | null = null
  for (const event of events) {
    if (event.type === 'step.started') started = true
    else if (event.type === 'step.retrying') {
      tries = event.tries
      childRunId = null
    }
    else if (event.type === 'handoff.started') childRunId = event.childRunId
    else if (event.type === 'step.finished') {
      const { stepId, port, values } = event
      for (const [name, value] of Object.entries(values)) scope.set(`${stepId}.${name}`, value)
      before = { stepId, results: new Map(results), repeats: repeats.get(stepId) ?? 0 }
      repeats.set(stepId, port === 'again' ? (repeats.get(stepId) ?? 0) + 1 : 0)
      if (workflow.steps.find(({ id }) => id === stepId)?.type === 'stop') {
        step = undefined
        continue
      }
      const edge = workflow.edges.find(({ from, when }) => from === stepId && when === port)
      let next = edge?.to
      if (bodies.has(stepId) && port === 'item') results.set(stepId, results.get(stepId) ?? [])
      else {
        if (bodies.has(stepId)) results.delete(stepId)
        const around = edge ? undefined : eachAround(bodies, stepId)
        if (around !== undefined) {
          results.set(around, [...(results.get(around) ?? []), values['output'] ?? ''])
          next = around
        }
      }
      step = workflow.steps.find(({ id }) => id === next)
      started = false
      tries = 0
      childRunId = null
    } else if (event.type === 'run.reopened') {
      const { stepId } = event
      if (before.stepId === stepId) {
        results.clear()
        for (const [id, done] of before.results) results.set(id, done)
        repeats.set(stepId, before.repeats)
      }
      step = workflow.steps.find(({ id }) => id === stepId)
      started = false
      tries = 0
      childRunId = null
    }
  }
  return step ? { step, started, tries, childRunId, repeats: repeats.get(step.id) ?? 0, done: results.get(step.id) ?? [], scope } : null
}

/** Where a run that ended has to go on: at the step that failed or was cut off, or at the one after the last that worked. */
export function endedAt(workflow: Workflow, task: string, events: AuditEvent[]): string | null {
  const begun = events.findLastIndex(({ type }) => type === 'step.started' || type === 'run.reopened')
  const last = events[begun]
  const finish = events.slice(begun + 1).find(({ type }) => type === 'step.finished')
  if (last?.type === 'run.reopened') return last.stepId
  if (last?.type === 'step.started') {
    const step = workflow.steps.find(({ id }) => id === last.stepId)
    const mayFail = step !== undefined && 'allowFailure' in step && step.allowFailure
    if (finish?.type !== 'step.finished' || (finish.status === 'error' && finish.port === 'next' && !mayFail)) return last.stepId
  }
  return locate(workflow, task, events)?.step.id ?? null
}

export type StepResult = {
  status: 'success' | 'error'
  port: string
  values: Record<string, string>
  /** Why it failed. */
  reason?: string
  /** The workflow goes on as if it had not failed. */
  tolerated?: boolean
  /** Trying again is wrong or of no use, such as after the user said no. */
  final?: boolean
}

export const succeeded = (output: string, port = 'next'): StepResult => ({ status: 'success', port, values: { output } })
export const failed = (reason: string): StepResult => ({ status: 'error', port: 'next', values: { output: reason }, reason })
/** For what a rule or the user forbids, and what cannot work however often it is tried. */
export const refused = (reason: string): StepResult => ({ ...failed(reason), final: true })

/** Steps that only decide where to go next. */
export function decide(step: Extract<Step, { type: 'condition' | 'switch' | 'loop' | 'each' }>, { scope, repeats, done }: Position, hasLimitPath = false): StepResult {
  if (step.type === 'each') return nextItem(step, scope, done)
  if (step.type === 'condition') {
    const answer = String(evaluate(step.if, scope))
    return succeeded(answer, answer)
  }
  if (step.type === 'switch') {
    const value = render(step.value, scope, new Map()).trim()
    const match = step.cases.find((item) => item.toLowerCase() === value.toLowerCase())
    return succeeded(match ?? value, match === undefined ? 'other' : casePort(match))
  }
  if (evaluate(step.until, scope)) return succeeded('The condition was met', 'done')
  if (repeats >= step.maxTimes) return succeeded(`Stopped after repeating ${step.maxTimes} times`, hasLimitPath ? 'limit' : 'done')
  return succeeded(`Repeat ${repeats + 1} of up to ${step.maxTimes}`, 'again')
}

function nextItem({ items: template, maxItems }: Extract<Step, { type: 'each' }>, scope: Scope, done: string[]): StepResult {
  const items = listIn(render(template, scope, new Map()))
  if (!items) return failed('this is JSON, but not a list')
  if (items.length > maxItems) return failed(`the list has ${items.length} items, and the most it may have is ${maxItems}`)
  const item = items[done.length]
  if (item === undefined) return succeeded(JSON.stringify(done), 'done')
  return { status: 'success', port: 'item', values: { item, index: String(done.length + 1), output: '' } }
}

/** The entries of a JSON list, or else the lines of a text. */
function listIn(text: string): string[] | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return text.split('\n').map((line) => line.trim()).filter(Boolean)
  }
  if (value === null) return []
  // A single line such as 42 is JSON too, but nobody would call it that.
  if (typeof value !== 'object') return [String(value)]
  return Array.isArray(value) ? value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))) : null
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
  const address = URL.parse(text(step.url))
  for (const [name, value] of Object.entries(step.query)) address?.searchParams.append(name, text(value))
  const url = Object.keys(step.query).length > 0 ? (address?.href ?? '') : text(step.url)
  const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ')
  const headers = Object.entries(step.headers).map(([name, value]) => `--header ${quote(`${name}: ${oneLine(text(value))}`)}`)
  const parts = [
    'curl --silent --show-error --location --max-time 120 --proto =http,https',
    `--request ${step.method}`,
    ...headers,
    ...(step.body ? ['--data-binary @-'] : []),
    '--output "$BODY" --write-out "%{http_code}"',
    `--url ${quote(url)}`,
  ]
  const command = `BODY=$(mktemp); trap 'rm -f "$BODY"' EXIT; STATUS=$(${parts.join(' ')}); CODE=$?; cat "$BODY"; printf ${quote(`${STATUS_MARK.replace('\n', '\\n')}%s`)} "$STATUS"; exit $CODE`
  return { url, command, stdin: step.body ? text(step.body) : '' }
}

export function readHttpOutput(output: string): { output: string; status: string } {
  const at = output.lastIndexOf(STATUS_MARK)
  return at < 0 ? { output, status: '0' } : { output: output.slice(0, at), status: output.slice(at + STATUS_MARK.length).trim() }
}

const RESULT_MARK = '\nmithril-result:'

/**
 * Runs inside the container. The code becomes the body of an async function, on the first line so that
 * errors give the right line numbers. Code with its own `export default` is used as it is.
 */
const CODE_RUNNER = `
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
const { code, input } = JSON.parse(readFileSync(0, 'utf8'))
const dir = mkdtempSync('/tmp/step-')
const file = dir + '/step.ts'
const installed = ['/opt/software/node_modules', '/workspace/node_modules'].find((path) => existsSync(path))
if (installed) symlinkSync(installed, dir + '/node_modules')
const open = 'export default async ({ task, steps }: { task: string; steps: Record<string, Record<string, string>> }) => { '
writeFileSync(file, /^\\s*export\\s+default\\b/m.test(code) ? code : open + code + '\\n}')
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
let text = ''
let failed = false
try {
  const { default: run } = await import(file)
  const value = await run(input)
  if (value !== undefined) text = '\\nmithril-result:' + (typeof value === 'string' ? value : JSON.stringify(value))
} catch (error) {
  failed = true
  text = String(error?.stack ?? error).replaceAll('file://' + file, 'line').replaceAll(file, 'line').split('\\n').filter((line) => !/node:internal|\\[eval/.test(line)).join('\\n')
}
process.stdout.write(text, () => process.exit(failed ? 1 : 0))
`

/** Earlier output reaches the code as data, and secrets only as stand-ins in the environment. */
export function codeCommand(code: string, scope: Scope): ContainerCommand {
  const steps: Record<string, Record<string, string>> = {}
  for (const [name, value] of scope) {
    const [id = '', field] = name.split('.')
    if (field) (steps[id] ??= {})[field] = value
  }
  return {
    command: `node --disable-warning=ExperimentalWarning --input-type=module -e ${quote(CODE_RUNNER)}`,
    stdin: JSON.stringify({ code, input: { task: scope.get('task') ?? '', steps } }),
  }
}

/** What the code returned, or what it printed if it returned nothing. */
export function readCodeOutput(output: string): string {
  const at = output.lastIndexOf(RESULT_MARK)
  return at < 0 ? output.trimEnd() : output.slice(at + RESULT_MARK.length)
}

/** The same output for people to read. */
export const tidy = (output: string) => output.replace(/\nmithril-(status|result):(?![^]*\nmithril-(?:status|result):)/, '\n[$1] ').trimStart()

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
