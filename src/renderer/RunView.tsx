import { useContext, useEffect, useState } from 'react'
import { describeStanding, standingFor } from '../shared/always.ts'
import type { BotConfig } from '../shared/bot.ts'
import type { AuditRecord, Run } from '../shared/events.ts'
import { formatCost } from '../shared/model.ts'
import type { Approval } from '../shared/policy.ts'
import { call, onRunUpdate } from './api.ts'
import { describeVerdict } from '../shared/test.ts'
import { describeCall, SOURCE_NAMES } from '../shared/describe.ts'
import { Desktop } from './Desktop.tsx'
import { Icon } from './Icon.tsx'
import { Markdown } from './Markdown.tsx'
import { NO_LIVE_TEXT, Timeline, type LiveText } from './Timeline.tsx'
import { ErrorNote, OpenRun, StatusBadge, useAction } from './ui.tsx'

export function RunView({ run, approvals, onRepeat, onTest, onFollow }: { run: Run; approvals: Approval[]; /** Shows another run in place of this one. */ onFollow?: (runId: string) => void; onRepeat?: (task: string) => void; onTest?: (task: string) => void }) {
  const [expanded, setExpanded] = useState(false)
  const [records, setRecords] = useState<AuditRecord[]>([])
  const [live, setLive] = useState<LiveText>(NO_LIVE_TEXT)
  const { busy, error, run: act } = useAction()

  useEffect(() => {
    let current = true
    const add = (incoming: AuditRecord[]) =>
      setRecords((existing) => {
        const bySeq = new Map([...existing, ...incoming].map((record) => [record.seq, record]))
        return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
      })
    const unsubscribe = onRunUpdate((update) => {
      if (update.type === 'record' && update.record.runId === run.id) {
        add([update.record])
        if (update.record.event.type === 'model.result') setLive((previous) => ({ ...previous, text: '' }))
      } else if (update.type === 'delta' && update.runId === run.id) {
        const { delta } = update
        setLive((previous) =>
          delta.kind === 'text'
            ? { ...previous, text: previous.text + delta.text }
            : {
                ...previous,
                output: {
                  ...previous.output,
                  [delta.toolUseId]: ((previous.output[delta.toolUseId] ?? '') + delta.text).slice(-20_000),
                },
              },
        )
      }
    })
    void act(async () => {
      const stored = await call('runs:events', run.id)
      if (current) add(stored)
    })
    return () => {
      current = false
      unsubscribe()
    }
    // The parent remounts this component for each run.
  }, [run.id])

  // A run waiting since before the app restarted has no computer until it resumes.
  const [computerAlive, setComputerAlive] = useState(false)
  useEffect(() => {
    if (run.status !== 'waiting') return setComputerAlive(false)
    let current = true
    const viewId = crypto.randomUUID()
    call('desktop:open', { runId: run.id, viewId }).then(
      () => {
        void call('desktop:close', viewId)
        if (current) setComputerAlive(true)
      },
      () => {},
    )
    return () => {
      current = false
    }
  }, [run.id, run.status])
  const openRun = useContext(OpenRun)
  const parent = run.parentRunId
  const started = records.some(({ event }) => event.type === 'sandbox.started')
  const pending = approvals.filter((approval) => approval.runId === run.id)
  const sites = pending.filter(({ subject }) => subject.kind === 'network')
  const hasComputer = (run.status === 'running' && started) || (run.status === 'waiting' && computerAlive)

  const isVisit = records.some(({ event }) => event.type === 'run.started' && event.trigger === 'computer')
  const isOver = run.status !== 'running' && run.status !== 'waiting'
  const events = records.map(({ event }) => event)
  const settings = events.findLast((event) => event.type === 'run.started' || event.type === 'run.reopened')
  const config = settings?.type === 'run.started' || settings?.type === 'run.reopened' ? settings.config : null
  const isTrial = events.some((event) => event.type === 'run.started' && event.trial !== null)
  const lastStep = events.findLast((event) => event.type === 'step.started' || event.type === 'step.finished')
  const isWorkflow = config?.kind === 'workflow'
  const isAgentWorking = !isOver && (isWorkflow || isTrial ? lastStep?.type === 'step.started' && lastStep.kind === 'agent' : config !== null)
  const canTalk = !isVisit && (isAgentWorking || (isOver && run.hasConversation && !isWorkflow))
  const canContinue = isOver && isWorkflow && !isTrial && run.status !== 'completed' && run.test === null && !parent
  const follow = onFollow ?? openRun

  return (
    <div className="run">
      <div className="run-bar">
        <StatusBadge status={run.status} needsUser={pending.length > 0} />
        <span className="hint">{new Date(run.startedAt).toLocaleString()}</span>
        {parent && (
          <button type="button" className="link" onClick={() => openRun(parent)}>
            Started by a handoff
          </button>
        )}
        {run.test !== null && <span className="hint">{describeVerdict(run)}</span>}
        <Totals records={records} />
        <span className="spacer" />
        {run.continues !== null && (
          <button type="button" className="link" onClick={() => follow(run.continues ?? '')}>
            Goes on from an earlier run
          </button>
        )}
        {canContinue && (
          <button disabled={busy} title="Keeps the earlier results and uses the bot’s saved settings, so you can fix the step first" onClick={() => void act(async () => void (await call('runs:continue', run.id)))}>
            Continue from the step that ended it
          </button>
        )}
        {isOver && !isVisit && !isTrial && onRepeat && run.task && (
          <button className="quiet" onClick={() => onRepeat(run.task)}>
            Use this task again
          </button>
        )}
        {isOver && !isVisit && !isTrial && onTest && run.test === null && !parent && (
          <button className="quiet" onClick={() => onTest(run.task)}>
            Make a test of it
          </button>
        )}
        <button className="quiet" disabled={busy} onClick={() => void act(async () => void (await call('runs:export', run.id)))}>
          Export log
        </button>
        {(run.status === 'running' || run.status === 'waiting') && (
          <button
            className="danger"
            disabled={busy}
            onClick={() => void act(async () => void (await call('runs:stop', run.id)))}
          >
            {isVisit ? 'Close computer' : 'Stop'}
          </button>
        )}
      </div>
      <ErrorNote message={error} />
      <div className={`run-body${hasComputer && (expanded || isVisit) ? ' expanded' : ''}`}>
        <Timeline records={records} live={live} />
        {hasComputer && <Computer runId={run.id} records={records} isVisit={isVisit} expanded={expanded} onExpand={setExpanded} />}
      </div>
      {sites.length > 1 && <SitesCard approvals={sites} />}
      {pending
        .filter((approval) => sites.length < 2 || !sites.includes(approval))
        .map((approval) =>
          approval.subject.kind === 'question' ? (
            <QuestionCard key={approval.id} approval={approval} />
          ) : (
            <ApprovalCard key={approval.id} approval={approval} config={config} />
          ),
        )}
      {canTalk && <TalkForm run={run} isOver={isOver} onSent={(sent) => sent !== run.id && follow(sent)} />}
    </div>
  )
}

