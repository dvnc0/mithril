import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AuditEvent, AuditRecord } from '../shared/events.ts'
import { errorMessage } from '../shared/errors.ts'
import { formatCost } from '../shared/model.ts'
import { call } from './api.ts'
import { describeCall, describeChange, describeSubject, SOURCE_NAMES } from '../shared/describe.ts'
import { messagesRead } from '../shared/report.ts'
import { softwareList } from '../shared/software.ts'
import { Icon } from './Icon.tsx'
import { Markdown } from './Markdown.tsx'
import { STEP_LABELS } from './steps.ts'
import type { StepType } from '../shared/workflow.ts'
import { formatDuration, formatSize, OpenRun, StatusBadge } from './ui.tsx'
import type { LiveText } from './useLog.ts'

const FILTERS = {
  all: { label: 'Everything', shows: () => true },
  replies: {
    label: 'Replies',
    shows: (event) => (event.type === 'model.result' && event.purpose === 'work') || event.type === 'user.message' || showsResult(event),
  },
  actions: { label: 'Actions', shows: ({ type }) => type === 'tool.call' || type === 'handoff.started' || type === 'secret.used' },
  network: { label: 'Network', shows: ({ type }) => type === 'network.request' },
  decisions: { label: 'Decisions', shows: ({ type }) => type === 'approval.decided' || type === 'user.control' || type === 'run.stop_requested' },
  problems: { label: 'Problems', shows: (event, records) => isProblem(event, records) },
} satisfies Record<string, { label: string; shows: (event: AuditEvent, records: AuditRecord[]) => boolean }>
const showsResult = ({ type }: AuditEvent) => type === 'step.finished' || type === 'artifact.saved' || type === 'test.finished'
type Filter = keyof typeof FILTERS

function isProblem(event: AuditEvent, records: AuditRecord[]): boolean {
  if (event.type === 'model.result') return event.error !== null
  if (event.type === 'network.request') return !event.allowed
  if (event.type === 'step.finished') return event.status === 'error'
  if (event.type === 'step.retrying') return true
  if (event.type === 'test.finished') return !event.passed
  if (event.type === 'run.finished') return event.status !== 'completed'
  return event.type === 'tool.call' && records.some(({ event: other }) => other.type === 'tool.result' && other.toolUseId === event.toolUseId && other.status === 'error')
}

