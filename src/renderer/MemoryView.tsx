import { useEffect, useState } from 'react'
import type { Memory } from '../shared/events.ts'
import { call } from './api.ts'
import { ErrorNote, useAction } from './ui.tsx'

export function MemoryView({ botId }: { botId: string }) {
  const [memories, setMemories] = useState<Memory[] | null>(null)
  const { busy, error, run: act } = useAction()
  const load = async () => setMemories(await call('memory:list', botId))
  useEffect(() => void act(load), [botId])
  return (
    <>
      <ErrorNote message={error} />
      {memories?.length === 0 && <p className="empty">Nothing yet. This bot can remember facts between runs, by itself or with memory steps.</p>}
      <ul className="list" aria-label="Memories">
        {memories?.map(({ key, value, updatedAt }) => (
          <li key={key} className="memory">
            <div>
              <strong>{key}</strong> <time className="hint">{new Date(updatedAt).toLocaleString()}</time>
              <pre>{value}</pre>
            </div>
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
          </li>
        ))}
      </ul>
    </>
  )
}
