import { useRef, useState } from 'react'
import { inputFields, type BotConnection, type McpServer } from '../shared/mcp.ts'
import { codeReference, valuesOf, type ResultField, type Step, type Workflow } from '../shared/workflow.ts'
import type { Provider } from '../shared/provider.ts'
import { Icon } from './Icon.tsx'
import { ModelChoice } from './ModelFields.tsx'
import { STEP_LABELS, tryRename } from './steps.ts'
import { ErrorNote, Field, NumberField } from './ui.tsx'

type Props = {
  step: Step
  workflow: Workflow
  secrets: string[]
  servers: McpServer[]
  connections: BotConnection[]
  botNames: string[]
  providers: Provider[]
  onChange: (step: Step) => void
  onRenamed: (workflow: Workflow, id: string) => void
  onDelete: () => void
}

/** What the step's own text fields accept. */
type Style = 'template' | 'plain' | 'code'

function written(value: string, style: Style): string {
  if (style === 'template') return `{{${value}}}`
  const [owner = '', field] = value.split('.')
  if (style === 'plain' || !field) return value
  return owner === 'secrets' ? `process.env.${field}` : `${codeReference(owner)}.${field}`
}

export function StepFields({ step, workflow, secrets, servers, connections, botNames, providers, onChange, onRenamed, onDelete }: Props) {
  const [name, setName] = useState(step.id)
  const [error, setError] = useState<string | null>(null)
  const lastField = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const area = useRef<HTMLDivElement>(null)
  const rename = () => {
    const result = tryRename(workflow, step.id, name)
    setError(typeof result === 'string' ? result : null)
    if (typeof result !== 'string' && name !== step.id) onRenamed(result, name)
  }
  const style: Style = step.type === 'condition' || step.type === 'loop' ? 'plain' : step.type === 'code' ? 'code' : 'template'
  const values = [
    'task',
    ...workflow.steps.filter(({ id }) => id !== step.id).flatMap((other) => valuesOf(other, workflow).map((value) => `${other.id}.${value}`)),
    ...(style === 'plain' ? [] : secrets.map((secret) => `secrets.${secret}`)),
  ]
  const insert = (text: string) => {
    const field = lastField.current?.isConnected ? lastField.current : area.current?.querySelector<HTMLTextAreaElement>('textarea, input:not([type])')
    field?.focus()
    // Typing it this way keeps undo working.
    if (field) document.execCommand('insertText', false, text)
  }
  return (
    <>
      <div className="run-bar">
        <h2 className="step-title">
          <Icon name={step.type} /> {STEP_LABELS[step.type].name}
        </h2>
        <span className="spacer" />
        <button type="button" className="danger quiet" onClick={onDelete}>
          Delete step
        </button>
      </div>
      <Field label="Step name">
        <input value={name} onChange={(event) => setName(event.target.value)} onBlur={rename} onKeyDown={(event) => event.key === 'Enter' && rename()} />
      </Field>
      <ErrorNote message={error} />
      <div
        ref={area}
        className="stack"
        onFocus={({ target }) => {
          const typed = target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && target.type === 'text')
          if (typed) lastField.current = target
        }}
      >
        <Details {...{ step, servers, connections, botNames, providers, secrets, onChange }} />
        {'retries' in step && <RetryFields step={step} onChange={onChange} />}
      </div>
      {step.type !== 'wait' && (
        <div className="stack-tight">
          <span className="field-label">Insert</span>
          <div className="chips">
            {values.map((value) => (
              <button key={value} type="button" className="chip" onMouseDown={(event) => event.preventDefault()} onClick={() => insert(written(value, style))}>
                {value}
              </button>
            ))}
          </div>
          <p className="hint">
            {step.type === 'shell' && 'Put double quotes around values.'}
            {style === 'plain' && 'Compare with ==, !=, <, >, contains, and, or, not.'}
          </p>
        </div>
      )}
    </>
  )
}

