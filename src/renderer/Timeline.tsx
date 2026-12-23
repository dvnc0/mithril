import { useEffect, useRef, type ReactNode } from 'react'
import type { AuditRecord } from '../shared/events.ts'
import type { ApprovalSubject } from '../shared/policy.ts'
import { formatDuration, StatusBadge } from './ui.tsx'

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
      {records.map((record) => (
        <Entry key={record.seq} record={record} records={records} live={live} />
      ))}
      {live.text && <div className="entry prose">{live.text}</div>}
      <div ref={end} />
    </div>
  )
}

function Entry({ record, records, live }: { record: AuditRecord; records: AuditRecord[]; live: LiveText }) {
  const { event } = record
  switch (event.type) {
    case 'run.started':
      return <div className="entry task">{event.task}</div>
    case 'sandbox.started':
      return <Note record={record}>Computer started</Note>
    case 'model.call':
    case 'tool.result':
    case 'approval.requested':
    case 'run.paused':
    case 'config.changed':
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
            <code>{describeInput(event.input)}</code>
            <span className={done?.status === 'error' ? 'error' : 'hint'}>
              {done ? (done.status === 'error' ? 'Failed' : formatDuration(done.durationMs)) : 'Running…'}
            </span>
          </header>
          {output && <pre>{output}</pre>}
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

export function describeSubject(subject: ApprovalSubject): string {
  switch (subject.kind) {
    case 'tool':
      return `running: ${describeInput(subject.input)}`
    case 'network':
      return `access to ${subject.host}`
    case 'secret':
      return `sending ${subject.name} to ${subject.host}`
  }
}

export function describeInput(input: unknown): string {
  if (typeof input === 'object' && input !== null && 'command' in input && typeof input.command === 'string') return input.command
  return JSON.stringify(input)
}