function Totals({ records }: { records: AuditRecord[] }) {
  const results = records.flatMap(({ event }) => (event.type === 'model.result' ? [event] : []))
  const started = records.find(({ event }) => event.type === 'run.started')?.event
  const tokens = results.reduce((sum, { usage }) => sum + (usage?.totalTokens ?? 0), 0)
  const cost = results.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0)
  const unpriced = results.some(({ usage, costUsd }) => usage !== null && costUsd === null)
  return (
    <span className="hint" aria-label="Totals">
      {started?.type === 'run.started' && started.trigger === 'schedule' && 'Scheduled · '}
      {started?.type === 'run.started' && (started.trigger === 'cli' || started.trigger === 'mcp' || started.trigger === 'trigger') && `Started by ${SOURCE_NAMES[started.trigger]} · `}
      {results.length} model {results.length === 1 ? 'call' : 'calls'} · {tokens.toLocaleString()} tokens
      {tokens > 0 && ` · ${unpriced ? (cost > 0 ? `at least ${formatCost(cost)}` : 'cost unknown') : `about ${formatCost(cost)}`}`}
    </span>
  )
}

type ComputerProps = { runId: string; records: AuditRecord[]; isVisit: boolean; expanded: boolean; onExpand: (expanded: boolean) => void }

function Computer({ runId, records, isVisit, expanded, onExpand }: ComputerProps) {
  const { busy, error, run: act } = useAction()
  const lastControl = records.map(({ event }) => event).findLast((event) => event.type === 'user.control')
  const controlling = lastControl?.type === 'user.control' && lastControl.taken
  const allowed = new Set(
    records.flatMap(({ event }) =>
      event.type === 'approval.decided' && event.approved && event.subject.kind === 'network' ? [event.subject.host] : [],
    ),
  )
  const blocked = new Set(
    records.flatMap(({ event }) => (event.type === 'network.request' && !event.allowed && !allowed.has(event.host) ? [event.host] : [])),
  )
  return (
    <aside className="computer" aria-label="The bot’s computer">
      <div className="run-bar">
        <h2>Computer</h2>
        <span className="spacer" />
        {controlling &&
          (['browser', 'files', 'terminal'] as const).map((app) => (
            <button key={app} disabled={busy} onClick={() => void act(async () => void (await call('computer:launch', { runId, app })))}>
              Open {app}
            </button>
          ))}
        {!isVisit && (
          <>
            <button aria-pressed={expanded} onClick={() => onExpand(!expanded)}>
              <Icon name="expand" /> {expanded ? 'Show log' : 'Enlarge'}
            </button>
            <button
              className={controlling ? 'primary' : ''}
              disabled={busy}
              onClick={() => void act(async () => void (await call('runs:control', { runId, taken: !controlling })))}
            >
              {controlling ? 'Hand back' : 'Take control'}
            </button>
          </>
        )}
      </div>
      <Desktop runId={runId} interactive={controlling} />
      {isVisit && <p className="hint">Files and sign-ins stay on this computer for the bot. Only the sites this bot may reach will open.</p>}
      {controlling && !isVisit && <p className="hint">The bot is waiting while you use its computer. Sites you sign in to stay signed in for this bot.</p>}
      <ErrorNote message={error} />
      {blocked.size > 0 && (
        <details>
          <summary>
            {blocked.size} blocked {blocked.size === 1 ? 'site' : 'sites'}
          </summary>
          <ul className="blocked">
            {[...blocked].map((host) => (
              <li key={host}>
                <span className="clip">{host}</span>
                <button disabled={busy} onClick={() => void act(async () => void (await call('runs:allowSite', { runId, host })))}>
                  Allow for this run
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </aside>
  )
}

/** Several sites at once, answered together. Sites left unticked are denied. */
function SitesCard({ approvals }: { approvals: Approval[] }) {
  const { busy, error, run: act } = useAction()
  const [refused, setRefused] = useState<string[]>([])
  const decide = (allow: (id: string) => boolean) =>
    act(async () => {
      for (const { id } of approvals) await call('approvals:decide', { id, approved: allow(id) })
    })
  return (
    <section className="approval" aria-label="Approval needed">
      <div className="approval-text">
        <strong>Let this bot reach these sites?</strong>
        {approvals.map(({ id, subject }) => (
          <label key={id} className="check">
            <input
              type="checkbox"
              checked={!refused.includes(id)}
              onChange={(event) => setRefused(event.target.checked ? refused.filter((other) => other !== id) : [...refused, id])}
            />
            {subject.kind === 'network' && subject.host}
          </label>
        ))}
        <span className="hint">Applies to the rest of this run. The bot could send anything on its computer there.</span>
        <ErrorNote message={error} />
      </div>
      <button disabled={busy} onClick={() => void decide(() => false)}>
        Deny all
      </button>
      <button className="primary" disabled={busy || refused.length === approvals.length} onClick={() => void decide((id) => !refused.includes(id))}>
        Allow selected
      </button>
    </section>
  )
}

function TalkForm({ run, isOver, onSent }: { run: Run; isOver: boolean; onSent: (runId: string) => void }) {
  const { busy, error, run: act } = useAction()
  const [text, setText] = useState('')
  return (
    <form
      className="composer talk"
      aria-label={isOver ? 'Follow up' : 'Message the bot'}
      onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          const { id } = await call('runs:say', { runId: run.id, text })
          setText('')
          onSent(id)
        })
      }}
    >
      <textarea
        aria-label={isOver ? 'Follow up on this run' : 'Message to the bot'}
        rows={1}
        placeholder={isOver ? 'Follow up. The bot remembers this run' : 'Tell the bot something while it works'}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) event.currentTarget.form?.requestSubmit()
        }}
      />
      <button disabled={busy || !text.trim()}>{isOver ? 'Follow up' : 'Send'}</button>
      <ErrorNote message={error} />
    </form>
  )
}