function Details({ step, servers, connections, botNames, providers, secrets, onChange }: Omit<Props, 'workflow' | 'onRenamed' | 'onDelete'>) {
  switch (step.type) {
    case 'agent':
      return (
        <>
          <TextField label="Prompt" rows={9} value={step.prompt} onChange={(prompt) => onChange({ ...step, prompt })} />
          <label className="check">
            <input
              type="checkbox"
              checked={step.model !== undefined}
              onChange={(event) => {
                const next = { ...step }
                delete next.model
                onChange({ ...next, ...(event.target.checked && { model: { providerId: providers[0]?.id ?? '', modelId: '' } }) })
              }}
            />
            Use a different model for this step
          </label>
          {step.model && <ModelChoice label="Step model" providers={providers} value={step.model} onChange={(model) => onChange({ ...step, model })} />}
          <ResultFields fields={step.fields} onChange={(fields) => onChange({ ...step, fields })} />
        </>
      )
    case 'shell':
      return (
        <>
          <TextField label="Command" rows={7} value={step.command} onChange={(command) => onChange({ ...step, command })} />
          <FailureField checked={step.allowFailure} onChange={(allowFailure) => onChange({ ...step, allowFailure })} />
        </>
      )
    case 'http':
      return (
        <>
          <Field label="Method">
            <select value={step.method} onChange={(event) => onChange({ ...step, method: event.target.value as typeof step.method })}>
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => (
                <option key={method}>{method}</option>
              ))}
            </select>
          </Field>
          <Field label="Address">
            <input value={step.url} onChange={(event) => onChange({ ...step, url: event.target.value })} />
          </Field>
          <PairsField label="Query" hint="One per line, like page = 2" separator="=" pairs={step.query} onChange={(query) => onChange({ ...step, query })} />
          {secrets.length > 0 && (
            <Field label="Sign in with">
              <select
                value={secrets.find((name) => step.headers['Authorization'] === `Bearer {{secrets.${name}}}`) ?? ''}
                onChange={(event) => {
                  const headers = Object.fromEntries(Object.entries(step.headers).filter(([header]) => header !== 'Authorization'))
                  onChange({ ...step, headers: { ...headers, ...(event.target.value && { Authorization: `Bearer {{secrets.${event.target.value}}}` }) } })
                }}
              >
                <option value="">Nothing, or a header below</option>
                {secrets.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </Field>
          )}
          <PairsField
            key={secrets.find((name) => step.headers['Authorization'] === `Bearer {{secrets.${name}}}`) ?? ''}
            label="Headers"
            hint="One per line, like Accept: application/json"
            separator=":"
            pairs={step.headers}
            onChange={(headers) => onChange({ ...step, headers })}
          />
          {step.method !== 'GET' && <TextField label="Body" rows={5} value={step.body} onChange={(body) => onChange({ ...step, body })} />}
          <Field label="Take from the answer" hint="A value in JSON, like items[0].name. Blank for the whole answer.">
            <input value={step.pick} onChange={(event) => onChange({ ...step, pick: event.target.value })} />
          </Field>
          <FailureField checked={step.allowFailure} onChange={(allowFailure) => onChange({ ...step, allowFailure })} />
        </>
      )
    case 'code':
      return (
        <>
          <TextField code label="Code" rows={14} value={step.code} placeholder={CODE_EXAMPLE} onChange={(code) => onChange({ ...step, code })} />
          <p className="hint">
            Runs with Node 24 in the bot’s container, never on your computer. Use <code>return</code> to pass a value on, <code>await import('node:fs/promises')</code> for modules,
            and <code>fetch</code> for sites this bot may reach.
          </p>
          <FailureField checked={step.allowFailure} onChange={(allowFailure) => onChange({ ...step, allowFailure })} />
        </>
      )
    case 'browser':
      return (
        <>
          <Field label="Action">
            <select value={step.action} onChange={(event) => onChange({ ...step, action: event.target.value as typeof step.action })}>
              <option value="open">Open a page</option>
              <option value="read">Read the page</option>
              <option value="click">Click something</option>
              <option value="type">Type into a field</option>
              <option value="press">Press a key</option>
              <option value="screenshot">Take a picture</option>
            </select>
          </Field>
          {step.action === 'open' && (
            <Field label="Address">
              <input value={step.url} onChange={(event) => onChange({ ...step, url: event.target.value })} />
            </Field>
          )}
          {(step.action === 'click' || step.action === 'type') && (
            <Field label={step.action === 'click' ? 'What to click' : 'Which field'} hint="The words shown on the page, like Sign in">
              <input value={step.target} onChange={(event) => onChange({ ...step, target: event.target.value })} />
            </Field>
          )}
          {step.action === 'type' && <TextField label="Text" rows={4} value={step.text} onChange={(text) => onChange({ ...step, text })} />}
          {step.action === 'press' && (
            <Field label="Key" hint="Like Enter or Control+a">
              <input value={step.text} onChange={(event) => onChange({ ...step, text: event.target.value })} />
            </Field>
          )}
          <FailureField checked={step.allowFailure} onChange={(allowFailure) => onChange({ ...step, allowFailure })} />
        </>
      )
    case 'mcp': {
      const allowed = connections.find(({ server }) => server === step.server)
      const tools = (servers.find(({ name }) => name === step.server)?.tools ?? []).filter(({ name }) => !allowed?.tools || allowed.tools.includes(name))
      const tool = tools.find(({ name }) => name === step.tool)
      return (
        <>
          {connections.length === 0 && <p className="warn">Choose which connections this bot may use in Settings first.</p>}
          <Field label="Connection">
            <select value={step.server} onChange={(event) => onChange({ ...step, server: event.target.value, tool: '', input: {} })}>
              <option value="">Choose…</option>
              {connections.map(({ server }) => (
                <option key={server}>{server}</option>
              ))}
            </select>
          </Field>
          <Field label="Tool" hint={tool?.description.split('\n')[0]?.slice(0, 300)}>
            <select value={step.tool} onChange={(event) => onChange({ ...step, tool: event.target.value, input: {} })}>
              <option value="">Choose…</option>
              {step.tool && !tool && <option value={step.tool}>{step.tool} (missing)</option>}
              {tools.map(({ name }) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </Field>
          {tool &&
            inputFields(tool).map(({ name, type, required, about }) => (
              <Field key={`${step.tool} ${name}`} label={`${name}${required ? '' : ' (optional)'}`} hint={[about, type !== 'string' && type !== 'any' && `Type: ${type}`].filter(Boolean).join(' ')}>
                <textarea
                  rows={type === 'string' || type === 'object' || type === 'array' ? 2 : 1}
                  value={step.input[name] ?? ''}
                  onChange={(event) => {
                    const { [name]: _, ...others } = step.input
                    onChange({ ...step, input: { ...others, ...((event.target.value || (_ && required)) && { [name]: event.target.value }) } })
                  }}
                />
              </Field>
            ))}
          <FailureField checked={step.allowFailure} onChange={(allowFailure) => onChange({ ...step, allowFailure })} />
        </>
      )
    }
    case 'condition':
      return <TextField label="Condition" rows={3} value={step.if} onChange={(value) => onChange({ ...step, if: value })} />
    case 'switch':
      return (
        <>
          <TextField label="Value" rows={3} value={step.value} onChange={(value) => onChange({ ...step, value })} />
          <CaseFields cases={step.cases} onChange={(cases) => onChange({ ...step, cases })} />
        </>
      )
    case 'stop':
      return (
        <>
          <Field label="End the run as">
            <select value={step.outcome} onChange={(event) => onChange({ ...step, outcome: event.target.value as typeof step.outcome })}>
              <option value="failed">Failed</option>
              <option value="completed">Completed</option>
            </select>
          </Field>
          <TextField label={step.outcome === 'failed' ? 'Reason' : 'Answer (optional)'} rows={4} value={step.message} onChange={(message) => onChange({ ...step, message })} />
          <p className="hint">Ends the whole run, also in the middle of a For each.</p>
        </>
      )
    case 'loop':
      return (
        <>
          <TextField label="Repeat until" rows={3} value={step.until} onChange={(value) => onChange({ ...step, until: value })} />
          <NumberField label="At most this many times" value={step.maxTimes} step={1} onChange={(maxTimes) => onChange({ ...step, maxTimes })} />
          <p className="hint">Connect “if it gives up” to go elsewhere when it has repeated that often. Without it, the loop goes on at “done”.</p>
        </>
      )
    case 'each':
      return (
        <>
          <TextField label="List" rows={3} value={step.items} onChange={(items) => onChange({ ...step, items })} />
          <NumberField label="At most this many items" value={step.maxItems} step={1} onChange={(maxItems) => onChange({ ...step, maxItems })} />
          <p className="hint">
            A JSON list, or text with one item per line. Connect “each item” to the steps to do for every item. They use <code>{`{{${step.id}.item}}`}</code> and return here by themselves. Then “done” goes on,
            with a list of the results.
          </p>
        </>
      )
    case 'approval':
      return (
        <>
          <TextField label="Question for you" rows={4} value={step.message} onChange={(message) => onChange({ ...step, message })} />
          <p className="hint">Connect “if you say no” to go on when you refuse, or do not answer in time. Without it, the run ends there.</p>
        </>
      )
    case 'file':
      return (
        <>
          <Field label="Action">
            <select value={step.action} onChange={(event) => onChange({ ...step, action: event.target.value as typeof step.action })}>
              <option value="write">Write a file</option>
              <option value="read">Read a file</option>
              <option value="save">Give me the file</option>
            </select>
          </Field>
          <Field label="Path" hint="Inside /workspace">
            <input value={step.path} onChange={(event) => onChange({ ...step, path: event.target.value })} />
          </Field>
          {step.action === 'write' && <TextField label="Content" rows={6} value={step.content} onChange={(content) => onChange({ ...step, content })} />}
        </>
      )
    case 'message':
      return (
        <>
          <TextField label="Message" rows={7} value={step.text} onChange={(text) => onChange({ ...step, text })} />
          <label className="check">
            <input type="checkbox" checked={step.notify} onChange={(event) => onChange({ ...step, notify: event.target.checked })} />
            Also show a desktop notification
          </label>
        </>
      )
    case 'question':
      return (
        <>
          <TextField label="Question for you" rows={4} value={step.question} onChange={(question) => onChange({ ...step, question })} />
          <LinesField label="Choices" hint="One per line, up to 10. Blank to answer in your own words." lines={step.choices} onChange={(choices) => onChange({ ...step, choices })} />
        </>
      )
    case 'memory':
      return (
        <>
          <Field label="Action">
            <select value={step.action} onChange={(event) => onChange({ ...step, action: event.target.value as typeof step.action })}>
              <option value="remember">Remember</option>
              <option value="recall">Recall</option>
              <option value="forget">Forget</option>
            </select>
          </Field>
          <Field label="Name of the memory" hint={step.action === 'recall' ? 'Gives an empty value if there is none' : undefined}>
            <input value={step.key} onChange={(event) => onChange({ ...step, key: event.target.value })} />
          </Field>
          {step.action === 'remember' && <TextField label="Value" rows={5} value={step.value} onChange={(value) => onChange({ ...step, value })} />}
        </>
      )
    case 'wait':
      return (
        <>
          <NumberField label="Minutes" value={step.minutes} step={1} onChange={(minutes) => onChange({ ...step, minutes })} />
          <p className="hint">Does not count towards the time limit. Closing Mithril while a run waits stops the run.</p>
        </>
      )
    case 'pick':
      return (
        <>
          <TextField label="JSON" rows={3} value={step.source} onChange={(source) => onChange({ ...step, source })} />
          <Field label="Which value" hint="Like items[0].name. Blank for everything.">
            <input value={step.path} onChange={(event) => onChange({ ...step, path: event.target.value })} />
          </Field>
        </>
      )
    case 'handoff':
      return (
        <>
          <Field label="Bot">
            <select value={step.bot} onChange={(event) => onChange({ ...step, bot: event.target.value })}>
              <option value="">Choose…</option>
              {step.bot && !botNames.includes(step.bot) && <option value={step.bot}>{step.bot} (missing)</option>}
              {botNames.map((bot) => (
                <option key={bot}>{bot}</option>
              ))}
            </select>
          </Field>
          <TextField label="Task" rows={6} value={step.task} onChange={(task) => onChange({ ...step, task })} />
          <LinesField label="Files to send" hint="One path per line" lines={step.files} onChange={(files) => onChange({ ...step, files })} />
        </>
      )
  }
}

/** Cases name the connections, so a change counts only once it is whole. */
function CaseFields({ cases, onChange }: { cases: string[]; onChange: (cases: string[]) => void }) {
  const [added, setAdded] = useState('')
  const [error, setError] = useState<string | null>(null)
  const taken = (value: string, index: number) => cases.some((other, at) => at !== index && other.toLowerCase() === value.toLowerCase())
  /** Says whether the value can be used. */
  const save = (value: string, index: number) => {
    if (value === (cases[index] ?? '')) return true
    if (taken(value, index)) {
      setError(`There is already a case for ${value}`)
      return false
    }
    setError(null)
    onChange(index < cases.length ? cases.with(index, value) : [...cases, value])
    return true
  }
  const add = () => save(added.trim(), cases.length) && setAdded('')
  return (
    <div className="stack-tight" role="group" aria-label="Cases" onFocus={(event) => event.stopPropagation()}>
      <span className="field-label">Cases</span>
      <p className="hint">Each one gets its own way out. Capital letters make no difference. What matches none goes to “anything else”.</p>
      {cases.map((value, index) => (
        <div key={value} className="case-field">
          <input
            aria-label={`Case ${index + 1}`}
            defaultValue={value}
            maxLength={100}
            onBlur={(event) => {
              const typed = event.target.value.trim()
              if (!typed || !save(typed, index)) event.target.value = value
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              event.currentTarget.blur()
            }}
          />
          <button type="button" className="quiet" aria-label={`Remove ${value}`} onClick={() => onChange(cases.filter((other) => other !== value))}>
            ×
          </button>
        </div>
      ))}
      {cases.length < 12 && (
        <div className="case-field">
          <input
            aria-label="New case"
            placeholder="billing"
            value={added}
            maxLength={100}
            onChange={(event) => setAdded(event.target.value)}
            onBlur={add}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              add()
            }}
          />
          <button type="button" onClick={add}>
            Add
          </button>
        </div>
      )}
      <ErrorNote message={error} />
    </div>
  )
}

