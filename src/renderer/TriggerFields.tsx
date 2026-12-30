import { useState } from 'react'
import type { Bot, BotConfig } from '../shared/bot.ts'
import type { McpServer } from '../shared/mcp.ts'
import type { Trigger } from '../shared/trigger.ts'
import { call } from './api.ts'
import { ToolFields } from './NoticeFields.tsx'
import { RetriesField } from './ScheduleFields.tsx'
import { PairsField } from './StepFields.tsx'
import { ErrorNote, Field, NumberField, useAction } from './ui.tsx'

type Props = { config: BotConfig; servers: McpServer[]; saved: Bot | null; onChange: (trigger: Trigger | null) => void }

export function TriggerFields({ config, servers, saved, onChange }: Props) {
  const { trigger } = config
  const [found, setFound] = useState<string | null>(null)
  const { busy, error, run: act } = useAction()
  const change = (next: Trigger | null) => {
    setFound(null)
    onChange(next)
  }
  const isSaved = saved !== null && JSON.stringify(saved.config.trigger) === JSON.stringify(trigger)
  const allowed = servers.flatMap((server) => {
    const connection = config.connections.find((other) => other.server === server.name)
    return connection ? [{ ...server, tools: server.tools.filter(({ name }) => !connection.tools || connection.tools.includes(name)) }] : []
  })
  return (
    <div className="stack">
      <Field label="Start when there is news" hint="Each new thing starts one run. What is already there does not count. Mithril has to be running, but notices what came while it was closed.">
        <select
          value={trigger?.type ?? 'off'}
          onChange={(event) => {
            const { task = '', retries = 0 } = trigger ?? {}
            const type = event.target.value
            if (type === 'folder') change({ type, folder: '', match: '*', task, retries })
            else if (type === 'tool') change({ type, connection: '', tool: '', input: {}, minutes: 5, each: null, task, retries })
            else change(type === 'web' ? { type, url: '', headers: {}, minutes: 5, each: null, task, retries } : null)
          }}
        >
          <option value="off">Off</option>
          <option value="folder">A file arrives in a folder</option>
          <option value="tool">A connection has something new</option>
          <option value="web">A web address has something new</option>
        </select>
      </Field>
      {trigger?.type === 'folder' && (
        <>
          <div className="actions">
            <code className="path">{trigger.folder || 'No folder'}</code>
            <button type="button" disabled={busy} onClick={() => void act(async () => change({ ...trigger, folder: (await call('workspaces:chooseFolder')) ?? trigger.folder }))}>
              Choose folder
            </button>
          </div>
          <Field label="Only files like" hint="* stands for any text, so *.pdf means every PDF. The bot gets a copy, and cannot change the folder.">
            <input value={trigger.match} onChange={(event) => change({ ...trigger, match: event.target.value })} />
          </Field>
        </>
      )}
      {trigger?.type === 'tool' && (
        <>
          <p className="hint">Mithril calls this tool by itself and does not ask first, so choose one that only reads. The bot needs the connection under Connections above.</p>
          <ToolFields via={trigger} servers={allowed} onChange={(via) => change({ ...trigger, ...via })} />
        </>
      )}
      {trigger?.type === 'web' && (
        <>
          <Field label="Address to check" hint="For a private site, choose a secret under Access and use it in a header.">
            <input value={trigger.url} placeholder="https://api.github.com/repos/me/project/issues" onChange={(event) => change({ ...trigger, url: event.target.value })} />
          </Field>
          <PairsField label="Headers" hint="One per line, like Authorization: Bearer {{secrets.GITHUB_TOKEN}}" separator=":" pairs={trigger.headers} onChange={(headers) => change({ ...trigger, headers })} />
        </>
      )}
      {trigger && trigger.type !== 'folder' && (
        <>
          <div className="row">
            <NumberField label="Minutes between checks" value={trigger.minutes} step={1} onChange={(minutes) => change({ ...trigger, minutes })} />
            <Field label="Start a run">
              <select value={trigger.each ? 'each' : 'change'} onChange={(event) => change({ ...trigger, each: event.target.value === 'each' ? { list: '', id: 'id' } : null })}>
                <option value="change">Whenever the answer changes</option>
                <option value="each">For each new entry of a list</option>
              </select>
            </Field>
          </div>
          {trigger.each && (
            <div className="row">
              <Field label="Where the list is" hint="In JSON, like data.items. Blank if the whole answer is the list.">
                <input value={trigger.each.list} onChange={(event) => change({ ...trigger, each: { list: event.target.value, id: trigger.each?.id ?? 'id' } })} />
              </Field>
              <Field label="What tells entries apart" hint="A field that never changes, like id">
                <input value={trigger.each.id} onChange={(event) => change({ ...trigger, each: { list: trigger.each?.list ?? '', id: event.target.value } })} />
              </Field>
            </div>
          )}
        </>
      )}
      {trigger && (
        <>
          <Field
            label={config.kind === 'workflow' ? 'Input for triggered runs' : 'Task for triggered runs'}
            hint={`{{new}} stands for ${trigger.type === 'folder' ? 'the path of the file on the bot’s computer' : 'what is new'}. ${config.kind === 'workflow' ? 'Blank gives the workflow just that.' : 'Without it, that is added at the end.'}`}
          >
            <textarea rows={3} value={trigger.task} onChange={(event) => change({ ...trigger, task: event.target.value })} />
          </Field>
          <RetriesField retries={trigger.retries} onChange={(retries) => change({ ...trigger, retries })} />
          {trigger.type !== 'folder' && <p className="hint">If the bot changes what it watches, it can start itself again and again. A cost limit helps keep that in check.</p>}
          <div className="actions">
            <button type="button" disabled={busy || !isSaved} onClick={() => void act(async () => setFound(await call('triggers:look', saved?.id ?? '')))}>
              Check now
            </button>
            <span className="hint">{isSaved ? 'Shows what is there, without starting the bot' : 'Save first to check it'}</span>
          </div>
          {found !== null && <pre className="diff" aria-label="Found">{found}</pre>}
        </>
      )}
      <ErrorNote message={error} />
    </div>
  )
}