function QuestionCard({ approval }: { approval: Approval }) {
  const { busy, error, run: act } = useAction()
  const [answer, setAnswer] = useState('')
  const decide = (approved: boolean) =>
    act(async () => void (await call('approvals:decide', { id: approval.id, approved, ...(approved && { answer }) })))
  return (
    <form
      className="approval"
      aria-label="Question"
      onSubmit={(event) => {
        event.preventDefault()
        void decide(true)
      }}
    >
      <div className="approval-text">
        {approval.subject.kind === 'question' && <Markdown text={approval.subject.message} />}
        <textarea aria-label="Your answer" rows={2} autoFocus value={answer} onChange={(event) => setAnswer(event.target.value)} />
        <ErrorNote message={error} />
      </div>
      <button type="button" disabled={busy} onClick={() => void decide(false)}>
        Stop the run
      </button>
      <button className="primary" disabled={busy || !answer.trim()}>
        Answer
      </button>
    </form>
  )
}

function ApprovalCard({ approval, config }: { approval: Approval; config: BotConfig | null }) {
  const { busy, error, run: act } = useAction()
  const { subject } = approval
  const standing = config && standingFor(subject, config)
  const decide = (approved: boolean, always = false) => act(async () => void (await call('approvals:decide', { id: approval.id, approved, always })))
  return (
    <section className="approval" aria-label="Approval needed">
      <div className="approval-text">
        {subject.kind === 'tool' && (
          <>
            <strong>{subject.name === 'shell' ? 'Run this command?' : subject.name.includes('__') ? 'Use this connected tool?' : 'Allow this step?'}</strong>
            <pre>{describeCall(subject.name, subject.input)}</pre>
          </>
        )}
        {subject.kind === 'network' && (
          <>
            <strong>Let this bot reach {subject.host}?</strong>
            <span className="hint">Applies to the rest of this run. The bot could send anything on its computer there.</span>
          </>
        )}
        {subject.kind === 'step' && <Markdown text={subject.message} />}
        {subject.kind === 'secret' && (
          <>
            <strong>
              Send {subject.name} to {subject.host}?
            </strong>
            <span className="hint">Applies to the rest of this run. The bot never sees the value.</span>
          </>
        )}
        <ErrorNote message={error} />
      </div>
      <button disabled={busy} onClick={() => void decide(false)}>
        Deny
      </button>
      {standing && (
        <button disabled={busy} title={`${describeStanding(standing)} You can take this back in the bot’s settings.`} onClick={() => void decide(true, true)}>
          Always allow
        </button>
      )}
      <button className="primary" disabled={busy} onClick={() => void decide(true)}>
        Approve
      </button>
    </section>
  )
}