function ResultFields({ fields, onChange }: { fields: ResultField[]; onChange: (fields: ResultField[]) => void }) {
  const change = (index: number, patch: Partial<ResultField>) => onChange(fields.map((field, other) => (other === index ? { ...field, ...patch } : field)))
  return (
    <div className="stack-tight" role="group" aria-label="Results">
      <span className="field-label">Results</span>
      <p className="hint">Values the agent must hand over, for later steps to use by name.</p>
      {fields.map(({ name, type, about }, index) => (
        <div key={index} className="result-field">
          <input aria-label="Name of the result" placeholder="price" value={name} onChange={(event) => change(index, { name: event.target.value })} />
          <select aria-label="Kind of value" value={type} onChange={(event) => change(index, { type: event.target.value as ResultField['type'] })}>
            <option value="text">Text</option>
            <option value="number">Number</option>
            <option value="boolean">Yes or no</option>
            <option value="list">List</option>
          </select>
          <button type="button" className="quiet" aria-label={`Remove ${name || 'result'}`} onClick={() => onChange(fields.filter((_, other) => other !== index))}>
            ×
          </button>
          <input aria-label="What it is" placeholder="What it is (optional)" value={about} onChange={(event) => change(index, { about: event.target.value })} />
        </div>
      ))}
      <button type="button" onClick={() => onChange([...fields, { name: '', type: 'text', about: '' }])}>
        Add a result
      </button>
    </div>
  )
}

