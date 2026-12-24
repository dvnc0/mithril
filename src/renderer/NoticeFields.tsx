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
  const [found, setFound] = useState<string | null>(null)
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
    setFound(null)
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
                change(type === 'tool' || type === 'web' ? { on: settings?.on ?? ['needs', 'failed'], via: START[type], answers: null } : null)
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
              <Field
                label="Let me answer from there"
                hint={settings.answers ? undefined : 'Mithril looks for your answers while a bot waits. Anyone who can write there could then approve what a bot asks for.'}
              >
                <select
                  value={settings.answers?.type ?? 'off'}
                  onChange={(event) => {
                    const type = event.target.value
                    const connection = settings.via.type === 'tool' ? settings.via.connection : ''
                    change({ ...settings, answers: type === 'tool' ? { type, connection, tool: '', input: {} } : type === 'web' ? { type, method: 'GET', url: '', headers: {}, body: '' } : null })
                  }}
                >
                  <option value="off">No, only in Mithril</option>
                  <option value="tool">Yes, read them with a connection</option>
                  <option value="web">Yes, read them with a web request</option>
                </select>
              </Field>
              {settings.answers && (
                <div className="nested stack" role="group" aria-label="Where to read answers">
                  <p className="warn">Anyone who can write there can approve what a bot asks for, so use a private place that no bot can reach.</p>
                  <p className="hint">
                    Each request comes with a code that works once, for a day. Write <strong>yes CODE</strong> or <strong>no CODE</strong>. For a question, write <strong>answer CODE</strong> and your words.
                    Mithril looks about every 20 seconds, so choose a tool that only reads, such as one that lists the latest messages of a channel. Replies in threads may not be in that list.
                  </p>
                  <ViaFields key={settings.answers.type} reading like={settings.via} via={settings.answers} servers={servers} onChange={(answers) => change({ ...settings, answers })} />
                </div>
              )}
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
            {saved?.answers && (
              <button type="button" disabled={busy || changed} onClick={() => void act(async () => setFound(await call('notices:read', workspaceId)))}>
                Read answers now
              </button>
            )}
            <span role="status" className="hint">{note}</span>
          </div>
          {found !== null && (
            <div>
              <p className="hint">This is the start of what Mithril finds there. Your latest messages should be in it.</p>
              <pre className="diff" aria-label="Found">{found || '(nothing)'}</pre>
            </div>
          )}
        </div>
      </fieldset>
    </form>
  )
}

type ViaProps = {
  via: NoticeVia
  servers: McpServer[]
  /** Looks for answers instead of sending a message. */
  reading?: boolean
  /** How messages are sent, to start from the same channel. */
  like?: NoticeVia
  onChange: (via: NoticeVia) => void
}

function ViaFields({ via, servers, reading = false, like, onChange }: ViaProps) {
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
          <Field
            label="Address"
            hint={reading ? 'For ntfy, add /json?poll=1&since=2h to the address of your topic.' : 'If part of it is private, as with Slack and Discord webhooks, save that part as a secret and write {{secrets.NAME}}.'}
          >
            <input value={via.url} placeholder={reading ? 'https://ntfy.sh/my-private-topic/json?poll=1&since=2h' : 'https://ntfy.sh/my-private-topic'} onChange={(event) => onChange({ ...via, url: event.target.value })} />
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
  return <ToolFields via={via} servers={servers} start={(tool) => (reading ? sameInput(tool, like) : firstInput(tool))} onChange={onChange} />
}

type ToolVia = Extract<NoticeVia, { type: 'tool' }>
type ToolProps = {
  via: ToolVia
  servers: McpServer[]
  /** What to fill in when a tool is chosen. */
  start?: (tool: McpTool) => Record<string, string>
  onChange: (via: ToolVia) => void
}

/** Chooses a tool of a connection and what to give it. */
export function ToolFields({ via: { type, connection, tool: toolName, input }, servers, start, onChange }: ToolProps) {
  const via = { type, connection, tool: toolName, input }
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
              onChange({ ...via, tool: event.target.value, input: chosen && start ? start(chosen) : {} })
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

/** Takes over what does not depend on the message, such as the channel. */
function sameInput(tool: McpTool, like: NoticeVia | undefined): Record<string, string> {
  const names = inputFields(tool).map(({ name }) => name)
  return Object.fromEntries(Object.entries(like?.type === 'tool' ? like.input : {}).filter(([name, value]) => names.includes(name) && !value.includes('{{')))
}

/** Guesses where the message goes, so that often only the channel is left to fill in. */
function firstInput(tool: McpTool): Record<string, string> {
  const fields = inputFields(tool).filter(({ type }) => type === 'string' || type === 'any')
  const field = ['text', 'message', 'body', 'content', 'markdown'].map((word) => fields.find(({ name }) => name.toLowerCase().includes(word))).find(Boolean)
  return field ? { [field.name]: '{{message}}' } : {}
}
