import { useState } from 'react'
import type { McpAuth, McpServer } from '../shared/mcp.ts'
import { call } from './api.ts'
import { visibleIn, type Workspace } from '../shared/workspace.ts'
import { SearchCard } from './SearchCard.tsx'
import { ErrorNote, Field, ScopeField, ScopeTag, useAction } from './ui.tsx'

type Props = { servers: McpServer[]; workspace: Workspace; onChanged: () => Promise<void> }

export function ConnectionsView({ servers: all, workspace, onChanged }: Props) {
  const servers = all.filter(({ workspaceId }) => workspaceId === null || workspaceId === workspace.id)
  const used = visibleIn(all, workspace.id)
  const [editing, setEditing] = useState<string | null>(null)
  const server = servers.find(({ id }) => id === editing) ?? null
  return (
    <>
      <header className="page-head">
        <h1>Connections</h1>
        {editing === null && <button onClick={() => setEditing('new')}>Add connection</button>}
      </header>
      {editing !== null ? (
        <ConnectionForm key={editing} server={server} workspace={workspace} onSaved={setEditing} onClose={() => setEditing(null)} onChanged={onChanged} />
      ) : servers.length === 0 ? (
        <p className="empty">Connect MCP servers to give bots tools such as issue trackers, documents, or calendars. Keys and sign-ins stay in Mithril and never reach a bot.</p>
      ) : (
        <ul className="list">
          {servers.map((item) => (
            <li key={item.id}>
              <button onClick={() => setEditing(item.id)}>
                <strong>{item.name}</strong>
                <span className="clip hint">{item.url}</span>
                <ScopeTag item={item} isUsed={used.includes(item)} workspace={workspace} />
                <span className={item.tools.length > 0 ? 'hint' : 'warn'}>{stateOf(item)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {editing === null && <SearchCard />}
    </>
  )
}

const stateOf = ({ auth, signedIn, tools }: McpServer) =>
  auth.type === 'oauth' && !signedIn ? 'Not signed in' : tools.length === 0 ? 'No tools loaded' : `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`

const AUTHS: Record<McpAuth['type'], string> = { none: 'No sign-in', key: 'API key', oauth: 'Sign in with your browser (OAuth or SSO)' }
const BLANK: Record<McpAuth['type'], McpAuth> = {
  none: { type: 'none' }, key: { type: 'key', header: 'Authorization' }, oauth: { type: 'oauth', clientId: '', scope: '' },
}

function ConnectionForm({ server, workspace, onSaved, onClose, onChanged }: { server: McpServer | null; workspace: Workspace; onSaved: (id: string) => void; onClose: () => void; onChanged: () => Promise<void> }) {
  const [name, setName] = useState(server?.name ?? '')
  const [url, setUrl] = useState(server?.url ?? '')
  const [auth, setAuth] = useState<McpAuth>(server?.auth ?? BLANK.none)
  const [secret, setSecret] = useState('')
  const [workspaceId, setWorkspaceId] = useState(server ? server.workspaceId : workspace.id)
  const { busy, error, run: act } = useAction()
  const [signingIn, setSigningIn] = useState(false)
  const changed = !server || workspaceId !== server.workspaceId || url !== server.url || JSON.stringify(auth) !== JSON.stringify(server.auth) || secret !== ''

  const connect = () =>
    act(async () => {
      let current = server
      if (changed) {
        current = await call('mcp:save', { ...(server && { id: server.id }), name, workspaceId, url, auth, ...(secret && { secret }) })
        setSecret('')
        await onChanged()
      }
      if (!current) return
      try {
        setSigningIn(current.auth.type === 'oauth' && !current.signedIn)
        await call(current.auth.type === 'oauth' && !current.signedIn ? 'mcp:signIn' : 'mcp:loadTools', current.id)
      } finally {
        setSigningIn(false)
        await onChanged()
        // Only now, because it starts the form afresh and would drop an error message.
        if (server) onSaved(server.id)
      }
      onSaved(current.id)
    })
  const needsSignIn = auth.type === 'oauth' && (changed || !server?.signedIn)
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault()
        void connect()
      }}
    >
      <Field label="Name" hint="Short, since it becomes part of each tool’s name">
        <input placeholder="github" value={name} disabled={server !== null} onChange={(event) => setName(event.target.value)} />
      </Field>
      <ScopeField value={workspaceId} workspace={workspace} onChange={setWorkspaceId} />
      <Field label="Address">
        <input placeholder="https://example.com/mcp" value={url} onChange={(event) => setUrl(event.target.value)} />
      </Field>
      <Field label="How to sign in">
        <select value={auth.type} onChange={(event) => setAuth(BLANK[event.target.value as McpAuth['type']])}>
          {Object.entries(AUTHS).map(([type, label]) => (
            <option key={type} value={type}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      {auth.type === 'key' && (
        <div className="row">
          <Field label="API key" hint={server?.hasSecret ? 'Leave blank to keep the stored key.' : 'Encrypted with your system keyring.'}>
            <input type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} />
          </Field>
          <Field label="Header" hint="With Authorization, “Bearer” is added for you.">
            <input value={auth.header} onChange={(event) => setAuth({ ...auth, header: event.target.value })} />
          </Field>
        </div>
      )}
      {auth.type === 'oauth' && (
        <details open={auth.clientId !== ''}>
          <summary>The server asks for a client ID</summary>
          <div className="stack">
            <p className="hint">
              Most servers need none of this. If yours does, register an app with it using the redirect address <code>http://127.0.0.1:33418/callback</code>.
            </p>
            <Field label="Client ID">
              <input value={auth.clientId} onChange={(event) => setAuth({ ...auth, clientId: event.target.value })} />
            </Field>
            <Field label="Client secret" hint={server?.hasSecret ? 'Leave blank to keep the stored one.' : 'Only if you were given one'}>
              <input type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} />
            </Field>
            <Field label="Scopes" hint="Only if the server’s instructions name them">
              <input value={auth.scope} onChange={(event) => setAuth({ ...auth, scope: event.target.value })} />
            </Field>
          </div>
        </details>
      )}
      <ErrorNote message={error} />
      {signingIn && <p role="status">Finish signing in with your browser, then come back here.</p>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          {busy ? 'Connecting…' : needsSignIn ? 'Save and sign in' : changed ? 'Save and connect' : 'Reload tools'}
        </button>
        <button type="button" onClick={onClose}>
          {server ? 'Done' : 'Cancel'}
        </button>
        {server && <span className="spacer" />}
        {server?.signedIn && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await call('mcp:signOut', server.id)
                await onChanged()
              })
            }
          >
            Sign out
          </button>
        )}
        {server && (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (!confirm(`Delete ${server.name}, with its stored key or sign-in?`)) return
              void act(async () => {
                await call('mcp:delete', server.id)
                await onChanged()
                onClose()
              })
            }}
          >
            Delete
          </button>
        )}
      </div>
      {server && server.tools.length > 0 && (
        <section className="card" aria-label="Tools">
          <h2>{server.tools.length} tools</h2>
          <p className="hint">Bots can use only these. If the server adds more, reload the tools to see them first.</p>
          <ul className="tools">
            {server.tools.map((tool) => (
              <li key={tool.name}>
                <code>{tool.name}</code>
                <span className="hint">{tool.description.split('\n')[0]?.slice(0, 200)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </form>
  )
}