const CODE_EXAMPLE = `const items = JSON.parse(steps.fetch.output)
return items.filter((item: { open: boolean }) => item.open).length`

function TextField(props: { label: string; rows: number; value: string; code?: boolean; placeholder?: string; onChange: (value: string) => void }) {
  return (
    <Field label={props.label}>
      <textarea className={props.code ? 'code' : undefined} spellCheck={!props.code} placeholder={props.placeholder} rows={props.rows} value={props.value} onChange={(event) => props.onChange(event.target.value)} />
    </Field>
  )
}

/** Names and values, one pair on each line. */
export function PairsField(props: { label: string; hint: string; separator: string; pairs: Record<string, string>; onChange: (pairs: Record<string, string>) => void }) {
  const { separator } = props
  const split = (line: string) => {
    const at = line.indexOf(separator)
    return at < 0 ? [line, ''] : [line.slice(0, at).trim(), line.slice(at + 1).trim()]
  }
  return (
    <LinesField
      label={props.label}
      hint={props.hint}
      lines={Object.entries(props.pairs).map(([name, value]) => `${name}${separator === '=' ? ' = ' : ': '}${value}`)}
      onChange={(lines) => props.onChange(Object.fromEntries(lines.map(split)) as Record<string, string>)}
    />
  )
}

