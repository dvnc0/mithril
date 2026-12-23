import { useState } from 'react'
import { type Step, type Workflow } from '../shared/workflow.ts'
import type { Provider } from '../shared/provider.ts'
import { ModelChoice } from './ModelFields.tsx'
import { STEP_LABELS, tryRename } from './steps.ts'
import { ErrorNote, Field, NumberField } from './ui.tsx'

type Props = {
  step: Step
  workflow: Workflow
  secrets: string[]
  botNames: string[]
  providers: Provider[]
  onChange: (step: Step) => void
  onRenamed: (workflow: Workflow, id: string) => void
  onDelete: () => void
}

const OUTPUTS: Partial<Record<Step['type'], string[]>> = { shell: ['output', 'exitCode'], http: ['output', 'status'] }

export function StepFields({ step, workflow, secrets, botNames, providers, onChange, onRenamed, onDelete }: Props) {
  const [name, setName] = useState(step.id)
  const [error, setError] = useState<string | null>(null)
  const rename = () => {
    const result = tryRename(workflow, step.id, name)
    setError(typeof result === 'string' ? result : null)
    if (typeof result !== 'string' && name !== step.id) onRenamed(result, name)
  }
  const plain = step.type === 'condition' || step.type === 'loop'
  const values = [
    'task',
    ...workflow.steps.filter(({ id }) => id !== step.id).flatMap(({ id, type }) => (OUTPUTS[type] ?? ['output']).map((value) => `${id}.${value}`)),
    ...(plain ? [] : secrets.map((secret) => `secrets.${secret}`)),
  ]
  return (
    <>
      <div className="run-bar">
        <h2>{STEP_LABELS[step.type].name}</h2>
        <button type="button" className="danger" onClick={onDelete}>
          Delete step
        </button>
      </div>
      <Field label="Step name">
        <input value={name} onChange={(event) => setName(event.target.value)} onBlur={rename} onKeyDown={(event) => event.key === 'Enter' && rename()} />
      </Field>
      <ErrorNote message={error} />
      <Details step={step} botNames={botNames} providers={providers} onChange={onChange} />
      <p className="hint">
        {plain ? 'Values you can test: ' : 'Values you can use: '}
        {values.map((value) => (
          <span key={value}>
            <code>{plain ? value : `{{${value}}}`}</code>{' '}
          </span>
        ))}
        {step.type === 'shell' && 'Put double quotes around values.'}
        {plain && 'Compare with ==, !=, <, >, contains, and, or, not.'}
      </p>
    </>
  )
}

function Details({ step, botNames, providers, onChange }: Pick<Props, 'step' | 'botNames' | 'providers' | 'onChange'>) {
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
                const { id, type, prompt, position } = step
                onChange({ id, type, prompt, ...(position && { position }), ...(event.target.checked && { model: { providerId: providers[0]?.id ?? '', modelId: '' } }) })
              }}
            />
            Use a different model for this step
          </label>
          {step.model && <ModelChoice label="Step model" providers={providers} value={step.model} onChange={(model) => onChange({ ...step, model })} />}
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
          <LinesField
            label="Headers"
            hint="One per line, like Accept: application/json"
            lines={Object.entries(step.headers).map(([header, value]) => `${header}: ${value}`)}
            onChange={(lines) => {
              const pairs = lines.map((line) => [line.split(':')[0]?.trim() ?? '', line.split(':').slice(1).join(':').trim()])
              onChange({ ...step, headers: Object.fromEntries(pairs) as Record<string, string> })
            }}
          />
          {step.method !== 'GET' && <TextField label="Body" rows={5} value={step.body} onChange={(body) => onChange({ ...step, body })} />}
          <FailureField checked={step.allowFailure} onChange={(allowFailure) => onChange({ ...step, allowFailure })} />
        </>
      )
    case 'condition':
      return <TextField label="Condition" rows={3} value={step.if} onChange={(value) => onChange({ ...step, if: value })} />
    case 'loop':
      return (
        <>
          <TextField label="Repeat until" rows={3} value={step.until} onChange={(value) => onChange({ ...step, until: value })} />
          <NumberField label="At most this many times" value={step.maxTimes} step={1} onChange={(maxTimes) => onChange({ ...step, maxTimes })} />
        </>
      )
    case 'approval':
      return <TextField label="Question for you" rows={4} value={step.message} onChange={(message) => onChange({ ...step, message })} />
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
      return <TextField label="Question for you" rows={4} value={step.question} onChange={(question) => onChange({ ...step, question })} />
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

function TextField(props: { label: string; rows: number; value: string; onChange: (value: string) => void }) {
  return (
    <Field label={props.label}>
      <textarea rows={props.rows} value={props.value} onChange={(event) => props.onChange(event.target.value)} />
    </Field>
  )
}

/** Keeps the text as typed, so that half-written lines are not lost. */
function LinesField(props: { label: string; hint: string; lines: string[]; onChange: (lines: string[]) => void }) {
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

function FailureField({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      Continue even if this fails
    </label>
  )
}
