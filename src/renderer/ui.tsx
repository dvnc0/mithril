import { createContext, useState, type ReactNode } from 'react'
import { errorMessage } from '../shared/errors.ts'
import type { RunStatus } from '../shared/events.ts'

export function Field({ label, hint, children }: { label: string; hint?: string | undefined; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  )
}

export function ErrorNote({ message }: { message: string | null }) {
  return message ? (
    <p className="error" role="alert">
      {message}
    </p>
  ) : null
}

/** Shows a run by its id, for links between runs that handed off to each other. */
export const OpenRun = createContext<(runId: string) => void>(() => {})

/** Runs async work while tracking whether it is busy and how it failed. */
export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

export function NumberField(props: { label: string; value: number; step: number; onChange: (value: number) => void }) {
  return (
    <Field label={props.label}>
      <input
        type="number"
        step={props.step}
        value={Number.isNaN(props.value) ? '' : props.value}
        onChange={(event) => props.onChange(event.target.valueAsNumber)}
      />
    </Field>
  )
}

const STATUS_LABELS: Record<RunStatus, string> = {
  running: 'Running',
  waiting: 'Waiting',
  completed: 'Completed',
  stopped: 'Stopped',
  limit: 'Limit reached',
  failed: 'Failed',
  interrupted: 'Interrupted',
}

export function StatusBadge({ status, needsUser = false }: { status: RunStatus; needsUser?: boolean }) {
  return <span className={`badge badge-${status}`}>{needsUser ? 'Needs approval' : STATUS_LABELS[status]}</span>
}

export const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} bytes` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`

export const formatDuration = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)
