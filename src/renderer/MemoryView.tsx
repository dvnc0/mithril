import { useEffect, useState } from 'react'
import type { Memory } from '../shared/events.ts'
import { call } from './api.ts'
import { ErrorNote, Field, useAction } from './ui.tsx'

/** What is being written. `was` is null for a new memory. */
type Draft = { was: string | null; key: string; value: string }

export function MemoryView({ botId }: { botId: string }) {
  const [memories, setMemories] = useState<Memory[] | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const { busy, error, run: act } = useAction()
  const load = async () => setMemories(await call('memory:list', botId))
  useEffect(() => void act(load), [botId])
  const form = draft && (
    <form
      className="card stack"
      aria-label={draft.was === null ? 'New memory' : `Change ${draft.was}`}
      onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          await call('memory:save', { botId, ...draft })
          setDraft(null)
          await load()
        })
      }}
    >
      <Field label="Called">
        <input autoFocus value={draft.key} maxLength={200} onChange={(event) => setDraft({ ...draft, key: event.target.value })} />
      </Field>
      <Field label="What to remember" hint="Do not write passwords here. Bots get those from Secrets.">
        <textarea rows={5} value={draft.value} onChange={(event) => setDraft({ ...draft, value: event.target.value })} />
      </Field>
      <div className="actions">
        <button className="primary" disabled={busy || !draft.key.trim() || !draft.value}>
          Save memory
        </button>
        <button type="button" className="quiet" onClick={() => setDraft(null)}>
          Cancel
        </button>
      </div>
    </form>
  )
  return (
    <>
      <ErrorNote message={error} />
      {memories?.length === 0 && !draft && <p className="empty">Nothing yet. This bot can remember facts between runs, by itself or with memory steps.</p>}
      {draft?.was === null ? form : (
        <div className="actions">
          <button disabled={busy || draft !== null} onClick={() => setDraft({ was: null, key: '', value: '' })}>
            Add a memory
          </button>
        </div>
      )}
      <ul className="list" aria-label="Memories">
        {memories?.map(({ key, value, updatedAt }) =>
          draft?.was === key ? <li key={key}>{form}</li> : (
            <li key={key} className="memory">
              <div>
                <strong>{key}</strong> <time className="hint">{new Date(updatedAt).toLocaleString()}</time>
                <pre>{value}</pre>
              </div>
              <div className="actions">
                <button disabled={busy || draft !== null} aria-label={`Edit ${key}`} onClick={() => setDraft({ was: key, key, value })}>
                  Edit
                </button>
                <button
                  disabled={busy}
                  aria-label={`Forget ${key}`}
                  onClick={() =>
                    void act(async () => {
                      await call('memory:delete', { botId, key })
                      await load()
                    })
                  }
                >
                  Forget
                </button>
              </div>
            </li>
          ),
        )}
      </ul>
    </>
  )
}
