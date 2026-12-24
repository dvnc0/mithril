import { createContext, useState, type ReactNode } from 'react'
import { errorMessage } from '../shared/errors.ts'
import type { RunStatus } from '../shared/events.ts'
import { diffLines } from '../shared/diff.ts'
import type { Workspace } from '../shared/workspace.ts'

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
  return <span className={`badge badge-${status}`}>{needsUser ? 'Needs you' : STATUS_LABELS[status]}</span>
}

export const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} bytes` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(0)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`

export const formatDuration = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)

/** Whether a secret or connection belongs to one workspace or to all. */
export function ScopeField({ value, workspace, onChange }: { value: string | null; workspace: Workspace; onChange: (value: string | null) => void }) {
  return (
    <Field label="Available in" hint="A workspace’s own is used instead of a shared one that is called the same.">
      <select value={value ?? ''} onChange={(event) => onChange(event.target.value || null)}>
        <option value={workspace.id}>{workspace.name} only</option>
        <option value="">All workspaces</option>
      </select>
    </Field>
  )
}

export function ScopeTag({ item, isUsed, workspace }: { item: { workspaceId: string | null }; isUsed: boolean; workspace: Workspace }) {
  if (!isUsed) return <span className="hint">Shared, replaced by {workspace.name}’s own</span>
  return <span className="hint">{item.workspaceId === null ? 'All workspaces' : workspace.name}</span>
}

const MARKS = { same: ' ', added: '+', removed: '-', gap: ' ' }

export function Diff({ before, after }: { before: string; after: string }) {
  return (
    <pre className="diff" aria-label="Changes">
      {diffLines(before, after).map(({ kind, text }, index) => (
        <div key={index} className={`diff-${kind}`}>
          {MARKS[kind]} {text}
        </div>
      ))}
    </pre>
  )
}