export function Timeline({ records, live }: { records: AuditRecord[]; live: LiveText }) {
  const end = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const [filter, setFilter] = useState<Filter>('all')

  useEffect(() => {
    if (pinned.current) end.current?.scrollIntoView({ block: 'end' })
  }, [records, live])

  // Step headings stay under every filter, so it is clear where each entry belongs.
  const shown = records.filter(({ event }) => event.type === 'step.started' || FILTERS[filter].shows(event, records))
  const spans = groupSteps(shown).filter(({ step, inside }) => filter === 'all' || !step || inside.length > 0)
  return (
    <div className="timeline-area">
      <div className="filters" role="group" aria-label="Show">
        {(Object.keys(FILTERS) as Filter[]).map((key) => (
          <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {FILTERS[key].label}
          </button>
        ))}
      </div>
      <div
        className="timeline"
        onScroll={({ currentTarget: el }) => {
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {spans.map(({ step, inside }) =>
          step ? (
            <StepSpan key={step.seq} step={step} records={records}>
              <Entries shown={inside} records={records} live={live} />
            </StepSpan>
          ) : (
            <Entries key={inside[0]?.seq} shown={inside} records={records} live={live} />
          ),
        )}
        {filter !== 'all' && spans.every(({ inside }) => inside.length === 0) && <p className="empty">Nothing to show</p>}
        {live.text && filter === 'all' && (
          <div className="entry">
            <Markdown text={live.text} />
          </div>
        )}
        <div ref={end} />
      </div>
    </div>
  )
}

/** One step of a workflow, with everything that happened during it. */
function StepSpan({ step, records, children }: { step: AuditRecord; records: AuditRecord[]; children: ReactNode }) {
  const { event } = step
  if (event.type !== 'step.started') return null
  const finish = records.find(({ seq, event: other }) => seq > step.seq && other.type === 'step.finished' && other.stepId === event.stepId)
  const failed = finish?.event.type === 'step.finished' && finish.event.status === 'error'
  return (
    <details className="span" open>
      <summary>
        <Icon name={event.kind as StepType} /> <strong>{event.stepId}</strong> <span className="hint">{STEP_LABELS[event.kind as StepType]?.name ?? event.kind}</span>
        <span className={failed ? 'error' : 'hint'}>
          {finish ? `${failed ? 'Failed after ' : ''}${formatDuration(Date.parse(finish.ts) - Date.parse(step.ts))}` : records.some(({ seq, event: other }) => seq > step.seq && other.type === 'run.finished') ? 'Not finished' : 'In progress'}
        </span>
      </summary>
      <div className="span-body">{children}</div>
    </details>
  )
}

function Entries({ shown, records, live }: { shown: AuditRecord[]; records: AuditRecord[]; live: LiveText }) {
  return groupNetwork(shown).map((group) => {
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
  })
}

type Span = { step: AuditRecord | null; inside: AuditRecord[] }

/** Splits a log into workflow steps and what happened outside them. */
function groupSteps(records: AuditRecord[]): Span[] {
  const spans: Span[] = []
  let open = false
  for (const record of records) {
    const { type } = record.event
    if (type === 'step.started') spans.push({ step: record, inside: [] })
    else if (open && type !== 'run.finished') spans.at(-1)?.inside.push(record)
    else {
      const last = spans.at(-1)
      if (last && !last.step) last.inside.push(record)
      else spans.push({ step: null, inside: [record] })
    }
    open = type === 'step.started' || (open && type !== 'step.finished' && type !== 'run.finished')
  }
  return spans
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
  if (kind === 'message') return <div className="entry message"><Markdown text={output} /></div>
  if (['question', 'memory', 'wait', 'pick'].includes(kind) && output) return <div className="entry prose">{output}</div>
  if (kind === 'handoff') return <div className="entry"><Markdown text={output} /></div>
  if (event.status === 'success' && kind === 'condition') return <Note record={record}>{output === 'true' ? 'Yes' : 'No'}</Note>
  if (kind === 'stop') return output ? <div className="entry message"><Markdown text={output} /></div> : null
  if (event.status === 'success' && kind === 'switch') return <Note record={record}>{event.port === 'other' ? `“${output.slice(0, 200)}” is none of the cases` : `It is ${output}`}</Note>
  if (event.port === 'error') return <Note record={record}>It failed, so the run took the “if it fails” way: {event.values['error']}</Note>
  if (event.port === 'item') return <Note record={record}>Item {event.values['index']}: {event.values['item']?.slice(0, 200)}</Note>
  if (event.status === 'success' && kind === 'each') return <Note record={record}>Every item is done</Note>
  if (event.status === 'success' && kind === 'loop') return <Note record={record}>{output}</Note>
  return null
}

function Entry({ record, records, live }: { record: AuditRecord; records: AuditRecord[]; live: LiveText }) {
  const { event } = record
  const openRun = useContext(OpenRun)
  switch (event.type) {
    case 'run.started':
      return event.task ? <div className="entry task">{event.task}</div> : null
    case 'step.finished':
      return <StepOutcome record={record} records={records} />
    case 'step.retrying':
      return <Note record={record}>Try {event.tries} failed, so the step starts over: {event.reason}</Note>
    case 'run.reopened':
      return <Note record={record}>Continued at {event.stepId}{event.by !== 'user' && ` by ${SOURCE_NAMES[event.by]}`}, with the settings the bot has now</Note>
    case 'user.message': {
      const position = records.filter(({ seq, event: other }) => seq <= record.seq && other.type === 'user.message').length
      const read = messagesRead(records.map(({ event: other }) => other))
      const over = records.some(({ seq, event: other }) => seq > record.seq && other.type === 'run.finished')
      return (
        <div className="entry task">
          {event.text}
          {event.by !== 'user' && <span className="hint"> (from {SOURCE_NAMES[event.by]})</span>}
          {position > read && <span className="hint"> {over ? 'The run ended before the bot read this' : 'The bot reads this before its next step'}</span>}
        </div>
      )
    }
    case 'software.installing':
      return <Note record={record}>Installing {softwareList(event.software).join(', ')}. This takes a few minutes the first time</Note>
    case 'messages.read':
      return null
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
    case 'control.used':
      // Most of what programs do is logged right after with their name. These say “you”.
      return event.action === 'runs:stop' || event.action === 'runs:control' ? <Note record={record}>The next step was taken by {SOURCE_NAMES[event.source]}</Note> : null
    case 'schedule.skipped':
    case 'trigger.failed':
    case 'files.deleted':
    case 'backup.created':
    case 'backup.restored':
    case 'step.started':
    case 'model.call':
    case 'tool.result':
    case 'approval.requested':
    case 'run.paused':
    case 'config.changed':
    case 'file.uploaded':
    // The call of the tool shows it.
    case 'idea.voted':
    // The user's own decisions belong to no run.
    case 'idea.accepted':
    case 'idea.denied':
    case 'idea.reopened':
      return null
    case 'idea.suggested': {
      const vote = records.find(({ seq, event: other }) => seq > record.seq && other.type === 'idea.voted' && other.ideaId === event.ideaId)?.event
      return (
        <details className="entry note">
          <summary>Idea for its setup: {event.title}</summary>
          {/* First, or a long reason could look like a change and push the real one out of sight. */}
          <div className="entry prose">{describeChange(event.change)}</div>
          <div className="entry prose">Why, in the bot’s words: {event.why}</div>
          {vote?.type === 'idea.voted' && <div className="entry prose">What happened, in the bot’s words: {vote.reason}</div>}
        </details>
      )
    }
    case 'idea.proposed':
      return <Note record={record}>The idea “{event.title}” now has enough votes</Note>
    case 'model.result': {
      const request = records.findLast(({ seq, event: other }) => seq < record.seq && other.type === 'model.call')?.event
      const reason = request?.type === 'model.call' ? request.reason : null
      if (event.purpose === 'summary') {
        return (
          <details className="entry note">
            <summary>{event.error ? 'Summing up the earlier part failed, so the bot goes on without that' : 'Summed up the earlier part, to keep the conversation short'}</summary>
            <Markdown text={event.error ?? event.text} />
          </details>
        )
      }
      return (
        <>
          {event.text && <div className="entry"><Markdown text={event.text} /></div>}
          {event.error && <p className="entry error">Model call failed: {event.error}</p>}
          <Note record={record}>
            {event.modelId || 'Model'} {event.error ? 'failed after' : 'replied in'} {formatDuration(event.durationMs)}
            {event.usage && ` · ${event.usage.totalTokens.toLocaleString()} tokens`}
            {event.costUsd !== null && ` · ${formatCost(event.costUsd)}`}
            {reason && ` · Used because ${reason}`}
          </Note>
        </>
      )
    }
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
    case 'notice.sent':
      return <Note record={record}>Sent you a message through {event.to}</Note>
    case 'notice.failed':
      return <Note record={record}>The message through {event.to} did not arrive: {event.reason}</Note>
    case 'artifact.saved':
      return <Artifact runId={record.runId ?? ''} name={event.name} hash={event.hash} size={event.size} />
    case 'artifact.delivered':
      return event.problem === null ? <Note record={record}>Put a copy of {event.name} at <code>{event.to}</code></Note> : <p className="entry warn">{event.name} was not copied to your folder: {event.problem}</p>
    case 'artifact.exported':
      return <Note record={record}>You downloaded {event.name}</Note>
    case 'user.control':
      return <Note record={record}>{event.taken ? 'You took control of the computer' : 'You handed the computer back'}</Note>
    case 'secret.used':
      return <Note record={record}>Used secret {event.name} with {event.host}</Note>
    case 'approval.decided':
      return (
        <Note record={record}>
          {event.by === 'timeout' ? 'Nobody answered in time, which' : event.by === 'user' ? 'You' : capitalize(SOURCE_NAMES[event.by])} {event.by === 'timeout' ? 'counts as no to' : event.subject.kind === 'question' ? (event.approved ? 'answered' : 'did not answer') : event.approved ? 'approved' : 'denied'}{' '}
          {describeSubject(event.subject)}
        </Note>
      )
    case 'test.judging':
      return <Note record={record}>The bot is done. A model now compares its answer with what the test expects</Note>
    case 'test.finished':
      return (
        <div className="entry finish">
          <span className={`badge badge-${event.passed ? 'completed' : 'failed'}`}>{event.passed ? 'Test passed' : 'Test not passed'}</span> {event.problems.join('. ')}
        </div>
      )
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

const capitalize = (text: string) => `${text[0]?.toUpperCase()}${text.slice(1)}`

function Note({ record, children }: { record: AuditRecord; children: ReactNode }) {
  return (
    <p className="entry note">
      <time dateTime={record.ts}>{new Date(record.ts).toLocaleTimeString()}</time> {children}
    </p>
  )
}
