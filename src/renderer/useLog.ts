import { useEffect, useState } from 'react'
import type { AuditRecord } from '../shared/events.ts'
import { onRunUpdate } from './api.ts'

export type LiveText = { text: string; output: Record<string, string> }
export const NO_LIVE_TEXT: LiveText = { text: '', output: {} }

/** The log of a run or build chat as it grows, with the text that is being written now. `load` gets what is stored. */
export function useLog(id: string, load: () => Promise<AuditRecord[]>, act: (work: () => Promise<void>) => Promise<void>) {
  const [records, setRecords] = useState<AuditRecord[]>([])
  const [live, setLive] = useState<LiveText>(NO_LIVE_TEXT)
  useEffect(() => {
    let current = true
    const add = (incoming: AuditRecord[]) =>
      setRecords((existing) => {
        const bySeq = new Map([...existing, ...incoming].map((record) => [record.seq, record]))
        return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
      })
    const unsubscribe = onRunUpdate((update) => {
      if (update.type === 'record' && update.record.runId === id) {
        add([update.record])
        const { type } = update.record.event
        if (type === 'model.result' || type === 'chat.finished') setLive((previous) => ({ ...previous, text: '' }))
      } else if (update.type === 'delta' && update.runId === id) {
        const { delta } = update
        setLive((previous) =>
          delta.kind === 'text'
            ? { ...previous, text: previous.text + delta.text }
            : { ...previous, output: { ...previous.output, [delta.toolUseId]: ((previous.output[delta.toolUseId] ?? '') + delta.text).slice(-20_000) } },
        )
      }
    })
    void act(async () => {
      const stored = await load()
      if (current) add(stored)
    })
    return () => {
      current = false
      unsubscribe()
    }
    // The parent remounts the component for each id.
  }, [id])
  return { records, live }
}
