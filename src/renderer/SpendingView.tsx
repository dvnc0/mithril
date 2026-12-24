import { useEffect, useState } from 'react'
import { formatCost } from '../shared/model.ts'
import type { Spent, SpendingReport } from '../shared/upkeep.ts'
import { call, onRunUpdate } from './api.ts'
import { ErrorNote, Field, useAction } from './ui.tsx'

const monthName = (month: string) => new Date(`${month}-15T12:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })

/** What all bots cost, and the limit for a month. */
export function SpendingView() {
  const [month, setMonth] = useState<string | null>(null)
  const [report, setReport] = useState<SpendingReport | null>(null)
  const [cap, setCap] = useState<string | null>(null)
  const { busy, error, run: act } = useAction()
  const load = async () => setReport(await call('spending:get', month))
  useEffect(() => {
    void act(load)
    return onRunUpdate((update) => {
      if (update.type === 'record' && update.record.event.type === 'model.result') void load().catch(() => {})
    })
  }, [month])
  if (!report) return <ErrorNote message={error} />
  const { total, bots, models, months, now } = report
  const savedCap = now.capUsd === null ? '' : String(now.capUsd)
  const typed = cap ?? savedCap
  return (
    <>
      <header className="page-head">
        <h1>Spending</h1>
        <select className="move" aria-label="Month" value={report.month} onChange={(event) => setMonth(event.target.value)}>
          {months.map((item) => (
            <option key={item.month} value={item.month}>
              {monthName(item.month)}: {formatCost(item.costUsd)}
            </option>
          ))}
        </select>
      </header>
      <ErrorNote message={error} />
      <div className="form">
        <section className="card">
          <p className="total" aria-label="Total">{formatCost(total.costUsd)}</p>
          <p className="hint">
            {total.calls.toLocaleString()} model {total.calls === 1 ? 'call' : 'calls'}, {total.tokens.toLocaleString()} tokens in {monthName(report.month)}
          </p>
          {total.unpriced > 0 && (
            <p className="warn">
              {total.unpriced.toLocaleString()} {total.unpriced === 1 ? 'call is' : 'calls are'} missing from this, because the price of the model was not known. You can set it next to the model in a bot’s settings.
            </p>
          )}
        </section>
        <form
          className="card spending-limit"
          onSubmit={(event) => {
            event.preventDefault()
            void act(async () => {
              const settings = await call('settings:get')
              await call('settings:save', { ...settings, monthlyCapUsd: typed.trim() ? Number(typed) : null })
              setCap(null)
              await load()
            })
          }}
        >
          <Field
            label="Limit per month ($)"
            hint="For all bots together. At the limit, bots stop before their next model call and new runs do not start. Blank for no limit. Calls without a known price do not count."
          >
            <input type="number" step="any" min="0.01" value={typed} onChange={(event) => setCap(event.target.value)} />
          </Field>
          {now.capUsd !== null && (
            <p className={now.costUsd >= now.capUsd ? 'error' : 'hint'}>
              <progress aria-label="Used this month" max={now.capUsd} value={now.costUsd} /> {formatCost(now.costUsd)} of {formatCost(now.capUsd)} used this month
            </p>
          )}
          <div className="actions">
            <button className="primary" disabled={busy || typed === savedCap}>
              Save limit
            </button>
          </div>
        </form>
        <SpentTable title="By bot" rows={bots} />
        <SpentTable title="By model" rows={models} />
      </div>
    </>
  )
}

function SpentTable({ title, rows }: { title: string; rows: Spent[] }) {
  if (rows.length === 0) return null
  return (
    <section className="card">
      <table className="figures">
        <thead>
          <tr>
            <th>{title}</th>
            <th>Calls</th>
            <th>Tokens</th>
            <th>Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ name, calls, tokens, costUsd, unpriced }, index) => (
            <tr key={index}>
              <td>{name}</td>
              <td>{calls.toLocaleString()}</td>
              <td>{tokens.toLocaleString()}</td>
              <td>{unpriced === calls ? 'Unknown' : `${unpriced > 0 ? 'At least ' : ''}${formatCost(costUsd)}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}
