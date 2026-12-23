import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AuditRecord } from '../shared/events.ts'
import { errorMessage } from '../shared/errors.ts'
import { call } from './api.ts'
import { describeCall, describeSubject } from './describe.ts'
import { STEP_LABELS } from './steps.ts'
import type { StepType } from '../shared/workflow.ts'
import { formatDuration, formatSize, OpenRun, StatusBadge } from './ui.tsx'

export type LiveText = { text: string; output: Record<string, string> }
export const NO_LIVE_TEXT: LiveText = { text: '', output: {} }

export function Timeline({ records, live }: { records: AuditRecord[]; live: LiveText }) {
  const end = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)

  useEffect(() => {
    if (pinned.current) end.current?.scrollIntoView({ block: 'end' })
  }, [records, live])

  return (
    <div
      className="timeline"
      onScroll={({ currentTarget: el }) => {
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
      }}
    >
      {groupNetwork(records).map((group) => {
        const [first] = group
        if (!first) return null
        if (group.length === 1) return <Entry key={first.seq} record={first} records={records} live={live} />
        const blocked = group.filter(({ event }) => event.type === 'network.request' && !event.allowed).length
        return (
          <details key={first.seq} className="entry note">
            <summary>
              {group.length} network requests{blocked > 0 && `, ${blocked} blocked`}
            </summary>
            {group.map((record) => (
              <Entry key={record.seq} record={record} records={records} live={live} />
            ))}
          </details>
        )
      })}
      {live.text && <div className="entry prose">{live.text}</div>}
      <div ref={end} />
    </div>
  )
}

/** Puts runs of network requests together, since one web page can make dozens. */
function groupNetwork(records: AuditRecord[]): AuditRecord[][] {
  const groups: AuditRecord[][] = []
  for (const record of records) {
    if (record.event.type === 'model.call' || record.event.type === 'approval.requested') continue
    const last = groups.at(-1)
    if (record.event.type === 'network.request' && last?.[0]?.event.type === 'network.request') last.push(record)
    else groups.push([record])
  }
  return groups
}

function Screenshot({ hash }: { hash: string }) {
  const [source, setSource] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let url: string | null = null
    let current = true
    call('blobs:image', hash).then(
      (data) => {
        if (!current) return
        url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'image/jpeg' }))
        setSource(url)
      },
      (failure: unknown) => setError(errorMessage(failure)),
    )
    return () => {
      current = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [hash])
  if (error) return <p className="error">The screenshot could not be loaded: {error}</p>
  return source ? <img className="shot" src={source} alt="The bot’s screen after this step" /> : null
}

function Artifact({ runId, name, hash, size }: { runId: string; name: string; hash: string; size: number }) {
  const [message, setMessage] = useState<string | null>(null)
  const save = () =>
    call('artifacts:save', { runId, hash }).then(
      (saved) => setMessage(saved ? 'Saved' : null),
      (failure: unknown) => setMessage(errorMessage(failure)),
    )
  return (
    <div className="entry artifact">
      <strong>{name}</strong>
      <span className="hint">{formatSize(size)}</span>
      {message && <span className="hint">{message}</span>}
      <button onClick={() => void save()}>Download</button>
    </div>
  )
}

/** Agents and commands already show their results, so this covers the other kinds of step. */
function StepOutcome({ record, records }: { record: AuditRecord; records: AuditRecord[] }) {
  const { event } = record
  if (event.type !== 'step.finished') return null
  const start = records.findLast(({ seq, event: other }) => seq < record.seq && other.type === 'step.started')?.event
  const kind = start?.type === 'step.started' ? start.kind : ''
  const output = event.values['output'] ?? ''
  if (kind === 'handoff') return <div className="entry prose">{output}</div>
  if (event.status === 'success' && kind === 'condition') return <Note record={record}>{output === 'true' ? 'Yes' : 'No'}</Note>
  if (event.status === 'success' && kind === 'loop') return <Note record={record}>{output}</Note>
  return null
}

function Entry({ record, records, live }: { record: AuditRecord; records: AuditRecord[]; live: LiveText }) {
  const { event } = record
  const openRun = useContext(OpenRun)
  switch (event.type) {
    case 'run.started':
      return event.task ? <div className="entry task">{event.task}</div> : null
    case 'step.started':
      return (
        <h2 className="entry step-head">
          {event.stepId} <span className="hint">{STEP_LABELS[event.kind as StepType]?.name ?? event.kind}</span>
        </h2>
      )
    case 'step.finished':
      return <StepOutcome record={record} records={records} />
    case 'handoff.started':
      return (
        <Note record={record}>
          Handed off to {event.botName}{' '}
          <button className="link" onClick={() => openRun(event.childRunId)}>
            Open its run
          </button>
        </Note>
      )
    case 'sandbox.started':
      return <Note record={record}>Computer started</Note>
    case 'model.call':
    case 'tool.result':
    case 'approval.requested':
    case 'run.paused':
    case 'config.changed':
    case 'file.uploaded':
      return null
    case 'model.result':
      return (
        <>
          {event.text && <div className="entry prose">{event.text}</div>}
          {event.error && <p className="entry error">Model call failed: {event.error}</p>}
          <Note record={record}>
            Model replied in {formatDuration(event.durationMs)}
            {event.usage && ` · ${event.usage.totalTokens.toLocaleString()} tokens`}
          </Note>
        </>
      )
    case 'tool.call': {
      const result = records.find(
        (other) => other.seq > record.seq && other.event.type === 'tool.result' && other.event.toolUseId === event.toolUseId,
      )?.event
      const done = result?.type === 'tool.result' ? result : null
      const output = done?.output ?? live.output[event.toolUseId] ?? ''
      return (
        <section className="entry tool">
          <header>
            <code>{describeCall(event.name, event.input)}</code>
            <span className={done?.status === 'error' ? 'error' : 'hint'}>
              {done ? (done.status === 'error' ? 'Failed' : formatDuration(done.durationMs)) : 'Running…'}
            </span>
          </header>
          {output && <pre>{output}</pre>}
          {done?.image && <Screenshot hash={done.image} />}
        </section>
      )
    }
    case 'network.request':
      return (
        <Note record={record}>
          {event.allowed ? 'Connected to' : 'Blocked'} <code>{event.path ? `${event.method} ${event.host}${event.path}` : event.host}</code>
          {event.reason && ` (${event.reason.split('. ')[0]})`}
        </Note>
      )
    case 'artifact.saved':
      return <Artifact runId={record.runId ?? ''} name={event.name} hash={event.hash} size={event.size} />
    case 'artifact.exported':
      return <Note record={record}>You downloaded {event.name}</Note>
    case 'user.control':
      return <Note record={record}>{event.taken ? 'You took control of the computer' : 'You handed the computer back'}</Note>
    case 'secret.used':
      return <Note record={record}>Used secret {event.name} with {event.host}</Note>
    case 'approval.decided':
      return <Note record={record}>You {event.approved ? 'approved' : 'denied'} {describeSubject(event.subject)}</Note>
    case 'run.resumed':
      return <Note record={record}>Resumed{event.newComputer && ' on a restarted computer'}</Note>
    case 'run.stop_requested':
      return <Note record={record}>Stop requested ({event.by})</Note>
    case 'run.finished':
      return (
        <div className="entry finish">
          <StatusBadge status={event.status} /> {event.reason}
        </div>
      )
  }
}

function Note({ record, children }: { record: AuditRecord; children: ReactNode }) {
  return (
    <p className="entry note">
      <time dateTime={record.ts}>{new Date(record.ts).toLocaleTimeString()}</time> {children}
    </p>
  )
}
