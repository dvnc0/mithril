import { useEffect, useState } from 'react'
import type { AuditRecord, Run } from '../shared/events.ts'
import type { Approval } from '../shared/policy.ts'
import { call, onRunUpdate } from './api.ts'
import { describeInput, NO_LIVE_TEXT, Timeline, type LiveText } from './Timeline.tsx'
import { ErrorNote, StatusBadge, useAction } from './ui.tsx'

export function RunView({ run, approvals }: { run: Run; approvals: Approval[] }) {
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

  return (
    <div className="run">
      <div className="run-bar">
        <StatusBadge status={run.status} />
        <span className="hint">{new Date(run.startedAt).toLocaleString()}</span>
        {(run.status === 'running' || run.status === 'waiting') && (
          <button
            className="danger"
            disabled={busy}
            onClick={() => void act(async () => void (await call('runs:stop', run.id)))}
          >
            Stop
          </button>
        )}
      </div>
      <ErrorNote message={error} />
      <Timeline records={records} live={live} />
      {approvals
        .filter((approval) => approval.runId === run.id)
        .map((approval) => (
          <ApprovalCard key={approval.id} approval={approval} />
        ))}
    </div>
  )
}

function ApprovalCard({ approval }: { approval: Approval }) {
  const { busy, error, run: act } = useAction()
  const { subject } = approval
  const decide = (approved: boolean) => act(async () => void (await call('approvals:decide', { id: approval.id, approved })))
  return (
    <section className="approval" aria-label="Approval needed">
      <div className="approval-text">
        {subject.kind === 'tool' && (
          <>
            <strong>Run this command?</strong>
            <pre>{describeInput(subject.input)}</pre>
          </>
        )}
        {subject.kind === 'network' && (
          <>
            <strong>Let this bot reach {subject.host}?</strong>
            <span className="hint">Applies to the rest of this run. The bot could send anything on its computer there.</span>
          </>
        )}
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
      <button className="primary" disabled={busy} onClick={() => void decide(true)}>
        Approve
      </button>
    </section>
  )
}
