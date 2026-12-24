import { useEffect, useState } from 'react'
import { inputFields, type McpServer, type McpTool } from '../shared/mcp.ts'
import { NOTICE_KINDS, type NoticeKind, type NoticeSettings, type NoticeVia } from '../shared/notice.ts'
import { call } from './api.ts'
import { PairsField } from './StepFields.tsx'
import { ErrorNote, Field, useAction } from './ui.tsx'

const KINDS = Object.keys(NOTICE_KINDS) as NoticeKind[]
const START: Record<NoticeVia['type'], NoticeVia> = {
  tool: { type: 'tool', connection: '', tool: '', input: {} },
  web: { type: 'web', method: 'POST', url: '', headers: {}, body: '{{message}}' },
}

/** How a workspace reaches the user away from this computer. */
export function NoticeFields({ workspaceId, servers }: { workspaceId: string; servers: McpServer[] }) {
  const [saved, setSaved] = useState<NoticeSettings | null>(null)
  const [settings, setSettings] = useState<NoticeSettings | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [note, setNote] = useState('')
  const { busy, error, run: act } = useAction()
  useEffect(
    () =>
      void act(async () => {
        const found = await call('notices:get', workspaceId)
        setSaved(found)
        setSettings(found)
        setLoaded(true)
      }),
    [],
  )
  const change = (next: NoticeSettings | null) => {
    setNote('')
    setSettings(next)
  }
  const changed = JSON.stringify(settings) !== JSON.stringify(saved)
  if (!loaded) return <ErrorNote message={error} />
  return (
    <form
      className="form"
      aria-label="Notifications"
      onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          const next = await call('notices:save', { workspaceId, settings })
          setSaved(next)
          setSettings(next)
          setNote('Saved')
        })
      }}
    >
      <fieldset className="card">
        <legend>Notifications away from this computer</legend>
        <div className="stack">
          <Field label="Send through" hint="What a bot asks for, its answers and its errors are sent there, so choose a place only you can read.">
            <select
              value={settings?.via.type ?? 'off'}
              onChange={(event) => {
                const type = event.target.value
                change(type === 'tool' || type === 'web' ? { on: settings?.on ?? ['needs', 'failed'], via: START[type] } : null)
              }}
            >
              <option value="off">Off</option>
              <option value="tool">A connection, such as Slack</option>
              <option value="web">A web request, such as ntfy or a webhook</option>
            </select>
          </Field>
          {settings && (
            <>
              <div role="group" aria-label="Tell me when">
                <span className="field-label">Tell me when</span>
                {KINDS.map((kind) => (
                  <label key={kind} className="check">
                    <input
                      type="checkbox"
                      checked={settings.on.includes(kind)}
                      onChange={(event) => change({ ...settings, on: KINDS.filter((other) => (other === kind ? event.target.checked : settings.on.includes(other))) })}
                    />
                    {NOTICE_KINDS[kind]}
                  </label>
                ))}
              </div>
              <ViaFields key={settings.via.type} via={settings.via} servers={servers} onChange={(via) => change({ ...settings, via })} />
              <p className="hint">
                <code>{'{{message}}'}</code> stands for the whole text. <code>{'{{title}}'}</code>, <code>{'{{details}}'}</code>, <code>{'{{bot}}'}</code> and <code>{'{{workspace}}'}</code> give parts of it.
              </p>
            </>
          )}
          <ErrorNote message={error} />
          <div className="actions">
            <button className="primary" disabled={busy || !changed}>
              Save notifications
            </button>
            {saved && (
              <button
                type="button"
                disabled={busy || changed}
                onClick={() =>
                  void act(async () => {
                    setNote('')
                    await call('notices:test', workspaceId)
                    setNote('Test sent')
                  })
                }
              >
                Send a test
              </button>
            )}
            <span role="status" className="hint">{note}</span>
          </div>
        </div>
      </fieldset>
    </form>
  )
}

function ViaFields({ via, servers, onChange }: { via: NoticeVia; servers: McpServer[]; onChange: (via: NoticeVia) => void }) {
  if (via.type === 'web') {
    return (
      <>
        <div className="row">
          <Field label="Method">
            <select value={via.method} onChange={(event) => onChange({ ...via, method: event.target.value as typeof via.method })}>
              {['POST', 'PUT', 'GET'].map((method) => (
                <option key={method}>{method}</option>
              ))}
            </select>
          </Field>
          <Field label="Address" hint="If part of it is private, as with Slack and Discord webhooks, save that part as a secret and write {{secrets.NAME}}.">
            <input value={via.url} placeholder="https://ntfy.sh/my-private-topic" onChange={(event) => onChange({ ...via, url: event.target.value })} />
          </Field>
        </div>
        <PairsField label="Headers" hint="One per line, like Authorization: Bearer {{secrets.NTFY_TOKEN}}" separator=":" pairs={via.headers} onChange={(headers) => onChange({ ...via, headers })} />
        {via.method !== 'GET' && (
          <Field label="Body" hint={'For JSON, put placeholders in quotes, like {"text": "{{message}}"}'}>
            <textarea rows={3} value={via.body} onChange={(event) => onChange({ ...via, body: event.target.value })} />
          </Field>
        )}
      </>
    )
  }
  const server = servers.find(({ name }) => name === via.connection)
  const tool = server?.tools.find(({ name }) => name === via.tool)
  return (
    <>
      {servers.length === 0 && <p className="warn">Add a connection on the Connections page first.</p>}
      <div className="row">
        <Field label="Connection">
          <select value={via.connection} onChange={(event) => onChange({ ...via, connection: event.target.value, tool: '', input: {} })}>
            <option value="">Choose…</option>
            {via.connection && !server && <option value={via.connection}>{via.connection} (missing)</option>}
            {servers.map(({ id, name }) => (
              <option key={id}>{name}</option>
            ))}
          </select>
        </Field>
        <Field label="Tool" hint={tool?.description.split('\n')[0]?.slice(0, 300)}>
          <select
            value={via.tool}
            onChange={(event) => {
              const chosen = server?.tools.find(({ name }) => name === event.target.value)
              onChange({ ...via, tool: event.target.value, input: chosen ? firstInput(chosen) : {} })
            }}
          >
            <option value="">Choose…</option>
            {via.tool && !tool && <option value={via.tool}>{via.tool} (missing)</option>}
            {server?.tools.map(({ name }) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </Field>
      </div>
      {tool &&
        inputFields(tool).map(({ name, type, required, about }) => (
          <Field key={`${via.tool} ${name}`} label={`${name}${required ? '' : ' (optional)'}`} hint={[about, type !== 'string' && type !== 'any' && `Type: ${type}`].filter(Boolean).join(' ')}>
            <textarea
              rows={1}
              value={via.input[name] ?? ''}
              onChange={(event) => {
                const others = Object.entries(via.input).filter(([other]) => other !== name)
                onChange({ ...via, input: Object.fromEntries([...others, ...(event.target.value ? [[name, event.target.value]] : [])]) as Record<string, string> })
              }}
            />
          </Field>
        ))}
    </>
  )
}

/** Guesses where the message goes, so that often only the channel is left to fill in. */
function firstInput(tool: McpTool): Record<string, string> {
  const fields = inputFields(tool).filter(({ type }) => type === 'string' || type === 'any')
  const field = ['text', 'message', 'body', 'content', 'markdown'].map((word) => fields.find(({ name }) => name.toLowerCase().includes(word))).find(Boolean)
  return field ? { [field.name]: '{{message}}' } : {}
}
