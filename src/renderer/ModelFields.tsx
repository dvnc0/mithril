import { useEffect, useState } from 'react'
import type { BotConfig } from '../shared/bot.ts'
import { formatCost, type ModelInfo, type ModelRef, type Routing } from '../shared/model.ts'
import type { Provider } from '../shared/provider.ts'
import { call } from './api.ts'
import { ModelPicker } from './ModelPicker.tsx'
import { ErrorNote, Field, useAction } from './ui.tsx'

/** Provider and model, with what is known about the model. */
export function ModelChoice({ value, providers, label = 'Model', onChange }: {
  value: ModelRef; providers: Provider[]; label?: string; onChange: (value: ModelRef) => void
}) {
  return (
    <div className="stack-tight">
      <div className="row">
        <Field label="Provider">
          <select value={value.providerId} onChange={(event) => onChange({ ...value, providerId: event.target.value })}>
            <option value="">Choose…</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
        </Field>
        <div className="field">
          <span className="field-label">{label}</span>
          <ModelPicker label={label} providerId={value.providerId} value={value.modelId} onChange={(modelId) => onChange({ ...value, modelId })} />
        </div>
      </div>
      {value.providerId && value.modelId && <ModelFacts key={`${value.providerId} ${value.modelId}`} model={value} />}
    </div>
  )
}

function ModelFacts({ model }: { model: ModelRef }) {
  const [info, setInfo] = useState<ModelInfo | null>(null)
  const [editing, setEditing] = useState(false)
  const [prices, setPrices] = useState({ input: '', output: '' })
  const { busy, error, run: act } = useAction()
  const load = () => call('models:info', model).then(setInfo, () => setInfo(null))
  useEffect(() => void load(), [])

  const known = info && info.inputPrice !== null && info.outputPrice !== null
  const facts = [
    known ? `${formatCost(info.inputPrice ?? 0)} in, ${formatCost(info.outputPrice ?? 0)} out per million tokens` : 'Price unknown',
    info?.vision === true && 'reads images',
    info?.vision === false && 'cannot read images',
    info?.tools === false && 'cannot use tools',
  ].filter(Boolean)
  const save = () =>
    act(async () => {
      const [input, output] = [Number(prices.input), Number(prices.output)]
      if (!prices.input || !prices.output || !(input >= 0) || !(output >= 0)) throw new Error('Enter both prices')
      await call('models:setPrice', { model, input, output })
      await load()
      setEditing(false)
    })
  return (
    <div className="hint">
      {facts.join(' · ')}{' '}
      <button type="button" className="link" onClick={() => setEditing(!editing)}>
        {editing ? 'Cancel' : 'Set price'}
      </button>
      {editing && (
        <div className="price">
          {(['input', 'output'] as const).map((side) => (
            <input
              key={side}
              aria-label={`${side === 'input' ? 'Input' : 'Output'} price`}
              placeholder={`$ per million ${side} tokens`}
              value={prices[side]}
              onChange={(event) => setPrices({ ...prices, [side]: event.target.value })}
            />
          ))}
          <button type="button" disabled={busy} onClick={() => void save()}>
            Save price
          </button>
        </div>
      )}
      <ErrorNote message={error} />
    </div>
  )
}

const STRATEGIES: Record<Routing['strategy'], string> = {
  single: 'Always use the model above',
  fallback: 'Switch to another model if it fails',
  classifier: 'Let a small model pick the best one for each task',
  images: 'Switch to another model for screenshots',
}

export function RoutingFields({ config, providers, onChange }: { config: BotConfig; providers: Provider[]; onChange: (routing: Routing) => void }) {
  const { routing } = config
  const blank: ModelRef = { providerId: config.model.providerId, modelId: '' }
  const update = (patch: Partial<Routing>) => onChange({ ...routing, ...patch })
  const setOther = (index: number, patch: Partial<Routing['others'][number]>) =>
    update({ others: routing.others.map((other, at) => (at === index ? { ...other, ...patch } : other)) })
  const picks = routing.strategy === 'classifier'
  const limit = routing.strategy === 'images' ? 1 : 5
  return (
    <div className="stack">
      <Field label="More models">
        <select
          value={routing.strategy}
          onChange={(event) => {
            const strategy = event.target.value as Routing['strategy']
            const others = strategy !== 'single' && routing.others.length === 0 ? [{ ...blank, use: '' }] : routing.others
            update({ strategy, others: strategy === 'images' ? others.slice(0, 1) : others, classifier: strategy === 'classifier' ? (routing.classifier ?? blank) : routing.classifier })
          }}
        >
          {Object.entries(STRATEGIES).map(([strategy, label]) => (
            <option key={strategy} value={strategy}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      {picks && (
        <>
          <Field label="What the main model is good for">
            <input value={routing.use} placeholder="Quick, simple tasks" onChange={(event) => update({ use: event.target.value })} />
          </Field>
          <ModelChoice label="Model that picks" providers={providers} value={routing.classifier ?? blank} onChange={(classifier) => update({ classifier })} />
        </>
      )}
      {routing.strategy !== 'single' &&
        routing.others.slice(0, limit).map((other, index) => (
          <div key={index} className="stack-tight other-model">
            <ModelChoice
              label={`Other model ${index + 1}`}
              providers={providers}
              value={{ providerId: other.providerId, modelId: other.modelId }}
              onChange={(model) => setOther(index, model)}
            />
            {picks && (
              <Field label="What it is good for">
                <input value={other.use} placeholder="Hard, multi-step tasks" onChange={(event) => setOther(index, { use: event.target.value })} />
              </Field>
            )}
            {routing.others.length > 1 && (
              <button type="button" className="link" onClick={() => update({ others: routing.others.filter((_, at) => at !== index) })}>
                Remove
              </button>
            )}
          </div>
        ))}
      {routing.strategy !== 'single' && routing.others.length < limit && (
        <div>
          <button type="button" onClick={() => update({ others: [...routing.others, { ...blank, use: '' }] })}>
            Add another model
          </button>
        </div>
      )}
    </div>
  )
}
