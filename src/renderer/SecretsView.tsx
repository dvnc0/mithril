import { useState } from 'react'
import type { Secret } from '../shared/secret.ts'
import { call } from './api.ts'
import { visibleIn, type Workspace } from '../shared/workspace.ts'
import { ErrorNote, Field, ScopeField, ScopeTag, useAction } from './ui.tsx'

export function SecretsView({ secrets: all, workspace, onChanged }: { secrets: Secret[]; workspace: Workspace; onChanged: () => Promise<void> }) {
  const secrets = all.filter(({ workspaceId }) => workspaceId === null || workspaceId === workspace.id)
  const used = visibleIn(all, workspace.id)
  const [editing, setEditing] = useState<Secret | 'new' | null>(null)
  return (
    <>
      <header className="page-head">
        <h1>Secrets</h1>
        {editing === null && <button onClick={() => setEditing('new')}>Add secret</button>}
      </header>
      {editing !== null ? (
        <SecretForm secret={editing === 'new' ? null : editing} workspace={workspace} onClose={() => setEditing(null)} onChanged={onChanged} />
      ) : secrets.length === 0 ? (
        <p className="empty">Bots can use a secret without ever seeing it. The real value is added to requests on their way out, only for the sites you choose.</p>
      ) : (
        <ul className="list">
          {secrets.map((secret) => (
            <li key={secret.id}>
              <button onClick={() => setEditing(secret)}>
                <strong>{secret.name}</strong>
                <span className="clip">{secret.hosts.join(', ')}</span>
                <ScopeTag item={secret} isUsed={used.includes(secret)} workspace={workspace} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function SecretForm({ secret, workspace, onClose, onChanged }: { secret: Secret | null; workspace: Workspace; onClose: () => void; onChanged: () => Promise<void> }) {
  const [name, setName] = useState(secret?.name ?? '')
  const [hosts, setHosts] = useState(secret?.hosts.join('\n') ?? '')
  const [value, setValue] = useState('')
  const [workspaceId, setWorkspaceId] = useState(secret ? secret.workspaceId : workspace.id)
  const { busy, error, run: act } = useAction()
  const finish = async (work: Promise<unknown>) => {
    await work
    await onChanged()
    onClose()
  }
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault()
        const input = { ...(secret && { id: secret.id }), name, workspaceId, hosts: hosts.split(/[\s,]+/).filter(Boolean), ...(value && { value }) }
        void act(() => finish(call('secrets:save', input)))
      }}
    >
      <Field label="Name" hint="Bots refer to it by this name, as an environment variable">
        <input placeholder="GITHUB_TOKEN" value={name} disabled={secret !== null} onChange={(event) => setName(event.target.value)} />
      </Field>
      <ScopeField value={workspaceId} workspace={workspace} onChange={setWorkspaceId} />
      <Field label="Sites that may receive it" hint="One per line, like api.github.com. It is never sent anywhere else.">
        <textarea rows={3} value={hosts} onChange={(event) => setHosts(event.target.value)} />
      </Field>
      <Field label="Value" hint={secret ? 'Leave blank to keep the stored value.' : 'Encrypted with your system keyring.'}>
        <input type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} />
      </Field>
      <ErrorNote message={error} />
      <div className="actions">
        <button className="primary" disabled={busy}>
          Save secret
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        {secret && (
          <>
            <span className="spacer" />
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => {
                if (confirm(`Delete ${secret.name}? Its value cannot be recovered.`)) void act(() => finish(call('secrets:delete', secret.id)))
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
