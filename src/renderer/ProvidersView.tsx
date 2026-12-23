import { useState } from 'react'
import { PROVIDER_PRESETS, type Provider, type ProviderInput } from '../shared/provider.ts'
import { call } from './api.ts'
import { ErrorNote, Field, useAction } from './ui.tsx'

export function ProvidersView({ providers, onChanged }: { providers: Provider[]; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState<Provider | 'new' | null>(providers.length === 0 ? 'new' : null)
  return (
    <>
      <header className="page-head">
        <h1>Providers</h1>
        {editing === null && <button onClick={() => setEditing('new')}>Add provider</button>}
      </header>
      {editing !== null ? (
        <ProviderForm
          provider={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onChanged={onChanged}
        />
      ) : (
        <ul className="list">
          {providers.map((provider) => (
            <li key={provider.id}>
              <button onClick={() => setEditing(provider)}>
                <strong>{provider.name}</strong>
                <span className="clip">{provider.baseUrl}</span>
                <span className="hint">{provider.hasKey ? 'Key stored' : 'No key'}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function ProviderForm(props: { provider: Provider | null; onClose: () => void; onChanged: () => Promise<void> }) {
  const { provider, onClose, onChanged } = props
  const [name, setName] = useState(provider?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? '')
  const [api, setApi] = useState<ProviderInput['api']>(provider?.api ?? 'chat')
  const [apiKey, setApiKey] = useState('')
  const { busy, error, run: act } = useAction()

  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          await call('providers:save', { ...(provider && { id: provider.id }), name, baseUrl, api, ...(apiKey && { apiKey }) })
          await onChanged()
          onClose()
        })
      }}
    >
      {!provider && (
        <div className="presets" role="group" aria-label="Presets">
          {PROVIDER_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                setName(preset.label)
                setBaseUrl(preset.baseUrl)
              }}
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}
      <Field label="Name">
        <input value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field label="Base URL" hint="Any endpoint that speaks the OpenAI API">
        <input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
      </Field>
      <Field label="API">
        <select value={api} onChange={(event) => setApi(event.target.value === 'responses' ? 'responses' : 'chat')}>
          <option value="chat">Chat Completions (most providers)</option>
          <option value="responses">Responses</option>
        </select>
      </Field>
      <Field
        label="API key"
        hint={provider?.hasKey ? 'A key is stored. Leave blank to keep it.' : 'Encrypted with your system keyring. Leave blank if none is needed.'}
      >
        <input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
      </Field>
      <ErrorNote message={error} />
      <div className="actions">
        <button className="primary" disabled={busy}>
          Save provider
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        {provider && (
          <>
            <span className="spacer" />
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => {
                if (confirm(`Delete ${provider.name} and its stored key?`)) {
                  void act(async () => {
                    await call('providers:delete', provider.id)
                    await onChanged()
                    onClose()
                  })
                }
              }}
            >
              Delete
            </button>
          </>
        )}
      </div>
    </form>
  )
}