/** Keeps the text as typed, so that half-written lines are not lost. */
export function LinesField(props: { label: string; hint: string; lines: string[]; onChange: (lines: string[]) => void }) {
  const [text, setText] = useState(() => props.lines.join('\n'))
  return (
    <Field label={props.label} hint={props.hint}>
      <textarea
        rows={3}
        value={text}
        onChange={(event) => {
          setText(event.target.value)
          props.onChange(event.target.value.split('\n').map((line) => line.trim()).filter(Boolean))
        }}
      />
    </Field>
  )
}

function RetryFields({ step, onChange }: { step: Extract<Step, { retries: number }>; onChange: (step: Step) => void }) {
  return (
    <>
      <NumberField label="Extra tries if it fails" value={step.retries} step={1} onChange={(retries) => onChange({ ...step, retries })} />
      {step.retries > 0 && <NumberField label="Seconds between tries" value={step.retryDelaySec} step={1} onChange={(retryDelaySec) => onChange({ ...step, retryDelaySec })} />}
      <p className="hint">
        Up to 5. Every try does the whole step again, so one that posts or sends something can do it twice.
        {step.type === 'agent' && ' The agent starts over with only its prompt, and every try counts towards the limits of the run.'} What you or the bot’s permissions refuse is not tried again.
      </p>
    </>
  )
}

function FailureField({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      Continue even if this fails
    </label>
  )
}
